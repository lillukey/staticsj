// =====================================================
// CONFIGURATION - Gets from config.js
// =====================================================
const DEFAULT_WISP = window.SITE_CONFIG?.defaultWisp ?? "wss://wisp-js-zls4.onrender.com/wisp/";
const WISP_SERVERS = [
  {
    name: "Default Wisp",
    url: "wss://wisp-js-zls4.onrender.com/wisp/"
  },
  {
    name: "Alternative Render Server",
    url: "wss://my-wisp-iy59.onrender.com/wisp/"
  },
  {
    name: "Cloudflare Backup",
    url: "wss://worker.lucas0li0825.workers.dev/wisp/",
    manualOnly: true
  }
];
const LIBCURL_MODULE_URL = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/libcurl-transport@2.0.6/dist/index.mjs";
const SCRAMJET_CORE_URL = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/scramjet@2.1.0/dist/scramjet.js";
const SCRAMJET_WASM_URL = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/scramjet@2.1.0/dist/scramjet.wasm";
const SCRAMJET_INJECT_URL = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/scramjet-controller@0.1.0/dist/controller.inject.js";

// Initialize default proxy server if not set
if (!localStorage.getItem("proxServer")) {
    localStorage.setItem("proxServer", DEFAULT_WISP);
}

// =====================================================
// UTILITIES
// =====================================================
const getBasePath = () => {
    const basePath = location.pathname.replace(/[^/]*$/, '');
    return basePath.endsWith('/') ? basePath : basePath + '/';
};

const getStoredWisps = () => {
    try { return JSON.parse(localStorage.getItem('customWisps') ?? '[]'); }
    catch { return []; }
};

// Helper to get all servers (config + custom)
function getAllWispServers() {
    return [...WISP_SERVERS, ...getStoredWisps()];
}
// Servers that auto-switch is allowed to pick (skips manual-only ones)
function getAutoSwitchServers() {
    return getAllWispServers().filter(s => !s.manualOnly);
}
const getActiveTab = () => tabs.find(t => t.id === activeTabId);

// Small built-in toast, used when no Notify library is loaded
function showToast(type, title, message) {
    const el = document.createElement('div');
    el.setAttribute('role', 'status');
    el.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:10000;max-width:320px;padding:12px 16px;border-radius:10px;color:#fff;font:13px/1.4 Roboto,Arial,sans-serif;box-shadow:0 4px 16px #0004;background:' +
        (type === 'error' ? '#b3261e' : '#202124');
    const strong = document.createElement('strong');
    strong.textContent = title;
    const body = document.createElement('div');
    body.textContent = message;
    el.append(strong, body);
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
}

const notify = (type, title, message) => {
    if (typeof Notify !== 'undefined' && typeof Notify[type] === 'function') {
        Notify[type](title, message);
    } else {
        showToast(type, title, message);
    }
};

// =====================================================
// PROACTIVE SERVER HEALTH CHECKING
// =====================================================

// Ping a wisp server to check if it's responsive
function pingWispServer(url, timeout = 2000) {
    return new Promise((resolve) => {
        const start = Date.now();
        let settled = false;
        let ws = null;
        const finish = (success) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { ws && ws.close(); } catch {}
            resolve({ url, success, latency: success ? Date.now() - start : null });
        };
        const timer = setTimeout(() => finish(false), timeout);
        try {
            ws = new WebSocket(url);
            ws.onopen = () => finish(true);
            ws.onerror = () => finish(false);
        } catch {
            finish(false);
        }
    });
}

// Find the best (fastest working) server from the list
async function findBestWispServer(servers, currentUrl) {
    if (!servers || servers.length === 0) return currentUrl;

    const results = await Promise.all(servers.map(s => pingWispServer(s.url, 2000)));
    const working = results
        .filter(r => r.success)
        .sort((a, b) => a.latency - b.latency);

    if (working.length > 0) return working[0].url;
    return currentUrl || servers[0]?.url;
}

