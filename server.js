// server.js
import 'dotenv/config.js';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4, validate as uuidValidate } from 'uuid';
import multer from 'multer';
import Razorpay from "razorpay";
import crypto from "crypto";
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import ffmpeg from "fluent-ffmpeg"; // for video duration
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";

ffmpeg.setFfmpegPath(ffmpegInstaller.path);
import cron from "node-cron";

// Temporary folder for resumable uploads
const TMP_UPLOAD_DIR = path.resolve("tmp/uploads");
// Ensure folder exists
fs.mkdirSync(TMP_UPLOAD_DIR, { recursive: true });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
    return res.status(403).json({
      success: false,
      error: "Admin access denied"
    });
  }

  next();
}


// Helper to get video duration in seconds
const getVideoDuration = (filePath) =>
  new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) return reject(err);
      resolve(metadata.format.duration);
    });
  });
async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }

    const token = authHeader.replace("Bearer ", "");

    // ✅ ALWAYS use anon client here
    const { data, error } = await supabaseAnon.auth.getUser(token);

    if (error || !data?.user) {
      return res.status(401).json({ success: false, error: "Invalid token" });
    }

    req.user = data.user;
    next();
  } catch (err) {
    console.error("Auth error:", err);
    return res.status(401).json({ success: false, error: "Unauthorized" });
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

// Multer setup for memory storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 }, // max 200MB per chunk
});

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


/* ======================= RESET PASSWORD ======================= */
app.post("/reset-password", async (req, res) => {
  try {
    const { access_token, new_password } = req.body;

    if (!access_token || !new_password) {
      throw new Error("access_token & new_password required");
    }

    const client = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY,
      {
        global: {
          headers: {
            Authorization: `Bearer ${access_token}`
          }
        }
      }
    );

    const { error } = await client.auth.updateUser({
      password: new_password
    });

    if (error) throw error;

    res.json({ success: true, message: "Password reset successful" });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});


/* =======================
   KYC SUBMIT
======================= */
/* =======================
   KYC SUBMIT
======================= */
app.post('/api/kyc/submit', async (req, res) => {
  const { user_id, full_name, dob, document_type, document_number, document_url } = req.body;

  if (!user_id || !full_name || !dob || !document_type || !document_number || !document_url) {
    return res.status(400).json({ success: false, error: 'All KYC fields are required' });
  }

  try {
    // 1️⃣ Check existing KYC
    const { data: existingKyc, error: fetchError } = await supabase
      .from('user_kyc')
      .select('*')
      .eq('user_id', user_id)
      .maybeSingle();
    if (fetchError) throw fetchError;

    if (existingKyc?.status === 'approved') {
      return res.status(200).json({
        success: true,
        message: 'KYC already approved and cannot be updated',
        kyc: existingKyc
      });
    }

    // 2️⃣ Insert or update pending KYC
    const { error: kycError } = await supabase.rpc('submit_kyc', {
      p_user_id: user_id,
      p_full_name: full_name,
      p_dob: dob,
      p_document_type: document_type,
      p_document_number: document_number,
      p_document_url: document_url
    });
    if (kycError) throw kycError;

    // 3️⃣ Fetch updated KYC
    const { data: updatedKyc, error: updatedError } = await supabase
      .from('user_kyc')
      .select('*')
      .eq('user_id', user_id)
      .maybeSingle();
    if (updatedError) throw updatedError;

    res.json({ success: true, message: 'KYC submitted successfully', kyc: updatedKyc });
  } catch (err) {
    console.error('❌ /api/kyc/submit error:', err);
    res.status(400).json({ success: false, error: err.message });
  }
});
/* =======================
   KYC REVIEW
======================= */
app.post('/api/kyc/review', async (req, res) => {
  const { user_id: kyc_user_id, status } = req.body;

  if (!kyc_user_id) return res.status(400).json({ success: false, error: 'user_id is required' });
  if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ success: false, error: 'Invalid status' });

  try {
    // Fetch KYC
    const { data: existingKyc, error: fetchError } = await supabase
      .from('user_kyc')
      .select('*')
      .eq('user_id', kyc_user_id)
      .maybeSingle();
    if (fetchError) throw fetchError;

    if (!existingKyc) return res.status(404).json({ success: false, error: 'KYC record not found' });
    if (existingKyc.status === 'approved') {
      return res.status(200).json({
        success: true,
        message: 'KYC already approved and cannot be updated',
        kyc: existingKyc
      });
    }

    // Update KYC status
    const { error: reviewError } = await supabase.rpc('review_kyc', {
      p_user_id: kyc_user_id,
      p_status: status
    });
    if (reviewError) throw reviewError;

    const { data: updatedKyc, error: updatedError } = await supabase
      .from('user_kyc')
      .select('*')
      .eq('user_id', kyc_user_id)
      .maybeSingle();
    if (updatedError) throw updatedError;

    res.json({ success: true, message: `KYC ${status} successfully`, kyc: updatedKyc });
  } catch (err) {
    console.error('❌ /api/kyc/review error:', err);
    res.status(400).json({ success: false, error: err.message });
  }
});

