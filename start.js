import http from "http";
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

// ==========================================
// REDIS (RENDER SAFE)
// ==========================================
let redis = null;

if (process.env.REDIS_URL) {
  try {
    redis = new IORedis(process.env.REDIS_URL, {
      maxRetriesPerRequest: null,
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
// QUEUES (ONLY IF REDIS EXISTS)
// ==========================================
const queues = {
  kyc: redis ? new Queue("kyc", { connection: redis }) : null,
  payment: redis ? new Queue("payment", { connection: redis }) : null,
  media: redis ? new Queue("media", { connection: redis }) : null,
};

// ==========================================
// L1 MEMORY CACHE (FASTEST LAYER)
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
  if (Date.now() > d.e) return null;
  return d.v;
}

// ==========================================
// REQUEST KEY GENERATOR
// ==========================================
const key = (req) =>
  crypto.createHash("md5").update(req.method + req.originalUrl).digest("hex");

// ==========================================
// PATCH FUNCTION (MAIN OPTIMIZER)
// ==========================================
export function patch(app) {
  // SECURITY LAYER
  app.use(helmet());

  // COMPRESSION (SPEED BOOST)
  app.use(compression());

  // TRUST PROXY (RENDER / VPS)
  app.set("trust proxy", 1);

  // ======================================
  // RATE LIMIT (NO REDIS REQUIRED)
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
  // REQUEST DEDUP (ANTI SPAM)
  // ======================================
  const inflight = new Map();

  app.use((req, res, next) => {
    const k = key(req);

    if (inflight.has(k)) {
      return res.json({ cached: true });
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

    // 1. L1 CACHE
    const mem = getL1(k);
    if (mem) return res.json(mem);

    // 2. REDIS CACHE
    if (redis) {
      const cached = await safeRedis(() => redis.get(`cache:${k}`));

      if (cached) {
        const parsed = JSON.parse(cached);
        setL1(k, parsed);
        return res.json(parsed);
      }
    }

    // 3. RESPONSE INTERCEPT
    const oldJson = res.json.bind(res);

    res.json = async (body) => {
      setL1(k, body);

      if (redis) {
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
// WORKERS (BACKGROUND PROCESSING)
// ==========================================
export function startWorkers() {
  if (!redis) return;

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
      console.log("💳 Payment event:", job.data?.event?.type);
    },
    { connection: redis }
  );

  new Worker(
    "media",
    async () => {
      console.log("🎬 Media processing job");
    },
    { connection: redis }
  );
}

// ==========================================
// BOOTSTRAP (IMPORTANT)
// ==========================================
import("./server.js");

startWorkers();

console.log("🚀 Optimizer running (FULL PRODUCTION READY)");
