import { test, expect } from "@playwright/test";

function waitForLog(page: import("@playwright/test").Page, pattern: RegExp, timeout = 15_000) {
  return page.locator("#log .log-entry").filter({ hasText: pattern }).first().waitFor({ timeout });
}

function getStatText(page: import("@playwright/test").Page, id: string) {
  return page.locator(`#${id}`).textContent();
}

// Wait until the beat counter reaches at least N
async function waitForBeats(page: import("@playwright/test").Page, n: number, timeout = 15_000) {
  await expect(async () => {
    const text = await getStatText(page, "stat-beats");
    expect(parseInt(text!)).toBeGreaterThanOrEqual(n);
  }).toPass({ timeout });
}

test.describe("DedicatedWorker basics", () => {
  test("worker starts and produces heartbeats", async ({ page }) => {
    await page.goto("/");
    await page.click("#btn-start");
    await waitForLog(page, /Worker heartbeat started/);
    await waitForBeats(page, 50, 10_000);
  });

  test("worker responds to ping with low latency", async ({ page }) => {
    await page.goto("/");
    await page.click("#btn-ping");
    await waitForLog(page, /PONG: rtt=/);
    const rtt = await getStatText(page, "stat-rtt");
    const rttMs = parseFloat(rtt!);
    expect(rttMs).toBeLessThan(50);
  });

  test("heartbeat can be stopped and restarted", async ({ page }) => {
    await page.goto("/");
    await page.click("#btn-start");
    await waitForLog(page, /Worker heartbeat started/);
    await waitForBeats(page, 5);

    await page.click("#btn-stop");
    await waitForLog(page, /Worker heartbeat stopped/);

    const countAfterStop = await getStatText(page, "stat-beats");
    await page.waitForTimeout(500);
    const countLater = await getStatText(page, "stat-beats");
    expect(countAfterStop).toBe(countLater);

    await page.click("#btn-start");
    await waitForLog(page, /Worker heartbeat started/);
  });
});

test.describe("Page Visibility API", () => {
  test("visibility change is detected and logged", async ({ page }) => {
    await page.goto("/");
    const visState = await getStatText(page, "stat-visibility");
    expect(visState).toBe("visible");

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        value: "hidden",
        writable: true,
        configurable: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitForLog(page, /visibilitychange: hidden/);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        value: "visible",
        writable: true,
        configurable: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitForLog(page, /visibilitychange: visible/);
  });

  test("worker heartbeat continues during simulated background", async ({ page }) => {
    await page.goto("/");
    await page.click("#btn-start");
    await waitForBeats(page, 5);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        value: "hidden",
        writable: true,
        configurable: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const beatsBefore = parseInt((await getStatText(page, "stat-beats"))!);
    await page.waitForTimeout(2000);
    const beatsAfter = parseInt((await getStatText(page, "stat-beats"))!);
    expect(beatsAfter - beatsBefore).toBeGreaterThan(10);
  });
});

