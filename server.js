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
async function ensureUserAndWallet(user_id) {
  const { data: user } = await supabase.from('users').select('*').eq('id', user_id).maybeSingle();
  if (!user) throw new Error("User does not exist");

  const { data: wallet } = await supabase
    .from('wallets')
    .select('*')
    .eq('user_id', user_id)
    .eq('currency', 'INR')
    .maybeSingle();

  if (!wallet) {
    const { error: walletErr } = await supabase.from('wallets').insert([{ user_id, currency: 'INR', balance: 0 }]);
    if (walletErr) throw walletErr;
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
    if (!user_id || !uuidValidate(user_id)) {
      return res.status(400).json({ success: false, error: "Invalid or missing user_id" });
    }

    const { error: userErr } = await supabase
      .from('users')
      .upsert([{ id: user_id, email: email || '', name: name || '' }], { onConflict: ['id'] });
    if (userErr) throw userErr;

    const { data: wallet, error: walletErr } = await supabase
      .from('wallets')
      .upsert([{ user_id, currency: 'INR', balance: 0 }], { onConflict: ['user_id','currency'] });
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
    if (!['deposit','withdraw'].includes(type)) throw new Error("Invalid transaction type");

    currency = currency || 'INR';

    await ensureUserAndWallet(user_id);

    let { data: wallet } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id)
      .eq("currency", currency)
      .maybeSingle();

    const newBalance = type === 'deposit' ? Number(wallet.balance) + Number(amount) : Number(wallet.balance) - Number(amount);
    if (newBalance < 0) throw new Error("Insufficient balance");

    const { error: updateErr } = await supabase
      .from("wallets")
      .update({ balance: newBalance, updated_at: new Date() })
      .eq("id", wallet.id);
    if (updateErr) throw updateErr;

    await supabase.from("transactions").insert([{ id: uuidv4(), user_id, type, amount, currency, status: "completed", created_at: new Date() }]);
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
    if (!symbol || !amount || amount <= 0) throw new Error("Invalid symbol or amount");

    await ensureUserAndWallet(user_id);

    const { error } = await supabase.rpc('buy_token_by_amount', { p_user_id: user_id, p_symbol: symbol, p_amount: amount });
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
    if (!symbol || !quantity || quantity <= 0) throw new Error("Invalid symbol or quantity");

    await ensureUserAndWallet(user_id);

    const { error } = await supabase.rpc('sell_token', { p_user_id: user_id, p_symbol: symbol, p_sell_qty: quantity });
    if (error) throw error;

    await logAdminAction(user_id, 'sell_token', { symbol, quantity });
    res.json({ success: true, message: "Token sold successfully", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// GET PUBLIC TOKENS
// =======================
app.get('/public-tokens/:user_id', async (req, res) => {
  try {
    let { user_id } = req.params;
    if (!user_id || user_id === 'guest' || user_id === '<user_id>') user_id = null;

    const { data, error } = await supabase.rpc('get_public_tokens', { p_user_id_text: user_id });
    if (error) throw error;

    res.json({ success: true, tokens: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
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
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// GET BALANCE
// =======================
app.get('/balance/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { data: wallets, error } = await supabase.from("wallets").select("*").eq("user_id", user_id);
    if (error) throw error;

    res.json({ success: true, wallets });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// GET TRANSACTIONS
// =======================
app.get('/transactions/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { data, error } = await supabase.from('transactions')
      .select('*')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false });
    if (error) throw error;

    res.json({ success: true, transactions: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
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
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// PREMIUM PLAN ENDPOINTS
// =======================
app.post('/apply-review-premium', async (req, res) => {
  try {
    const { user_id } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    await ensureUserAndWallet(user_id);

    const { error } = await supabase.rpc('apply_review_premium', { p_user_id: user_id });
    if (error) throw error;

    res.json({ success: true, message: 'Review premium applied', user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

app.post('/apply-paid-plan', async (req, res) => {
  try {
    const { user_id, days } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!days || days <= 0) throw new Error("Invalid days");

    await ensureUserAndWallet(user_id);

    const { error } = await supabase.rpc('apply_paid_plan', { p_user_id: user_id, p_days: days });
    if (error) throw error;

    res.json({ success: true, message: 'Paid plan applied', user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// REFERRALS
// =======================
app.post('/apply-referral-premium', async (req, res) => {
  try {
    const { referrer_id, referee_id } = req.body;
    if (!referrer_id || !uuidValidate(referrer_id)) throw new Error("Invalid referrer_id");
    if (!referee_id || !uuidValidate(referee_id)) throw new Error("Invalid referee_id");

    await ensureUserAndWallet(referrer_id);
    await ensureUserAndWallet(referee_id);

    const { error } = await supabase.rpc('apply_referral_premium', { p_referrer: referrer_id, p_referee: referee_id });
    if (error) throw error;

    res.json({ success: true, message: 'Referral premium applied', referrer_id, referee_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// RAZORPAY PAYMENTS
// =======================
app.post('/razorpay/create', async (req, res) => {
  try {
    const { user_id, razorpay_order_id, amount } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    await ensureUserAndWallet(user_id);

    const { error } = await supabase.from('razorpay_payments').insert([{ id: uuidv4(), user_id, razorpay_order_id, amount, status: 'created', created_at: new Date() }]);
    if (error) throw error;

    res.json({ success: true, message: 'Razorpay payment created', user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

app.post('/razorpay/update', async (req, res) => {
  try {
    const { payment_id, razorpay_payment_id, status } = req.body;
    if (!payment_id || !uuidValidate(payment_id)) throw new Error("Invalid payment_id");

    const { error } = await supabase.from('razorpay_payments')
      .update({ razorpay_payment_id, status })
      .eq('id', payment_id);
    if (error) throw error;

    res.json({ success: true, message: 'Razorpay payment updated', payment_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
