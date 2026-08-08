// server.js
import 'dotenv/config.js';
import rateLimit from 'express-rate-limit';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4, validate as uuidValidate } from 'uuid';
import sharp from 'sharp';
import NodeCache from "node-cache";
import multer from 'multer';
import Razorpay from "razorpay";
import crypto from "crypto";
import path from 'path';
import axios from "axios";
import fs from 'fs';
import { fileURLToPath } from 'url';
import Tesseract from "tesseract.js"; // OCR library
import ffmpeg from "fluent-ffmpeg"; // for video duration
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import pg from "pg";
import PDFDocument from "pdfkit";


const { Pool } = pg;

const pool = new Pool({
  connectionString: process.env.SUPABASE_DB_URL,
  ssl: {
    rejectUnauthorized: false,
  },
});

ffmpeg.setFfmpegPath(ffmpegInstaller.path);
import cron from "node-cron";
// In-memory cache for video durations (key: file path, value: duration in seconds)
const videoDurationCache = new NodeCache({ stdTTL: 60 * 60 }); // 1 hour TTL

// Temporary folder for resumable uploads
const TMP_UPLOAD_DIR = path.resolve("tmp/uploads");
// Ensure folder exists
fs.mkdirSync(TMP_UPLOAD_DIR, { recursive: true });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();

app.use(cors({
  origin: "*",
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Admin-Key"],
}));
// ✅ MUST BE BEFORE EVERYTHING
app.use("/razorpay/webhook", express.raw({ type: "application/json" }));
app.use(express.json());

console.log("SETU:", process.env.SETU_CLIENT_ID);

// Rate limiter for auth & KYC endpoints
const limiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 10,
  message: { success: false, error: 'Too many requests, try again later.' },
});
app.use(['/login', '/api/kyc/submit'], limiter);
const kycResubmitLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 24 hours
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,

  keyGenerator: (req) => {
    return `kyc:${req.user.id}`;
  },

  message: {
    success: false,
    error: 'KYC resubmission limit reached. Try again after 24 hours.'
  }
});
// 1️⃣ Allowed MIME types (must be **global**)
const allowedTypes = ['image/jpeg', 'image/png', 'image/jpg'];
// Trust proxy for correct client IP
app.set('trust proxy', 1)

// In-memory store for chat sessions
// Structure: { [userKey]: lastActiveTimestamp }
const chatSessions = {};

// Session timeout (5 minutes)
const SESSION_TIMEOUT = 5 * 60 * 1000; // 5 minutes in ms
// Helper to clean expired sessions every minute
setInterval(() => {
  const now = Date.now();
  for (const key in chatSessions) {
    if (now - chatSessions[key] > SESSION_TIMEOUT) {
      delete chatSessions[key];
      console.log(`[Chat] Session expired for userKey: ${key}`);
    }
  }
}, 60 * 1000); // every minute
/* =======================
   SUPABASE SETUP
======================= */
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY || !process.env.SUPABASE_ANON_KEY) {
  console.error("❌ Missing Supabase env variables");
  process.exit(1);
}
const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY  // service role key
);
function getUserClient(token) {
  return createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY,
    {
      global: {
        headers: {
          Authorization: token, // ✅ no req here
        },
      },
    }
  );
}

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const supabaseAnon = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
/**
 * Delete file safely (local or Supabase)
 * @param {string} filePath - path or URL of file
 * @param {object} options - { useSupabase: boolean, bucket: string }
 */
export async function deleteFile(filePath, options = { useSupabase: false, bucket: "" }) {
  if (!filePath) return;

  if (options.useSupabase) {
    const { error } = await supabase.storage.from(options.bucket).remove([filePath]);
    if (error) console.error("Supabase delete error:", error);
  } else {
    fs.unlink(filePath, (err) => {
      if (err) console.error("Failed to delete file:", filePath, err);
    });
  }
}
/**
 * Update a file column in a table and delete old file if exists
 */
export async function updateFile({ db, table, recordId, newFilePath, fileColumn, storageOptions = { useSupabase: false, bucket: "" } }) {
  const res = await db.query(`SELECT ${fileColumn} FROM ${table} WHERE id=$1`, [recordId]);
  const oldFile = res.rows[0]?.[fileColumn];

  // Update the table
  await db.query(`UPDATE ${table} SET ${fileColumn}=$1 WHERE id=$2`, [newFilePath, recordId]);

  // Delete old file if exists and different
  if (oldFile && oldFile !== newFilePath) {
    await deleteFile(oldFile, storageOptions);
  }
}
// Helper function to validate UUID (v4)
function isUUID(uuid) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid);
}
/**
 * Delete all files for rejected KYC
 */
export async function deleteRejectedKycFiles(kycRow, storageOptions = { useSupabase: false, bucket: "" }) {
  if (!kycRow) return;
  await deleteFile(kycRow.pan_url, storageOptions);
  await deleteFile(kycRow.aadhaar_url, storageOptions);
}
/**
 * Extract relative file path from Supabase public URL
 * @param {string} publicUrl - Full public URL of the file
 * @param {string} bucket - Supabase storage bucket name
 * @returns {string|null} - Relative path inside the bucket
 */
export function extractFilePath(publicUrl, bucket) {
  if (!publicUrl) return null;
  const parts = publicUrl.split(`/${bucket}/`);
  return parts[1] || null;
}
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
// Define role hierarchy
const ROLE_HIERARCHY = {
  admin: 4,
  subadmin: 3,
  manager: 2,
  support: 1,
  user: 0
};

// =======================
// AUTH MIDDLEWARE
// =======================
async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, error: "Unauthorized: missing token" });
    }

    const token = authHeader.replace("Bearer ", "").trim();

    const { data, error } = await supabaseAnon.auth.getUser(token);
    if (error || !data?.user) {
      return res.status(401).json({ success: false, error: "Unauthorized: invalid token" });
    }

    req.user = data.user;

    // Fetch roles once and attach
    const roles = await getUserRoles(req.user.id);
    req.user.roles = roles;
    req.user.highest_role = getHighestRole(roles);

    next();
  } catch (err) {
    console.error("[Auth] Exception:", err.message);
    return res.status(500).json({ success: false, error: "Auth failed" });
  }
}

// =======================
// ADMIN / HIERARCHY MIDDLEWARE
// =======================
function requireAdminHierarchy(allowedRoles = []) {
  return async (req, res, next) => {
    try {
      // requireAuth must run first
      if (!req.user) {
        return res.status(401).json({ success: false, error: "Unauthorized: no user info" });
      }

      const { roles, highest_role } = req.user;

      if (!roles || roles.length === 0) {
        return res.status(403).json({ success: false, error: "Not admin staff" });
      }

      if (!allowedRoles.includes(highest_role)) {
        return res.status(403).json({ success: false, error: "Insufficient role" });
      }

      // Extra check for "admin" role
      if (highest_role === "admin") {
        const adminKey = req.headers["x-admin-key"];
        if (!adminKey || adminKey !== process.env.ADMIN_KEY) {
          return res.status(403).json({ success: false, error: "Admin key required" });
        }
      }

      next();
    } catch (err) {
      console.error("[Admin] Exception:", err.message);
      return res.status(500).json({ success: false, error: "Admin middleware failed" });
    }
  };
}



// Helper: check if manager can manage target role
function canManageRole(managerRole, targetRole) {
  return ROLE_HIERARCHY[managerRole] > ROLE_HIERARCHY[targetRole];
}

// Helper to get video duration in seconds with cache
const getVideoDuration = (filePath) =>
  new Promise((resolve, reject) => {
    // 1️⃣ Check cache first
    const cached = videoDurationCache.get(filePath);
    if (cached) return resolve(cached); // return cached value instantly

    // 2️⃣ If not cached, use ffprobe
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) return reject(err);

      const duration = metadata.format.duration;

      // 3️⃣ Store in cache for 1 hour (stdTTL)
      videoDurationCache.set(filePath, duration);

      resolve(duration);
    });
  });



// =======================
// Fetch roles safely, bypassing RLS
// =======================
async function getUserRoles(userId) {
  const { data, error } = await supabase
    .rpc("get_user_roles_safe", { p_user_id: userId });

  if (error) throw error;

  return (data || []).map(r => r.role); // no ": any"
}


// =======================
// Helper: get highest role
// =======================
function getHighestRole(roles = []) {
  const hierarchy = ["support", "manager", "subadmin", "admin"];
  let highest = null;
  for (const r of roles) {
    if (!highest || hierarchy.indexOf(r) > hierarchy.indexOf(highest)) {
      highest = r;
    }
  }
  return highest;
}

async function ensureUserExists(user_id) {
  if (!user_id || !uuidValidate(user_id)) throw new Error("Invalid user_id");

  const { data, error } = await supabase.from('users').select('id').eq('id', user_id).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("User does not exist");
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

// ======================================================
// MIDDLEWARE: Require Terms Accepted
// ======================================================
async function requireTermsAccepted(req, res, next) {
  try {
    const userId = req.user.id;

    // Fetch latest active T&C
    const { data: activeTerms, error: termsError } = await supabase
      .from("terms_conditions")
      .select("id, version, content")
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .single();

    if (termsError || !activeTerms) {
      console.error("Error fetching active T&C:", termsError);
      return res.status(500).json({ success: false, error: "Terms not configured" });
    }

    // Check if user already accepted
    const { data: acceptance } = await supabase
      .from("user_terms_acceptance")
      .select("id")
      .eq("user_id", userId)
      .eq("terms_id", activeTerms.id)
      .maybeSingle();

    const accepted = !!acceptance;

    if (!accepted) {
      // Return 403 with T&C content for frontend to display
      return res.status(403).json({
        success: false,
        error: "Terms & Conditions not accepted",
        terms_required: true,
        terms_version: activeTerms.version,
        terms_content: activeTerms.content
      });
    }

    // User has accepted, continue to route
    next();
  } catch (err) {
    console.error("T&C validation error:", err.message);
    return res.status(500).json({ success: false, error: "Terms validation failed" });
  }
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
// Multer setup
const uploadKyc = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }
}).fields([
  { name: "pan_document", maxCount: 1 },
  { name: "adhar_document", maxCount: 1 }
]);
// Multer setup for profile image (max 500 KB)
const uploadProfile = multer({
  storage: multer.memoryStorage(),
  limits: {}, // 500 KB
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/jpg'];
    if (allowedTypes.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Only JPEG/PNG images are allowed"));
  }
});
// Multer setup for product images (NO SIZE LIMIT)
const uploadProductImage = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/jpg'];
    if (allowedTypes.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Only JPEG/PNG images are allowed"));
  }
});

// Multer setup for physical product images (NO SIZE LIMIT)
const uploadPhysicalProduct = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/jpg'];
    if (allowedTypes.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Only JPEG/PNG images are allowed"));
  }
});

const uploadContent = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      'image/jpeg', 'image/png', 'image/jpg', 
      'video/mp4', 'video/quicktime', 'video/webm'
    ];
    if (allowedTypes.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Unsupported file type"));
  }
});
const normalize = (str = "") =>
  str
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // remove accents
    .replace(/[^A-Z0-9]/g, "");
const validateDocument = async (buffer, number, name, type) => {
  try {
    const { data } = await Tesseract.recognize(buffer, "eng");
    const rawText = (data.text || "").trim();

    // ----------------------------
    // 1️⃣ DOCUMENT CLARITY CHECK
    // ----------------------------
    if (!rawText || rawText.length < 80) {
      return { valid: false, reason: "Document image is not clear" };
    }

    const text = normalize(rawText);

    // ----------------------------
    // 2️⃣ DOCUMENT NUMBER CHECK
    // ----------------------------
    const docNumber = normalize(number);
    if (!text.includes(docNumber)) {
      return { valid: false, reason: `${type} number does not match` };
    }

    // ----------------------------
    // 3️⃣ NAME MATCH CHECK
    // ----------------------------
    const nameParts = name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toUpperCase()
      .split(/\s+/)
      .filter(p => p.length >= 3);

    if (nameParts.length === 0) {
      return { valid: false, reason: "Invalid name provided" };
    }

    let matched = 0;
    for (const part of nameParts) {
      if (text.includes(normalize(part))) matched++;
    }

    // Require at least 50% name match OR minimum 2 words
    const requiredMatches = Math.max(2, Math.ceil(nameParts.length * 0.5));

    if (matched < requiredMatches) {
      return { valid: false, reason: "Name does not match document" };
    }

    // ----------------------------
    // ✅ PASSED
    // ----------------------------
    return { valid: true };

  } catch (err) {
    console.error(`[OCR] ${type} error:`, err.message);
    return { valid: false, reason: "Unable to read document clearly" };
  }
};
// ---------------------------
// 1️⃣ DELETE KYC FILES (Reusable)
// ---------------------------
async function deleteUserKycFiles(user_id) {
  try {
    const bucket = "kyc-documents";
    const folder = `kyc/${user_id}`;

    // List all files in the user's folder
    const { data: files, error } = await supabaseAdmin
      .storage
      .from(bucket)
      .list(folder);

    if (error) throw error;
    if (!files || files.length === 0) return;

    const paths = files.map(f => `${folder}/${f.name}`);

    await supabaseAdmin
      .storage
      .from(bucket)
      .remove(paths);

    console.log(`[KYC] Deleted KYC files for user ${user_id}`);
  } catch (err) {
    console.error(`[KYC] Delete failed for user ${user_id}:`, err.message);
  }
}
// ===========================
// 2️⃣ AUTO VERIFY KYC (PAN)
// ===========================
async function autoVerifyKyc(user_id, full_name, dob, pan_number) {
  console.log("\n🚀 ===== PAN START =====");
  console.log("USER:", user_id);
  console.log("PAN:", pan_number);

  try {
    const response = await axios.post(
      `${process.env.SETU_BASE_URL}/api/verify/pan`,
      {
        pan: pan_number,
        consent: "Y",
        reason: "KYC verification",
      },
      {
        headers: {
          "x-client-id": process.env.SETU_CLIENT_ID,
          "x-client-secret": process.env.SETU_CLIENT_SECRET,
          "x-product-instance-id": process.env.SETU_PRODUCT_ID,
        },
      }
    );

    console.log("\n✅ PAN RESPONSE:");
    console.log(JSON.stringify(response.data, null, 2));

    const panOK = response.data?.verification === "SUCCESS";

    console.log("👉 PAN RESULT:", panOK);

    await supabaseAdmin
      .from("user_kyc")
      .update({
        review_source: panOK ? "pan_done" : "pan_failed",
      })
      .eq("user_id", user_id);

    await checkFinalKyc(user_id);

    return { success: true, panOK };
  } catch (err) {
    console.log("\n❌ ===== PAN ERROR =====");
    console.log("STATUS:", err?.response?.status);
    console.log("DATA:", JSON.stringify(err?.response?.data, null, 2));
    console.log("MESSAGE:", err.message);

    await supabaseAdmin
      .from("user_kyc")
      .update({
        review_source: "pan_failed",
      })
      .eq("user_id", user_id);

    return {
      success: false,
      error: err?.response?.data || err.message,
    };
  }
}
app.post("/api/kyc/digilocker", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { requestId } = req.body;

    console.log("\n🚀 DIGILOCKER START");
    console.log("USER:", userId);

    // ===========================
    // STEP 1: CREATE SESSION
    // ===========================
    if (!requestId) {
      const start = await axios.post(
        `${process.env.SETU_BASE_URL}/api/digilocker`,
        {
          redirectUrl: `${process.env.FRONTEND_URL}/kyc/digilocker`,
          organizationName: "AEAVEN",
        },
        {
          headers: {
            "x-client-id": process.env.SETU_CLIENT_ID,
            "x-client-secret": process.env.SETU_CLIENT_SECRET,
            "x-product-instance-id":
              process.env.SETU_DIGILOCKER_PRODUCT_ID,
          },
        }
      );

      console.log("DIGI SESSION:", start.data);

      return res.json({
        success: true,
        requestId: start.data?.id,
        url: start.data?.url,
      });
    }

    // ===========================
    // STEP 2: VERIFY AADHAAR
    // ===========================
    const verify = await axios.get(
      `${process.env.SETU_BASE_URL}/api/digilocker/${requestId}/aadhaar`,
      {
        headers: {
          "x-client-id": process.env.SETU_CLIENT_ID,
          "x-client-secret": process.env.SETU_CLIENT_SECRET,
          "x-product-instance-id":
            process.env.SETU_DIGILOCKER_PRODUCT_ID,
        },
      }
    );

    console.log("\n📦 DIGI RESPONSE:");
    console.log(JSON.stringify(verify.data, null, 2));

    const aadhaarOK =
      verify.data &&
      !verify.data.error &&
      (verify.data.status === "SUCCESS" ||
        verify.data.verification === "SUCCESS");

    console.log("👉 AADHAAR RESULT:", aadhaarOK);

    await supabaseAdmin
      .from("user_kyc")
      .update({
        review_source: aadhaarOK ? "digi_done" : "digi_failed",
      })
      .eq("user_id", userId);

    await checkFinalKyc(userId);

    return res.json({
      success: true,
      status: "stored",
    });
  } catch (err) {
    console.log("\n❌ DIGI ERROR:");
    console.log("STATUS:", err?.response?.status);
    console.log("DATA:", JSON.stringify(err?.response?.data, null, 2));

    return res.status(500).json({
      success: false,
      error: err?.response?.data || err.message,
    });
  }
});
async function checkFinalKyc(user_id) {
  const { data, error } = await supabaseAdmin
    .from("user_kyc")
    .select("review_source")
    .eq("user_id", user_id)
    .single();

  if (error) {
    console.log("❌ DB ERROR:", error);
    return;
  }

  const state = data?.review_source;

  console.log("\n📌 CURRENT STATE:", state);

  const isPanDone = state === "pan_done";
  const isDigiDone = state === "digi_done";

  console.log("👉 PAN DONE:", isPanDone);
  console.log("👉 DIGI DONE:", isDigiDone);

  if (isPanDone && isDigiDone) {
    console.log("\n🔥 BOTH VERIFIED → APPROVING USER");

    await supabaseAdmin.rpc("review_kyc", {
      p_user_id: user_id,
      p_status: "approved",
      p_review_source: "auto",
    });

    await supabaseAdmin
      .from("users")
      .update({
        is_kyc_verified: true,
      })
      .eq("id", user_id);

    console.log("✅ USER KYC APPROVED");
  } else {
    console.log("⏳ STILL PENDING KYC");
  }
}
cron.schedule("0 0 * * *", async () => {
  console.log("🕛 RETRYING PENDING KYCs");

  try {

    const { data: pendingKycs, error } =
      await supabaseAdmin
        .from("user_kyc")
        .select(`
          user_id,
          full_name,
          dob,
          pan_number
        `)
        .eq("status", "pending");

    if (error) {
      console.log("❌ FETCH PENDING ERROR", error);
      return;
    }

    if (!pendingKycs?.length) {
      console.log("✅ No pending KYC");
      return;
    }

    console.log(
      `📦 Found ${pendingKycs.length} pending KYCs`
    );

    for (const kyc of pendingKycs) {

      console.log(
        "🔁 Retrying:",
        kyc.user_id
      );

      try {

        await autoVerifyKyc(
          kyc.user_id,
          kyc.full_name,
          kyc.dob,
          kyc.pan_number
        );

      } catch (err) {

        console.log(
          "❌ Retry failed:",
          kyc.user_id,
          err.message
        );
      }
    }

    console.log("🎉 Pending retry completed");

  } catch (err) {

    console.log(
      "🔥 CRON ERROR:",
      err.message
    );
  }
});
// ---------------------------
// 3️⃣ DAILY CRON CLEANUP FOR 7-DAY PENDING KYC
// ---------------------------
cron.schedule("0 0 * * *", async () => {
  try {
    const now = new Date();

    // =========================
    // 1️⃣ PENDING > 7 DAYS → REJECT
    // =========================
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(now.getDate() - 7);

    const { data: oldPending } = await supabaseAdmin
      .from("user_kyc")
      .select("user_id")
      .eq("status", "pending")
      .lt("submitted_at", sevenDaysAgo.toISOString());

    if (oldPending?.length) {
      for (const user of oldPending) {
        await supabaseAdmin.rpc("review_kyc", {
          p_user_id: user.user_id,
          p_status: "rejected",
          p_review_source: "auto_expired"
        });
      }
    }

    // =========================
    // 2️⃣ REJECTED > 24 HOURS → DELETE
    // =========================
    const oneDayAgo = new Date();
    oneDayAgo.setHours(now.getHours() - 24);

    const { data: oldRejected } = await supabaseAdmin
      .from("user_kyc")
      .select("user_id")
      .eq("status", "rejected")
      .lt("reviewed_at", oneDayAgo.toISOString());

    if (oldRejected?.length) {
      for (const user of oldRejected) {
        await supabaseAdmin
          .from("user_kyc")
          .delete()
          .eq("user_id", user.user_id);
      }
    }

  } catch (err) {
    // silent fail (production safe)
  }
});

/* =======================
   HEALTH CHECK
======================= */
app.get("/", (req, res) => res.send("🚀 Server is running!"));
app.get("/razorpay/webhook", (req, res) => {
  res.send("Webhook endpoint is live! Use POST to test.");
});

app.post(
  "/razorpay/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    try {
      console.log("🔔 Webhook received");

      const signature = req.headers["x-razorpay-signature"];
      const secret = process.env.RAZORPAY_WEBHOOK_SECRET;

      if (!signature || !secret) {
        return res.status(400).json({ success: false });
      }

      const body = req.body.toString("utf8");

      // =====================================================
      // VERIFY SIGNATURE
      // =====================================================
      const expected = crypto
        .createHmac("sha256", secret)
        .update(body)
        .digest("hex");

      if (
        !crypto.timingSafeEqual(
          Buffer.from(signature, "hex"),
          Buffer.from(expected, "hex")
        )
      ) {
        return res.status(400).json({ success: false });
      }

      const event = JSON.parse(body);
      const eventType = event.event;

      console.log("📢 Event:", eventType);

      // =====================================================
      // IGNORE NON-CRITICAL EVENTS
      // =====================================================
      if (
        eventType === "order.paid" ||
        eventType === "payment.authorized"
      ) {
        return res.json({ success: true });
      }

      // =====================================================
      // PAYMENT EVENTS
      // =====================================================
      if (
        eventType === "payment.captured" ||
        eventType === "payment.failed"
      ) {
        const entity = event.payload?.payment?.entity;
        if (!entity) return res.json({ success: true });

        const paymentId = entity.id;
        const orderId = entity.order_id;
        const paymentStatus = entity.status;
        const notes = entity.notes || {};

        console.log("💳 Payment:", { paymentId, orderId, paymentStatus });

        // =====================================================
        // IDENTITY DATA
        // =====================================================
        let items = [];
        try {
          items =
            typeof notes.items === "string"
              ? JSON.parse(notes.items)
              : notes.items || [];
        } catch {
          items = [];
        }

        const user_id = notes.user_id || null;
        const product_symbol = notes.product_symbol || null;
        const type = notes.type || null;

        // =====================================================
        // CHECK IF ALREADY PAID (IDEMPOTENCY)
        // =====================================================
        const { data: alreadyDone } = await supabaseAdmin
          .from("razorpay_payments")
          .select("id, status")
          .eq("razorpay_payment_id", paymentId)
          .eq("status", "paid")
          .maybeSingle();

        if (alreadyDone) {
          console.log("⚠️ Already processed:", paymentId);
          return res.json({ success: true });
        }

        // =====================================================
        // UPSERT PAYMENT
        // =====================================================
        await supabaseAdmin.from("razorpay_payments").upsert(
          {
            razorpay_order_id: orderId,
            razorpay_payment_id: paymentId,
            user_id,
            amount: entity.amount / 100,
            items,
            product_symbol,
            raw_event: event,
            status: paymentStatus,
          },
          { onConflict: "razorpay_order_id" }
        );

        // =====================================================
        // ATOMIC LOCK (IMPORTANT FIX)
        // =====================================================
         const { data: locked, error } = await supabaseAdmin
          .from("razorpay_payments")
          .update({
            status: "processing",
          })
          .eq("razorpay_order_id", orderId)
          .in("status", ["created", "failed", "error"])
          .select()
          .maybeSingle();
        if (error || !locked) {
          return res.json({ success: true });
        }

        try {
          // =====================================================
          // SUCCESS
          // =====================================================
          if (paymentStatus === "captured") {
            if (!locked.user_id) throw new Error("Missing user_id");

            const razorpayAmount = entity.amount;
            const dbAmount = Math.round(locked.amount * 100);

            if (Math.abs(dbAmount - razorpayAmount) > 1) {
              throw new Error("Amount mismatch");
            }

            // PREMIUM
            if (
              locked.product_symbol?.startsWith("premium_") ||
              type === "premium"
            ) {
              const price = parseInt(
                locked.product_symbol?.split("_")[1]
              );

              const days =
                price === 99
                  ? 30
                  : price === 299
                  ? 90
                  : price === 999
                  ? 365
                  : 0;

              if (days <= 0) throw new Error("Invalid plan");

              await supabaseAdmin.rpc("apply_paid_plan", {
                p_user_id: locked.user_id,
                p_days: days,
              });
           
              
            

           // =====================================================
    // PURCHASE
    // =====================================================
            }else {
              if (!locked.items?.length) {
                throw new Error("No items");
              }

              const { data, error: purchaseError } =
                await supabaseAdmin.rpc("finalize_purchase", {
                  p_buyer_id: locked.user_id,
                  p_checkout_id: locked.checkout_id,
                });

              if (purchaseError) throw purchaseError;
            }

            // TRANSACTION
            const { error: txError } = await supabaseAdmin
              .from("transactions")
              .insert({
                user_id: locked.user_id,
                type: "buy",
                amount: locked.amount,
                status: "completed",
                provider_tx_id: paymentId,
              });

            if (txError) {
              throw new Error(
                `Transaction insert failed: ${txError.message}`
              );
            }

            // MONEY FLOW
            const { error: flowError } = await supabaseAdmin
              .from("money_flow")
              .insert({
                user_id: locked.user_id,
                type: "buy",
                amount: locked.amount,
                meta: {
                  order_id: orderId,
                  payment_id: paymentId,
                },
              });

            if (flowError) {
              throw new Error(
                `Money flow insert failed: ${flowError.message}`
              );
            }

            const { error: paidError } = await supabaseAdmin
              .from("razorpay_payments")
              .update({ status: "paid" })
              .eq("razorpay_order_id", orderId);

            if (paidError) throw paidError;
          }

          if (paymentStatus === "failed") {
            await supabaseAdmin
              .from("razorpay_payments")
              .update({ status: "failed" })
              .eq("razorpay_order_id", orderId);

            await supabaseAdmin.from("transactions").insert({
              user_id: locked.user_id,
              type: "buy",
              amount: locked.amount,
              status: "failed",
              provider_tx_id: paymentId,
            });
          }
        } catch (err) {
          await supabaseAdmin
            .from("razorpay_payments")
            .update({
              status: "error",
              raw_event: {
                ...event,
                process_error: String(err.message || err),
              },
            })
            .eq("razorpay_order_id", orderId);
        }

        return res.json({ success: true });
      }
      // =====================================================
      // PAYOUT EVENTS
      // =====================================================
      if (eventType.startsWith("payout.")) {
        const payout = event.payload?.payout?.entity;
        if (!payout) return res.json({ success: true });

        const payoutId = payout.id;
        const amount = payout.amount / 100;
        const status = payout.status;
        const user_id = payout.notes?.user_id;

        if (!user_id) return res.json({ success: true });

        try {
          const { data: existing } = await supabaseAdmin
            .from("money_flow")
            .select("id")
            .eq("type", "withdraw")
            .eq("meta->>transfer_id", payoutId)
            .maybeSingle();

          if (existing) return res.json({ success: true });

          if (status === "processed") {
            await supabaseAdmin.rpc("execute_withdraw_earnings", {
              p_user_id: user_id,
              p_amount: amount,
              p_razorpay_transfer_id: payoutId,
            });

            await supabaseAdmin.from("transactions").insert({
              user_id,
              type: "withdraw",
              amount,
              status: "completed",
              provider_tx_id: payoutId,
            });

            console.log("✅ PAYOUT SUCCESS");
          }
        } catch (err) {
          console.error("🔥 PAYOUT ERROR:", err);
        }

        return res.json({ success: true });
      }

      console.log("ℹ️ Unhandled:", eventType);
      return res.json({ success: true });
    } catch (err) {
      console.error("🔥 WEBHOOK FATAL:", err);
      return res.status(500).json({ success: false });
    }
  }
);
// POST /api/verify-admin-key
app.post("/api/verify-admin-key", async (req, res) => {
  try {
    const { key } = req.body;
    if (!key) return res.status(400).json({ success: false, error: "Missing key" });

    const valid = key === process.env.ADMIN_KEY;
    res.json({ success: valid });

  } catch (err) {
    console.error("Admin key verification error:", err.message);
    res.status(500).json({ success: false, error: "Server error" });
  }
});

