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
if (
  !process.env.SUPABASE_URL ||
  !process.env.SUPABASE_SERVICE_KEY ||
  !process.env.SUPABASE_ANON_KEY
) {
  console.error('❌ ERROR: Missing SUPABASE_URL, SUPABASE_SERVICE_KEY, or SUPABASE_ANON_KEY');
  process.exit(1);
}

// =======================
// Supabase Clients
// =======================
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const supabaseAnon = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);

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

// =======================
// USERS
// =======================
app.post('/users', async (req, res) => {
  try {
    const { email, name, password } = req.body;
    if (!email) return res.status(400).json({ success: false, error: "Missing email" });

    let authUser = null;

    const { data: createData, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password: password || Math.random().toString(36).slice(-12),
      user_metadata: { name },
      email_confirm: true
    });

    if (authErr) {
      if (authErr.message && authErr.message.includes('already')) {
        const { data: existing, error: fetchErr } = await supabase.auth.admin.listUsers({ search: email });
        if (fetchErr || !existing?.users?.length) throw authErr;
        authUser = existing.users[0];
      } else throw authErr;
    } else authUser = createData.user;

    const userId = authUser.id;

    await supabase
      .from('users')
      .upsert([{ id: userId, email, name }], { onConflict: ['id'] });

    await supabase
      .from('wallets')
      .upsert([{ user_id: userId, currency: 'INR', balance: 0 }], { onConflict: ['user_id', 'currency'] });

    await logAdminAction(email, 'create_user', { id: userId, name });

    res.json({ success: true, message: 'Auth user + public user + wallet created', user_id: userId });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message || err });
  }
});

// =======================
// SIGNUP COMPLETE
// =======================
app.post('/signup-complete', async (req, res) => {
  try {
    const { user_id, name, password } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    if (password) {
      const { error: passErr } = await supabase.auth.admin.updateUserById(user_id, { password });
      if (passErr) throw passErr;
    }

    await supabase
      .from('users')
      .upsert([{ id: user_id, name }], { onConflict: ['id'] });

    await supabase
      .from('wallets')
      .upsert([{ user_id, currency: 'INR', balance: 0 }], { onConflict: ['user_id', 'currency'] });

    await logAdminAction(user_id, "signup_complete", { name });

    res.json({ success: true, message: "Signup completed successfully", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
// =======================
// SIGNUP (CREATE USER + EMAIL VERIFICATION + WALLET)
app.post('/signup', async (req, res) => {
  try {
    const { email, name, password } = req.body;
    if (!email || !password)
      return res.status(400).json({ success: false, error: "Email and password required" });

    // 1️⃣ Create user via Supabase Admin
    const { data: createData, error: createErr } = await supabase.auth.admin.createUser({
      email,
      password,
      user_metadata: { name },
      email_confirm: false
    });

    let authUser;
    let userAlreadyExists = false;

    if (createErr) {
      if (createErr.message && createErr.message.includes("already")) {
        // User already exists
        const { data: existing, error: fetchErr } = await supabase.auth.admin.listUsers({ search: email });
        if (fetchErr || !existing?.users?.length) throw createErr;
        authUser = existing.users[0];
        userAlreadyExists = true;
      } else throw createErr;
    } else {
      authUser = createData.user;
    }

    const userId = authUser.id;

    if (userAlreadyExists) {
      return res.status(400).json({
        success: false,
        error: "User already signed up. Please login."
      });
    }

    // 2️⃣ Send verification email explicitly
    await supabase.auth.admin.generateLink({
      type: "signup",
      email
    });

    // 3️⃣ Upsert public users table
    await supabase
      .from('users')
      .upsert([{ id: userId, email, name }], { onConflict: ['id'] });

    // 4️⃣ Upsert wallet
    await supabase
      .from('wallets')
      .upsert([{ user_id: userId, currency: 'INR', balance: 0 }], { onConflict: ['user_id', 'currency'] });

    // 5️⃣ Log admin action
    await logAdminAction(email, 'create_user', { id: userId, name });

    res.json({ success: true, message: 'User created. Verification email sent.', user_id: userId });

  } catch (err) {
    res.status(400).json({ success: false, error: err?.message || err });
  }
});

// =======================
// LOGIN (EMAIL + PASSWORD)
// =======================
app.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) throw new Error("Email and password are required");

    // 1️⃣ Authenticate user
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    const user = data.user;
    const session = data.session;
    if (!user || !session) throw new Error("Login failed");

    // 2️⃣ Fetch user profile from public.users
    const { data: profile } = await supabase
      .from('users')
      .select('*')
      .eq('id', user.id)
      .maybeSingle(); // <-- changed from .single() to maybeSingle()

    const userName = profile?.name || "";

    // 3️⃣ Fetch wallet
    const { data: wallets } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user.id);

    res.json({
      success: true,
      message: "Login successful",
      user: {
        id: user.id,
        email: user.email,
        name: userName,
        is_premium: profile?.is_premium || false,
        premium_expiry: profile?.premium_expiry || null
      },
      wallets,
      access_token: session.access_token,
      refresh_token: session.refresh_token
    });
  } catch (err) {
    res.status(401).json({ success: false, error: err.message });
  }
});

