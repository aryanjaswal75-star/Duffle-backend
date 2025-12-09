// server.js
import 'dotenv/config.js';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

const app = express();
app.use(express.json());
app.use(cors());

// ===============================
// Supabase Client (Service Role)
// ===============================
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  {
    auth: { autoRefreshToken: false }
  }
);

// =================================
// VERIFY USER JWT MIDDLEWARE
// =================================
async function verifyUser(req, res, next) {
  const token = req.headers.authorization?.replace("Bearer ", "");

  if (!token) return res.status(401).json({ success: false, error: "Missing token" });

  const { data, error } = await supabase.auth.getUser(token);

  if (error || !data.user)
    return res.status(401).json({ success: false, error: "Invalid token" });

  req.user = data.user;
  next();
}

// ======================================================
// AUTH: SIGNUP USER
// ======================================================
app.post('/signup', async (req, res) => {
  try {
    const { email, password, name, referral_code } = req.body;

    const { data, error } = await supabase.auth.admin.createUser({
      email: email,
      password: password,
      email_confirm: true
    });

    if (error) return res.status(400).json({ success: false, error: error.message });

    // insert into users table
    await supabase.from("users").insert({
      id: data.user.id,
      email,
      name
    });

    // if user entered referral code
    if (referral_code) {
      await supabase.from("referrals").insert({
        referrer_id: referral_code,
        referee_id: data.user.id
      });
    }

    res.json({ success: true, user_id: data.user.id });
  }
  catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ======================================================
// GET USER PROFILE
// ======================================================
app.get('/me', verifyUser, async (req, res) => {
  const { data, error } = await supabase
    .from("users")
    .select('*')
    .eq("id", req.user.id)
    .single();

  if (error) return res.json({ success: false, error: error.message });

  res.json({ success: true, user: data });
});

// ======================================================
// GET WALLET BALANCE
// ======================================================
app.get('/wallet', verifyUser, async (req, res) => {
  const { data, error } = await supabase
    .from("wallets")
    .select("*")
    .eq("user_id", req.user.id);

  if (error) return res.json({ success: false, error: error.message });

  res.json({ success: true, wallets: data });
});

// ======================================================
// CREATE RAZORPAY ORDER (server side only)
// ======================================================
app.post('/razorpay/order', verifyUser, async (req, res) => {
  try {
    const { amount } = req.body;

    const order_id = crypto.randomBytes(12).toString("hex");

    const { error } = await supabase.from("razorpay_payments").insert({
      user_id: req.user.id,
      razorpay_order_id: order_id,
      amount,
      status: "created"
    });

    if (error) return res.json({ success: false, error: error.message });

    res.json({
      success: true,
      order_id,
      amount
    });
  }
  catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// ======================================================
// VERIFY RAZORPAY PAYMENT + CREDIT WALLET
// ======================================================
app.post('/razorpay/verify', verifyUser, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id } = req.body;

    const { data, error } = await supabase
      .from("razorpay_payments")
      .select("*")
      .eq("razorpay_order_id", razorpay_order_id)
      .single();

    if (error || !data)
      return res.json({ success: false, error: "Order not found" });

    await supabase
      .from("razorpay_payments")
      .update({
        status: "paid",
        razorpay_payment_id
      })
      .eq("id", data.id);

    res.json({ success: true, message: "Payment verified & wallet credited" });
  }
  catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// ======================================================
// BUY TOKEN
// ======================================================
app.post('/buy', verifyUser, async (req, res) => {
  try {
    const { symbol, amount } = req.body;

    const { error } = await supabase.rpc('buy_token_by_amount', {
      p_user_id: req.user.id,
      p_symbol: symbol,
      p_amount: amount
    });

    if (error) return res.json({ success: false, error: error.message });

    res.json({ success: true, message: "Token purchased successfully" });
  }
  catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// ======================================================
// SELL TOKEN
// ======================================================
app.post('/sell', verifyUser, async (req, res) => {
  try {
    const { symbol, quantity } = req.body;

    const { error } = await supabase.rpc("sell_token", {
      p_user_id: req.user.id,
      p_symbol: symbol,
      p_sell_qty: quantity
    });

    if (error) return res.json({ success: false, error: error.message });

    res.json({ success: true, message: "Token sold successfully" });
  }
  catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// ======================================================
// CLAIM REVIEW PREMIUM
// ======================================================
app.post('/premium/review', verifyUser, async (req, res) => {
  const { error } = await supabase.rpc("apply_review_premium", {
    p_user_id: req.user.id
  });

  if (error) return res.json({ success: false, error: error.message });

  res.json({ success: true, message: "Review Premium Applied" });
});

// ======================================================
// PURCHASE PAID PLAN (₹99)
// ======================================================
app.post('/premium/paid', verifyUser, async (req, res) => {
  const { error } = await supabase.rpc("purchase_paid_plan", {
    p_user_id: req.user.id,
    p_amount: 99
  });

  if (error) return res.json({ success: false, error: error.message });

  res.json({ success: true, message: "Premium Plan Activated (30 days)" });
});

// ======================================================
// GET TRADES
// ======================================================
app.get('/trades', verifyUser, async (req, res) => {
  const { data, error } = await supabase
    .from("trades")
    .select("*")
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false });

  if (error) return res.json({ success: false, error: error.message });

  res.json({ success: true, trades: data });
});

// ======================================================
// GET TRANSACTIONS
// ======================================================
app.get('/transactions', verifyUser, async (req, res) => {
  const { data, error } = await supabase
    .from("transactions")
    .select("*")
    .eq("user_id", req.user.id)
    .order("created_at", { ascending: false });

  if (error) return res.json({ success: false, error: error.message });

  res.json({ success: true, transactions: data });
});

// ======================================================
// START SERVER
// ======================================================
app.listen(3000, () => {
  console.log("Server running on port 3000");
});