/* =======================
   CREATE USER (Supabase Auth + Users)
======================= */
app.post("/users", async (req, res) => {
  try {
    const { email, name, password } = req.body;

    if (!email) {
      return res.status(400).json({ success: false, error: "Missing email" });
    }

    // 1️⃣ Create user in Supabase Auth only
    const { data: createData, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password: password || Math.random().toString(36).slice(-12),
      email_confirm: true,
      user_metadata: { name } // trigger will insert into users table
    });

    if (authErr) {
      if (authErr.message?.toLowerCase().includes("already")) {
        return res.status(400).json({ success: false, error: "Email already exists" });
      }
      throw authErr;
    }

    // 2️⃣ Optional: log admin action
    await logAdminAction(email, "create_user", { name });

    // 3️⃣ Respond without exposing user_id
    res.json({ success: true, message: "Account created" });

  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});
/* =======================
   LOGIN
======================= */
app.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) throw new Error("Email & password required");

    // Login with Supabase
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    if (!data.user || !data.session) throw new Error("Login failed");

    if (!data.user.email_confirmed_at) {
      return res.status(401).json({ success: false, error: "Verify email first" });
    }

    // Fetch user profile
    const { data: profile } = await supabase
      .from("users")
      .select("id, name, is_premium, profile_image_url") // include id + profile_image_url
      .eq("id", data.user.id)
      .maybeSingle();

    // Fetch latest active terms
    const { data: activeTerms } = await supabase
      .from("terms_conditions")
      .select("id, version, content")
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .single();

    let termsRequired = false;
    let termsVersion = null;
    let termsContent = null;

    if (activeTerms) {
      // Check if user already accepted
      const { data: acceptance } = await supabase
        .from("user_terms_acceptance")
        .select("id")
        .eq("user_id", data.user.id)
        .eq("terms_id", activeTerms.id)
        .maybeSingle();

      if (!acceptance) {
        termsRequired = true;
        termsVersion = activeTerms.version;
        termsContent = activeTerms.content;
      }
    }

    // Respond with user ID and profile_image_url
    res.json({
      success: true,
      message: "Login successful",
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
      user: {
        id: profile?.id || data.user.id,         // ✅ return user ID
        email,
        name: profile?.name || "",
        is_premium: profile?.is_premium || false,
        profile_image_url: profile?.profile_image_url || null, // ✅ optional
      },
      terms_required: termsRequired,
      terms_version: termsVersion,
      terms_content: termsContent,
    });
  } catch (err) {
    res.status(401).json({ success: false, error: err.message });
  }
});
// GET /terms/latest (auth required)
app.get("/terms/latest", requireAuth, async (req, res) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ success: false, error: "Unauthorized" });

  try {
    // 1️⃣ Fetch latest active terms
    const { data: terms, error } = await supabase
      .from("terms_conditions")
      .select("id, version, content")
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!terms || error) {
      return res.json({ success: true, terms: null, message: "No active terms" });
    }

    // 2️⃣ Check if user already accepted terms
    const { data: accepted } = await supabase
      .from("user_terms_acceptance")
      .select("id")
      .eq("user_id", userId)
      .eq("terms_id", terms.id)
      .maybeSingle();

    // 3️⃣ Respond WITHOUT sending the internal id
    res.json({
      success: true,
      terms: {
        version: terms.version,
        content: terms.content
      },
      accepted: !!accepted,
      terms_required: !accepted
    });

  } catch (err) {
    console.error("Terms fetch error:", err.stack || err);
    res.status(500).json({ success: false, error: "Server error" });
  }
});

// POST /terms/accept
app.post("/terms/accept", requireAuth, async (req, res) => {
  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  try {
    // 1️⃣ Get latest active terms (only version, no id returned to user)
    const { data: latestTerms } = await supabase
      .from("terms_conditions")
      .select("id, version") // id is only for DB usage, not sent in response
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    // 2️⃣ If no active terms, respond
    if (!latestTerms) {
      return res.json({
        success: true,
        message: "No terms to accept",
        terms_required: false,
        user: { email: "", name: "", is_premium: false }
      });
    }

    // 3️⃣ Upsert acceptance safely (internal use only)
    await supabaseAdmin
      .from("user_terms_acceptance")
      .upsert({ user_id: userId, terms_id: latestTerms.id }, { onConflict: "user_id,terms_id" });

    // 4️⃣ Fetch user profile safely
    const { data: profile } = await supabase
      .from("users")
      .select("name, email, is_premium")
      .eq("id", userId)
      .maybeSingle();

    // 5️⃣ Respond without exposing terms id
    res.json({
      success: true,
      message: "Terms accepted",
      user: {
        email: profile?.email || "",
        name: profile?.name || "",
        is_premium: !!profile?.is_premium
      },
      terms_required: false
    });

  } catch (err) {
    console.error("Accept terms error:", err.stack || err);
    res.status(500).json({ success: false, error: "Server error" });
  }
});

// GET /referral-code
app.get('/referral-code', requireAuth, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }

    // Fetch referral code and user info
    const { data, error } = await supabase
      .from('users')
      .select('referral_code, name, email, is_premium')
      .eq('id', userId)
      .maybeSingle();

    if (error) {
      console.error("Supabase error fetching referral code:", error);
      return res.status(500).json({ success: false, error: "Server error" });
    }

    res.json({
      success: true,
      referral_code: data?.referral_code || null,
      user: {
        email: data?.email || "",
        name: data?.name || "",
        is_premium: data?.is_premium || false
      }
    });

  } catch (err) {
    console.error("❌ /referral-code error:", err.stack || err);
    res.status(500).json({ success: false, error: "Server error" });
  }
});
app.post("/users/profile-image", requireAuth, uploadProfile.single("image"), async (req, res) => {
  try {
    const userId = req.user.id;
    const bucket = "profile";

    if (!req.file)
      return res.status(400).json({ success: false, error: "No file uploaded" });

    // Resize & compress
    const resizedImage = await sharp(req.file.buffer)
      .resize(512, 512, { fit: "cover" })
      .jpeg({ quality: 80 })
      .toBuffer();

    if (resizedImage.length > 500 * 1024)
      return res.status(400).json({ success: false, error: "Image exceeds 500 KB" });

    // Generate unique filename for new upload
    const timestamp = Date.now();
    const fileName = `${userId}/profile-${timestamp}.jpg`;

    // 1️⃣ List all existing files in user's folder
    const { data: existingFiles, error: listError } = await supabaseAdmin.storage
      .from(bucket)
      .list(`${userId}/`);

    if (listError) console.warn("Failed to list old avatars:", listError.message);

    // 2️⃣ Delete all old files
    if (existingFiles && existingFiles.length > 0) {
      const oldFilePaths = existingFiles.map(f => `${userId}/${f.name}`);
      const { error: removeError } = await supabaseAdmin.storage
        .from(bucket)
        .remove(oldFilePaths);
      if (removeError) console.warn("Failed to delete old avatars:", removeError.message);
    }

    // 3️⃣ Upload new image
    const { error: uploadError } = await supabaseAdmin.storage
      .from(bucket)
      .upload(fileName, resizedImage, { contentType: "image/jpeg", upsert: true });
    if (uploadError) throw uploadError;

    // 4️⃣ Update database
    const { error: updateError } = await supabaseAdmin
      .from("users")
      .update({ profile_image_url: fileName })
      .eq("id", userId);
    if (updateError) throw updateError;

    res.json({
      success: true,
      profile_image_path: fileName,
      message: "Profile image updated",
    });

  } catch (err) {
    console.error("Profile image upload error:", err);
    res.status(500).json({ success: false, error: err.message || "Internal server error" });
  }
});
app.get("/users/profile", requireAuth, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ success: false, error: "Unauthorized" });

    const BUCKET = "profile";

    // Fetch user profile from database
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("users")
      .select("name, is_premium, profile_image_url,premium_expiry, referral_code, referral_used, email")
      .eq("id", userId)
      .single();

    if (profileError) throw profileError;

    let profileImageUrl = null;

    if (profile.profile_image_url) {
      // Generate signed URL for private bucket
      const { data: signedData, error: signedError } = await supabaseAdmin.storage
        .from(BUCKET)
        .createSignedUrl(profile.profile_image_url, 60 * 60); // 1 hour

      if (!signedError && signedData) {
        profileImageUrl = signedData.signedUrl;
      } else {
        console.warn("Failed to generate signed URL:", signedError?.message);
      }
    }

    res.json({
      success: true,
      user: {
        email: profile.email,
        name: profile.name,
        is_premium: profile.is_premium,
        premium_expiry: profile.premium_expiry,  
        referral_used: profile.referral_used || null, // ✅ FIXED
        profile_image_url: profileImageUrl, // signed URL or null
        referral_code: profile.referral_code || null,
      },
    });

  } catch (err) {
    console.error("GET /users/profile error:", err);
    res.status(500).json({ success: false, error: err.message || "Internal server error" });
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
app.post(
  "/api/kyc/submit",
  requireAuth,
  kycResubmitLimiter,
  async (req, res) => {
    try {
      const user_id = req.user.id;

      let {
        full_name,
        dob,
        pan_number,
        aadhaar_number
      } = req.body || {};

      // ✅ CLEAN INPUT
      pan_number = pan_number?.toUpperCase().trim();
      aadhaar_number = aadhaar_number?.replace(/\D/g, "");

      // ✅ REQUIRED CHECK
      if (!full_name || !dob || !pan_number || !aadhaar_number) {
        return res.status(400).json({
          success: false,
          error: "Missing required fields"
        });
      }

      // ✅ STRICT VALIDATION (BETTER)
      const panRegex = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;
      const aadhaarRegex = /^[0-9]{12}$/;

      if (!panRegex.test(pan_number)) {
        return res.status(400).json({
          success: false,
          error: "Invalid PAN format"
        });
      }

      if (!aadhaarRegex.test(aadhaar_number)) {
        return res.status(400).json({
          success: false,
          error: "Invalid Aadhaar format"
        });
      }

      // ✅ HASH
      const pan_hash = crypto
        .createHash("sha256")
        .update(pan_number)
        .digest("hex");

      const aadhaar_hash = crypto
        .createHash("sha256")
        .update(aadhaar_number)
        .digest("hex");

      const pan_last4 = pan_number.slice(-4);
      const aadhaar_last4 = aadhaar_number.slice(-4);

      // ✅ USER CLIENT
      const userClient = getUserClient(req.headers.authorization);

      // ✅ FIXED RPC CALL (IMPORTANT)
      const { error } = await userClient.rpc("submit_kyc", {
        p_full_name: full_name,
        p_dob: dob,

        // 🔥 NEW (FULL VALUES)
        p_pan_number: pan_number,
        p_aadhaar_number: aadhaar_number,

        // 🔐 HASH VALUES
        p_pan_hash: pan_hash,
        p_pan_last4: pan_last4,
        p_aadhaar_hash: aadhaar_hash,
        p_aadhaar_last4: aadhaar_last4
      });

      if (error) {
        console.error("DB ERROR:", error);
        return res.status(400).json({
          success: false,
          error: error.message
        });
      }

      // ✅ BACKGROUND VERIFY
      
      setImmediate(() => {
        autoVerifyKyc(user_id, full_name, dob, pan_number, aadhaar_number)
          .then((r) => console.log("✅ KYC DONE:", r))
          .catch((e) => console.log("🔥 KYC FAILED:", e));
      });

      return res.json({
        success: true,
        status: "pending"
      });


    } catch (err) {
      console.error("KYC ERROR:", err);
      return res.status(500).json({
        success: false,
        error: err.message
      });
    }
  }
);
/* =======================
   GET KYC STATUS (USER)
======================= */
app.get('/api/kyc/status', requireAuth, async (req, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized"
      });
    }

    const { data, error } = await supabase
      .from('user_kyc')
      .select('status, submitted_at, reviewed_at, review_source')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) throw error;

    const messages = {
      pending: 'Your KYC is under review.',
      approved: 'Your KYC has been approved.',
      rejected: 'Your KYC has been rejected. You may resubmit.',
      not_submitted: 'You have not submitted KYC yet.'
    };

    const status = data?.status || 'not_submitted';

    return res.json({
      success: true,
      kyc: {
        status,
        message: messages[status] || '',
        submitted_at: data?.submitted_at || null,
        reviewed_at: data?.reviewed_at || null,

        // ✅ ONLY ADDITION (as you requested)
        review_source: data?.review_source || null
      }
    });

  } catch (err) {
    console.error('❌ /api/kyc/status error:', err.stack || err);

    return res.status(500).json({
      success: false,
      error: 'Unable to fetch KYC status. Please try again later.'
    });
  }
});

// ======================================================
// GET PENDING KYCS (ADMIN)
// ======================================================

app.get(
  "/api/admin/kyc/pending",
  requireAuth,
  requireAdminHierarchy(["admin"]),

  async (req, res) => {
    try {

      // ================================================
      // CALL RPC
      // ================================================

      const { data, error } = await supabaseAdmin
        .rpc("get_pending_kyc_full");

      if (error) {
        console.error(
          "[GET_PENDING_KYC_ERROR]",
          error
        );

        return res.status(500).json({
          success: false,
          error: error.message
        });
      }

      // ================================================
      // SUCCESS
      // ================================================

      return res.json({
        success: true,
        count: data?.length || 0,
        kycs: data || []
      });

    } catch (err) {

      console.error(
        "[GET_PENDING_KYC_CATCH]",
        err
      );

      return res.status(500).json({
        success: false,
        error: "Unknown error"
      });
    }
  }
);
/* =======================
   REVIEW KYC (ADMIN)
======================= */
app.post(
  '/api/admin/kyc/review',
  requireAuth,
  requireAdminHierarchy(['admin']),
  async (req, res) => {
    try {
      const { user_id, status, admin_comment } = req.body;

      if (!user_id || !status) {
        return res.status(400).json({ success: false, error: "Missing parameters" });
      }

      if (!['approved', 'rejected'].includes(status)) {
        return res.status(400).json({ success: false, error: "Invalid status" });
      }

      const { data: kyc, error: fetchError } = await supabaseAdmin
        .from('user_kyc')
        .select('*')
        .eq('user_id', user_id)
        .maybeSingle();

      if (fetchError || !kyc) {
        return res.status(404).json({ success: false, error: "KYC not found" });
      }

      if (kyc.status !== 'pending') {
        return res.status(400).json({ success: false, error: "Only pending KYCs can be reviewed" });
      }

      // =====================
      // APPROVE
      // =====================
      if (status === "approved") {
        const { error } = await supabaseAdmin.rpc("review_kyc", {
          p_user_id: user_id,
          p_status: "approved",
          p_review_source: "admin"
        });

        if (error) throw error;

        await supabaseAdmin
          .from("users")
          .update({ kyc_verified: true })
          .eq("id", user_id);
      }

      // =====================
      // REJECT = DELETE
      // =====================
      if (status === "rejected") {
        const { error: deleteError } = await supabaseAdmin
          .from("user_kyc")
          .delete()
          .eq("user_id", user_id);

        if (deleteError) throw deleteError;

        await deleteUserKycFiles(user_id);
      }

      await logAdminAction("admin", "review_kyc", { user_id, status, admin_comment });

      res.json({
        success: true,
        message: status === "approved"
          ? "KYC approved"
          : "KYC rejected and deleted"
      });

    } catch (err) {
      console.error("❌ Admin KYC review failed:", err);
      res.status(500).json({
        success: false,
        error: err.message
      });
    }
  }
);




/* =======================
   UPDATE USER INFO
======================= */
// POST /user/update-info
app.post("/user/update-info", requireAuth, async (req, res) => {
  try {
    const { name, email, current_password, new_password } = req.body;
    const user_id = req.user.id; // from token
    const user_email = req.user.email;

    if (!current_password) {
      throw new Error("Current password is required for any update");
    }

    // 1️⃣ Verify current password
    const { data: signInData, error: signErr } = await supabaseAnon.auth.signInWithPassword({
      email: user_email,
      password: current_password
    });

    if (signErr || !signInData?.user) {
      throw new Error("Current password is incorrect");
    }

    // 2️⃣ Prepare updates
    const authUpdates = {};
    const dbUpdates = {};

    if (new_password) authUpdates.password = new_password;
    if (email) {
      authUpdates.email = email;
      dbUpdates.email = email;
    }
    if (name) {
      authUpdates.user_metadata = { name };
      dbUpdates.name = name;
    }

    // 3️⃣ Apply updates
    if (Object.keys(authUpdates).length > 0) {
      const { error: authErr } = await supabase.auth.admin.updateUserById(user_id, authUpdates);
      if (authErr) throw authErr;

      if (Object.keys(dbUpdates).length > 0) {
        const { error: dbErr } = await supabase.from("users").update(dbUpdates).eq("id", user_id);
        if (dbErr) throw dbErr;
      }
    }

    // 4️⃣ Audit log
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
    console.error("❌ /user/update-info error:", err);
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
app.get("/product/:identifier", async (req, res) => {
  try {
    const { identifier } = req.params;

    const seller_id = req.query.seller_id || req.query.seller;
    const price = req.query.price;

    const id = identifier?.trim();
    if (!id) {
      return res.status(400).json({
        success: false,
        error: "Product identifier required",
      });
    }

    const isUUID = /^[0-9a-f-]{36}$/i.test(id);

    let product = null;
    let productType = null;

    // =======================
    // DIGITAL
    // =======================
    let digitalQuery = supabase
      .from("products")
      .select("*")
      .eq("is_active", true);

    digitalQuery = isUUID
      ? digitalQuery.eq("id", id)
      : digitalQuery.eq("symbol", id);

    const { data: digitalProducts } = await digitalQuery;

    if (digitalProducts?.length === 1) {
      product = digitalProducts[0];
      productType = "digital";
    }

    // =======================
    // PHYSICAL
    // =======================
    if (!product) {
      let physicalQuery = supabase
        .from("physical_products")
        .select("*")
        .eq("is_active", true);

      physicalQuery = isUUID
        ? physicalQuery.eq("id", id)
        : physicalQuery.eq("symbol", id);

      const { data: physicalProducts } = await physicalQuery;

      if (physicalProducts?.length === 1) {
        product = physicalProducts[0];
        productType = "physical";
      }
    }

    if (!product) {
      return res.status(404).json({
        success: false,
        error: "Product not found",
      });
    }

    // =======================
    // IMAGES
    // =======================
    const images = [product.image_url]
      .concat(product.all_images || [])
      .filter(Boolean);

    // =======================
    // SELLER LISTINGS
    // =======================
    const column =
      productType === "digital"
        ? "digital_product_id"
        : "physical_product_id";

    const { data: sellerListings } = await supabase
      .from("user_sell_products")
      .select("id, sell_price, quantity, seller_id")
      .eq(column, product.id)
      .eq("product_type", productType)
      .eq("status", "listed");

    // =======================
    // SAFE NUMBER HELPER 🔥
    // =======================
    const safeNum = (val) => Math.max(0, Number(val) || 0);

    // =========================================================
    // ✅ CASE 1 → PLATFORM
    // =========================================================
    if (!seller_id && !price) {
      const stock = safeNum(product.stock);

      return res.json({
        success: true,
        product: {
          id: product.id,
          symbol: product.symbol || product.id,
          name: product.name,
          description: product.description,
          images,
          type: productType,

          quantity: stock, // ✅ ALWAYS SAFE

          platform: {
            price: safeNum(product.price),
            quantity: stock,
            quantity_left: stock, // 🔥 ADD THIS
            max_resell_price:
              safeNum(product.max_resell_price) || safeNum(product.price),
          },
        },
      });
    }

    // =========================================================
    // ✅ CASE 2 → SINGLE SELLER (MERGED)
    // =========================================================
    if (seller_id || price) {
      if (!seller_id || !price) {
        return res.status(400).json({
          success: false,
          error: "seller_id and price required",
        });
      }

      const cleanPrice = safeNum(price);

      const filtered = (sellerListings || []).filter(
        (s) =>
          String(s.seller_id) === String(seller_id) &&
          safeNum(s.sell_price) === cleanPrice
      );

      if (!filtered.length) {
        return res.status(404).json({
          success: false,
          error: "No matching seller listing found",
        });
      }

      const totalQty = filtered.reduce(
        (sum, i) => sum + safeNum(i.quantity),
        0
      );

      return res.json({
        success: true,
        product: {
          id: product.id,
          symbol: product.symbol || product.id,
          name: product.name,
          description: product.description,
          images,
          type: productType,

          sellers: [
            {
              sell_id: `${seller_id}_${cleanPrice}`,
              seller_id,
              price: cleanPrice,

              quantity: totalQty,          // 🔥 ADD
              quantity_left: totalQty,     // 🔥 KEEP BOTH

              listing_ids: filtered.map((f) => f.id),

              max_resell_price: cleanPrice * 1.5,
            },
          ],
        },
      });
    }

    // =========================================================
    // ✅ CASE 3 → ALL SELLERS MERGED
    // =========================================================
    const mergedMap = {};

    for (const item of sellerListings || []) {
      const priceNum = safeNum(item.sell_price);
      const key = `${item.seller_id}_${priceNum}`;

      if (!mergedMap[key]) {
        mergedMap[key] = {
          sell_id: key,
          seller_id: item.seller_id,
          price: priceNum,
          quantity: 0,
          quantity_left: 0,
          listing_ids: [],
        };
      }

      const qty = safeNum(item.quantity);

      mergedMap[key].quantity += qty;
      mergedMap[key].quantity_left += qty;
      mergedMap[key].listing_ids.push(item.id);
    }

    const sellers = Object.values(mergedMap).sort(
      (a, b) => a.price - b.price
    );

    return res.json({
      success: true,
      product: {
        id: product.id,
        symbol: product.symbol || product.id,
        name: product.name,
        description: product.description,
        images,
        type: productType,
        sellers,
      },
    });

  } catch (err) {
    console.error("❌ ERROR:", err);
    res.status(500).json({
      success: false,
      error: err.message || "Server error",
    });
  }
});
// ---------------------------
// GET USERS (FILTERED BY HIERARCHY)
// ---------------------------
// ---------------------------
// GET MY ROLE
// ---------------------------
app.get(
  "/admin/my-role",
  requireAuth,
  async (req, res) => {
    try {
      const { roles, highest_role } = req.user;
      res.json({ success: true, roles, highest_role });
    } catch (err) {
      console.error("❌ /admin/my-role error:", err.message);
      res.status(500).json({ success: false, error: "Server error" });
    }
  }
);
// ---------------------------
// GET USERS (FILTERED BY HIERARCHY)
// ---------------------------
app.get("/admin/users", requireAuth, requireAdminHierarchy(['admin','subadmin','manager','support']), async (req,res)=>{
  try {
    const { email = '', name = '' } = req.query;
    const requesterId = req.user.id;
    const highest_role = req.user.highest_role;

    // Support level cannot see any users
    if (highest_role === 'support') return res.json({ success:true, users: [] });

    // Fetch users from Supabase
    const { data: users, error: usersError } = await supabase
      .from('users')
      .select('id,email,name')
      .ilike('email', `%${email}%`)
      .ilike('name', `%${name}%`);

    if (usersError) throw new Error(usersError.message);

    // Fetch roles for each user via RPC
    const usersWithRoles = await Promise.all(
      users.map(async u => {
        const { data: roles } = await supabase.rpc('get_user_roles_safe', { p_user_id: u.id });
        return {
          id: u.id,
          email: u.email,
          name: u.name,
          roles: roles?.map(r => r.role || r.role_name) || ['user']
        };
      })
    );

    // Role hierarchy mapping
    const ROLE_HIERARCHY = { user: 0, support: 1, manager: 2, subadmin: 3, admin: 4 };

    // Determine highest role of a user
    function getHighestRole(roles) {
      return roles
        .filter(r => r in ROLE_HIERARCHY)
        .sort((a,b) => ROLE_HIERARCHY[b] - ROLE_HIERARCHY[a])[0] || 'user';
    }

    // Filter users by hierarchy (cannot see equal or higher roles, cannot see self)
    const filteredUsers = usersWithRoles.filter(u => {
      if (u.id === requesterId) return false;
      const targetRole = getHighestRole(u.roles);
      return ROLE_HIERARCHY[highest_role] > ROLE_HIERARCHY[targetRole];
    });

    res.json({ success: true, users: filteredUsers });

  } catch (err) {
    console.error("❌ /admin/users error:", err.message || err);
    res.status(500).json({ success: false, error: err.message || "Internal server error" });
  }
});





// ---------------------------
// PROMOTE USER
// ---------------------------
app.post(
  "/admin/promote",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin", "manager"]),
  async (req, res) => {
    try {
      const { user_id, target_role } = req.body;

      // 1️⃣ Validate input
      if (!user_id || !uuidValidate(user_id)) {
        return res.status(400).json({ success: false, error: "Invalid user_id" });
      }

      if (!target_role || !ROLE_HIERARCHY[target_role]) {
        return res.status(400).json({ success: false, error: "Invalid target_role" });
      }

      // 2️⃣ Prevent self-role assignment
      if (req.user.id === user_id) {
        return res.status(403).json({ success: false, error: "Cannot change your own role" });
      }

      // 3️⃣ Fetch target user's current roles
      const targetRoles = await getUserRoles(user_id);
      const currentHighestRole = getHighestRole(targetRoles);

      // 4️⃣ Ensure current user can assign the new role
      if (!canManageRole(req.user.highest_role, target_role)) {
        return res.status(403).json({ success: false, error: "Not authorized to assign this role" });
      }

      // 5️⃣ Promote via RPC using service key (bypasses RLS)
      const { error } = await supabaseAdmin.rpc("promote_user", { target_user: user_id, target_role, caller: req.user.id });
      if (error) throw error;

      // 6️⃣ Log action
      await logAdminAction(req.user.id, "promote_user", { user_id, target_role });

      return res.json({ success: true, message: `User promoted to '${target_role}' successfully` });
    } catch (err) {
      console.error("[Promote] Error:", err.message || err);
      return res.status(500).json({ success: false, error: err.message || "Internal server error" });
    }
  }
);

// ---------------------------
// DEMOTE USER
// ---------------------------
app.post(
  "/admin/demote",
  requireAuth,
  requireAdminHierarchy(["admin", "subadmin", "manager"]),
  async (req, res) => {
    try {
      const { user_id, target_role } = req.body;

      // 1️⃣ Validate input
      if (!user_id || !uuidValidate(user_id)) {
        return res.status(400).json({ success: false, error: "Invalid user_id" });
      }

      if (
        !target_role ||
        !ROLE_HIERARCHY.hasOwnProperty(target_role)
      ) {
        return res.status(400).json({ success: false, error: "Invalid target_role" });
      }


      // 2️⃣ Prevent self-demotion
      if (user_id === req.user.id) {
        return res.status(403).json({ success: false, error: "Cannot demote yourself" });
      }

      // 3️⃣ Ensure current user can demote the target role
      if (!canManageRole(req.user.highest_role, target_role)) {
        return res.status(403).json({ success: false, error: "Not authorized to demote this role" });
      }

      // 4️⃣ Demote via RPC using service key
      const { error } = await supabaseAdmin.rpc("demote_user", { target_user: user_id, target_role, caller: req.user.id });
      if (error) throw error;

      // 5️⃣ Log action
      await logAdminAction(req.user.id, "demote_user", { user_id, target_role });

      return res.json({ success: true, message: `Demoted to ${target_role}` });

    } catch (err) {
      console.error("[Demote] Error:", err.message || err);
      return res.status(500).json({ success: false, error: err.message || "Internal server error" });
    }
  }
);


// Get user's purchases
app.get("/api/user/purchases", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("purchases")
      .select("id, name, total_amount, created_at")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;
    res.json({ success: true, data });
  } catch (err) {
    console.error("User purchases:", err.message);
    res.status(500).json({ success: false, error: "Failed to load purchases" });
  }
});

// Get user's physical orders
app.get("/api/user/physical-orders", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("physical_orders")
      .select("id, name, status, created_at")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;
    res.json({ success: true, data });
  } catch (err) {
    console.error("User physical orders:", err.message);
    res.status(500).json({ success: false, error: "Failed to load physical orders" });
  }
});

