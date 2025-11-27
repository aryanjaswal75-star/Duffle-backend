import 'dotenv/config.js';
import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4 } from 'uuid';

const app = express();
app.use(express.json());

// =======================
// ENV CHECK
// =======================
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
  console.error("❌ ERROR: Missing SUPABASE_URL or SUPABASE_SERVICE_KEY in Render ENV");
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
    console.error("❌ Admin Log Error:", err.message);
  }
}

// =======================
// Root
// =======================
app.get('/', (req, res) => res.send('🚀 Server is running!'));

// ====================================================================================
// USERS
// ====================================================================================
app.post('/users', async (req, res) => {
  try {
    const { id, email, name } = req.body;

    if (!id || !email) {
      return res.status(400).json({ success: false, error: "Missing id or email" });
    }

    const { error: userErr } = await supabase
      .from('users')
      .upsert([{ id, email, name }], { onConflict: ['id'] });

    if (userErr) throw userErr;

    const { error: walletErr } = await supabase
      .from('wallets')
      .upsert([{ user_id: id, currency: 'INR', balance: 0 }], {
        onConflict: ['user_id', 'currency'],
      });

    if (walletErr) throw walletErr;

    await logAdminAction(email, 'create_user', { id, name });

    res.json({ success: true, message: 'User created with wallet' });
  } catch (err) {
    console.error("❌ USERS ERROR:", err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ====================================================================================
// DEPOSIT / WITHDRAW
// ====================================================================================
app.post('/transaction', async (req, res) => {
  try {
    const { user_id, type, amount, currency } = req.body;

    if (!user_id || !type || !amount)
      throw new Error("Missing user_id, type or amount");

    if (!['deposit', 'withdraw'].includes(type))
      throw new Error("Invalid transaction type");

    const { data: wallet, error: walletErr } = await supabase
      .from("wallets")
      .select("*")
      .eq("user_id", user_id)
      .eq("currency", currency || "INR")
      .maybeSingle();

    if (walletErr) throw walletErr;
    if (!wallet) throw new Error("Wallet not found");

    const newBalance = type === 'deposit'
      ? wallet.balance + amount
      : wallet.balance - amount;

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
    console.error("❌ TRANSACTION ERROR:", err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ====================================================================================
// BUY TOKEN — FIXED
// ====================================================================================
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, amount } = req.body;

    if (!user_id || !symbol || !amount)
      throw new Error("Missing user_id, symbol, or amount");

    const { data, error } = await supabase.rpc("buy_token_by_amount", {
      p_user_id: user_id,
      p_symbol: symbol,
      p_amount: amount,
    });

    if (error) {
      console.error("❌ RPC BUY ERROR:", error.message);
      throw error;
    }

    await logAdminAction(user_id, "buy_token", { symbol, amount });

    res.json({ success: true, message: "Token bought successfully" });
  } catch (err) {
    console.error("❌ BUY ERROR:", err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ====================================================================================
// SELL TOKEN — FIXED
// ====================================================================================
app.post('/sell', async (req, res) => {
  try {
    const { user_id, symbol, quantity } = req.body;

    if (!user_id || !symbol || !quantity)
      throw new Error("Missing user_id, symbol, or quantity");

    const { data, error } = await supabase.rpc("sell_token", {
      p_user_id: user_id,
      p_symbol: symbol,
      p_quantity: quantity,
    });

    if (error) {
      console.error("❌ RPC SELL ERROR:", error.message);
      throw error;
    }

    await logAdminAction(user_id, "sell_token", { symbol, quantity });

    res.json({ success: true, message: "Token sold successfully" });
  } catch (err) {
    console.error("❌ SELL ERROR:", err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ====================================================================================
// APPLY REVIEW PREMIUM
// ====================================================================================
app.post('/apply_review_premium', async (req, res) => {
  try {
    const { user_id } = req.body;

    const { error } = await supabase.rpc("apply_review_premium", {
      p_user_id: user_id,
    });

    if (error) throw error;

    await logAdminAction(user_id, "apply_review_premium");

    res.json({ success: true, message: "Review premium applied" });
  } catch (err) {
    console.error("❌ REVIEW PREMIUM ERROR:", err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ====================================================================================
// APPLY REFERRAL PREMIUM
// ====================================================================================
app.post('/apply_referral_premium', async (req, res) => {
  try {
    const { referrer_id, referee_id } = req.body;

    const { error } = await supabase.rpc("apply_referral_premium", {
      p_referrer_id: referrer_id,
      p_referee_id: referee_id,
    });

    if (error) throw error;

    await logAdminAction(referrer_id, "apply_referral_premium", { referee_id });

    res.json({ success: true, message: "Referral premium applied" });
  } catch (err) {
    console.error("❌ REFERRAL PREMIUM ERROR:", err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ====================================================================================
// PURCHASE PAID PLAN
// ====================================================================================
app.post('/purchase_paid_plan', async (req, res) => {
  try {
    const { user_id, amount } = req.body;

    if (amount !== 99) throw new Error("Amount must be ₹99");

    const { error } = await supabase.rpc("purchase_paid_plan", {
      p_user_id: user_id,
      p_amount: amount,
    });

    if (error) throw error;

    res.json({ success: true, message: "Paid plan purchased successfully" });
  } catch (err) {
    console.error("❌ PURCHASE PLAN ERROR:", err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ====================================================================================
// BALANCE & HOLDINGS
// ====================================================================================
app.get('/balance/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;

    const { data: wallets } = await supabase
      .from("wallets")
      .select("currency, balance")
      .eq("user_id", user_id);

    const { data: userPremium } = await supabase
      .from("users")
      .select("is_premium, premium_expiry")
      .eq("id", user_id)
      .maybeSingle();

    const { data: trades } = await supabase
      .from("trades")
      .select("symbol, SUM(quantity) as total_qty, SUM(total_amount) as total_spent")
      .eq("user_id", user_id)
      .eq("status", "active")
      .group("symbol");

    const holdings = [];

    for (const t of trades || []) {
      const { data: token } = await supabase
        .from("tokens")
        .select("price")
        .eq("symbol", t.symbol)
        .maybeSingle();

      holdings.push({
        symbol: t.symbol,
        quantity: +t.total_qty,
        totalSpent: +t.total_spent,
        currentPrice: token?.price || 0,
        value: +(t.total_qty * (token?.price || 0)).toFixed(2),
      });
    }

    res.json({
      success: true,
      wallets,
      holdings,
      premium: userPremium,
    });
  } catch (err) {
    console.error("❌ BALANCE ERROR:", err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ====================================================================================
// ADMIN AUDIT
// ====================================================================================
app.get('/admin_audit', async (req, res) => {
  try {
    const { data: logs } = await supabase
      .from("admin_audit")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(100);

    res.json({ success: true, logs });
  } catch (err) {
    console.error("❌ AUDIT ERROR:", err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ====================================================================================
// PUBLIC TOKENS
// ====================================================================================
app.get('/public_tokens/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;

    const { data: tokens, error } = await supabase.rpc("get_public_tokens", {
      p_user_id: user_id,
    });

    if (error) throw error;

    res.json({ success: true, tokens });
  } catch (err) {
    console.error("❌ PUBLIC TOKENS ERROR:", err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// ====================================================================================
// START SERVER
// ====================================================================================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
