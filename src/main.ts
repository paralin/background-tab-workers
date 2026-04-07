import "./style.css";

const tabId = crypto.randomUUID().slice(0, 8);

// --- Logging ---

const logEl = document.createElement("div");
logEl.id = "log";

function log(msg: string, cls: string = "info") {
  const entry = document.createElement("div");
  entry.className = `log-entry ${cls}`;
  const ts = new Date().toISOString().slice(11, 23);
  entry.innerHTML = `<span class="ts">${ts}</span> ${msg}`;
  logEl.appendChild(entry);
  // Keep log manageable
  while (logEl.childElementCount > 500) {
    logEl.firstElementChild?.remove();
  }
  logEl.scrollTop = logEl.scrollHeight;
}

// --- UI ---

document.querySelector<HTMLDivElement>("#app")!.innerHTML = `
  <h1>Background Tab Workers <small>tab:${tabId}</small></h1>
  <div id="visibility-status" class="status">Visibility: visible</div>
  <div id="worker-status" class="status">Worker: not started</div>
  <div id="sw-status" class="status">ServiceWorker: registering...</div>

  <div class="controls">
    <button id="btn-start">Start Heartbeat (100ms)</button>
    <button id="btn-stop" disabled>Stop Heartbeat</button>
    <button id="btn-ping">Ping Worker</button>
    <button id="btn-cross-ping" disabled>Cross-Tab Worker Ping</button>
    <button id="btn-start-loop" disabled>Start Worker Ping Loop</button>
    <button id="btn-stop-loop" disabled>Stop Ping Loop</button>
    <button id="btn-benchmark" disabled>Run 30s Benchmark + Export</button>
  </div>

  <div class="stats">
    <div class="stat-card">
      <div class="label">Worker Heartbeat Drift</div>
      <div class="value" id="stat-drift">--</div>
    </div>
    <div class="stat-card">
      <div class="label">Main-Worker RTT</div>
      <div class="value" id="stat-rtt">--</div>
    </div>
    <div class="stat-card">
      <div class="label">Max Heartbeat Gap</div>
      <div class="value" id="stat-max-gap">--</div>
    </div>
    <div class="stat-card">
      <div class="label">Cross-Tab Worker RTT (via main)</div>
      <div class="value" id="stat-cross-rtt">--</div>
    </div>
    <div class="stat-card">
      <div class="label">Worker-Only RTT (min/avg/max)</div>
      <div class="value" id="stat-worker-rtt">--</div>
    </div>
    <div class="stat-card">
      <div class="label">Visibility State</div>
      <div class="value" id="stat-visibility">visible</div>
    </div>
    <div class="stat-card">
      <div class="label">Heartbeats Received</div>
      <div class="value" id="stat-beats">0</div>
    </div>
  </div>
`;
document.querySelector<HTMLDivElement>("#app")!.appendChild(logEl);

const visStatus = document.getElementById("visibility-status")!;
const workerStatus = document.getElementById("worker-status")!;
const swStatus = document.getElementById("sw-status")!;
const btnStart = document.getElementById("btn-start") as HTMLButtonElement;
const btnStop = document.getElementById("btn-stop") as HTMLButtonElement;
const btnPing = document.getElementById("btn-ping") as HTMLButtonElement;
const btnCrossPing = document.getElementById("btn-cross-ping") as HTMLButtonElement;
const btnStartLoop = document.getElementById("btn-start-loop") as HTMLButtonElement;
const btnStopLoop = document.getElementById("btn-stop-loop") as HTMLButtonElement;
const btnBenchmark = document.getElementById("btn-benchmark") as HTMLButtonElement;
const statDrift = document.getElementById("stat-drift")!;
const statRtt = document.getElementById("stat-rtt")!;
const statMaxGap = document.getElementById("stat-max-gap")!;
const statCrossRtt = document.getElementById("stat-cross-rtt")!;
const statWorkerRtt = document.getElementById("stat-worker-rtt")!;
const statVisibility = document.getElementById("stat-visibility")!;
const statBeats = document.getElementById("stat-beats")!;

// --- Data collection for benchmark export ---

interface HeartbeatSample {
  time: number;
  beatCount: number;
  gap: number;
  drift: number;
}

interface VisibilityEvent {
  time: number;
  state: string;
  elapsed: number;
}

interface WorkerRttSample {
  time: number;
  min: number;
  avg: number;
  max: number;
  count: number;
}

interface CrossTabPongSample {
  time: number;
  rtt: number;
}

const samples = {
  heartbeats: [] as HeartbeatSample[],
  visibility: [] as VisibilityEvent[],
  workerRtt: [] as WorkerRttSample[],
  crossTabPongs: [] as CrossTabPongSample[],
  mainWorkerPongs: [] as { time: number; rtt: number }[],
};