test.describe("Cross-tab worker-to-worker via ServiceWorker relay", () => {
  test("two tabs establish worker-to-worker channel", async ({ context }) => {
    const tabA = await context.newPage();
    await tabA.goto("/");
    await waitForLog(tabA, /ServiceWorker registered/);
    await waitForLog(tabA, /1 tab\(s\) connected/);

    const tabB = await context.newPage();
    await tabB.goto("/");
    await waitForLog(tabB, /ServiceWorker registered/);
    await waitForLog(tabB, /2 tab\(s\) connected/);

    await waitForLog(tabA, /forwarding to DedicatedWorker/);
    await waitForLog(tabB, /forwarding to DedicatedWorker/);
    await waitForLog(tabA, /DedicatedWorker received cross-tab port/);
    await waitForLog(tabB, /DedicatedWorker received cross-tab port/);
  });

  test("worker-to-worker ping works", async ({ context }) => {
    const tabA = await context.newPage();
    await tabA.goto("/");
    await waitForLog(tabA, /1 tab\(s\) connected/);

    const tabB = await context.newPage();
    await tabB.goto("/");
    await waitForLog(tabB, /2 tab\(s\) connected/);

    await waitForLog(tabA, /DedicatedWorker received cross-tab port/);
    await waitForLog(tabB, /DedicatedWorker received cross-tab port/);

    await tabA.click("#btn-cross-ping");
    await waitForLog(tabA, /CROSS-TAB WORKER PONG: rtt=/);

    const rtt = await getStatText(tabA, "stat-cross-rtt");
    const rttMs = parseFloat(rtt!);
    expect(rttMs).toBeLessThan(100);
  });

  test("both directions of worker-to-worker ping work", async ({ context }) => {
    const tabA = await context.newPage();
    await tabA.goto("/");
    await waitForLog(tabA, /1 tab\(s\) connected/);

    const tabB = await context.newPage();
    await tabB.goto("/");
    await waitForLog(tabB, /2 tab\(s\) connected/);

    await waitForLog(tabA, /DedicatedWorker received cross-tab port/);
    await waitForLog(tabB, /DedicatedWorker received cross-tab port/);

    await tabA.click("#btn-cross-ping");
    await waitForLog(tabA, /CROSS-TAB WORKER PONG/);

    await tabB.click("#btn-cross-ping");
    await waitForLog(tabB, /CROSS-TAB WORKER PONG/);
  });

  test("worker-only ping loop measures RTT without main thread", async ({ context }) => {
    const tabA = await context.newPage();
    await tabA.goto("/");
    await waitForLog(tabA, /1 tab\(s\) connected/);

    const tabB = await context.newPage();
    await tabB.goto("/");
    await waitForLog(tabB, /2 tab\(s\) connected/);

    await waitForLog(tabA, /DedicatedWorker received cross-tab port/);
    await waitForLog(tabB, /DedicatedWorker received cross-tab port/);

    await tabA.click("#btn-start-loop");
    await waitForLog(tabA, /Worker-to-worker ping loop started/);

    // Wait for at least one RTT report (every 1s)
    await waitForLog(tabA, /WORKER-ONLY RTT:/);

    const rttText = await getStatText(tabA, "stat-worker-rtt");
    // Should show "min / avg / max ms" format
    expect(rttText).toMatch(/\d.*\/.*\d.*\/.*\d/);

    await tabA.click("#btn-stop-loop");
    await waitForLog(tabA, /ping loop stopped/);
  });

  test("heartbeat + cross-tab ping run concurrently", async ({ context }) => {
    const tabA = await context.newPage();
    await tabA.goto("/");
    await waitForLog(tabA, /1 tab\(s\) connected/);

    const tabB = await context.newPage();
    await tabB.goto("/");
    await waitForLog(tabB, /2 tab\(s\) connected/);

    await waitForLog(tabA, /DedicatedWorker received cross-tab port/);
    await waitForLog(tabB, /DedicatedWorker received cross-tab port/);

    await tabA.click("#btn-start");
    await tabB.click("#btn-start");
    await waitForLog(tabA, /Worker heartbeat started/);
    await waitForLog(tabB, /Worker heartbeat started/);

    await waitForBeats(tabA, 10);

    await tabA.click("#btn-cross-ping");
    await waitForLog(tabA, /CROSS-TAB WORKER PONG/);

    const beatsA = parseInt((await getStatText(tabA, "stat-beats"))!);
    expect(beatsA).toBeGreaterThan(10);
  });
});

test.describe("Background throttling measurement", () => {
  test("worker heartbeat timing is measurable in foreground", async ({ page }) => {
    await page.goto("/");
    await page.click("#btn-start");
    await page.waitForTimeout(3000);

    const maxGap = await getStatText(page, "stat-max-gap");
    const maxGapMs = parseFloat(maxGap!);
    expect(maxGapMs).toBeLessThan(500);
    expect(maxGapMs).toBeGreaterThan(0);

    const beats = parseInt((await getStatText(page, "stat-beats"))!);
    expect(beats).toBeGreaterThan(20);
    expect(beats).toBeLessThan(40);
  });

  test("worker heartbeat drift is low in foreground", async ({ page }) => {
    await page.goto("/");
    await page.click("#btn-start");
    await page.waitForTimeout(2000);

    const warnEntries = await page.locator("#log .log-entry.warn").count();
    expect(warnEntries).toBe(0);
  });
});
