// server.js
import 'dotenv/config.js';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4, validate as uuidValidate } from 'uuid';
import multer from 'multer';
import Razorpay from "razorpay";
import crypto from "crypto";

const app = express();
app.use(cors());
app.use(express.json());

/* =======================
   SUPABASE SETUP
======================= */
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY || !process.env.SUPABASE_ANON_KEY) {
  console.error("❌ Missing Supabase env variables");
  process.exit(1);
}

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const supabaseAnon = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);

/* =======================
   RAZORPAY SETUP
======================= */
let razorpay = null;
if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
  razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
  });
  console.log("✅ Razorpay enabled");
} else console.log("⚠️ Razorpay disabled (no keys)");

/* =======================
   MIDDLEWARES
======================= */
function requireAdmin(req, res, next) {
  const adminKey = req.headers["x-admin-key"];
  if (!adminKey || adminKey !== process.env.ADMIN_KEY) {
    return res.status(403).json({ success: false, error: "Admin access denied" });
  }
  next();
}

async function requireAuth(req, res, next) {
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ success: false, error: "Unauthorized" });

    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return res.status(401).json({ success: false, error: "Invalid token" });

    req.user = data.user;
    next();
  } catch (err) {
    return res.status(500).json({ success: false, error: "Auth middleware failed" });
  }
}
async function updatePassword(newPassword) {
  const { data, error } = await supabase.auth.updateUser({
    password: newPassword
  });

  if (error) {
    console.error("Error updating password:", error.message);
    return { success: false, error: error.message };
  }
  
  return { success: true, data };
}
/* =======================
   ADMIN LOG HELPER
======================= */
async function logAdminAction(actor, action, meta = {}) {
  try {
    await supabase.from("admin_audit").insert([{ id: uuidv4(), actor, action, meta }]);
  } catch (err) {
    console.error("❌ Admin log error:", err.message);
  }
}

/* =======================
   MULTER SETUP
======================= */
const upload = multer({ storage: multer.memoryStorage() });

/* =======================
   HEALTH CHECK
======================= */
app.get("/", (req, res) => res.send("🚀 Server is running!"));


/* =======================
   RAZORPAY WEBHOOK
======================= */
app.post("/razorpay/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!signature || !secret) return res.status(400).send("Missing signature/secret");

    const bodyString = req.body.toString("utf8");
    const expectedSignature = crypto.createHmac("sha256", secret).update(bodyString).digest("hex");
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))) {
      return res.status(400).send("Invalid signature");
    }

    const event = JSON.parse(bodyString);

    // Payment captured
    if (event.event === "payment.captured") {
      const { id: paymentId, order_id } = event.payload.payment.entity;

      const { data: paymentData } = await supabase
        .from("razorpay_payments")
        .select("*")
        .eq("order_id", order_id)
        .maybeSingle();

      if (!paymentData || paymentData.status === "paid") return res.json({ success: true });

      await supabase.from("razorpay_payments")
        .update({ status: "paid", razorpay_payment_id: paymentId })
        .eq("order_id", order_id);

      if (paymentData.product_symbol === "premium_plan") {
        await supabase.rpc("purchase_paid_plan", { p_user_id: paymentData.user_id, p_amount: paymentData.amount });
      } else {
        await supabase.rpc("buy_product", {
          p_buyer_id: paymentData.user_id,
          p_symbol: paymentData.product_symbol,
          p_quantity: paymentData.quantity,
          p_sell_id: paymentData.sell_id || null
        });
      }
    }

    // Payout events
    if (event.event?.startsWith("payout.")) {
      const { id: payout_id, status } = event.payload.payout.entity || {};
      let updateData = {};
      if (status === "processed") updateData.payout_status = "processed";
      if (status === "failed") updateData.payout_status = "failed";
      if (payout_id && Object.keys(updateData).length > 0) {
        await supabase.from("seller_payouts").update(updateData).eq("payout_id", payout_id);
      }
    }

    res.json({ success: true });
  } catch (err) {
    console.error("❌ Razorpay webhook error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/* =======================
   USERS
======================= */
app.post("/users", async (req, res) => {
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
      if (authErr.message?.toLowerCase().includes("already")) {
        return res.status(400).json({ success: false, error: "Email already exists" });
      }
      throw authErr;
    }

    const userId = createData.user.id;
    await supabase.from("users").insert([{ id: userId, email, name, referral_code: `REF${Math.random().toString(36).slice(2, 8).toUpperCase()}` }]);
    await logAdminAction(email, "create_user", { id: userId, name });

    res.json({ success: true, message: "Account created", user_id: userId });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) throw new Error("Email & password required");

    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    if (!data.user || !data.session) throw new Error("Login failed");

    if (!data.user.email_confirmed_at) return res.status(401).json({ success: false, error: "Verify email first" });

    const { data: profile } = await supabase.from("users").select("*").eq("id", data.user.id).maybeSingle();

    res.json({
      success: true,
      message: "Login successful",
      user: { id: data.user.id, email, name: profile?.name || "", is_premium: profile?.is_premium || false },
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token
    });
  } catch (err) {
    res.status(401).json({ success: false, error: err.message });
  }
});

