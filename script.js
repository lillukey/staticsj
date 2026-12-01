// =====================================================
// CONFIGURATION - Gets from config.js
// =====================================================
const ACCESS_KEY_STORAGE = "accessKey";
const AUTH_BASE = "https://my-wisp-iy59.onrender.com";   // where /auth lives (same server as the Wisp URL)

const DEFAULT_WISP = window.SITE_CONFIG?.defaultWisp ?? "wss://my-wisp-iy59.onrender.com/wisp/";
const WISP_SERVERS = [
  { 
    name: "Default Wisp", 
    url: "wss://my-wisp-iy59.onrender.com/wisp/",
    auth: true            // this server needs the passcode
  },
  { 
    name: "Cloudflare (backup)", 
    url: "wss://worker.lucas0li0825.workers.dev/wisp/", 
    manualOnly: true 
  }
];
const TRANSPORT_URL = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/epoxy-transport@2.1.28/dist/index.mjs";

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

// =====================================================
// LOGIN
// =====================================================
const getAccessKey = () => localStorage.getItem(ACCESS_KEY_STORAGE) || '';

// Adds the passcode to the connection address of servers flagged auth:true
function withKey(url) {
    const server = getAllWispServers().find(s => s.url === url);
    const key = getAccessKey();
    if (!server?.auth || !key) return url;
    const u = new URL(url);
    u.searchParams.set('key', key);
    return u.href;
}

// Asks the server whether the passcode is right: 'ok' | 'wrong' | 'limited' | 'error'
async function checkAccessKey(key) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 70000);   // the server may be asleep
    try {
        const res = await fetch(`${AUTH_BASE}/auth?key=${encodeURIComponent(key)}`, {
            cache: 'no-store',
            signal: ctrl.signal
        });
        if (res.status === 204) return 'ok';
        if (res.status === 401) return 'wrong';
        if (res.status === 429) return 'limited';
        return 'error';
    } catch {
        return 'error';
    } finally {
        clearTimeout(timer);
    }
}

// Runs in the background for returning visitors: if the passcode was changed, ask again
async function validateStoredKey() {
    if (await checkAccessKey(getAccessKey()) === 'wrong') {
        localStorage.removeItem(ACCESS_KEY_STORAGE);
        location.reload();
    }
}

