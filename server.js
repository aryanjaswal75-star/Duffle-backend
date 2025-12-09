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

// ------------------------------------------------------
// USERS (CREATE REAL USER + DEV USER)
// ------------------------------------------------------
app.post('/users', async (req, res) => {
  try {
    const { email, name, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ success: false, error: "Missing email or password" });
    }

    const supabaseAdmin = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_KEY
    );

    // 1️⃣ Create user in Supabase Auth
    const { data: authUser, error: authErr } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { name },
    });

    if (authErr) throw authErr;
    if (!authUser?.id) throw new Error("Failed to create user in Auth");

    const userId = authUser.id;

    // 2️⃣ Insert into `users` table first
    const { error: userErr } = await supabaseAdmin
      .from('users')
      .upsert([{ id: userId, email, name }], { onConflict: ['id'] });

    if (userErr) throw userErr;

    // 3️⃣ Wallet auto-creates through trigger, but we ensure safety
    const { error: walletErr } = await supabaseAdmin
      .from('wallets')
      .upsert([{ user_id: userId, currency: 'INR', balance: 0 }],
      { onConflict: ['user_id', 'currency'] });

    if (walletErr) throw walletErr;

    // 4️⃣ Log admin action
    await supabaseAdmin.from("admin_audit").insert([{
      id: uuidv4(),
      actor: email,
      action: 'create_user',
      meta: { id: userId, name }
    }]);

    res.json({
      success: true,
      message: "User created successfully",
      id: userId
    });

  } catch (err) {
    console.error("❌ /users error:", err);
    res.status(400).json({ success: false, error: err?.message || "Database error creating new user" });
  }
});

// ------------------------------------------------------
// TRANSACTION: deposit / withdraw
// ------------------------------------------------------
app.post('/transaction', async (req, res) => {
  try {
    const { user_id, type, amount, currency } = req.body;
    if (!user_id || !type || !amount) throw new Error("Missing user_id, type or amount");
    if (!uuidValidate(user_id)) throw new Error("Invalid UUID for user_id");
    if (!['deposit', 'withdraw'].includes(type)) throw new Error("Invalid transaction type");

    // 1️⃣ Ensure user exists
    let { data: maybeUser, error: maybeUserErr } = await supabase
      .from("users")
      .select("id")
      .eq("id", user_id)
      .maybeSingle();

    if (maybeUserErr) throw maybeUserErr;

    if (!maybeUser) {
      const { error: createUserErr } = await supabase
        .from("users")
        .insert([{ id: user_id, email: "", name: "" }]);
      if (createUserErr) throw createUserErr;
    }

    // 2️⃣ Ensure wallet exists
    let { data: wallet, error: walletErr } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id)
      .eq("currency", currency || "INR")
      .maybeSingle();

    if (walletErr) throw walletErr;

    if (!wallet) {
      const { data: newWallet, error: newWalletErr } = await supabase
        .from("wallets")
        .insert([{ user_id, currency: currency || 'INR', balance: 0 }])
        .select()
        .maybeSingle();

      if (newWalletErr) throw newWalletErr;
      wallet = newWallet;
    }

    // 3️⃣ Compute new balance
    const newBalance =
      type === 'deposit'
        ? Number(wallet.balance) + Number(amount)
        : Number(wallet.balance) - Number(amount);

    if (newBalance < 0) throw new Error("Insufficient balance");

    // 4️⃣ Update wallet
    const { error: updateErr } = await supabase
      .from("wallets")
      .update({ balance: newBalance })
      .eq("id", wallet.id);
    if (updateErr) throw updateErr;

    // 5️⃣ Insert transaction log
    await supabase.from("transactions").insert([
      {
        id: uuidv4(),
        user_id,
        type,
        amount,
        currency: currency || "INR",
        status: "completed",
      },
    ]);

    await logAdminAction(user_id, type, { amount, currency });

    res.json({ success: true, balance: newBalance });
  } catch (err) {
    console.log("POST /transaction error:", err);
    res.status(400).json({ success: false, error: err?.message });
  }
});