// Proactively check and switch to best server on init
async function initializeWithBestServer() {
    const autoswitch = localStorage.getItem('wispAutoswitch') !== 'false';
    const allServers = getAutoSwitchServers();
    const currentUrl = localStorage.getItem("proxServer") || DEFAULT_WISP;
    // Cloudflare is a manually selected backup. Never replace it during startup
    // health checks, even if its WebSocket ping is slower or temporarily fails.
    const selectedServer = getAllWispServers().find(s => s.url === currentUrl);
    if (!autoswitch || selectedServer?.manualOnly || allServers.length <= 1) return;
    const currentCheck = await pingWispServer(currentUrl, 2000);

    if (currentCheck.success) {
        console.log("Init: Current server is working:", currentUrl, currentCheck.latency + "ms");
        return;
    }

    console.log("Init: Current server not responding, finding better server...");
    const best = await findBestWispServer(allServers, currentUrl);

    if (best && best !== currentUrl) {
        console.log("Init: Auto-switching to faster server:", best);
        localStorage.setItem("proxServer", best);
        const serverName = allServers.find(s => s.url === best)?.name || 'Faster Server';
        notify('info', 'Auto-switched', `Using ${serverName} for best performance`);
    }
}

// =====================================================
// BROWSER STATE
// =====================================================
let sharedScramjet = null;   // Scramjet 2.x Controller shared by browser tabs
let LibcurlClient = null;
let swRegistration = null;

let tabs = [];
let activeTabId = null;
let nextTabId = 1;

// =====================================================
// SCRAMJET 2.x CONTROLLER + TRANSPORT
// =====================================================
async function loadTransportModule() {
    if (LibcurlClient) return LibcurlClient;
    const module = await import(LIBCURL_MODULE_URL);
    LibcurlClient = module.default;
    if (typeof LibcurlClient !== "function") {
        throw new Error("The Scramjet 2.x Libcurl transport module did not export its default client.");
    }
    return LibcurlClient;
}

async function setupTransport(wispUrl) {
    const Client = await loadTransportModule();
    if (!sharedScramjet) throw new Error("Scramjet Controller has not been initialized.");
    sharedScramjet.setTransport(new Client({ wisp: wispUrl }));
    console.info("[StatSJ transport] Libcurl transport configured:", wispUrl);
}

async function getSharedScramjet(serviceWorker) {
    if (sharedScramjet) return sharedScramjet;

    const Controller = window.$scramjetController?.Controller;
    const defaultConfigDev = window.$scramjet?.defaultConfigDev;
    if (typeof Controller !== "function") {
        throw new Error("Scramjet Controller API did not load. Check controller.api.js.");
    }
    if (!defaultConfigDev) {
        throw new Error("Scramjet core did not expose defaultConfigDev. Check scramjet.js.");
    }

    const Client = await loadTransportModule();
    const wispUrl = localStorage.getItem("proxServer") ?? DEFAULT_WISP;
    sharedScramjet = new Controller({
        serviceworker: serviceWorker,
        transport: new Client({ wisp: wispUrl }),
        config: {
            prefix: getBasePath() + "scramjet/",
            scramjetPath: SCRAMJET_CORE_URL,
            injectPath: SCRAMJET_INJECT_URL,
            wasmPath: SCRAMJET_WASM_URL
        },
        scramjetConfig: defaultConfigDev
    });
    await sharedScramjet.wait();
    console.info("[StatSJ startup] Scramjet 2.x Controller ready:", {
        controllerVersion: window.$scramjetController.VERSION,
        coreVersion: window.$scramjet.versionInfo?.version,
        prefix: sharedScramjet.prefix
    });
    return sharedScramjet;
}

function sendConfig() {
    // Scramjet 2.x owns its transport in the page Controller; no custom SW config is needed.
}

