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
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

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

//middleware
async function requireAuth(req, res, next) {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) throw new Error("Missing token");

    const authClient = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY,
      {
        global: {
          headers: { Authorization: `Bearer ${token}` }
        }
      }
    );

    const { data, error } = await authClient.auth.getUser();
    if (error || !data?.user) throw new Error("Invalid token");

    req.user = data.user;
    req.authClient = authClient;
    next();
  } catch {
    res.status(401).json({ success: false, error: "Unauthorized" });
  }
}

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
      email_confirm: true,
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
// SIGNUP COMPLETE
// =======================
app.post('/signup-complete', async (req, res) => {
  try {
    const { user_id, name, password } = req.body;

    if (!user_id || !uuidValidate(user_id)) {
      throw new Error("Invalid user_id");
    }

    // 1️⃣ Update password (optional)
    if (password) {
      const { error: passErr } = await supabase.auth.admin.updateUserById(
        user_id,
        { password }
      );
      if (passErr) throw passErr;
    }

    // 2️⃣ Update public.users
    const { error: userErr } = await supabase
      .from('users')
      .upsert([{ id: user_id, name }], { onConflict: ['id'] });

    if (userErr) throw userErr;

    // 3️⃣ Ensure wallet exists
    await supabase
      .from('wallets')
      .upsert(
        [{ user_id, currency: 'INR', balance: 0 }],
        { onConflict: ['user_id', 'currency'] }
      );

    await logAdminAction(user_id, "signup_complete", { name });

    res.json({
      success: true,
      message: "Signup completed successfully",
      user_id
    });

  } catch (err) {
    res.status(400).json({
      success: false,
      error: err.message
    });
  }
});
// =======================
// FORGOT PASSWORD
// =======================
app.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) throw new Error("Email required");

    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${process.env.FRONTEND_URL}/reset-password`
    });

    if (error) throw error;

    res.json({
      success: true,
      message: "Password reset link sent"
    });

  } catch (err) {
    res.status(400).json({
      success: false,
      error: err.message
    });
  }
});
// =======================
// RESET PASSWORD (FROM LINK)
// =======================
app.post('/reset-password', async (req, res) => {
  try {
    const { access_token, new_password } = req.body;

    if (!access_token || !new_password) {
      throw new Error("access_token and new_password required");
    }

    // Create client using ANON KEY
    const client = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY,
      {
        global: {
          headers: {
            Authorization: `Bearer ${access_token}`
          }
        }
      }
    );

    // Update password
    const { error } = await client.auth.updateUser({
      password: new_password
    });

    if (error) throw error;

    res.json({
      success: true,
      message: "Password reset successful"
    });

  } catch (err) {
    res.status(400).json({
      success: false,
      error: err.message
    });
  }
});

// =======================
// LOGIN (EMAIL + PASSWORD)
// =======================
app.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      throw new Error("Email and password are required");
    }

    // 1️⃣ Authenticate user
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password
    });

    if (error) throw error;

    const user = data.user;
    const session = data.session;

    if (!user || !session) {
      throw new Error("Login failed");
    }

    // 2️⃣ Fetch user profile safely
    const { data: profile, error: profileErr } = await supabase
      .from('users')
      .select('*')
      .eq('id', user.id)
      .maybeSingle();

    if (profileErr) throw profileErr;

    // 🧠 AUTO-HEAL: create public.users row if missing
    let safeProfile = profile;

    if (!safeProfile) {
      const { data: created, error: createErr } = await supabase
        .from('users')
        .insert([{
          id: user.id,
          email: user.email,
          name: user.user_metadata?.name || null
        }])
        .select()
        .maybeSingle();

      if (createErr) throw createErr;
      safeProfile = created;
    }

    // 3️⃣ Fetch wallets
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
        name: safeProfile.name,
        is_premium: safeProfile.is_premium,
        premium_expiry: safeProfile.premium_expiry
      },
      wallets,
      access_token: session.access_token,
      refresh_token: session.refresh_token
    });

  } catch (err) {
    res.status(401).json({
      success: false,
      error: err.message
    });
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
    if (!user_id || !uuidValidate(user_id))
      throw new Error("Invalid user_id");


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

    if (!user_id || !uuidValidate(user_id))
      throw new Error("Invalid user_id");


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

    if (!user_id || !uuidValidate(user_id))
      throw new Error("Invalid user_id");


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
    if (!user_id || !uuidValidate(user_id)) {
      return res.status(400).json({
        success: false,
        error: "Invalid user_id"
        });
      }  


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
// UPDATE PROFILE (SECURE)
// =======================
app.post('/user/update-info-secure', requireAuth, async (req, res) => {
  try {
    const { name, email, new_password } = req.body;
    const user = req.user;

    // 🔐 Update password
    if (new_password) {
      const { error } = await req.authClient.auth.updateUser({
        password: new_password
      });
      if (error) throw error;
    }

    // 📧 Update email (Supabase handles verification)
    if (email && email !== user.email) {
      const { error } = await req.authClient.auth.updateUser({ email });
      if (error) throw error;
    }

    // 🧾 Update name
    if (name) {
      const { error } = await supabase
        .from("users")
        .update({ name })
        .eq("id", user.id);
      if (error) throw error;
    }

    res.json({
      success: true,
      message: "Profile updated successfully"
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      error: err.message
    });
  }
});


// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
