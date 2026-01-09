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

    // 1️⃣ Create auth user
    const { data: createData, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password: password || Math.random().toString(36).slice(-12),
      email_confirm: true,
      user_metadata: { name }
    });

    if (authErr) {
      if (authErr.message?.toLowerCase().includes('already')) {
        return res.status(400).json({ success: false, error: "Email already exists, please login" });
      }
      throw authErr;
    }

    const userId = createData.user.id;

    // 2️⃣ Insert public user
    await supabase.from('users').insert([{
      id: userId,
      email,
      name,
      referral_code: `REF${Math.random().toString(36).substring(2, 8).toUpperCase()}`
    }]);

    await logAdminAction(email, 'create_user', { id: userId, name });

    res.json({ success: true, message: "Account created. Please verify your email before login.", user_id: userId });

  } catch (err) {
    res.status(400).json({ success: false, error: err?.message || err });
  }
});

// =======================
// KYC
// =======================
app.post('/kyc/submit', async (req, res) => {
  try {
    const { user_id, document_type, document_number, document_url, payout_mode, bank_account_number, ifsc_code, account_holder_name, upi_id } = req.body;

    const { error } = await supabase.rpc('submit_kyc', {
      p_user_id: user_id,
      p_document_type: document_type,
      p_document_number: document_number,
      p_document_url: document_url,
      p_payout_mode: payout_mode,
      p_bank_account_number: bank_account_number,
      p_ifsc_code: ifsc_code,
      p_account_holder_name: account_holder_name,
      p_upi_id: upi_id
    });

    if (error) throw error;

    res.json({ success: true, message: 'KYC submitted successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message || err });
  }
});

app.post('/kyc/review', async (req, res) => {
  try {
    const { user_id, status } = req.body;

    const { error } = await supabase.rpc('review_kyc', { p_user_id: user_id, p_status: status });
    if (error) throw error;

    res.json({ success: true, message: `KYC ${status}` });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message || err });
  }
});

// =======================
// PRODUCTS
// =======================
app.get('/products', async (req, res) => {
  const { data, error } = await supabase.from('products').select('*').eq('is_active', true);
  if (error) return res.status(400).json({ success: false, error: error.message });
  res.json({ success: true, products: data });
});
// =======================
// PURCHASES / BUY
// =======================
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, quantity, sell_id } = req.body;

    const { error } = await supabase.rpc('buy_product', {
      p_buyer_id: user_id,
      p_symbol: symbol,
      p_quantity: quantity,
      p_sell_id: sell_id || null
    });

    if (error) throw error;

    res.json({ success: true, message: 'Purchase successful' });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message || err });
  }
});
// =======================
// RESALE / LIST PRODUCT
// =======================
app.post('/resell/list', async (req, res) => {
  try {
    const { user_id, symbol, quantity, sell_price } = req.body;

    const { error } = await supabase.rpc('list_product_for_resell', {
      p_user_id: user_id,
      p_symbol: symbol,
      p_quantity: quantity,
      p_sell_price: sell_price
    });

    if (error) throw error;
    res.json({ success: true, message: 'Product listed for resell' });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message || err });
  }
});

app.post('/resell/cancel', async (req, res) => {
  try {
    const { user_id, sell_id } = req.body;
    const { error } = await supabase.rpc('cancel_resell_listing', { p_user_id: user_id, p_sell_id: sell_id });
    if (error) throw error;
    res.json({ success: true, message: 'Sell listing cancelled' });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message || err });
  }
});
// =======================
// CONTENT & AD REVENUE
// =======================
app.post('/content/watch', async (req, res) => {
  try {
    const { content_id, viewer_id, watch_time, total_ad_revenue } = req.body;

    const { error } = await supabase.rpc('record_watch_time', {
      p_content_id: content_id,
      p_viewer_id: viewer_id,
      p_watch_time: watch_time,
      p_total_ad_revenue: total_ad_revenue
    });

    if (error) throw error;
    res.json({ success: true, message: 'Watch recorded and revenue distributed' });
  } catch (err) {
    res.status(400).json({ success: false, error: err?.message || err });
  }
});

// =======================
// SELLER WITHDRAWALS
// =======================
app.post('/withdraw', async (req, res) => {
  try {
    const { user_id, razorpay_transfer_id } = req.body;

    const { data, error } = await supabase.rpc('withdraw_earnings', { p_user_id: user_id, p_razorpay_transfer_id: razorpay_transfer_id });
    if (error) throw error;

    res.json({ success: true, withdrawn_amount: data });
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

// =======================
// OTHER ROUTES
// =======================
// token-price, balance, transactions, admin_audit, premium/*, razorpay/webhook, portfolio
// Copy-paste them exactly from your original, applying the same fixes above.
// =======================
// TOKEN PRICE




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