// =====================================================
// INITIALIZATION
// =====================================================
async function initializeBrowser() {
    const root = document.getElementById("app");
    root.innerHTML = `
        <div class="browser-container">
            <div class="flex tabs" id="tabs-container"></div>
            <div class="flex nav">
                <button id="back-btn" title="Back"><i class="fa-solid fa-chevron-left"></i></button>
                <button id="fwd-btn" title="Forward"><i class="fa-solid fa-chevron-right"></i></button>
                <button id="reload-btn" title="Reload"><i class="fa-solid fa-rotate-right"></i></button>
                <div class="address-wrapper">
                    <input class="bar" id="address-bar" autocomplete="off" placeholder="Search or enter URL">
                    <button id="home-btn-nav" title="Home"><i class="fa-solid fa-house"></i></button>
                </div>
                <button id="devtools-btn" title="DevTools"><i class="fa-solid fa-code"></i></button>
                <button id="wisp-settings-btn" title="Proxy Settings"><i class="fa-solid fa-gear"></i></button>
            </div>
            <div class="loading-bar-container"><div class="loading-bar" id="loading-bar"></div></div>
            <div class="iframe-container" id="iframe-container">
                <div id="error" class="message-container" style="display: none;">
                    <div class="message-content">
                        <h1>Page is taking too long</h1>
                        <p id="error-message">This page has not finished loading. It may still be usable or waiting for a verification check.</p>
                        <button id="continue-page-btn" type="button">Show page anyway</button>
                    </div>
                </div>
            </div>
        </div>`;

    const elements = {
        backBtn: document.getElementById('back-btn'),
        fwdBtn: document.getElementById('fwd-btn'),
        reloadBtn: document.getElementById('reload-btn'),
        addrBar: document.getElementById('address-bar'),
    };

    elements.backBtn.onclick = () => getActiveTab()?.frame.back();
    elements.fwdBtn.onclick = () => getActiveTab()?.frame.forward();
    elements.reloadBtn.onclick = () => getActiveTab()?.frame.reload();
    document.getElementById('home-btn-nav').onclick = () => window.location.href = 'https://lillukey.github.io/staticsj/';
    document.getElementById('devtools-btn').onclick = toggleDevTools;
    document.getElementById('wisp-settings-btn').onclick = openSettings;

    elements.addrBar.onkeyup = (e) => e.key === 'Enter' && handleSubmit();
    elements.addrBar.onfocus = () => elements.addrBar.select();

    // Let users inspect a page that may have rendered even if its load event never fired.
    document.getElementById('continue-page-btn').onclick = () => {
        const tab = getActiveTab();
        if (tab) tab.loadError = false;
        document.getElementById('error').style.display = 'none';
        updateTabsUI();
    };

    // Only accept "navigate" messages from the New Tab page (NT.html) inside one of our tabs
    window.addEventListener('message', (e) => {
        if (e.data?.type !== 'navigate' || typeof e.data.url !== 'string') return;
        // The message source must be one of our browser tab frames.
        // Do not depend on isNewTab: Scramjet can emit urlchange while NT.html initializes.
        const fromBrowserTab = tabs.some(t =>
            t.frame.frame.contentWindow === e.source
        );
        if (fromBrowserTab) handleSubmit(e.data.url);
    });

    createTab(true);
    checkHashParameters();
}

// =====================================================
// TAB MANAGEMENT
// =====================================================
function createTab(makeActive = true) {
    const frame = sharedScramjet.createFrame();
    // Keep the existing tab UI code compatible with the new Frame.element API.
    frame.frame = frame.element;
    const tab = {
        id: nextTabId++,
        title: "New Tab",
        url: "NT.html",
        isNewTab: true,
        frame,
        loading: false,
        loadError: false,
        favicon: null,
        loadStartTime: null,
        navigationTimeout: null
    };

    frame.frame.src = getBasePath() + "NT.html?v=20261201-02";

    frame.frame.addEventListener('load', () => {
        // New Scramjet Frame instances expose their rewritten destination in element.src.
        try {
            const loaded = new URL(frame.frame.src);
            const framePrefix = new URL(frame.prefix, location.href);
            if (loaded.pathname.startsWith(framePrefix.pathname)) {
                const encodedTarget = loaded.pathname.slice(framePrefix.pathname.length);
                if (encodedTarget) {
                    tab.url = decodeURIComponent(encodedTarget) + loaded.search + loaded.hash;
                    const destination = new URL(tab.url);
                    tab.title = destination.hostname;
                    tab.favicon = `https://www.google.com/s2/favicons?domain=${destination.hostname}&sz=32`;
                    tab.isNewTab = false;
                }
            }
        } catch {}
        tab.loading = false;
        tab.loadError = false;
        clearTimeout(tab.navigationTimeout);

        if (tab.id === activeTabId) {
            showIframeLoading(false);
            const error = document.getElementById("error");
            if (error) error.style.display = "none";
        }

        try {
            const title = frame.frame.contentWindow.document.title;
            if (title) tab.title = title;
        } catch { }

        try {
            tab.isNewTab = frame.frame.contentWindow.location.href.includes('NT.html');
            if (tab.isNewTab) {
                tab.title = "New Tab";
                tab.url = "";
                tab.favicon = null;
            }
        } catch {
            tab.isNewTab = false;
        }

        updateTabsUI();
        updateAddressBar();
        updateLoadingBar(tab, 100);
    });

    tabs.push(tab);
    document.getElementById("iframe-container").appendChild(frame.frame);
    if (makeActive) switchTab(tab.id);
    return tab;
}