// Get user's products
app.get("/api/user/products", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("products")
      .select("id, name, type, created_at")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;
    res.json({ success: true, data });
  } catch (err) {
    console.error("User products:", err.message);
    res.status(500).json({ success: false, error: "Failed to load products" });
  }
});

// Get user's transactions
app.get('/transactions', requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;

    const { data: transactions, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false });

    if (error) throw error;

    res.json({ success: true, transactions });

  } catch (err) {
    console.error("❌ /transactions error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// Chat API
// =======================
// =======================
// Chat API
// =======================
app.post("/api/chat", (req, res) => {
  try {
    const { mainId, subId, lang = "EN", userId } = req.body;
    const userKey = userId || req.ip;
    const now = Date.now();

    // ===== SESSION =====
    if (!chatSessions[userKey] || now - chatSessions[userKey].lastActive > CHAT_TIMEOUT) {
      chatSessions[userKey] = { lastActive: now, history: [] };
    } else {
      chatSessions[userKey].lastActive = now;
    }

    const session = chatSessions[userKey];
    if (mainId || subId) {
      session.history.push({ mainId, subId });
      if (session.history.length > 20) session.history.shift();
    }

    // ===== MENU =====
    const MENU = {
      SIGNUP: {
        label: { HI: "कैसे अकाउंट बनाएं?", EN: "How to create an account?" },
        sub: {
          STEP1: { label: { HI: "Sign Up खोलें", EN: "Open Sign Up" }, answer: { HI: "Sign Up पेज खोलें।", EN: "Open the Sign Up page." } },
          STEP2: { label: { HI: "Details भरें", EN: "Fill details" }, answer: { HI: "सभी डिटेल भरें और Submit करें।", EN: "Fill all details and submit." } },
          STEP3: { label: { HI: "Verify Email", EN: "Verify Email" }, answer: { HI: "ईमेल वेरिफाई करें।", EN: "Verify your email address." } }
        }
      },
      LOGIN: {
        label: { HI: "कैसे लॉगिन करें?", EN: "How to login?" },
        sub: {
          STEP1: { label: { HI: "Email डालें", EN: "Enter Email" }, answer: { HI: "अपना ईमेल डालें।", EN: "Enter your email." } },
          STEP2: { label: { HI: "Password डालें", EN: "Enter Password" }, answer: { HI: "पासवर्ड डालें।", EN: "Enter your password." } },
          STEP3: { label: { HI: "Login दबाएँ", EN: "Click Login" }, answer: { HI: "Login बटन दबाएँ।", EN: "Click the Login button." } }
        }
      },
      BUY_PRODUCT: {
        label: { HI: "कैसे प्रोडक्ट खरीदें?", EN: "How to buy a product?" },
        sub: {
          STEP1: { label: { HI: "Product देखें", EN: "View Product" }, answer: { HI: "Product सेक्शन में जाएँ।", EN: "Go to Product section." } },
          STEP2: { label: { HI: "Cart में डालें", EN: "Add to Cart" }, answer: { HI: "Product को Cart में डालें।", EN: "Add product to cart." } },
          STEP3: { label: { HI: "Payment करें", EN: "Make Payment" }, answer: { HI: "Payment प्रक्रिया पूरी करें।", EN: "Complete the payment process." } }
        }
      },
      RESELL: {
        label: { HI: "कैसे प्रोडक्ट बेचें?", EN: "How to resell a product?" },
        sub: {
          STEP1: { label: { HI: "Product खरीदें", EN: "Buy Product" }, answer: { HI: "सबसे पहले प्रोडक्ट खरीदें।", EN: "First, buy the product." } },
          STEP2: { label: { HI: "List करें", EN: "List Product" }, answer: { HI: "Product को List करें।", EN: "List the product for resale." } },
          STEP3: { label: { HI: "Bechें", EN: "Sell" }, answer: { HI: "Product बेचें और Profit कमाएँ।", EN: "Sell the product and earn profit." } }
        }
      },
      PAYMENT: {
        label: { HI: "पेमेंट कैसे करें?", EN: "How to make a payment?" },
        sub: {
          STEP1: { label: { HI: "Cart में जाएँ", EN: "Go to Cart" }, answer: { HI: "Cart सेक्शन खोलें।", EN: "Open the cart section." } },
          STEP2: { label: { HI: "Payment Method चुनें", EN: "Choose Payment Method" }, answer: { HI: "अपना Payment Method चुनें।", EN: "Select your payment method." } },
          STEP3: { label: { HI: "Payment करें", EN: "Make Payment" }, answer: { HI: "Payment पूरा करें।", EN: "Complete the payment." } }
        }
      },
      REFUND: {
        label: { HI: "रिफंड कैसे प्राप्त करें?", EN: "How to get a refund?" },
        sub: {
          STEP1: { label: { HI: "Refund Request भेजें", EN: "Send Refund Request" }, answer: { HI: "Refund Request भेजें।", EN: "Send a refund request." } },
          STEP2: { label: { HI: "Wait 7 दिन", EN: "Wait 7 days" }, answer: { HI: "7 दिनों में रिफंड मिल जाएगा।", EN: "Refund will be processed in 7 days." } }
        }
      },
      ORDER_STATUS: {
        label: { HI: "ऑर्डर स्टेटस देखें", EN: "Check order status" },
        sub: {
          STEP1: { label: { HI: "Orders सेक्शन खोलें", EN: "Open Orders Section" }, answer: { HI: "Orders सेक्शन खोलें।", EN: "Open Orders section." } },
          STEP2: { label: { HI: "Order चुनें", EN: "Select Order" }, answer: { HI: "अपना Order चुनें।", EN: "Select your order." } },
          STEP3: { label: { HI: "Details देखें", EN: "View Details" }, answer: { HI: "Order Details देखें।", EN: "View order details." } }
        }
      },
      DELIVERY: {
        label: { HI: "डिलीवरी स्थिति", EN: "Delivery status" },
        sub: {
          STEP1: { label: { HI: "Shipping देखें", EN: "Check Shipping" }, answer: { HI: "Shipping Details देखें।", EN: "Check shipping details." } },
          STEP2: { label: { HI: "Delay Report करें", EN: "Report Delay" }, answer: { HI: "Delay Report करें।", EN: "Report delivery delay." } }
        }
      },
      EMI: {
        label: { HI: "EMI विकल्प", EN: "EMI options" },
        sub: {
          STEP1: { label: { HI: "Available Products देखें", EN: "View Available Products" }, answer: { HI: "EMI के लिए उपलब्ध Products देखें।", EN: "Check products available for EMI." } },
          STEP2: { label: { HI: "EMI Plan चुनें", EN: "Choose EMI Plan" }, answer: { HI: "EMI Plan चुनें।", EN: "Select your EMI plan." } }
        }
      },
      PAY_LATER: {
        label: { HI: "Pay Later", EN: "Buy now Pay later" },
        sub: {
          STEP1: { label: { HI: "Product चुनें", EN: "Select Product" }, answer: { HI: "Product चुनें।", EN: "Select your product." } },
          STEP2: { label: { HI: "Pay Later चुने", EN: "Select Pay Later" }, answer: { HI: "Pay Later Option चुने।", EN: "Choose Pay Later option." } },
          STEP3: { label: { HI: "Confirm Payment", EN: "Confirm Payment" }, answer: { HI: "Payment Confirm करें।", EN: "Confirm your payment." } }
        }
      },
      BUSINESS: {
        label: { HI: "बिज़नेस कैसे करें?", EN: "How to earn?" },
        sub: {
          STEP1: { label: { HI: "Buy करें", EN: "Buy" }, answer: { HI: "Product खरीदें।", EN: "Buy a product." } },
          STEP2: { label: { HI: "List करें", EN: "List" }, answer: { HI: "Product List करें।", EN: "List the product." } },
          STEP3: { label: { HI: "Sell करें", EN: "Sell" }, answer: { HI: "Product बेचें और Profit कमाएँ।", EN: "Sell the product and earn profit." } }
        }
      },
      REFERRAL: {
        label: { HI: "Refer friends", EN: "Refer friends" },
        sub: {
          STEP1: { label: { HI: "Invite करें", EN: "Invite" }, answer: { HI: "दोस्तों को Invite करें।", EN: "Invite your friends." } },
          STEP2: { label: { HI: "Reward पाएं", EN: "Get Reward" }, answer: { HI: "Reward Claim करें।", EN: "Claim your reward." } }
        }
      },
      PAYOUT: {
        label: { HI: "Payout करें", EN: "Withdraw money" },
        sub: {
          STEP1: { label: { HI: "Wallet खोलें", EN: "Open Wallet" }, answer: { HI: "Wallet खोलें।", EN: "Open your wallet." } },
          STEP2: { label: { HI: "Bank चुनें", EN: "Select Bank" }, answer: { HI: "Bank चुनें।", EN: "Select your bank." } },
          STEP3: { label: { HI: "Transfer करें", EN: "Transfer" }, answer: { HI: "Money Transfer करें।", EN: "Transfer your money." } }
        }
      },
      SUPPORT: {
        label: { HI: "सपोर्ट टीम से संपर्क करें", EN: "Contact support team" },
        sub: {
          ISSUE1: { label: { HI: "Payment Issue", EN: "Payment Issue" }, answer: { HI: "आप Payment सपोर्ट से संपर्क करें।", EN: "Contact Payment support." }, action: "CREATE_COMPLAINT" },
          ISSUE2: { label: { HI: "Order Issue", EN: "Order Issue" }, answer: { HI: "आप Order सपोर्ट से संपर्क करें।", EN: "Contact Order support." }, action: "CREATE_COMPLAINT" },
          ISSUE3: { label: { HI: "Other Issue", EN: "Other Issue" }, answer: { HI: "आप सामान्य सपोर्ट से संपर्क करें।", EN: "Contact General support." }, action: "CREATE_COMPLAINT" }
        }
      }
    };

    // ===== VALIDATE MAIN & SUB =====
    if (!mainId || !MENU[mainId]) {
      return res.json({
        reply: lang === "HI" ? "कृपया मुख्य विकल्प चुनें।" : "Please select a main option.",
        options: Object.keys(MENU).map(k => ({ id: k, label: MENU[k].label[lang] }))
      });
    }

    const mainItem = MENU[mainId];

    if (!subId || !mainItem.sub[subId]) {
      return res.json({
        reply: lang === "HI" ? "कृपया उप-विकल्प चुनें।" : "Please select a sub-option.",
        options: Object.keys(mainItem.sub).map(k => ({ id: k, label: mainItem.sub[k].label[lang] }))
      });
    }

    // ===== RESPOND =====
    const answer = mainItem.sub[subId].answer[lang] || mainItem.sub[subId].answer.EN;
    res.json({ reply: answer, options: null });

  } catch (err) {
    console.error("CHAT ERROR:", err);
    res.status(500).json({ reply: lang === "HI" ? "कुछ गलत हो गया।" : "Something went wrong.", options: null });
  }
});
// =======================
// 1️⃣ Get user's purchases
// =======================
app.get("/api/complaints/options/purchases", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("purchases")
      .select(`
        id,
        digital_product_id,
        physical_product_id,
        quantity,
        price,
        total_amount,
        status,
        created_at,
        digital_product:products(id, name),
        physical_product:physical_products(id, name)
      `)
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    const formatted = data.map(row => ({
      id: row.id,
      product_name: (row.digital_product && row.digital_product.name) || 
                    (row.physical_product && row.physical_product.name) || 
                    "Unknown",
      quantity: row.quantity,
      price: row.price,
      total_amount: row.total_amount,
      status: row.status,
      created_at: row.created_at,
    }));

    res.json({ success: true, data: formatted });
  } catch (err) {
    res.status(500).json({ success: false, error: "Failed to fetch purchases", details: err.message });
  }
});

// =======================
// 2️⃣ Get user's physical orders
// =======================
app.get("/api/complaints/options/physical_orders", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("physical_orders")
      .select(`
        id,
        product_id,
        quantity,
        total_amount,
        status,
        buyer_delivery_address,
        created_at,
        product:physical_products(id, name)
      `)
      .eq("buyer_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    const formatted = data.map(row => ({
      id: row.id,
      product_name: (row.product && row.product.name) || "Unknown",
      quantity: row.quantity,
      total_amount: row.total_amount,
      status: row.status,
      delivery_address: row.buyer_delivery_address,
      created_at: row.created_at,
    }));

    res.json({ success: true, data: formatted });
  } catch (err) {
    res.status(500).json({ success: false, error: "Failed to fetch physical orders", details: err.message });
  }
});


// =======================
// 3️⃣ Get user's sold products
// =======================
app.get("/api/complaints/options/sell_products", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("user_sell_products")
      .select("id, product_type, digital_product_id, physical_product_id, sell_price, status")
      .eq("seller_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    res.json({ success: true, data: data || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: "Failed to fetch sell products", details: err.message });
  }
});

// =======================
// 4️⃣ Get user's transactions
// =======================
app.get("/api/complaints/options/transactions", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("transactions")
      .select("id, type, amount, status, created_at")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    res.json({ success: true, data: data || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: "Failed to fetch transactions", details: err.message });
  }
});
// =======================
// 1️⃣ Submit complaint (user)
// =======================
app.post("/api/complaints", requireAuth, async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ success: false, error: "Unauthorized: no user info" });

    const {
      message,
      subject,
      user_sell_product_id,
      purchase_id,
      physical_order_id,
      product_id,
      transaction_id
    } = req.body;

    if (!message) return res.status(400).json({ success: false, error: "Message is required" });

    const finalSubject = subject || "General";

    // Validate UUIDs
    const uuids = { user_sell_product_id, purchase_id, physical_order_id, product_id, transaction_id };
    for (let k in uuids) {
      if (uuids[k] && !isUUID(uuids[k])) uuids[k] = null;
    }

    const { data, error } = await supabase
      .from("complaints")
      .insert([{ user_id: req.user.id, message, subject: finalSubject, ...uuids }])
      .select()
      .single();

    if (error) throw error;

    res.json({ success: true, message: "Complaint submitted", data });
  } catch (err) {
    console.error("Submit complaint error:", err);
    res.status(500).json({ success: false, error: "Failed to submit complaint", details: err.message });
  }
});

// =======================
// 2️⃣ Send message to complaint (user)
// =======================
app.post("/api/complaints/:id/message", requireAuth, async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ success: false, error: "Unauthorized: no user info" });

    const { id: complaintId } = req.params;
    const { message } = req.body;

    if (!isUUID(complaintId)) return res.status(400).json({ success: false, error: "Invalid complaint ID" });
    if (!message) return res.status(400).json({ success: false, error: "Message is required" });

    const { data, error } = await supabase
      .from("complaint_messages")
      .insert([{ complaint_id: complaintId, sender_id: req.user.id, message }])
      .select()
      .single();

    if (error) throw error;
    res.json({ success: true, message: "Message sent", data });
  } catch (err) {
    console.error("Send message error:", err);
    res.status(500).json({ success: false, error: "Failed to send message", details: err.message });
  }
});

// =======================
// 3️⃣ Cancel complaint (user)
// =======================
app.delete("/api/complaints/:id/cancel", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;

    if (!isUUID(id)) {
      return res.status(400).json({
        success: false,
        error: "Invalid complaint ID",
      });
    }

    // USE ADMIN CLIENT (bypasses RLS completely)
    const { data: complaint, error: fetchError } =
      await supabaseAdmin
        .from("complaints")
        .select("id, user_id, status")
        .eq("id", id)
        .single();

    if (fetchError) throw fetchError;

    if (!complaint) {
      return res.status(404).json({
        success: false,
        error: "Complaint not found",
      });
    }

    if (complaint.user_id !== req.user.id) {
      return res.status(403).json({
        success: false,
        error: "You cannot cancel this complaint",
      });
    }

    if (!["pending", "in_review"].includes(complaint.status)) {
      return res.status(400).json({
        success: false,
        error: "Only pending or in_review complaints can be canceled",
      });
    }

    const { error: deleteError } = await supabaseAdmin
      .from("complaints")
      .delete()
      .eq("id", id);

    if (deleteError) throw deleteError;

    return res.json({
      success: true,
      message: "Complaint canceled successfully",
    });
  } catch (err) {
    console.error("Cancel complaint error:", err);

    return res.status(500).json({
      success: false,
      error: "Failed to cancel complaint",
      details: err.message,
    });
  }
});

// =======================
// 4️⃣ Update complaint status (admin)
// =======================
app.patch("/api/complaints/:id/status", requireAuth, requireAdminHierarchy(["admin","subadmin","manager"]), async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ success: false, error: "Unauthorized: no user info" });

    const { id } = req.params;
    const { status } = req.body;

    if (!isUUID(id)) return res.status(400).json({ success: false, error: "Invalid complaint ID" });
    if (!["pending","in_review","resolved","rejected"].includes(status)) return res.status(400).json({ success: false, error: "Invalid status" });

    const { error } = await supabaseAdmin
      .from("complaints")
      .update({ status })
      .eq("id", id);

    if (error) throw error;
    res.json({ success: true, message: "Complaint status updated" });
  } catch (err) {
    console.error("Update complaint status error:", err);
    res.status(500).json({ success: false, error: "Failed to update status", details: err.message });
  }
});

// =======================
// 5️⃣ Admin sends message to complaint
// =======================
app.post("/api/complaints/:id/message/admin", requireAuth, requireAdminHierarchy(["admin","subadmin","manager"]), async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ success: false, error: "Unauthorized: no user info" });

    const { id } = req.params;
    const { message } = req.body;

    if (!isUUID(id)) return res.status(400).json({ success: false, error: "Invalid complaint ID" });
    if (!message) return res.status(400).json({ success: false, error: "Message is required" });

    const { data, error } = await supabaseAdmin
      .from("complaint_messages")
      .insert([{ complaint_id: id, sender_id: req.user.id, message }])
      .select()
      .single();

    if (error) throw error;
    res.json({ success: true, message: "Admin message sent", data });
  } catch (err) {
    console.error("Send admin message error:", err);
    res.status(500).json({ success: false, error: "Failed to send admin message", details: err.message });
  }
});
app.get("/api/complaints/my", requireAuth, async (req, res) => {
  try {
    // Fetch latest complaint
    const { data: complaint, error: complaintError } =
      await supabaseAdmin
        .from("complaints")
        .select("id, message, status, created_at")
        .eq("user_id", req.user.id)
        .in("status", [
          "pending",
          "in_review",
        ])
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

    if (complaintError) throw complaintError;

    // No complaint found
    if (!complaint) {
      return res.json({
        success: true,
        data: null,
      });
    }

    // Fetch complaint messages
    const { data: messages, error: messageError } =
      await supabaseAdmin
        .from("complaint_messages")
        .select("id, sender_id, message, created_at")
        .eq("complaint_id", complaint.id)
        .order("created_at", { ascending: true });

    if (messageError) throw messageError;

    return res.json({
      success: true,
      data: {
        ...complaint,
        complaint_messages: messages || [],
      },
    });
  } catch (err) {
    console.error("Fetch my complaint:", err);

    return res.status(500).json({
      success: false,
      error: err.message || "Failed to fetch complaint",
    });
  }
});
app.get("/api/complaints/allmy", requireAuth, async (req, res) => {
  try {
    // Fetch all user complaints
    const { data: complaints, error: complaintsError } =
      await supabaseAdmin
        .from("complaints")
        .select("id, message, status, created_at")
        .eq("user_id", req.user.id)
        .order("created_at", { ascending: false });

    if (complaintsError) throw complaintsError;

    // No complaints
    if (!complaints || complaints.length === 0) {
      return res.json({
        success: true,
        data: [],
      });
    }

    // Get all complaint IDs
    const complaintIds = complaints.map((c) => c.id);

    // Fetch all messages for all complaints
    const { data: messages, error: messagesError } =
      await supabaseAdmin
        .from("complaint_messages")
        .select("id, complaint_id, sender_id, message, created_at")
        .in("complaint_id", complaintIds)
        .order("created_at", { ascending: true });

    if (messagesError) throw messagesError;

    // Attach messages to complaints
    const complaintsWithMessages = complaints.map((complaint) => ({
      ...complaint,
      complaint_messages:
        messages?.filter(
          (msg) => msg.complaint_id === complaint.id
        ) || [],
    }));

    return res.json({
      success: true,
      data: complaintsWithMessages,
    });
  } catch (err) {
    console.error("Fetch my complaints:", err);

    return res.status(500).json({
      success: false,
      error: err.message || "Failed to fetch complaints",
    });
  }
});
// =======================
// 8️⃣ Admin: Get all complaints
// =======================
app.get("/api/complaints/all", requireAuth, requireAdminHierarchy(["admin", "subadmin", "manager"]), async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("complaints")
      .select(`
        *,
        users(id, email, name),
        complaint_messages(id, sender_id, message, created_at)
      `)
      .order("created_at", { ascending: false });

    if (error) throw error;

    const safeData = (data || []).map(c => ({
      ...c,
      complaint_messages: c.complaint_messages || [],
      users: c.users || { id: null, email: null, name: null },
    }));

    res.json({ success: true, data: safeData });
  } catch (err) {
    res.status(500).json({ success: false, error: "Failed to fetch complaints", details: err.message });
  }
});




// Run cleanup every day at midnight
const CLEANUP_INTERVAL = 24 * 60 * 60 * 1000; // 24 hours

setInterval(async () => {
  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    // Delete complaint messages first
    await supabase
      .from("complaint_messages")
      .delete()
      .in("complaint_id", supabase
        .from("complaints")
        .select("id")
        .eq("status", "resolved")
        .lte("updated_at", sevenDaysAgo)
      );

    // Delete complaints marked resolved > 7 days ago
    const { error } = await supabase
      .from("complaints")
      .delete()
      .eq("status", "resolved")
      .lte("updated_at", sevenDaysAgo);

    if (error) throw error;
    console.log("[Cleanup] Old resolved complaints deleted successfully");
  } catch (err) {
    console.error("[Cleanup] Failed to delete old complaints:", err.message);
  }
}, CLEANUP_INTERVAL);
// ==========================
// POST /api/admin/product/add
// ==========================
app.post(
  "/api/admin/product/add",
  requireAuth,
  requireAdminHierarchy(["admin"]),
  async (req, res) => {
    try {
      if (!req.headers["content-type"]?.includes("multipart/form-data"))
        return res.status(400).json({ success: false, error: "Content-Type must be multipart/form-data" });

      // Multer handler
      const multerHandler = uploadPhysicalProduct.array("images", 10);
      await new Promise((resolve, reject) => {
        multerHandler(req, res, (err) => (err ? reject({ status: 400, msg: err.message }) : resolve()));
      });

      const { product_type, symbol, name, description, price, stock, max_resell_price, returnable } = req.body;

      if (!["digital", "physical"].includes(product_type))
        return res.status(400).json({ success: false, error: "Invalid product_type" });
      if (!symbol) return res.status(400).json({ success: false, error: "Missing symbol" });

      const files = req.files;
      if (!files?.length) return res.status(400).json({ success: false, error: "At least one image is required" });

      const bucket = product_type === "digital" ? "digital_products" : "physical_products";
      const table = product_type === "digital" ? "products" : "physical_products";
      const folder = `products/${symbol}`;

      // Check existing images
      const { data: existingImages = [], error: listError } = await supabaseAdmin.storage.from(bucket).list(folder);
      if (listError) throw listError;
      if ((existingImages?.length || 0) + files.length > 10)
        return res.status(400).json({ success: false, error: "Maximum 10 images per product allowed" });

      const MAX_IMAGE_SIZE = 300 * 1024; // 300 KB
      const uploadedImages = [];

      for (const file of files) {
        let buffer = file.buffer;
        let quality = 90;
        let compressedBuffer = await sharp(buffer).jpeg({ quality }).toBuffer();

        while (compressedBuffer.length > MAX_IMAGE_SIZE && quality > 30) {
          quality -= 5;
          compressedBuffer = await sharp(buffer).jpeg({ quality }).toBuffer();
        }

        if (compressedBuffer.length > MAX_IMAGE_SIZE) {
          quality = 80;
          compressedBuffer = await sharp(buffer)
            .resize(512, 512, { fit: "cover", position: "center" })
            .jpeg({ quality })
            .toBuffer();

          while (compressedBuffer.length > MAX_IMAGE_SIZE && quality > 30) {
            quality -= 5;
            compressedBuffer = await sharp(buffer)
              .resize(512, 512, { fit: "cover", position: "center" })
              .jpeg({ quality })
              .toBuffer();
          }
        }

        if (compressedBuffer.length > MAX_IMAGE_SIZE) {
          return res.status(400).json({
            success: false,
            error: `Cannot compress image ${file.originalname} below ${MAX_IMAGE_SIZE / 1024} KB`,
          });
        }

        const filePath = `${folder}/${Date.now()}_${file.originalname.replace(/\s+/g, "_")}.jpeg`;
        const { error: uploadError } = await supabaseAdmin.storage.from(bucket).upload(filePath, compressedBuffer, {
          upsert: true,
          contentType: "image/jpeg",
        });
        if (uploadError) throw uploadError;

        const publicUrl = supabaseAdmin.storage.from(bucket).getPublicUrl(filePath).data.publicUrl;
        uploadedImages.push({ url: publicUrl, removeKey: filePath });
      }

      // Remove old images if exist
      if (existingImages?.length) {
        const oldPaths = existingImages.map(img => img.name);
        await supabaseAdmin.storage.from(bucket).remove(oldPaths);
      }

      // Insert into DB
      const insertData = {
        symbol,
        name,
        description,
        price: Number(price),
        stock: Number(stock) || 0,
        max_resell_price: max_resell_price ? Number(max_resell_price) : null,
        image_url: uploadedImages[0].url,
        all_images: uploadedImages.map(img => img.url),
      };
      if (product_type === "physical") insertData.returnable = returnable === "true";

      const { data, error: insertError } = await supabaseAdmin.from(table).insert([insertData]).select();
      if (insertError) throw insertError;

      res.json({
        success: true,
        message: `${uploadedImages.length} images added for ${product_type} product`,
        product: data[0], // <- return single object instead of array
        images: uploadedImages,
      });
    } catch (err) {
      console.error("❌ Add product error:", err.stack || err);
      if (err.status) return res.status(err.status).json({ success: false, error: err.msg });
      res.status(500).json({ success: false, error: "Failed to add product", details: err.message });
    }
  }
);

