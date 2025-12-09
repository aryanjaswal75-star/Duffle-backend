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
// ENV CHECK (fail fast if missing)
// =======================
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
  console.error("❌ ERROR: Missing SUPABASE_URL or SUPABASE_SERVICE_KEY");
  process.exit(1);
}

// =======================
// Supabase Client
// =======================
// Using service role key for server-side admin operations.
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// =======================
// Helper: normalize admin auth responses
// Supabase admin functions sometimes return shapes like:
// { data: { user: { ... } }, error }  OR { user: { ... }, error } OR { data: {...}, error }
// We try to be permissive and extract the user object reliably.
// =======================
function extractAuthUser(resp) {
  if (!resp) return null;
  if (resp.data && resp.data.user) return resp.data.user;
  if (resp.user) return resp.user;
  if (resp.data && resp.data.id) return resp.data; // sometimes data is user directly
  // fallback: maybe resp.data is the user object
  return resp.data || null;
}

// =======================
// Helper: Log admin actions (non-blocking)
// =======================
async function logAdminAction(actor, action, meta = {}) {
  try {
    await supabase.from("admin_audit").insert([{ id: uuidv4(), actor, action, meta }]);
  } catch (err) {
    // keep server working even if logging fails
    console.error("❌ Admin Log Error:", err?.message || err);
  }
}

// =======================
// HEALTH CHECK
// =======================
app.get('/', (req, res) => res.send('🚀 Server is running!'));

// ------------------------------------------------------
// USERS (CREATE)
// ------------------------------------------------------
app.post('/users', async (req, res) => {
  try {
    const { email, name, password } = req.body;
    if (!email || !password) return res.status(400).json({ success: false, error: "Missing email or password" });

    // Create user in Auth (admin)
    const createResp = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { name }
    });

    const authErr = createResp?.error;
    const authUser = extractAuthUser(createResp);

    // If library returns error, throw
    if (authErr) throw authErr;
    if (!authUser || !authUser.id) throw new Error("Failed to create auth user");

    const id = authUser.id; // ID from auth.users

    // Upsert into users table (server role bypasses RLS)
    const { error: userErr } = await supabase
      .from('users')
      .upsert([{ id, email, name }], { onConflict: ['id'] });

    if (userErr) throw userErr;

    // Upsert wallet (ensure wallet exists)
    const { error: walletErr } = await supabase
      .from('wallets')
      .upsert([{ user_id: id, currency: 'INR', balance: 0 }], { onConflict: ['user_id', 'currency'] });

    if (walletErr) throw walletErr;

    await logAdminAction(email, 'create_user', { id, name });

    res.json({ success: true, message: 'User created in Auth, users table, and wallet', id });
  } catch (err) {
    console.error("POST /users error:", err);
    res.status(400).json({ success: false, error: (err?.message || String(err)) });
  }
});

// ------------------------------------------------------
// TRANSACTION: deposit / withdraw
// ------------------------------------------------------
app.post('/transaction', async (req, res) => {
  try {
    const { user_id, type, amount, currency } = req.body;
    if (!user_id || !type || amount === undefined) throw new Error("Missing user_id, type or amount");
    if (!uuidValidate(user_id)) throw new Error("Invalid UUID for user_id");
    if (!['deposit', 'withdraw'].includes(type)) throw new Error("Invalid transaction type");

    const cur = currency || "INR";

    let { data: wallet, error: walletErr } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id)
      .eq("currency", cur)
      .maybeSingle();

    if (walletErr) throw walletErr;

    // If wallet missing, create it
    if (!wallet) {
      const { data: newWallet, error: newWalletErr } = await supabase
        .from("wallets")
        .insert([{ user_id, currency: cur, balance: 0 }])
        .select()
        .maybeSingle();
      if (newWalletErr) throw newWalletErr;
      wallet = newWallet;
    }

    const newBalance =
      type === 'deposit'
        ? Number(wallet.balance) + Number(amount)
        : Number(wallet.balance) - Number(amount);

    if (newBalance < 0) throw new Error("Insufficient balance");

    const { error: updateErr } = await supabase
      .from("wallets")
      .update({ balance: newBalance, updated_at: new Date().toISOString() })
      .eq("id", wallet.id);

    if (updateErr) throw updateErr;

    const { error: txErr } = await supabase.from("transactions").insert([
      {
        id: uuidv4(),
        user_id,
        type,
        amount,
        currency: cur,
        status: "completed",
      },
    ]);
    if (txErr) throw txErr;

    await logAdminAction(user_id, type, { amount, currency: cur });

    res.json({ success: true, balance: newBalance });
  } catch (err) {
    console.error("POST /transaction error:", err);
    res.status(400).json({ success: false, error: (err?.message || String(err)) });
  }
});