function startNavigationTimeout(tab) {
    clearTimeout(tab.navigationTimeout);
    tab.navigationTimeout = setTimeout(() => {
        if (!tab.loading) return;
        tab.loading = false;
        tab.loadError = true;
        if (tab.id === activeTabId) {
            showIframeLoading(false);
            const error = document.getElementById("error");
            const message = document.getElementById("error-message");
            if (message) message.textContent = "Navigation timed out: " + tab.url + ". Service worker controller: " + (navigator.serviceWorker.controller ? "present" : "MISSING") + ". Proxied frame URL: " + (tab.frame?.frame?.src || "not set") + ". Open the browser console for [StatSJ] diagnostics.";
            if (error) error.style.display = "flex";
        }
        updateTabsUI();
    }, 30000);
}

function showIframeLoading(show) {
    if (show) {
        const error = document.getElementById("error");
        if (error) error.style.display = "none";
    }
}

function switchTab(tabId) {
    activeTabId = tabId;
    const tab = getActiveTab();

    tabs.forEach(t => t.frame.frame.classList.toggle("hidden", t.id !== tabId));

    if (tab) {
        showIframeLoading(tab.loading, tab.url);
        const error = document.getElementById('error');
        if (error) error.style.display = tab.loadError ? 'flex' : 'none';
    }

    updateTabsUI();
    updateAddressBar();
}

function closeTab(tabId) {
    const idx = tabs.findIndex(t => t.id === tabId);
    if (idx === -1) return;

    const tab = tabs[idx];
    clearTimeout(tab.navigationTimeout);

    if (tab.frame?.frame) {
        tab.frame.frame.src = 'about:blank';
        tab.frame.frame.remove();
    }

    tabs.splice(idx, 1);

    if (activeTabId === tabId) {
        if (tabs.length > 0) switchTab(tabs[Math.max(0, idx - 1)].id);
        else window.location.reload();
    } else {
        updateTabsUI();
    }
}

// Built with the DOM (textContent) so page titles can never inject HTML
function updateTabsUI() {
    const container = document.getElementById("tabs-container");
    container.innerHTML = "";

    tabs.forEach(tab => {
        const el = document.createElement("div");
        el.className = `tab ${tab.id === activeTabId ? "active" : ""}`;

        if (tab.favicon) {
            const img = document.createElement("img");
            img.src = tab.favicon;
            img.className = "tab-favicon";
            img.onerror = () => { img.style.display = 'none'; };
            el.appendChild(img);
        }

        const title = document.createElement("span");
        title.className = "tab-title";
        title.textContent = tab.title;

        const close = document.createElement("span");
        close.className = "tab-close";
        close.textContent = "\u00d7";
        close.onclick = (e) => { e.stopPropagation(); closeTab(tab.id); };

        el.append(title, close);
        el.onclick = () => switchTab(tab.id);
        container.appendChild(el);
    });

    const newBtn = document.createElement("button");
    newBtn.className = "new-tab";
    newBtn.innerHTML = "<i class='fa-solid fa-plus'></i>";
    newBtn.onclick = () => createTab(true);
    container.appendChild(newBtn);
}

function updateAddressBar() {
    const bar = document.getElementById("address-bar");
    const tab = getActiveTab();
    if (bar && tab) {
        bar.value = (tab.url && !tab.url.includes("NT.html")) ? tab.url : "";
    }
}

