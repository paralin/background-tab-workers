# background-tab-workers

Investigating what happens to DedicatedWorkers and MessagePorts when a tab
is backgrounded. This prototype measures timing, latency, and throttling
behavior across browsers.

## Questions

1. **Does a DedicatedWorker get throttled when its tab is backgrounded?**
   Browsers throttle `setInterval`/`setTimeout` on background tabs (typically
   to 1s minimum intervals). Does this apply to the worker's own timers, or
   only to the main thread?

2. **Does the Page Visibility API reliably tell us when throttling will
   happen?** Can we use `document.visibilityState` and the `visibilitychange`
   event to predict when a worker will start getting throttled? Is the timing
   consistent across Chrome, Firefox, and Safari?

3. **Does a MessagePort channel between main thread and worker get slower or
   stop when the tab is backgrounded?** If the main thread is throttled but
   the worker isn't, does the port between them become a bottleneck?

4. **Can we pass a MessagePort from a ServiceWorker to a DedicatedWorker?**
   The flow is: ServiceWorker creates a MessageChannel, sends port1 to Tab A,
   port2 to Tab B. Each tab forwards its port into its own DedicatedWorker.
   The two DedicatedWorkers then talk directly through the channel.

5. **Does the worker-to-worker channel get throttled if one or both tabs
   are backgrounded?** If two DedicatedWorkers are talking through a
   MessagePort, and one tab is backgrounded, does the worker on the
   backgrounded tab slow down? Does the channel itself get throttled? What
   about when both tabs are backgrounded?

6. **What other throttling mechanisms exist?** Chrome has "aggressive
   throttling" after 5 minutes of background. Some browsers freeze tabs
   entirely. How do workers behave under each regime?

## Findings (macOS, both tabs backgrounded, 30s benchmark)

Test setup: two tabs open, both backgrounded (switched to a blank tab, then
switched away from the browser entirely).

### DedicatedWorker timers: Chrome and Firefox unthrottled, Safari throttled

The 100ms `setInterval` inside the worker:

                        Chrome 146      Firefox 149     Safari 26.2
    Total beats         304             293             187
    Gap avg             100.02ms        102.13ms        160.03ms
    Gap max             105ms           115ms           200ms
    Max drift           5ms             15ms            100ms
    Drift > 50ms        0               0               112

Chrome and Firefox leave worker timers completely alone when backgrounded.
Safari aggressively throttles DedicatedWorker timers, clamping them to
roughly 200ms minimum intervals. Of 187 beats, 112 (60%) had drift > 50ms.
Many gaps land at exactly 200ms, suggesting WebKit doubles the requested
interval or snaps to a 200ms scheduling quantum for backgrounded workers.

### Worker-to-worker MessagePort RTT

Two DedicatedWorkers on different backgrounded tabs, talking through a
`MessagePort` relayed via ServiceWorker. Measured entirely inside the
workers with no main thread in the loop:

                        Chrome 146      Firefox 149     Safari 26.2
    RTT min             0.10ms          0.00ms          1.00ms
    RTT max             1.40ms          2.00ms          9.00ms
    RTT avg             0.69ms          0.55ms          2.25ms

Chrome and Firefox achieve sub-millisecond RTT, completely unaffected by
backgrounding. Safari is 3-4x slower at 2.25ms avg with spikes to 9ms.
Still fast in absolute terms, but the higher baseline and variability
suggest WebKit applies some scheduling overhead to backgrounded worker
message delivery.

Note: Firefox and Safari round `performance.now()` to integer milliseconds
inside workers. Firefox's 0ms readings are sub-ms pongs within the same
tick. Safari's 1ms floor may mask sub-ms performance.

### Main thread postMessage delivery delay

The same ping/pong but with the final timestamp on the main thread
(worker A -> worker B -> worker A -> main A):

                        Chrome 146      Firefox 149     Safari 26.2
    RTT min             77.70ms         76.00ms         100.00ms
    RTT max             81.20ms         98.00ms         197.00ms
    RTT avg             78.65ms         77.81ms         115.30ms

Chrome and Firefox batch worker->main delivery at a consistent ~78ms
interval. Safari's delivery delay is higher (115ms avg) and much more
variable (100-197ms range), which tracks with its overall more aggressive
background throttling.