let benchmarkRunning = false;

// --- Page Visibility API ---

let lastVisibilityChange = performance.now();

document.addEventListener("visibilitychange", () => {
  const state = document.visibilityState;
  const elapsed = Math.round(performance.now() - lastVisibilityChange);
  lastVisibilityChange = performance.now();
  visStatus.textContent = `Visibility: ${state}`;
  visStatus.className = `status ${state === "visible" ? "connected" : "hidden"}`;
  statVisibility.textContent = state;
  log(`visibilitychange: ${state} (after ${elapsed}ms)`, "visibility");
  if (benchmarkRunning) {
    samples.visibility.push({ time: Date.now(), state, elapsed });
  }
});

// --- DedicatedWorker ---

let maxGap = 0;
let totalBeats = 0;

const worker = new Worker(new URL("./dedicated-worker.ts", import.meta.url), {
  type: "module",
});

worker.onmessage = (e: MessageEvent) => {
  const { type } = e.data;

  if (type === "heartbeat") {
    totalBeats++;
    const { gap, drift, beatCount } = e.data;
    statDrift.textContent = `${drift}ms`;
    statBeats.textContent = String(totalBeats);
    if (gap > maxGap) {
      maxGap = gap;
      statMaxGap.textContent = `${Math.round(maxGap)}ms`;
    }
    if (benchmarkRunning) {
      samples.heartbeats.push({ time: Date.now(), beatCount, gap, drift });
    }
    // Only log notable drift (> 50ms) or every 50th beat to avoid spam
    if (Math.abs(drift) > 50) {
      log(`HEARTBEAT #${beatCount}: gap=${Math.round(gap)}ms drift=${drift}ms (THROTTLED?)`, "warn");
    } else if (beatCount % 50 === 0) {
      log(`HEARTBEAT #${beatCount}: gap=${Math.round(gap)}ms drift=${drift}ms`, "heartbeat");
    }
  } else if (type === "heartbeat-started") {
    workerStatus.textContent = "Worker: heartbeat running";
    workerStatus.className = "status connected";
    log("Worker heartbeat started", "success");
  } else if (type === "heartbeat-stopped") {
    workerStatus.textContent = "Worker: heartbeat stopped";
    workerStatus.className = "status";
    log("Worker heartbeat stopped", "info");
  } else if (type === "pong") {
    const rtt = performance.now() - e.data.sentAt;
    statRtt.textContent = `${Math.round(rtt * 100) / 100}ms`;
    log(`PONG: rtt=${Math.round(rtt * 100) / 100}ms`, "latency");
    if (benchmarkRunning) {
      samples.mainWorkerPongs.push({ time: Date.now(), rtt });
    }
  } else if (type === "cross-tab-port-ready") {
    log("DedicatedWorker received cross-tab port, ready for worker-to-worker", "success");
    btnCrossPing.disabled = false;
    btnStartLoop.disabled = false;
    btnBenchmark.disabled = false;
  } else if (type === "cross-tab-pong") {
    const totalRtt = performance.now() - e.data.sentAt;
    statCrossRtt.textContent = `${Math.round(totalRtt * 100) / 100}ms`;
    log(`CROSS-TAB WORKER PONG: rtt=${Math.round(totalRtt * 100) / 100}ms`, "latency");
    if (benchmarkRunning) {
      samples.crossTabPongs.push({ time: Date.now(), rtt: totalRtt });
    }
  } else if (type === "worker-rtt-report") {
    const { min, avg, max, count } = e.data;
    statWorkerRtt.textContent = `${min} / ${avg} / ${max}ms`;
    log(`WORKER-ONLY RTT: min=${min}ms avg=${avg}ms max=${max}ms (${count} pings)`, "latency");
    if (benchmarkRunning) {
      samples.workerRtt.push({ time: Date.now(), min, avg, max, count });
    }
  } else if (type === "worker-ping-loop-started") {
    log("Worker-to-worker ping loop started (measured inside workers only)", "success");
  } else if (type === "worker-ping-loop-stopped") {
    log("Worker-to-worker ping loop stopped", "info");
  } else if (type === "cross-tab-recv") {
    log(`CROSS-TAB RECV: ${JSON.stringify(e.data.data)}`, "info");
  }
};

// --- ServiceWorker (for cross-tab port relay) ---

navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
  const { type } = e.data;

  if (type === "tab-count") {
    swStatus.textContent = `ServiceWorker: ${e.data.count} tab(s)`;
    swStatus.className = "status connected";
    log(`ServiceWorker reports ${e.data.count} tab(s) connected`, "info");
  } else if (type === "direct-port") {
    const port = e.ports[0];
    if (port) {
      log(`Received cross-tab port from SW (peer: ${e.data.peerId}), forwarding to DedicatedWorker`, "success");
      // Forward the port to our DedicatedWorker
      worker.postMessage({ type: "cross-tab-port" }, [port]);
    }
  } else if (type === "peer-gone") {
    log(`Peer ${e.data.peerId} disconnected`, "info");
  }
});