// ------------------------------------------------------
// BUY
// ------------------------------------------------------
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, amount } = req.body;
    if (!user_id || !symbol || !amount || amount <= 0)
      throw new Error("Missing or invalid user_id, symbol, or amount");
    if (!uuidValidate(user_id)) throw new Error("Invalid UUID for user_id");

    // Ensure user exists in users table
    let { data: user } = await supabase.from('users')
      .select('*').eq('id', user_id).maybeSingle();

    if (!user) {
      await supabase.from('users').insert([{ id: user_id, email: "", name: "" }]);
    }

    // Ensure wallet exists
    let { data: wallet } = await supabase.from('wallets')
      .select('*').eq('user_id', user_id).eq('currency', 'INR').maybeSingle();

    if (!wallet) {
      await supabase.from('wallets').insert([{ user_id, currency: 'INR', balance: 0 }]);
    }

    // Check token
    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('*')
      .eq('symbol', symbol)
      .maybeSingle();

    if (tokenErr) throw tokenErr;
    if (!token) throw new Error("Token not found");

    // Use RPC
    const { error } = await supabase.rpc("buy_token_by_amount", {
      p_user_id: user_id,
      p_symbol: symbol,
      p_amount: amount,
    });

    if (error) throw error;

    await logAdminAction(user_id, "buy_token", { symbol, amount });

    res.json({ success: true, message: "Token bought successfully" });
  } catch (err) {
    console.log("POST /buy error:", err);
    res.status(400).json({ success: false, error: err?.message });
  }
});

// ------------------------------------------------------
// SELL
// ------------------------------------------------------
app.post('/sell', async (req, res) => {
  try {
    const { user_id, symbol, quantity } = req.body;
    if (!user_id || !symbol || !quantity || quantity <= 0)
      throw new Error("Missing or invalid user_id, symbol, or quantity");
    if (!uuidValidate(user_id)) throw new Error("Invalid UUID for user_id");

    // Ensure user exists
    let { data: user } = await supabase.from('users')
      .select('*').eq('id', user_id).maybeSingle();

    if (!user) {
      await supabase.from('users').insert([{ id: user_id, email: "", name: "" }]);
    }

    // Ensure wallet exists
    let { data: wallet } = await supabase.from('wallets')
      .select('*').eq('user_id', user_id).eq('currency', 'INR').maybeSingle();

    if (!wallet) {
      await supabase.from('wallets').insert([{ user_id, currency: 'INR', balance: 0 }]);
    }

    const { error } = await supabase.rpc("sell_token", {
      p_user_id: user_id,
      p_symbol: symbol,
      p_sell_qty: quantity,
    });

    if (error) throw error;

    await logAdminAction(user_id, "sell_token", { symbol, quantity });

    res.json({ success: true, message: "Token sold successfully" });
  } catch (err) {
    console.log("POST /sell error:", err);
    res.status(400).json({ success: false, error: err?.message });
  }
});

// ------------------------------------------------------
// PUBLIC TOKEN LIST
// ------------------------------------------------------
app.get('/public-tokens/:user_id', async (req, res) => {
  try {
    let { user_id } = req.params;
    if (!user_id || user_id === 'guest' || user_id === '<user_id>') user_id = null;

    const { data: rpcData, error: rpcError } = await supabase.rpc(
      "get_public_tokens",
      { p_user_id_text: user_id }
    );

    if (!rpcError) return res.json({ success: true, tokens: rpcData });

    const { data: tokens, error } = await supabase.from('tokens').select('symbol, name, price');
    if (error) throw error;

    res.json({ success: true, tokens });

  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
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
    if (!data) return res.status(404).json({ success: false, error: "Token not found" });
    if (error) throw error;

    res.json({ success: true, ...data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ------------------------------------------------------
// BALANCE
// ------------------------------------------------------
app.get('/balance/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    const { data: wallets } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id);

    res.json({ success: true, wallets });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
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
    res.status(400).json({ success: false, error: err.message });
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
    res.status(400).json({ success: false, error: err.message });
  }
});

// ------------------------------------------------------
// START SERVER
// ------------------------------------------------------
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
