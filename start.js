import "./server.js";
import { startWorkers } from "./optimizer.js";

setTimeout(() => {
  startWorkers();
}, 3000);

console.log("🚀 System booted via start.js");