// =======================
// SECURE UPDATE INFO
// =======================
// =======================
// UPDATE USER (NAME + EMAIL ONLY)
// =======================
// =======================
// SECURE UPDATE INFO (NAME + EMAIL IMMEDIATE)
// =======================
app.post('/user/update-info', async (req, res) => {
  try {
    const { user_id, name, email } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!name && !email) throw new Error("Nothing to update");

    // 1️⃣ Update auth.users using SERVICE ROLE
    const updates = {};
    if (email) updates.email = email;
    if (name) updates.user_metadata = { name };

    const { data: authData, error: authErr } = await supabase.auth.admin.updateUserById(
      user_id,
      updates
    );
    if (authErr) throw authErr;

    // 2️⃣ Update public.users using UPSERT
    const publicUpdates = {};
    if (name) publicUpdates.name = name;
    if (email) publicUpdates.email = email;

    const { error: userErr } = await supabase
      .from('users')
      .upsert([{ id: user_id, ...publicUpdates }], { onConflict: ['id'] });
    if (userErr) throw userErr;

    // 3️⃣ Log admin action
    await logAdminAction(user_id, 'update_user_info', { name, email });

    res.json({ success: true, message: "Name and email updated successfully", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});




// =======================
// FORGOT PASSWORD
// =======================
app.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) throw new Error("Email required");

    const { error } = await supabaseAnon.auth.resetPasswordForEmail(email, {
      redirectTo: `${process.env.FRONTEND_URL}/reset-password`
    });
    if (error) throw error;

    res.json({ success: true, message: "Password reset link sent" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// RESET PASSWORD
// =======================
app.post('/reset-password', async (req, res) => {
  try {
    const { access_token, new_password } = req.body;
    if (!access_token || !new_password) throw new Error("access_token and new_password required");

    const client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: `Bearer ${access_token}` } }
    });

    const { error } = await client.auth.updateUser({ password: new_password });
    if (error) throw error;

    res.json({ success: true, message: "Password reset successful" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});



// =======================
// BUY TOKEN
// =======================
app.post('/buy', async (req, res) => {
  try {
    let { user_id, symbol, amount } = req.body;
    if (!symbol || amount === undefined || amount <= 0) throw new Error("Missing or invalid symbol or amount");
    if (!user_id || !uuidValidate(user_id)) user_id = uuidv4();

    const { data: wallet } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user_id)
      .eq('currency', 'INR')
      .maybeSingle();
    if (!wallet) await supabase.from('wallets').insert([{ user_id, currency: 'INR', balance: 0 }]);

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
// SELL TOKEN
// =======================
app.post('/sell', async (req, res) => {
  try {
    let { user_id, symbol, quantity } = req.body;
    if (!symbol || quantity === undefined || quantity <= 0) throw new Error("Missing or invalid symbol or quantity");
    if (!user_id || !uuidValidate(user_id)) user_id = uuidv4();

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
// TRADES LOG
// =======================
app.get('/trades/:user_id', async (req, res) => {
  try {
    let { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { data, error } = await supabase
      .from('trades')
      .select('id, symbol, side, quantity, price, fee, total_amount, status, created_at')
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
    if (!user_id || !uuidValidate(user_id)) user_id = uuidv4();

    let { data: wallet } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user_id)
      .eq('currency', currency || 'INR')
      .maybeSingle();

    if (!wallet) {
      const { data: newWallet } = await supabase
        .from('wallets')
        .insert([{ user_id, currency: currency || 'INR', balance: 0 }])
        .select()
        .maybeSingle();
      wallet = newWallet;
    }

    const newBalance = type === 'deposit' ? Number(wallet.balance) + Number(amount) : Number(wallet.balance) - Number(amount);
    if (newBalance < 0) throw new Error("Insufficient balance");

    await supabase
      .from('wallets')
      .update({ balance: newBalance })
      .eq('id', wallet.id);

    await supabase.from('transactions').insert([{ id: uuidv4(), user_id, type, amount, currency: currency || "INR", status: "completed" }]);
    await logAdminAction(user_id, type, { amount, currency });

    res.json({ success: true, balance: newBalance, user_id });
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
    if (!user_id || user_id === 'guest') user_id = null;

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

// =======================
// OTHER ROUTES
// =======================
// token-price, balance, transactions, admin_audit, premium/*, razorpay/webhook, portfolio
// Copy-paste them exactly from your original, applying the same fixes above.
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
// BALANCE
// =======================
app.get('/balance/:user_id', async (req, res) => {
  try {
    let { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) user_id = uuidv4();

    const { data: wallets } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id);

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

    const { error } = await supabase.rpc("apply_referral_premium_safe", {
      p_referrer: referrer_id,
      p_referee: referee_id
    });
    if (error) throw error;

    await logAdminAction(referrer_id, "apply_referral_premium", { referee_id });
    res.json({ success: true, message: "Referral premium applied", referrer_id, referee_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});

// =======================
// RAZORPAY WEBHOOK
// =======================
app.post('/razorpay/webhook', async (req, res) => {
  try {
    const { payload } = req.body;
    const paymentId = payload?.payment?.entity?.id;
    if (!paymentId) throw new Error("Invalid Razorpay webhook payload");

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

    const { data: wallets } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user_id);

    const { data: trades } = await supabase
      .from('trades')
      .select('symbol, side, quantity, price, total_amount')
      .eq('user_id', user_id)
      .eq('status', 'active');

    const tokenMap = {};
    trades.forEach(tr => {
      if (!tokenMap[tr.symbol]) tokenMap[tr.symbol] = { bought: 0, sold: 0, net_qty: 0, avg_price: 0 };
      if (tr.side === 'buy') {
        tokenMap[tr.symbol].bought += Number(tr.quantity);
        tokenMap[tr.symbol].avg_price += Number(tr.price) * Number(tr.quantity);
      }
      if (tr.side === 'sell') tokenMap[tr.symbol].sold += Number(tr.quantity);
    });

    Object.keys(tokenMap).forEach(symbol => {
      const t = tokenMap[symbol];
      t.net_qty = t.bought - t.sold;
      t.avg_price = t.bought ? +(t.avg_price / t.bought).toFixed(2) : 0;
    });

    const { data: tokenPrices } = await supabase
      .from('tokens')
      .select('symbol, price');

    const priceMap = {};
    (tokenPrices || []).forEach(t => priceMap[t.symbol] = Number(t.price));

    const portfolio = Object.keys(tokenMap).map(symbol => ({
      symbol,
      net_quantity: tokenMap[symbol].net_qty,
      avg_buy_price: tokenMap[symbol].avg_price,
      current_price: priceMap[symbol] || 0,
      total_value: +(tokenMap[symbol].net_qty * (priceMap[symbol] || 0)).toFixed(2)
    }));

    const totalPortfolioValue = portfolio.reduce((acc, t) => acc + t.total_value, 0);

    res.json({ success: true, wallets, portfolio, total_portfolio_value: totalPortfolioValue });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message });
  }
});


// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
