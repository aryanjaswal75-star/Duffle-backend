import 'dotenv/config.js';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4, validate as uuidValidate } from 'uuid';

const app = express();
app.use(express.json());
app.use(cors());

// =======================
// ENV CHECK
// =======================
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
  console.error("❌ ERROR: Missing SUPABASE_URL or SUPABASE_SERVICE_KEY");
}

// =======================
// Supabase Client
// =======================
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// =======================
// Helper: Log admin actions
// =======================
async function logAdminAction(actor, action, meta = {}) {
  try {
    await supabase.from("admin_audit").insert([{ id: uuidv4(), actor, action, meta }]);
  } catch (err) {
    console.error("❌ Admin Log Error:", err?.message || err);
  }
}

// =======================
// HEALTH CHECK
// =======================
app.get('/', (req, res) => res.send('🚀 Server is running!'));

// =======================
// USERS & WALLET CREATION
// =======================
app.post('/users', async (req, res) => {
  try {
    const { user_id, email, name } = req.body;
    if (!user_id || !uuidValidate(user_id)) return res.status(400).json({ success: false, error: "Invalid user_id" });

    // Upsert user
    const { error: userErr } = await supabase
      .from('users')
      .upsert([{ id: user_id, email: email || '', name: name || '' }], { onConflict: ['id'] });
    if (userErr) throw userErr;

    // Ensure wallet exists
    const { error: walletErr } = await supabase
      .from('wallets')
      .upsert([{ user_id, currency: 'INR', balance: 0 }], { onConflict: ['user_id', 'currency'] });
    if (walletErr) throw walletErr;

    await logAdminAction(email || user_id, 'create_user', { user_id, name });
    res.json({ success: true, message: 'User created with wallet', user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// TRANSACTIONS: deposit / withdraw
// =======================
app.post('/transaction', async (req, res) => {
  try {
    let { user_id, type, amount, currency } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!type || !amount) throw new Error("Missing type or amount");
    if (!['deposit', 'withdraw'].includes(type)) throw new Error("Invalid transaction type");

    currency = currency || 'INR';

    // Fetch wallet
    let { data: wallet } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id)
      .eq("currency", currency)
      .maybeSingle();

    if (!wallet) {
      const { data: newWallet, error: newWalletErr } = await supabase
        .from("wallets")
        .insert([{ user_id, currency, balance: 0 }])
        .select()
        .maybeSingle();
      if (newWalletErr) throw newWalletErr;
      wallet = newWallet;
    }

    const newBalance = type === 'deposit'
      ? Number(wallet.balance) + Number(amount)
      : Number(wallet.balance) - Number(amount);
    if (newBalance < 0) throw new Error("Insufficient balance");

    const { error: updateErr } = await supabase
      .from("wallets")
      .update({ balance: newBalance, updated_at: new Date() })
      .eq("id", wallet.id);
    if (updateErr) throw updateErr;

    await supabase.from("transactions").insert([{
      id: uuidv4(),
      user_id,
      type,
      amount,
      currency,
      status: "completed",
    }]);

    await logAdminAction(user_id, type, { amount, currency });
    res.json({ success: true, balance: newBalance, user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// BUY TOKENS
// =======================
// =======================
// BUY TOKENS (Safe Wallet Check)
// =======================
app.post('/buy', async (req, res) => {
  try {
    let { user_id, symbol, amount } = req.body;

    // Validate inputs
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!symbol || !amount || amount <= 0) throw new Error("Invalid symbol or amount");

    // Ensure user exists
    const { data: user } = await supabase.from('users').select('*').eq('id', user_id).maybeSingle();
    if (!user) throw new Error("User not found");

    // Ensure wallet exists
    let { data: wallet } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user_id)
      .eq('currency', 'INR')
      .maybeSingle();
    if (!wallet) {
      const { data: newWallet } = await supabase
        .from('wallets')
        .insert([{ user_id, currency: 'INR', balance: 0 }])
        .select()
        .maybeSingle();
      wallet = newWallet;
    }

    // Ensure token exists
    const { data: token } = await supabase
      .from('tokens')
      .select('symbol, price, threshold')
      .eq('symbol', symbol)
      .maybeSingle();
    if (!token) throw new Error("Token not found");
    if (token.threshold <= 0) throw new Error("Threshold reached");

    // Calculate max quantity purchasable
    const maxQty = Math.floor(amount / token.price * 100000000) / 100000000; // 8 decimals
    const totalCost = maxQty * token.price * 1.02; // include 2% fee

    if (wallet.balance < totalCost) throw new Error(`Insufficient wallet balance. Required: ${totalCost}, Available: ${wallet.balance}`);

    // Call RPC to buy tokens
    const { error } = await supabase.rpc("buy_token_by_amount", { 
      p_user_id: user_id, 
      p_symbol: symbol, 
      p_amount: amount 
    });
    if (error) throw error;

    await logAdminAction(user_id, "buy_token", { symbol, amount, totalCost });

    res.json({ success: true, message: `Bought ${symbol} successfully`, user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});



// =======================
// SELL TOKENS (Safe Partial Sell)
// =======================
app.post('/sell', async (req, res) => {
  try {
    let { user_id, symbol, quantity } = req.body;

    // Validate inputs
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!symbol || !quantity || quantity <= 0) throw new Error("Invalid symbol or quantity");

    // Ensure user exists
    const { data: user } = await supabase.from('users').select('*').eq('id', user_id).maybeSingle();
    if (!user) throw new Error("User not found");

    // Ensure wallet exists
    const { data: wallet } = await supabase.from('wallets').select('*').eq('user_id', user_id).eq('currency', 'INR').maybeSingle();
    if (!wallet) throw new Error("Wallet not found");

    // Ensure token exists
    const { data: token } = await supabase.from('tokens').select('*').eq('symbol', symbol).maybeSingle();
    if (!token) throw new Error("Token not found");

    // Check user's token balance in trades table
    const { data: userToken } = await supabase
      .from('trades')
      .select('quantity')
      .eq('user_id', user_id)
      .eq('symbol', symbol)
      .maybeSingle();

    const userQuantity = userToken?.quantity || 0;

    if (userQuantity < quantity) {
      throw new Error(`Insufficient token balance. You have ${userQuantity} ${symbol}`);
    }

    // Call RPC to sell tokens (partial sell supported)
    const { error } = await supabase.rpc("sell_token", { 
      p_user_id: user_id, 
      p_symbol: symbol, 
      p_sell_qty: quantity 
    });
    if (error) throw error;

    await logAdminAction(user_id, "sell_token", { symbol, quantity });

    res.json({ success: true, message: `Sold ${quantity} ${symbol} successfully`, user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// PUBLIC TOKENS
// =======================
app.get('/public-tokens/:user_id', async (req, res) => {
  try {
    let { user_id } = req.params;
    if (!user_id || user_id === 'guest' || user_id === '<user_id>') user_id = null;

    const { data: rpcData, error: rpcError } = await supabase.rpc("get_public_tokens", { p_user_id_text: user_id });
    if (!rpcError) return res.json({ success: true, tokens: rpcData });

    const { data: tokens, error } = await supabase.from('tokens').select('symbol, name, price');
    if (error) throw error;

    res.json({ success: true, tokens: tokens.map(t => ({ ...t, user_quantity: 0 })) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =======================
// TOKEN PRICE
// =======================
app.get('/token-price/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params;
    const { data, error } = await supabase.from('tokens').select('symbol, name, price').eq('symbol', symbol).maybeSingle();
    if (!data) return res.status(404).json({ success: false, error: "Token not found" });
    if (error) throw error;
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// BALANCE
// =======================
app.get('/balance/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { data: wallets } = await supabase.from("wallets").select("*").eq("user_id", user_id);
    res.json({ success: true, wallets });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// TRANSACTIONS
// =======================
app.get('/transactions/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { data, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false });
    if (error) throw error;

    res.json({ success: true, transactions: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// ADMIN AUDIT
// =======================
app.get('/admin_audit', async (req, res) => {
  try {
    const { data, error } = await supabase.from("admin_audit").select('*').order('created_at', { ascending: false });
    if (error) throw error;
    res.json({ success: true, logs: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
