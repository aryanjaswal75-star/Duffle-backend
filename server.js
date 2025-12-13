// server.js
import 'dotenv/config.js';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4, validate as uuidValidate } from 'uuid';

const app = express();
app.use(express.json());
app.use(cors());

// ======================================================
// ENV CHECK
// ======================================================
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
  console.error("❌ Missing SUPABASE env variables");
  process.exit(1);
}

// ======================================================
// SUPABASE CLIENT (SERVICE ROLE)
// ======================================================
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  { auth: { persistSession: false } }
);

// ======================================================
// ADMIN AUDIT LOGGER
// ======================================================
async function logAdminAction(actor, action, meta = {}) {
  await supabase.from('admin_audit').insert([{
    id: uuidv4(),
    actor,
    action,
    meta
  }]);
}

// ======================================================
// HEALTH
// ======================================================
app.get('/', (_, res) => res.send('🚀 API running'));

// ======================================================
// SIGNUP (EMAIL VERIFICATION)
// ======================================================
app.post('/signup', async (req, res) => {
  try {
    const { email, password, name } = req.body;
    if (!email || !password) throw new Error("Email & password required");

    const { error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { name },
        emailRedirectTo: "https://yourfrontend.com/verify-email"
      }
    });

    if (error) throw error;

    res.json({ success: true, message: "Verification email sent" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ======================================================
// COMPLETE SIGNUP
// ======================================================
app.post('/signup/complete', async (req, res) => {
  try {
    const { user_id, name, email } = req.body;
    if (!uuidValidate(user_id)) throw new Error("Invalid user_id");

    await supabase.from('users').upsert([{
      id: user_id,
      email,
      name
    }]);

    await supabase.from('wallets').upsert([{
      user_id,
      currency: 'INR',
      balance: 0
    }], { onConflict: ['user_id', 'currency'] });

    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
app.post('/login', async (req, res) => {
  const { email, password } = req.body;

  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password
  });

  if (error) return res.status(401).json({ success:false, error:error.message });

  res.json({ success:true, session:data.session, user:data.user });
});

// ======================================================
// FORGOT PASSWORD
// ======================================================
app.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: "https://yourfrontend.com/reset-password"
    });
    if (error) throw error;

    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ======================================================
// CREATE USER (ADMIN)
// ======================================================
app.post('/users', async (req, res) => {
  try {
    const { email, name, password } = req.body;
    if (!email) throw new Error("Email required");

    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password: password || Math.random().toString(36).slice(-12),
      email_confirm: true,
      user_metadata: { name }
    });

    if (error) throw error;

    const user_id = data.user.id;

    await supabase.from('users').upsert([{ id: user_id, email, name }]);
    await supabase.from('wallets').upsert([{ user_id, currency: 'INR', balance: 0 }]);

    await logAdminAction(email, 'create_user', { user_id });

    res.json({ success: true, user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ======================================================
// BUY TOKEN
// ======================================================
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, amount } = req.body;
    if (!uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!symbol || amount <= 0) throw new Error("Invalid params");

    const { error } = await supabase.rpc('buy_token_by_amount', {
      p_user_id: user_id,
      p_symbol: symbol,
      p_amount: amount
    });

    if (error) throw error;

    await logAdminAction(user_id, 'buy', { symbol, amount });
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ======================================================
// SELL TOKEN
// ======================================================
app.post('/sell', async (req, res) => {
  try {
    const { user_id, symbol, quantity } = req.body;
    if (!uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { error } = await supabase.rpc('sell_token', {
      p_user_id: user_id,
      p_symbol: symbol,
      p_sell_qty: quantity
    });

    if (error) throw error;

    await logAdminAction(user_id, 'sell', { symbol, quantity });
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ======================================================
// PUBLIC TOKENS
// ======================================================
app.get('/public-tokens/:user_id?', async (req, res) => {
  try {
    const user_id = uuidValidate(req.params.user_id) ? req.params.user_id : null;

    const { data, error } = await supabase.rpc('get_public_tokens', {
      p_user_id_text: user_id
    });

    if (error) throw error;
    res.json({ success: true, tokens: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ======================================================
// BALANCE
// ======================================================
app.get('/balance/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { data } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user_id);

    res.json({ success: true, wallets: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ======================================================
// TRANSACTIONS
// ======================================================
app.get('/transactions/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { data } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false });

    res.json({ success: true, transactions: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ======================================================
// PORTFOLIO
// ======================================================
app.get('/portfolio/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { data: wallets } = await supabase.from('wallets').select('*').eq('user_id', user_id);
    const { data: trades } = await supabase.from('trades').select('*').eq('user_id', user_id).eq('status', 'active');
    const { data: prices } = await supabase.from('tokens').select('symbol, price');

    const priceMap = Object.fromEntries(prices.map(t => [t.symbol, Number(t.price)]));

    const holdings = {};
    trades.forEach(t => {
      holdings[t.symbol] ??= 0;
      holdings[t.symbol] += t.side === 'buy' ? Number(t.quantity) : -Number(t.quantity);
    });

    const portfolio = Object.entries(holdings).map(([symbol, qty]) => ({
      symbol,
      quantity: qty,
      current_price: priceMap[symbol] || 0,
      value: qty * (priceMap[symbol] || 0)
    }));

    res.json({
      success: true,
      wallets,
      portfolio,
      total_value: portfolio.reduce((a, b) => a + b.value, 0)
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ======================================================
// START SERVER
// ======================================================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on ${PORT}`));
