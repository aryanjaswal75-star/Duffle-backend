// server.js
import 'dotenv/config.js';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4, validate as uuidValidate } from 'uuid';
import nodemailer from 'nodemailer';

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
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false }
});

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
{
    "success": false,
    "error": "Database error creating new user"
}
// =======================
// SIGNUP / CREATE USER
// =======================
app.post('/auth/signup', async (req, res) => {
  try {
    const { name, email, password, confirm_password } = req.body;

    // 1️⃣ Basic validation
    if (!name || !email || !password || !confirm_password)
      return res.status(400).json({ success: false, error: "All fields are required" });

    if (password !== confirm_password)
      return res.status(400).json({ success: false, error: "Passwords do not match" });

    // 2️⃣ Check if user already exists
    const { data: existingUser, error: checkErr } = await supabase
      .from('users')
      .select('id')
      .eq('email', email)
      .single();

    if (checkErr && checkErr.code !== 'PGRST116') {
      console.error("Supabase check error:", checkErr);
      return res.status(500).json({ success: false, error: "Database error checking user" });
    }

    if (existingUser)
      return res.status(400).json({ success: false, error: "Email already registered" });

    // 3️⃣ Create Auth user
    const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password,
      user_metadata: { name }
    });

    if (authErr) {
      console.error("Supabase Auth Error:", authErr);
      return res.status(500).json({ success: false, error: authErr.message || "Error creating auth user" });
    }

    const userId = authData.user.id;

    // 4️⃣ Insert into public.users table
    const { error: userErr } = await supabase
      .from('users')
      .insert([{ id: userId, name, email, is_verified: false }]);

    if (userErr) {
      console.error("Supabase users table error:", userErr);
      return res.status(500).json({ success: false, error: "Database error creating new user" });
    }

    // 5️⃣ Create wallet
    const { error: walletErr } = await supabase
      .from('wallets')
      .insert([{ user_id: userId, currency: 'INR', balance: 0 }]);

    if (walletErr) {
      console.error("Supabase wallets error:", walletErr);
      return res.status(500).json({ success: false, error: "Database error creating wallet" });
    }

    res.json({ success: true, message: "User created successfully", user_id: userId });

  } catch (err) {
    console.error("Signup endpoint error:", err);
    res.status(500).json({ success: false, error: err.message || err });
  }
});

// =======================
// LOGIN
// =======================
app.post('/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) throw new Error("Email and password are required");

    // Fetch user from Supabase
    const { data: user } = await supabase.from('users').select('*').eq('email', email).single();
    if (!user) throw new Error("Invalid email or password");

    // Compare password (if using bcrypt)
    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) throw new Error("Invalid email or password");

    // Login succeeds regardless of is_verified
    res.json({
      success: true,
      user: { id: user.id, name: user.name, email: user.email }
    });

  } catch (err) {
    res.status(401).json({ success: false, error: err.message });
  }
});