/* =======================
   UPDATE USER INFO
======================= */
// POST /user/update-info (no Bearer token, but current_password required for all updates)
app.post("/user/update-info", async (req, res) => {
  try {
    const { user_id, name, email, current_password, new_password } = req.body;

    if (!user_id || !uuidValidate(user_id)) {
      throw new Error("Invalid user_id");
    }

    if (!current_password) {
      throw new Error("Current password is required for any update");
    }

    // 1️⃣ Fetch the user from Supabase
    const { data: userData, error: userErr } = await supabase
      .from("users")
      .select("id, email")
      .eq("id", user_id)
      .maybeSingle();

    if (userErr) throw userErr;
    if (!userData) throw new Error("User not found");

    // 2️⃣ Verify current password
    const { data: signInData, error: signErr } = await supabase.auth.signInWithPassword({
      email: userData.email,
      password: current_password
    });

    if (signErr || !signInData?.user) {
      throw new Error("Current password is incorrect");
    }

    // 3️⃣ Prepare updates
    const authUpdates = {};
    const dbUpdates = {};

    if (new_password) {
      // Update password via admin API
      authUpdates.password = new_password;
    }

    if (email) {
      authUpdates.email = email;
      dbUpdates.email = email;
    }

    if (name) {
      authUpdates.user_metadata = { name };
      dbUpdates.name = name;
    }

    // 4️⃣ Apply updates if any
    if (Object.keys(authUpdates).length > 0) {
      const { error: authErr } = await supabase.auth.admin.updateUserById(user_id, authUpdates);
      if (authErr) throw authErr;

      if (Object.keys(dbUpdates).length > 0) {
        const { error: dbErr } = await supabase.from("users").update(dbUpdates).eq("id", user_id);
        if (dbErr) throw dbErr;
      }
    }

    // 5️⃣ Log audit
    await supabase.from("user_audit").insert({
      user_id,
      action: "update_profile",
      meta: {
        name_updated: !!name,
        email_updated: !!email,
        password_changed: !!new_password
      }
    });

    res.json({ success: true, message: "User info updated successfully" });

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

// =======================
// UPDATE USER INFO (SECURE)
// =======================


// ==============================
// Submit PAN KYC
// ==============================

// CONTENT UPLOAD ENDPOINT
// =========================


// =======================

app.get("/content/feed/images", async (req, res) => {
  const { data } = await supabase
    .from("content")
    .select("*")
    .eq("file_type", "image")
    .eq("is_active", true)
    .order("created_at", { ascending: false })
    .limit(20);

  res.json({ success: true, data });
});


// ===========================
// Upload Content Endpoint
// ===========================
app.post("/upload-content/init", requireAuth, async (req, res) => {
  try {
    const supabase = req.supabase; 
    const upload_id = uuidv4();
    const { file_name, total_chunks, file_type } = req.body;

    if (!file_name) throw new Error("file_name is required");
    if (!total_chunks || isNaN(parseInt(total_chunks))) throw new Error("total_chunks must be a number");

    await supabase.from("content_uploads").insert({
      upload_id,
      creator_id: req.user.id,
      file_name,
      file_type: file_type || null,
      total_chunks: parseInt(total_chunks),
      uploaded_chunks: [], // store uploaded chunk indexes
      status: "in_progress"
    });

    res.json({ success: true, upload_id });
  } catch (err) {
    console.error("❌ /upload-content/init error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /upload-content
 */
app.post("/upload-content", requireAuth, upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: "File is required" });

    const creator_id = req.user.id;
    let { upload_id, chunk_index, total_chunks, title, description, category: clientCategory } = req.body;

    if (!upload_id) upload_id = uuidv4();
    chunk_index = chunk_index !== undefined ? Number(chunk_index) : undefined;
    total_chunks = total_chunks !== undefined ? Number(total_chunks) : undefined;

    // Use anon client for user-scoped operations
    const supabaseUser = supabaseAnon;
      
      // Use admin/service key for storage operations
    const supabaseAdmin = supabase; // already created with SERVICE_KEY


    const file_type = req.file.mimetype.startsWith("video/") ? "video" : "image";

    // -----------------------
    // Chunked / Resumable Upload
    // -----------------------
    if (chunk_index !== undefined && total_chunks !== undefined) {
      const uploadDir = path.join(TMP_UPLOAD_DIR, upload_id);
      fs.mkdirSync(uploadDir, { recursive: true });

      const chunkPath = path.join(uploadDir, `chunk_${chunk_index}`);
      fs.writeFileSync(chunkPath, req.file.buffer);

      const uploadedChunksFiles = fs.readdirSync(uploadDir);
      const uploadedChunksCount = uploadedChunksFiles.length;

      await supabase.from("content_uploads").upsert({
        upload_id,
        creator_id,
        file_type,
        file_name: req.file.originalname,
        total_chunks,
        uploaded_chunks: uploadedChunksCount,
        status: uploadedChunksCount === total_chunks ? "completed" : "in_progress"
      }, { onConflict: "upload_id" });

      if (uploadedChunksCount === total_chunks) {
        const buffers = [];
        for (let i = 0; i < total_chunks; i++) {
          const chunkFile = path.join(uploadDir, `chunk_${i}`);
          if (!fs.existsSync(chunkFile)) throw new Error(`Missing chunk ${i}`);
          buffers.push(fs.readFileSync(chunkFile));
        }
        const finalBuffer = Buffer.concat(buffers);
        const finalFileName = `${creator_id}/${Date.now()}_${req.file.originalname}`;

        const { error: storageError } = await supabaseAdmin.storage
          .from("content")
          .upload(finalFileName, finalBuffer, { contentType: req.file.mimetype });

        if (storageError) throw storageError;

        const { data: publicUrl } = supabaseAdmin.storage.from("content").getPublicUrl(finalFileName);

        const { data: contentData, error: insertError } = await supabase
          .from("content")
          .insert({
            creator_id,
            title,
            description,
            category: clientCategory || "post",
            file_type,
            content_url: publicUrl.publicUrl,
            created_at: new Date()
          })
          .select()
          .single();

        if (insertError) throw insertError;

        fs.rmSync(uploadDir, { recursive: true, force: true });

        return res.json({ success: true, content: contentData, progress: 100 });
      }

      const progress = Math.floor((uploadedChunksCount / total_chunks) * 100);
      return res.json({ success: true, upload_id, progress, message: `Chunk ${chunk_index} uploaded` });
    }

    // -----------------------
    // Single Upload
    // -----------------------
    const fileExt = req.file.originalname.split(".").pop();
    const filePath = `${creator_id}/${Date.now()}.${fileExt}`;

    const { error: storageError } = await supabaseAdmin.storage
      .from("content")
      .upload(filePath, req.file.buffer, { contentType: req.file.mimetype });

    if (storageError) throw storageError;

    const { data: publicUrl } = supabaseAdmin.storage.from("content").getPublicUrl(filePath);

    const { data: contentData, error: insertError } = await supabase
      .from("content")
      .insert({
        creator_id,
        title,
        description,
        category: clientCategory || "post",
        file_type,
        content_url: publicUrl.publicUrl,
        created_at: new Date()
      })
      .select()
      .single();

    if (insertError) throw insertError;

    res.json({ success: true, content: contentData, progress: 100 });

  } catch (err) {
    console.error("❌ /upload-content error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /upload-content/resume
 */
app.get("/upload-content/resume", requireAuth, async (req, res) => {
  try {
    const { upload_id } = req.query;
    if (!upload_id) return res.status(400).json({ success: false, error: "upload_id is required" });

    const uploadDir = path.join(TMP_UPLOAD_DIR, upload_id);

    let uploadedChunks = [];
    if (fs.existsSync(uploadDir)) {
      uploadedChunks = fs.readdirSync(uploadDir)
        .map(file => parseInt(file.split("_")[1]))
        .filter(i => !isNaN(i));
    }

    return res.json({ success: true, uploadedChunks });
  } catch (err) {
    console.error("❌ /upload-content/resume error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});




app.get("/upload-progress", requireAuth, async (req, res) => {
  const supabase = req.supabase; 
  const { upload_id } = req.query;
  const creator_id = req.user.id;

  if (!upload_id) return res.status(400).json({ success: false, error: "upload_id required" });

  try {
    const { data: upload, error } = await supabase
      .from("content_uploads")
      .select("*")
      .eq("upload_id", upload_id)
      .eq("creator_id", creator_id) // ✅ enforce RLS: user can only access their own uploads
      .maybeSingle();

    if (error) throw error;
    if (!upload) return res.status(404).json({ success: false, error: "Upload not found" });

    const progress = upload.total_chunks
      ? Math.floor((upload.uploaded_chunks?.length || 0) / upload.total_chunks * 100)
      : 100;

    res.json({
      success: true,
      progress,
      uploaded_chunks: upload.uploaded_chunks,
      total_chunks: upload.total_chunks
    });
  } catch (err) {
    console.error("❌ /upload-progress error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});


cron.schedule("0 * * * *", async () => {
  try {
    const expiryTime = new Date(Date.now() - 24 * 60 * 60 * 1000); // 24h ago
    const supabaseAdmin = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    const { data: oldUploads, error } = await supabaseAdmin
      .from("content_uploads")
      .select("*")
      .lt("updated_at", expiryTime.toISOString())
      .eq("status", "in_progress");

    if (error) throw error;

    for (const upload of oldUploads) {
      const tempDir = path.join("uploads_temp", upload.upload_id);
      await fs.promises.rm(tempDir, { recursive: true, force: true });
      await supabaseAdmin.from("content_uploads").delete().eq("id", upload.id);
    }

    console.log(`Cleanup cron removed ${oldUploads.length} old uploads.`);
  } catch (err) {
    console.error("❌ Cleanup cron failed:", err);
  }
});



// POST /content/watch
// body: { content_id, viewer_id, watch_increment, event_type, is_background }

app.post("/content/watch", async (req, res) => {
  try {
    // ✅ Accept token from header OR body
    let token = null;
    if (req.headers.authorization?.startsWith("Bearer ")) {
      token = req.headers.authorization.replace("Bearer ", "");
    } else if (req.body.access_token) {
      token = req.body.access_token;
    }

    if (!token)
      return res.status(401).json({ success: false, error: "Unauthorized: No token provided" });

    // Validate token
    const { data: authData, error: authError } = await supabaseAnon.auth.getUser(token);
    if (authError || !authData?.user)
      return res.status(401).json({ success: false, error: "Invalid token" });

    const viewer_id = authData.user.id;
    const { content_id, event_type } = req.body;

    if (!content_id || !event_type)
      return res.status(400).json({ success: false, error: "content_id and event_type are required" });

    // 1️⃣ Fetch last watch record to calculate increment
    const { data: lastEvent } = await supabase
      .from("content_views")
      .select("last_event_at, is_background")
      .eq("content_id", content_id)
      .eq("viewer_id", viewer_id)
      .maybeSingle();

    let watch_increment = 0;
    let is_background = false;

    const now = Date.now();

    if (lastEvent) {
      const lastTime = new Date(lastEvent.last_event_at).getTime();
      watch_increment = (now - lastTime) / 1000; // seconds since last event

      // If last event was background, don’t count increment
      if (lastEvent.is_background) watch_increment = 0;
    }

    // Determine new state
    if (event_type === "pause") is_background = true;
    if (event_type === "start" || event_type === "stop") is_background = false;

    // Limit max increment per ping to prevent abuse
    if (watch_increment > 60) watch_increment = 60;

    // 2️⃣ Record watch time via RPC (SECURITY DEFINER)
    const { error: watchError } = await supabase.rpc("watch_content_event", {
      p_content_id: content_id,
      p_viewer_id: viewer_id,
      p_watch_increment: watch_increment,
      p_is_background: is_background
    });
    if (watchError) throw watchError;

    // 3️⃣ Fetch updated content stats
    const { data: contentData, error: contentError } = await supabase
      .from("content")
      .select("views_count, total_watch_time, estimated_revenue")
      .eq("id", content_id)
      .single();
    if (contentError) throw contentError;

    // 4️⃣ Fetch viewer watch time for this content
    const { data: viewerData, error: viewerError } = await supabase
      .from("content_views")
      .select("watch_time")
      .eq("content_id", content_id)
      .eq("viewer_id", viewer_id)
      .maybeSingle();
    if (viewerError) throw viewerError;

    // 5️⃣ Total watch time across all videos
    const { data: userViews, error: totalUserError } = await supabase
      .from("content_views")
      .select("watch_time")
      .eq("viewer_id", viewer_id);
    if (totalUserError) throw totalUserError;

    const totalUserWatchTime = userViews.reduce((sum, row) => sum + Number(row.watch_time || 0), 0);

    return res.json({
      success: true,
      event: event_type,
      content: {
        views_count: contentData.views_count,
        total_watch_time: contentData.total_watch_time,
        estimated_revenue: contentData.estimated_revenue
      },
      viewer: {
        watch_time_for_this_video: viewerData?.watch_time || 0,
        total_watch_time_all_videos: totalUserWatchTime
      }
    });

  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, error: err.message });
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
app.get("/content/feed", requireAuth, async (req, res) => {
  try {
    const { page = 1, limit = 10 } = req.query;
    const offset = (page - 1) * limit;

    const { data, error } = await supabase
      .from("content")
      .select(`
        id,
        creator_id,
        title,
        description,
        content_url,
        file_type,
        views_count,
        total_watch_time,
        created_at
      `)
      .eq("is_active", true)
      .order("views_count", { ascending: false })
      .order("total_watch_time", { ascending: false })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) throw error;

    res.json({
      success: true,
      page: Number(page),
      content: data
    });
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

app.get("/content/trending", async (req, res) => {
  try {
    // 1️⃣ Get all active content
    const { data: contentData, error: contentError } = await supabase
      .from("content")
      .select("id, creator_id, title, description, content_url, file_type, created_at")
      .eq("is_active", true);

    if (contentError) throw contentError;

    // 2️⃣ Get all content views
    const { data: viewsData, error: viewsError } = await supabase
      .from("content_views")
      .select("content_id, watch_time");

    if (viewsError) throw viewsError;

    // 3️⃣ Aggregate watch time and view count
    const watchTimeMap = {};
    const viewCountMap = {};

    viewsData.forEach(v => {
      watchTimeMap[v.content_id] = (watchTimeMap[v.content_id] || 0) + parseFloat(v.watch_time);
      viewCountMap[v.content_id] = (viewCountMap[v.content_id] || 0) + 1;
    });

    // 4️⃣ Compute trending score
    const trending = contentData
      .map(c => {
        const wt = watchTimeMap[c.id] || 0;
        const vc = viewCountMap[c.id] || 0;

        // Example scoring: weight views higher but also include watch time
        const score = vc * 2 + wt * 0.1;

        return { ...c, score, views: vc, total_watch_time: wt };
      })
      .sort((a, b) => b.score - a.score) // descending
      .slice(0, 20); // top 20 trending

    res.json({ success: true, trending });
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

app.post("/payouts/update", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;
    const {
      payout_mode,
      bank_account_number,
      account_holder_name,
      ifsc_code,
      upi_id
    } = req.body;

    if (!["bank", "upi"].includes(payout_mode)) {
      throw new Error("Invalid payout_mode");
    }

    if (payout_mode === "bank") {
      if (!bank_account_number || !account_holder_name || !ifsc_code) {
        throw new Error("Missing bank details");
      }
    }

    if (payout_mode === "upi" && !upi_id) {
      throw new Error("Missing UPI ID");
    }

    // Ensure KYC exists
    const { data: kyc } = await supabase
      .from("user_kyc")
      .select("id")
      .eq("user_id", user_id)
      .maybeSingle();

    if (!kyc) {
      return res.status(400).json({
        success: false,
        error: "KYC not submitted yet"
      });
    }

    // ✅ Update payout info only
    const { error } = await supabase
      .from("user_kyc")
      .update({
        payout_mode,
        bank_account_number: bank_account_number || null,
        account_holder_name: account_holder_name || null,
        ifsc_code: ifsc_code || null,
        upi_id: upi_id || null
      })
      .eq("user_id", user_id);

    if (error) throw error;

    res.json({
      success: true,
      message: "Payout info updated successfully"
    });

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});


app.get("/payouts/info/:user_id", requireAuth, async (req, res) => {
  try {
    const { user_id } = req.params;

    if (req.user.id !== user_id) {
      return res.status(403).json({ success: false, error: "Access denied" });
    }

    const { data, error } = await supabase
      .from("user_kyc")
      .select(
        "payout_mode, bank_account_number, account_holder_name, ifsc_code, upi_id, status, submitted_at, reviewed_at"
      )
      .eq("user_id", user_id)
      .maybeSingle();

    if (error) throw error;
    if (!data) {
      return res.status(404).json({ success: false, error: "Payout info not found" });
    }

    res.json({ success: true, payoutInfo: data });
  } catch (err) {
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

    // Ensure the requester is the same user
    if (req.user.id !== user_id) {
      return res.status(403).json({ success: false, error: "You can only view your own recommendations" });
    }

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

    const userTags = new Set();
    watchedContent.forEach(c => {
      if (c.tags && Array.isArray(c.tags)) {
        c.tags.forEach(tag => userTags.add(tag));
      }
    });

    // 3️⃣ Recommend other content that shares tags but not yet watched
    const { data: allContent } = await supabase
      .from("content")
      .select("*")
      .not("id", "in", `(${watchedContentIds.map(id => `'${id}'`).join(",")})`);

    const recommendations = allContent.filter(c => {
      if (!c.tags || !Array.isArray(c.tags)) return false;
      return c.tags.some(tag => userTags.has(tag));
    });

    // 4️⃣ Sort recommendations by total watch time (optional)
    const { data: viewsData } = await supabase.from("content_views").select("content_id, watch_time");
    const watchTimeMap = {};
    viewsData.forEach(v => {
      watchTimeMap[v.content_id] = (watchTimeMap[v.content_id] || 0) + parseFloat(v.watch_time || 0);
    });

    recommendations.forEach(r => r.total_watch_time = watchTimeMap[r.id] || 0);
    recommendations.sort((a, b) => b.total_watch_time - a.total_watch_time);

    res.json({ success: true, recommendations: recommendations.slice(0, 10) });

  } catch (err) {
    console.error("❌ /recommendations error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
