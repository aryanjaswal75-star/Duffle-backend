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
  process.env.SUPABASE_SERVICE_KEY,
  { auth: { persistSession: false } }
);

// =======================
// Helper: Log admin actions
// =======================
async function logAdminAction(actor, action, meta = {}) {
  try {
    await supabase.from("admin_audit").insert([
      { id: uuidv4(), actor, action, meta }
    ]);
  } catch (err) {
    console.error("❌ Admin Log Error:", err?.message || err);
  }
}

// =======================
// HEALTH CHECK
// =======================
app.get('/', (req, res) => {
  res.send('🚀 Server is running!');
});

// =======================
// SIGNUP WITH EMAIL VERIFICATION
// =======================
app.post('/signup', async (req, res) => {
  try {
    const { email, name, password } = req.body;
    if (!email || !password) throw new Error("Email and password are required");

    const { error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { name },
        emailRedirectTo: "https://yourfrontend.com/verify-email"
      }
    });

    if (error) throw error;

    res.json({
      success: true,
      message: "Verification email sent. Complete signup after verifying your email."
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// COMPLETE SIGNUP AFTER EMAIL VERIFICATION
// =======================
app.post('/signup/complete', async (req, res) => {
  try {
    const { user_id, name } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    await supabase.from('users').upsert(
      [{ id: user_id, name }],
      { onConflict: ['id'] }
    );

    await supabase.from('wallets').upsert(
      [{ user_id, currency: 'INR', balance: 0 }],
      { onConflict: ['user_id', 'currency'] }
    );

    res.json({
      success: true,
      message: "Signup complete. Wallet created.",
      user_id
    });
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
    if (!email) throw new Error("Email is required");

    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: "https://yourfrontend.com/reset-password"
    });

    if (error) throw error;

    res.json({ success: true, message: "Password reset email sent" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// USERS
// =======================
app.post('/users', async (req, res) => {
  try {
    const { email, name, password } = req.body;
    if (!email) throw new Error("Missing email");

    let authUser;
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password: password || Math.random().toString(36).slice(-12),
      user_metadata: { name }
    });

    if (error) {
      if (error.message.includes('already')) {
        const { data: existing } = await supabase.auth.admin.listUsers({ search: email });
        authUser = existing.users[0];
      } else {
        throw error;
      }
    } else {
      authUser = data.user;
    }

    const userId = authUser.id;

    await supabase.from('users').upsert(
      [{ id: userId, email, name }],
      { onConflict: ['id'] }
    );

    await supabase.from('wallets').upsert(
      [{ user_id: userId, currency: 'INR', balance: 0 }],
      { onConflict: ['user_id', 'currency'] }
    );

    await logAdminAction(email, 'create_user', { id: userId, name });

    res.json({
      success: true,
      message: 'Auth user + public user + wallet created',
      user_id: userId
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