function handleSubmit(url) {
    const tab = getActiveTab();
    if (!tab) return;

    let input = (url ?? document.getElementById("address-bar").value).trim();
    if (!input) return;

    if (!/^https?:\/\//i.test(input)) {
        input = input.includes('.') && !input.includes(' ')
            ? `https://${input}`
            : `${localStorage.getItem("searchEngine") || "https://www.google.com/search?q="}${encodeURIComponent(input)}`;
    }

    // Reflect the normalized destination immediately; waiting for urlchange
    // leaves the raw search text in the address bar while a request is pending.
    tab.url = input;
    try {
        const destination = new URL(input);
        tab.title = destination.hostname;
        tab.favicon = `https://www.google.com/s2/favicons?domain=${destination.hostname}&sz=32`;
    } catch {
        tab.title = "Loading";
        tab.favicon = null;
    }
    tab.loading = true;
    tab.loadError = false;
    tab.loadStartTime = Date.now();
    startNavigationTimeout(tab);
    updateTabsUI();
    updateAddressBar();
    updateLoadingBar(tab, 10);
    console.info("[StatSJ navigation]", input);
    try {
        tab.frame.go(input);
        console.info("[StatSJ navigation] Scramjet frame URL:", tab.frame.frame.src);
    } catch (error) {
        tab.loading = false;
        clearTimeout(tab.navigationTimeout);
        showIframeLoading(false);
        const panel = document.getElementById("error");
        const message = document.getElementById("error-message");
        if (message) message.textContent = String(error?.message ?? error ?? "Navigation could not be started.");
        if (panel) panel.style.display = "flex";
    }
}

function updateLoadingBar(tab, percent) {
    if (tab.id !== activeTabId) return;
    const bar = document.getElementById("loading-bar");
    bar.style.width = percent + "%";
    bar.style.opacity = percent === 100 ? "0" : "1";
    if (percent === 100) setTimeout(() => { bar.style.width = "0%"; }, 200);
}

// =====================================================
// SETTINGS & WISP
// =====================================================
let statusTimer = null;

function refreshStatuses() {
    document.querySelectorAll('#server-list .wisp-option[data-url]').forEach(item => {
        checkServerHealth(item.dataset.url, item);
    });
}

function closeSettings() {
    document.getElementById('wisp-settings-modal').classList.add('hidden');
    clearInterval(statusTimer);
    statusTimer = null;
}
function openSettings() {
    const modal = document.getElementById('wisp-settings-modal');
    modal.classList.remove('hidden');

    document.getElementById('close-wisp-modal').onclick = closeSettings;
    document.getElementById('save-custom-wisp').onclick = saveCustomWisp;
    modal.onclick = (e) => { if (e.target === modal) closeSettings(); };

    renderServerList();
    clearInterval(statusTimer);
    statusTimer = setInterval(refreshStatuses, 10000);
}

// Built with the DOM (textContent + listeners) so server names/URLs can't inject HTML or JS
function renderServerList() {
    const list = document.getElementById('server-list');
    list.innerHTML = '';

    const currentUrl = localStorage.getItem('proxServer') ?? DEFAULT_WISP;
    const allWisps = getAllWispServers();

    allWisps.forEach((server, index) => {
        const isActive = server.url === currentUrl;
        const isCustom = index >= WISP_SERVERS.length;

        const item = document.createElement('div');
        item.className = `wisp-option ${isActive ? 'active' : ''}`;
        item.dataset.url = server.url;

        const header = document.createElement('div');
        header.className = 'wisp-option-header';

        const nameEl = document.createElement('div');
        nameEl.className = 'wisp-option-name';
        nameEl.appendChild(document.createTextNode(server.name));
        if (isActive) {
            const check = document.createElement('i');
            check.className = 'fa-solid fa-check';
            check.style.cssText = 'margin-left:8px;font-size:0.7em;color:var(--blue)';
            nameEl.appendChild(check);
        }

        const status = document.createElement('div');
        status.className = 'server-status';
        const ping = document.createElement('span');
        ping.className = 'ping-text';
        ping.textContent = '...';
        const dot = document.createElement('div');
        dot.className = 'status-indicator';
        status.append(ping, dot);

        if (isCustom) {
            const del = document.createElement('button');
            del.className = 'delete-wisp-btn';
            del.innerHTML = "<i class='fa-solid fa-trash'></i>";
            del.onclick = (e) => { e.stopPropagation(); deleteCustomWisp(server.url); };
            status.appendChild(del);
        }

        header.append(nameEl, status);

        const urlEl = document.createElement('div');
        urlEl.className = 'wisp-option-url';
        urlEl.textContent = server.url;

        item.append(header, urlEl);
        item.onclick = () => setWisp(server.url);
        list.appendChild(item);
        checkServerHealth(server.url, item);
    });

    // Autoswitch toggle (static markup only)
    const isAutoswitch = localStorage.getItem('wispAutoswitch') !== 'false';
    const toggleContainer = document.createElement('div');
    toggleContainer.className = 'wisp-option';
    toggleContainer.style.cssText = 'margin-top: 10px; cursor: default;';
    toggleContainer.innerHTML = `
        <div class="wisp-option-header" style="justify-content: space-between;">
            <div class="wisp-option-name"><i class="fa-solid fa-rotate" style="margin-right:8px"></i> Auto-switch on failure</div>
            <div class="toggle-switch ${isAutoswitch ? 'active' : ''}" id="autoswitch-toggle">
                <div class="toggle-knob"></div>
            </div>
        </div>
    `;

    toggleContainer.onclick = () => {
        const newState = !isAutoswitch;
        localStorage.setItem('wispAutoswitch', newState);
        document.getElementById('autoswitch-toggle').classList.toggle('active', newState);

        navigator.serviceWorker.controller?.postMessage({ type: 'config', autoswitch: newState });
        notify('success', 'Settings Saved', `Autoswitch ${newState ? 'Enabled' : 'Disabled'}`);
        location.reload();
    };

    list.appendChild(toggleContainer);
}

