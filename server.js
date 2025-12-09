import 'dotenv/config.js';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4 } from 'uuid';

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
// Helper: Ensure User Exists
// =======================
async function ensureUser({ user_id, email, name }) {
  let authUser;

  if (user_id) {
    const { data } = await supabase.auth.admin.getUserById(user_id);
    if (data) authUser = data;
  }

  if (!authUser) {
    if (!email) throw new Error("Cannot create Auth user without email");
    const { data: newAuthUser } = await supabase.auth.admin.createUser({
      email,
      password: "TempPassword123!",
      email_confirm: true,
      user_metadata: { name: name || "" },
    });
    authUser = newAuthUser;
  }

  const finalUserId = authUser.id;

  const { data: user } = await supabase.from('users')
    .select('*')
    .eq('id', finalUserId)
    .maybeSingle();

  if (!user) {
    await supabase.from('users').insert([{
      id: finalUserId,
      email: authUser.email,
      name: authUser.user_metadata?.name || ''
    }]);
  }

  const { data: wallet } = await supabase.from('wallets')
    .select('*')
    .eq('user_id', finalUserId)
    .eq('currency', 'INR')
    .maybeSingle();

  if (!wallet) {
    await supabase.from('wallets').insert([{ user_id: finalUserId, currency: 'INR', balance: 0 }]);
  }

  return finalUserId;
}

// =======================
// HEALTH CHECK
// =======================
app.get('/', (req, res) => res.send('🚀 Server is running!'));

// =======================
// BUY
// =======================
app.post('/buy', async (req, res) => {
  try {
    const { user_id, email, name, symbol, amount } = req.body;

    // Guests cannot buy
    if (!user_id) return res.status(403).json({ success: false, error: "Guests cannot buy tokens" });
    if (!symbol || amount <= 0) throw new Error("Invalid symbol or amount");

    const finalUserId = await ensureUser({ user_id, email, name });

    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('symbol, price, threshold, max_buy_limit, increase_percentage')
      .eq('symbol', symbol)
      .maybeSingle();
    if (!token) throw new Error("Token not found");
    if (token.threshold <= 0) throw new Error("Threshold reached");

    const { error: rpcError } = await supabase.rpc("buy_token_by_amount", {
      p_user_id: finalUserId,
      p_symbol: symbol,
      p_amount: amount,
    });
    if (rpcError) throw rpcError;

    await logAdminAction(finalUserId, "buy_token", { symbol, amount });
    res.json({ success: true, message: "Token bought successfully", user_id: finalUserId });

  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// SELL
// =======================
app.post('/sell', async (req, res) => {
  try {
    const { user_id, email, name, symbol, quantity } = req.body;

    if (!user_id) return res.status(403).json({ success: false, error: "Guests cannot sell tokens" });
    if (!symbol || quantity <= 0) throw new Error("Invalid symbol or quantity");

    const finalUserId = await ensureUser({ user_id, email, name });

    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('symbol, price')
      .eq('symbol', symbol)
      .maybeSingle();
    if (!token) throw new Error("Token not found");

    const { error: rpcError } = await supabase.rpc("sell_token", {
      p_user_id: finalUserId,
      p_symbol: symbol,
      p_sell_qty: quantity,
    });
    if (rpcError) throw rpcError;

    await logAdminAction(finalUserId, "sell_token", { symbol, quantity });
    res.json({ success: true, message: "Token sold successfully", user_id: finalUserId });

  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// PUBLIC TOKEN LIST
// =======================
app.get('/public-tokens/:user_id', async (req, res) => {
  try {
    let { user_id } = req.params;

    // Guest view
    if (!user_id || user_id === 'guest' || user_id === '<user_id>') {
      const { data: tokens, error } = await supabase
        .from('tokens')
        .select('symbol, name, price, max_buy_limit');
      if (error) throw error;

      return res.json({ success: true, tokens });
    }

    // Logged-in users: include user_quantity
    const { data: tokens, error } = await supabase.from('tokens')
      .select('symbol, name, price, max_buy_limit');
    if (error) throw error;

    const { data: holdings } = await supabase
      .from('trades')
      .select('symbol, quantity')
      .eq('user_id', user_id)
      .eq('status', 'active');

    const map = {};
    (holdings || []).forEach(h => { map[h.symbol] = (map[h.symbol] || 0) + Number(h.quantity); });

    res.json({
      success: true,
      tokens: tokens.map(t => ({ ...t, user_quantity: map[t.symbol] || 0 })),
    });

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
    const { data, error } = await supabase
      .from('tokens')
      .select('symbol, name, price')
      .eq('symbol', symbol)
      .maybeSingle();
    if (!data) return res.status(404).json({ success: false, error: "Token not found" });
    if (error) throw error;

    res.json({ success: true, ...data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