// ==========================
// POST /api/admin/product/manage
// ==========================
app.post(
  "/api/admin/product/manage",
  requireAuth,
  requireAdminHierarchy(["admin"]),
  upload.array("images", 10),
  async (req, res) => {
    try {
      const {
        action,
        product_type,
        symbol,
        name,
        description,
        price,
        stock,
        max_resell_price,
        returnable,
        images_to_delete
      } = req.body;

      if (!action || !product_type || !symbol) {
        return res.status(400).json({ success: false, error: "Missing required fields" });
      }

      const table = product_type === "digital" ? "products" : "physical_products";
      const storageFolder = product_type === "digital" ? "digital_products" : "physical_products";

      /* ===== VIEW ===== */
      if (action === "view") {
        const { data: product, error } = await supabaseAdmin
          .from(table)
          .select("*")
          .eq("symbol", symbol)
          .maybeSingle();

        if (error) throw error;

        return res.json({ success: true, product });
      }

      /* ===== DELETE PRODUCT ===== */
      if (action === "delete_product") {
        const { data: product, error } = await supabaseAdmin
          .from(table)
          .select("all_images")
          .eq("symbol", symbol)
          .single();

        if (error) throw error;

        if (product?.all_images?.length) {
          const paths = product.all_images.map(url => url.split(`/storage/v1/object/public/${storageFolder}/`)[1] || url);
          if (paths.length) await supabaseAdmin.storage.from(storageFolder).remove(paths);
        }

        const { error: deleteErr } = await supabaseAdmin.from(table).delete().eq("symbol", symbol);
        if (deleteErr) throw deleteErr;

        return res.json({ success: true, message: "Product deleted" });
      }

      /* ===== UPDATE PRODUCT ===== */
      if (action === "update") {
        const updateFields = {};

        if (name !== undefined) updateFields.name = name;
        if (description !== undefined) updateFields.description = description;
        if (price !== undefined) updateFields.price = Number(price);
        if (stock !== undefined) updateFields.stock = Number(stock);
        if (max_resell_price !== undefined) updateFields.max_resell_price = Number(max_resell_price);

        // Only set returnable for physical products
        if (returnable !== undefined && product_type === "physical") {
          updateFields.returnable = returnable === "true" || returnable === true;
        }

        // Fetch current images
        const { data: product, error: fetchErr } = await supabaseAdmin
          .from(table)
          .select("all_images")
          .eq("symbol", symbol)
          .single();

        if (fetchErr) throw fetchErr;

        let currentImages = Array.isArray(product.all_images) ? product.all_images : [];

        // Delete selected images
        if (images_to_delete) {
          let deleteList = images_to_delete;
          if (typeof images_to_delete === "string") {
            try {
              deleteList = JSON.parse(images_to_delete);
            } catch (e) {
              return res.status(400).json({ success: false, error: "Invalid images_to_delete format" });
            }
          }
          if (Array.isArray(deleteList) && deleteList.length) {
            const deletePaths = deleteList.map(url => url.split(`/storage/v1/object/public/${storageFolder}/`)[1] || url);
            await supabaseAdmin.storage.from(storageFolder).remove(deletePaths);
            currentImages = currentImages.filter(img => !deleteList.includes(img));
          }
        }

        // Upload new images
        if (req.files?.length) {
          for (const file of req.files) {
            const path = `products/${symbol}/${Date.now()}_${file.originalname.replace(/\s+/g, "_")}.jpeg`;
            const { error: uploadError } = await supabaseAdmin.storage.from(storageFolder).upload(path, file.buffer, { contentType: file.mimetype });
            if (uploadError) throw uploadError;
            const publicUrl = supabaseAdmin.storage.from(storageFolder).getPublicUrl(path).data.publicUrl;
            currentImages.push(publicUrl);
          }
        }

        // Max 10 images
        if (currentImages.length > 10) currentImages = currentImages.slice(0, 10);

        updateFields.all_images = currentImages;
        updateFields.image_url = currentImages[0] || null;

        const { data: updatedData, error: updateErr } = await supabaseAdmin
          .from(table)
          .update(updateFields)
          .eq("symbol", symbol)
          .select();

        if (updateErr) throw updateErr;

        return res.json({
          success: true,
          message: "Product updated successfully",
          product: Array.isArray(updatedData) ? updatedData[0] : updatedData
        });
      }

      return res.status(400).json({ success: false, error: "Invalid action" });
    } catch (err) {
      console.error("❌ Admin manage product error:", err);
      return res.status(500).json({ success: false, error: err.message || "Server error" });
    }
  }
);
// =======================================
// GET TOTAL SELLER PAYOUT SUMMARY (ADMIN)
// =======================================
app.get(
  "/api/admin/seller-payouts/total",
  requireAuth,
  requireAdminHierarchy(["admin"]),
  async (req, res) => {
    try {
      // ==========================================
      // GET ALL SELLER PAYOUTS
      // ==========================================
      const { data: payouts, error } = await supabaseAdmin
        .from("seller_payouts")
        .select("amount, status");

      if (error) {
        return res.status(400).json({
          success: false,
          error: error.message,
        });
      }

      // ==========================================
      // ALREADY WITHDRAWN
      // processed = successfully withdrawn
      // ==========================================
      const totalWithdrawn = (payouts || [])
        .filter((row) => row.status === "processed")
        .reduce(
          (sum, row) => sum + Number(row.amount || 0),
          0
        );

      // ==========================================
      // CURRENTLY WITHDRAWABLE
      // initiated = payout requested / pending
      // ==========================================
      const totalWithdrawable = (payouts || [])
        .filter((row) => row.status === "initiated")
        .reduce(
          (sum, row) => sum + Number(row.amount || 0),
          0
        );

      return res.json({
        success: true,
        total_withdrawable: totalWithdrawable,
        total_withdrawn: totalWithdrawn,
      });

    } catch (err) {
      console.error(
        "[SELLER PAYOUT SUMMARY ERROR]",
        err
      );

      return res.status(500).json({
        success: false,
        error:
          err instanceof Error
            ? err.message
            : "Failed to get payout summary.",
      });
    }
  }
);
app.get(
  "/api/admin/purchase-history",
  requireAuth,
  requireAdminHierarchy(["admin"]),
  async (req, res) => {
    try {
      const {
        page = 1,
        limit = 20,
        seller_id,
        product_type,
        product_id
      } = req.query;

      const from = (page - 1) * limit;
      const to = from + Number(limit) - 1;

      let query = supabaseAdmin
        .from("admin_purchase_history")
        .select(
          `
          id,
          admin_id,
          seller_id,
          product_id,
          product_type,
          listing_id,
          quantity,
          price,
          total_amount,
          transaction_id,
          mrp,
          created_at,
          users:seller_id(
            id,
            name,
            email,
            profile_image_url
          ),
          user_sell_products:listing_id(
            id,
            sell_price,
            quantity,
            status,
            created_at
          )
        `,
          { count: "exact" }
        )
        .order("created_at", { ascending: false })
        .range(from, to);

      if (seller_id) query = query.eq("seller_id", seller_id);
      if (product_type) query = query.eq("product_type", product_type);
      if (product_id) query = query.eq("product_id", product_id);

      const { data, error, count } = await query;

      if (error) {
        return res.status(500).json({
          success: false,
          error: "Failed to fetch admin purchase history",
          details: error.message
        });
      }

      return res.json({
        success: true,
        data: data || [],
        pagination: {
          page: Number(page),
          limit: Number(limit),
          total: count || 0,
          total_pages: Math.ceil((count || 0) / limit)
        }
      });

    } catch (err) {
      return res.status(500).json({
        success: false,
        error: "Server error",
        details: err.message
      });
    }
  }
);
app.get(
  "/api/admin/purchase-history/export-pdf",
  requireAuth,
  requireAdminHierarchy(["admin"]),
  async (req, res) => {
    try {
      const {
        from_date,
        to_date,
        seller_id,
        product_type
      } = req.query;

      // =========================================
      // QUERY
      // =========================================

      let query = supabaseAdmin
        .from("admin_purchase_history")
        .select(`
          id,
          seller_id,
          product_type,
          quantity,
          price,
          total_amount,
          created_at,
          users:seller_id(
            name,
            email
          )
        `)
        .order("created_at", { ascending: false });

      if (seller_id) {
        query = query.eq("seller_id", seller_id);
      }

      if (product_type) {
        query = query.eq("product_type", product_type);
      }

      if (from_date) {
        query = query.gte("created_at", from_date);
      }

      if (to_date) {
        query = query.lte("created_at", to_date);
      }

      const { data, error } = await query;

      if (error) {
        return res.status(500).json({
          success: false,
          error: "Failed to generate PDF",
          details: error.message
        });
      }

      // =========================================
      // PDF GENERATION
      // =========================================

      const doc = new PDFDocument({
        margin: 30,
        size: "A4"
      });

      res.setHeader("Content-Type", "application/pdf");

      res.setHeader(
        "Content-Disposition",
        "attachment; filename=admin-purchase-history.pdf"
      );

      doc.pipe(res);

      // =========================================
      // TITLE
      // =========================================

      doc
        .fontSize(18)
        .text("Admin Purchase History Report", {
          align: "center"
        });

      doc.moveDown();

      doc
        .fontSize(10)
        .text(
          `From: ${from_date || "ALL"} | To: ${to_date || "ALL"}`
        );

      doc.moveDown();

      // =========================================
      // HEADER
      // =========================================

      doc
        .fontSize(11)
        .text(
          "Date | Seller | Product Type | Qty | Price | Total"
        );

      doc.moveDown(0.5);

      let total = 0;

      // =========================================
      // ROWS
      // =========================================

      for (const item of data || []) {
        total += Number(item.total_amount || 0);

        const line =
          `${new Date(item.created_at).toLocaleString()} | ` +
          `${item.users?.name || "Unknown"} | ` +
          `${item.product_type} | ` +
          `${item.quantity} | ` +
          `Rs. ${item.price} | ` +
          `Rs. ${item.total_amount}`;

        doc.fontSize(10).text(line);

        // Auto new page
        if (doc.y > 750) {
          doc.addPage();
        }
      }

      // =========================================
      // TOTAL
      // =========================================

      doc.moveDown();

      doc
        .fontSize(13)
        .text(`TOTAL: Rs. ${total}`, {
          align: "right"
        });

      doc.end();

    } catch (err) {
      console.error(
        "[EXPORT PURCHASE PDF ERROR]",
        err?.message || err
      );

      return res.status(500).json({
        success: false,
        error: "PDF generation failed",
        details: err?.message || err
      });
    }
  }
);
app.post(
  "/api/admin/purchase-products",
  requireAuth,
  requireAdminHierarchy(["admin"]),
  async (req, res) => {
    try {
      const {
        total_amount,
        product_type,
        purchase_mode = "normal" // normal / over_mrp
      } = req.body;

      // =====================================================
      // VALIDATIONS
      // =====================================================

      if (
        !total_amount ||
        isNaN(total_amount) ||
        Number(total_amount) <= 0
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid total_amount"
        });
      }

      if (!["digital", "physical"].includes(product_type)) {
        return res.status(400).json({
          success: false,
          error: "Invalid product_type"
        });
      }

      if (!["normal", "over_mrp"].includes(purchase_mode)) {
        return res.status(400).json({
          success: false,
          error: "Invalid purchase_mode"
        });
      }

      // =====================================================
      // CALL RPC
      // =====================================================

      const { data, error } = await supabaseAdmin.rpc(
        "admin_purchase_user_listed_products_random",
        {
          p_total_amount: Number(total_amount),
          p_product_type: product_type,
          p_purchase_mode: purchase_mode
        }
      );

      // =====================================================
      // RPC ERROR
      // =====================================================

      if (error) {
        console.error("❌ RPC ERROR:", error);

        return res.status(500).json({
          success: false,
          error: "Failed to execute admin purchase",
          details: error.message
        });
      }

      // =====================================================
      // EMPTY RESPONSE
      // =====================================================

      if (!data || data.length === 0) {
        return res.status(500).json({
          success: false,
          error: "No response from purchase function"
        });
      }

      const result = data[0];

      // =====================================================
      // RESPONSE
      // =====================================================

      return res.json({
        success: true,

        message:
          purchase_mode === "over_mrp"
            ? `Admin OVER-MRP purchase executed for ${product_type}`
            : `Admin normal purchase executed for ${product_type}`,

        mode: purchase_mode,

        product_type,

        total_budget: Number(total_amount),

        remaining_amount: Number(result.remaining_amount || 0),

        total_spent: Number(result.total_spent || 0),

        total_products_purchased:
          Number(result.total_products_purchased || 0),

        remaining_products_count:
          Number(result.remaining_products_count || 0),

        reason: result.reason || null,

        purchases: result.purchases || []
      });

    } catch (err) {

      console.error(
        "❌ Purchase products error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: "Failed to execute admin purchase",
        details: err.message
      });

    }
  }
);



// GET /api/products/physical
app.get('/api/products/physical', async (req, res) => {
  try {
    // Use your Supabase anon key (RLS enforced)
    const { data, error } = await supabase
      .from('physical_products')
      .select(`
        id,
        symbol,
        name,
        description,
        price,
        max_resell_price,
        returnable,
        stock,
        image_url,
        all_images
      `)
      .eq('is_active', true)
      .order('created_at', { ascending: false });

    if (error) throw error;

    // Map each product to ensure frontend can access images array
    const products = (data || []).map(p => {
      let images = [];
      if (p.all_images && Array.isArray(p.all_images)) images = p.all_images;
      if (p.image_url) images = [p.image_url, ...images];
      return Object.assign({}, p, { images });
    });

    res.json({ success: true, products });

  } catch (err) {
    console.error('❌ Fetch physical products error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch products' });
  }
});



// ============================
// GET /purchases - logged-in user's successful purchases
// ============================
app.get("/purchases", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;

    // Fetch user's purchases
    const { data, error } = await supabase
      .from("purchases")
      .select(`
        id,
        quantity,
        price,
        total_amount,
        status,
        source,
        created_at,
        digital_product_id (
          id,
          name,
          image_url,
          symbol,
          max_resell_price
        ),
        physical_product_id (
          id,
          name,
          image_url,
          symbol,
          max_resell_price,
          returnable
        )
      `)
      .eq("user_id", user_id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    const purchases = data
      .map((p) => {
        if (p.digital_product_id) {
          return {
            id: p.id, 
            type: "digital",
            product_id: p.digital_product_id.id,
            name: p.digital_product_id.name,
            image: p.digital_product_id.image_url,
            symbol: p.digital_product_id.symbol, // ✅ include symbol
            max_resell_price: p.digital_product_id.max_resell_price,
            quantity: p.quantity,
            price: p.price,
            total_amount: p.total_amount,
            status: p.status,
            source: p.source,  
            created_at: p.created_at,
          };
        } else if (p.physical_product_id) {
          return {
            id: p.id, 
            type: "physical",
            product_id: p.physical_product_id.id,
            name: p.physical_product_id.name,
            image: p.physical_product_id.image_url,
            symbol: p.physical_product_id.symbol, // ✅ include symbol
            max_resell_price: p.physical_product_id.max_resell_price,
            returnable: p.physical_product_id.returnable,
            quantity: p.quantity,
            price: p.price,
            total_amount: p.total_amount,
            status: p.status,
            source: p.source,  
            created_at: p.created_at,
          };
        }
        return null;
      })
      .filter(Boolean);

    return res.json({ purchases });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to fetch purchases" });
  }
});
// GET /purchases/:purchase_id - fetch single purchase with full product details
app.get("/purchases/:purchase_id", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;
    const { purchase_id } = req.params;

    // Fetch purchase with product info
    const { data, error } = await supabase
      .from("purchases")
      .select(`
        id,
        quantity,
        price,
        total_amount,
        status,
        source,
        created_at,
        digital_product_id (
          id,
          name,
          symbol,
          image_url,
          all_images,
          max_resell_price,
          description
        ),
        physical_product_id (
          id,
          name,
          symbol,
          image_url,
          all_images,
          max_resell_price,
          description,
          returnable
        )
      `)
      .eq("user_id", user_id)
      .eq("id", purchase_id)
      .single();

    if (error || !data) return res.status(404).json({ error: "Purchase not found" });

    // Map product data
    let product;
    if (data.digital_product_id) {
      product = {
        type: "digital",
        id: data.digital_product_id.id,
        name: data.digital_product_id.name,
        symbol: data.digital_product_id.symbol,
        main_image: data.digital_product_id.image_url,
        all_images: data.digital_product_id.all_images || [],
        max_resell_price: data.digital_product_id.max_resell_price,
        description: data.digital_product_id.description,
      };
    } else if (data.physical_product_id) {
      product = {
        type: "physical",
        id: data.physical_product_id.id,
        name: data.physical_product_id.name,
        symbol: data.physical_product_id.symbol,
        main_image: data.physical_product_id.image_url,
        all_images: data.physical_product_id.all_images || [],
        max_resell_price: data.physical_product_id.max_resell_price,
        returnable: data.physical_product_id.returnable,
        description: data.physical_product_id.description,
      };
    } else {
      return res.status(404).json({ error: "No product found for this purchase" });
    }

    return res.json({
      purchase_id: data.id,
      quantity: data.quantity,
      price: data.price,
      total_amount: data.total_amount,
      status: data.status,
      source: data.source,
      created_at: data.created_at,
      product,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to fetch purchase" });
  }
});

// =======================================
// ADMIN - CREATE VOTING QUESTION
// =======================================
// =======================================
// ADMIN - CREATE VOTING QUESTION
// =======================================

app.post(
  "/api/admin/create-voting-question",
  requireAuth,
  requireAdminHierarchy(["admin"]),
  async (req, res) => {

    try {

      const adminId = req.user.id;


      const {
        digital_product_symbol,

        title,
        description,
        options,

        reward_company,
        reward_title,
        reward_type,
        reward_code,
        reward_claim_expiry,

        starts_at,
        ends_at

      } = req.body;



      // -------------------------
      // Validation
      // -------------------------

      if (!digital_product_symbol?.trim()) {
        return res.status(400).json({
          error: "digital_product_symbol is required"
        });
      }


      if (!title?.trim()) {
        return res.status(400).json({
          error: "Title is required"
        });
      }


      if (!Array.isArray(options) || options.length < 2) {
        return res.status(400).json({
          error: "Minimum 2 options required"
        });
      }


      if (!starts_at) {
        return res.status(400).json({
          error: "starts_at is required"
        });
      }


      if (!ends_at) {
        return res.status(400).json({
          error: "ends_at is required"
        });
      }



      const startTime = new Date(starts_at);
      const endTime = new Date(ends_at);



      if (isNaN(startTime.getTime())) {
        return res.status(400).json({
          error: "Invalid starts_at"
        });
      }


      if (isNaN(endTime.getTime())) {
        return res.status(400).json({
          error: "Invalid ends_at"
        });
      }


      if (startTime >= endTime) {
        return res.status(400).json({
          error: "starts_at must be before ends_at"
        });
      }


      if (endTime <= new Date()) {
        return res.status(400).json({
          error: "ends_at must be in future"
        });
      }



      // -------------------------
      // Find Product By Symbol
      // -------------------------

      const symbol =
        digital_product_symbol
          .trim()
          .toUpperCase();



      const {
        data: product,
        error: productError

      } = await supabaseAdmin

        .from("products")

        .select("id, symbol")

        .eq("symbol", symbol)

        .single();



      if (productError || !product) {

        return res.status(404).json({
          error: `Product "${symbol}" not found`
        });

      }



      // -------------------------
      // Create Voting Question
      // -------------------------

      const {
        data,
        error

      } = await supabaseAdmin

        .from("voting_questions")

        .insert({

          digital_product_id:
            product.id,


          created_by:
            adminId,


          title:
            title.trim(),


          description:
            description?.trim() || null,


          options,


          reward_company:
            reward_company || null,


          reward_title:
            reward_title || null,


          reward_type:
            reward_type || null,


          reward_code:
            reward_code || null,


          reward_claim_expiry:
            reward_claim_expiry || null,


          starts_at:
            startTime.toISOString(),


          ends_at:
            endTime.toISOString(),


          status:
            "scheduled"

        })

        .select()

        .single();



      if (error) {

        return res.status(400).json({
          error: error.message
        });

      }



      return res.status(201).json({

        success: true,

        message:
          "Voting question created successfully.",

        question: data

      });



    } catch (err) {

      console.error(
        "CREATE VOTING QUESTION ERROR:",
        err
      );


      return res.status(500).json({

        error:
          err.message

      });

    }

  }
);
// =======================================
// GET VOTING QUESTIONS
// =======================================
// =======================================
// GET VOTING QUESTIONS
// =======================================
app.get(
  "/api/voting/questions",
  requireAuth,
  async (req, res) => {
    try {

      const userId = req.user.id;

      // =====================================
      // Get all voting questions
      // =====================================

      const { data, error } = await supabaseAdmin
        .from("voting_questions")
        .select(`
          id,
          digital_product_id,
          title,
          description,
          options,
          starts_at,
          ends_at,
          status,
          winning_options,
          total_voters,
          total_power,
          created_at,

          digital_product:digital_product_id (
            id,
            name,
            symbol,
            image_url,
            all_images,
            price,
            description
          )
        `)
        .neq(
          "status",
          "scheduled"
        )
        .order("created_at", {
          ascending: false
        });

      if (error) {
        return res.status(400).json({
          error: error.message
        });
      }

      // =====================================
      // Format response by status
      // =====================================

      const questions = await Promise.all(
        (data || []).map(async q => {

          // =====================================
          // Get user's purchased quantity
          // =====================================

          const { data: purchases, error: purchaseError } =
            await supabaseAdmin
              .from("purchases")
              .select("quantity")
              .eq("user_id", userId)
              .eq(
                "digital_product_id",
                q.digital_product_id
              )
              .eq("status", "purchased");

          if (purchaseError) {
            throw new Error(purchaseError.message);
          }

          const ownedPower = (purchases || []).reduce(
            (sum, item) =>
              sum + Number(item.quantity || 0),
            0
          );

          // =====================================
          // Get user's vote
          // =====================================

          const { data: userVote, error: voteError } =
            await supabaseAdmin
              .from("voting_answers")
              .select("used_power")
              .eq("question_id", q.id)
              .eq("user_id", userId)
              .maybeSingle();

          if (voteError) {
            throw new Error(voteError.message);
          }

          const usedPower =
            Number(userVote?.used_power || 0);

          const remainingPower = Math.max(
            0,
            ownedPower - usedPower
          );

          // =====================================
          // Base response
          // =====================================

          const base = {
            id:
              q.id,

            digital_product_id:
              q.digital_product_id,

            digital_product:
              q.digital_product,

            title:
              q.title,

            description:
              q.description,

            status:
              q.status,

            created_at:
              q.created_at
          };

          // =====================================
          // ACTIVE / VOTE COUNT
          // =====================================

          if (
            q.status === "active" ||
            q.status === "vote_count"
          ) {
            return {
              ...base,

              options:
                q.options,

              starts_at:
                q.starts_at,

              ends_at:
                q.ends_at,

              time_limit_seconds:
                Math.max(
                  0,
                  Math.floor(
                    (
                      new Date(q.ends_at).getTime()
                      -
                      Date.now()
                    ) / 1000
                  )
                ),

              owned_power:
                ownedPower,

              used_power:
                usedPower,

              remaining_power:
                remainingPower
            };
          }

          // =====================================
          // COMPLETE
          // =====================================

          if (q.status === "completed") {
            return {
              ...base,

              winning_options:
                q.winning_options,

              total_power:
                Number(q.total_power || 0),

              reward_message:
                "Your reward is in reward inventory"
            };
          }

          // =====================================
          // SCHEDULED / OTHER STATUS
          // =====================================

          return {
            ...base
          };
        })
      );

      // =====================================
      // Response
      // =====================================

      return res.json({
        success: true,
        total: questions.length,
        questions
      });

    } catch (err) {

      console.error(
        "GET /api/voting/questions ERROR:",
        err
      );

      return res.status(500).json({
        error: err.message
      });
    }
  }
);
// =======================================
// USER VOTE
// =======================================

