// =====================================================================
// sw.js - Scramjet service worker
// The page (script.js) sets up the bare-mux transport; this worker only
// makes requests through a BareClient.
// =====================================================================

// ---------------------------------------------------------------------
// Ad / tracker blocking
// Matched against the DECODED request URL, because proxied URLs carry the
// real target percent-encoded. Entries that YouTube needs for video and
// caption playback, and generic path words like /ads/ or /promo/, were
// removed because they break real sites.
// ---------------------------------------------------------------------
const BLOCKED_PATTERNS = [
  "youtube.com/api/stats/ads",
  "youtube.com/pagead",
  "youtube.com/get_midroll",
  "youtube.com/ptracking",
  "facebook.com/ads",
  "facebook.com/tr?",
  "facebook.com/tr/",
  "fbcdn.net/ads",
  "graph.facebook.com/ads",
  "graph.facebook.com/pixel",
  "ads-api.twitter.com",
  "analytics.twitter.com",
  "twitter.com/i/ads",
  "ads.yahoo.com",
  "advertising.com",
  "adtechus.com",
  "amazon-adsystem.com",
  "adnxs.com",
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "rubiconproject.com",
  "pubmatic.com",
  "criteo.com",
  "openx.net",
  "taboola.com",
  "outbrain.com",
  "moatads.com",
  "casalemedia.com",
  "unityads.unity3d.com",
  "adsafeprotected.com",
  "chartbeat.com",
  "scorecardresearch.com",
  "quantserve.com",
  "krxd.net",
  "demdex.net"
];

function isAdBlocked(url) {
  let value = String(url);
  try { value = decodeURIComponent(value); } catch {}

  // Scramjet URLs can embed the target URL inside the proxy path.
  // Select the last URL in the decoded value to avoid matching the proxy origin.
  const targetStart = Math.max(value.lastIndexOf("https://"), value.lastIndexOf("http://"));
  const targetUrl = targetStart >= 0 ? value.slice(targetStart) : value;

  let target;
  try {
    target = new URL(targetUrl);
  } catch {
    return false;
  }

  const hostname = target.hostname.toLowerCase();
  const pathname = target.pathname.toLowerCase();

  return BLOCKED_PATTERNS.some(pattern => {
    const [blockedHost, ...pathParts] = pattern.toLowerCase().split("/");
    const blockedPath = pathParts.join("/").split("?")[0];
    const hostMatches = hostname === blockedHost || hostname.endsWith("." + blockedHost);
    const pathMatches = !blockedPath || pathname.startsWith("/" + blockedPath);
    return hostMatches && pathMatches;
  });
}
// ---------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------
const swPath = self.location.pathname;
const basePath = swPath.substring(0, swPath.lastIndexOf('/') + 1);
self.basePath = self.basePath || basePath;

// TIP: replace @main with a specific commit hash so a push to that repo
// can't change your site underneath you.
self.$scramjet = {
  files: {
    wasm: basePath + "scramjet-dist/scramjet.wasm.wasm",
    sync: basePath + "scramjet-dist/scramjet.sync.js",
  }
};

importScripts(basePath + "scramjet-dist/scramjet.all.js");
// Keep the BareMux service-worker API aligned with bareworker.js (v2.1.9).
importScripts("https://cdn.jsdelivr.net/npm/@mercuryworkshop/bare-mux@2.1.9/dist/index.js");

const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker({
  prefix: basePath + "scramjet/"
});

// ---------------------------------------------------------------------
// Helpers to talk to open pages
// ---------------------------------------------------------------------
function broadcast(message) {
  return self.clients
    .matchAll({ includeUncontrolled: true })
    .then(clients => clients.forEach(client => client.postMessage(message)));
}

// Ask pages to re-send the config (the browser may have restarted this worker)
function requestConfig() {
  return broadcast({ type: "needConfig" });
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim().then(requestConfig)));

// ---------------------------------------------------------------------
// Wisp configuration (sent by script.js via postMessage)
// ---------------------------------------------------------------------
let wispConfig = {
  wispurl: null,
  servers: [],
  autoswitch: true
};

// Server health tracking for autoswitching
const serverHealth = new Map();
const MAX_CONSECUTIVE_FAILURES = 2;
const PING_TIMEOUT = 3000;
let checkTimer = null;

// Ping a wisp server to check if it's responsive
function pingServer(url) {
  return new Promise((resolve) => {
    if (!url) return resolve({ url, success: false, latency: null });
    const start = Date.now();
    let settled = false;
    let ws = null;
    const finish = (success) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { ws && ws.close(); } catch {}
      resolve({ url, success, latency: success ? Date.now() - start : null });
    };
    const timeout = setTimeout(() => finish(false), PING_TIMEOUT);
    try {
      ws = new WebSocket(url);
      ws.onopen = () => finish(true);
      ws.onerror = () => finish(false);
    } catch {
      finish(false);
    }
  });
}

function updateServerHealth(url, success) {
  if (!url) return null;
  const health = serverHealth.get(url) || { consecutiveFailures: 0, successes: 0, lastSuccess: 0 };
  if (success) {
    health.consecutiveFailures = 0;
    health.successes++;
    health.lastSuccess = Date.now();
  } else {
    health.consecutiveFailures++;
  }
  serverHealth.set(url, health);
  return health;
}