function saveCustomWisp() {
    const input = document.getElementById('custom-wisp-input');
    const url = input.value.trim();

    if (!url) return;
    if (!url.startsWith('ws://') && !url.startsWith('wss://')) {
        notify('error', 'Invalid URL', 'URL must start with wss:// or ws://');
        return;
    }

    const customWisps = getStoredWisps();
    if (customWisps.some(w => w.url === url) || WISP_SERVERS.some(w => w.url === url)) {
        notify('warning', 'Already Exists', 'This server is already in the list.');
        return;
    }

    customWisps.push({ name: `Custom ${customWisps.length + 1}`, url });
    localStorage.setItem('customWisps', JSON.stringify(customWisps));

    setWisp(url);
    input.value = '';
}

function deleteCustomWisp(urlToDelete) {
    if (!confirm("Remove this server?")) return;

    const customWisps = getStoredWisps().filter(w => w.url !== urlToDelete);
    localStorage.setItem('customWisps', JSON.stringify(customWisps));

    if (localStorage.getItem('proxServer') === urlToDelete) {
        setWisp(DEFAULT_WISP);
    } else {
        renderServerList();
    }
}

// Real connection test: a wisp server is "online" only if the WebSocket opens
function checkServerHealth(url, element) {
    const dot = element.querySelector('.status-indicator');
    const text = element.querySelector('.ping-text');
    const start = Date.now();
    let settled = false;
    let ws = null;

    const finish = (ok) => {
        if (settled) return;
        settled = true;
        dot.classList.remove('status-success', 'status-error');
        clearTimeout(timer);
        try { ws && ws.close(); } catch {}
        if (ok) {
            dot.classList.add('status-success');
            text.textContent = `${Date.now() - start}ms`;
        } else {
            dot.classList.add('status-error');
            text.textContent = "Offline";
        }
    };

    const timer = setTimeout(() => finish(false), 3000);
    try {
        ws = new WebSocket(url);
        ws.onopen = () => finish(true);
        ws.onerror = () => finish(false);
    } catch {
        finish(false);
    }
}

function setWisp(url) {
    const oldUrl = localStorage.getItem('proxServer');
    localStorage.setItem('proxServer', url);

    if (oldUrl !== url) {
        const serverName = getAllWispServers().find(s => s.url === url)?.name ?? 'Custom Server';
        notify('success', 'Proxy Changed', `Switching to ${serverName}...`);
    }

    // Send the complete configuration immediately. This also disables
    // auto-switching when the user explicitly selects a manual-only server.
    sendConfig(swRegistration);
    // The reload re-runs setupTransport() with the new URL
    setTimeout(() => location.reload(), 600);
}

// =====================================================
// DEVTOOLS + HASH
// =====================================================
function toggleDevTools() {
    const win = getActiveTab()?.frame.frame.contentWindow;
    if (!win) return;
    if (win.eruda) {
        win.eruda.show();
        return;
    }
    const script = win.document.createElement('script');
    script.src = "https://cdn.jsdelivr.net/npm/eruda";
    script.onload = () => { win.eruda.init(); win.eruda.show(); };
    win.document.body.appendChild(script);
}