### Main-to-worker RTT

                        Chrome 146      Firefox 149     Safari 26.2
    RTT avg             0.32ms          0.57ms          1.27ms
    RTT max             0.70ms          4.00ms          5.00ms
    Pongs received      30              28              11

This appears sub-millisecond because both timestamps happen on the same
main thread during the same wakeup window. The round-trip fits within a
single wakeup, so it doesn't reflect actual throttling. The telling number
is pongs received: Chrome and Firefox received 28-30 pongs from 30 seconds
of 500ms-interval pings (near perfect). Safari received only 11, meaning
the main thread timer was firing roughly once every 3 seconds instead of
every 500ms. Safari throttles background tab main-thread timers far more
aggressively than Chrome or Firefox.

### Cross-browser comparison

    Metric                      Chrome 146      Firefox 149     Safari 26.2
    Worker timer throttled?     No              No              YES (~200ms)
    Worker-to-worker RTT        0.69ms          0.55ms          2.25ms
    Worker -> main delivery     ~78ms           ~78ms           ~115ms
    Main thread timer rate      500ms (ok)      500ms (ok)      ~3s (!!!)
    Visibility API              Immediate       Immediate       Immediate

### Practical implications

- **Chrome and Firefox**: keep all communication in workers. MessagePort
  between two DedicatedWorkers is sub-millisecond even when both tabs are
  fully backgrounded. Workers are completely unthrottled.

- **Safari**: DedicatedWorker timers ARE throttled when backgrounded (to
  ~200ms minimum). Worker-to-worker MessagePort still works but is 3-4x
  slower. The main thread is heavily throttled (timers fire at ~3s
  intervals instead of the requested 500ms). If you need reliable timing
  on Safari, you cannot rely on worker `setInterval` in background tabs.

- **All browsers**: the Page Visibility API fires reliably and immediately.
  Use it to detect backgrounding and adapt strategy per browser. Consider
  using `requestAnimationFrame` fallback detection or UA sniffing to
  determine if worker throttling is in effect.

- **Cross-tab architecture**: the ServiceWorker -> DedicatedWorker
  MessagePort relay works in all three browsers. Even Safari's throttled
  2.25ms worker RTT is fast enough for most real-time use cases. The main
  bottleneck on Safari is the main thread, not the workers.

## Architecture

```
Tab A (main thread)           Tab B (main thread)
  |                              |
  | postMessage                  | postMessage
  v                              v
DedicatedWorker A             DedicatedWorker B
  |                              |
  |---- MessagePort (direct) ----|
        (via ServiceWorker
         relay at setup)
```

The ServiceWorker only participates during setup. After the MessageChannel
ports are distributed and forwarded into DedicatedWorkers, the SW steps
aside. The two workers talk directly.

### What we measure

- **Worker heartbeat drift**: 100ms `setInterval` inside the worker. Tracks
  actual gap between beats and flags drift > 50ms.
- **Worker-only RTT**: ping/pong measured entirely inside the workers, no
  main thread in the measurement loop.
- **Cross-tab RTT (via main)**: same ping/pong but with final timestamp on
  the main thread, to measure worker->main delivery delay.
- **Main-to-worker RTT**: ping/pong between main thread and its own worker.
- **Max gap**: largest interval between consecutive heartbeats.
- **Visibility transitions**: every `visibilitychange` event with timing.

## Running

```
bun install
bun run dev
```

Open two tabs. Both auto-connect via the ServiceWorker. Use the benchmark
button to run a 30-second automated test that measures all metrics and
exports results to a downloadable `.txt` file.

For manual testing, click "Start Heartbeat" and "Start Worker Ping Loop",
then background the tab for 10+ seconds. Check the stats when you return.

## Tests

```
bun run test
```

Playwright tests verify the mechanics across Chromium, Firefox, and WebKit.
Playwright can't truly background a tab (headless), so throttling behavior
must be tested manually in a visible browser.

## Files

- `src/main.ts` - tab UI, visibility tracking, stats display, benchmark runner
- `src/dedicated-worker.ts` - heartbeat, ping/pong, worker-only RTT loop
- `public/service-worker.js` - stateless port relay between tabs
- `results/` - benchmark output files from real browser tests
