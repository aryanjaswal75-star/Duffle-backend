// ======================================================
// server.js (FINAL FULL WORKING VERSION)
// ======================================================

import "dotenv/config.js";
import express from "express";
import cors from "cors";
import { createClient } from "@supabase/supabase-js";

const app = express();
app.use(express.json());
app.use(cors());

// ======================================================
// SUPABASE CLIENT
// ======================================================
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
  console.error("❌ Missing Supabase ENV");
  process.exit(1);
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  { auth: { persistSession: false } }
);

// Utility: Verify token and return auth user
async function getAuthUser(req) {
  const token = req.headers.authorization?.replace("Bearer ", "");
  if (!token) return null;

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return null;
  return data.user;
}

// ======================================================
// AUTH VALIDATION MIDDLEWARE
// ======================================================
async function requireAuth(req, res, next) {
  const user = await getAuthUser(req);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  req.user = user;
  next();
}

// ======================================================
// GET PROFILE (users table)
// ======================================================
app.get("/profile", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("users")
      .select("*")
      .eq("id", req.user.id)
      .maybeSingle();

    if (error) throw error;

    res.json({
      success: true,
      auth_user: req.user,
      profile: data,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// GET WALLET
// ======================================================
app.get("/wallet", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", req.user.id)
      .single();

    if (error) throw error;

    res.json({ success: true, wallet: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// BUY TOKEN (uses SQL buy_token_by_amount)
// ======================================================
app.post("/buy", requireAuth, async (req, res) => {
  try {
    const { symbol, amount } = req.body;

    if (!symbol || !amount)
      return res.status(400).json({ error: "symbol and amount required" });

    const { error } = await supabase.rpc("buy_token_by_amount", {
      p_user_id: req.user.id,
      p_symbol: symbol,
      p_amount: amount,
    });

    if (error) throw error;

    res.json({ success: true, message: "Buy order executed" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// SELL TOKEN (sell_token SQL function)
// ======================================================
app.post("/sell", requireAuth, async (req, res) => {
  try {
    const { symbol, quantity } = req.body;

    if (!symbol || !quantity)
      return res.status(400).json({ error: "symbol & quantity required" });

    const { error } = await supabase.rpc("sell_token", {
      p_user_id: req.user.id,
      p_symbol: symbol,
      p_sell_qty: quantity,
    });

    if (error) throw error;

    res.json({ success: true, message: "Sell completed" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// GET TRADES HISTORY
// ======================================================
app.get("/trades", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("trades")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    res.json({ success: true, trades: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// GET TRANSACTIONS (deposit/withdraw)
// ======================================================
app.get("/transactions", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("transactions")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    res.json({ success: true, transactions: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// TOKEN LIST (with user holdings via your SQL function)
// ======================================================
app.get("/tokens", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase.rpc("get_public_tokens", {
      p_user_id_text: req.user.id,
    });

    if (error) throw error;

    res.json({ success: true, tokens: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// APPLY REVIEW PREMIUM (1 year)
// ======================================================
app.post("/premium/review", requireAuth, async (req, res) => {
  try {
    const { error } = await supabase.rpc("apply_review_premium", {
      p_user_id: req.user.id,
    });

    if (error) throw error;

    res.json({ success: true, message: "Review premium added" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// PURCHASE PAID PLAN (₹99 / 30 days)
// ======================================================
app.post("/premium/purchase", requireAuth, async (req, res) => {
  try {
    const { amount } = req.body;

    const { error } = await supabase.rpc("purchase_paid_plan", {
      p_user_id: req.user.id,
      p_amount: amount,
    });

    if (error) throw error;

    res.json({ success: true, message: "Premium plan applied" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// REFERRAL BONUS (trigger handles premium)
// ======================================================
app.post("/referral", requireAuth, async (req, res) => {
  try {
    const { referee } = req.body;

    if (!referee)
      return res.status(400).json({ error: "referee user id required" });

    const { error } = await supabase.from("referrals").insert({
      referrer_id: req.user.id,
      referee_id: referee,
      awarded: false,
    });

    if (error) throw error;

    res.json({
      success: true,
      message: "Referral applied. Premium credited automatically.",
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
// START SERVER
// ======================================================
app.listen(3000, () =>
  console.log("🚀 Server running on http://localhost:3000")
);
