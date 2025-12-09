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
  // don't exit here — allow dev/test environments but many endpoints will fail without keys
}

// =======================
// Supabase Client (service role)
// =======================
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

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
// Helper: ensure user & wallet exist (UPDATES/UPSERTS public.users and wallets)
// This avoids FK failures when RPCs insert into trades etc.
// =======================
async function ensureUserAndWallet(user_id) {
  if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

  // Upsert public.users row if missing
  const { error: upsertUserErr } = await supabase
    .from('users')
    .upsert([{ id: user_id }], { onConflict: ['id'] });
  if (upsertUserErr) throw upsertUserErr;

  // Upsert wallet (unique index prevents duplicates)
  const { error: walletErr } = await supabase
    .from('wallets')
    .upsert([{ user_id, currency: 'INR', balance: 0 }], { onConflict: ['user_id', 'currency'] });
  if (walletErr) throw walletErr;
}

// =======================
// HEALTH CHECK
// =======================
app.get('/', (req, res) => res.send('🚀 Server is running!'));

// =======================
// USERS: create user (server generates id if not provided)
// Body: { id?: uuid, email: string, name?: string }
// =======================
app.post('/users', async (req, res) => {
  try {
    const { id: maybeId, email, name } = req.body;

    if (!email) {
      return res.status(400).json({ success: false, error: "Missing email" });
    }

    let id = maybeId;
    if (!id) id = uuidv4();

    if (!uuidValidate(id)) {
      return res.status(400).json({ success: false, error: "Invalid id format" });
    }

    // Upsert users and wallet (no auth.users check here)
    const { error: userErr } = await supabase
      .from('users')
      .upsert([{ id, email, name: name || '' }], { onConflict: ['id'] });
    if (userErr) throw userErr;

    const { error: walletErr } = await supabase
      .from('wallets')
      .upsert([{ user_id: id, currency: 'INR', balance: 0 }], { onConflict: ['user_id', 'currency'] });
    if (walletErr) throw walletErr;

    await logAdminAction(email || id, 'create_user', { id, name });
    res.json({ success: true, message: 'User created (or already existed) with wallet', id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// TRANSACTIONS: deposit / withdraw
// Body: { user_id, type: 'deposit'|'withdraw', amount, currency? }
// =======================
app.post('/transaction', async (req, res) => {
  try {
    let { user_id, type, amount, currency } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!type || amount === undefined || amount === null) throw new Error("Missing type or amount");
    if (!['deposit','withdraw'].includes(type)) throw new Error("Invalid transaction type");

    currency = currency || 'INR';

    // Ensure user and wallet exist
    await ensureUserAndWallet(user_id);

    let { data: wallet, error: walletFetchErr } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id)
      .eq("currency", currency)
      .maybeSingle();
    if (walletFetchErr) throw walletFetchErr;
    if (!wallet) throw new Error("Wallet not found");

    const newBalance = type === 'deposit' ? Number(wallet.balance) + Number(amount) : Number(wallet.balance) - Number(amount);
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
// BUY
// Body: { user_id, symbol, amount }
// =======================
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, amount } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!symbol || amount === undefined || amount === null || amount <= 0) throw new Error("Invalid symbol or amount");

    // ensure users row and wallet exist so buy RPC can insert into trades reliably
    await ensureUserAndWallet(user_id);

    // call RPC
    const { error } = await supabase.rpc('buy_token_by_amount', { p_user_id: user_id, p_symbol: symbol, p_amount: amount });
    if (error) throw error;

    await logAdminAction(user_id, 'buy_token', { symbol, amount });
    res.json({ success: true, message: "Token bought successfully", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// SELL
// Body: { user_id, symbol, quantity }
// =======================
app.post('/sell', async (req, res) => {
  try {
    const { user_id, symbol, quantity } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!symbol || quantity === undefined || quantity === null || quantity <= 0) throw new Error("Invalid symbol or quantity");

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
// BALANCE / TRANSACTIONS / ADMIN_AUDIT endpoints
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

app.get('/transactions/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    const { data, error } = await supabase.from('transactions').select('*').eq('user_id', user_id).order('created_at', { ascending: false });
    if (error) throw error;
    res.json({ success: true, transactions: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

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
// PREMIUM / REFERRAL / RAZORPAY endpoints (use ensureUserAndWallet where needed)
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

// Razorpay endpoints
app.post('/razorpay/create', async (req, res) => {
  try {
    const { user_id, razorpay_order_id, amount } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    await ensureUserAndWallet(user_id);
    const { error } = await supabase.from('razorpay_payments').insert([{
      id: uuidv4(),
      user_id,
      razorpay_order_id,
      amount,
      status: 'created',
      created_at: new Date()
    }]);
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
    const { error } = await supabase.from('razorpay_payments').update({ razorpay_payment_id, status }).eq('id', payment_id);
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
