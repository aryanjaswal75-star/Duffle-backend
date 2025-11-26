import 'dotenv/config.js';
import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4 } from 'uuid';

const app = express();
app.use(express.json());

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
  await supabase.from('admin_audit').insert([{ id: uuidv4(), actor, action, meta }]);
}

// =======================
// Root
// =======================
app.get('/', (req, res) => res.send('🚀 Server is running!'));

// =======================
// USERS
// =======================
app.post('/users', async (req, res) => {
  try {
    const { id, email, name } = req.body;

    await supabase.from('users').upsert([{ id, email, name }], { onConflict: ['id'] });
    await supabase.from('wallets').upsert([{ user_id: id, currency: 'INR', balance: 0 }], {
      onConflict: ['user_id', 'currency'],
    });

    await logAdminAction(email, 'create_user', { id, name });

    res.json({ success: true, message: 'User created with wallet' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// DEPOSIT / WITHDRAW
// =======================
app.post('/transaction', async (req, res) => {
  try {
    const { user_id, type, amount, currency } = req.body;
    if (!['deposit', 'withdraw'].includes(type)) throw new Error('Invalid type');

    const { data: wallet } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user_id)
      .eq('currency', currency || 'INR')
      .maybeSingle();

    if (!wallet) throw new Error('Wallet not found');

    const newBalance = type === 'deposit' ? wallet.balance + amount : wallet.balance - amount;
    if (newBalance < 0) throw new Error('Insufficient balance');

    await supabase.from('wallets').update({ balance: newBalance }).eq('id', wallet.id);

    await supabase.from('transactions').insert([
      {
        id: uuidv4(),
        user_id,
        type,
        amount,
        currency: currency || 'INR',
        status: 'completed',
      },
    ]);

    await logAdminAction(user_id, type, { amount, currency });

    res.json({ success: true, balance: newBalance });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// BUY TOKEN
// =======================
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, amount } = req.body;

    await supabase.rpc('buy_token_by_amount', {
      p_user_id: user_id,
      p_symbol: symbol,
      p_amount: amount,
    });

    await logAdminAction(user_id, 'buy_token', { symbol, amount });

    res.json({ success: true, message: 'Token bought successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// SELL TOKEN
// =======================
app.post('/sell', async (req, res) => {
  try {
    const { user_id, symbol, quantity } = req.body;

    await supabase.rpc('sell_token', {
      p_user_id: user_id,
      p_symbol: symbol,
      p_quantity: quantity,
    });

    await logAdminAction(user_id, 'sell_token', { symbol, quantity });

    res.json({ success: true, message: 'Token sold successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// APPLY REVIEW PREMIUM
// =======================
app.post('/apply_review_premium', async (req, res) => {
  try {
    const { user_id } = req.body;

    await supabase.rpc('apply_review_premium', { p_user_id: user_id });

    await logAdminAction(user_id, 'apply_review_premium');

    res.json({ success: true, message: 'Review premium applied' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// APPLY REFERRAL PREMIUM
// =======================
app.post('/apply_referral_premium', async (req, res) => {
  try {
    const { referrer_id, referee_id } = req.body;

    await supabase.rpc('apply_referral_premium', {
      p_referrer_id: referrer_id,
      p_referee_id: referee_id,
    });

    await logAdminAction(referrer_id, 'apply_referral_premium', { referee_id });

    res.json({ success: true, message: 'Referral premium applied' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// PURCHASE PAID PLAN
// =======================
app.post('/purchase_paid_plan', async (req, res) => {
  try {
    const { user_id, amount } = req.body;

    if (!amount || amount !== 99) throw new Error('Invalid amount. Only ₹99 is accepted');

    await supabase.rpc('purchase_paid_plan', { p_user_id: user_id, p_amount: amount });

    res.json({
      success: true,
      message: 'Paid plan purchased successfully. 30 days premium applied.',
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// BALANCE & HOLDINGS
// =======================
app.get('/balance/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;

    const { data: wallets } = await supabase
      .from('wallets')
      .select('currency, balance')
      .eq('user_id', user_id);

    const { data: userPremium } = await supabase
      .from('users')
      .select('is_premium, premium_expiry')
      .eq('id', user_id)
      .maybeSingle();

    const premiumInfo = userPremium || {
      is_premium: false,
      premium_expiry: null,
    };

    const { data: trades } = await supabase
      .from('trades')
      .select('symbol, SUM(quantity) as total_qty, SUM(total_amount) as total_spent')
      .eq('user_id', user_id)
      .eq('status', 'active')
      .group('symbol');

    const holdings = [];

    for (const trade of trades || []) {
      const { data: token } = await supabase
        .from('tokens')
        .select('price')
        .eq('symbol', trade.symbol)
        .maybeSingle();

      const currentPrice = token?.price || 0;

      holdings.push({
        symbol: trade.symbol,
        quantity: +trade.total_qty,
        totalSpent: +trade.total_spent,
        currentPrice,
        value: +(trade.total_qty * currentPrice).toFixed(2),
      });
    }

    res.json({
      success: true,
      wallets: wallets || [],
      holdings,
      premium: {
        isPremium: premiumInfo.is_premium,
        expiry: premiumInfo.premium_expiry,
      },
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// TRANSACTION HISTORY
// =======================
app.get('/transactions/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;

    const { data: tx } = await supabase
      .from('transactions')
      .select('id, type, amount, currency, status, created_at')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false });

    res.json({ success: true, transactions: tx || [] });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// ADMIN AUDIT LOG
// =======================
app.get('/admin_audit', async (req, res) => {
  try {
    const { data: logs } = await supabase
      .from('admin_audit')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100);

    res.json({ success: true, logs: logs || [] });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// PUBLIC TOKENS
// =======================
app.get('/public_tokens/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;

    const { data: userPremium } = await supabase
      .from('users')
      .select('is_premium, premium_expiry')
      .eq('id', user_id)
      .maybeSingle();

    const premiumInfo = userPremium || {
      is_premium: false,
      premium_expiry: null,
    };

    const { data: tokens } = await supabase.rpc('get_public_tokens', {
      p_user_id: user_id,
    });

    res.json({
      success: true,
      tokens: tokens || [],
      premium: {
        isPremium: premiumInfo.is_premium,
        expiry: premiumInfo.premium_expiry,
      },
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