// ------------------------------------------------------
// BUY
// ------------------------------------------------------
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, amount } = req.body;
    if (!user_id || !symbol || amount === undefined || Number(amount) <= 0)
      throw new Error("Missing or invalid user_id, symbol, or amount");
    if (!uuidValidate(user_id)) throw new Error("Invalid UUID for user_id");

    // 1️⃣ Check if user exists in auth.users (admin)
    const getUserResp = await supabase.auth.admin.getUserById(user_id);
    const authErr = getUserResp?.error;
    const authUser = extractAuthUser(getUserResp);

    if (authErr) throw authErr;
    if (!authUser) throw new Error("User does not exist in auth.users");

    // 2️⃣ Ensure user exists in users table
    const { data: user } = await supabase.from('users')
      .select('*')
      .eq('id', user_id)
      .maybeSingle();

    if (!user) {
      const { error: insErr } = await supabase.from('users').insert([{
        id: user_id,
        email: authUser.email || null,
        name: (authUser?.user_metadata?.name || authUser?.name || ''),
      }]);
      if (insErr) throw insErr;
    }

    // 3️⃣ Ensure wallet exists
    const { data: wallet } = await supabase.from('wallets')
      .select('*')
      .eq('user_id', user_id)
      .eq('currency', 'INR')
      .maybeSingle();

    if (!wallet) {
      const { error: insWalletErr } = await supabase.from('wallets').insert([{ user_id, currency: 'INR', balance: 0 }]);
      if (insWalletErr) throw insWalletErr;
    }

    // 4️⃣ Check token exists
    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('symbol, price, threshold, max_buy_limit, increase_percentage')
      .eq('symbol', symbol)
      .maybeSingle();

    if (tokenErr) throw tokenErr;
    if (!token) throw new Error("Token not found");
    if (Number(token.threshold) <= 0) throw new Error("Threshold reached");

    // 5️⃣ Call RPC to buy token
    const rpcResp = await supabase.rpc("buy_token_by_amount", {
      p_user_id: user_id,
      p_symbol: symbol,
      p_amount: amount,
    });

    if (rpcResp?.error) throw rpcResp.error;

    await logAdminAction(user_id, "buy_token", { symbol, amount });

    res.json({ success: true, message: "Token bought successfully" });
  } catch (err) {
    console.error("POST /buy error:", err);
    res.status(400).json({ success: false, error: (err?.message || String(err)) });
  }
});

