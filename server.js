// server.js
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
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// =======================
// Helper: Admin audit log
// =======================
async function logAdminAction(actor, action, meta = {}) {
  try {
    await supabase.from("admin_audit").insert([{ id: uuidv4(), actor, action, meta }]);
  } catch (err) {
    console.error("❌ Admin Log Error:", err?.message || err);
  }
}

// =======================
// Helper: Ensure user & wallet exists
// =======================
async function ensureUserAndWallet(user_id, email = '', name = '', currency = 'INR') {
  // Check user exists
  const { data: user, error: userErr } = await supabase
    .from('users')
    .select('*')
    .eq('id', user_id)
    .maybeSingle();
  if (userErr) throw userErr;

  if (!user) {
    // Create user
    const { error: createUserErr } = await supabase.from('users').insert([{ id: user_id, email, name }]);
    if (createUserErr) throw createUserErr;
  }

  // Check wallet exists
  let { data: wallet, error: walletErr } = await supabase
    .from('wallets')
    .select('*')
    .eq('user_id', user_id)
    .eq('currency', currency)
    .maybeSingle();
  if (walletErr) throw walletErr;

  if (!wallet) {
    const { data: newWallet, error: insertErr } = await supabase
      .from('wallets')
      .insert([{ user_id, currency, balance: 0 }])
      .select()
      .maybeSingle();
    if (insertErr) throw insertErr;
    wallet = newWallet;
  }

  return wallet;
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
    if (!user_id || !uuidValidate(user_id)) {
      return res.status(400).json({ success: false, error: "Invalid or missing user_id" });
    }

    const wallet = await ensureUserAndWallet(user_id, email || '', name || '');

    await logAdminAction(email || user_id, 'create_user', { user_id, name });

    res.json({ success: true, message: 'User created with wallet', user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// TRANSACTIONS
// =======================
app.post('/transaction', async (req, res) => {
  try {
    let { user_id, type, amount, currency } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!type || !amount) throw new Error("Missing type or amount");
    if (!['deposit','withdraw'].includes(type)) throw new Error("Invalid transaction type");

    currency = currency || 'INR';
    amount = Number(amount);
    if (amount <= 0) throw new Error("Amount must be positive");

    const wallet = await ensureUserAndWallet(user_id, '', '', currency);

    const newBalance = type === 'deposit'
      ? Number(wallet.balance) + amount
      : Number(wallet.balance) - amount;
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
      created_at: new Date()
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
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, amount } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!symbol || !amount || Number(amount) <= 0) throw new Error("Invalid symbol or amount");

    // Ensure user & wallet exists to avoid FK error
    await ensureUserAndWallet(user_id);

    const { error } = await supabase.rpc('buy_token_by_amount', { 
      p_user_id: user_id, 
      p_symbol: symbol, 
      p_amount: Number(amount) 
    });
    if (error) throw error;

    await logAdminAction(user_id, 'buy_token', { symbol, amount });

    res.json({ success: true, message: "Token bought successfully", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// SELL TOKENS
// =======================
app.post('/sell', async (req, res) => {
  try {
    const { user_id, symbol, quantity } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!symbol || !quantity || Number(quantity) <= 0) throw new Error("Invalid symbol or quantity");

    // Ensure user & wallet exists to avoid FK error
    await ensureUserAndWallet(user_id);

    const { error } = await supabase.rpc('sell_token', { 
      p_user_id: user_id, 
      p_symbol: symbol, 
      p_sell_qty: Number(quantity) 
    });
    if (error) throw error;

    await logAdminAction(user_id, 'sell_token', { symbol, quantity });

    res.json({ success: true, message: "Token sold successfully", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// REST OF YOUR ENDPOINTS (public-tokens, token-price, balance, transactions, admin_audit, premium, referral, razorpay)
// =======================
// You can keep your previous code here without changes

// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