// Shows the sign-in screen and resolves once the server accepts the passcode
function showLogin() {
    return new Promise((resolve) => {
        const root = document.getElementById('app');
        root.innerHTML = '';

        const wrap = document.createElement('div');
        wrap.className = 'login-screen';
        const card = document.createElement('form');
        card.className = 'login-card';

        const title = document.createElement('h1');
        title.textContent = 'Sign in';
        const hint = document.createElement('p');
        hint.textContent = 'Enter the passcode to continue.';
        const input = document.createElement('input');
        input.type = 'password';
        input.placeholder = 'Passcode';
        input.autocomplete = 'current-password';
        input.setAttribute('aria-label', 'Passcode');
        const button = document.createElement('button');
        button.type = 'submit';
        button.textContent = 'Continue';
        const msg = document.createElement('div');
        msg.className = 'login-msg';
        msg.setAttribute('role', 'alert');

        card.append(title, hint, input, button, msg);
        wrap.appendChild(card);
        root.appendChild(wrap);
        input.focus();

        card.onsubmit = async (e) => {
            e.preventDefault();
            const key = input.value;
            if (!key) return;

            button.disabled = true;
            msg.className = 'login-msg info';
            msg.textContent = 'Checking... the first check can take up to a minute if the server is asleep.';

            const result = await checkAccessKey(key);
            if (result === 'ok') {
                localStorage.setItem(ACCESS_KEY_STORAGE, key);
                root.innerHTML = '';
                resolve();
                return;
            }

            button.disabled = false;
            msg.className = 'login-msg';
            msg.textContent =
                result === 'wrong' ? 'Incorrect passcode.' :
                result === 'limited' ? 'Too many attempts. Try again in a few minutes.' :
                'Could not reach the server. Try again in a moment.';
            input.select();
        };
    });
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
            ws = new WebSocket(withKey(url));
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
    if (!autoswitch || allServers.length <= 1) return;

    const currentUrl = localStorage.getItem("proxServer") || DEFAULT_WISP;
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
let sharedScramjet = null;   // Shared Scramjet controller used by browser tabs
let bareConnection = null;   // bare-mux connection (sets the transport)
let swRegistration = null;

let tabs = [];
let activeTabId = null;
let nextTabId = 1;

// =====================================================
// TRANSPORT + SERVICE WORKER CONFIG
// =====================================================
// The transport is set HERE, in the page. The service worker only makes
// requests through a BareClient.
async function setupTransport(wispUrl) {
    if (!window.BareMux) throw new Error("bare-mux failed to load. Check the script tag in index.html.");
    if (!bareConnection) {
        bareConnection = new BareMux.BareMuxConnection(getBasePath() + "bareworker.js");
    }
    await bareConnection.setTransport(TRANSPORT_URL, [{ wisp: withKey(wispUrl) }]);
}

function sendConfig(registration) {
    const sw = registration?.active || navigator.serviceWorker.controller;
    if (!sw) return;
    sw.postMessage({
        type: "config",
        wispurl: localStorage.getItem("proxServer") ?? DEFAULT_WISP,
        servers: getAutoSwitchServers(),
        key: getAccessKey(),
        autoswitch: localStorage.getItem('wispAutoswitch') !== 'false'
    });
}

// =====================================================
// INITIALIZATION
// =====================================================
async function getSharedScramjet(retried = false) {
    if (sharedScramjet) return sharedScramjet;

    const basePath = getBasePath();
    const { ScramjetController } = $scramjetLoadController();

    sharedScramjet = new ScramjetController({
        prefix: basePath + "scramjet/",
        files: {
            wasm: "https://cdn.jsdelivr.net/gh/Destroyed12121/Staticsj@main/JS/scramjet.wasm.wasm",
            all: "https://cdn.jsdelivr.net/gh/Destroyed12121/Staticsj@main/JS/scramjet.all.js",
            sync: "https://cdn.jsdelivr.net/gh/Destroyed12121/Staticsj@main/JS/scramjet.sync.js"
        }
    });

    try {
        await sharedScramjet.init();
    } catch (err) {
        const msg = String(err?.message ?? err);
        // Handle IndexedDB schema errors by clearing the databases and retrying ONCE
        if (!retried && (msg.includes('IDBDatabase') || msg.includes('object stores'))) {
            console.warn('Scramjet IndexedDB error, clearing cache and retrying...');
            await Promise.all(['scramjet-data', 'scrambase', 'ScramjetData'].map(name =>
                new Promise(resolve => {
                    const req = indexedDB.deleteDatabase(name);
                    req.onsuccess = req.onerror = req.onblocked = () => resolve();
                })
            ));
            sharedScramjet = null;
            return getSharedScramjet(true);
        }
        sharedScramjet = null;
        throw err;
    }

    return sharedScramjet;
}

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
                        <h1>Connection Error</h1>
                        <p id="error-message">An error occurred.</p>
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
    document.getElementById('home-btn-nav').onclick = () => window.location.href = 'https://lillukey.github.io/staticsjv2/';
    document.getElementById('devtools-btn').onclick = toggleDevTools;
    document.getElementById('wisp-settings-btn').onclick = openSettings;

    elements.addrBar.onkeyup = (e) => e.key === 'Enter' && handleSubmit();
    elements.addrBar.onfocus = () => elements.addrBar.select();

    // Only accept "navigate" messages from the New Tab page (NT.html) inside one of our tabs
    window.addEventListener('message', (e) => {
        if (e.data?.type !== 'navigate' || typeof e.data.url !== 'string') return;
        const fromNewTabPage = tabs.some(t => {
            try {
                return t.frame.frame.contentWindow === e.source &&
                    /NT\.html$/.test(e.source.location.pathname);
            } catch { return false; }
        });
        if (fromNewTabPage) handleSubmit(e.data.url);
    });

    createTab(true);
    checkHashParameters();
}