async function registerSW() {
  try {
    const reg = await navigator.serviceWorker.register("/service-worker.js");
    log("ServiceWorker registered", "info");

    const sw = reg.active || reg.installing || reg.waiting;
    if (!sw) {
      log("No ServiceWorker instance found", "error");
      return;
    }

    if (sw.state === "activated") {
      sw.postMessage({ type: "hello" });
    } else {
      sw.addEventListener("statechange", () => {
        if (sw.state === "activated") {
          sw.postMessage({ type: "hello" });
        }
      });
    }
  } catch (err) {
    log(`ServiceWorker registration failed: ${err}`, "error");
    swStatus.textContent = "ServiceWorker: failed";
  }
}

registerSW();

window.addEventListener("beforeunload", () => {
  navigator.serviceWorker.controller?.postMessage({ type: "goodbye" });
});

// --- Controls ---

btnStart.addEventListener("click", () => {
  maxGap = 0;
  totalBeats = 0;
  statMaxGap.textContent = "--";
  statBeats.textContent = "0";
  worker.postMessage({ type: "start-heartbeat", intervalMs: 100 });
  btnStart.disabled = true;
  btnStop.disabled = false;
});

btnStop.addEventListener("click", () => {
  worker.postMessage({ type: "stop-heartbeat" });
  btnStart.disabled = false;
  btnStop.disabled = true;
});

btnPing.addEventListener("click", () => {
  worker.postMessage({ type: "ping", sentAt: performance.now() });
});

btnCrossPing.addEventListener("click", () => {
  worker.postMessage({ type: "cross-tab-ping" });
});

btnStartLoop.addEventListener("click", () => {
  worker.postMessage({ type: "start-worker-ping-loop", intervalMs: 200 });
  btnStartLoop.disabled = true;
  btnStopLoop.disabled = false;
});

btnStopLoop.addEventListener("click", () => {
  worker.postMessage({ type: "stop-worker-ping-loop" });
  btnStartLoop.disabled = false;
  btnStopLoop.disabled = true;
});

// --- Benchmark ---

// Enable benchmark once cross-tab is ready
// (btnBenchmark.disabled is set to false alongside btnCrossPing)

