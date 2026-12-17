#!/usr/bin/env node
/**
 * Reusable frontend + backend performance benchmark for Samrat Workflow.
 *
 * Modes:
 *   Local production build (zero SAP / zero Supabase required):
 *     node scripts/benchmark-app.mjs --local [--dist .next-bench] [--json out.json]
 *
 *   Deployed environment (strictly read-only GETs; optional SAP read-only probes):
 *     node scripts/benchmark-app.mjs --url https://your-app.example \
 *       --email you@company.com --password "..." [--case-id UUID] [--include-sap] [--json out.json]
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

function parseArgs(argv) {
  const args = {
    local: false,
    dist: process.env.SAMRAT_NEXT_DIST_DIR || ".next",
    url: "",
    email: "",
    password: "",
    cookie: "",
    caseId: "",
    includeSap: false,
    runs: 10,
    noBrowser: false,
    json: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--local") args.local = true;
    else if (a === "--dist") args.dist = argv[++i] || args.dist;
    else if (a === "--url") args.url = (argv[++i] || "").replace(/\/+$/, "");
    else if (a === "--email") args.email = argv[++i] || "";
    else if (a === "--password") args.password = argv[++i] || "";
    else if (a === "--cookie") args.cookie = argv[++i] || "";
    else if (a === "--case-id") args.caseId = argv[++i] || "";
    else if (a === "--include-sap") args.includeSap = true;
    else if (a === "--runs") args.runs = Math.max(1, Number(argv[++i]) || 10);
    else if (a === "--no-browser") args.noBrowser = true;
    else if (a === "--json") args.json = argv[++i] || "";
  }
  if (!args.local && !args.url) args.local = true;
  return args;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForUrl(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: "manual" });
      if (res.status < 500) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

async function signInAndGetCookies(baseUrl, email, password, localSupabaseUrl = "") {
  const cfgRes = await fetch(`${baseUrl}/api/runtime-config`);
  const cfgText = await cfgRes.text();
  const keyMatch = cfgText.match(/publishableKey:\s*"([^"]*)"/);
  const urlMatch = cfgText.match(/supabaseUrl:\s*"([^"]*)"/);
  const publishableKey = keyMatch?.[1] || "preview-publishable-only";
  const supabaseUrl = localSupabaseUrl || urlMatch?.[1] || `${baseUrl}/api/auth`;

  const tokenUrl = supabaseUrl.endsWith("/api/auth")
    ? `${supabaseUrl}/v1/token?grant_type=password`
    : `${supabaseUrl.replace(/\/+$/, "")}/auth/v1/token?grant_type=password`;

  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: publishableKey,
    },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    throw new Error(
      `Sign-in failed (${res.status}) at ${tokenUrl}: ${await res.text()}`,
    );
  }
  const session = await res.json();
  const token = session.access_token;
  if (!token) throw new Error("Sign-in succeeded but returned no access_token.");

  // Matches SUPABASE_AUTH_COOKIE_NAME = "samrat-auth-token" in src/lib/supabase/config.ts
  const cookieValue = `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`;
  return {
    accessToken: token,
    cookieHeader: `samrat-auth-token=${cookieValue}`,
    cookieObject: {
      name: "samrat-auth-token",
      value: cookieValue,
    },
  };
}

async function measureApiEndpoint(baseUrl, endpoint, headers, runs) {
  const url = `${baseUrl}${endpoint}`;
  const samples = [];
  let status = 0;
  let bytes = 0;
  let serverTiming = "";
  let cacheControl = "";

  for (let i = 0; i < runs + 1; i++) {
    const t0 = performance.now();
    const res = await fetch(url, { headers, redirect: "manual" });
    const buf = await res.arrayBuffer();
    const dt = performance.now() - t0;
    status = res.status;
    bytes = buf.byteLength;
    serverTiming = res.headers.get("server-timing") || serverTiming;
    cacheControl = res.headers.get("cache-control") || cacheControl;
    samples.push(dt);
  }

  const coldMs = samples[0];
  const warm = samples.slice(1).sort((a, b) => a - b);
  return {
    endpoint,
    status,
    bytes,
    coldMs: round1(coldMs),
    p50Ms: round1(percentile(warm, 50)),
    p95Ms: round1(percentile(warm, 95)),
    minMs: round1(warm[0] ?? coldMs),
    maxMs: round1(warm[warm.length - 1] ?? coldMs),
    cacheControl,
    serverTiming: serverTiming || null,
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || "CDP error"));
        else resolve(msg.result);
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of set) fn(msg.params);
        }
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }
  close() {
    this.ws.close();
  }
}

async function runBrowserBenchmarks(baseUrl, auth, routes) {
  const chromePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
  if (!chromePath) {
    return { skipped: "Chrome binary not found" };
  }
  const debugPort = await freePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "samrat-bench-chrome-"));
  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-background-networking",
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  try {
    await waitForUrl(`http://127.0.0.1:${debugPort}/json/version`, 15_000);
    const pagesRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const pages = await pagesRes.json();
    const target = pages.find((p) => p.type === "page") || pages[0];
    if (!target?.webSocketDebuggerUrl) {
      throw new Error("Could not find Chrome page target.");
    }

    const cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Performance.enable");

    const parsedBase = new URL(baseUrl);
    if (auth.cookieObject) {
      await cdp.send("Network.setCookie", {
        name: auth.cookieObject.name,
        value: auth.cookieObject.value,
        domain: parsedBase.hostname,
        path: "/",
        httpOnly: false,
        secure: parsedBase.protocol === "https:",
      });
    } else if (auth.cookieHeader) {
      for (const part of auth.cookieHeader.split(";")) {
        const idx = part.indexOf("=");
        if (idx > 0) {
          await cdp.send("Network.setCookie", {
            name: part.slice(0, idx).trim(),
            value: part.slice(idx + 1).trim(),
            domain: parsedBase.hostname,
            path: "/",
          });
        }
      }
    }

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__BENCH_LCP__ = 0;
        try {
          new PerformanceObserver((list) => {
            const entries = list.getEntries();
            const last = entries[entries.length - 1];
            if (last) window.__BENCH_LCP__ = last.startTime;
          }).observe({ type: "largest-contentful-paint", buffered: true });
        } catch {}
      `,
    });

    const results = [];
    for (const route of routes) {
      for (const mode of ["cold", "warm"]) {
        if (mode === "cold") {
          await cdp.send("Network.clearBrowserCache");
          await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
        } else {
          await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
        }

        const requests = new Map();
        const offReq = cdp.on("Network.requestWillBeSent", (p) => {
          requests.set(p.requestId, {
            url: p.request.url,
            type: p.type || "Other",
            startTime: p.timestamp,
            status: 0,
            encodedBytes: 0,
            durationMs: 0,
            serverTiming: "",
          });
        });
        const offRes = cdp.on("Network.responseReceived", (p) => {
          const r = requests.get(p.requestId);
          if (r) {
            r.status = p.response.status;
            r.type = p.type || r.type;
            const st =
              p.response.headers?.["server-timing"] ||
              p.response.headers?.["Server-Timing"] ||
              "";
            r.serverTiming = st;
          }
        });
        const offFin = cdp.on("Network.loadingFinished", (p) => {
          const r = requests.get(p.requestId);
          if (r) {
            r.encodedBytes = p.encodedDataLength || 0;
            r.durationMs = (p.timestamp - r.startTime) * 1000;
          }
        });

        // Navigate to about:blank first to guarantee fresh document lifecycle
        await cdp.send("Page.navigate", { url: "about:blank" });
        await new Promise((r) => setTimeout(r, 150));

        const navStarted = performance.now();
        const loadDone = new Promise((resolve) => {
          const off = cdp.on("Page.loadEventFired", () => {
            off();
            resolve();
          });
          setTimeout(() => {
            off();
            resolve();
          }, 8_000);
        });

        await cdp.send("Page.navigate", { url: `${baseUrl}${route.path}` });
        await loadDone;

        // Wait for ready text / data to appear (time-to-usable-data)
        let timeToDataMs = null;
        if (route.readyText) {
          const needle = route.readyText.toLowerCase();
          const deadline = Date.now() + 4_000;
          while (Date.now() < deadline) {
            const evalRes = await cdp.send("Runtime.evaluate", {
              expression: `(document.body?.innerText || "").toLowerCase().includes(${JSON.stringify(needle)})`,
              returnByValue: true,
            });
            if (evalRes.result?.value === true) {
              timeToDataMs = round1(performance.now() - navStarted);
              break;
            }
            await new Promise((r) => setTimeout(r, 40));
          }
        }
        // Let any late fetches settle briefly
        await new Promise((r) => setTimeout(r, 250));

        const timingEval = await cdp.send("Runtime.evaluate", {
          expression: `(() => {
            const nav = performance.getEntriesByType("navigation")[0];
            const paints = performance.getEntriesByType("paint");
            const fcp = paints.find((p) => p.name === "first-contentful-paint")?.startTime || 0;
            return {
              ttfbMs: nav ? nav.responseStart - nav.requestStart : 0,
              dclMs: nav ? nav.domContentLoadedEventEnd : 0,
              loadMs: nav ? nav.loadEventEnd : 0,
              fcpMs: fcp,
              lcpMs: window.__BENCH_LCP__ || 0,
              finalPath: location.pathname,
            };
          })()`,
          returnByValue: true,
        });

        offReq();
        offRes();
        offFin();

        const byType = {};
        let totalBytes = 0;
        const reqList = [];
        for (const r of requests.values()) {
          if (r.url === "about:blank" || r.url.startsWith("data:")) continue;
          totalBytes += r.encodedBytes;
          byType[r.type] = byType[r.type] || { count: 0, bytes: 0 };
          byType[r.type].count += 1;
          byType[r.type].bytes += r.encodedBytes;
          reqList.push(r);
        }
        const slowest = reqList
          .sort((a, b) => b.durationMs - a.durationMs)
          .slice(0, 6)
          .map((r) => ({
            url: r.url.replace(baseUrl, ""),
            type: r.type,
            status: r.status,
            ms: round1(r.durationMs),
            kB: round1(r.encodedBytes / 1024),
            serverTiming: r.serverTiming || undefined,
          }));

        const t = timingEval.result?.value || {};
        const row = {
          route: route.path,
          mode,
          finalPath: t.finalPath,
          ttfbMs: round1(t.ttfbMs || 0),
          fcpMs: round1(t.fcpMs || 0),
          lcpMs: round1(t.lcpMs || 0),
          dclMs: round1(t.dclMs || 0),
          loadMs: round1(t.loadMs || 0),
          timeToDataMs,
          requestCount: reqList.length,
          totalKB: round1(totalBytes / 1024),
          byType: Object.fromEntries(
            Object.entries(byType).map(([k, v]) => [
              k,
              { count: v.count, kB: round1(v.bytes / 1024) },
            ]),
          ),
          slowest,
        };
        results.push(row);
        console.log(
          `${row.mode.padEnd(4)} | ${row.route.padEnd(46)} | TTFB ${String(row.ttfbMs).padStart(5)}ms | FCP ${String(row.fcpMs).padStart(5)}ms | LCP ${String(row.lcpMs).padStart(5)}ms | Data ${String(row.timeToDataMs ?? "-").padStart(6)}ms | ${String(row.requestCount).padStart(2)} reqs | ${String(row.totalKB).padStart(6)} kB`,
        );
      }
    }

    cdp.close();
    return results;
  } finally {
    chrome.kill("SIGKILL");
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Chrome may still be releasing temporary profile files.
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const children = [];
  let baseUrl = args.url;
  let email = args.email;
  let password = args.password;
  let caseId = args.caseId;

  const cleanup = () => {
    for (const c of children) {
      try {
        c.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });

  try {
    if (args.local) {
      const webPort = await freePort();
      baseUrl = `http://127.0.0.1:${webPort}`;
      email = email || "reviewer@example.invalid";
      password = password || "local-fixture-only";
      caseId = caseId || "10000000-0000-4000-8000-000000000001";

      const fixtures = spawn(
        process.execPath,
        ["--import", "tsx", "tests/preview-server.mts"],
        { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
      );
      fixtures.stderr.on("data", (d) => process.stderr.write(`[fixtures] ${d}`));
      children.push(fixtures);
      await waitForUrl("http://127.0.0.1:54329/auth/v1/health", 15_000);

      const web = spawn(
        process.execPath,
        [
          "node_modules/next/dist/bin/next",
          "start",
          "--port",
          String(webPort),
          "--hostname",
          "127.0.0.1",
        ],
        {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            NODE_ENV: "production",
            SUPABASE_INTERNAL_URL: "",
            SUPABASE_URL: "http://127.0.0.1:54329",
            SUPABASE_PUBLISHABLE_KEY: "preview-publishable-only",
            NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54329",
            NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "preview-publishable-only",
            SUPABASE_SERVICE_ROLE_KEY: "preview-service-only",
            APP_BASE_URL: "http://127.0.0.1:54329",
            WORKER_SECRET: "preview-worker-only",
            OPENROUTER_API_KEY: "preview-disabled",
            SAMRAT_NEXT_DIST_DIR: args.dist,
          },
        },
      );
      web.stderr.on("data", (d) => process.stderr.write(`[web] ${d}`));
      children.push(web);
      await waitForUrl(`${baseUrl}/api/health`, 30_000);
    }

    let auth = { accessToken: "", cookieHeader: args.cookie, cookieObject: null };
    if (email && password) {
      auth = await signInAndGetCookies(
        baseUrl,
        email,
        password,
        args.local ? "http://127.0.0.1:54329" : "",
      );
    }

    const apiHeaders = {
      Origin: baseUrl,
      ...(auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}),
      ...(auth.cookieHeader ? { Cookie: auth.cookieHeader } : {}),
    };

    // Auto-discover a caseId if not supplied
    if (!caseId) {
      const listRes = await fetch(`${baseUrl}/api/cases?view=summary&limit=1&page=1`, {
        headers: apiHeaders,
      });
      if (listRes.ok) {
        const data = await listRes.json();
        caseId = data.cases?.[0]?.id || "";
      }
    }

    const endpoints = [
      "/api/health",
      "/api/runtime-config",
      "/api/cases/summary",
      "/api/cases?view=summary&limit=25&page=1",
      "/api/cases?view=summary&limit=500&page=1",
      ...(caseId ? [`/api/cases/${caseId}`] : []),
      "/api/settings/field",
      "/api/settings/comparison-groups",
      ...(args.includeSap
        ? [
            "/api/sap-inspector/open-grpos?uploaded=all&limit=100",
            ...(caseId ? [`/api/cases/${caseId}/sap-match`] : []),
          ]
        : []),
    ];

    console.log(`\nBenchmarking ${baseUrl} (${args.local ? `local prod build ${args.dist}` : "remote"})...\n`);
    const apiResults = [];
    for (const ep of endpoints) {
      const r = await measureApiEndpoint(baseUrl, ep, apiHeaders, args.runs);
      apiResults.push(r);
    }

    console.log("=== API BENCHMARK (1 cold + " + args.runs + " warm) ===");
    for (const r of apiResults) {
      console.log(
        `${String(r.status).padStart(3)} | cold ${String(r.coldMs).padStart(6)} ms | p50 ${String(r.p50Ms).padStart(6)} ms | p95 ${String(r.p95Ms).padStart(6)} ms | ${String(round1(r.bytes / 1024)).padStart(6)} kB | ${r.endpoint}${r.serverTiming ? `  [${r.serverTiming}]` : ""}`,
      );
    }

    const browserRoutes = [
      { path: "/login", readyText: "Sign in" },
      { path: "/", readyText: "Dashboard" },
      { path: "/cases", readyText: args.local ? "INV-084" : "Cases" },
      ...(caseId
        ? [
            { path: `/cases/${caseId}`, readyText: args.local ? "INV-084" : "Documents" },
            {
              path: `/cases/${caseId}/mismatches`,
              readyText: args.local ? "Sample supplier" : "Review",
            },
          ]
        : []),
      { path: "/workspace", readyText: "Upload" },
      { path: "/settings", readyText: "Settings" },
    ];

    let browserResults = null;
    if (!args.noBrowser) {
      console.log("\n=== BROWSER BENCHMARK (Headless Chrome CDP) ===");
      browserResults = await runBrowserBenchmarks(baseUrl, auth, browserRoutes);
      if (!Array.isArray(browserResults)) {
        console.log(browserResults);
      }
    }

    const report = {
      timestamp: new Date().toISOString(),
      mode: args.local ? "local-production" : "remote",
      baseUrl,
      dist: args.local ? args.dist : null,
      api: apiResults,
      browser: browserResults,
    };
    if (args.json) {
      fs.mkdirSync(path.dirname(path.resolve(args.json)), { recursive: true });
      fs.writeFileSync(args.json, JSON.stringify(report, null, 2));
      console.log(`\nSaved JSON report to ${args.json}`);
    }
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