// Forgot / Reset Password


app.post("/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ success: false, error: "Email required" });

    // Check if email exists
    const { data: users, error: fetchError } = await supabase
      .from("users")
      .select("id")
      .eq("email", email)
      .limit(1)
      .single();

    if (fetchError && fetchError.code !== "PGRST116") throw fetchError;
    if (!users) return res.status(404).json({ success: false, error: "Email not found" });

    // Send password reset email (Supabase built-in)
    const { data, error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${process.env.FRONTEND_URL}/reset-password` // your frontend reset page
    });

    if (error) throw error;

    res.json({ success: true, message: "Recovery email sent if email exists" });
  } catch (err) {
    console.error("❌ /forgot-password error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});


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


// Update user info (name, email, password)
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
// KYC SUBMIT / REVIEW
// =======================
app.post('/kyc/submit', requireAuth, async (req, res) => {
  try {
    const { full_name, dob, document_type, document_number, document_url } = req.body;
    const user_id = req.user.id;

    if (!full_name || !dob || !document_type || !document_number || !document_url) {
      return res.status(400).json({ success: false, error: 'All fields are required' });
    }

    if (document_type !== 'PAN') {
      return res.status(400).json({ success: false, error: 'Only PAN card KYC is accepted' });
    }

    const panRegex = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
    if (!panRegex.test(document_number.toUpperCase())) {
      return res.status(400).json({ success: false, error: 'Invalid PAN format. Example: ABCDE1234F' });
    }

    await supabase.rpc('submit_kyc', [
      user_id,
      full_name,
      dob,
      document_type,
      document_number.toUpperCase(),
      document_url
    ]);

    res.json({ success: true, message: 'KYC submitted successfully (PAN card)' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/kyc/review', requireAdmin, async (req, res) => {
  try {
    const { user_id, status } = req.body;
    if (!user_id || !status) throw new Error("Missing fields");
    if (!['approved','rejected'].includes(status)) throw new Error("Invalid status");

    await supabase.rpc('review_kyc', { p_user_id: user_id, p_status: status });
    res.json({ success: true, message: `KYC ${status} successfully` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
/* =======================
   PRODUCTS, PURCHASES, RESELL
======================= */
app.get("/products", async (req, res) => {
  const { data, error } = await supabase.from("products").select("*").eq("is_active", true);
  if (error) return res.status(400).json({ success: false, error: error.message });
  res.json({ success: true, products: data });
});

app.get("/purchases/:user_id", async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!uuidValidate(user_id)) throw new Error("Invalid user_id");

    const { data, error } = await supabase.from("razorpay_payments")
      .select("*")
      .eq("user_id", user_id)
      .eq("status", "paid")
      .order("created_at", { ascending: false });

    if (error) throw error;
    res.json({ success: true, purchases: data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post("/buy", async (req, res) => {
  try {
    const { user_id, symbol, quantity, sell_id } = req.body;
    if (!user_id || !symbol || !quantity) throw new Error("Missing fields");

    const { data: product } = await supabase.from("products").select("*").eq("symbol", symbol).maybeSingle();
    if (!product) throw new Error("Product not found");

    const totalAmount = product.price * quantity;
    const order = await razorpay.orders.create({
      amount: totalAmount*100,
      currency: "INR",
      receipt: `buy_${symbol}_${user_id}_${Date.now()}`,
      payment_capture: 1
    });

    await supabase.from("razorpay_payments").insert({
      user_id,
      order_id: order.id,
      amount: totalAmount,
      currency: "INR",
      status: "created",
      product_symbol: symbol,
      quantity,
      sell_id: sell_id || null
    });

    res.json({ success: true, order: { id: order.id, amount: order.amount, currency: order.currency, receipt: order.receipt }, key_id: process.env.RAZORPAY_KEY_ID });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// RESALE
app.post("/resell/list", async (req, res) => {
  try {
    const { user_id, symbol, quantity, sell_price } = req.body;
    const { error } = await supabase.rpc("list_product_for_resell", { p_user_id: user_id, p_symbol: symbol, p_quantity: quantity, p_sell_price: sell_price });
    if (error) throw error;
    res.json({ success: true, message: "Product listed for resell" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post("/resell/cancel", async (req, res) => {
  try {
    const { user_id, sell_id } = req.body;
    const { error } = await supabase.rpc("cancel_resell_listing", { p_user_id: user_id, p_sell_id: sell_id });
    if (error) throw error;
    res.json({ success: true, message: "Sell listing cancelled" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});


/* =======================
   CONTENT UPLOAD / WATCH / TRENDING
======================= */
app.post("/content/upload", upload.single("file"), async (req, res) => {
  try {
    const { title, description, creator_id } = req.body;
    const file = req.file;
    if (!file) throw new Error("File required");
    if (!creator_id || !uuidValidate(creator_id)) throw new Error("Invalid creator_id");

    const fileExt = file.originalname.split(".").pop();
    const fileName = `${uuidv4()}.${fileExt}`;
    const bucketName = "content";

    const { data: buckets } = await supabase.storage.listBuckets();
    if (!buckets.some(b => b.name === bucketName)) {
      await supabase.storage.createBucket(bucketName, { public: true });
    }

    const { error: uploadError } = await supabase.storage.from(bucketName).upload(fileName, file.buffer, { contentType: file.mimetype, upsert: false });
    if (uploadError) throw uploadError;

    const publicURL = `${process.env.SUPABASE_URL}/storage/v1/object/public/${bucketName}/${fileName}`;
    const { data: contentData } = await supabase.from("content").insert([{ creator_id, title, description, video_url: publicURL, file_type: file.mimetype.startsWith("image") ? "image" : "video", upload_status: "uploaded" }]).select().single();

    res.json({ success: true, content: contentData });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =======================
// UPDATE USER INFO (SECURE)
// =======================
// UPDATE USER INFO (SECURE)
app.post('/user/update-info', requireAuth, async (req, res) => {
  try {
    const { name, email, current_password, new_password } = req.body;
    const userId = req.user.id; // from JWT

    if (!name && !email && !new_password) {
      throw new Error("Nothing to update");
    }

    // 1️⃣ Password change
    if (new_password) {
      if (!current_password) throw new Error("Current password required");

      // Verify current password using anon client
      const { data: signInData, error: signErr } = await supabaseAnon.auth.signInWithPassword({
        email: req.user.email,
        password: current_password
      });

      if (signErr || !signInData?.user) {
        throw new Error("Current password is incorrect");
      }

      // Update password using service key (admin)
      const { error: passErr } = await supabase.auth.admin.updateUserById(userId, {
        password: new_password
      });

      if (passErr) throw passErr;
    }

    // 2️⃣ Update email / name
    const authUpdates = {};
    const dbUpdates = {};

    if (email) authUpdates.email = email;
    if (name) authUpdates.user_metadata = { name };
    if (email) dbUpdates.email = email;
    if (name) dbUpdates.name = name;

    if (Object.keys(authUpdates).length > 0) {
      // Update auth info
      const { error: authErr } = await supabase.auth.admin.updateUserById(userId, authUpdates);
      if (authErr) throw authErr;

      // Update DB profile
      const { error: dbErr } = await supabase.from('users').update(dbUpdates).eq('id', userId);
      if (dbErr) throw dbErr;
    }

    // Audit log
    await supabase.from("user_audit").insert({
      user_id: userId,
      action: "update_profile",
      meta: { name_updated: !!name, email_updated: !!email, password_changed: !!new_password }
    });

    res.json({ success: true, message: "User info updated successfully" });

  } catch (err) {
    console.error("❌ /user/update-info error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});


// ==============================
// Submit PAN KYC
// ==============================
// =============================


// =======================
// WATCH CONTENT (auto watchtime + ad revenue only)
// =======================
app.post("/content/watch", async (req, res) => {
  try {
    const { content_id, viewer_id, event_type } = req.body;

    if (!content_id || !viewer_id || !["start", "ping", "stop"].includes(event_type)) {
      return res.status(400).json({ success: false, error: "Invalid payload" });
    }
    if (!uuidValidate(content_id) || !uuidValidate(viewer_id)) {
      return res.status(400).json({ success: false, error: "Invalid UUID" });
    }

    const now = new Date();

    // Upsert watch record: insert if not exists
    const { data: watchData } = await supabase
      .from("content_views")
      .select("*")
      .eq("content_id", content_id)
      .eq("viewer_id", viewer_id)
      .maybeSingle();

    let watch_time_increment = 0;

    if (!watchData && event_type === "start") {
      await supabase.from("content_views").insert({
        content_id,
        viewer_id,
        last_event_at: now,
        watch_time: 0
      });
      return res.json({ success: true });
    }

    if (watchData) {
      const last_event_at = new Date(watchData.last_event_at || now);
      watch_time_increment = Math.max(0, (now - last_event_at) / 1000); // seconds

      await supabase.from("content_views").update({
        watch_time: (watchData.watch_time || 0) + watch_time_increment,
        last_event_at: now
      }).eq("id", watchData.id);
    }

    // Only calculate payouts on stop
    if (watchData && event_type === "stop") {
      const { data: allViews } = await supabase
        .from("content_views")
        .select("*")
        .eq("content_id", content_id);

      const totalWatchTime = allViews.reduce((sum, v) => sum + parseFloat(v.watch_time || 0), 0);

      if (totalWatchTime > 0) {
        const { data: contentData } = await supabase
          .from("content")
          .select("creator_id, ad_revenue")
          .eq("id", content_id)
          .maybeSingle();

        if (contentData) {
          const userWatchTime = (watchData.watch_time || 0) + watch_time_increment;
          const adRevenueTotal = parseFloat(contentData.ad_revenue) || 1; // Use real ad revenue

          const creatorRevenue = (userWatchTime / totalWatchTime) * adRevenueTotal * 0.6;
          const viewerRevenue = (userWatchTime / totalWatchTime) * adRevenueTotal * 0.1;

          // Insert payouts in batch
          await supabase.from("seller_payouts").insert([
            { seller_id: contentData.creator_id, amount: creatorRevenue, status: "initiated", source: "ad", related_user_id: viewer_id },
            { seller_id: viewer_id, amount: viewerRevenue, status: "initiated", source: "ad", related_user_id: contentData.creator_id }
          ]);
        }
      }
    }

    return res.json({ success: true });

  } catch (err) {
    console.error(`❌ /content/watch error | content_id: ${req.body.content_id} viewer_id: ${req.body.viewer_id}`, err);
    return res.status(500).json({ success: false });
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
    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    // 1️⃣ Get initiated payouts
    const { data: pendingPayouts, error: payoutErr } = await supabase
      .from("seller_payouts")
      .select("*")
      .eq("seller_id", user_id)
      .eq("payout_status", "initiated"); // only initiated

    if (payoutErr) throw payoutErr;
    if (!pendingPayouts || pendingPayouts.length === 0) {
      return res.json({ success: false, message: "No pending earnings to withdraw" });
    }

    // 2️⃣ Total amount
    const totalAmount = pendingPayouts.reduce((a, b) => a + parseFloat(b.amount), 0);

    // 3️⃣ Get user payout details
    const { data: kyc, error: kycErr } = await supabase
      .from("kyc")
      .select("*")
      .eq("user_id", user_id)
      .maybeSingle();

    if (kycErr) throw kycErr;
    if (!kyc) throw new Error("KYC not found");
    if (!kyc.payout_mode) throw new Error("User payout details missing");

    // 4️⃣ Create fund account object depending on mode
    let fund_account;
    if (kyc.payout_mode === "upi") {
      fund_account = {
        account_type: "vpa",
        vpa: { address: kyc.upi_id }
      };
    } else if (kyc.payout_mode === "bank") {
      fund_account = {
        account_type: "bank_account",
        bank_account: {
          name: kyc.account_holder_name,
          ifsc: kyc.ifsc_code,
          account_number: kyc.bank_account_number
        }
      };
    } else {
      throw new Error("Invalid payout mode");
    }

    // 5️⃣ Create payout request
    const payoutRequest = {
      account_number: process.env.RAZORPAY_ACCOUNT_NUMBER, // your main Razorpay account
      fund_account,
      amount: totalAmount * 100, // in paise
      currency: "INR",
      mode: kyc.payout_mode,
      purpose: "payout",
      queue_if_low_balance: true,
      narration: `Earnings withdrawal for user ${user_id}`,
      reference_id: `earnings_${user_id}_${Date.now()}`
    };

    // 6️⃣ Send to Razorpay
    const payout = await razorpay.payouts.create(payoutRequest);

    // 7️⃣ Update payouts table with Razorpay payout_id
    await supabase.from("seller_payouts")
      .update({ payout_id: payout.id, payout_status: "initiated" })
      .in("id", pendingPayouts.map(p => p.id));

    res.json({
      success: true,
      message: "Payout request sent successfully. Status will update after Razorpay confirmation.",
      total: totalAmount,
      razorpay_payout_id: payout.id
    });

  } catch (err) {
    console.error("❌ Payout Error:", err);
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
      status: "created",
      product_symbol: "premium_plan"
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
// SET / UPDATE USER PAYOUT INFO
// =======================
// GET USER PAYOUT INFO
// =======================
app.get("/payouts/info/:user_id", requireAuth, async (req, res) => {
  try {
    const { user_id } = req.params;

    if (!user_id || !uuidValidate(user_id)) {
      throw new Error("Invalid user_id");
    }

    // Ownership check
    if (req.user.id !== user_id) {
      return res.status(403).json({ success: false, error: "You can only view your own payout info" });
    }

    const { data: kyc, error } = await supabase
      .from("kyc")
      .select("*")
      .eq("user_id", user_id)
      .maybeSingle();

    if (error) throw error;
    if (!kyc) return res.status(404).json({ success: false, error: "KYC/payout info not found" });

    const payoutInfo = {
      payout_mode: kyc.payout_mode || null, // 'bank' or 'upi'
      bank_account_number: kyc.bank_account_number || null,
      account_holder_name: kyc.account_holder_name || null,
      ifsc_code: kyc.ifsc_code || null,
      upi_id: kyc.upi_id || null
    };

    res.json({ success: true, payoutInfo });

  } catch (err) {
    console.error("❌ /payouts/info error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// SET / UPDATE USER PAYOUT INFO
// =======================
app.post("/payouts/update", requireAuth, async (req, res) => {
  try {
    const { user_id, payout_mode, bank_account_number, account_holder_name, ifsc_code, upi_id } = req.body;

    if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

    // Ownership check
    if (req.user.id !== user_id) {
      return res.status(403).json({ success: false, error: "You can only update your own payout info" });
    }

    if (!["bank", "upi"].includes(payout_mode)) throw new Error("Invalid payout_mode");

    if (payout_mode === "bank") {
      if (!bank_account_number || !account_holder_name || !ifsc_code) {
        throw new Error("Missing bank details");
      }
    } else if (payout_mode === "upi") {
      if (!upi_id) throw new Error("Missing UPI ID");
    }

    // Upsert into KYC / payout table
    const { error } = await supabase.from("kyc").upsert({
      user_id,
      payout_mode,
      bank_account_number: bank_account_number || null,
      account_holder_name: account_holder_name || null,
      ifsc_code: ifsc_code || null,
      upi_id: upi_id || null
    }, { onConflict: "user_id" });

    if (error) throw error;

    const payoutInfo = {
      payout_mode,
      bank_account_number: bank_account_number || null,
      account_holder_name: account_holder_name || null,
      ifsc_code: ifsc_code || null,
      upi_id: upi_id || null
    };

    res.json({
      success: true,
      message: "Payout info saved successfully",
      payoutInfo
    });

  } catch (err) {
    console.error("❌ /payouts/update error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});
// Like a content
app.post("/content/like", requireAuth, async (req, res) => {
  try {
    const { content_id } = req.body;
    if (!content_id || !uuidValidate(content_id)) throw new Error("Invalid content_id");

    const { error } = await supabase.from("content_likes").upsert({
      content_id,
      user_id: req.user.id
    }, { onConflict: ["content_id", "user_id"] });

    if (error) throw error;
    res.json({ success: true, message: "Content liked" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Unlike a content
app.post("/content/unlike", requireAuth, async (req, res) => {
  try {
    const { content_id } = req.body;
    if (!content_id || !uuidValidate(content_id)) throw new Error("Invalid content_id");

    const { error } = await supabase.from("content_likes")
      .delete()
      .eq("content_id", content_id)
      .eq("user_id", req.user.id);

    if (error) throw error;
    res.json({ success: true, message: "Content unliked" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Get likes count for a content
app.get("/content/:id/likes", async (req, res) => {
  try {
    const { id } = req.params;
    if (!uuidValidate(id)) throw new Error("Invalid content_id");

    const { count, error } = await supabase.from("content_likes")
      .select("*", { count: "exact" })
      .eq("content_id", id);

    if (error) throw error;
    res.json({ success: true, total_likes: count });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Check if user liked a content
app.get("/content/:id/liked-by-user", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!uuidValidate(id)) throw new Error("Invalid content_id");

    const { data, error } = await supabase.from("content_likes")
      .select("*")
      .eq("content_id", id)
      .eq("user_id", req.user.id)
      .maybeSingle();

    if (error) throw error;
    res.json({ success: true, liked: !!data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
app.get("/recommendations/:user_id", requireAuth, async (req, res) => {
  try {
    const { user_id } = req.params;
    if (!uuidValidate(user_id)) throw new Error("Invalid user_id");

    // 1️⃣ Get all content the user watched
    const { data: watched, error: watchErr } = await supabase
      .from("content_views")
      .select("content_id, watch_time")
      .eq("viewer_id", user_id);
    if (watchErr) throw watchErr;

    const watchedContentIds = watched.map(w => w.content_id);

    // 2️⃣ Get tags of watched content
    const { data: watchedContent } = await supabase
      .from("content")
      .select("id, tags")
      .in("id", watchedContentIds);

    const userTags = watchedContent.flatMap(c => c.tags || []);

    // 3️⃣ Get likes of this user
    const { data: likedContent } = await supabase
      .from("content_likes")
      .select("content_id")
      .eq("user_id", user_id);

    const likedContentIds = likedContent.map(l => l.content_id);

    // 4️⃣ Fetch all content not yet watched
    const { data: allContent } = await supabase
      .from("content")
      .select("*")
      .not("id", "in", `(${watchedContentIds.map(id => `'${id}'`).join(",")})`);

    // 5️⃣ Fetch all content views for trending weight
    const { data: allViews } = await supabase.from("content_views").select("content_id, watch_time");

    const totalWatchTimeMap = {};
    allViews.forEach(v => {
      if (!v.content_id || !uuidValidate(v.content_id)) return;
      totalWatchTimeMap[v.content_id] = (totalWatchTimeMap[v.content_id] || 0) + parseFloat(v.watch_time || 0);
    });

    // 6️⃣ Score each content
    const recommendations = allContent.map(c => {
      const tagMatches = c.tags?.filter(t => userTags.includes(t))?.length || 0;

      const watchTimeWeight = tagMatches; // basic weight
      const likeWeight = likedContentIds.includes(c.id) ? 1 : 0;
      const trendingWeight = (totalWatchTimeMap[c.id] || 0) / 1000; // normalize

      const score = 0.6 * watchTimeWeight + 0.3 * likeWeight + 0.1 * trendingWeight;
      return { ...c, score };
    })
    .filter(c => c.score > 0)
    .sort((a,b) => b.score - a.score)
    .slice(0, 20);

    res.json({ success: true, recommendations });

  } catch (err) {
    console.error("❌ /recommendations error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});