async function checkHashParameters() {
    if (window.location.hash) {
        const hash = decodeURIComponent(window.location.hash.substring(1));
        if (hash) handleSubmit(hash);
        history.replaceState(null, null, location.pathname);
    }
}

// =====================================================
// SERVICE WORKER CONTROL
// =====================================================
function waitForServiceWorkerControl(timeoutMs = 12000) {
    const expectedScript = new URL(getBasePath() + "sw.js?v=20261201-06", location.href).href;
    const isExpectedWorker = worker => worker?.scriptURL === expectedScript;
    if (isExpectedWorker(navigator.serviceWorker.controller)) {
        return Promise.resolve(navigator.serviceWorker.controller);
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (controller, error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            navigator.serviceWorker.removeEventListener("controllerchange", onChange);
            if (controller) resolve(controller);
            else reject(error);
        };
        const onChange = () => {
            const controller = navigator.serviceWorker.controller;
            if (isExpectedWorker(controller)) finish(controller);
        };
        const timer = setTimeout(() => {
            finish(null, new Error(
                "The new Scramjet 2.x service worker did not take control. " +
                "Close other StatSJ tabs and reload, then check the service-worker registration."
            ));
        }, timeoutMs);

        navigator.serviceWorker.addEventListener("controllerchange", onChange);
        // Recheck after listener registration to avoid missing a fast activation.
        onChange();
    });
}

// =====================================================
// MAIN INITIALIZATION
// =====================================================
document.addEventListener('DOMContentLoaded', async function () {
    try {
        // initializeWithBestServer() below performs the Wisp connectivity check.
        await initializeWithBestServer();

        if (!("serviceWorker" in navigator)) {
            throw new Error("This browser does not support service workers, which are required for proxied pages.");
        }

        // Register and activate the worker BEFORE creating any Scramjet frames.
        swRegistration = await navigator.serviceWorker.register(
            getBasePath() + "sw.js?v=20261201-06",
            { scope: getBasePath(), updateViaCache: "none" }
        );

        const readyRegistration = await Promise.race([
            navigator.serviceWorker.ready,
            new Promise((_, reject) => setTimeout(
                () => reject(new Error("Service worker activation timed out after 12 seconds.")),
                12000
            ))
        ]);

        // The active worker can receive configuration before it controls this page.
        sendConfig(readyRegistration);

        const controllingWorker = await waitForServiceWorkerControl(12000);
        console.info("[StatSJ startup] Service worker controls this page:", {
            scriptURL: controllingWorker.scriptURL,
            state: controllingWorker.state,
            scope: swRegistration.scope
        });

        // Initialize the official Scramjet 2.x Controller against the active worker.
        await getSharedScramjet(controllingWorker);
        console.info("[StatSJ startup] Scramjet 2.x transport ready.");

        swRegistration.update().catch(error =>
            console.warn("Service worker update check failed:", error)
        );

        await initializeBrowser();
    } catch (err) {
        console.error("[StatSJ startup] Initialization failed:", err);
        const root = document.getElementById("app");
        if (root) {
            root.replaceChildren();
            const panel = document.createElement("section");
            panel.setAttribute("role", "alert");
            panel.style.cssText = "max-width:600px;margin:10vh auto;padding:24px;font:14px/1.6 system-ui,sans-serif;color:#202124;background:#fff;border:1px solid #dadce0;border-radius:12px";
            const heading = document.createElement("h1");
            heading.textContent = "The browser couldn't start";
            heading.style.cssText = "margin:0 0 8px;font-size:20px";
            const detail = document.createElement("pre");
            detail.textContent = String(err?.message ?? err ?? "An unknown initialization error occurred.");
            detail.style.cssText = "margin:0 0 16px;color:#5f6368;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.5 monospace";
            const retry = document.createElement("button");
            retry.textContent = "Reload";
            retry.style.cssText = "padding:9px 16px;border:1px solid #dadce0;border-radius:20px;background:#fff;cursor:pointer";
            retry.onclick = () => location.reload();
            panel.append(heading, detail, retry);
            root.append(panel);
        }
    }
});
