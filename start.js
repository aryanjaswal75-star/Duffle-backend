import crypto from "crypto";
import helmet from "helmet";
import compression from "compression";
import IORedis from "ioredis";
import { Queue, Worker } from "bullmq";

// ==========================================
// CONFIG
// ==========================================
const CACHE_TTL = 30;
const MEMORY_LIMIT = 1000;
const REQUEST_TIMEOUT = 8000;

// ==========================================
// REDIS (RENDER SAFE)
// ==========================================
let redis = null;

if (process.env.REDIS_URL) {
  try {
    redis = new IORedis(process.env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    });

    console.log("⚡ Redis connected");
  } catch (err) {
    console.log("⚠ Redis failed:", err.message);
    redis = null;
  }
} else {
  console.log("⚠ Redis not configured (fallback mode active)");
}

// ==========================================
// SAFE REDIS WRAPPER
// ==========================================
async function safeRedis(fn) {
  if (!redis) return null;
  try {
    return await fn();
  } catch {
    return null;
  }
}

// ==========================================
// QUEUES
// ==========================================
const queues = redis
  ? {
      kyc: new Queue("kyc", { connection: redis }),
      payment: new Queue("payment", { connection: redis }),
      media: new Queue("media", { connection: redis }),
    }
  : {};

// ==========================================
// L1 MEMORY CACHE
// ==========================================
const L1 = new Map();

function setL1(k, v, ttl = CACHE_TTL) {
  if (L1.size > MEMORY_LIMIT) {
    const first = L1.keys().next().value;
    L1.delete(first);
  }

  L1.set(k, {
    v,
    e: Date.now() + ttl * 1000,
  });
}

function getL1(k) {
  const d = L1.get(k);
  if (!d) return null;
  if (Date.now() > d.e) {
    L1.delete(k);
    return null;
  }
  return d.v;
}

// ==========================================
// KEY GENERATOR
// ==========================================
const key = (req) =>
  crypto.createHash("md5").update(req.method + req.originalUrl).digest("hex");

// ==========================================
// PATCH FUNCTION
// ==========================================
export function patch(app) {
  // SECURITY
  app.use(helmet());

  // SPEED
  app.use(compression());

  // PROXY SUPPORT
  app.set("trust proxy", 1);

  // ======================================
  // REQUEST TIMEOUT (IMPORTANT FIX)
  // ======================================
  app.use((req, res, next) => {
    res.setTimeout(REQUEST_TIMEOUT, () => {
      res.status(408).send("Request timeout");
    });
    next();
  });

  // ======================================
  // RATE LIMIT (FAST + LIGHT)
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

    if (r.c > 200) return res.status(429).send("Too many requests");

    next();
  });

  // ======================================
  // REQUEST DEDUP (OPTIMIZED)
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
  // CACHE SYSTEM (OPTIMIZED REDIS USAGE)
  // ======================================
  app.use(async (req, res, next) => {
    if (req.method !== "GET") return next();

    const k = key(req);

    // 1. L1 CACHE
    const mem = getL1(k);
    if (mem) return res.json(mem);

    // 2. REDIS (ONLY FOR IMPORTANT ROUTES)
    let redisData = null;

    if (redis && req.originalUrl.includes("/api/")) {
      redisData = await safeRedis(() => redis.get(`cache:${k}`));

      if (redisData) {
        const parsed = JSON.parse(redisData);
        setL1(k, parsed);
        return res.json(parsed);
      }
    }

    // 3. RESPONSE INTERCEPT (SMART CACHE)
    const oldJson = res.json.bind(res);

    res.json = (body) => {
      setL1(k, body);

      // ONLY cache expensive routes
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
      if (global.autoVerifyKyc) {
        await global.autoVerifyKyc(...job.data.args);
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

  console.log("🚀 Workers started");
}

// ==========================================
// BOOTSTRAP
// ==========================================
import("./server.js");
startWorkers();

console.log("🚀 Optimizer running (PRODUCTION GRADE)");