app.post(
  "/api/voting/:questionId/vote",
  requireAuth,
  async (req, res) => {

    try {

      const userId = req.user.id;
      const questionId = req.params.questionId;


      const {
        selected_option,
        used_power
      } = req.body;



      // ----------------------------
      // Validate input
      // ----------------------------

      if (
        selected_option === undefined ||
        selected_option === null
      ) {
        return res.status(400).json({
          error: "selected_option is required"
        });
      }


      if (
        !used_power ||
        Number(used_power) <= 0
      ) {
        return res.status(400).json({
          error: "Invalid voting power"
        });
      }



      // ----------------------------
      // Get question
      // ----------------------------

      const {
        data: question,
        error: questionError
      } = await supabaseAdmin
        .from("voting_questions")
        .select("*")
        .eq("id", questionId)
        .maybeSingle();



      if (questionError) {
        return res.status(400).json({
          error: questionError.message
        });
      }



      if (!question) {
        return res.status(404).json({
          error: "Question not found"
        });
      }



      // ----------------------------
      // Check voting status
      // ----------------------------

      if (question.status !== "active") {

        return res.status(400).json({
          error: "Voting is not active",
          status: question.status
        });

      }



      if (question.winning_options !== null) {

        return res.status(400).json({
          error: "Voting already completed"
        });

      }




      // ----------------------------
      // Validate option
      // ----------------------------

      if (
        selected_option < 1 ||
        selected_option > question.options.length
      ) {

        return res.status(400).json({
          error: "Invalid option selected"
        });

      }




      // ----------------------------
      // Get user ownership
      // ----------------------------

      const {
        data: purchases,
        error: purchaseError
      } = await supabaseAdmin
        .from("purchases")
        .select("quantity")
        .eq("user_id", userId)
        .eq(
          "digital_product_id",
          question.digital_product_id
        )
        .eq(
          "status",
          "purchased"
        );



      if (purchaseError) {

        return res.status(400).json({
          error: purchaseError.message
        });

      }



      const ownedPower =
        (purchases || []).reduce(
          (sum, item) =>
            sum + Number(item.quantity),
          0
        );



      if (ownedPower <= 0) {

        return res.status(400).json({
          error: "You do not own this product."
        });

      }





      // ----------------------------
      // Existing vote
      // ----------------------------

      const {
        data: existingVote,
        error: existingError
      } = await supabaseAdmin
        .from("voting_answers")
        .select("*")
        .eq(
          "question_id",
          questionId
        )
        .eq(
          "user_id",
          userId
        )
        .maybeSingle();



      if (existingError) {

        return res.status(400).json({
          error: existingError.message
        });

      }



      const alreadyUsed =
        existingVote
          ? Number(existingVote.used_power)
          : 0;



      const remainingPower =
        ownedPower - alreadyUsed;



      if (
        Number(used_power) > remainingPower
      ) {

        return res.status(400).json({
          error:
            `You only have ${remainingPower} voting power remaining.`
        });

      }



      let isFirstVote = false;



      // ----------------------------
      // Insert vote
      // ----------------------------

      if (!existingVote) {


        isFirstVote = true;


        const {
          error: insertError
        } = await supabaseAdmin
          .from("voting_answers")
          .insert({

            question_id: questionId,
            user_id: userId,
            selected_option,
            used_power

          });



        if (insertError) {

          return res.status(400).json({
            error: insertError.message
          });

        }



      } else {


        // cannot change option

        if (
          existingVote.selected_option !== selected_option
        ) {

          return res.status(400).json({
            error:
              "You cannot change your selected option."
          });

        }



        const newPower =
          Number(existingVote.used_power)
          +
          Number(used_power);



        const {
          error:updateError
        } = await supabaseAdmin
          .from("voting_answers")
          .update({

            used_power:newPower

          })
          .eq(
            "id",
            existingVote.id
          );



        if(updateError){

          return res.status(400).json({
            error:updateError.message
          });

        }

      }





      
     // ----------------------------
// Update question totals
// ----------------------------

const {
  error: rpcError
} = await supabaseAdmin.rpc(
  "increase_voting_stats",
  {
    p_question_id: questionId,
    p_power: Number(used_power),
    p_is_first_vote: isFirstVote
  }
);


if (rpcError) {

  return res.status(400).json({
    error: rpcError.message
  });

}



// ----------------------------
// Get final user used vote power
// ----------------------------

const {
  data: finalVote,
  error: finalVoteError
} = await supabaseAdmin
  .from("voting_answers")
  .select("used_power")
  .eq("question_id", questionId)
  .eq("user_id", userId)
  .single();


if (finalVoteError) {

  return res.status(400).json({
    error: finalVoteError.message
  });

}


const totalUsedVotePower = Number(finalVote.used_power);



return res.json({

  success: true,

  message:
    "Vote submitted successfully.",

  owned_power: ownedPower,

  total_used_vote_power: totalUsedVotePower,

  remaining_power:
    ownedPower - totalUsedVotePower

});



    } catch(err){

      return res.status(500).json({

        error:err.message

      });

    }

  }
);
// =======================================
// VOTING CRON JOB (EVERY 5 MINUTES)
// =======================================

cron.schedule("*/5 * * * *", async () => {

  try {


    // ---------------------------------------
    // Update voting statuses
    // ---------------------------------------

    const {
      error: statusError
    } = await supabaseAdmin
      .rpc("update_all_voting_status");


    if (statusError) {
      return;
    }



    // ---------------------------------------
    // Check vote count questions
    // ---------------------------------------

    const {
      data: voteCountQuestions,
      error: voteError
    } = await supabaseAdmin
      .from("voting_questions")
      .select("id")
      .eq("status", "vote count")
      .is("winning_options", null);



    if (voteError) {
      return;
    }



    // ---------------------------------------
    // Calculate winners
    // ---------------------------------------

    if (
      voteCountQuestions &&
      voteCountQuestions.length > 0
    ) {

      const {
        error: calculateError
      } = await supabaseAdmin
        .rpc(
          "calculate_all_voting_winners"
        );


      if (calculateError) {
        return;
      }

    }



    // ---------------------------------------
    // Expire rewards
    // ---------------------------------------

    const {
      error: rewardError
    } = await supabaseAdmin
      .from("user_rewards")
      .update({
        status: "expired"
      })
      .eq(
        "status",
        "active"
      )
      .lte(
        "expires_at",
        new Date().toISOString()
      );


    if (rewardError) {
      return;
    }



  } catch (err) {

    return;

  }

});

// =======================================
// GET VOTING RESULT
// =======================================

app.get(
  "/api/voting/:questionId/result",
  requireAuth,
  async (req, res) => {

    try {

      const userId = req.user.id;
      const questionId = req.params.questionId;


      // -----------------------------------
      // Get Question
      // -----------------------------------

      const {
        data: question,
        error: questionError
      } = await supabaseAdmin
        .from("voting_questions")
        .select(`
          id,
          title,
          description,
          options,
          reward_title,
          reward_type,
          reward_company,
          reward_code,
          reward_claim_expiry,
          ends_at,
          status,
          winning_options,
          total_voters,
          total_power,
          created_at
        `)
        .eq("id", questionId)
        .single();



      if (questionError || !question) {

        return res.status(404).json({
          error: "Question not found"
        });

      }



      // -----------------------------------
      // Result only after completed
      // -----------------------------------

      if (question.status !== "completed") {

        return res.status(400).json({
          error: "Voting result is not available yet.",
          status: question.status
        });

      }



      // -----------------------------------
      // Get All Votes
      // -----------------------------------

      const {
        data: votes,
        error: votesError
      } = await supabaseAdmin
        .from("voting_answers")
        .select(`
          selected_option,
          used_power
        `)
        .eq(
          "question_id",
          questionId
        );



      if (votesError) {

        return res.status(400).json({
          error: votesError.message
        });

      }
      // -----------------------------------
      // Calculate Option Result
      // -----------------------------------

      const results = {};



      question.options.forEach(
        (option, index) => {

          results[index + 1] = {

            option: option,

            power: 0

          };

        }
      );



      (votes || []).forEach(vote => {


        if (results[vote.selected_option]) {
          results[vote.selected_option].power +=
            Number(vote.used_power);
        }
      });

      // -----------------------------------
      // Check Current User Result
      // -----------------------------------

      const {
        data: userVote,
        error: userVoteError
      } = await supabaseAdmin
        .from("voting_answers")
        .select(`
          selected_option
        `)
        .eq(
          "question_id",
          questionId
        )
        .eq(
          "user_id",
          userId
        )
        .maybeSingle();



      if (userVoteError) {

        return res.status(400).json({
          error: userVoteError.message
        });

      }



      let userResult = {

        winner: false,

        message: "You did not win"

      };



      if (

        userVote &&

        question.winning_options &&

        question.winning_options.includes(
          userVote.selected_option
        )

      ) {


        if (question.reward_code) {


          userResult = {

            winner: true,

            message:
              "Your reward is in reward inventory"

          };


        } else {


          userResult = {

            winner: true,

            message:
              "You are a winner"

          };


        }


      }


      // -----------------------------------
      // Response
      // -----------------------------------

      return res.json({

  success: true,


  question: {

    id: question.id,

    title: question.title,

    description: question.description,

    options: question.options,

    ends_at: question.ends_at,

    created_at: question.created_at,

    status: question.status

  },


  total_voters:
    Number(question.total_voters || 0),


  total_power:
    Number(question.total_power || 0),


  winning_options:
    question.winning_options,


  user_result:
    userResult,


  ...(userResult.winner && {

    reward: {

      reward_company:
        question.reward_company,

      reward_title:
        question.reward_title,

      reward_type:
        question.reward_type,

      reward_code:
        question.reward_code,

      reward_claim_expiry:
        question.reward_claim_expiry

    }

  }),


  results


});



    } catch (err) {
   return res.status(500).json({

        error: err.message

      });


    }

  }
);
// =======================================
// MY REWARDS
// =======================================
/* ======================================
   MY REWARDS
====================================== */

app.get(
  "/api/my-rewards",
  requireAuth,
  async (req, res) => {

    try {

      // =====================================
      // USER
      // =====================================

      const userId = req.user.id;

      console.log(
        "🎁 MY REWARDS USER ID:",
        userId
      );


      // =====================================
      // GET REWARDS
      // =====================================

      const {
        data,
        error
      } = await supabaseAdmin
        .from("user_rewards")
        .select(`
          id,
          user_id,
          question_id,
          reward_company,
          reward_title,
          reward_type,
          reward_code,
          expires_at,
          status,
          created_at,

          question_id (
            id,
            title,

            digital_product_id (
              id,
              name,
              symbol,
              image_url,
              all_images,
              price,
              description
            )
          )
        `)
        .eq(
          "user_id",
          userId
        )
        .order(
          "created_at",
          {
            ascending: false
          }
        );


      // =====================================
      // SUPABASE ERROR
      // =====================================

      if (error) {

        console.error(
          "❌ MY REWARDS SUPABASE ERROR:",
          error
        );

        return res.status(400).json({
          error: error.message
        });

      }


      console.log(
        "🎁 MY REWARDS RAW DATA:",
        data
      );


      // =====================================
      // FORMAT REWARDS
      // =====================================

      const rewards =
        (data || []).map(
          (reward) => {

            // ---------------------------------
            // QUESTION
            // ---------------------------------

            const question =
              reward.question_id;


            // ---------------------------------
            // PRODUCT
            // ---------------------------------

            const product =
              question?.digital_product_id;


            // ---------------------------------
            // CHECK EXPIRY
            // ---------------------------------

            const isExpired =
              reward.expires_at
                ? new Date(
                    reward.expires_at
                  ).getTime() <= Date.now()
                : false;


            // ---------------------------------
            // STATUS
            // ---------------------------------

            const finalStatus =
              isExpired &&
              reward.status === "active"
                ? "expired"
                : reward.status;


            // ---------------------------------
            // RETURN
            // ---------------------------------

            return {

              id:
                reward.id,

              question_id:
                question?.id ||
                reward.question_id,

              reward_company:
                reward.reward_company,

              reward_title:
                reward.reward_title,

              reward_type:
                reward.reward_type,

              reward_code:
                finalStatus === "expired"
                  ? "EXPIRED"
                  : reward.reward_code,

              expires_at:
                reward.expires_at,

              status:
                finalStatus,

              created_at:
                reward.created_at,


              // =================================
              // PRODUCT
              // =================================

              product:
                product
                  ? {

                      id:
                        product.id,

                      name:
                        product.name,

                      symbol:
                        product.symbol,

                      image_url:
                        product.image_url,

                      all_images:
                        product.all_images || [],

                      price:
                        product.price,

                      description:
                        product.description

                    }
                  : null

            };

          }
        );


      // =====================================
      // RESPONSE
      // =====================================

      return res.json({

        success: true,

        total:
          rewards.length,

        rewards

      });


    } catch (err) {

      console.error(
        "❌ MY REWARDS SERVER ERROR:",
        err
      );

      return res.status(500).json({

        error:
          err.message ||
          "Failed to fetch rewards"

      });

    }

  }
);