// Tell the pages to switch. The PAGE re-runs setTransport() with the new URL.
function switchToServer(url, latency = null) {
  if (url === wispConfig.wispurl) return;
  console.log(`SW: Switching from ${wispConfig.wispurl} to ${url}`);
  wispConfig.wispurl = url;
  broadcast({
    type: "wispChanged",
    url,
    name: wispConfig.servers.find(s => s.url === url)?.name || "Unknown Server",
    latency
  });
}

// Check server health and switch if the current one is down
async function proactiveServerCheck() {
  if (!wispConfig.autoswitch || !wispConfig.servers || wispConfig.servers.length < 2) return;

  const currentUrl = wispConfig.wispurl;
  const results = await Promise.all(wispConfig.servers.map(s => pingServer(s.url)));
  results.forEach(r => updateServerHealth(r.url, r.success));

  const currentResult = results.find(r => r.url === currentUrl);
  if (currentResult && !currentResult.success) {
    const bestWorking = results
      .filter(r => r.success && r.url !== currentUrl)
      .sort((a, b) => a.latency - b.latency)[0];
    if (bestWorking) switchToServer(bestWorking.url, bestWorking.latency);
  }
}

function scheduleServerCheck() {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(proactiveServerCheck, 500);
}

self.addEventListener("message", ({ data }) => {
  if (!data || typeof data !== "object") return;

  if (data.type === "config") {
    if (data.wispurl) wispConfig.wispurl = data.wispurl;
    if (Array.isArray(data.servers) && data.servers.length > 0) wispConfig.servers = data.servers;
    if (typeof data.autoswitch !== "undefined") wispConfig.autoswitch = !!data.autoswitch;
    if (wispConfig.autoswitch) scheduleServerCheck();
  } else if (data.type === "ping") {
    pingServer(wispConfig.wispurl).then(result => broadcast({ type: "pingResult", ...result }));
  }
});

// ---------------------------------------------------------------------
// Fetch handling
// ---------------------------------------------------------------------
self.addEventListener("fetch", (event) => {
  event.respondWith((async () => {
    try {
      if (isAdBlocked(event.request.url)) {
        console.log("SW: Blocked ad request:", event.request.url);
        return new Response(new ArrayBuffer(0), { status: 204 });
      }

      await scramjet.loadConfig();
      if (scramjet.route(event)) {
        console.debug("SW: Routing proxied request:", event.request.url);
        return await scramjet.fetch(event);
      }
      return fetch(event.request);
    } catch (error) {
      console.error("SW: Fetch handler failed:", event.request.url, error);
      return new Response(
        "StatSJ service-worker error: " + String(error?.message ?? error),
        { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8" } }
      );
    }
  })());
});

scramjet.addEventListener("request", async (e) => {
  e.response = (async () => {
    // Requests go out through the transport that the page set up in bare-mux.
    if (!scramjet.client) scramjet.client = new BareMux.BareClient();

    // If this worker was restarted and has no config, ask the page for it.
    if (!wispConfig.wispurl) requestConfig();

    const MAX_RETRIES = 2;
    let lastErr;

    for (let i = 0; i <= MAX_RETRIES; i++) {
      try {
        return await scramjet.client.fetch(e.url, {
          method: e.method,
          body: e.body,
          headers: e.requestHeaders,
          credentials: "include",
          mode: e.mode === "cors" ? e.mode : "same-origin",
          cache: e.cache,
          redirect: "manual",
          duplex: "half",
        });
      } catch (err) {
        lastErr = err;
        const errMsg = String(err?.message ?? err).toLowerCase();
        const isRetryable = errMsg.includes("connect") ||
          errMsg.includes("eof") ||
          errMsg.includes("handshake") ||
          errMsg.includes("reset");

        if (!isRetryable || i === MAX_RETRIES || e.method !== "GET") break;

        console.warn(`Scramjet retry ${i + 1}/${MAX_RETRIES} for ${e.url} due to: ${err.message}`);
        await new Promise(r => setTimeout(r, 500 * (i + 1)));
      }
    }

    const lastMsg = String(lastErr?.message ?? lastErr ?? "Unknown error");

    // The page never set a transport (or it hasn't finished yet).
    if (lastMsg.toLowerCase().includes("no bare clients")) {
      return new Response(
        "The connection isn't set up yet. Reload the page and try again.",
        { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } }
      );
    }

    // Track failure and auto-switch if this server keeps failing
    updateServerHealth(wispConfig.wispurl, false);

    if (wispConfig.autoswitch && wispConfig.servers && wispConfig.servers.length > 1) {
      const currentHealth = serverHealth.get(wispConfig.wispurl);
      if (currentHealth && currentHealth.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        for (const server of wispConfig.servers) {
          if (server.url === wispConfig.wispurl) continue;
          const serverH = serverHealth.get(server.url);
          if (!serverH || serverH.consecutiveFailures < MAX_CONSECUTIVE_FAILURES) {
            const pingResult = await pingServer(server.url);
            if (pingResult.success) {
              console.log(`SW: Auto-switching to ${server.url} due to failures on current server`);
              switchToServer(server.url, pingResult.latency);
              break;
            }
          }
        }
      }
    }

    console.error("Scramjet Final Fetch Error:", lastErr);
    return new Response("Scramjet Fetch Error: " + lastMsg, {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  })();
});