// Request password reset
app.post('/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    const { data: user } = await supabase.from('users').select('*').eq('email', email).single();
    if (!user) throw new Error("Email not found");

    const token = uuidv4();
    const expiresAt = new Date(Date.now() + 1*60*60*1000); // 1h
    await supabase.from('password_resets').insert([{ user_id: user.id, token, expires_at: expiresAt }]);

    await sendEmail(email, 'Reset Your Password', `Click here to reset: ${process.env.FRONTEND_URL}/reset-password/${token}`);
    res.json({ success: true, message: "Password reset link sent to your email" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Reset password endpoint
app.post('/auth/reset-password/:token', async (req, res) => {
  try {
    const { token } = req.params;
    const { new_password } = req.body;

    const { data: record } = await supabase.from('password_resets')
      .select('*')
      .eq('token', token)
      .eq('used', false)
      .single();
    if (!record || new Date(record.expires_at) < new Date()) throw new Error("Invalid or expired link");

    await supabase.from('users').update({ password: new_password }).eq('id', record.user_id);
    await supabase.from('password_resets').update({ used: true }).eq('id', record.id);

    res.json({ success: true, message: "Password reset successfully" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});


// =======================
// UPDATE USER
// =======================
app.patch('/auth/update', async (req, res) => {
  try {
    const { email, current_password, name, new_email, new_password } = req.body;

    if (!email || !current_password) throw new Error("Email and current password are required");

    // 1️⃣ Login user to verify current password
    const { data: loginData, error: loginErr } = await supabase.auth.signInWithPassword({
      email,
      password: current_password
    });
    if (loginErr) throw new Error("Invalid email or password");

    const user = loginData.user;
    const user_id = user.id;

    // 2️⃣ Update name
    if (name) {
      const { error: nameErr } = await supabase.from('users').update({ name }).eq('id', user_id);
      if (nameErr) throw nameErr;

      await supabase.auth.updateUser({ data: { name } });
    }

    // 3️⃣ Update email
    if (new_email) {
      // Update email in Auth
      const { error: emailErr } = await supabase.auth.updateUser({ email: new_email });
      if (emailErr) throw emailErr;

      // Update email in public.users
      const { error: userEmailErr } = await supabase.from('users').update({ email: new_email }).eq('id', user_id);
      if (userEmailErr) throw userEmailErr;
    }

    // 4️⃣ Update password
    if (new_password) {
      const { error: pwErr } = await supabase.auth.updateUser({ password: new_password });
      if (pwErr) throw pwErr;
    }

    res.json({ success: true, message: "User updated successfully", user_id });

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// USERS
// =======================
// updated /users route (replace your existing one)
app.post('/users', async (req, res) => {
  try {
    const { email, name, password } = req.body;
    if (!email) return res.status(400).json({ success: false, error: "Missing email" });

    // Create the auth user first
    let authUser = null;
    let { data: createData, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password: password || Math.random().toString(36).slice(-12),
      user_metadata: { name }
    });

    if (authErr) {
      // If email already exists, fetch the existing auth user instead of failing
      if (authErr.message && authErr.message.includes('already')) {
        const { data: existing, error: fetchErr } = await supabase.auth.admin.listUsers({ search: email });
        if (fetchErr || !existing?.users?.length) throw authErr;

        authUser = existing.users[0];
      } else {
        throw authErr;
      }
    } else {
      authUser = createData.user;
    }

    const userId = authUser.id;

    // Insert into public.users table
    const { error: userErr } = await supabase
      .from('users')
      .upsert([{ id: userId, email, name }], { onConflict: ['id'] });

    if (userErr) throw userErr;

    // Create wallet if not exists
    const { error: walletErr } = await supabase
      .from('wallets')
      .upsert([{ user_id: userId, currency: 'INR', balance: 0 }], { onConflict: ['user_id', 'currency'] });

    if (walletErr) throw walletErr;

    await logAdminAction(email, 'create_user', { id: userId, name });

    res.json({ success: true, message: 'Auth user + public user + wallet created', user_id: userId });

  } catch (err) {
    console.error('Create user error:', err);
    res.status(400).json({ success: false, error: err?.message || err });
  }
});
// =======================
// TRADES LOG
// =======================
app.get('/trades/:user_id', async (req, res) => {
  try {
    let { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { data, error } = await supabase
      .from('trades')
      .select(`
        id,
        symbol,
        side,
        quantity,
        price,
        fee,
        total_amount,
        status,
        created_at
      `)
      .eq('user_id', user_id)
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.json({ success: true, trades: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// TRANSACTION: deposit / withdraw
// =======================
app.post('/transaction', async (req, res) => {
  try {
    let { user_id, type, amount, currency } = req.body;
    if (!type || !amount) throw new Error("Missing type or amount");
    if (!['deposit', 'withdraw'].includes(type)) throw new Error("Invalid transaction type");

    // Generate UUID if missing or invalid
    if (!user_id || !uuidValidate(user_id)) user_id = uuidv4();

    // Ensure wallet exists
    let { data: wallet } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id)
      .eq("currency", currency || "INR")
      .maybeSingle();

    if (!wallet) {
      const { data: newWallet, error: newWalletErr } = await supabase
        .from("wallets")
        .insert([{ user_id, currency: currency || 'INR', balance: 0 }])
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

    res.json({ success: true, balance: newBalance, user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// BUY
// =======================
app.post('/buy', async (req, res) => {
  try {
    let { user_id, symbol, amount } = req.body;
    if (!symbol || amount === undefined || amount <= 0) throw new Error("Missing or invalid symbol or amount");

    if (!user_id || !uuidValidate(user_id)) user_id = uuidv4();

    // Ensure user exists
    const { data: user } = await supabase.from('users').select('*').eq('id', user_id).maybeSingle();
    if (!user) await supabase.from('users').insert([{ id: user_id, email: '', name: '' }]);

    // Ensure wallet exists
    const { data: wallet } = await supabase.from('wallets').select('*').eq('user_id', user_id).eq('currency', 'INR').maybeSingle();
    if (!wallet) await supabase.from('wallets').insert([{ user_id, currency: 'INR', balance: 0 }]);

    // Check token exists
    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('symbol, price, threshold')
      .eq('symbol', symbol)
      .maybeSingle();
    if (!token) throw new Error("Token not found");
    if (tokenErr) throw tokenErr;
    if (token.threshold <= 0) throw new Error("Threshold reached");

    const { error } = await supabase.rpc("buy_token_by_amount", { p_user_id: user_id, p_symbol: symbol, p_amount: amount });
    if (error) throw error;

    await logAdminAction(user_id, "buy_token", { symbol, amount });

    res.json({ success: true, message: "Token bought successfully", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// SELL
// =======================
app.post('/sell', async (req, res) => {
  try {
    let { user_id, symbol, quantity } = req.body;
    if (!symbol || quantity === undefined || quantity <= 0) throw new Error("Missing or invalid symbol or quantity");

    if (!user_id || !uuidValidate(user_id)) user_id = uuidv4();

    // Ensure user exists
    const { data: user } = await supabase.from('users').select('*').eq('id', user_id).maybeSingle();
    if (!user) await supabase.from('users').insert([{ id: user_id, email: '', name: '' }]);

    // Ensure wallet exists
    const { data: wallet } = await supabase.from('wallets').select('*').eq('user_id', user_id).eq('currency', 'INR').maybeSingle();
    if (!wallet) await supabase.from('wallets').insert([{ user_id, currency: 'INR', balance: 0 }]);

    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('symbol, price')
      .eq('symbol', symbol)
      .maybeSingle();
    if (!token) throw new Error("Token not found");
    if (tokenErr) throw tokenErr;

    const { error } = await supabase.rpc("sell_token", { p_user_id: user_id, p_symbol: symbol, p_sell_qty: quantity });
    if (error) throw error;

    await logAdminAction(user_id, "sell_token", { symbol, quantity });

    res.json({ success: true, message: "Token sold successfully", user_id });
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

    if (!user_id) return res.json({ success: true, tokens: tokens.map(t => ({ ...t, user_quantity: 0 })) });

    const { data: holdings } = await supabase
      .from('trades')
      .select('symbol, quantity')
      .eq('user_id', user_id)
      .eq('status', 'active');

    const map = {};
    (holdings || []).forEach(h => { map[h.symbol] = (map[h.symbol] || 0) + Number(h.quantity); });

    res.json({ success: true, tokens: tokens.map(t => ({ ...t, user_quantity: map[t.symbol] || 0 })) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/public_tokens/:user_id', (req, res) => {
  req.url = req.url.replace('/public_tokens', '/public-tokens');
  app._router.handle(req, res);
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
    let { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) user_id = uuidv4();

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
    let { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) user_id = uuidv4();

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
// APPLY REVIEW PREMIUM
// =======================
app.post('/premium/review', async (req, res) => {
  try {
    let { user_id } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { error } = await supabase.rpc("apply_review_premium", { p_user_id: user_id });
    if (error) throw error;

    await logAdminAction(user_id, "apply_review_premium");

    res.json({ success: true, message: "Review premium applied", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});
// =======================
// APPLY PAID PLAN
// =======================
app.post('/premium/paid', async (req, res) => {
  try {
    let { user_id, days } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!days || days <= 0) throw new Error("Invalid number of days");

    const { error } = await supabase.rpc("apply_paid_plan", { p_user_id: user_id, p_days: days });
    if (error) throw error;

    await logAdminAction(user_id, "apply_paid_plan", { days });

    res.json({ success: true, message: `Paid plan applied for ${days} days`, user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});
// =======================
// PURCHASE PAID PLAN
// =======================
app.post('/premium/purchase', async (req, res) => {
  try {
    let { user_id, amount } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!amount || amount <= 0) throw new Error("Invalid amount");

    const { error } = await supabase.rpc("purchase_paid_plan", { p_user_id: user_id, p_amount: amount });
    if (error) throw error;

    await logAdminAction(user_id, "purchase_paid_plan", { amount });

    res.json({ success: true, message: "Paid plan purchased successfully", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});
// =======================
// APPLY REFERRAL PREMIUM
// =======================
app.post('/premium/referral', async (req, res) => {
  try {
    let { referrer_id, referee_id } = req.body;
    if (!referrer_id || !uuidValidate(referrer_id)) throw new Error("Invalid referrer_id");
    if (!referee_id || !uuidValidate(referee_id)) throw new Error("Invalid referee_id");

    const { error } = await supabase.rpc("apply_referral_premium_safe", { p_referrer: referrer_id, p_referee: referee_id });
    if (error) throw error;

    await logAdminAction(referrer_id, "apply_referral_premium", { referee_id });

    res.json({ success: true, message: "Referral premium applied", referrer_id, referee_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});
// =======================
// RAZORPAY CREDIT WALLET
// =======================
app.post('/razorpay/webhook', async (req, res) => {
  try {
    const { payload } = req.body;
    // Verify signature here if needed
    const paymentId = payload?.payment?.entity?.id;
    if (!paymentId) throw new Error("Invalid Razorpay webhook payload");

    // Update razorpay_payments.status to 'paid'
    await supabase.from('razorpay_payments')
      .update({ status: 'paid' })
      .eq('razorpay_payment_id', paymentId);

    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});
// =======================
// USER PORTFOLIO
// =======================
app.get('/portfolio/:user_id', async (req, res) => {
  try {
    let { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    // 1️⃣ Wallets
    const { data: wallets, error: walletErr } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user_id);
    if (walletErr) throw walletErr;

    // 2️⃣ Active Trades
    const { data: trades, error: tradesErr } = await supabase
      .from('trades')
      .select('symbol, side, quantity, price, total_amount')
      .eq('user_id', user_id)
      .eq('status', 'active');
    if (tradesErr) throw tradesErr;

    // 3️⃣ Aggregate trades per token
    const tokenMap = {};
    trades.forEach(tr => {
      if (!tokenMap[tr.symbol]) tokenMap[tr.symbol] = { bought: 0, sold: 0, net_qty: 0, avg_price: 0 };
      
      if (tr.side === 'buy') {
        tokenMap[tr.symbol].bought += Number(tr.quantity);
        tokenMap[tr.symbol].avg_price += Number(tr.price) * Number(tr.quantity);
      }
      if (tr.side === 'sell') {
        tokenMap[tr.symbol].sold += Number(tr.quantity);
      }
    });

    // Calculate net quantity and weighted avg price
    Object.keys(tokenMap).forEach(symbol => {
      const t = tokenMap[symbol];
      t.net_qty = t.bought - t.sold;
      t.avg_price = t.bought ? +(t.avg_price / t.bought).toFixed(2) : 0;
    });

    // 4️⃣ Current token prices
    const { data: tokenPrices } = await supabase
      .from('tokens')
      .select('symbol, price');

    // Map current prices
    const priceMap = {};
    (tokenPrices || []).forEach(t => priceMap[t.symbol] = Number(t.price));

    // 5️⃣ Calculate total value per token
    const portfolio = Object.keys(tokenMap).map(symbol => ({
      symbol,
      net_quantity: tokenMap[symbol].net_qty,
      avg_buy_price: tokenMap[symbol].avg_price,
      current_price: priceMap[symbol] || 0,
      total_value: +(tokenMap[symbol].net_qty * (priceMap[symbol] || 0)).toFixed(2)
    }));

    // 6️⃣ Total portfolio value
    const totalPortfolioValue = portfolio.reduce((acc, t) => acc + t.total_value, 0);

    res.json({
      success: true,
      wallets,
      portfolio,
      total_portfolio_value: totalPortfolioValue
    });

  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});


// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
