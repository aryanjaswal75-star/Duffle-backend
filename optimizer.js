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
// REDIS CONNECTION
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
// SAFE REDIS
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
// L1 CACHE (RAM)
// ==========================================
const L1 = new Map();

function setL1(k, v, ttl = CACHE_TTL) {
  if (L1.size > MEMORY_LIMIT) {
    const firstKey = L1.keys().next().value;
    L1.delete(firstKey);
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
// CACHE KEY (IMPROVED)
// ==========================================
const key = (req) =>
  crypto
    .createHash("md5")
    .update(
      req.method +
      req.originalUrl +
      JSON.stringify(req.query || {})
    )
    .digest("hex");

// ==========================================
// RATE LIMIT CLEAN MAP
// ==========================================
const rate = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [ip, r] of rate) {
    if (now - r.t > 5 * 60 * 1000) {
      rate.delete(ip);
    }
  }
}, 60000);

// ==========================================
// WORKER STATE
// ==========================================
let workersStarted = false;

// ==========================================
// PATCH MIDDLEWARE
// ==========================================
export function patch(app) {
  // SECURITY
  app.use(helmet());

  // SPEED
  app.use(compression());

  // TRUST PROXY
  app.set("trust proxy", 1);

  // ======================================
  // TIMEOUT
  // ======================================
  app.use((req, res, next) => {
    res.setTimeout(REQUEST_TIMEOUT, () => {
      res.status(408).send("Request timeout");
    });
    next();
  });

  // ======================================
  // RATE LIMIT
  // ======================================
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
  // REQUEST DEDUP (SAFE)
  // ======================================
  const inflight = new Map();

  app.use((req, res, next) => {
    const k = key(req);

    if (inflight.has(k)) {
      return res.json({ deduped: true });
    }

    inflight.set(k, true);

    res.on("finish", () => inflight.delete(k));

    next();
  });

  // ======================================
  // CACHE SYSTEM
  // ======================================
  app.use(async (req, res, next) => {
    if (req.method !== "GET") return next();

    const k = key(req);

    // 1. L1 CACHE
    const mem = getL1(k);
    if (mem) return res.json(mem);

    // 2. REDIS CACHE
    if (redis && req.originalUrl.includes("/api/")) {
      const cached = await safeRedis(() => redis.get(`cache:${k}`));

      if (cached) {
        let parsed = null;
        try {
          parsed = JSON.parse(cached);
        } catch {
          parsed = null;
        }

        if (parsed) {
          setL1(k, parsed);
          return res.json(parsed);
        }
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
// WORKERS
// ==========================================
export function startWorkers() {
  if (!redis || workersStarted) return;
  workersStarted = true;

  new Worker(
    "kyc",
    async (job) => {
      try {
        if (typeof global.autoVerifyKyc === "function") {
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

  console.log("🚀 Workers started (stable mode)");
}
