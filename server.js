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
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_KEY in environment');
}

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// =======================
// UTILITY FUNCTIONS
// =======================
async function verifyUser(user_id) {
    if (!uuidValidate(user_id)) throw new Error('Invalid user_id');
    const { data, error } = await supabase
        .from('users')
        .select('*')
        .eq('id', user_id)
        .single();
    if (error || !data) throw new Error('User not found');
    return data;
}

// =======================
// USERS
// =======================
app.post('/users', async (req, res) => {
    try {
        const { email, name } = req.body;
        const { data, error } = await supabase
            .from('users')
            .insert({ email, name })
            .select()
            .single();
        if (error) throw error;
        res.json({ success: true, user: data });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/users/:id', async (req, res) => {
    try {
        const user = await verifyUser(req.params.id);
        res.json({ success: true, user });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// WALLET
// =======================
app.get('/wallets/:user_id', async (req, res) => {
    try {
        await verifyUser(req.params.user_id);
        const { data, error } = await supabase
            .from('wallets')
            .select('*')
            .eq('user_id', req.params.user_id);
        if (error) throw error;
        res.json({ success: true, wallets: data });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// TOKENS
// =======================
app.get('/tokens', async (req, res) => {
    try {
        const user_id = req.query.user_id || '';
        const { data, error } = await supabase.rpc('get_public_tokens', { p_user_id_text: user_id });
        if (error) throw error;
        res.json({ success: true, tokens: data });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// BUY TOKEN
// =======================
app.post('/tokens/buy', async (req, res) => {
    try {
        const { user_id, symbol, amount } = req.body;
        await verifyUser(user_id);
        const { error } = await supabase.rpc('buy_token_by_amount', { p_user_id: user_id, p_symbol: symbol, p_amount: amount });
        if (error) throw error;
        res.json({ success: true, message: 'Token bought successfully' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// SELL TOKEN
// =======================
app.post('/tokens/sell', async (req, res) => {
    try {
        const { user_id, symbol, quantity } = req.body;
        await verifyUser(user_id);
        const { error } = await supabase.rpc('sell_token', { p_user_id: user_id, p_symbol: symbol, p_sell_qty: quantity });
        if (error) throw error;
        res.json({ success: true, message: 'Token sold successfully' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// APPLY REVIEW PREMIUM
// =======================
app.post('/premium/review', async (req, res) => {
    try {
        const { user_id } = req.body;
        await verifyUser(user_id);
        const { error } = await supabase.rpc('apply_review_premium', { p_user_id: user_id });
        if (error) throw error;
        res.json({ success: true, message: 'Review premium applied' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// APPLY REFERRAL PREMIUM
// =======================
app.post('/premium/referral', async (req, res) => {
    try {
        const { referrer_id, referee_id } = req.body;
        await verifyUser(referrer_id);
        await verifyUser(referee_id);
        const { error } = await supabase.rpc('apply_referral_premium', { p_referrer: referrer_id, p_referee: referee_id });
        if (error) throw error;
        res.json({ success: true, message: 'Referral premium applied' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// PURCHASE PAID PLAN
// =======================
app.post('/premium/purchase', async (req, res) => {
    try {
        const { user_id, amount } = req.body;
        await verifyUser(user_id);
        const { error } = await supabase.rpc('purchase_paid_plan', { p_user_id: user_id, p_amount: amount });
        if (error) throw error;
        res.json({ success: true, message: 'Paid plan applied successfully' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// RAZORPAY PAYMENT UPDATE (Webhook)
// =======================
app.post('/payments/razorpay/update', async (req, res) => {
    try {
        const { payment_id, status } = req.body;
        if (!uuidValidate(payment_id)) throw new Error('Invalid payment_id');

        const { data, error } = await supabase
            .from('razorpay_payments')
            .update({ status })
            .eq('id', payment_id);

        if (error) throw error;

        // Trigger will handle wallet credit if status='paid'
        res.json({ success: true, message: 'Payment updated' });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