// ------------------------------------------------------
// SELL
// ------------------------------------------------------
app.post('/sell', async (req, res) => {
  try {
    const { user_id, symbol, quantity } = req.body;
    if (!user_id || !symbol || quantity === undefined || Number(quantity) <= 0)
      throw new Error("Missing or invalid user_id, symbol, or quantity");
    if (!uuidValidate(user_id)) throw new Error("Invalid UUID for user_id");

    // 1️⃣ Check if user exists in auth.users
    const getUserResp = await supabase.auth.admin.getUserById(user_id);
    const authErr = getUserResp?.error;
    const authUser = extractAuthUser(getUserResp);

    if (authErr) throw authErr;
    if (!authUser) throw new Error("User does not exist in auth.users");

    // 2️⃣ Ensure user exists in users table
    const { data: user } = await supabase.from('users')
      .select('*')
      .eq('id', user_id)
      .maybeSingle();

    if (!user) {
      const { error: insErr } = await supabase.from('users').insert([{
        id: user_id,
        email: authUser.email || null,
        name: (authUser?.user_metadata?.name || authUser?.name || ''),
      }]);
      if (insErr) throw insErr;
    }

    // 3️⃣ Ensure wallet exists
    const { data: wallet } = await supabase.from('wallets')
      .select('*')
      .eq('user_id', user_id)
      .eq('currency', 'INR')
      .maybeSingle();

    if (!wallet) {
      const { error: insWalletErr } = await supabase.from('wallets').insert([{ user_id, currency: 'INR', balance: 0 }]);
      if (insWalletErr) throw insWalletErr;
    }

    // 4️⃣ Check token exists
    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('symbol, price')
      .eq('symbol', symbol)
      .maybeSingle();

    if (tokenErr) throw tokenErr;
    if (!token) throw new Error("Token not found");

    // 5️⃣ Call RPC to sell token
    const rpcResp = await supabase.rpc("sell_token", {
      p_user_id: user_id,
      p_symbol: symbol,
      p_sell_qty: quantity,
    });

    if (rpcResp?.error) throw rpcResp.error;

    await logAdminAction(user_id, "sell_token", { symbol, quantity });

    res.json({ success: true, message: "Token sold successfully" });
  } catch (err) {
    console.error("POST /sell error:", err);
    res.status(400).json({ success: false, error: (err?.message || String(err)) });
  }
});

// ------------------------------------------------------
// PUBLIC TOKEN LIST
// ------------------------------------------------------
app.get('/public-tokens/:user_id', async (req, res) => {
  try {
    let { user_id } = req.params;
    if (!user_id || user_id === 'guest' || user_id === '<user_id>') user_id = null;

    const { data: rpcData, error: rpcError } = await supabase.rpc("get_public_tokens", { p_user_id_text: user_id });

    if (!rpcError) return res.json({ success: true, tokens: rpcData });

    // fallback: direct select
    const { data: tokens, error } = await supabase.from('tokens').select('symbol, name, price');
    if (error) throw error;

    if (!user_id) {
      return res.json({
        success: true,
        tokens: tokens.map(t => ({ ...t, user_quantity: 0 })),
      });
    }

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
    console.error("GET /public-tokens error:", err);
    res.status(500).json({ success: false, error: (err?.message || String(err)) });
  }
});

// keep the legacy route but forward cleanly
app.get('/public_tokens/:user_id', (req, res, next) => {
  req.url = req.url.replace('/public_tokens', '/public-tokens');
  app._router.handle(req, res, next);
});

// ------------------------------------------------------
// TOKEN PRICE
// ------------------------------------------------------
app.get('/token-price/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params;
    const { data, error } = await supabase
      .from('tokens')
      .select('symbol, name, price')
      .eq('symbol', symbol)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, error: "Token not found" });

    res.json({ success: true, ...data });
  } catch (err) {
    console.error("GET /token-price error:", err);
    res.status(400).json({ success: false, error: (err?.message || String(err)) });
  }
});

// ------------------------------------------------------
// BALANCE
// ------------------------------------------------------
app.get('/balance/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    const { data: wallets, error } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id);

    if (error) throw error;
    res.json({ success: true, wallets });
  } catch (err) {
    console.error("GET /balance error:", err);
    res.status(400).json({ success: false, error: (err?.message || String(err)) });
  }
});

// ------------------------------------------------------
// TRANSACTIONS
// ------------------------------------------------------
app.get('/transactions/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    const { data, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.json({ success: true, transactions: data });
  } catch (err) {
    console.error("GET /transactions error:", err);
    res.status(400).json({ success: false, error: (err?.message || String(err)) });
  }
});

// ------------------------------------------------------
// ADMIN AUDIT
// ------------------------------------------------------
app.get('/admin_audit', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("admin_audit")
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.json({ success: true, logs: data });
  } catch (err) {
    console.error("GET /admin_audit error:", err);
    res.status(400).json({ success: false, error: (err?.message || String(err)) });
  }
});

// ------------------------------------------------------
// START SERVER
// ------------------------------------------------------
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
