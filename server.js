// server.js
import 'dotenv/config.js';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4 } from 'uuid';

const app = express();
app.use(express.json());
app.use(cors());

// =======================
// SUPABASE CLIENT
// =======================
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_KEY in .env");
    process.exit(1);
}

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// =======================
// MIDDLEWARE: Verify JWT
// =======================
const verifyUser = async (req, res, next) => {
    const authHeader = req.headers['authorization'];
    if (!authHeader) return res.status(401).json({ success: false, error: 'Missing Authorization header' });

    const token = authHeader.split(' ')[1];
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ success: false, error: 'Invalid token' });

    req.user = user;
    next();
};

// =======================
// USERS
// =======================
app.post('/signup', async (req, res) => {
    const { email, password, name } = req.body;
    if (!email || !password) return res.status(400).json({ success: false, error: 'Email and password required' });

    const { data, error } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true
    });

    if (error) return res.status(400).json({ success: false, error: error.message });

    // Insert into users table
    await supabase.from('users').insert([{ id: data.user.id, email, name }]);

    res.json({ success: true, user: data.user });
});

// =======================
// GET TOKENS
// =======================
app.get('/tokens', verifyUser, async (req, res) => {
    const { data, error } = await supabase.rpc('get_public_tokens', { p_user_id_text: req.user.id });
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, tokens: data });
});

// =======================
// BUY TOKEN
// =======================
app.post('/buy', verifyUser, async (req, res) => {
    const { symbol, amount } = req.body;
    if (!symbol || !amount) return res.status(400).json({ success: false, error: 'symbol and amount required' });

    try {
        await supabase.rpc('buy_token_by_amount', { p_user_id: req.user.id, p_symbol: symbol, p_amount: amount });
        res.json({ success: true, message: `Bought ${symbol} tokens successfully` });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// SELL TOKEN
// =======================
app.post('/sell', verifyUser, async (req, res) => {
    const { symbol, quantity } = req.body;
    if (!symbol || !quantity) return res.status(400).json({ success: false, error: 'symbol and quantity required' });

    try {
        await supabase.rpc('sell_token', { p_user_id: req.user.id, p_symbol: symbol, p_sell_qty: quantity });
        res.json({ success: true, message: `Sold ${quantity} ${symbol} tokens successfully` });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// APPLY REVIEW PREMIUM
// =======================
app.post('/apply-review-premium', verifyUser, async (req, res) => {
    try {
        await supabase.rpc('apply_review_premium', { p_user_id: req.user.id });
        res.json({ success: true, message: 'Review premium applied' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// PURCHASE PAID PLAN
// =======================
app.post('/purchase-plan', verifyUser, async (req, res) => {
    const { amount } = req.body;
    if (!amount) return res.status(400).json({ success: false, error: 'amount required' });

    try {
        await supabase.rpc('purchase_paid_plan', { p_user_id: req.user.id, p_amount: amount });
        res.json({ success: true, message: 'Paid plan applied successfully' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// CREATE REFERRAL
// =======================
app.post('/referral', verifyUser, async (req, res) => {
    const { referee_id } = req.body;
    if (!referee_id) return res.status(400).json({ success: false, error: 'referee_id required' });

    try {
        await supabase.from('referrals').insert([{ referrer_id: req.user.id, referee_id }]);
        res.json({ success: true, message: 'Referral applied successfully' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// RAZORPAY PAYMENT CALLBACK (SIMPLIFIED)
// =======================
app.post('/razorpay-callback', async (req, res) => {
    const { payment_id } = req.body;
    if (!payment_id) return res.status(400).json({ success: false, error: 'payment_id required' });

    try {
        await supabase.rpc('credit_wallet_after_razorpay', { p_payment_id: payment_id });
        res.json({ success: true, message: 'Wallet credited successfully' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// SERVER LISTEN
// =======================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
