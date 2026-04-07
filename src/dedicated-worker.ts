// DedicatedWorker that runs a heartbeat and measures timing gaps.
// Also accepts a MessagePort for direct cross-tab communication.

let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
let lastBeat = performance.now();
let beatCount = 0;

// Cross-tab port received from ServiceWorker relay
let crossTabPort: MessagePort | null = null;

// Worker-only RTT measurement (no main thread in the loop)
let workerPingInterval: ReturnType<typeof setInterval> | null = null;
let workerRttMin = Infinity;
let workerRttMax = 0;
let workerRttSum = 0;
let workerRttCount = 0;
let workerRttReportInterval: ReturnType<typeof setInterval> | null = null;

function startHeartbeat(intervalMs: number) {
  lastBeat = performance.now();
  beatCount = 0;
  heartbeatInterval = setInterval(() => {
    const now = performance.now();
    const gap = now - lastBeat;
    beatCount++;
    self.postMessage({
      type: "heartbeat",
      beatCount,
      gap: Math.round(gap * 100) / 100,
      expected: intervalMs,
      drift: Math.round((gap - intervalMs) * 100) / 100,
      timestamp: now,
    });
    lastBeat = now;
  }, intervalMs);
}

function stopHeartbeat() {
  if (heartbeatInterval !== null) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
}

self.onmessage = (e: MessageEvent) => {
  const { type } = e.data;

  if (type === "start-heartbeat") {
    stopHeartbeat();
    startHeartbeat(e.data.intervalMs ?? 100);
    self.postMessage({ type: "heartbeat-started" });
  } else if (type === "stop-heartbeat") {
    stopHeartbeat();
    self.postMessage({ type: "heartbeat-stopped" });
  } else if (type === "ping") {
    // Immediate echo to measure round-trip latency
    self.postMessage({ type: "pong", sentAt: e.data.sentAt, workerTime: performance.now() });
  } else if (type === "cross-tab-port") {
    // Receive a MessagePort for direct worker-to-worker communication
    const port = e.ports[0];
    if (!port) return;
    crossTabPort = port;
    crossTabPort.onmessage = (msg: MessageEvent) => {
      if (msg.data.type === "worker-ping") {
        // Echo back immediately
        crossTabPort!.postMessage({
          type: "worker-pong",
          sentAt: msg.data.sentAt,
          respondedAt: performance.now(),
        });
      } else if (msg.data.type === "worker-pong") {
        const rtt = performance.now() - msg.data.sentAt;
        // Track stats for worker-only loop
        workerRttCount++;
        workerRttSum += rtt;
        if (rtt < workerRttMin) workerRttMin = rtt;
        if (rtt > workerRttMax) workerRttMax = rtt;
        // Forward pong to main thread for single-ping logging
        self.postMessage({
          type: "cross-tab-pong",
          sentAt: msg.data.sentAt,
          respondedAt: msg.data.respondedAt,
          receivedAt: performance.now(),
        });
      } else {
        // Forward any other message to main thread
        self.postMessage({ type: "cross-tab-recv", data: msg.data });
      }
    };
    crossTabPort.start();
    self.postMessage({ type: "cross-tab-port-ready" });
  } else if (type === "cross-tab-ping") {
    // Send a single ping through the cross-tab port
    if (crossTabPort) {
      crossTabPort.postMessage({ type: "worker-ping", sentAt: performance.now() });
    }
  } else if (type === "start-worker-ping-loop") {
    // Continuous worker-to-worker ping, measured entirely inside workers
    const intervalMs = e.data.intervalMs ?? 200;
    if (workerPingInterval !== null) clearInterval(workerPingInterval);
    if (workerRttReportInterval !== null) clearInterval(workerRttReportInterval);
    workerRttMin = Infinity;
    workerRttMax = 0;
    workerRttSum = 0;
    workerRttCount = 0;
    workerPingInterval = setInterval(() => {
      if (crossTabPort) {
        crossTabPort.postMessage({ type: "worker-ping", sentAt: performance.now() });
      }
    }, intervalMs);
    // Report summary to main thread every second
    workerRttReportInterval = setInterval(() => {
      if (workerRttCount === 0) return;
      self.postMessage({
        type: "worker-rtt-report",
        min: Math.round(workerRttMin * 100) / 100,
        max: Math.round(workerRttMax * 100) / 100,
        avg: Math.round((workerRttSum / workerRttCount) * 100) / 100,
        count: workerRttCount,
      });
      workerRttMin = Infinity;
      workerRttMax = 0;
      workerRttSum = 0;
      workerRttCount = 0;
    }, 1000);
    self.postMessage({ type: "worker-ping-loop-started" });
  } else if (type === "stop-worker-ping-loop") {
    if (workerPingInterval !== null) {
      clearInterval(workerPingInterval);
      workerPingInterval = null;
    }
    if (workerRttReportInterval !== null) {
      clearInterval(workerRttReportInterval);
      workerRttReportInterval = null;
    }
    self.postMessage({ type: "worker-ping-loop-stopped" });
  }
};
