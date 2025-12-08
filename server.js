// server.js (paste over your current server file)
import 'dotenv/config.js';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4 } from 'uuid';

const app = express();
app.use(express.json());
app.use(cors()); // <<< allow browser testing

// =======================
// ENV CHECK
// =======================
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
  console.error("❌ ERROR: Missing SUPABASE_URL or SUPABASE_SERVICE_KEY in Render ENV");
}

// =======================
// Supabase Client
// =======================
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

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

app.get('/', (req, res) => res.send('🚀 Server is running!'));

// ---------------------
// USERS (unchanged)
// ---------------------
app.post('/users', async (req, res) => {
  try {
    const { id, email, name } = req.body;
    if (!id || !email) return res.status(400).json({ success: false, error: "Missing id or email" });

    const { error: userErr } = await supabase
      .from('users')
      .upsert([{ id, email, name }], { onConflict: ['id'] });
    if (userErr) throw userErr;

    const { error: walletErr } = await supabase
      .from('wallets')
      .upsert([{ user_id: id, currency: 'INR', balance: 0 }], {
        onConflict: ['user_id', 'currency'],
      });
    if (walletErr) throw walletErr;

    await logAdminAction(email, 'create_user', { id, name });
    res.json({ success: true, message: 'User created with wallet' });
  } catch (err) {
    console.error("❌ USERS ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

// ---------------------
// TRANSACTION (POST) (unchanged)
// ---------------------
app.post('/transaction', async (req, res) => {
  try {
    const { user_id, type, amount, currency } = req.body;
    if (!user_id || !type || !amount) throw new Error("Missing user_id, type or amount");
    if (!['deposit', 'withdraw'].includes(type)) throw new Error("Invalid transaction type");

    const { data: wallet, error: walletErr } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id)
      .eq("currency", currency || "INR")
      .maybeSingle();
    if (walletErr) throw walletErr;
    if (!wallet) throw new Error("Wallet not found");

    const newBalance = type === 'deposit' ? Number(wallet.balance) + Number(amount) : Number(wallet.balance) - Number(amount);
    if (newBalance < 0) throw new Error("Insufficient balance");

    const { error: updateErr } = await supabase
      .from("wallets")
      .update({ balance: newBalance })
      .eq("id", wallet.id);
    if (updateErr) throw updateErr;

    await supabase.from("transactions").insert([{
      id: uuidv4(),
      user_id,
      type,
      amount,
      currency: currency || "INR",
      status: "completed",
    }]);

    await logAdminAction(user_id, type, { amount, currency });
    res.json({ success: true, balance: newBalance });
  } catch (err) {
    console.error("❌ TRANSACTION ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

// ---------------------
// BUY / SELL RPC wrappers (unchanged)
// ---------------------
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, amount } = req.body;
    if (!user_id || !symbol || !amount) throw new Error("Missing user_id, symbol, or amount");

    const { data, error } = await supabase.rpc("buy_token_by_amount", {
      p_user_id: user_id,
      p_symbol: symbol,
      p_amount: amount,
    });
    if (error) throw error;

    await logAdminAction(user_id, "buy_token", { symbol, amount });
    res.json({ success: true, message: "Token bought successfully" });
  } catch (err) {
    console.error("❌ BUY ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

app.post('/sell', async (req, res) => {
  try {
    const { user_id, symbol, quantity } = req.body;
    if (!user_id || !symbol || !quantity) throw new Error("Missing user_id, symbol, or quantity");

    const { error } = await supabase.rpc("sell_token", {
      p_user_id: user_id,
      p_symbol: symbol,
      p_sell_qty: quantity,   // ✅ Must match SQL parameter
    });
    if (error) throw error;

    await logAdminAction(user_id, "sell_token", { symbol, quantity });
    res.json({ success: true, message: "Token sold successfully" });
  } catch (err) {
    console.error("❌ SELL ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});


// ---------------------
// PURCHASE / REVIEW / REFERRAL (unchanged)
// ---------------------
app.post('/apply_review_premium', async (req, res) => {
  try {
    const { user_id } = req.body;
    const { error } = await supabase.rpc("apply_review_premium", { p_user_id: user_id });
    if (error) throw error;
    await logAdminAction(user_id, "apply_review_premium");
    res.json({ success: true, message: "Review premium applied" });
  } catch (err) {
    console.error("❌ REVIEW PREMIUM ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

app.post('/apply_referral_premium', async (req, res) => {
  try {
    const { referrer_id, referee_id } = req.body;
    const { error } = await supabase.rpc("apply_referral_premium", {
      p_referrer_id: referrer_id,
      p_referee_id: referee_id,
    });
    if (error) throw error;
    await logAdminAction(referrer_id, "apply_referral_premium", { referee_id });
    res.json({ success: true, message: "Referral premium applied" });
  } catch (err) {
    console.error("❌ REFERRAL PREMIUM ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

app.post('/purchase_paid_plan', async (req, res) => {
  try {
    const { user_id, amount } = req.body;
    if (amount !== 99) throw new Error("Amount must be ₹99");
    const { error } = await supabase.rpc("purchase_paid_plan", {
      p_user_id: user_id,
      p_amount: amount,
    });
    if (error) throw error;
    res.json({ success: true, message: "Paid plan purchased successfully" });
  } catch (err) {
    console.error("❌ PURCHASE PLAN ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

// ---------------------
// GET: BALANCE (unchanged)
// ---------------------
app.get('/balance/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    const { data: wallets } = await supabase
      .from("wallets")
      .select("currency, balance")
      .eq("user_id", user_id);

    const { data: userPremium } = await supabase
      .from("users")
      .select("is_premium, premium_expiry")
      .eq("id", user_id)
      .maybeSingle();

    const { data: rawTrades } = await supabase
      .from("trades")
      .select("symbol, quantity, total_amount")
      .eq("user_id", user_id)
      .eq("status", "active");

    const grouped = {};
    for (const t of rawTrades || []) {
      if (!grouped[t.symbol]) grouped[t.symbol] = { qty: 0, spent: 0 };
      grouped[t.symbol].qty += Number(t.quantity);
      grouped[t.symbol].spent += Number(t.total_amount);
    }

    const holdings = [];
    for (const symbol in grouped) {
      const { data: token } = await supabase
        .from("tokens")
        .select("price")
        .eq("symbol", symbol)
        .maybeSingle();
      holdings.push({
        symbol,
        quantity: grouped[symbol].qty,
        totalSpent: grouped[symbol].spent,
        currentPrice: token?.price || 0,
        value: +(grouped[symbol].qty * (token?.price || 0)).toFixed(2),
      });
    }

    res.json({ success: true, wallets, holdings, premium: userPremium });
  } catch (err) {
    console.error("❌ BALANCE ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

// ---------------------
// NEW: GET transactions for a user (browser-friendly)
// ---------------------
app.get('/transactions/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    const { data, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    res.json({ success: true, transactions: data || [] });
  } catch (err) {
    console.error("❌ TRANSACTIONS GET ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

// ---------------------
// NEW: GET token price (browser-friendly)
// ---------------------
app.get('/token-price/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params;
    const { data, error } = await supabase
      .from('tokens')
      .select('symbol, price, name')
      .eq('symbol', symbol)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, error: 'Token not found' });
    res.json({ success: true, symbol: data.symbol, name: data.name, price: data.price });
  } catch (err) {
    console.error("❌ TOKEN PRICE ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

// ---------------------
// PUBLIC TOKENS: robust browser-friendly route (dash style)
// ---------------------
app.get('/public-tokens/:user_id', async (req, res) => {
  try {
    let { user_id } = req.params;

    // handle placeholder or 'guest' => treat as null (no user)
    if (!user_id || user_id.trim() === '<user_id>' || user_id.trim().toLowerCase() === 'guest') {
      user_id = null;
    }

    // First try calling your RPC
    try {
      const { data: tokens, error } = await supabase.rpc('get_public_tokens', { p_user_id_text: user_id });
      if (!error) {
        return res.json({ success: true, tokens });
      }
      console.warn('RPC get_public_tokens error, falling back:', error.message || error);
    } catch (rpcErr) {
      console.warn('RPC call failed, falling back:', rpcErr?.message || rpcErr);
    }

    // Fallback: server-side query
    const { data: tokens, error } = await supabase
      .from('tokens')
      .select(`
        symbol,
        name,
        price,
        trades!left(user_id, quantity, status)
      `);

    if (error) throw error;

    // Map user_quantity
    const formatted = tokens.map(t => {
      const userTrades = t.trades?.filter(tr => tr.user_id === user_id && tr.status === 'active') || [];
      const userQuantity = userTrades.reduce((sum, tr) => sum + Number(tr.quantity), 0);
      return {
        symbol: t.symbol,
        name: t.name,
        price: Number(t.price),
        user_quantity: userQuantity
      };
    });

    res.json({ success: true, tokens: formatted });
  } catch (err) {
    console.error('❌ PUBLIC TOKENS ERROR:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

    // get tokens
    const { data: tokensList, error: tokensErr } = await supabase
      .from('tokens')
      .select('symbol, name, price')
      .order('symbol', { ascending: true });
    if (tokensErr) throw tokensErr;

    // if no user, simply return tokens with zero qty
    if (!userIdUuid) {
      const tokens = (tokensList || []).map(t => ({ symbol: t.symbol, name: t.name, price: t.price, user_quantity: 0 }));
      return res.json({ success: true, tokens });
    }

    // compute user holdings per symbol (active buys)
    const { data: userHoldings, error: holdErr } = await supabase
      .from('trades')
      .select('symbol, quantity')
      .eq('user_id', userIdUuid)
      .eq('status', 'active');
    if (holdErr) throw holdErr;

    const grouped = {};
    for (const h of userHoldings || []) {
      if (!grouped[h.symbol]) grouped[h.symbol] = 0;
      grouped[h.symbol] += Number(h.quantity);
    }

    const combined = (tokensList || []).map(t => ({
      symbol: t.symbol,
      name: t.name,
      price: t.price,
      user_quantity: grouped[t.symbol] || 0,
    }));

    res.json({ success: true, tokens: combined });
  } catch (err) {
    console.error("❌ PUBLIC TOKENS ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

// keep original rpc /public_tokens route if some client expects it (backwards compatible)
app.get('/public_tokens/:user_id', async (req, res) => {
  // just call the new handler
  return app._router.handle(req, res, () => {}, 'get', '/public-tokens/:user_id');
});

// ---------------------
// ADMIN AUDIT (unchanged)
// ---------------------
app.get('/admin_audit', async (req, res) => {
  try {
    const { data: logs, error } = await supabase
      .from("admin_audit")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw error;
    res.json({ success: true, logs });
  } catch (err) {
    console.error("❌ AUDIT ERROR:", err?.message || err);
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

// ---------------------
// START SERVER
// ---------------------
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
