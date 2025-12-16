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
// =======================
// =======================
app.post('/users', async (req, res) => {
  try {
    const { email, name, password } = req.body;

    if (!email) throw new Error("Missing email");

    // 1️⃣ Create auth user
    const { data: createData, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password: password || Math.random().toString(36).slice(-12),
      email_confirm: true, // 🔴 important
      user_metadata: { name }
    });

    if (authErr) {
      if (authErr.message?.toLowerCase().includes('already')) {
        return res.status(400).json({
          success: false,
          error: "Email already exists, please login"
        });
      }
      throw authErr;
    }

    const userId = createData.user.id;

    // 2️⃣ Ensure public.users exists
    const { error: userInsertErr } = await supabase
      .from('users')
      .upsert([{
        id: userId,
        email,
        name,
        referral_code: `REF${Math.random().toString(36).substring(2, 8).toUpperCase()}` // generate referral code
      }], { onConflict: ['id'] });
    if (userInsertErr) throw userInsertErr;

    // 3️⃣ Ensure wallet exists
    const { data: existingWallet } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', userId)
      .eq('currency', 'INR')
      .maybeSingle();

    if (!existingWallet) {
      const { error: walletErr } = await supabase
        .from('wallets')
        .insert([{ user_id: userId, currency: 'INR', balance: 0 }]);
      if (walletErr) throw walletErr;
    }

    await logAdminAction(email, 'create_user', { id: userId, name });

    res.json({
      success: true,
      message: "Account created. Please verify your email before login.",
      user_id: userId
    });

  } catch (err) {
    res.status(400).json({
      success: false,
      error: err?.message || err
    });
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

    // 2️⃣ Check if email is verified
    if (!user.email_confirmed_at) {
      return res.status(401).json({ success: false, error: "Please verify your email first" });
    }

    // 3️⃣ Fetch user profile from public.users
    const { data: profile } = await supabase
      .from('users')
      .select('*')
      .eq('id', user.id)
      .maybeSingle();

    const userName = profile?.name || "";
    const referralCode = profile?.referral_code || null; // ✅ Add referral code

    // 4️⃣ Fetch wallet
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
        premium_expiry: profile?.premium_expiry || null,
        referral_code: referralCode // ✅ Send referral code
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
    const {
      user_id,
      name,
      email,
      current_password,
      new_password
    } = req.body;

    if (!user_id || !uuidValidate(user_id)) {
      throw new Error("Invalid user_id");
    }

    if (!name && !email && !new_password) {
      throw new Error("Nothing to update");
    }

    // ======================
    // 1️⃣ PASSWORD UPDATE (VERIFY OLD PASSWORD)
    // ======================
    if (new_password) {
      if (!current_password) {
        throw new Error("Current password required");
      }

      // Fetch user email
      const { data: authUser } = await supabase.auth.admin.getUserById(user_id);
      if (!authUser?.user?.email) {
        throw new Error("User not found");
      }

      // Verify old password
      const { error: signErr } = await supabaseAnon.auth.signInWithPassword({
        email: authUser.user.email,
        password: current_password
      });
      if (signErr) {
        throw new Error("Current password is incorrect");
      }

      // Update password
      const { error: passErr } =
        await supabase.auth.admin.updateUserById(user_id, {
          password: new_password
        });
      if (passErr) throw passErr;
    }

    // ======================
    // 2️⃣ UPDATE AUTH USER (EMAIL / NAME)
    // ======================
    const updates = {};
    if (email) updates.email = email;
    if (name) updates.user_metadata = { name };

    if (Object.keys(updates).length > 0) {
      const { error: authErr } =
        await supabase.auth.admin.updateUserById(user_id, updates);
      if (authErr) throw authErr;
    }

    // ======================
    // 3️⃣ UPDATE public.users
    // ======================
    const publicUpdates = {};
    if (name) publicUpdates.name = name;
    if (email) publicUpdates.email = email;

    if (Object.keys(publicUpdates).length > 0) {
      const { error } = await supabase
        .from('users')
        .upsert([{ id: user_id, ...publicUpdates }], { onConflict: ['id'] });
      if (error) throw error;
    }

    await logAdminAction(user_id, 'update_user_info', {
      name,
      email,
      password_changed: !!new_password
    });

    res.json({
      success: true,
      message: "User info updated successfully",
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

    // 1️⃣ Ensure wallet exists
    const { data: wallet } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user_id)
      .eq('currency', 'INR')
      .maybeSingle();
    if (!wallet) await supabase.from('wallets').insert([{ user_id, currency: 'INR', balance: 0 }]);

    // 2️⃣ Get token info
    const { data: token, error: tokenErr } = await supabase
      .from('tokens')
      .select('symbol, price, threshold')
      .eq('symbol', symbol)
      .maybeSingle();
    if (!token) throw new Error("Token not found");
    if (tokenErr) throw tokenErr;
    if (token.threshold <= 0) throw new Error("Threshold reached");

    // 3️⃣ Get user info to check premium status
    const { data: user, error: userErr } = await supabase
      .from('users')
      .select('is_premium')
      .eq('id', user_id)
      .maybeSingle();
    if (userErr) throw userErr;
    if (!user) throw new Error("User not found");

    // 4️⃣ Apply max buy limit if user is non-premium
    const MAX_BUY_LIMIT = 1000; // example limit in INR
    if (!user.is_premium && amount > MAX_BUY_LIMIT) {
      throw new Error(`Non-premium users can only buy up to ${MAX_BUY_LIMIT} per trade`);
    }

    // 5️⃣ Execute token buy
    const { error } = await supabase.rpc("buy_token_by_amount", { p_user_id: user_id, p_symbol: symbol, p_amount: amount });
    if (error) throw error;

    // 6️⃣ Log admin action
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
// USER TRADES SUMMARY
// =======================
// =======================
// TRADES SUMMARY WITH TOTAL INVESTED
// =======================referral
app.post('/apply-referral', async (req, res) => {
    const { referee_id, referral_code } = req.body;

    try {
        const { data, error } = await supabase.rpc('apply_referral_code', {
            p_referee: referee_id,
            p_referral_code: referral_code
        });

        if (error) throw error;
        res.json({ success: true, message: 'Referral applied successfully' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// USER TRADES SUMMARY
// =======================
// =======================
// USER TRADES SUMMARY WITH SIDE, CREATED_AT, FEE
// =======================
// =======================
// USER TRADES SUMMARY SIMPLE
// =======================
// USER TRADES SUMMARY SIMPLE
// =======================
app.get('/trades/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!uuidValidate(user_id)) throw new Error("Invalid user_id");

    // 1️⃣ Fetch all trades (active + closed)
    const { data: trades, error: tradeErr } = await supabase
      .from('trades')
      .select('id, symbol, side, quantity, price, status, created_at')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false });

    if (tradeErr) throw tradeErr;

    if (!trades.length) {
      return res.json({ success: true, trades: [] });
    }

    // 2️⃣ Get current prices
    const symbols = [...new Set(trades.map(t => t.symbol))];

    const { data: prices, error: priceErr } = await supabase
      .from('tokens')
      .select('symbol, price')
      .in('symbol', symbols);

    if (priceErr) throw priceErr;

    const priceMap = {};
    prices.forEach(p => {
      priceMap[p.symbol] = Number(p.price);
    });

    // 3️⃣ Build response
    const result = trades.map(tr => ({
      id: tr.id,
      symbol: tr.symbol,
      side: tr.side,
      quantity: Number(tr.quantity),
      trade_price: Number(tr.price),
      current_price: priceMap[tr.symbol] || 0,
      status: tr.status,          // active / closed
      created_at: tr.created_at
    }));

    res.json({ success: true, trades: result });

  } catch (err) {
    res.status(400).json({
      success: false,
      error: err.message
    });
  }
});

// =======================
// USER TRADES SUMMARY WITH INVESTED AMOUNT ONLY
// =======================
// =======================
// USER TRADES SUMMARY WITH ENTRY PRICE (FIRST ORDER) & TOTAL INVESTED
// =======================
// =======================
// USER TRADES SUMMARY WITH AMOUNT INVESTED BEFORE FEE
// =======================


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
// Helper: Ensure User Exists
// =======================
async function ensureUserExists(user_id) {
  if (!user_id || !uuidValidate(user_id)) {
    throw new Error("Invalid user_id");
  }

  const { data, error } = await supabase
    .from('users')
    .select('id')
    .eq('id', user_id)
    .maybeSingle();

  if (error) throw error;
  if (!data) throw new Error("User does not exist");

  return true;
}
app.post('/premium/review', async (req, res) => {
  try {
    const { user_id } = req.body;

    await ensureUserExists(user_id);

    const { error } = await supabase.rpc(
      "apply_review_premium",
      { p_user_id: user_id }
    );
    if (error) throw error;

    await logAdminAction(user_id, "apply_review_premium");

    res.json({ success: true, message: "Review premium applied", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/premium/purchase', async (req, res) => {
  try {
    const { user_id, amount } = req.body;

    if (!amount || amount <= 0) throw new Error("Invalid amount");

    // 1️⃣ Ensure user exists
    await ensureUserExists(user_id);

    // 2️⃣ Check amount first
    if (amount != 99) throw new Error("Invalid amount. Only ₹99 is accepted for 30-day plan.");

    // 3️⃣ Fetch user's wallet balance
    const { data: walletsData, error: walletError } = await supabase
      .from('wallets')
      .select('balance')
      .eq('user_id', user_id)
      .single();

    if (walletError) throw walletError;
    if (!walletsData || walletsData.balance < amount) throw new Error("Insufficient balance");

    // 4️⃣ Deduct wallet money first
    const { data: deductData, error: deductError } = await supabase
      .from('wallets')
      .update({ balance: walletsData.balance - amount, updated_at: new Date().toISOString() })
      .eq('user_id', user_id);

    if (deductError) throw deductError;

    // 5️⃣ Call the SQL function to apply paid plan
    const { error: sqlError } = await supabase.rpc("purchase_paid_plan", { p_user_id: user_id, p_amount: amount });
    if (sqlError) {
      // If SQL fails, refund the money
      await supabase
        .from('wallets')
        .update({ balance: walletsData.balance, updated_at: new Date().toISOString() })
        .eq('user_id', user_id);
      throw sqlError;
    }

    // 6️⃣ Log admin action
    await logAdminAction(user_id, "purchase_paid_plan", { amount });

    res.json({
      success: true,
      message: "Paid plan purchased successfully",
      user_id
    });

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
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

app.get('/portfolio/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!uuidValidate(user_id)) throw new Error("Invalid user_id");

    // Wallets
    const { data: wallets, error: walletErr } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user_id);

    if (walletErr) throw walletErr;

    // Trades (ONLY ACTIVE)
    const { data: trades, error: tradeErr } = await supabase
      .from('trades')
      .select('symbol, side, quantity, price')
      .eq('user_id', user_id)
      .eq('status', 'active')
      .order('created_at', { ascending: true });

    if (tradeErr) throw tradeErr;

    // ===== STRONG CALCULATION =====
    const map = {};

    for (const tr of trades) {
      if (!map[tr.symbol]) {
        map[tr.symbol] = {
          qty: 0,
          cost: 0
        };
      }

      if (tr.side === 'buy') {
        map[tr.symbol].qty += Number(tr.quantity);
        map[tr.symbol].cost += Number(tr.quantity) * Number(tr.price);
      }

      if (tr.side === 'sell') {
        const sellQty = Number(tr.quantity);

        // proportional cost reduction
        const avg = map[tr.symbol].qty > 0
          ? map[tr.symbol].cost / map[tr.symbol].qty
          : 0;

        map[tr.symbol].qty -= sellQty;
        map[tr.symbol].cost -= sellQty * avg;

        // safety
        if (map[tr.symbol].qty < 0) {
          map[tr.symbol].qty = 0;
          map[tr.symbol].cost = 0;
        }
      }
    }

    // Fetch prices
    const symbols = Object.keys(map).filter(s => map[s].qty > 0);

    if (!symbols.length) {
      return res.json({
        success: true,
        wallets,
        portfolio: [],
        total_portfolio_value: 0
      });
    }

    const { data: prices, error: priceErr } = await supabase
      .from('tokens')
      .select('symbol, price')
      .in('symbol', symbols);

    if (priceErr) throw priceErr;

    const priceMap = {};
    prices.forEach(p => priceMap[p.symbol] = Number(p.price));

    // Build portfolio
    const portfolio = symbols.map(symbol => {
      const qty = map[symbol].qty;
      const cost = map[symbol].cost;
      const avgBuy = qty > 0 ? cost / qty : 0;
      const currentPrice = priceMap[symbol] || 0;

      return {
        symbol,
        net_quantity: Number(qty.toFixed(8)),
        avg_buy_price: Number(avgBuy.toFixed(8)),
        current_price: currentPrice,
        total_value: Number((qty * currentPrice).toFixed(2))
      };
    });

    const totalPortfolioValue = portfolio.reduce(
      (sum, p) => sum + p.total_value, 0
    );

    res.json({
      success: true,
      wallets,
      portfolio,
      total_portfolio_value: Number(totalPortfolioValue.toFixed(2))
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
