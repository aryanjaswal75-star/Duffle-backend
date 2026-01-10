// server.js
import 'dotenv/config.js';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4, validate as uuidValidate } from 'uuid';
import multer from 'multer';
import Razorpay from "razorpay";
import crypto from "crypto";
import axios from "axios"; // If you want to call Razorpay directly via REST API

let razorpay = null;

if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
  razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
  console.log("✅ Razorpay enabled");
} else {
  console.log("⚠️ Razorpay disabled (no keys)");
}


const app = express();
app.use(express.json());
app.use(cors());

// =======================
// Multer for content uploads
// =======================
const storage = multer.memoryStorage();
const upload = multer({ storage });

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
// LOGIN
// =======================
app.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) throw new Error("Email and password are required");

    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;

    const user = data.user;
    const session = data.session;
    if (!user || !session) throw new Error("Login failed");

    if (!user.email_confirmed_at) {
      return res.status(401).json({ success: false, error: "Please verify your email first" });
    }

    const { data: profile } = await supabase
      .from('users')
      .select('*')
      .eq('id', user.id)
      .maybeSingle();

    res.json({
      success: true,
      message: "Login successful",
      user: {
        id: user.id,
        email: user.email,
        name: profile?.name || "",
        is_premium: profile?.is_premium || false,
        premium_expiry: profile?.premium_expiry || null,
        referral_code: profile?.referral_code || null
      },
      access_token: session.access_token,
      refresh_token: session.refresh_token
    });
  } catch (err) {
    res.status(401).json({ success: false, error: err.message });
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
// UPDATE USER INFO
// =======================
// =======================
// UPDATE USER INFO
// =======================
app.post('/user/update-info', async (req, res) => {
  try {
    const { user_id, name, email, current_password, new_password } = req.body;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");
    if (!name && !email && !new_password) throw new Error("Nothing to update");

    // 1️⃣ Update password if needed
    if (new_password) {
      if (!current_password) throw new Error("Current password required");

      // Verify current password
      const { data: authUser } = await supabase.auth.admin.getUserById(user_id);
      if (!authUser?.user?.email) throw new Error("User not found");

      const { error: signErr } = await supabaseAnon.auth.signInWithPassword({
        email: authUser.user.email,
        password: current_password
      });
      if (signErr) throw new Error("Current password is incorrect");

      // Update password using admin client
      const { error: passErr } = await supabase.auth.admin.updateUserById(user_id, { password: new_password });
      if (passErr) throw passErr;
    }

    // 2️⃣ Update email or name using SERVICE KEY client (bypass RLS)
    const updates = {};
    if (email) updates.email = email;
    if (name) updates.user_metadata = { name };

    if (Object.keys(updates).length > 0) {
      const { error: authErr } = await supabase.auth.admin.updateUserById(user_id, updates);
      if (authErr) throw authErr;

      // Update public table using SERVICE_KEY client
      const { error: dbErr } = await supabase
        .from('users') // supabase with SERVICE_KEY
        .update({
          name: name || undefined,
          email: email || undefined
        })
        .eq('id', user_id);

      if (dbErr) throw dbErr;
    }

    await logAdminAction(user_id, 'update_user_info', { name, email, password_changed: !!new_password });

    res.json({ success: true, message: "User info updated successfully", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});



// ==============================
// Submit PAN KYC
// ==============================
// ==============================
// ==============================
// Submit PAN KYC
// ==============================
app.post('/kyc/submit', async (req, res) => {
  try {
    const { user_id, full_name, dob, document_number, document_url } = req.body;

    // 1️⃣ Validate required fields
    if (!user_id || !full_name || !dob || !document_number || !document_url) {
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }

    // 2️⃣ Validate UUID
    if (!uuidValidate(user_id)) {
      return res.status(400).json({ success: false, error: 'Invalid user_id' });
    }

    // 3️⃣ Validate PAN format
    const panRegex = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
    if (!panRegex.test(document_number.toUpperCase())) {
      return res.status(400).json({ success: false, error: 'Invalid PAN format' });
    }

    // 4️⃣ Check if user exists (use service-key client to bypass RLS)
    const { data: userExists, error: userErr } = await supabase
      .from('users')
      .select('id')
      .eq('id', user_id)
      .maybeSingle();

    if (userErr) throw userErr;
    if (!userExists) {
      return res.status(404).json({ success: false, error: 'User not found. Cannot submit KYC.' });
    }

    // 5️⃣ Call the submit_kyc RPC
    const { error: kycErr } = await supabase.rpc('submit_kyc', {
      p_user_id: user_id,
      p_full_name: full_name,
      p_dob: dob,
      p_document_type: 'PAN',
      p_document_number: document_number.toUpperCase(),
      p_document_url: document_url
    });

    if (kycErr) {
      return res.status(400).json({ success: false, error: kycErr.message });
    }

    res.json({ success: true, message: 'KYC submitted successfully' });

  } catch (err) {
    console.error("❌ /kyc/submit error:", err);
    res.status(500).json({ success: false, error: 'Server error' });
  }
});

// ==============================
// Admin Review KYC
// ==============================
app.post('/kyc/review', async (req, res) => {
    try {
        const { user_id, status } = req.body;

        if (!user_id || !status) {
            return res.status(400).json({ success: false, error: 'Missing user_id or status' });
        }

        if (!['approved', 'rejected'].includes(status)) {
            return res.status(400).json({ success: false, error: 'Invalid status' });
        }

        const { error } = await supabase.rpc('review_kyc', {
            p_user_id: user_id,
            p_status: status
        });

        if (error) {
            return res.status(400).json({ success: false, error: error.message });
        }

        res.json({ success: true, message: `KYC ${status} successfully` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Server error' });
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
// =======================
// GET USER PURCHASES
// =======================
app.get('/purchases/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    // Fetch all successful purchases for this user
    const { data, error } = await supabase.from('razorpay_payments')
      .select('*')
      .eq('user_id', user_id)
      .eq('status', 'paid') // only paid
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.json({ success: true, purchases: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// BUY PRODUCT WITH RAZORPAY
// =======================
app.post('/buy', async (req, res) => {
  try {
    const { user_id, symbol, quantity, sell_id } = req.body;
    if (!user_id || !symbol || !quantity) throw new Error("Missing required fields");

    // 1️⃣ Fetch product price
    const { data: product, error: prodErr } = await supabase.from('products')
      .select('*').eq('symbol', symbol).maybeSingle();

    if (prodErr) throw prodErr;
    if (!product) throw new Error("Product not found");

    const totalAmount = product.price * quantity; // in INR

    // 2️⃣ Create Razorpay order
    const order = await razorpay.orders.create({
      amount: totalAmount * 100, // paise
      currency: "INR",
      receipt: `buy_${symbol}_${user_id}_${Date.now()}`,
      payment_capture: 1
    });

    // 3️⃣ Save order in DB
    const { error: dbErr } = await supabase.from('razorpay_payments').insert({
      user_id,
      order_id: order.id,
      amount: totalAmount,
      currency: "INR",
      status: "created",
      product_symbol: symbol,
      quantity,
      sell_id: sell_id || null
    });
    if (dbErr) throw dbErr;

    // 4️⃣ Return order to client
    res.json({
      success: true,
      message: "Razorpay order created",
      order: {
        id: order.id,
        amount: order.amount,
        currency: order.currency,
        receipt: order.receipt
      },
      key_id: process.env.RAZORPAY_KEY_ID
    });

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post("/buy/verify", async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      throw new Error("Missing fields");
    }

    // 1️⃣ Verify signature
    const generated_signature = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (generated_signature !== razorpay_signature) {
      throw new Error("Invalid signature");
    }

    // 2️⃣ Mark payment as paid
    const { data: paymentData, error: updateErr } = await supabase.from("razorpay_payments")
      .update({ status: "paid", razorpay_payment_id })
      .eq("order_id", razorpay_order_id)
      .select()
      .maybeSingle();

    if (updateErr) throw updateErr;
    if (!paymentData) throw new Error("Payment record not found");

    // 3️⃣ Call your existing `buy_product` RPC
    const { error: buyErr } = await supabase.rpc('buy_product', {
      p_buyer_id: paymentData.user_id,
      p_symbol: paymentData.product_symbol,
      p_quantity: paymentData.quantity,
      p_sell_id: paymentData.sell_id || null
    });

    if (buyErr) throw buyErr;

    res.json({ success: true, message: "Purchase successful" });

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// RESALE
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
app.post('/content/upload', upload.single('file'), async (req, res) => {
  try {
    const { title, description, creator_id } = req.body;
    const file = req.file;

    if (!file) return res.status(400).json({ success: false, error: 'File is required' });
    if (!creator_id) return res.status(400).json({ success: false, error: 'creator_id is required' });

    // Generate unique file name
    const fileExt = file.originalname.split('.').pop();
    const fileName = `${uuidv4()}.${fileExt}`;

    const bucketName = 'content';

    // ✅ Ensure bucket exists
    const { data: buckets } = await supabase.storage.listBuckets();
    if (!buckets.some(b => b.name === bucketName)) {
      console.log(`🛠 Bucket "${bucketName}" not found. Creating...`);
      const { error: createErr } = await supabase.storage.createBucket(bucketName, { public: true });
      if (createErr) throw createErr;
      console.log(`✅ Bucket "${bucketName}" created`);
    }

    // Upload to Supabase Storage
    const { data, error: uploadError } = await supabase.storage
      .from(bucketName)
      .upload(fileName, file.buffer, {
        contentType: file.mimetype,
        upsert: false
      });

    if (uploadError) return res.status(500).json({ success: false, error: uploadError.message });

    // Generate public URL
    const publicURL = `${process.env.SUPABASE_URL}/storage/v1/object/public/${bucketName}/${fileName}`;

    // Save metadata to Supabase table "content"
    const { data: contentData, error: dbError } = await supabase
      .from('content')
      .insert([{
        creator_id,
        title,
        description,
        video_url: publicURL,
        file_type: file.mimetype.startsWith('image') ? 'image' : 'video',
        ad_revenue: 0 // initial ad revenue
      }])
      .select()
      .single();

    if (dbError) return res.status(500).json({ success: false, error: dbError.message });

    res.json({ success: true, message: 'File uploaded successfully', content: contentData });

  } catch (err) {
    console.error('❌ /content/upload error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});


app.post("/content/complete-upload", async (req, res) => {
  try {
    const { content_id } = req.body;
    if (!content_id || !uuidValidate(content_id)) {
      return res.status(400).json({ success: false, error: "Invalid content_id" });
    }

    const bucketName = 'content';

    // ✅ Ensure bucket exists
    const { data: buckets, error: bucketErr } = await supabase.storage.listBuckets();
    if (bucketErr) throw bucketErr;

    if (!buckets.some(b => b.name === bucketName)) {
      console.log(`🛠 Bucket "${bucketName}" not found. Creating...`);
      const { error: createErr } = await supabase.storage.createBucket(bucketName, { public: true });
      if (createErr) throw createErr;
      console.log(`✅ Bucket "${bucketName}" created`);
    }

    // Update content upload status
    const { data, error } = await supabase
      .from("content")
      .update({ upload_status: "completed" })
      .eq("id", content_id)
      .select()
      .maybeSingle();

    if (error) return res.status(400).json({ success: false, error: error.message });
    if (!data) return res.status(404).json({ success: false, error: "Content not found" });

    res.json({ success: true, message: "Upload completed", content: data });

  } catch (err) {
    console.error("❌ /content/complete-upload error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// =======================
// WATCH CONTENT (auto watchtime + ad revenue only)
// =======================
app.post("/content/watch", async (req, res) => {
  try {
    const { content_id, viewer_id, event_type } = req.body; 
    if (!content_id || !viewer_id || !["start", "ping", "stop"].includes(event_type)) {
      return res.status(400).json({ success: false, error: "Missing fields or invalid event_type" });
    }
    if (!uuidValidate(content_id) || !uuidValidate(viewer_id)) {
      return res.status(400).json({ success: false, error: "Invalid content_id or viewer_id" });
    }

    const now = new Date();
    const bucketName = 'content';

    // ✅ Ensure bucket exists
    const { data: buckets, error: bucketErr } = await supabase.storage.listBuckets();
    if (bucketErr) throw bucketErr;
    if (!buckets.some(b => b.name === bucketName)) {
      console.log(`🛠 Bucket "${bucketName}" not found. Creating...`);
      const { error: createErr } = await supabase.storage.createBucket(bucketName, { public: true });
      if (createErr) throw createErr;
      console.log(`✅ Bucket "${bucketName}" created`);
    }

    // 1️⃣ Fetch existing watch record
    const { data: watchData, error: watchErr } = await supabase
      .from("content_views")
      .select("*")
      .eq("content_id", content_id)
      .eq("viewer_id", viewer_id)
      .maybeSingle();
    if (watchErr) throw watchErr;

    let watch_time_increment = 0;

    // 2️⃣ Handle start
    if (!watchData) {
      if (event_type === "start") {
        await supabase.from("content_views").insert({
          content_id,
          viewer_id,
          last_event_at: now,
          watch_time: 0
        });
        return res.json({ success: true, message: "Watch started" });
      } else {
        return res.status(400).json({ success: false, error: "Start watch first" });
      }
    }

    // 3️⃣ Calculate incremental watchtime
    const last_event_at = new Date(watchData.last_event_at || now);
    watch_time_increment = (now - last_event_at) / 1000; // seconds

    // Update watchtime in DB
    await supabase.from("content_views").update({
      watch_time: (watchData.watch_time || 0) + watch_time_increment,
      last_event_at: now
    }).eq("id", watchData.id);

    // 4️⃣ Handle stop -> distribute ad revenue
    if (event_type === "stop") {
      const { data: allViews } = await supabase
        .from("content_views")
        .select("*")
        .eq("content_id", content_id);

      const validViews = allViews.filter(v => uuidValidate(v.viewer_id));
      const totalWatchTime = validViews.reduce((sum, v) => sum + parseFloat(v.watch_time || 0), 0);
      if (totalWatchTime <= 0) return res.json({ success: true, message: "No watchtime yet" });

      const { data: contentData } = await supabase
        .from("content")
        .select("creator_id, ad_revenue")
        .eq("id", content_id)
        .maybeSingle();

      if (!contentData) return res.status(404).json({ success: false, error: "Content not found" });

      const totalAdRevenue = parseFloat(contentData.ad_revenue || 0);
      if (totalAdRevenue <= 0) return res.json({ success: true, message: "No ad revenue yet" });

      const userWatchTime = (watchData.watch_time || 0) + watch_time_increment;
      const userRevenue = (userWatchTime / totalWatchTime) * totalAdRevenue;
      const creatorRevenue = userRevenue * 0.6;
      const viewerRevenue = userRevenue * 0.1;

      await supabase.from("seller_payouts").insert([
        { seller_id: contentData.creator_id, amount: creatorRevenue, status: "initiated", source: "ad", related_user_id: viewer_id },
        { seller_id: viewer_id, amount: viewerRevenue, status: "initiated", source: "ad", related_user_id: contentData.creator_id }
      ]);

      return res.json({
        success: true,
        message: "Watch ended, ad revenue distributed",
        user_watchtime: userWatchTime,
        creator_revenue: creatorRevenue,
        viewer_revenue: viewerRevenue
      });
    }

    res.json({ success: true, message: "Watch time updated", watch_time_increment });

  } catch (err) {
    console.error("❌ /content/watch error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});


app.get("/earnings/:user_id", async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    // Fetch all payouts for this user
    const { data: payouts, error } = await supabase
      .from("seller_payouts")
      .select("*")
      .eq("seller_id", user_id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    // Categorize by status
    const earnings = {
      pending_request: 0, // requested by user, not yet sent to Razorpay
      initiated: 0,       // sent to Razorpay, waiting confirmation
      processed: 0,       // payout successful
      failed: 0,          // payout failed
      total: 0
    };

    payouts.forEach(p => {
      const amount = parseFloat(p.amount || 0);
      switch (p.payout_status || p.status) {
        case "pending_request":
          earnings.pending_request += amount;
          break;
        case "initiated":
          earnings.initiated += amount;
          break;
        case "processed":
          earnings.processed += amount;
          break;
        case "failed":
          earnings.failed += amount;
          break;
        default:
          break;
      }
      earnings.total += amount;
    });

    res.json({ success: true, earnings, payouts });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});




app.post("/earnings/withdraw", async (req, res) => {
  try {
    const { user_id } = req.body;
    if (!user_id) throw new Error("user_id is required");

    // 1️⃣ Get pending payouts for this user
    const { data: pendingPayouts, error: payoutErr } = await supabase
      .from("seller_payouts")
      .select("*")
      .eq("seller_id", user_id)
      .eq("status", "initiated"); // only pending

    if (payoutErr) throw payoutErr;
    if (!pendingPayouts || pendingPayouts.length === 0) {
      return res.json({ success: false, message: "No pending earnings to withdraw" });
    }

    // 2️⃣ Calculate total amount
    const totalAmount = pendingPayouts.reduce((a, b) => a + parseFloat(b.amount), 0);

    // 3️⃣ Fetch user payout details from KYC table
    const { data: kyc, error: kycErr } = await supabase
      .from("kyc")
      .select("*")
      .eq("user_id", user_id)
      .maybeSingle();

    if (kycErr) throw kycErr;
    if (!kyc) throw new Error("User KYC not found");
    if (!kyc.payout_mode) throw new Error("User payout details not found");

    // 4️⃣ Create Razorpay Payout
    const payoutData = {
      account_number: process.env.RAZORPAY_ACCOUNT_NUMBER,
      fund_account: {
        account_type: kyc.payout_mode === "upi" ? "vpa" : "bank_account",
        bank_account: kyc.payout_mode === "bank" ? {
          name: kyc.account_holder_name,
          ifsc: kyc.ifsc_code,
          account_number: kyc.bank_account_number
        } : undefined,
        vpa: kyc.payout_mode === "upi" ? kyc.upi_id : undefined
      },
      amount: totalAmount * 100, // paise
      currency: "INR",
      mode: kyc.payout_mode,
      purpose: "payout",
      queue_if_low_balance: true,
      narration: `Earnings withdrawal for user ${user_id}`,
      reference_id: `earnings_${user_id}_${Date.now()}`
    };

    // 5️⃣ Save a temporary record with status "initiated"
    const { data: payoutRecord, error: dbErr } = await supabase
      .from("seller_payouts")
      .update({ payout_status: "pending_request" })
      .in("id", pendingPayouts.map(p => p.id))
      .select("*");

    if (dbErr) throw dbErr;

    // 6️⃣ Send payout request to Razorpay
    const razorpayPayout = await razorpay.payouts.create(payoutData);

    // 7️⃣ Update seller_payouts with Razorpay payout_id
    await supabase
      .from("seller_payouts")
      .update({ payout_id: razorpayPayout.id, payout_status: "initiated" })
      .in("id", pendingPayouts.map(p => p.id));

    res.json({ success: true, message: "Payout request sent. Will mark processed after Razorpay confirmation.", total: totalAmount, razorpay_payout_id: razorpayPayout.id });

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// REFERRALS
// =======================
app.post('/apply-referral', async (req, res) => {
  try {
    const { referee_id, referral_code } = req.body;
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
// TRANSACTIONS
// =======================
app.get('/transactions/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    const { data, error } = await supabase.from('transactions')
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
    const { data, error } = await supabase.from("admin_audit")
      .select('*')
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json({ success: true, logs: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// PREMIUM
// =======================
async function ensureUserExists(user_id) {
  if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

  const { data, error } = await supabase.from('users').select('id').eq('id', user_id).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("User does not exist");
}

app.post('/premium/review', async (req, res) => {
  try {
    const { user_id } = req.body;
    await ensureUserExists(user_id);
    const { error } = await supabase.rpc("apply_review_premium", { p_user_id: user_id });
    if (error) throw error;
    await logAdminAction(user_id, "apply_review_premium");
    res.json({ success: true, message: "Review premium applied", user_id });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// PREMIUM PURCHASE WITH RAZORPAY
// =======================
app.post('/premium/purchase', async (req, res) => {
  try {
    const { user_id, amount = 99 } = req.body; // only ₹99 plan
    if (!user_id) throw new Error("Invalid user_id");
    if (amount != 99) throw new Error("Only ₹99 accepted for 30-day premium");

    // 1️⃣ Ensure user exists
    const { data: userExists, error: userErr } = await supabase.from('users')
      .select('id').eq('id', user_id).maybeSingle();
    if (userErr) throw userErr;
    if (!userExists) throw new Error("User not found");

    // 2️⃣ Create Razorpay order
    const order = await razorpay.orders.create({
      amount: amount * 100, // in paise
      currency: "INR",
      receipt: `premium_${user_id}_${Date.now()}`,
      payment_capture: 1
    });

    // 3️⃣ Save order in DB
    const { error: dbErr } = await supabase.from('razorpay_payments').insert({
      user_id,
      order_id: order.id,
      amount,
      currency: "INR",
      status: "created"
    });
    if (dbErr) throw dbErr;

    // 4️⃣ Return order to client
    res.json({
      success: true,
      message: "Razorpay order created",
      order: {
        id: order.id,
        amount: order.amount,
        currency: order.currency,
        receipt: order.receipt
      },
      key_id: process.env.RAZORPAY_KEY_ID
    });

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post("/razorpay/verify", async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature)
      throw new Error("Missing fields");

    // 1️⃣ Verify signature
    const generated_signature = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (generated_signature !== razorpay_signature)
      throw new Error("Invalid signature");

    // 2️⃣ Update payment status
    const { data: paymentData, error: updateErr } = await supabase.from("razorpay_payments")
      .update({ status: "paid", razorpay_payment_id })
      .eq("order_id", razorpay_order_id)
      .select()
      .maybeSingle();

    if (updateErr) throw updateErr;
    if (!paymentData) throw new Error("Payment record not found");

    // 3️⃣ Determine what the payment was for
    if (paymentData.product_symbol === "premium_plan") {
      // Grant premium
      const { error: premiumErr } = await supabase.rpc("purchase_paid_plan", {
        p_user_id: paymentData.user_id,
        p_amount: paymentData.amount
      });
      if (premiumErr) throw premiumErr;

      return res.json({ success: true, message: "Premium granted" });
    } else {
      // It's a product purchase
      const { error: buyErr } = await supabase.rpc("buy_product", {
        p_buyer_id: paymentData.user_id,
        p_symbol: paymentData.product_symbol,
        p_quantity: paymentData.quantity,
        p_sell_id: paymentData.sell_id || null
      });
      if (buyErr) throw buyErr;

      return res.json({ success: true, message: "Product purchased successfully" });
    }

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});


// =======================
// RAZORPAY WEBHOOK
// =======================
app.post('/razorpay/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];
    const body = req.body;

    // Verify webhook signature
    const expectedSignature = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(body.toString())
      .digest("hex");

    if (signature !== expectedSignature) return res.status(400).send("Invalid signature");

    const event = JSON.parse(body.toString());

    // ✅ Handle payment captured (existing product/premium payments)
    if (event.event === "payment.captured") {
      const { id: paymentId, order_id } = event.payload.payment.entity;

      await supabase.from("razorpay_payments")
        .update({ status: "paid", razorpay_payment_id: paymentId })
        .eq("order_id", order_id);

      const { data: paymentData } = await supabase.from("razorpay_payments")
        .select("*").eq("order_id", order_id).maybeSingle();

      if (paymentData) {
        if (paymentData.product_symbol === "premium_plan") {
          await supabase.rpc("purchase_paid_plan", {
            p_user_id: paymentData.user_id,
            p_amount: paymentData.amount
          });
        } else {
          await supabase.rpc("buy_product", {
            p_buyer_id: paymentData.user_id,
            p_symbol: paymentData.product_symbol,
            p_quantity: paymentData.quantity,
            p_sell_id: paymentData.sell_id || null
          });
        }
      }
    }

    // ✅ Handle payout processed
    if (event.event === "payout.processed") {
      const { id: payout_id, status } = event.payload.payout.entity;

      if (status === "processed") {
        await supabase.from("seller_payouts")
          .update({ status: "processed", payout_status: "processed" })
          .eq("payout_id", payout_id);
      } else if (status === "failed") {
        await supabase.from("seller_payouts")
          .update({ status: "initiated", payout_status: "failed" })
          .eq("payout_id", payout_id);
      }
    }

    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});


// =======================
// GET ALL CONTENT
// =======================
app.get('/content', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('content')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.json({ success: true, content: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// GET SINGLE CONTENT BY ID
// =======================
app.get('/content/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await supabase
      .from('content')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, error: "Content not found" });

    // Get total views and total ad revenue
    const { data: viewsData, error: viewsError } = await supabase
      .from('content_views')
      .select('watch_time')
      .eq('content_id', id);

    if (viewsError) throw viewsError;

    const totalWatchTime = viewsData.reduce((acc, v) => acc + parseFloat(v.watch_time || 0), 0);

    res.json({ success: true, content: data, total_watch_time: totalWatchTime, total_views: viewsData.length });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
// =======================
// GET TRENDING CONTENT
// =======================
// =======================
// GET TRENDING CONTENT
// =======================
app.get('/content/trending', async (req, res) => {
  try {
    // 1️⃣ Fetch all content
    const { data: contentData, error: contentError } = await supabase
      .from('content')
      .select('*');

    if (contentError) throw contentError;
    if (!contentData || contentData.length === 0) return res.json({ success: true, content: [] });

    // 2️⃣ Fetch all content views
    const { data: viewsData, error: viewsError } = await supabase
      .from('content_views')
      .select('*');

    if (viewsError) throw viewsError;

    // 3️⃣ Aggregate watch time per content safely
    const watchTimeMap = {};
    const viewCountMap = {};

    viewsData.forEach(v => {
      const { content_id, watch_time } = v;

      // ✅ Ignore invalid UUIDs
      if (!content_id || !uuidValidate(content_id)) return;

      const time = parseFloat(watch_time || 0);
      if (!watchTimeMap[content_id]) watchTimeMap[content_id] = 0;
      if (!viewCountMap[content_id]) viewCountMap[content_id] = 0;

      watchTimeMap[content_id] += time;
      viewCountMap[content_id] += 1;
    });

    // 4️⃣ Attach total watch time and total views to each content
    const enrichedContent = contentData.map(c => ({
      ...c,
      total_watch_time: watchTimeMap[c.id] || 0,
      total_views: viewCountMap[c.id] || 0
    }));

    // 5️⃣ Sort by total_watch_time descending
    enrichedContent.sort((a, b) => b.total_watch_time - a.total_watch_time);

    // 6️⃣ Return top 10 trending
    const topTrending = enrichedContent.slice(0, 10);

    res.json({ success: true, content: topTrending });

  } catch (err) {
    console.error("❌ /content/trending error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// GET ALL PAYOUTS (ADMIN)
// =======================
app.get("/admin/payouts", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("seller_payouts")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) throw error;

    res.json({ success: true, payouts: data });

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// START SERVER
// =======================
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));

