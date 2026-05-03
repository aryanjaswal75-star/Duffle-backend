import crypto from "crypto";
import helmet from "helmet";
import compression from "compression";
import IORedis from "ioredis";
import { Worker } from "bullmq";

// ==========================================
// CONFIG
// ==========================================
const CACHE_TTL = 30;
const MEMORY_LIMIT = 1000;
const REQUEST_TIMEOUT = 8000;

// ==========================================
// REDIS CONNECTION (SAFE FOR RENDER)
// ==========================================
let redis = null;

if (process.env.REDIS_URL) {
  try {
    redis = new IORedis(process.env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });

    redis.on("connect", () => console.log("⚡ Redis connected"));
    redis.on("error", () => console.log("⚠ Redis error"));
  } catch (e) {
    console.log("⚠ Redis failed:", e.message);
    redis = null;
  }
} else {
  console.log("⚠ Redis not configured (fallback mode active)");
}

// ==========================================
// SAFE REDIS WRAPPER
// ==========================================
const safeRedis = async (fn) => {
  if (!redis) return null;
  try {
    return await fn();
  } catch {
    return null;
  }
};

// ==========================================
// L1 MEMORY CACHE
// ==========================================
const L1 = new Map();

function setL1(k, v, ttl = CACHE_TTL) {
  if (L1.size > MEMORY_LIMIT) {
    L1.delete(L1.keys().next().value);
  }
  L1.set(k, { v, e: Date.now() + ttl * 1000 });
}

function getL1(k) {
  const d = L1.get(k);
  if (!d) return null;
  if (Date.now() > d.e) return null;
  return d.v;
}

// ==========================================
// KEY GENERATOR
// ==========================================
const key = (req) =>
  crypto.createHash("md5").update(req.method + req.originalUrl).digest("hex");

// ==========================================
// PATCH FUNCTION (MAIN OPTIMIZER)
// ==========================================
export function patch(app) {
  // SECURITY
  app.use(helmet());

  // SPEED BOOST
  app.use(compression());

  // PROXY SUPPORT (Render/VPS)
  app.set("trust proxy", 1);

  // ======================================
  // REQUEST TIMEOUT
  // ======================================
  app.use((req, res, next) => {
    res.setTimeout(REQUEST_TIMEOUT, () => {
      res.status(408).send("Request timeout");
    });
    next();
  });

  // ======================================
  // RATE LIMIT (LIGHTWEIGHT)
  // ======================================
  const rate = new Map();

  app.use((req, res, next) => {
    const ip = req.ip;
    const now = Date.now();

    const r = rate.get(ip) || { c: 0, t: now };

    if (now - r.t > 60000) {
      r.c = 0;
      r.t = now;
    }

    r.c++;
    rate.set(ip, r);

    if (r.c > 200) {
      return res.status(429).send("Too many requests");
    }

    next();
  });

  // ======================================
  // REQUEST DEDUP (ANTI-SPAM)
  // ======================================
  const inflight = new Map();

  app.use((req, res, next) => {
    const k = key(req);

    if (inflight.has(k)) {
      return res.status(429).json({ cached: true });
    }

    inflight.set(k, true);
    res.on("finish", () => inflight.delete(k));

    next();
  });

  // ======================================
  // CACHE SYSTEM (L1 + REDIS HYBRID)
  // ======================================
  app.use(async (req, res, next) => {
    if (req.method !== "GET") return next();

    const k = key(req);

    // 1. MEMORY CACHE
    const mem = getL1(k);
    if (mem) return res.json(mem);

    // 2. REDIS CACHE (API ONLY)
    if (redis && req.originalUrl.includes("/api/")) {
      const cached = await safeRedis(() => redis.get(`cache:${k}`));

      if (cached) {
        const parsed = JSON.parse(cached);
        setL1(k, parsed);
        return res.json(parsed);
      }
    }

    // 3. RESPONSE INTERCEPT
    const oldJson = res.json.bind(res);

    res.json = (body) => {
      setL1(k, body);

      if (redis && req.originalUrl.includes("/api/")) {
        safeRedis(() =>
          redis.set(`cache:${k}`, JSON.stringify(body), "EX", CACHE_TTL)
        );
      }

      return oldJson(body);
    };

    next();
  });
}

// ==========================================
// WORKERS (SAFE SINGLE INSTANCE)
// ==========================================
let workersStarted = false;

export function startWorkers() {
  if (!redis || workersStarted) return;
  workersStarted = true;

  new Worker(
    "kyc",
    async (job) => {
      try {
        if (global.autoVerifyKyc) {
          await global.autoVerifyKyc(...job.data.args);
        }
      } catch (e) {
        console.log("KYC error:", e.message);
      }
    },
    { connection: redis }
  );

  new Worker(
    "payment",
    async (job) => {
      console.log("💳 Payment:", job.data?.event?.type);
    },
    { connection: redis }
  );

  new Worker(
    "media",
    async () => {
      console.log("🎬 Media job");
    },
    { connection: redis }
  );

  console.log("🚀 Workers started (safe mode)");
}
