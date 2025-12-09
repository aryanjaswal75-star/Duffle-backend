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
// USERS
// ------------------------------------------------------
// ------------------------------------------------------
// USERS (CREATE)
// ------------------------------------------------------
app.post('/users', async (req, res) => {
  try {
    const { email, name, password } = req.body;
    if (!email || !password) return res.status(400).json({ success: false, error: "Missing email or password" });

    // Create user in Auth
    const { data: authUser, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { name }
    });
    console.log({ authErr, authUser });
    if (authErr) throw authErr;

    const id = authUser.id; // ✅ assign ID

    // Upsert into users table
    const { error: userErr } = await supabase
      .from('users')
      .upsert([{ id, email, name }], { onConflict: ['id'] });
    if (userErr) throw userErr;

    // Upsert wallet
    const { error: walletErr } = await supabase
      .from('wallets')
      .upsert([{ user_id: id, currency: 'INR', balance: 0 }], { onConflict: ['user_id', 'currency'] });
    if (walletErr) throw walletErr;

    await logAdminAction(email, 'create_user', { id, name });
    res.json({ success: true, message: 'User created in Auth, users table, and wallet', id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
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

    let { data: wallet, error: walletErr } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id)
      .eq("currency", currency || "INR")
      .maybeSingle();
    if (walletErr) throw walletErr;

    // If wallet missing, create it
    if (!wallet) {
      const { data: newWallet, error: newWalletErr } = await supabase
        .from("wallets")
        .insert([{ user_id, currency: currency || 'INR', balance: 0 }])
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
      .update({ balance: newBalance })
      .eq("id", wallet.id);
    if (updateErr) throw updateErr;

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
    res.status(400).json({ success: false, error: err?.message });
  }
});

// ------------------------------------------------------
// BUY
// ------------------------------------------------------
// ------------------------------------------------------
// BUY
// ------------------------------------------------------
// ------------------------------------------------------
// BUY
// ------------------------------------------------------
app.post('/buy', async (req, res) => {
  try {
    const { email, user_id, name, symbol, amount } = req.body;

    if (!symbol || amount === undefined || amount <= 0)
      throw new Error("Missing or invalid symbol or amount");

    if (!user_id && !email) throw new Error("Missing user_id or email to create user");

    let authUser;

    // 1️⃣ Check if user exists in Supabase Auth
    if (user_id) {
      const { data, error } = await supabase.auth.admin.getUserById(user_id);
      if (error) throw error;
      authUser = data;
    }

    // 2️⃣ If user not found in Auth, create it using email
    if (!authUser) {
      if (!email) throw new Error("Cannot create Auth user without email");
      const { data: newAuthUser, error: createErr } = await supabase.auth.admin.createUser({
        email,
        password: "TempPassword123!", // you can change this or require from client
        email_confirm: true,
        user_metadata: { name: name || "" },
      });
      if (createErr) throw createErr;
      authUser = newAuthUser;
    }

    const finalUserId = authUser.id;

    // 3️⃣ Ensure user exists in users table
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

    // 4️⃣ Ensure wallet exists
    const { data: wallet } = await supabase.from('wallets')
      .select('*')
      .eq('user_id', finalUserId)
      .eq('currency', 'INR')
      .maybeSingle();

    if (!wallet) {
      await supabase.from('wallets').insert([{ user_id: finalUserId, currency: 'INR', balance: 0 }]);
    }

    // 5️⃣ Check token exists
    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('symbol, price, threshold, max_buy_limit, increase_percentage')
      .eq('symbol', symbol)
      .maybeSingle();

    if (!token) throw new Error("Token not found");
    if (tokenErr) throw tokenErr;
    if (token.threshold <= 0) throw new Error("Threshold reached");

    // 6️⃣ Call RPC to buy token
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

// ------------------------------------------------------
// SELL
// ------------------------------------------------------
app.post('/sell', async (req, res) => {
  try {
    const { email, user_id, name, symbol, quantity } = req.body;

    if (!symbol || quantity === undefined || quantity <= 0)
      throw new Error("Missing or invalid symbol or quantity");

    if (!user_id && !email) throw new Error("Missing user_id or email to create user");

    let authUser;

    // 1️⃣ Check if user exists in Supabase Auth
    if (user_id) {
      const { data, error } = await supabase.auth.admin.getUserById(user_id);
      if (error) throw error;
      authUser = data;
    }

    // 2️⃣ If user not found in Auth, create it using email
    if (!authUser) {
      if (!email) throw new Error("Cannot create Auth user without email");
      const { data: newAuthUser, error: createErr } = await supabase.auth.admin.createUser({
        email,
        password: "TempPassword123!",
        email_confirm: true,
        user_metadata: { name: name || "" },
      });
      if (createErr) throw createErr;
      authUser = newAuthUser;
    }

    const finalUserId = authUser.id;

    // 3️⃣ Ensure user exists in users table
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

    // 4️⃣ Ensure wallet exists
    const { data: wallet } = await supabase.from('wallets')
      .select('*')
      .eq('user_id', finalUserId)
      .eq('currency', 'INR')
      .maybeSingle();

    if (!wallet) {
      await supabase.from('wallets').insert([{ user_id: finalUserId, currency: 'INR', balance: 0 }]);
    }

    // 5️⃣ Check token exists
    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('symbol, price')
      .eq('symbol', symbol)
      .maybeSingle();

    if (!token) throw new Error("Token not found");
    if (tokenErr) throw tokenErr;

    // 6️⃣ Call RPC to sell token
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


    // 3️⃣ Ensure wallet exists
    const { data: wallet } = await supabase.from('wallets')
      .select('*')
      .eq('user_id', user_id)
      .eq('currency', 'INR')
      .maybeSingle();

    if (!wallet) {
      await supabase.from('wallets').insert([{ user_id, currency: 'INR', balance: 0 }]);
      console.log("✅ Wallet created");
    }

    // 4️⃣ Check token exists
    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('symbol, price')
      .eq('symbol', symbol)
      .maybeSingle();

    if (!token) throw new Error("Token not found");
    if (tokenErr) throw tokenErr;

    // 5️⃣ Call RPC to sell token
    const { error } = await supabase.rpc("sell_token", {
      p_user_id: user_id,
      p_symbol: symbol,
      p_sell_qty: quantity,
    });
    if (error) throw error;

    await logAdminAction(user_id, "sell_token", { symbol, quantity });

    res.json({ success: true, message: "Token sold successfully" });
  } catch (err) {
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
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/public_tokens/:user_id', (req, res) => {
  req.url = req.url.replace('/public_tokens', '/public-tokens');
  app._router.handle(req, res);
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
