import http from "http";
import app from "./server.js";
import { patch, startWorkers } from "./optimizer.js";

// 1. APPLY OPTIMIZER
patch(app);

// 2. CREATE SERVER
const server = http.createServer(app);

// 3. START LISTENING
const PORT = process.env.PORT || 10000;

server.listen(PORT, () => {
  console.log("🚀 Server running on port", PORT);
});

// 4. START WORKERS (DELAYED SAFE BOOT)
setTimeout(() => {
  startWorkers();
}, 3000);

console.log("🚀 System booted via start.js");