// =====================================================
// TAB MANAGEMENT
// =====================================================
function createTab(makeActive = true) {
    const frame = sharedScramjet.createFrame();
    const tab = {
        id: nextTabId++,
        title: "New Tab",
        url: "NT.html",
        frame,
        loading: false,
        loadError: false,
        favicon: null,
        loadStartTime: null,
        navigationTimeout: null
    };

    frame.frame.src = "NT.html";

    frame.addEventListener("urlchange", (e) => {
        tab.url = e.url;
        tab.loading = true;
        tab.loadStartTime = Date.now();
        startNavigationTimeout(tab);

        try {
            const urlObj = new URL(e.url);
            tab.title = urlObj.hostname;
            tab.favicon = `https://www.google.com/s2/favicons?domain=${urlObj.hostname}&sz=32`;
        } catch {
            tab.title = "Browsing";
            tab.favicon = null;
        }

        updateTabsUI();
        updateAddressBar();
        updateLoadingBar(tab, 10);

    });

    frame.frame.addEventListener('load', () => {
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
            if (frame.frame.contentWindow.location.href.includes('NT.html')) {
                tab.title = "New Tab";
                tab.url = "";
                tab.favicon = null;
            }
        } catch { }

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
            if (message) message.textContent = "This page is taking too long to respond. The connection service may be unavailable. Check the browser's connection status and try again.";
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
            : `https://www.google.com/search?q=${encodeURIComponent(input)}`;
    }

    tab.loading = true;
    tab.loadError = false;
    tab.loadStartTime = Date.now();
    startNavigationTimeout(tab);
    updateLoadingBar(tab, 10);
    try {
        tab.frame.go(input);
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
    // Sign out
    const logoutRow = document.createElement('div');
    logoutRow.className = 'wisp-option';
    logoutRow.style.cssText = 'margin-top: 10px;';
    logoutRow.textContent = 'Sign out';
    logoutRow.onclick = () => {
        localStorage.removeItem(ACCESS_KEY_STORAGE);
        location.reload();
    };
    list.appendChild(logoutRow);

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
        ws = new WebSocket(withKey(url));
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

    navigator.serviceWorker.controller?.postMessage({ type: 'config', wispurl: url });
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
// MAIN INITIALIZATION
// =====================================================
// Wake the Render server in the background as soon as the page opens
function wakeWispServer(wsUrl) {
    try {
        const u = new URL(wsUrl);
        u.protocol = 'https:';
        u.pathname = '/';
        fetch(u.href, { mode: 'no-cors' }).catch(() => {});
    } catch {}
}
document.addEventListener('DOMContentLoaded', async function () {
    try {
        // Login gate: nothing else runs until the server accepts the passcode
        if (!getAccessKey()) await showLogin();
        else validateStoredKey();

        wakeWispServer(localStorage.getItem("proxServer") ?? DEFAULT_WISP);
        await initializeWithBestServer();
        await getSharedScramjet();

        // 1) Set the bare-mux transport (this is what makes requests work)
        const wispUrl = localStorage.getItem("proxServer") ?? DEFAULT_WISP;
        try {
            await setupTransport(wispUrl);
        } catch (transportError) {
            console.error("Transport setup failed:", transportError);
            notify('error', 'Connection setup failed', String(transportError?.message ?? transportError));
        }

        // 2) Register the service worker and send it its config
        if ('serviceWorker' in navigator) {
            try {
                swRegistration = await navigator.serviceWorker.register(getBasePath() + 'sw.js', { scope: getBasePath() });
                const readyRegistration = await Promise.race([
                    navigator.serviceWorker.ready,
                    new Promise((_, reject) => setTimeout(
                        () => reject(new Error("Service worker activation timed out.")),
                        8000
                    ))
                ]);
                sendConfig(readyRegistration);

                navigator.serviceWorker.addEventListener('message', async (event) => {
                    const { type, url, name, message } = event.data || {};
                    if (type === 'needConfig') {
                        // The worker was restarted by the browser and lost its config
                        sendConfig(swRegistration);
                    } else if (type === 'wispChanged') {
                        localStorage.setItem("proxServer", url);
                        try {
                            await setupTransport(url);   // actually move the connection
                            notify('info', 'Connection updated', `Now using ${name}.`);
                        } catch (err) {
                            console.error("Failed to switch transport:", err);
                            notify('error', 'Switch failed', String(err?.message ?? err));
                        }
                    } else if (type === 'wispError') {
                        console.error("Service worker reported an error:", event.data);
                        notify('error', 'Connection error', message || 'The service worker reported a connection problem.');
                    }
                });
                swRegistration.update().catch(error => console.warn("Service worker update check failed:", error));
            } catch (serviceWorkerError) {
                console.warn("Service worker is unavailable; the browser interface will still load:", serviceWorkerError);
                notify('warning', 'Background service unavailable', 'The browser interface loaded, but background page loading may not work until the service worker is ready.');
            }
        }

        await initializeBrowser();
    } catch (err) {
        console.error("Initialization error:", err);
        const root = document.getElementById("app");
        if (root) {
            root.replaceChildren();
            const panel = document.createElement("section");
            panel.setAttribute("role", "alert");
            panel.style.cssText = "max-width:560px;margin:12vh auto;padding:24px;font:14px/1.6 system-ui,sans-serif;color:#202124;background:#fff;border:1px solid #dadce0;border-radius:12px";
            const heading = document.createElement("h1");
            heading.textContent = "The browser couldn't start";
            heading.style.cssText = "margin:0 0 8px;font-size:20px";
            const detail = document.createElement("p");
            detail.textContent = String(err?.message ?? err ?? "An unknown initialization error occurred.");
            detail.style.cssText = "margin:0;color:#5f6368;overflow-wrap:anywhere";
            panel.append(heading, detail);
            root.append(panel);
        }
    }
});