app.get("/download-product/:purchaseId", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { purchaseId } = req.params;

    const { data: purchase, error } = await supabase
      .from("purchases")
      .select("*")
      .eq("id", purchaseId)
      .single();

    if (error || !purchase) {
      return res.status(404).json({ error: "Purchase not found" });
    }

    if (purchase.user_id !== userId) {
      return res.status(403).json({ error: "Not your purchase" });
    }

    if (purchase.status !== "purchased") {
      return res.status(403).json({ error: "Invalid status" });
    }

    const productId =
      purchase.digital_product_id || purchase.physical_product_id;

    if (!productId) {
      return res.status(400).json({ error: "No product linked" });
    }

    const table = purchase.digital_product_id
      ? "products"
      : "physical_products";

    const { data: product } = await supabase
      .from(table)
      .select("description, image_url, all_images")
      .eq("id", productId)
      .single();

    if (!product) {
      return res.status(404).json({ error: "Product not found" });
    }

    // IMPORTANT FIX: handle both formats
    const images = (product.all_images || []).map((img) => {
      if (!img) return null;

      // already full URL
      if (img.startsWith("http")) return img;

      // fallback
      return `${process.env.SUPABASE_URL}/storage/v1/object/public/digital_products/products/${productId}/${img}`;
    }).filter(Boolean);

    return res.json({
      description: product.description || "",
      image_url: product.image_url || null,
      images,
    });

  } catch (err) {
    console.error("DOWNLOAD ERROR:", err);
    return res.status(500).json({ error: "Download failed" });
  }
});
// POST /buy - initiate purchase
// =======================
app.post("/buy", requireAuth, async (req, res) => {
  const user_id = req.user.id;
  const supabaseUser = getUserClient(req.headers.authorization);
  const { items } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({
      success: false,
      message: "Cart is empty",
    });
  }

  try {
    let finalAddress = null;
    const cleanedItems = [];

    // ==========================================
    // VALIDATE + NORMALIZE ITEMS
    // ==========================================
    for (const item of items) {
      let {
        product_id = null,
        symbol = null,
        product_type,
        quantity,
        sell_id = null,
        buyer_address = null,
      } = item;

      if ((!product_id && !symbol) || !product_type || !quantity || quantity <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid product data",
        });
      }

      if (!["digital", "physical"].includes(product_type)) {
        return res.status(400).json({
          success: false,
          message: "Invalid product type",
        });
      }

      // Support old frontend (symbol)
      if (!product_id && symbol) {
        const table =
          product_type === "digital"
            ? "products"
            : "physical_products";

        const { data: product } = await supabaseAdmin
          .from(table)
          .select("id")
          .eq("symbol", symbol)
          .eq("is_active", true)
          .maybeSingle();

        if (!product) {
          return res.status(404).json({
            success: false,
            message: `Product not found: ${symbol}`,
          });
        }

        product_id = product.id;
      }

      if (product_type === "physical" && buyer_address) {
        finalAddress = buyer_address;
      }

      cleanedItems.push({
        product_id,
        product_type,
        quantity: Number(quantity),
        sell_id,
      });
    }

    // ==========================================
    // PHYSICAL ADDRESS CHECK
    // ==========================================
    const hasPhysical = cleanedItems.some(
      (i) => i.product_type === "physical"
    );

    if (hasPhysical && !finalAddress) {
      const { data: lastOrder } = await supabaseAdmin
        .from("physical_orders")
        .select("buyer_delivery_address")
        .eq("buyer_id", user_id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (lastOrder?.buyer_delivery_address) {
        finalAddress = lastOrder.buyer_delivery_address;
      } else {
        return res.status(400).json({
          success: false,
          message: "Delivery address required",
        });
      }
    }
    // ==========================================
    // RPC
    // ==========================================
    const { data: checkoutData, error: rpcError } =
      await supabaseUser.rpc("pre_checkout_product", {
        p_buyer_id: user_id,
        p_items: cleanedItems,
      });

    if (rpcError || !checkoutData?.length) {
      return res.status(400).json({
        success: false,
        message: rpcError?.message || "Checkout failed",
      });
    }

    const checkout = checkoutData[0];
    const checkoutId = checkout.checkout_id;
    const totalAmount = Number(checkout.total_amount || 0);
    const mergedItems = checkout.items || [];

    if (!checkoutId) {
      return res.status(500).json({
        success: false,
        message: "Checkout session missing",
      });
    }

    const amountInPaise = Math.round(totalAmount * 100);

    if (amountInPaise < 100) {
      return res.status(400).json({
        success: false,
        message: "Minimum amount is ₹1",
      });
    }

    // ==========================================
    // RAZORPAY
    // ==========================================
    const order = await razorpay.orders.create({
      amount: amountInPaise,
      currency: "INR",
      receipt: `ord_${user_id.slice(0, 8)}_${Date.now()}`,
      notes: {
        user_id,
        checkout_id: checkoutId,
        type: "cart_purchase",
      },
    });

    // ==========================================
    // SAVE PAYMENT
    // ==========================================
    const { error: insertError } = await supabaseAdmin
      .from("razorpay_payments")
      .insert({
        user_id,
        checkout_id: checkoutId,
        razorpay_order_id: order.id,
        amount: totalAmount,
        currency: "INR",
        status: "created",
        items: mergedItems,
        buyer_address: finalAddress,
        raw_event: {},
      });

    if (insertError) {
      return res.status(500).json({
        success: false,
        message: "Failed to save payment",
      });
    }

    return res.json({
      success: true,
      message: "Cart order created. Complete payment.",
      checkout_id: checkoutId,
      total_amount: totalAmount,
      items: mergedItems,
      order: {
        id: order.id,
        amount: order.amount,
        display_amount: order.amount / 100,
        currency: order.currency,
      },
      key_id: process.env.RAZORPAY_KEY_ID,
    });

  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err?.message || "Something went wrong",
    });
  }
});
// runs every 1 minute
cron.schedule("0 * * * *", async () => {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  // DELETE OLD NON-PAID PAYMENTS
  await supabaseAdmin
    .from("razorpay_payments")
    .delete()
    .neq("status", "paid")
    .lt("created_at", cutoff);

  // DELETE OLD CHECKOUTS
  await supabaseAdmin
    .from("checkout_sessions")
    .delete()
    .neq("status", "paid")
    .lt("created_at", cutoff);
});
// POST /resell/list
// POST /resell/list
app.post("/resell/list", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;
    const { purchase_id, quantity, sell_price, pickup_address } = req.body;

    // ----------------------------
    // 0️⃣ Validate required fields
    // ----------------------------
    if (!purchase_id || !quantity || !sell_price) {
      throw new Error("Missing required fields");
    }

    if (quantity <= 0 || sell_price <= 0) {
      throw new Error("Quantity and sell price must be greater than 0");
    }

    // ----------------------------
    // 1️⃣ Fetch purchase details
    // ----------------------------
    const { data: purchaseData, error: purchaseError } = await supabase
      .from("purchases")
      .select("*")
      .eq("id", purchase_id)
      .eq("user_id", user_id)
      .maybeSingle();

    if (purchaseError) throw purchaseError;
    if (!purchaseData) throw new Error("Purchase not found");

    const product_type = purchaseData.digital_product_id ? "digital" : "physical";
    const product_id = purchaseData.digital_product_id || purchaseData.physical_product_id;

    // ----------------------------
    // 2️⃣ Resolve pickup address for physical products
    // ----------------------------
    let finalPickupAddress = pickup_address;

    if (product_type === "physical") {
      if (!finalPickupAddress || finalPickupAddress.trim() === "") {
        // Fetch the most recent pickup address used by this seller for this product
        const { data: lastListing } = await supabase
          .from("user_sell_products")
          .select("seller_pickup_address")
          .eq("seller_id", user_id)
          .eq("physical_product_id", product_id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (lastListing && lastListing.seller_pickup_address) {
          finalPickupAddress = lastListing.seller_pickup_address;
        } else {
          throw new Error("Pickup address is required for physical products");
        }
      }
    }

    // ----------------------------
    // 3️⃣ Call SQL function to list product for resell
    // ----------------------------
    const { data, error } = await supabaseAdmin.rpc("list_product_for_resell", {
      p_user_id: user_id,
      p_product_type: product_type,
      p_purchase_id: purchase_id, // ✅ correct
      p_quantity: quantity,
      p_sell_price: sell_price,
      p_pickup_address: finalPickupAddress || null
    });

    if (error) throw error;

    // ----------------------------
    // 4️⃣ Respond
    // ----------------------------
    res.json({
      success: true,
      message: "Product listed for resell",
      pickup_address: finalPickupAddress,
      listing: data ? data[0] : null
    });

  } catch (err) {
    console.error("❌ /resell/list error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});


// POST /physical/update-addresses
app.post("/physical/update-addresses", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;
    const { sell_id, seller_pickup_address, buyer_delivery_address } = req.body;

    if (!sell_id) {
      throw new Error("sell_id is required");
    }

    // 1️⃣ Fetch the resale listing
    const { data: listing, error: listingError } = await supabase
      .from("user_sell_products")
      .select("id, product_type")
      .eq("id", sell_id)
      .eq("seller_id", user_id)
      .maybeSingle();

    if (listingError) throw listingError;
    if (!listing) throw new Error("Resale listing not found");

    if (listing.product_type !== "physical") {
      throw new Error("Address updates are only allowed for physical products");
    }

    // 2️⃣ Update seller pickup address if provided
    if (seller_pickup_address && seller_pickup_address.trim().length > 0) {
      const { error: sellerUpdateError } = await supabase
        .from("user_sell_products")
        .update({ seller_pickup_address })
        .eq("id", sell_id);

      if (sellerUpdateError) throw sellerUpdateError;
    }

    // 3️⃣ Update buyer delivery address for pending physical orders
    if (buyer_delivery_address && buyer_delivery_address.trim().length > 0) {
      const { error: buyerUpdateError } = await supabase
        .from("physical_orders")
        .update({ buyer_delivery_address })
        .eq("seller_listing_id", sell_id)
        .eq("status", "pending"); // Only pending orders can change delivery address

      if (buyerUpdateError) throw buyerUpdateError;
    }

    res.json({
      success: true,
      message: "Addresses updated successfully",
      updated: {
        seller_pickup_address: seller_pickup_address || null,
        buyer_delivery_address: buyer_delivery_address || null
      }
    });
  } catch (err) {
    console.error("❌ /physical/update-addresses error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});
// GET /physical/get-addresses?type=sell&id=123
app.get("/physical/get-addresses", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;
    const { type, id } = req.query; // type = "buy" or "sell", id = optional listing id

    if (!type || !["buy", "sell"].includes(type)) {
      return res.status(400).json({ success: false, error: "Invalid type. Use type=buy or type=sell" });
    }

    if (type === "sell") {
      // Sell address
      if (id) {
        // Fetch seller address for a specific listing
        const { data: listing, error } = await supabase
          .from("user_sell_products")
          .select("seller_pickup_address")
          .eq("id", id)
          .maybeSingle();

        if (error) throw error;
        if (!listing || !listing.seller_pickup_address)
          return res.status(400).json({ success: false, error: "Seller address not set" });

        return res.json({
          success: true,
          type: "sell",
          address: listing.seller_pickup_address
        });
      } else {
        // Fetch logged-in user's own seller address
        const { data: seller, error } = await supabase
          .from("user_sell_products")
          .select("seller_pickup_address")
          .eq("seller_id", user_id)
          .limit(1)
          .maybeSingle();

        if (error) throw error;
        if (!seller || !seller.seller_pickup_address)
          return res.status(400).json({ success: false, error: "Seller address not set" });

        return res.json({
          success: true,
          type: "sell",
          address: seller.seller_pickup_address
        });
      }
    } else if (type === "buy") {
      // Buy address
      const { data: order, error } = await supabase
        .from("physical_orders")
        .select("buyer_delivery_address")
        .eq("buyer_id", user_id)
        .limit(1)
        .maybeSingle();

      if (error) throw error;
      if (!order || !order.buyer_delivery_address)
        return res.status(400).json({ success: false, error: "Buyer address not set" });

      return res.json({
        success: true,
        type: "buy",
        address: order.buyer_delivery_address
      });
    }

  } catch (err) {
    console.error("❌ /physical/get-addresses error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});
// GET /resell/my - logged-in user's resale listings
app.get("/resell/my", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;

    // ---------------- Fetch digital resale products ----------------
    const { data: digitalData, error: digitalError } = await supabase
      .from("user_sell_products")
      .select(`
        id,
        quantity,
        sell_price,
        created_at,
        status,
        digital_product_id (
          id,
          symbol,
          name,
          image_url,
          stock,
          max_resell_price
        )
      `)
      .eq("seller_id", user_id)
      .eq("product_type", "digital")
      .order("created_at", { ascending: false });

    if (digitalError) throw digitalError;

    // ---------------- Fetch physical resale products ----------------
    const { data: physicalData, error: physicalError } = await supabase
      .from("user_sell_products")
      .select(`
        id,
        quantity,
        sell_price,
        created_at,
        status,
        seller_pickup_address,
        physical_product_id (
          id,
          symbol,
          name,
          image_url,
          stock,
          max_resell_price,
          returnable
        )
      `)
      .eq("seller_id", user_id)
      .eq("product_type", "physical")
      .order("created_at", { ascending: false });

    if (physicalError) throw physicalError;

    // ---------------- Format response ----------------
    const listings = [
      // Digital
      ...(digitalData?.map(item => ({
        type: "digital",
        product_id: item.digital_product_id?.id ?? item.id, // <- use digital product id or fallback to listing id
        symbol: item.digital_product_id?.symbol ?? "",
        name: item.digital_product_id?.name ?? "",
        image: item.digital_product_id?.image_url ?? "",
        stock: item.digital_product_id?.stock !== undefined ? Number(item.digital_product_id.stock) : undefined,
        max_resell_price: item.digital_product_id?.max_resell_price !== undefined ? Number(item.digital_product_id.max_resell_price) : undefined,
        quantity: item.quantity !== undefined ? Number(item.quantity) : 0,
        sell_price: item.sell_price !== undefined ? Number(item.sell_price) : 0,
        created_at: item.created_at ?? new Date().toISOString(),
        status: item.status ?? "listed"
      })) || []),

      // Physical
      ...(physicalData?.map(item => ({
        type: "physical",
        product_id: item.physical_product_id?.id ?? item.id, // <- use physical product id or fallback
        symbol: item.physical_product_id?.symbol ?? "",
        name: item.physical_product_id?.name ?? "",
        image: item.physical_product_id?.image_url ?? "",
        stock: item.physical_product_id?.stock !== undefined ? Number(item.physical_product_id.stock) : undefined,
        max_resell_price: item.physical_product_id?.max_resell_price !== undefined ? Number(item.physical_product_id.max_resell_price) : undefined,
        returnable: item.physical_product_id?.returnable ?? false,
        seller_pickup_address: item.seller_pickup_address ?? null,
        quantity: item.quantity !== undefined ? Number(item.quantity) : 0,
        sell_price: item.sell_price !== undefined ? Number(item.sell_price) : 0,
        created_at: item.created_at ?? new Date().toISOString(),
        status: item.status ?? "listed"
      })) || [])
    ];

    // ---------------- Sort by created_at descending ----------------
    listings.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    res.json({
      success: true,
      total_listed: listings.length,
      listings
    });

  } catch (err) {
    console.error("[MY RESELL ERROR]", err);
    res.status(500).json({
      success: false,
      total_listed: 0,
      listings: [],
      error: "Failed to fetch your resale listings"
    });
  }
});
// ======================================================
// BUY USING seller_payouts BALANCE
// NO WALLET
// NO SQL CHANGES
// DIRECT SPEND FROM seller_payouts
// ======================================================
app.post("/buy-with-payout", requireAuth, async (req, res) => {
  const user_id = req.user.id;
  const supabaseUser = getUserClient(req.headers.authorization);
  const { items } = req.body || {};

  const isUUID = (v) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      String(v)
    );

  async function fetchListing(sell_id) {
    const { data, error } = await supabaseAdmin
      .from("user_sell_products")
      .select(`
        id,
        seller_id,
        quantity,
        sell_price,
        status,
        digital_product_id,
        physical_product_id
      `)
      .eq("id", sell_id);

    if (error) throw new Error(error.message);

    if (!data || data.length === 0) {
      throw new Error(`Listing not found: ${sell_id}`);
    }

    return data[0];
  }

  console.log("BUY WITH PAYOUT BODY:", JSON.stringify(req.body, null, 2));

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({
      success: false,
      message: "No products selected",
    });
  }

  try {
    let totalAmount = 0;
    const validatedItems = [];

    for (const item of items) {
      const {
        symbol,
        product_type,
        quantity,
        buyer_address = null,
      } = item;

      let sell_id = null;

      if (
        item.sell_id &&
        item.sell_id !== "null" &&
        item.sell_id !== "undefined" &&
        String(item.sell_id).trim() !== ""
      ) {
        sell_id = String(item.sell_id).trim();
      }

      if (!symbol || !product_type || !quantity || Number(quantity) <= 0) {
        return res.status(400).json({
          success: false,
          message: `Invalid item: ${symbol || "unknown"}`,
        });
      }

      if (!["digital", "physical"].includes(product_type)) {
        return res.status(400).json({
          success: false,
          message: `Invalid product type for ${symbol}`,
        });
      }

      if (sell_id && !isUUID(sell_id)) {
        return res.status(400).json({
          success: false,
          message: `Invalid sell_id format: ${sell_id}`,
        });
      }

      const table =
        product_type === "digital" ? "products" : "physical_products";

      const { data: product, error: productError } = await supabaseAdmin
        .from(table)
        .select("id")
        .eq("symbol", symbol)
        .eq("is_active", true)
        .maybeSingle();

      if (productError || !product) {
        return res.status(404).json({
          success: false,
          message: `${symbol} not found`,
        });
      }

      // =========================
      // DIRECT LISTING BUY
      // =========================
      if (sell_id) {
        console.log("Checking listing:", sell_id);

        let listing;
        try {
          listing = await fetchListing(sell_id);
        } catch (err) {
          return res.status(400).json({
            success: false,
            message: err.message,
          });
        }

        if (listing.status !== "listed") {
          return res.status(400).json({
            success: false,
            message: "Listing unavailable",
          });
        }

        const listingProductId =
          product_type === "digital"
            ? listing.digital_product_id
            : listing.physical_product_id;

        if (String(listingProductId) !== String(product.id)) {
          return res.status(400).json({
            success: false,
            message: "Listing product mismatch",
          });
        }

        if (Number(listing.quantity) < Number(quantity)) {
          return res.status(400).json({
            success: false,
            message: "Insufficient listing quantity",
          });
        }

        const dbPrice = Number(listing.sell_price);

        if (!dbPrice || dbPrice <= 0) {
          return res.status(400).json({
            success: false,
            message: "Invalid listing price",
          });
        }

        totalAmount += dbPrice * Number(quantity);

        validatedItems.push({
          product_type,
          product_id: product.id,
          quantity: Number(quantity),
          sell_id: listing.id,
          buyer_address,
        });

        continue;
      }

      // =========================
      // PLATFORM BUY
      // =========================
      const { data: checkoutData, error: rpcError } =
        await supabaseUser.rpc("pre_checkout_product", {
          p_buyer_id: user_id,
          p_product_type: product_type,
          p_product_id: product.id,
          p_quantity: Number(quantity),
          p_sell_id: null,
        });

      if (rpcError || !checkoutData?.length) {
        return res.status(400).json({
          success: false,
          message: rpcError?.message || `Checkout failed for ${symbol}`,
        });
      }

      totalAmount += Number(checkoutData[0].total_amount);

      validatedItems.push({
        product_type,
        product_id: product.id,
        quantity: Number(quantity),
        sell_id: null,
        buyer_address,
      });
    }

    const { data: payouts, error: payoutError } = await supabaseAdmin
      .from("seller_payouts")
      .select("*")
      .eq("seller_id", user_id)
      .eq("status", "initiated")
      .order("created_at", { ascending: true });

    if (payoutError) {
      return res.status(500).json({
        success: false,
        message: "Failed to fetch payouts",
      });
    }

    const balance =
      payouts?.reduce((sum, p) => sum + Number(p.amount), 0) || 0;

    if (balance < totalAmount) {
      return res.status(400).json({
        success: false,
        message: "Insufficient seller payout balance",
        balance,
        required: totalAmount,
      });
    }

    // Revalidate listings
    for (const item of validatedItems) {
      if (!item.sell_id) continue;

      const listing = await fetchListing(item.sell_id);

      if (listing.status !== "listed") {
        return res.status(400).json({
          success: false,
          message: `Listing unavailable: ${item.sell_id}`,
        });
      }

      if (Number(listing.quantity) < Number(item.quantity)) {
        return res.status(400).json({
          success: false,
          message: `Listing quantity changed: ${item.sell_id}`,
        });
      }
    }

    const { error: finalizeError } = await supabaseUser.rpc(
      "finalize_purchase",
      {
        p_buyer_id: user_id,
        p_items: validatedItems,
      }
    );

    if (finalizeError) {
      return res.status(400).json({
        success: false,
        message: finalizeError.message,
      });
    }

    let remaining = totalAmount;

    for (const payout of payouts) {
      if (remaining <= 0) break;

      const payoutAmount = Number(payout.amount);

      if (payoutAmount <= remaining) {
        const { error } = await supabaseAdmin
          .from("seller_payouts")
          .update({
            status: "processed",
            razorpay_transfer_id: "USED_FOR_PURCHASE",
          })
          .eq("id", payout.id);

        if (error) throw error;
        remaining -= payoutAmount;
      } else {
        const { error: insertError } = await supabaseAdmin
          .from("seller_payouts")
          .insert({
            seller_id: payout.seller_id,
            sell_listing_id: payout.sell_listing_id,
            order_id: payout.order_id,
            amount: remaining,
            status: "processed",
            source: payout.source,
            related_user_id: payout.related_user_id,
            razorpay_transfer_id: "USED_FOR_PURCHASE",
          });

        if (insertError) throw insertError;

        const { error: updateError } = await supabaseAdmin
          .from("seller_payouts")
          .update({
            amount: payoutAmount - remaining,
          })
          .eq("id", payout.id);

        if (updateError) throw updateError;

        remaining = 0;
      }
    }

    await supabaseAdmin.from("money_flow").insert({
      user_id,
      type: "buy",
      amount: totalAmount,
      currency: "INR",
      meta: {
        method: "seller_payout_balance",
        items_count: validatedItems.length,
      },
    });

    await supabaseAdmin.from("transactions").insert({
      user_id,
      type: "buy",
      amount: totalAmount,
      currency: "INR",
      status: "success",
      provider_tx_id: "SELLER_PAYOUT_BALANCE",
    });

    return res.json({
      success: true,
      message: "Purchase completed using seller payout balance",
      spent: totalAmount,
      remaining_balance: balance - totalAmount,
    });
  } catch (err) {
    console.error("BUY WITH PAYOUT ERROR:", err);

    return res.status(500).json({
      success: false,
      message: err.message || "Something went wrong",
    });
  }
});
// ======================================================
// BUY PREMIUM USING seller_payouts
// ======================================================

app.post("/buy-premium-with-payout", requireAuth, async (req, res) => {
  const user_id = req.user.id;

  const { plan_days, amount } = req.body;

  try {
    if (!plan_days || !amount) {
      return res.status(400).json({
        success: false,
        message: "plan_days and amount required",
      });
    }

    // ======================================================
    // CHECK BALANCE
    // ======================================================

    const { data: payouts, error: payoutError } =
      await supabaseAdmin
        .from("seller_payouts")
        .select("*")
        .eq("seller_id", user_id)
        .eq("status", "initiated")
        .order("created_at", { ascending: true });

    if (payoutError) {
      return res.status(500).json({
        success: false,
        message: "Failed to fetch payouts",
      });
    }

    const balance =
      payouts?.reduce(
        (sum, p) => sum + Number(p.amount),
        0
      ) || 0;

    if (balance < amount) {
      return res.status(400).json({
        success: false,
        message: "Insufficient payout balance",
      });
    }

    // ======================================================
    // APPLY PREMIUM
    // ======================================================

    const { error: premiumError } =
      await supabaseAdmin.rpc("apply_paid_plan", {
        p_user_id: user_id,
        p_days: plan_days,
      });

    if (premiumError) {
      return res.status(400).json({
        success: false,
        message: premiumError.message,
      });
    }

    // ======================================================
    // DEDUCT PAYOUTS FIFO
    // ======================================================

    let remaining = Number(amount);

    for (const payout of payouts) {
      if (remaining <= 0) break;

      const payoutAmount = Number(payout.amount);

      if (payoutAmount <= remaining) {
        await supabaseAdmin
          .from("seller_payouts")
          .update({
            status: "processed",
            razorpay_transfer_id: "USED_FOR_PREMIUM",
          })
          .eq("id", payout.id);

        remaining -= payoutAmount;
      } else {
        await supabaseAdmin
          .from("seller_payouts")
          .insert({
            seller_id: payout.seller_id,
            sell_listing_id: payout.sell_listing_id,
            order_id: payout.order_id,
            amount: remaining,
            status: "processed",
            source: payout.source,
            related_user_id: payout.related_user_id,
            razorpay_transfer_id: "USED_FOR_PREMIUM",
          });

        await supabaseAdmin
          .from("seller_payouts")
          .update({
            amount: payoutAmount - remaining,
          })
          .eq("id", payout.id);

        remaining = 0;
      }
    }

    // ======================================================
    // MONEY FLOW
    // ======================================================

    await supabaseAdmin.from("money_flow").insert({
      user_id,
      type: "buy",
      amount,
      currency: "INR",
      meta: {
        method: "seller_payout_balance",
        premium_days: plan_days,
      },
    });

    // ======================================================
    // TRANSACTION
    // ======================================================

    await supabaseAdmin.from("transactions").insert({
      user_id,
      type: "buy",
      amount,
      currency: "INR",
      status: "success",
      provider_tx_id: "PREMIUM_FROM_PAYOUT",
    });

    return res.json({
      success: true,
      message: "Premium purchased successfully",
    });
  } catch (err) {
    console.error("PREMIUM ERROR:", err);

    return res.status(500).json({
      success: false,
      message: "Something went wrong",
    });
  }
});
// GET /api/resell/all
// GET /api/resell/all
app.get('/api/resell/all', async (req, res) => {
  try {
    // ================= DIGITAL =================
    const { data: digitalData, error: digitalError } = await supabase
      .from('user_sell_products')
      .select(`
        id,
        seller_id,
        product_type,
        quantity,
        sell_price,
        created_at,
        digital_product_id (
          symbol,
          name,
          image_url,
          stock,
          max_resell_price
        )
      `)
      .eq('status', 'listed')
      .eq('product_type', 'digital');

    if (digitalError) throw digitalError;

    // ================= PHYSICAL =================
    const { data: physicalData, error: physicalError } = await supabase
      .from('user_sell_products')
      .select(`
        id,
        seller_id,
        product_type,
        quantity,
        sell_price,
        created_at,
        physical_product_id (
          symbol,
          name,
          image_url,
          stock,
          max_resell_price,
          returnable
        )
      `)
      .eq('status', 'listed')
      .eq('product_type', 'physical');

    if (physicalError) throw physicalError;

    // ================= FORMAT =================
    const products = [
      ...digitalData.map(item => {
        const p = item.digital_product_id || {};
        return {
          id: item.id,
          seller_id: item.seller_id,
          type: 'digital',
          symbol: p.symbol || null,
          name: p.name || "Unknown",
          image: p.image_url || null,
          stock: p.stock || 0,
          quantity: item.quantity,
          price: item.sell_price,
          created_at: item.created_at
        };
      }),

      ...physicalData.map(item => {
        const p = item.physical_product_id || {};
        return {
          id: item.id,
          seller_id: item.seller_id,
          type: 'physical',
          symbol: p.symbol || null,
          name: p.name || "Unknown",
          image: p.image_url || null,
          stock: p.stock || 0,
          quantity: item.quantity,
          price: item.sell_price,
          created_at: item.created_at
        };
      })
    ];

    // Sort newest first
    products.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    res.json({
      success: true,
      total: products.length,
      products
    });

  } catch (err) {
    console.error("[RESELL ALL ERROR]", err);
    res.status(500).json({
      success: false,
      error: "Failed to fetch resell products"
    });
  }
});
// =========================
// GET /orders
// Fetch all orders for logged-in user
// =========================
app.get("/orders", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id; // from JWT
    // Fetch orders for this user
    const { data, error } = await supabase
      .from("physical_orders")
      .select(`
        id,
        status,
        quantity,
        total_amount,
        created_at,
        product:physical_products(name, image_url, price)
      `)
      .eq("buyer_id", userId)
      .order("created_at", { ascending: false });

    if (error) throw error;

    // Map internal UUID to display-friendly Order ID (first 8 chars)
    const orders = data.map(order => ({
      orderId: order.id.slice(0, 8), // display only
      status: order.status,
      quantity: order.quantity,
      total_amount: order.total_amount,
      created_at: order.created_at,
      product: order.product
    }));

    res.json({ success: true, orders });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================
// GET /orders/:orderId
// Fetch single order details for logged-in user
// =========================
// GET /orders/:orderId
// Fetch single order with role-based masking
// =========================
app.get("/orders/:orderId", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { orderId } = req.params;

    // Fetch order + product
    const { data, error } = await supabase
      .from("physical_orders")
      .select(`
        buyer_id,
        seller_listing_id,
        status,
        quantity,
        total_amount,
        pickup_date,
        delivered_date,
        seller_pickup_address,
        buyer_delivery_address,
        created_at,
        product:physical_products(name, image_url, description, price)
      `)
      .ilike("id", `${orderId}%`)
      .maybeSingle();

    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, error: "Order not found" });

    // Base order info (no IDs exposed)
    let order = {
      orderId: orderId,
      status: data.status,
      quantity: data.quantity,
      total_amount: data.total_amount,
      pickup_date: data.pickup_date,
      delivered_date: data.delivered_date,
      created_at: data.created_at,
      product: data.product
    };

    // Role-based masking
    if (data.buyer_id === userId) {
      // Buyer → only show delivery address
      order.buyer_delivery_address = data.buyer_delivery_address;
    } else if (data.seller_listing_id) {
      // Check if current user is seller
      const { data: listingData } = await supabase
        .from("user_sell_products")
        .select("seller_id")
        .eq("id", data.seller_listing_id)
        .maybeSingle();

      if (listingData && listingData.seller_id === userId) {
        // Seller → only show pickup address
        order.seller_pickup_address = data.seller_pickup_address;
      } else {
        return res.status(403).json({ success: false, error: "Unauthorized" });
      }
    } else {
      // Not buyer or seller → block access
      return res.status(403).json({ success: false, error: "Unauthorized" });
    }

    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ============================
// GET ALL ORDERS (for staff)
// support, manager, subadmin, admin
// ============================
app.get(
  "/staff/orders",
  requireAuth,
  requireAdminHierarchy(["support","manager","subadmin","admin"]),
  async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("physical_orders")
        .select(`
          id,
          status,
          quantity,
          total_amount,
          pickup_date,
          delivered_date,
          seller_pickup_address,
          buyer_delivery_address,
          created_at,
          product:physical_products(name, image_url, description, price),
          buyer:users(name,email),
          seller:user_sell_products!inner(seller_id)
        `)
        .order("created_at", { ascending: false });

      if (error) throw error;

      const orders = data.map(order => {
        const sellerInfo = order.seller?.seller_id
          ? { name: order.seller.seller_id } 
          : null;

        return {
          orderId: order.id.slice(0,8),
          status: order.status,
          quantity: order.quantity,
          total_amount: order.total_amount,
          pickup_date: order.pickup_date,
          delivered_date: order.delivered_date,
          created_at: order.created_at,
          seller_pickup_address: order.seller_pickup_address,
          buyer_delivery_address: order.buyer_delivery_address,
          product: order.product,
          buyer: order.buyer ? { name: order.buyer.name, email: order.buyer.email } : null,
          seller: sellerInfo
        };
      });

      res.json({ success: true, orders });
    } catch (err) {
      console.error("[Staff /orders] Error:", err.message);
      res.status(500).json({ success: false, error: err.message });
    }
  }
);

// ============================
// PATCH /staff/orders/:orderId/mark
// Staff marks an order status
// support/manager/subadmin/admin only
// ============================
app.patch(
  "/staff/orders/:orderId/mark",
  requireAuth,
  requireAdminHierarchy(["support","manager","subadmin","admin"]),
  async (req, res) => {
    try {
      const { orderId } = req.params;
      const { status } = req.body;

      const validStatuses = ['pending','picked_up','packed','shipped','out_for_delivery','delivered','cancelled'];
      if (!validStatuses.includes(status)) {
        return res.status(400).json({ success: false, error: "Invalid status" });
      }

      // Validate UUID
      if (!orderId.match(/^[0-9a-fA-F-]{36}$/)) {
        return res.status(400).json({ success: false, error: "Invalid orderId UUID" });
      }

      // Confirm order exists
      const { data: orderData, error: fetchError } = await supabase
        .from("physical_orders")
        .select("id")
        .eq("id", orderId)
        .maybeSingle();

      if (fetchError) throw fetchError;
      if (!orderData) return res.status(404).json({ success: false, error: "Order not found" });

      // Insert mark
      const { data: markData, error: markError } = await supabase
        .from("order_status_marks")
        .insert({
          order_id: orderData.id,
          marked_by: req.user.id,
          role: req.user.highest_role,
          marked_status: status
        })
        .select()
        .single();

      if (markError) throw markError;

      res.json({ success: true, mark: markData });
    } catch (err) {
      console.error("[Staff PATCH /orders/:id/mark] Error:", err.message);
      res.status(500).json({ success: false, error: err.message });
    }
  }
);

// ============================
// GET /staff/orders/:orderId/marks
// Returns all marks with user info
// ============================
app.get(
  "/staff/orders/:orderId/marks",
  requireAuth,
  requireAdminHierarchy(["support","manager","subadmin","admin"]),
  async (req, res) => {
    try {
      const { orderId } = req.params;

      // Validate UUID
      if (!orderId.match(/^[0-9a-fA-F-]{36}$/)) {
        return res.status(400).json({ success: false, error: "Invalid orderId UUID" });
      }

      // 1️⃣ Fetch marks for the order
      const { data: marks, error: marksError } = await supabase
        .from("order_status_marks")
        .select("id, marked_by, role, marked_status, marked_at")
        .eq("order_id", orderId)
        .order("marked_at", { ascending: true });

      if (marksError) throw marksError;

      if (marks.length === 0) {
        return res.json({ success: true, marks: [] });
      }

      // 2️⃣ Fetch users who made the marks
      const userIds = [...new Set(marks.map(m => m.marked_by))];
      const { data: users, error: usersError } = await supabase
        .from("users")
        .select("id, name, email")
        .in("id", userIds);

      if (usersError) throw usersError;

      // 3️⃣ Merge marks with user info
      const marksWithUser = marks.map(m => ({
        id: m.id,
        role: m.role,
        marked_status: m.marked_status,
        marked_at: m.marked_at,
        user: users.find(u => u.id === m.marked_by) || null
      }));

      res.json({ success: true, marks: marksWithUser });
    } catch (err) {
      console.error("[Staff GET /orders/:id/marks] Error:", err.message);
      res.status(500).json({ success: false, error: err.message });
    }
  }
);

// ============================
// PATCH /admin/orders/:orderId/finalize
// Only admin finalizes order status
// ============================
app.patch(
  "/admin/orders/:orderId/finalize",
  requireAuth,
  requireAdminHierarchy(["admin"]),
  async (req, res) => {
    try {
      const { orderId } = req.params;
      const { status } = req.body;

      const validStatuses = ['pending','picked_up','packed','shipped','out_for_delivery','delivered','cancelled'];
      if (!validStatuses.includes(status)) {
        return res.status(400).json({ success: false, error: "Invalid status" });
      }

      // Validate UUID
      if (!orderId.match(/^[0-9a-fA-F-]{36}$/)) {
        return res.status(400).json({ success: false, error: "Invalid orderId UUID" });
      }

      // Confirm order exists
      const { data: orderData, error: fetchError } = await supabase
        .from("physical_orders")
        .select("id")
        .eq("id", orderId)
        .maybeSingle();

      if (fetchError) throw fetchError;
      if (!orderData) return res.status(404).json({ success: false, error: "Order not found" });

      // Call SQL function
      const { data: updatedOrder, error: updateError } = await supabase.rpc(
        "final_update_physical_order_status",
        { p_order_id: orderData.id, p_new_status: status, p_admin_id: req.user.id }
      );

      if (updateError) throw updateError;

      res.json({ success: true, order: updatedOrder });
    } catch (err) {
      console.error("[Admin PATCH /orders/:id/finalize] Error:", err.message);
      res.status(500).json({ success: false, error: err.message });
    }
  }
);



// CANCEL RESALE LISTING
app.post("/resell/cancel", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;
    const { product_id, product_type, quantity } = req.body;

    if (!product_id || !product_type || !quantity) {
      throw new Error("product_id, product_type, and quantity are required");
    }

    // 1️⃣ Try normal RPC
    const { data, error } = await supabaseAdmin.rpc("cancel_resell_by_product", {
      p_user_id: user_id,
      p_product_type: product_type,
      p_product_id: product_id,
      p_quantity: quantity
    });

    // 2️⃣ If restore fails → fallback (ONLY cancel listing)
    if (error) {
      console.warn("⚠️ RPC failed, fallback cancel:", error.message);

      // ❗ Only ignore restore-related error
      if (error.message?.includes("Unable to restore")) {

        // Get listing
        const { data: listing, error: fetchErr } = await supabase
          .from("user_sell_products")
          .select("*")
          .eq("seller_id", user_id)
          .eq("product_type", product_type)
          .or(
            product_type === "digital"
              ? `digital_product_id.eq.${product_id}`
              : `physical_product_id.eq.${product_id}`
          )
          .eq("status", "listed")
          .limit(1)
          .single();

        if (fetchErr || !listing) {
          throw new Error("Listing not found for fallback cancel");
        }

        // Calculate new qty
        const newQty = Math.max(listing.quantity - quantity, 0);

        if (newQty === 0) {
          await supabase
            .from("user_sell_products")
            .delete()
            .eq("id", listing.id)
            .eq("seller_id", user_id);
        } else {
          await supabase
            .from("user_sell_products")
            .update({ quantity: newQty })
            .eq("id", listing.id)
            .eq("seller_id", user_id);
        }

        return res.json({
          success: true,
          message: "Listing cancelled (restore skipped)",
          listing: { ...listing, quantity: newQty }
        });
      }

      // Other errors → throw
      throw error;
    }

    // ✅ Normal success
    res.json({
      success: true,
      message: "Sell listing cancelled",
      listing: data
    });

  } catch (err) {
    console.error("❌ cancel error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});
// -----------------------
// Init a chunked upload (form-data)
// -----------------------
app.post("/upload-content/init", requireAuth, async (req, res) => {
  try {
    // Form-data fields
    const { file_name, total_chunks, file_type } = req.body;

    if (!file_name) throw new Error("file_name is required");
    if (!total_chunks || isNaN(total_chunks)) throw new Error("total_chunks must be a number");

    const upload_id = uuidv4();

    // ✅ Use Admin client to bypass RLS
    await supabaseAdmin.from("content_uploads").insert({
      upload_id,
      creator_id: req.user.id,
      file_name,
      file_type: file_type || null,
      total_chunks: Number(total_chunks),
      uploaded_chunks: 0,
      status: "in_progress"
    });

    res.json({ success: true, upload_id });
  } catch (err) {
    console.error("❌ /upload-content/init error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});



// -----------------------
// Upload chunked or single content (video/image)
// -----------------------
app.post("/upload-content", requireAuth, (req, res, next) => {
  upload.single("file")(req, res, (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ success: false, error: "File too large. Maximum size is 50 MB." });
      }
      return res.status(400).json({ success: false, error: err.message });
    }
    next();
  });
}, async (req, res) => {
  try {
    const userId = req.user.id;
    const now = Date.now();
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

    // -----------------------
    // Cleanup old incomplete uploads
    // -----------------------
    const { data: oldUploads } = await supabaseAdmin
      .from("content_uploads")
      .select("*")
      .eq("status", "in_progress");

    if (oldUploads?.length) {
      for (const upload of oldUploads) {
        if (now - new Date(upload.created_at).getTime() > SEVEN_DAYS_MS) {
          const uploadDir = path.join(TMP_UPLOAD_DIR, upload.upload_id);
          if (fs.existsSync(uploadDir)) fs.rmSync(uploadDir, { recursive: true, force: true });
          await supabaseAdmin.from("content_uploads").delete().eq("upload_id", upload.upload_id);
        }
      }
    }

    if (!req.file) return res.status(400).json({ success: false, error: "File is required" });

    let { upload_id, chunk_index, total_chunks, title, description, category: clientCategory, thumbnail_provided } = req.body;
    chunk_index = chunk_index !== undefined ? Number(chunk_index) : undefined;
    total_chunks = total_chunks !== undefined ? Number(total_chunks) : undefined;

    const isVideo = req.file.mimetype.startsWith("video/");
    const file_type = isVideo ? "video" : "image";
    let display_type = "post";
    let thumbnailUrl = null;

    // -----------------------
    // Upload helper
    // -----------------------
    const uploadToStorage = async (buffer, pathName, contentType = "image/jpeg") => {
      const { error } = await supabaseAdmin.storage.from("content").upload(pathName, buffer, { contentType, upsert: true });
      if (error) throw error;
      const { data } = supabaseAdmin.storage.from("content").getPublicUrl(pathName);
      return data.publicUrl;
    };

    // -----------------------
    // Video thumbnail helper
    // -----------------------
    const generateVideoThumbnail = async (videoBuffer) => {
      const tmpVideoPath = path.join(TMP_UPLOAD_DIR, `video_${Date.now()}`);
      fs.writeFileSync(tmpVideoPath, videoBuffer);

      const metadata = await new Promise((resolve, reject) =>
        ffmpeg.ffprobe(tmpVideoPath, (err, data) => err ? reject(err) : resolve(data))
      );
      const { duration, width, height } = metadata.streams[0];
      display_type = height > width ? "reel" : "long";

      const tmpThumbPath = path.join(TMP_UPLOAD_DIR, `thumb_${Date.now()}.jpg`);
      const middleTime = duration / 2;

      await new Promise((resolve, reject) => {
        ffmpeg(tmpVideoPath)
          .screenshots({ timestamps: [middleTime], filename: path.basename(tmpThumbPath), folder: TMP_UPLOAD_DIR })
          .on("end", resolve)
          .on("error", reject);
      });

      let quality = 80;
      let resizedThumb;
      while (true) {
        resizedThumb = await sharp(tmpThumbPath)
          .resize(display_type === "reel" ? 1080 : 1280, display_type === "reel" ? 1920 : 720, { fit: "cover" })
          .jpeg({ quality })
          .toBuffer();
        if (resizedThumb.length <= 300 * 1024 || quality <= 30) break;
        quality -= 10;
      }

      fs.unlinkSync(tmpVideoPath);
      fs.unlinkSync(tmpThumbPath);

      const thumbPath = `${userId}/thumb_${Date.now()}.jpg`;
      return await uploadToStorage(resizedThumb, thumbPath);
    };

    // -----------------------
    // Chunked upload
    // -----------------------
    if (chunk_index !== undefined && total_chunks !== undefined) {
      const uploadDir = path.join(TMP_UPLOAD_DIR, upload_id);
      fs.mkdirSync(uploadDir, { recursive: true });
      fs.writeFileSync(path.join(uploadDir, `chunk_${chunk_index}`), req.file.buffer);

      const uploadedChunksCount = fs.readdirSync(uploadDir).length;

      await supabaseAdmin.from("content_uploads").upsert({
        upload_id,
        creator_id: userId,
        file_type,
        file_name: req.file.originalname,
        total_chunks,
        uploaded_chunks: uploadedChunksCount,
        status: uploadedChunksCount === total_chunks ? "completed" : "in_progress"
      }, { onConflict: "upload_id" });

      if (uploadedChunksCount === total_chunks) {
        const buffers = [];
        for (let i = 0; i < total_chunks; i++) buffers.push(fs.readFileSync(path.join(uploadDir, `chunk_${i}`)));
        const finalBuffer = Buffer.concat(buffers);
        const finalFileName = `${userId}/${Date.now()}_${req.file.originalname}`;
        await uploadToStorage(finalBuffer, finalFileName, req.file.mimetype);

        const { data: publicUrl } = supabaseAdmin.storage.from("content").getPublicUrl(finalFileName);
        thumbnailUrl = isVideo
          ? (thumbnail_provided || await generateVideoThumbnail(finalBuffer))
          : await uploadToStorage(await sharp(finalBuffer).resize(1080, 1080, { fit: "cover" }).jpeg({ quality: 80 }).toBuffer(), `${userId}/${Date.now()}_resized.jpg`);

        const { data: contentData, error: insertError } = await supabaseAdmin
          .from("content")
          .insert({
            creator_id: userId,
            title,
            description,
            category: clientCategory || "post",
            file_type,
            content_url: publicUrl.publicUrl,
            thumbnail_url: thumbnailUrl,
            created_at: new Date()
          })
          .select()
          .single();
        if (insertError) throw insertError;

        fs.rmSync(uploadDir, { recursive: true, force: true });

        return res.json({
          success: true,
          content: {
            title: contentData.title,
            description: contentData.description,
            content_url: contentData.content_url,
            thumbnail_url: contentData.thumbnail_url,
            file_type,
            display_type,
            category: contentData.category
          },
          progress: 100
        });
      }

      return res.json({ success: true, upload_id, progress: Math.floor((uploadedChunksCount / total_chunks) * 100), message: `Chunk ${chunk_index} uploaded` });
    }

    // -----------------------
    // Single file upload
    // -----------------------
    const finalFileName = `${userId}/${Date.now()}_${req.file.originalname}`;
    await uploadToStorage(req.file.buffer, finalFileName, req.file.mimetype);
    const { data: publicUrl } = supabaseAdmin.storage.from("content").getPublicUrl(finalFileName);
    thumbnailUrl = isVideo
      ? (thumbnail_provided || await generateVideoThumbnail(req.file.buffer))
      : await uploadToStorage(await sharp(req.file.buffer).resize(1080, 1080, { fit: "cover" }).jpeg({ quality: 80 }).toBuffer(), `${userId}/${Date.now()}_resized.jpg`);

    const { data: contentData, error: insertError } = await supabaseAdmin
      .from("content")
      .insert({
        creator_id: userId,
        title,
        description,
        category: clientCategory || "post",
        file_type,
        content_url: publicUrl.publicUrl,
        thumbnail_url: thumbnailUrl,
        created_at: new Date()
      })
      .select()
      .single();
    if (insertError) throw insertError;

    res.json({
      success: true,
      content: {
        title: contentData.title,
        description: contentData.description,
        content_url: contentData.content_url,
        thumbnail_url: contentData.thumbnail_url,
        file_type,
        display_type,
        category: contentData.category
      },
      progress: 100
    });

  } catch (err) {
    console.error("❌ /upload-content error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});
// ============================
// GET ALL CONTENT (latest first)
// ADMIN / SUBADMIN
// ============================
app.get(
  "/api/admin/content",
  requireAuth,
  requireAdminHierarchy(["admin","subadmin"]),
  async (req, res) => {
    try {
      const { page = 1, limit = 50 } = req.query;
      const offset = (page - 1) * limit;

      const { data: contents, error } = await supabaseAdmin
        .from("contents")
        .select("*")
        .order("created_at", { ascending: false }) // latest first
        .range(offset, offset + Number(limit) - 1);

      if (error) throw error;

      res.json({ success: true, contents });
    } catch (err) {
      console.error("❌ Admin/Subadmin GET content error:", err);
      res.status(500).json({ success: false, error: err.message });
    }
  }
);

// ============================
// ADMIN / SUBADMIN: Manage Content
// View, Update, Delete
// ============================
app.post(
  "/api/admin/content/manage",
  requireAuth,
  requireAdminHierarchy(["admin","subadmin"]), // only admin + subadmin
  (req, res, next) => {
    uploadContentFields(req, res, (err) => {
      if (err) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(400).json({ success: false, error: "File too large" });
        }
        return res.status(400).json({ success: false, error: err.message });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      const { action, content_id, update_data } = req.body;
      if (!action || !content_id) {
        return res.status(400).json({ success: false, error: "Missing action or content_id" });
      }

      const table = "contents";
      const storageBucket = "content";

      // =========================
      // VIEW CONTENT
      // =========================
      if (action === "view") {
        const { data: content, error } = await supabaseAdmin
          .from(table)
          .select("*")
          .eq("id", content_id)
          .maybeSingle();

        if (error) throw error;
        if (!content) return res.status(404).json({ success: false, error: "Content not found" });

        return res.json({ success: true, content });
      }

      // =========================
      // UPDATE CONTENT
      // =========================
      else if (action === "update") {
        let updates = update_data;
        if (typeof update_data === "string") updates = JSON.parse(update_data);

        const { data: existingContent, error: fetchError } = await supabaseAdmin
          .from(table)
          .select("*")
          .eq("id", content_id)
          .maybeSingle();

        if (fetchError || !existingContent)
          return res.status(404).json({ success: false, error: "Content not found" });

        const isVideo = existingContent.file_type === "video";

        // Remove protected fields
        ["file_path", "content_url", "main_content_url"].forEach(f => delete updates[f]);

        // BLOCK MAIN CONTENT UPDATE
        if (req.files?.main_content?.length) {
          return res.status(403).json({ success: false, error: "Main content update is not allowed" });
        }

        // THUMBNAIL UPDATE (VIDEO ONLY)
        if (req.files?.thumbnail?.length) {
          if (!isVideo) {
            return res.status(403).json({ success: false, error: "Thumbnail update only allowed for video" });
          }

          const thumbFile = req.files.thumbnail[0];
          const meta = await sharp(thumbFile.buffer).metadata();
          const isReel = meta.height > meta.width;

          const resizeConfig = isReel
            ? { width: 1080, height: 1920 }
            : { width: 1280, height: 720 };

          const resizedThumb = await sharp(thumbFile.buffer)
            .resize(resizeConfig.width, resizeConfig.height, { fit: "cover" })
            .jpeg({ quality: 80 })
            .toBuffer();

          if (resizedThumb.length > 300 * 1024) {
            return res.status(400).json({ success: false, error: "Thumbnail exceeds 300 KB" });
          }

          const thumbPath = `video_thumb_${content_id}_${Date.now()}.jpg`;
          await supabaseAdmin.storage.from(storageBucket).upload(thumbPath, resizedThumb, {
            upsert: true,
            contentType: "image/jpeg"
          });

          const { data: publicData } = supabaseAdmin.storage.from(storageBucket).getPublicUrl(thumbPath);
          updates.thumbnail_url = publicData.publicUrl;

          // Remove old thumbnail
          if (existingContent.thumbnail_url) {
            const oldPath = existingContent.thumbnail_url.split("/storage/v1/object/public/content/")[1];
            if (oldPath) await supabaseAdmin.storage.from(storageBucket).remove([oldPath]);
          }
        }

        if (!Object.keys(updates).length) {
          return res.status(400).json({ success: false, error: "No valid update data provided" });
        }

        const { data: updatedContent, error: updateError } = await supabaseAdmin
          .from(table)
          .update(updates)
          .eq("id", content_id)
          .select()
          .single();

        if (updateError) throw updateError;

        return res.json({
          success: true,
          message: "Content updated successfully",
          updated_fields: Object.keys(updates),
          content: updatedContent
        });
      }

      // =========================
      // DELETE CONTENT
      // =========================
      else if (action === "delete") {
        const { data: content, error } = await supabaseAdmin
          .from(table)
          .select("*")
          .eq("id", content_id)
          .maybeSingle();

        if (error) throw error;
        if (!content) return res.status(404).json({ success: false, error: "Content not found" });

        // Delete files
        ["thumbnail_url", "main_content_url"].forEach(async key => {
          if (content[key]) {
            const path = content[key].split("/storage/v1/object/public/content/")[1];
            if (path) await supabaseAdmin.storage.from(storageBucket).remove([path]);
          }
        });

        // Delete DB record
        const { error: delError } = await supabaseAdmin
          .from(table)
          .delete()
          .eq("id", content_id);
        if (delError) throw delError;

        return res.json({ success: true, message: "Content deleted successfully" });
      }

      else return res.status(400).json({ success: false, error: "Invalid action" });
    } catch (err) {
      console.error("❌ Admin/Subadmin content manage error:", err);
      res.status(500).json({ success: false, error: err.message });
    }
  }
);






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
  const supabase = supabaseAdmin; // ✅ use admin client
  const { upload_id } = req.query;
  const creator_id = req.user.id;

  if (!upload_id) return res.status(400).json({ success: false, error: "upload_id required" });

  try {
    const { data: upload, error } = await supabase
      .from("content_uploads")
      .select("*")
      .eq("upload_id", upload_id)
      .eq("creator_id", creator_id)
      .maybeSingle();

    if (error) throw error;
    if (!upload) return res.status(404).json({ success: false, error: "Upload not found" });

    const progress = upload.total_chunks
      ? Math.floor((upload.uploaded_chunks || 0) / upload.total_chunks * 100)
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
    // 1️⃣ Authenticate
    let token = null;
    if (req.headers.authorization?.startsWith("Bearer ")) {
      token = req.headers.authorization.replace("Bearer ", "");
    } else if (req.body.access_token) {
      token = req.body.access_token;
    }
    if (!token) return res.status(401).json({ success: false, error: "Unauthorized" });

    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData.user) 
      return res.status(401).json({ success: false, error: "Invalid token" });

    const viewer_id = userData.user.id;
    const { content_id, event_type, start_time } = req.body; // optional start_time
    if (!content_id || !event_type) 
      return res.status(400).json({ success: false, error: "content_id and event_type required" });

    const is_background = event_type === "pause";

    // 2️⃣ Calculate watch_increment
    const { data: lastEvent } = await supabase
      .from("content_views")
      .select("last_event_at, is_background")
      .eq("content_id", content_id)
      .eq("viewer_id", viewer_id)
      .maybeSingle();

    const now = Date.now();
    let watch_increment = 0;

    if (lastEvent) {
      const lastTime = new Date(lastEvent.last_event_at).getTime();
      watch_increment = (now - lastTime) / 1000;
      if (lastEvent.is_background) watch_increment = 0;
    } else if (start_time) {
      watch_increment = (now - new Date(start_time).getTime()) / 1000;
    }

    if (watch_increment < 0) watch_increment = 0;

    // 3️⃣ Call your existing RPC
    const { error: watchError } = await supabase.rpc("watch_content_event", {
      p_content_id: content_id,
      p_viewer_id: viewer_id,
      p_watch_increment: watch_increment,
      p_is_background: is_background
    });
    if (watchError) throw watchError;

    // 4️⃣ Fetch content stats
    const { data: contentData } = await supabase
      .from("content")
      .select("views_count, total_watch_time, estimated_revenue")
      .eq("id", content_id)
      .maybeSingle();

    // 5️⃣ Fetch viewer watch time for this content
    const { data: viewerContentData } = await supabase
      .from("content_views")
      .select("watch_time, view_counted")
      .eq("content_id", content_id)
      .eq("viewer_id", viewer_id)
      .maybeSingle();

    const watch_time_for_content = viewerContentData?.watch_time || 0;
    const view_counted = viewerContentData?.view_counted || false;

    // 6️⃣ Fetch viewer total watch time across all content
    const { data: allViews } = await supabase
      .from("content_views")
      .select("watch_time")
      .eq("viewer_id", viewer_id);

    const total_watch_time = allViews?.reduce((sum, row) => sum + (row.watch_time || 0), 0) || 0;

    // 7️⃣ Return
    res.json({
      success: true,
      event: event_type,
      content: contentData,
      viewer: {
        id: viewer_id,
        watch_time_for_content,
        total_watch_time,
        view_counted
      }
    });

  } catch (err) {
    console.error("❌ /content/watch error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});
// GET /earnings - fetch logged-in user's earnings
// GET /earnings - fetch logged-in user's earnings
app.get("/earnings", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;

    const { data: payouts, error } = await supabase
      .from("seller_payouts")
      .select("*")
      .eq("seller_id", user_id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    const earnings = {
      total: 0,

      // status based
      withdrawable: 0,
      processing: 0,
      paid: 0,
      failed: 0,

      // source based
      resell: 0,
      content: 0,
      platform_reward: 0,
    };

    payouts.forEach((p) => {
      const amount = parseFloat(p.amount || 0);

      // total earnings
      earnings.total += amount;

      // source based earnings
      switch (p.source) {
        case "resell":
          earnings.resell += amount;
          break;

        case "content":
          earnings.content += amount;
          break;

        case "platform_reward":
          earnings.platform_reward += amount;
          break;
      }

      // status based earnings
      switch (p.status) {
        case "initiated":
          earnings.withdrawable += amount;
          break;

        case "processing":
          earnings.processing += amount;
          break;

        case "processed":
          earnings.paid += amount;
          break;

        case "failed":
          earnings.failed += amount;
          break;
      }
    });

    res.json({
      success: true,
      earnings,
      payouts,
    });
  } catch (err) {
    console.error("❌ /earnings error:", err);

    res.status(400).json({
      success: false,
      error: err.message,
    });
  }
});
// =======================
// EARNINGS WITHDRAWAL
// =======================
// =======================
// EARNINGS WITHDRAWAL
// =======================
app.post("/earnings/withdraw", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;
    const { amount } = req.body;

    // ----------------------------
    // 0️⃣ Input validation
    // ----------------------------
    if (!amount || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid withdrawal amount",
      });
    }

    if (amount < 100) {
      return res.status(400).json({
        success: false,
        message: "Minimum withdrawal is ₹100",
      });
    }

    if (amount > 100000) {
      return res.status(400).json({
        success: false,
        message: "Maximum withdrawal is ₹1,00,000",
      });
    }

    // ----------------------------
    // 1️⃣ Prevent concurrent withdrawals
    // ----------------------------
    const { data: processingLock } = await supabaseAdmin
      .from("seller_payouts")
      .select("id")
      .eq("seller_id", user_id)
      .eq("status", "processing");

    if (processingLock?.length) {
      return res.status(400).json({
        success: false,
        message: "A withdrawal is already in progress",
      });
    }

    // ----------------------------
    // 2️⃣ Fetch available earnings
    // ----------------------------
    const { data: availablePayouts } = await supabaseAdmin
      .from("seller_payouts")
      .select("id, amount")
      .eq("seller_id", user_id)
      .eq("status", "initiated");

    if (!availablePayouts?.length) {
      return res.status(400).json({
        success: false,
        message: "No earnings available for withdrawal",
      });
    }

    const totalAvailable = availablePayouts.reduce(
      (acc, p) => acc + Number(p.amount),
      0
    );

    if (amount > totalAvailable) {
      return res.status(400).json({
        success: false,
        message: "Insufficient balance",
      });
    }

    // ----------------------------
    // 3️⃣ Pre-withdraw RPC validation
    // ----------------------------
    const { error: preError } = await supabaseAdmin.rpc("pre_withdraw_earnings", {
      p_user_id: user_id,
      p_amount: amount,
    });

    if (preError) {
      return res.status(400).json({
        success: false,
        message: preError.message || "Withdrawal validation failed",
      });
    }

    // ----------------------------
    // 4️⃣ Fetch user KYC / payout info
    // ----------------------------
    const { data: kyc } = await supabaseAdmin
      .from("kyc")
      .select("*")
      .eq("user_id", user_id)
      .maybeSingle();

    if (!kyc || !kyc.payout_mode) {
      return res.status(400).json({
        success: false,
        message: "Complete payout setup first",
      });
    }

    const fund_account =
      kyc.payout_mode === "upi"
        ? { account_type: "vpa", vpa: { address: kyc.upi_id } }
        : {
            account_type: "bank_account",
            bank_account: {
              name: kyc.account_holder_name,
              ifsc: kyc.ifsc_code,
              account_number: kyc.bank_account_number,
            },
          };

    // ----------------------------
    // 5️⃣ Create Razorpay payout
    // ----------------------------
    let payout;
    try {
      payout = await razorpay.payouts.create({
        account_number: process.env.RAZORPAY_ACCOUNT_NUMBER,
        fund_account,
        amount: Math.round(amount * 100), // convert ₹ to paise
        currency: "INR",
        mode: kyc.payout_mode,
        purpose: "payout",
        queue_if_low_balance: true,
        narration: "Seller withdrawal",
        reference_id: `wd_${user_id}_${Date.now()}`,
      });
    } catch (err) {
      console.error("Razorpay payout error:", err);
      return res.status(500).json({
        success: false,
        message: "Payment service unavailable",
      });
    }

    // ----------------------------
    // 6️⃣ RPC: mark withdrawal as processing
    // ----------------------------
    const { error: withdrawError } = await supabaseAdmin.rpc("withdraw_earnings", {
      p_user_id: user_id,
      p_amount: amount,
      p_razorpay_transfer_id: payout.id,
    });

    if (withdrawError) {
      return res.status(500).json({
        success: false,
        message: "Withdrawal started but DB sync failed. Contact support.",
      });
    }

    // ----------------------------
    // 7️⃣ SUCCESS RESPONSE
    // ----------------------------
    res.json({
      success: true,
      message: "Withdrawal initiated successfully",
      amount,
      remaining_balance: totalAvailable - amount,
      transfer_id: payout.id,
    });
  } catch (err) {
    console.error("Withdrawal error:", err);
    res.status(500).json({
      success: false,
      message: "Withdrawal failed. Try again later.",
    });
  }
});
// REFERRALS
// =======================
// =======================
// REFERRALS
// =======================
app.post('/apply-referral', requireAuth, async (req, res) => {
  try {
    const { referral_code } = req.body;
    const referee_id = req.user.id; // logged-in user

    if (!referral_code) {
      return res.status(400).json({ success: false, error: "Referral code is required" });
    }

    // ✅ Pass both p_referee and p_referral_code to match the updated RPC
    const { error } = await supabaseAdmin.rpc('apply_referral_code', {
      p_referee: referee_id,
      p_referral_code: referral_code
    });

    if (error) throw error;

    res.json({ success: true, message: "Referral applied successfully" });
  } catch (err) {
    console.error("❌ /apply-referral error:", err);
    res.status(400).json({ success: false, error: err.message || "Something went wrong" });
  }
});

// GET /transactions - fetch logged-in user's transactions
app.get('/transactions', requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id; // ✅ get user ID from token

    const { data: transactions, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false });
      
      if (error) throw error;
    
    res.json({ success: true, transactions });
  } catch (err) {
    console.error("❌ /transactions error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});



// =======================
// PREMIUM
// =======================

// POST /premium/claim-review
app.post("/premium/review", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;

    // Call the SQL function to apply review premium
    const { error } = await supabase.rpc("apply_review_premium", {
      p_user_id: user_id,
    });

    if (error) {
      // RPC function will raise error if already claimed
      return res.status(400).json({ success: false, error: error.message });
    }

    res.json({ success: true, message: "Premium activated by review" });
  } catch (err) {
    console.error("❌ claim-review:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});
// =======================
// PREMIUM PURCHASE WITH RAZORPAY (MULTI-PLAN)
// =======================
// =======================
// PREMIUM PURCHASE WITH RAZORPAY (MULTI-PLAN)
// =======================
// =======================
// PREMIUM PURCHASE WITH RAZORPAY (MULTI-PLAN)
// =======================
// =======================
// 🌟 PREMIUM PURCHASE API (FINAL FIXED)
// =======================
app.post("/premium/purchase", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;
    const { amount } = req.body;

    // =====================================================
    // 0️⃣ VALIDATE PLAN
    // =====================================================
    const validPlans = [99, 299, 999];

    if (!validPlans.includes(amount)) {
      return res.status(400).json({
        success: false,
        message: "Invalid plan selected",
      });
    }

    // =====================================================
    // 1️⃣ VERIFY USER (ADMIN SAFE)
    // =====================================================
    const { data: user, error: userError } = await supabaseAdmin
      .from("users")
      .select("id")
      .eq("id", user_id)
      .maybeSingle();

    if (userError || !user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (!razorpay) {
      return res.status(500).json({
        success: false,
        message: "Payment service unavailable",
      });
    }

    // =====================================================
    // 💰 PLAN DETAILS
    // =====================================================
    const planSymbol = `premium_${amount}`;

    // =====================================================
    // 💳 CREATE RAZORPAY ORDER
    // =====================================================
    const order = await razorpay.orders.create({
      amount: amount * 100, // ₹ → paise
      currency: "INR",
      receipt: `premium_${user_id}_${Date.now()}`.slice(0, 40),
      payment_capture: 1,
      notes: {
        user_id,
        product_symbol: planSymbol, // ✅ IMPORTANT (webhook uses this)
        type: "premium",            // ✅ backup detection
      },
    });

    // =====================================================
    // 🧾 INSERT SINGLE PAYMENT RECORD (CRITICAL)
    // =====================================================
    const { error: insertError } = await supabaseAdmin
      .from("razorpay_payments")
      .insert({
        user_id,
        razorpay_order_id: order.id,
        amount,
        currency: "INR",
        status: "created",
        product_symbol: planSymbol, // ✅ REQUIRED
        product_type: "premium",
        raw_event: {},
      });

    if (insertError) {
      console.error("❌ Premium payment insert failed:", insertError);
      return res.status(500).json({
        success: false,
        message: "Failed to save payment",
      });
    }

    // =====================================================
    // ✅ RESPONSE
    // =====================================================
    return res.json({
      success: true,
      message: "Complete payment to activate premium",
      order: {
        id: order.id,
        amount: order.amount, // paise
        display_amount: order.amount / 100, // ₹
        currency: order.currency,
      },
      key_id: process.env.RAZORPAY_KEY_ID,
    });

  } catch (err) {
    console.error("🔥 PREMIUM ERROR:", err);
    return res.status(500).json({
      success: false,
      message: "Unable to start premium purchase",
    });
  }
});
// =======================
app.get("/content/trending", async (req, res) => {
  try {
    // 1️⃣ Fetch trending content + creator profile
    const { data: contents, error } = await supabase
      .from("content")
      .select(`
        id,
        title,
        description,
        category,
        content_url,
        thumbnail_url,
        file_type,
        views_count,
        created_at,
        creator:users (
          name,
          profile_image_url
        )
      `)
      .eq("is_active", true)
      .order("total_watch_time", { ascending: false }) // internal only
      .limit(10);

    if (error) throw error;
    if (!contents.length) return res.json({ success: true, trending: [] });

    const contentIds = contents.map(c => c.id);

    // 2️⃣ Fetch likes info
    const { data: likesData } = await supabase
      .from("content_likes")
      .select("content_id, user_id")
      .in("content_id", contentIds);

    const likesCountMap = {};
    likesData?.forEach(l => {
      likesCountMap[l.content_id] = (likesCountMap[l.content_id] || 0) + 1;
    });

    // 3️⃣ Map for safe public response
    const trending = contents.map(c => ({
      content_id: c.id,
      title: c.title,
      description: c.description,
      category: c.category,
      content_url: c.content_url,
      thumbnail_url: c.thumbnail_url,
      file_type: c.file_type,
      views_count: c.views_count || 0,
      total_likes: likesCountMap[c.id] || 0,
      created_at: c.created_at,
      creator_name: c.creator?.name || "Unknown",
      creator_profile_image: c.creator?.profile_image_url || null
    }));

    res.json({ success: true, trending });

  } catch (err) {
    console.error("Error fetching trending content:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});


// =======================
// GET /content/reels — AUTH REQUIRED
// =======================
app.get("/content/reels", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;
    const page = parseInt(req.query.page) || 1;
    const limit = Math.min(parseInt(req.query.limit) || 10, 50);
    const offset = (page - 1) * limit;

    // 1️⃣ Fetch content (videos only)
    const { data: contents, error } = await supabase
      .from("content")
      .select(`
        id,
        title,
        description,
        thumbnail_url,
        content_url,
        file_type,
        created_at,
        creator:users (
          name,
          profile_image_url
        )
      `)
      .eq("is_active", true)
      .eq("file_type", "video")
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) throw error;
    if (!contents.length) return res.json({ success: true, page, limit, content: [] });

    // 2️⃣ Filter videos ≤ 60s in parallel
    const reels = (
      await Promise.all(
        contents.map(async (c) => {
          try {
            // ✅ Get cached duration
            const duration = await getVideoDuration(c.content_url);
            return duration <= 60 ? c : null;
          } catch (err) {
            console.warn(`Failed to get duration for video ${c.content_url}:`, err.message);
            return null;
          }
        })
      )
    ).filter(Boolean);

    if (!reels.length) return res.json({ success: true, page, limit, content: [] });

    const contentIds = reels.map(c => c.id);

    // 3️⃣ Aggregate likes & views in parallel
    const [likesDataRes, viewsDataRes] = await Promise.all([
      supabase.from("content_likes").select("content_id, user_id").in("content_id", contentIds),
      supabase.from("content_views").select("content_id").in("content_id", contentIds)
    ]);

    const likesData = likesDataRes.data || [];
    const viewsData = viewsDataRes.data || [];

    const likesCountMap = {};
    const likedByUserMap = {};
    likesData.forEach(l => {
      likesCountMap[l.content_id] = (likesCountMap[l.content_id] || 0) + 1;
      if (l.user_id === user_id) likedByUserMap[l.content_id] = true;
    });

    const viewsCountMap = {};
    viewsData.forEach(v => {
      viewsCountMap[v.content_id] = (viewsCountMap[v.content_id] || 0) + 1;
    });

    // 4️⃣ Build response
    const result = reels.map(c => ({
     
      title: c.title,
      description: c.description,
      thumbnail_url: c.thumbnail_url,
      content_url: c.content_url,
      file_type: c.file_type,
      created_at: c.created_at,
      total_views: viewsCountMap[c.id] || 0,
      total_likes: likesCountMap[c.id] || 0,
      liked_by_user: !!likedByUserMap[c.id],
      creator_name: c.creator?.name || "Unknown",
      creator_profile_image: c.creator?.profile_image_url || null
    }));

    res.json({ success: true, page, limit, content: result });

  } catch (err) {
    console.error("❌ /content/reels error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});



// =======================
// GET /content/search — AUTH REQUIRED
// =======================
app.get("/content/search", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;
    const { query: searchQuery } = req.query;

    if (!searchQuery?.trim()) return res.json({ success: true, content: [] });

    const searchTerm = `%${searchQuery.trim()}%`;

    // Search for creators
    const { data: creators } = await supabase
      .from("users")
      .select("id")
      .ilike("name", searchTerm);

    const creatorIds = creators?.map(c => c.id) || [];

    // Search content
    const { data: contents, error } = await supabase
      .from("content")
      .select(`
        id,
        title,
        description,
        thumbnail_url,
        content_url,
        file_type,
        created_at,
        creator:users (
          name,
          profile_image_url
        )
      `)
      .eq("is_active", true)
      .or([
        `title.ilike.${searchTerm}`,
        `description.ilike.${searchTerm}`,
        ...(creatorIds.length ? [`creator_id.in.(${creatorIds.join(",")})`] : [])
      ].join(","));

    if (error) throw error;
    if (!contents.length) return res.json({ success: true, content: [] });

    const contentIds = contents.map(c => c.id);

    // Aggregate likes & views
    let likesData = [], viewsData = [];
    if (contentIds.length) {
      const { data: likes } = await supabase
        .from("content_likes")
        .select("content_id, user_id")
        .in("content_id", contentIds);
      likesData = likes || [];

      const { data: views } = await supabase
        .from("content_views")
        .select("content_id")
        .in("content_id", contentIds);
      viewsData = views || [];
    }

    const likesCountMap = {};
    const likedByUserMap = {};
    likesData.forEach(l => {
      likesCountMap[l.content_id] = (likesCountMap[l.content_id] || 0) + 1;
      if (l.user_id === user_id) likedByUserMap[l.content_id] = true;
    });

    const viewsCountMap = {};
    viewsData.forEach(v => {
      viewsCountMap[v.content_id] = (viewsCountMap[v.content_id] || 0) + 1;
    });

    const result = contents.map(c => ({
      
      title: c.title,
      description: c.description,
      thumbnail_url: c.thumbnail_url,
      content_url: c.content_url,
      file_type: c.file_type,
      created_at: c.created_at,
      total_views: viewsCountMap[c.id] || 0,
      total_likes: likesCountMap[c.id] || 0,
      liked_by_user: !!likedByUserMap[c.id],
      creator_name: c.creator?.name || "Unknown",
      creator_profile_image: c.creator?.profile_image_url || null
    }));

    res.json({ success: true, content: result });

  } catch (err) {
    console.error("❌ /content/search error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});

// =======================
// GET /content/feed — PUBLIC (images only)
// =======================
app.get("/content/feed", async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = Math.min(parseInt(req.query.limit) || 10, 50);
    const offset = (page - 1) * limit;

    // Optional JWT for user stats
    let user_id = null;
    if (req.headers.authorization?.startsWith("Bearer ")) {
      const token = req.headers.authorization.split(" ")[1];
      try {
        const user = await verifyToken(token);
        if (user) user_id = user.id;
      } catch {}
    }

    const { data: contents, error } = await supabase
      .from("content")
      .select(`
        id,
        title,
        description,
        thumbnail_url,
        content_url,
        file_type,
        created_at,
        creator:users (
          name,
          profile_image_url
        )
      `)
      .eq("is_active", true)
      .eq("file_type", "image")
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) throw error;
    if (!contents.length) return res.json({ success: true, page, limit, content: [] });

    const contentIds = contents.map(c => c.id);

    let likesData = [], viewsData = [];
    if (contentIds.length) {
      const { data: likes } = await supabase
        .from("content_likes")
        .select("content_id, user_id")
        .in("content_id", contentIds);
      likesData = likes || [];

      const { data: views } = await supabase
        .from("content_views")
        .select("content_id")
        .in("content_id", contentIds);
      viewsData = views || [];
    }

    const likesCountMap = {};
    const likedByUserMap = {};
    likesData.forEach(l => {
      likesCountMap[l.content_id] = (likesCountMap[l.content_id] || 0) + 1;
      if (l.user_id === user_id) likedByUserMap[l.content_id] = true;
    });

    const viewsCountMap = {};
    viewsData.forEach(v => {
      viewsCountMap[v.content_id] = (viewsCountMap[v.content_id] || 0) + 1;
    });

    const result = contents.map(c => ({
      
      title: c.title,
      description: c.description,
      thumbnail_url: c.thumbnail_url,
      content_url: c.content_url,
      file_type: c.file_type,
      created_at: c.created_at,
      total_views: viewsCountMap[c.id] || 0,
      total_likes: likesCountMap[c.id] || 0,
      liked_by_user: !!likedByUserMap[c.id],
      creator_name: c.creator?.name || null,
      creator_profile_image: c.creator?.profile_image_url || null
    }));

    res.json({ success: true, page, limit, content: result });

  } catch (err) {
    console.error("❌ /content/feed error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});


// =======================
// GET CONTENT LIST (PUBLIC, SAFE) — WITH CREATOR INFO, LIKES & VIEWS
// =======================
app.get("/content", async (req, res) => {
  try {
    let user_id = null;
    if (req.headers.authorization?.startsWith("Bearer ")) {
      try {
        const token = req.headers.authorization.split(" ")[1];
        const user = await verifyToken(token);
        if (user) user_id = user.id;
      } catch {}
    }

    const { title, creator_name, page = 1, limit = 10 } = req.query;
    const offset = (page - 1) * limit;

    // Base content query (public-safe)
    let query = supabase
      .from("content")
      .select(`
        id,
        title,
        description,
        thumbnail_url,
        content_url,
        file_type,
        created_at,
        creator_id,
        views_count
      `)
      .eq("is_active", true)
      .eq("file_type", "video");

    if (title) query = query.ilike("title", `%${title}%`);

    // Filter by creator name
    if (creator_name) {
      const { data: creators } = await supabase
        .from("users")
        .select("id")
        .ilike("name", `%${creator_name}%`);

      query = query.in(
        "creator_id",
        creators?.length ? creators.map(c => c.id) : ["00000000-0000-0000-0000-000000000000"]
      );
    }

    const { data: contents, error } = await query.range(offset, offset + limit - 1);
    if (error) throw error;

    if (!contents.length) {
      return res.json({
        success: true,
        page: Number(page),
        limit: Number(limit),
        content: []
      });
    }

    const contentIds = contents.map(c => c.id);
    const creatorIds = contents.map(c => c.creator_id);

    // Likes aggregation
    let likesData = [];
    if (contentIds.length) {
      const { data: likes } = await supabase
        .from("content_likes")
        .select("content_id, user_id")
        .in("content_id", contentIds);
      likesData = likes || [];
    }

    const totalLikesMap = {};
    const likedByUserMap = {};
    likesData.forEach(l => {
      totalLikesMap[l.content_id] = (totalLikesMap[l.content_id] || 0) + 1;
      if (l.user_id === user_id) likedByUserMap[l.content_id] = true;
    });

    // Fetch creator info (name + profile image)
    const { data: creators } = await supabase
      .from("users")
      .select("id, name, profile_image_url")
      .in("id", creatorIds);

    const creatorMap = {};
    creators.forEach(c => {
      creatorMap[c.id] = { name: c.name, profile_image_url: c.profile_image_url };
    });

    // Final response
    const result = contents.map(c => ({
      
      title: c.title,
      description: c.description,
      thumbnail_url: c.thumbnail_url,
      content_url: c.content_url,
      file_type: c.file_type,
      created_at: c.created_at,
      total_views: c.views_count || 0,       // Added views
      total_likes: totalLikesMap[c.id] || 0,
      liked_by_user: !!likedByUserMap[c.id],
      creator_name: creatorMap[c.creator_id]?.name || "Unknown",
      creator_profile_image: creatorMap[c.creator_id]?.profile_image_url || null
    }));

    res.json({
      success: true,
      page: Number(page),
      limit: Number(limit),
      content: result
    });

  } catch (err) {
    console.error("❌ /content error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});




// =======================
// CREATOR CONTENT ANALYTICS (WATCH TIME ALLOWED)
// =======================
app.get("/creator/content/analytics", requireAuth, async (req, res) => {
  try {
    const creator_id = req.user.id;

    // Fetch creator info
    const { data: creator } = await supabase
      .from("users")
      .select("name, profile_image_url")
      .eq("id", creator_id)
      .maybeSingle();

    // 1️⃣ Fetch creator videos
    const { data: contents, error } = await supabase
      .from("content")
      .select("id, title, thumbnail_url, created_at, is_active")
      .eq("creator_id", creator_id)
      .order("created_at", { ascending: false });

    if (error) throw error;
    if (!contents.length) return res.json({ success: true, content: [] });

    const contentIds = contents.map(c => c.id);

    // 2️⃣ Fetch views WITH watch_time
    const { data: views } = await supabase
      .from("content_views")
      .select("content_id, watch_time")
      .in("content_id", contentIds);

    // 3️⃣ Fetch likes
    const { data: likes } = await supabase
      .from("content_likes")
      .select("content_id")
      .in("content_id", contentIds);

    // 4️⃣ Aggregate stats
    const analyticsMap = {};
    views?.forEach(v => {
      if (!analyticsMap[v.content_id]) analyticsMap[v.content_id] = { total_views: 0, total_watch_time: 0 };
      analyticsMap[v.content_id].total_views += 1;
      analyticsMap[v.content_id].total_watch_time += Number(v.watch_time || 0);
    });

    const likeMap = {};
    likes?.forEach(l => {
      likeMap[l.content_id] = (likeMap[l.content_id] || 0) + 1;
    });

    // 5️⃣ Final response WITHOUT ids
    const result = contents.map(c => {
      const stats = analyticsMap[c.id] || { total_views: 0, total_watch_time: 0 };
      const avgDuration = stats.total_views > 0
        ? Math.round(stats.total_watch_time / stats.total_views)
        : 0;

      return {
        title: c.title,
        thumbnail_url: c.thumbnail_url,
        created_at: c.created_at,
        status: c.is_active ? "public" : "private",
        total_views: stats.total_views,
        total_likes: likeMap[c.id] || 0,
        total_watch_time_sec: Math.round(stats.total_watch_time),
        total_watch_time_minutes: Math.round(stats.total_watch_time / 60),
        avg_view_duration_sec: avgDuration,
        creator_name: creator?.name || "Unknown",
        creator_profile_image: creator?.profile_image_url || null
      };
    });

    res.json({ success: true, content: result });

  } catch (err) {
    console.error("Creator analytics error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});


// =======================
// CREATOR SEES ALL THEIR CONTENT (SAFE VERSION)
// =======================
app.get("/creator/content/all", requireAuth, async (req, res) => {
  try {
    const creator_id = req.user.id;

    // Fetch creator info
    const { data: creator } = await supabase
      .from("users")
      .select("name, profile_image_url")
      .eq("id", creator_id)
      .maybeSingle();

    // Fetch all content for this creator
    const { data: contents, error } = await supabase
      .from("content")
      .select("id, title, thumbnail_url, created_at, is_active, views_count")
      .eq("creator_id", creator_id)
      .order("created_at", { ascending: false });

    if (error) throw error;
    if (!contents.length) return res.json({ success: true, content: [] });

    const contentIds = contents.map(c => c.id);

    // Fetch likes
    const { data: likes } = await supabase
      .from("content_likes")
      .select("content_id")
      .in("content_id", contentIds);

    // Aggregate likes
    const likeMap = {};
    likes?.forEach(l => {
      likeMap[l.content_id] = (likeMap[l.content_id] || 0) + 1;
    });

    // Map content WITHOUT sensitive analytics
    const result = contents.map(c => ({
      title: c.title,
      thumbnail_url: c.thumbnail_url,
      created_at: c.created_at,
      status: c.is_active ? "public" : "private",
      total_views: c.views_count || 0,
      total_likes: likeMap[c.id] || 0,
      creator_name: creator?.name || "Unknown",
      creator_profile_image: creator?.profile_image_url || null
    }));

    res.json({ success: true, content: result });

  } catch (err) {
    console.error("Error fetching creator content:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});
// -----------------------
// Edit content (UUID-safe) - Fully form-data
// -----------------------
app.put("/edit-content/:content_id", requireAuth, upload.single("file"), async (req, res) => {
  try {
    const { content_id } = req.params;
    const user_id = req.user.id;
    const { title, description, category, thumbnail_provided } = req.body;

    // Fetch content
    const { data: contentData, error: fetchError } = await supabaseAdmin
      .from("content")
      .select("*")
      .eq("id", content_id)
      .single();
    if (fetchError || !contentData) throw new Error("Content not found");
    if (contentData.creator_id !== user_id) throw new Error("Unauthorized");

    let newThumbnailUrl = contentData.thumbnail_url;

    if (contentData.file_type === "video" && req.file) {
      // Use ffmpeg directly from buffer
      const videoBuffer = req.file.buffer;

      // Extract video metadata (duration, width, height)
      const metadata = await new Promise((resolve, reject) => {
        const proc = ffmpeg()
          .input(Buffer.from(videoBuffer))
          .inputFormat('mp4') // adjust if your videos are different format
          .ffprobe((err, data) => err ? reject(err) : resolve(data));
      });

      const { height, width, duration } = metadata.streams[0];
      const display_type = height > width ? "reel" : "long";
      const middleTime = duration / 2;

      // Generate screenshot directly from buffer
      const screenshotBuffer = await new Promise((resolve, reject) => {
        const chunks = [];
        ffmpeg(Buffer.from(videoBuffer))
          .inputFormat('mp4')
          .screenshots({
            timestamps: [middleTime],
            size: display_type === "reel" ? '1080x1920' : '1280x720',
            filename: 'screenshot.jpg'
          })
          .on('end', () => {
            // Read screenshot from output
            // Note: We can also pipe screenshot to buffer if needed
            const screenshotPath = path.join(TMP_UPLOAD_DIR, `thumb_${Date.now()}.jpg`);
            sharp(screenshotPath)
              .resize(display_type === "reel" ? 1080 : 1280, display_type === "reel" ? 1920 : 720, { fit: 'cover' })
              .jpeg({ quality: 80 })
              .toBuffer()
              .then(resolve)
              .catch(reject);
          })
          .on('error', reject);
      });

      // Upload to Supabase Storage
      const thumbPath = `${user_id}/thumb_${Date.now()}.jpg`;
      await supabaseAdmin.storage.from("content").upload(thumbPath, screenshotBuffer, { contentType: "image/jpeg", upsert: true });

      const { data: thumbData } = supabaseAdmin.storage.from("content").getPublicUrl(thumbPath);
      newThumbnailUrl = thumbData.publicUrl;
    } else if (thumbnail_provided) {
      newThumbnailUrl = thumbnail_provided;
    }

    // Update content metadata in DB
    const { data: updatedContent, error: updateError } = await supabaseAdmin
      .from("content")
      .update({
        title: title || contentData.title,
        description: description || contentData.description,
        category: category || contentData.category,
        thumbnail_url: newThumbnailUrl
      })
      .eq("id", content_id)
      .select()
      .single();
    if (updateError) throw updateError;

    res.json({
      success: true,
      content: {
        title: updatedContent.title,
        description: updatedContent.description,
        category: updatedContent.category,
        content_url: updatedContent.content_url,
        thumbnail_url: updatedContent.thumbnail_url,
        file_type: updatedContent.file_type,
        is_active: updatedContent.is_active,
        total_watch_time: updatedContent.total_watch_time,
        views_count: updatedContent.views_count,
        estimated_revenue: updatedContent.estimated_revenue,
        created_at: updatedContent.created_at
      }
    });
  } catch (err) {
    console.error("❌ /edit-content error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});

// -----------------------
// Delete content (UUID-safe)
// -----------------------
app.delete("/delete-content/:content_id", requireAuth, async (req, res) => {
  try {
    const { content_id } = req.params;
    const user_id = req.user.id;

    const { data: contentData, error: fetchError } = await supabaseAdmin
      .from("content")
      .select("*")
      .eq("id", content_id)
      .single();
    if (fetchError || !contentData) throw new Error("Content not found");
    if (contentData.creator_id !== user_id) throw new Error("Unauthorized");

    ["content_url", "thumbnail_url"].forEach(async key => {
      if (contentData[key]) {
        const path = contentData[key].split("/storage/v1/object/public/content/")[1];
        if (path) await supabaseAdmin.storage.from("content").remove([path]);
      }
    });

    await supabaseAdmin.from("content").delete().eq("id", content_id);

    res.json({ success: true, message: "Content deleted successfully" });
  } catch (err) {
    console.error("❌ /delete-content error:", err);
    res.status(400).json({ success: false, error: err.message });
  }
});
// GET /recommendations - personalized recommendations (SAFE + LIKE READY)
app.get("/recommendations", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id;

    // 1️⃣ Get watched content
    const { data: watched = [], error: watchErr } = await supabase
      .from("content_views")
      .select("content_id")
      .eq("viewer_id", user_id);

    if (watchErr) throw watchErr;

    const watchedContentIds = watched.map(w => w.content_id);

    // 2️⃣ Collect user tags
    const userTags = new Set();

    if (watchedContentIds.length > 0) {
      const { data: watchedContent = [], error: wcErr } = await supabase
        .from("content")
        .select("id, tags")
        .in("id", watchedContentIds);

      if (wcErr) throw wcErr;

      watchedContent.forEach(c => {
        if (Array.isArray(c.tags)) {
          c.tags.forEach(tag => userTags.add(tag));
        }
      });
    }

    // 3️⃣ Fetch all candidate content
    let allContent = [];

    if (watchedContentIds.length > 0) {
      const { data = [], error } = await supabase
        .from("content")
        .select("id, title, description, thumbnail_url, content_url, file_type, created_at, tags")
        .eq("is_active", true)
        .not("id", "in", `(${watchedContentIds.map(id => `'${id}'`).join(",")})`);

      if (error) throw error;
      allContent = data;
    } else {
      const { data = [], error } = await supabase
        .from("content")
        .select("id, title, description, thumbnail_url, content_url, file_type, created_at, tags")
        .eq("is_active", true);

      if (error) throw error;
      allContent = data;
    }

    // 4️⃣ Match by tags
    let recommendations = allContent.filter(c => {
      if (!Array.isArray(c.tags)) return false;
      return c.tags.some(tag => userTags.has(tag));
    });

    if (!recommendations.length) {
      return res.json({ success: true, recommendations: [] });
    }

    const recommendationIds = recommendations.map(r => r.id);

    // 5️⃣ Likes
    const { data: likesData = [], error: likeErr } = await supabase
      .from("content_likes")
      .select("content_id, user_id")
      .in("content_id", recommendationIds);

    if (likeErr) throw likeErr;

    const likesCountMap = {};
    const likedByUserMap = {};

    likesData.forEach(l => {
      likesCountMap[l.content_id] = (likesCountMap[l.content_id] || 0) + 1;
      if (l.user_id === user_id) likedByUserMap[l.content_id] = true;
    });

    // 6️⃣ Views
    const { data: viewsData = [], error: viewErr } = await supabase
      .from("content_views")
      .select("content_id")
      .in("content_id", recommendationIds);

    if (viewErr) throw viewErr;

    const viewsCountMap = {};
    viewsData.forEach(v => {
      viewsCountMap[v.content_id] = (viewsCountMap[v.content_id] || 0) + 1;
    });

    // 7️⃣ Final response (ID included for like/unlike)
    recommendations = recommendations.map(r => ({
        // REQUIRED for like/unlike
      title: r.title,
      description: r.description,
      thumbnail_url: r.thumbnail_url,
      content_url: r.content_url,
      file_type: r.file_type,
      created_at: r.created_at,
      total_likes: likesCountMap[r.id] || 0,
      liked_by_user: !!likedByUserMap[r.id],
      total_views: viewsCountMap[r.id] || 0
    }));

    // 8️⃣ Sort by views
    recommendations.sort((a, b) => b.total_views - a.total_views);

    res.json({ success: true, recommendations: recommendations.slice(0, 10) });

  } catch (err) {
    console.error("❌ /recommendations error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------
// Get content details (UUID-safe, RLS-safe, with likes)
// -----------------------
app.get("/content/:content_id", async (req, res) => {
  try {
    const { content_id } = req.params;

    if (!/^[0-9a-fA-F-]{36}$/.test(content_id)) {
      return res.status(400).json({ success: false, error: "Invalid content ID" });
    }

    let user_id = null;
    if (req.headers.authorization?.startsWith("Bearer ")) {
      const token = req.headers.authorization.split(" ")[1];
      try {
        const user = await verifyToken(token);
        if (user) user_id = user.id;
      } catch (err) {
        console.warn("Invalid token:", err.message);
      }
    }

    // Fetch content + creator profile safely
    const { data: content, error } = await supabaseAdmin
      .from("content")
      .select(`
        id,
        title,
        description,
        category,
        content_url,
        thumbnail_url,
        file_type,
        views_count,
        created_at,
        is_active,
        creator:users (
          name,
          profile_image_url
        )
      `)
      .eq("id", content_id)
      .eq("is_active", true)
      .maybeSingle();

    if (!content) {
      return res.status(404).json({ success: false, error: "Content not found" });
    }

    // Log view if user is logged in
    if (user_id) {
      await supabaseAdmin
        .from("content_views")
        .upsert(
          {
            content_id,
            viewer_id: user_id,
            last_event_at: new Date()
          },
          { onConflict: ["content_id", "viewer_id"] }
        );
    }

    // Fetch likes info
    const { data: likesData } = await supabaseAdmin
      .from("content_likes")
      .select("user_id")
      .eq("content_id", content_id);

    const total_likes = likesData?.length || 0;
    const liked_by_user = likesData?.some(like => like.user_id === user_id) || false;

    const response = {
      
      title: content.title,
      description: content.description,
      category: content.category,
      content_url: content.content_url,
      thumbnail_url: content.thumbnail_url,
      file_type: content.file_type,
      views_count: content.views_count || 0,
      total_likes,
      liked_by_user,
      created_at: content.created_at,
      creator_name: content.creator?.name || "Unknown",
      creator_profile_image: content.creator?.profile_image_url || null
    };

    res.json({ success: true, content: response });

  } catch (err) {
    console.error("❌ /content/:content_id error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});
// ===============================
// GET /admin/payouts
// Params: ?status=initiated|processed|failed&page=1&limit=50
// ===============================
app.get("/admin/payouts", requireAuth, requireAdminHierarchy(["admin"]), async (req, res) => {
  try {
    const status = req.query.status;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const offset = (page - 1) * limit;

    // Fetch payouts
    const { data: payoutsData, error } = await supabase
      .from("seller_payouts")
      .select("*")
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) throw error;

    // Fetch seller emails manually
    const payouts = await Promise.all(
      payoutsData.map(async (p) => {
        const { data: user } = await supabase
          .from("users")
          .select("email")
          .eq("id", p.seller_id)
          .maybeSingle();
        return Object.assign({}, p, { seller_email: user?.email || p.seller_id });
      })
    );

    await logAdminAction(req.user.id, "view_payouts", { status, page, limit });

    res.json({ success: true, payouts });
  } catch (err) {
    console.error("[Admin GET /payouts] Error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});


// ===============================
// POST /admin/retry-payout
// Body: { payout_id: "<uuid>" }
// ===============================
app.post("/admin/retry-payout", requireAuth, requireAdminHierarchy(["admin"]), async (req, res) => {
  try {
    const payout_id = req.body.payout_id;
    if (!payout_id) return res.status(400).json({ success: false, error: "payout_id is required" });

    // Fetch payout
    const { data: payout, error: payoutErr } = await supabase
      .from("seller_payouts")
      .select("*")
      .eq("id", payout_id)
      .maybeSingle();

    if (payoutErr) throw payoutErr;
    if (!payout) return res.status(404).json({ success: false, error: "Payout not found" });
    if (payout.status !== "failed") return res.status(400).json({ success: false, error: "Payout is not failed" });

    // Fetch seller email
    const { data: user } = await supabase
      .from("users")
      .select("email")
      .eq("id", payout.seller_id)
      .maybeSingle();

    const seller_email = user?.email || payout.seller_id;

    // Fetch KYC
    const { data: kyc } = await supabase
      .from("kyc")
      .select("*")
      .eq("user_id", payout.seller_id)
      .maybeSingle();

    if (!kyc || !kyc.payout_mode) return res.status(400).json({ success: false, error: "User payout details missing" });

    const fund_account = kyc.payout_mode === "upi"
      ? { account_type: "vpa", vpa: { address: kyc.upi_id } }
      : {
          account_type: "bank_account",
          bank_account: {
            name: kyc.account_holder_name,
            ifsc: kyc.ifsc_code,
            account_number: kyc.bank_account_number
          }
        };

    const payoutRequest = {
      account_number: process.env.RAZORPAY_ACCOUNT_NUMBER,
      fund_account,
      amount: parseFloat(payout.amount) * 100,
      currency: "INR",
      mode: kyc.payout_mode,
      purpose: "payout",
      queue_if_low_balance: true,
      narration: `Retry payout for user ${seller_email}`,
      reference_id: `manual_retry_${payout.id}_${Date.now()}`
    };

    const newPayout = await razorpay.payouts.create(payoutRequest);

    await supabase
      .from("seller_payouts")
      .update({ razorpay_transfer_id: newPayout.id, status: "initiated" })
      .eq("id", payout.id);

    await logAdminAction(req.user.id, "retry_payout", {
      payout_id: payout.id,
      new_razorpay_id: newPayout.id,
      seller_email
    });

    res.json({
      success: true,
      message: "Payout retried",
      razorpay_transfer_id: newPayout.id,
      seller_email
    });
  } catch (err) {
    console.error("[Admin POST /retry-payout] Error:", err.message);
    res.status(500).json({ success: false, error: err.message });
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


// GET /payouts/info - get payout info for the logged-in user
app.get("/payouts/info", requireAuth, async (req, res) => {
  try {
    const user_id = req.user.id; // ✅ get user from token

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


export default app;


