import 'dotenv/config.js';
import express from 'express';
import pkg from 'pg';
import { v4 as uuidv4 } from 'uuid';

const { Pool } = pkg;
const app = express();
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// =======================
// Helper: Log admin actions
// =======================
app.get('/', (req, res) => {
  res.send('🚀 Server is running!');
});

async function logAdminAction(actor, action, meta = {}) {
  await pool.query(
    'INSERT INTO admin_audit(id, actor, action, meta, created_at) VALUES($1,$2,$3,$4,now())',
    [uuidv4(), actor, action, meta]
  );
}

// =======================
// USERS
// =======================
app.post('/users', async (req, res) => {
  try {
    const { id, email, name } = req.body;

    await pool.query('BEGIN');

    await pool.query(
      'INSERT INTO users(id, email, name, created_at) VALUES($1,$2,$3,now()) ON CONFLICT (id) DO NOTHING',
      [id, email, name]
    );

    await pool.query(
      'INSERT INTO wallets(user_id, currency, balance, updated_at) VALUES($1,$2,$3,now()) ON CONFLICT(user_id, currency) DO NOTHING',
      [id, 'INR', 0]
    );

    await logAdminAction(email, 'create_user', { id, name });

    await pool.query('COMMIT');
    res.json({ success: true, message: 'User created with wallet' });
  } catch (err) {
    await pool.query('ROLLBACK');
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

    await pool.query('BEGIN');

    const walletRes = await pool.query(
      'SELECT * FROM wallets WHERE user_id=$1 AND currency=$2 FOR UPDATE',
      [user_id, currency || 'INR']
    );
    if (!walletRes.rows[0]) throw new Error('Wallet not found');
    const wallet = walletRes.rows[0];

    const newBalance = type === 'deposit' ? wallet.balance + amount : wallet.balance - amount;
    if (newBalance < 0) throw new Error('Insufficient balance');

    await pool.query('UPDATE wallets SET balance=$1, updated_at=now() WHERE id=$2', [
      newBalance,
      wallet.id,
    ]);

    await pool.query(
      'INSERT INTO transactions(id,user_id,type,amount,currency,status,created_at) VALUES($1,$2,$3,$4,$5,$6,now())',
      [uuidv4(), user_id, type, amount, currency || 'INR', 'completed']
    );

    await logAdminAction(user_id, type, { amount, currency });

    await pool.query('COMMIT');
    res.json({ success: true, balance: newBalance });
  } catch (err) {
    await pool.query('ROLLBACK');
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// BUY TOKEN
// =======================
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, amount } = req.body;

    await pool.query('BEGIN');
    await pool.query('SELECT buy_token_by_amount($1,$2,$3)', [user_id, symbol, amount]);
    await logAdminAction(user_id, 'buy_token', { symbol, amount });
    await pool.query('COMMIT');

    res.json({ success: true, message: 'Token bought successfully' });
  } catch (err) {
    await pool.query('ROLLBACK');
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// SELL TOKEN
// =======================
app.post('/sell', async (req, res) => {
  try {
    const { user_id, symbol, quantity } = req.body;

    await pool.query('BEGIN');
    await pool.query('SELECT sell_token($1,$2,$3)', [user_id, symbol, quantity]);
    await logAdminAction(user_id, 'sell_token', { symbol, quantity });
    await pool.query('COMMIT');

    res.json({ success: true, message: 'Token sold successfully' });
  } catch (err) {
    await pool.query('ROLLBACK');
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// APPLY REVIEW PREMIUM
// =======================
app.post('/apply_review_premium', async (req, res) => {
  try {
    const { user_id } = req.body;
    await pool.query('SELECT apply_review_premium($1)', [user_id]);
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
    await pool.query('SELECT apply_referral_premium($1,$2)', [referrer_id, referee_id]);
    await logAdminAction(referrer_id, 'apply_referral_premium', { referee_id });
    res.json({ success: true, message: 'Referral premium applied' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// PURCHASE PAID PLAN (₹99 / 30 days)
// =======================
app.post('/purchase_paid_plan', async (req, res) => {
  try {
    const { user_id, amount } = req.body;
    if (!amount || amount !== 99) throw new Error('Invalid amount. Only ₹99 is accepted');

    await pool.query('BEGIN');
    await pool.query('SELECT purchase_paid_plan($1,$2)', [user_id, amount]);
    await pool.query('COMMIT');

    res.json({ success: true, message: 'Paid plan purchased successfully. 30 days premium applied.' });
  } catch (err) {
    await pool.query('ROLLBACK');
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// BALANCE & HOLDINGS
// =======================
app.get('/balance/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;

    const walletRes = await pool.query('SELECT currency, balance FROM wallets WHERE user_id=$1', [user_id]);
    const userRes = await pool.query('SELECT is_premium, premium_expiry FROM users WHERE id=$1', [user_id]);
    const userPremium = userRes.rows[0] || { is_premium: false, premium_expiry: null };

    const tradesRes = await pool.query(
      "SELECT symbol, SUM(quantity) AS total_qty, SUM(total_amount) AS total_spent " +
      "FROM trades WHERE user_id=$1 AND status='active' GROUP BY symbol", [user_id]
    );

    const holdings = [];
    for (const trade of tradesRes.rows) {
      const tokenRes = await pool.query('SELECT price FROM tokens WHERE symbol=$1', [trade.symbol]);
      const currentPrice = tokenRes.rows[0]?.price || 0;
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
      wallets: walletRes.rows,
      holdings,
      premium: { isPremium: userPremium.is_premium, expiry: userPremium.premium_expiry },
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
    const txRes = await pool.query(
      'SELECT id, type, amount, currency, status, created_at FROM transactions WHERE user_id=$1 ORDER BY created_at DESC',
      [user_id]
    );
    res.json({ success: true, transactions: txRes.rows });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// ADMIN AUDIT LOG
// =======================
app.get('/admin_audit', async (req, res) => {
  try {
    const resLogs = await pool.query('SELECT * FROM admin_audit ORDER BY created_at DESC LIMIT 100');
    res.json({ success: true, logs: resLogs.rows });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// PUBLIC TOKENS (SHOW USER PREMIUM INFO)
// =======================
app.get('/public_tokens/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    const userRes = await pool.query('SELECT is_premium, premium_expiry FROM users WHERE id=$1', [user_id]);
    const userPremium = userRes.rows[0] || { is_premium: false, premium_expiry: null };

    const tokensRes = await pool.query(
      `
      SELECT t.symbol, t.name, t.price, t.max_buy_limit,
        COALESCE(SUM(CASE WHEN tr.side='buy' THEN tr.quantity ELSE -tr.quantity END),0) AS user_quantity
      FROM tokens t
      LEFT JOIN trades tr ON tr.symbol = t.symbol AND tr.user_id=$1 AND tr.status='active'
      GROUP BY t.symbol, t.name, t.price, t.max_buy_limit
      ORDER BY t.symbol
      `, [user_id]
    );

    res.json({
      success: true,
      tokens: tokensRes.rows,
      premium: { isPremium: userPremium.is_premium, expiry: userPremium.premium_expiry },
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