btnBenchmark.addEventListener("click", async () => {
  const durationMs = 30_000;
  const pingIntervalMs = 500;

  // Reset
  samples.heartbeats = [];
  samples.visibility = [];
  samples.workerRtt = [];
  samples.crossTabPongs = [];
  samples.mainWorkerPongs = [];

  benchmarkRunning = true;
  btnBenchmark.disabled = true;
  btnBenchmark.textContent = "Benchmark running... background this tab now!";
  log("=== BENCHMARK STARTED (30s) - background this tab now! ===", "warn");

  // Start heartbeat
  maxGap = 0;
  totalBeats = 0;
  statMaxGap.textContent = "--";
  statBeats.textContent = "0";
  worker.postMessage({ type: "start-heartbeat", intervalMs: 100 });
  btnStart.disabled = true;
  btnStop.disabled = false;

  // Start worker ping loop
  worker.postMessage({ type: "start-worker-ping-loop", intervalMs: 200 });
  btnStartLoop.disabled = true;
  btnStopLoop.disabled = false;

  // Also ping main-to-worker and cross-tab periodically
  const mainPingTimer = setInterval(() => {
    worker.postMessage({ type: "ping", sentAt: performance.now() });
    worker.postMessage({ type: "cross-tab-ping" });
  }, pingIntervalMs);

  await new Promise((r) => setTimeout(r, durationMs));

  // Stop everything
  clearInterval(mainPingTimer);
  worker.postMessage({ type: "stop-heartbeat" });
  worker.postMessage({ type: "stop-worker-ping-loop" });
  btnStart.disabled = false;
  btnStop.disabled = true;
  btnStartLoop.disabled = false;
  btnStopLoop.disabled = true;
  benchmarkRunning = false;

  log("=== BENCHMARK COMPLETE - exporting data ===", "warn");

  // Build report
  const browser = navigator.userAgent;
  const now = new Date().toISOString();

  let report = `Background Tab Workers Benchmark\n`;
  report += `Date: ${now}\n`;
  report += `Browser: ${browser}\n`;
  report += `Tab ID: ${tabId}\n`;
  report += `Duration: ${durationMs / 1000}s\n`;
  report += `\n`;

  // Summary stats
  const hb = samples.heartbeats;
  if (hb.length > 0) {
    const gaps = hb.map((h) => h.gap);
    const drifts = hb.map((h) => Math.abs(h.drift));
    report += `=== HEARTBEAT (100ms interval) ===\n`;
    report += `Total beats: ${hb.length}\n`;
    report += `Gap min: ${Math.min(...gaps).toFixed(2)}ms\n`;
    report += `Gap max: ${Math.max(...gaps).toFixed(2)}ms\n`;
    report += `Gap avg: ${(gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(2)}ms\n`;
    report += `Abs drift max: ${Math.max(...drifts).toFixed(2)}ms\n`;
    report += `Beats with drift > 50ms: ${drifts.filter((d) => d > 50).length}\n`;
    report += `Beats with drift > 1000ms: ${drifts.filter((d) => d > 1000).length}\n`;
    report += `\n`;
  }

  const vis = samples.visibility;
  if (vis.length > 0) {
    report += `=== VISIBILITY CHANGES ===\n`;
    for (const v of vis) {
      report += `  ${new Date(v.time).toISOString().slice(11, 23)} ${v.state} (after ${v.elapsed}ms)\n`;
    }
    report += `\n`;
  }

  const wrtt = samples.workerRtt;
  if (wrtt.length > 0) {
    const mins = wrtt.map((r) => r.min);
    const maxs = wrtt.map((r) => r.max);
    const avgs = wrtt.map((r) => r.avg);
    report += `=== WORKER-ONLY RTT (no main thread) ===\n`;
    report += `Report intervals: ${wrtt.length}\n`;
    report += `Overall min: ${Math.min(...mins).toFixed(2)}ms\n`;
    report += `Overall max: ${Math.max(...maxs).toFixed(2)}ms\n`;
    report += `Overall avg: ${(avgs.reduce((a, b) => a + b, 0) / avgs.length).toFixed(2)}ms\n`;
    report += `\n`;
  }

  const ctPongs = samples.crossTabPongs;
  if (ctPongs.length > 0) {
    const rtts = ctPongs.map((p) => p.rtt);
    report += `=== CROSS-TAB RTT (via main thread) ===\n`;
    report += `Pongs received: ${ctPongs.length}\n`;
    report += `Min: ${Math.min(...rtts).toFixed(2)}ms\n`;
    report += `Max: ${Math.max(...rtts).toFixed(2)}ms\n`;
    report += `Avg: ${(rtts.reduce((a, b) => a + b, 0) / rtts.length).toFixed(2)}ms\n`;
    report += `\n`;
  }

  const mwPongs = samples.mainWorkerPongs;
  if (mwPongs.length > 0) {
    const rtts = mwPongs.map((p) => p.rtt);
    report += `=== MAIN-TO-WORKER RTT ===\n`;
    report += `Pongs received: ${mwPongs.length}\n`;
    report += `Min: ${Math.min(...rtts).toFixed(2)}ms\n`;
    report += `Max: ${Math.max(...rtts).toFixed(2)}ms\n`;
    report += `Avg: ${(rtts.reduce((a, b) => a + b, 0) / rtts.length).toFixed(2)}ms\n`;
    report += `\n`;
  }

  // Raw data sections
  report += `=== RAW HEARTBEAT DATA ===\n`;
  report += `time,beatCount,gap,drift\n`;
  for (const h of hb) {
    report += `${h.time},${h.beatCount},${h.gap},${h.drift}\n`;
  }
  report += `\n`;

  report += `=== RAW WORKER-ONLY RTT DATA ===\n`;
  report += `time,min,avg,max,count\n`;
  for (const r of wrtt) {
    report += `${r.time},${r.min},${r.avg},${r.max},${r.count}\n`;
  }
  report += `\n`;

  report += `=== RAW CROSS-TAB PONG DATA ===\n`;
  report += `time,rtt\n`;
  for (const p of ctPongs) {
    report += `${p.time},${p.rtt.toFixed(2)}\n`;
  }
  report += `\n`;

  report += `=== RAW MAIN-WORKER PONG DATA ===\n`;
  report += `time,rtt\n`;
  for (const p of mwPongs) {
    report += `${p.time},${p.rtt.toFixed(2)}\n`;
  }

  // Download
  const blob = new Blob([report], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const browserShort = /Firefox/i.test(browser) ? "firefox" : /Chrome/i.test(browser) ? "chrome" : /Safari/i.test(browser) ? "safari" : "unknown";
  a.href = url;
  a.download = `benchmark-${browserShort}-${tabId}-${Date.now()}.txt`;
  a.click();
  URL.revokeObjectURL(url);

  btnBenchmark.textContent = "Run 30s Benchmark + Export";
  btnBenchmark.disabled = false;
  log(`Exported to ${a.download}`, "success");
});
