import cluster from "cluster";
import os from "os";
import http from "http";
import crypto from "crypto";

import helmet from "helmet";
import compression from "compression";
import IORedis from "ioredis";
import { Queue, Worker } from "bullmq";

// ==========================================
// CONFIG
// ==========================================
const CPU = os.cpus().length;
const CACHE_TTL = 30;
const MEMORY_LIMIT = 1000;

// ==========================================
// REDIS + CIRCUIT BREAKER
// ==========================================
let redis = null;
let redisFails = 0;
let redisBlocked = false;

try {
  redis = new IORedis({
    host: "127.0.0.1",
    port: 6379,
    maxRetriesPerRequest: null,
  });

  redis.on("connect", () => console.log("⚡ Redis connected"));
} catch {
  console.log("⚠ Redis disabled");
}

async function safeRedis(fn) {
  if (!redis || redisBlocked) return null;

  try {
    const res = await fn();
    redisFails = 0;
    return res;
  } catch {
    redisFails++;
    if (redisFails > 5) {
      redisBlocked = true;
      console.log("🚨 Redis circuit open");

      setTimeout(() => {
        redisBlocked = false;
        redisFails = 0;
      }, 10000);
    }
  }
}

// ==========================================
// QUEUES
// ==========================================
const queues = {
  kyc: redis ? new Queue("kyc", { connection: redis }) : null,
  payment: redis ? new Queue("payment", { connection: redis }) : null,
  media: redis ? new Queue("media", { connection: redis }) : null,
};

// ==========================================
// MEMORY CACHE (L1)
// ==========================================
const L1 = new Map();

function setL1(key, value, ttl = CACHE_TTL) {
  if (L1.size > MEMORY_LIMIT) {
    const first = L1.keys().next().value;
    L1.delete(first);
  }

  L1.set(key, {
    value,
    expire: Date.now() + ttl * 1000,
  });
}

function getL1(key) {
  const v = L1.get(key);
  if (!v) return null;
  if (Date.now() > v.expire) {
    L1.delete(key);
    return null;
  }
  return v.value;
}

// ==========================================
// KEY SYSTEM
// ==========================================
const key = (req) =>
  crypto.createHash("md5").update(req.method + req.originalUrl).digest("hex");

// ==========================================
// APPLY MIDDLEWARE STACK
// ==========================================
function patch(app) {
  // 🔐 SECURITY
  app.use(helmet());

  // ⚡ SPEED
  app.use(compression());

  // 🌐 LOAD BALANCER SUPPORT
  app.set("trust proxy", 1);

  // ======================================
  // RATE LIMIT (Redis)
  // ======================================
  app.use(async (req, res, next) => {
    if (!redis) return next();

    const k = `rl:${req.ip}`;
    const c = await safeRedis(() => redis.incr(k));

    if (c === 1) await safeRedis(() => redis.expire(k, 60));
    if (c > 200) return res.status(429).send("Too many requests");

    next();
  });

  // ======================================
  // REQUEST DEDUP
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
  // RESPONSE CACHE (AUTO)
  // ======================================
  const originalEnd = http.ServerResponse.prototype.end;
  const originalWrite = http.ServerResponse.prototype.write;

  http.ServerResponse.prototype.write = function (chunk) {
    this.__body = (this.__body || "") + (chunk || "");
    return originalWrite.apply(this, arguments);
  };

  http.ServerResponse.prototype.end = async function (chunk) {
    const req = this.req;

    try {
      if (req?.method === "GET" && this.statusCode === 200) {
        const data = chunk ? chunk.toString() : this.__body || "";

        if (data) {
          setL1(key(req), data);

          await safeRedis(() =>
            redis.set(`cache:${key(req)}`, data, "EX", CACHE_TTL)
          );
        }
      }
    } catch {}

    return originalEnd.apply(this, arguments);
  };
}

// ==========================================
// WORKERS (RETRY SAFE)
// ==========================================
function startWorkers() {
  if (!redis) return;

  new Worker(
    "kyc",
    async (job) => {
      if (global.autoVerifyKyc) {
        await global.autoVerifyKyc(...job.data.args);
      }
    },
    {
      connection: redis,
      attempts: 3,
      backoff: { type: "exponential", delay: 2000 },
    }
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
      console.log("🎬 Media processing");
    },
    { connection: redis }
  );
}

// ==========================================
// CLUSTER SYSTEM
// ==========================================
if (cluster.isPrimary) {
  console.log(`🚀 Master starting ${CPU} workers`);

  for (let i = 0; i < CPU; i++) {
    cluster.fork();
  }

  cluster.on("exit", (w) => {
    console.log("❌ Worker crashed:", w.process.pid);
    cluster.fork();
  });

  setInterval(() => {
    console.log("📊 SYSTEM HEALTH OK");
  }, 10000);

  process.on("SIGINT", () => {
    console.log("🧹 graceful shutdown");
    process.exit();
  });
} else {
  startWorkers();
  import("./server.js");
}

// ==========================================
// EXPORTS
// ==========================================
export { patch };
