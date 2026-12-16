/* ============================================================
 *  ACCOUNTS  —  one viewer, many loggers (WhatsApp #1, #2, Telegram…)
 *
 *  Each account is its own logger backend (a Render URL). You log in
 *  once with the SAME username/password on every account, then switch
 *  between them from the dropdown at the top — no logging out.
 *
 *  The default account below is the only thing you must set to get
 *  started. Add more accounts from Settings → Accounts (or they get
 *  added for you). Your list is saved in this browser.
 * ============================================================ */

const DEFAULT_ACCOUNTS = [
    { id: 'wa1', name: 'WhatsApp (main)', url: 'https://wa-logger-nouredin.onrender.com', type: 'whatsapp' }
    // more get added here automatically, e.g.
    // { id: 'wa2', name: 'WhatsApp (2nd)', url: 'https://wa-logger-nouredin-2.onrender.com', type: 'whatsapp' },
    // { id: 'tg',  name: 'Telegram',       url: 'https://tg-logger-nouredin.onrender.com',  type: 'telegram' },
];

/* ----------------------- accounts state ------------------------ */
function loadAccounts() {
    try {
        const saved = JSON.parse(localStorage.getItem('wp_accounts') || 'null');
        if (Array.isArray(saved) && saved.length) {
            // keep the built-in default's URL fresh if the user never renamed it
            return saved;
        }
    } catch (e) {}
    return DEFAULT_ACCOUNTS.slice();
}
let ACCOUNTS = loadAccounts();
let currentAccountId = localStorage.getItem('wp_current_account') || (ACCOUNTS[0] && ACCOUNTS[0].id) || 'wa1';
if (!ACCOUNTS.find(a => a.id === currentAccountId)) currentAccountId = ACCOUNTS[0].id;

function saveAccounts() { localStorage.setItem('wp_accounts', JSON.stringify(ACCOUNTS)); }
function currentAccount() { return ACCOUNTS.find(a => a.id === currentAccountId) || ACCOUNTS[0]; }

/* The whole app reads this. It always points at the selected account's backend. */
var RENDER_BACKEND_URL = currentAccount().url;

/* ----------------------- per-account tokens -------------------- */
let _sessionPassword = '';   // kept in memory only (never saved) so switching can get a token silently
let _sessionUsername = 'nouredin';
function getTokens() { try { return JSON.parse(localStorage.getItem('wp_tokens') || '{}'); } catch (e) { return {}; } }
function setToken(id, token) { const t = getTokens(); t[id] = token; localStorage.setItem('wp_tokens', JSON.stringify(t)); if (id === currentAccountId) localStorage.setItem('wp_api_token', token); }

async function fetchTokenFor(acc) {
    if (!acc || !acc.url || !_sessionPassword) return null;
    try {
        const r = await fetch(`${acc.url}/api/verify`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: _sessionUsername, password: _sessionPassword })
        });
        const d = await r.json();
        if (d && d.success && d.token) { setToken(acc.id, d.token); return d.token; }
    } catch (e) {}
    return null;
}
// Log in to every account in the background so switching is instant.
async function warmAllTokens() {
    await Promise.all(ACCOUNTS.filter(a => a.id !== currentAccountId).map(a => fetchTokenFor(a).catch(() => {})));
    renderAccountSwitcher();
}

/* ----------------------- switching ----------------------------- */
async function switchAccount(id) {
    if (id === currentAccountId) return;
    const acc = ACCOUNTS.find(a => a.id === id);
    if (!acc) return;

    // tear down live streams of the old account
    try { chatEventSource && chatEventSource.close(); } catch (e) {}
    try { syncEventSource && syncEventSource.close(); } catch (e) {}
    chatEventSource = null; syncEventSource = null;

    currentAccountId = id;
    localStorage.setItem('wp_current_account', id);
    RENDER_BACKEND_URL = acc.url;

    // make sure we have a token for this account
    const tokens = getTokens();
    if (tokens[id]) localStorage.setItem('wp_api_token', tokens[id]);
    else {
        const t = await fetchTokenFor(acc);
        if (!t) { // can't reach it / not set up yet
            if (typeof showToast === 'function') showToast(`Couldn't connect to ${acc.name}. Check it's set up, then log in again.`);
            // revert
            currentAccountId = localStorage.getItem('wp_current_account_prev') || ACCOUNTS[0].id;
            return;
        }
    }
    localStorage.setItem('wp_current_account_prev', id);

    // reset the view and the per-account local cache, then reload
    try { if (typeof dbInstance !== 'undefined' && dbInstance) { dbInstance.close(); dbInstance = null; } } catch (e) {}
    rawChatsMap = new Map(); currentMessages = []; activeChatId = null; activeChatIds = [];
    if (typeof maxCachedTimestamp !== 'undefined') maxCachedTimestamp = 0;
    const cl = document.getElementById('contactList'); if (cl) cl.innerHTML = '';
    const mc = document.getElementById('messagesContainer'); if (mc) mc.innerHTML = '<div class="empty-state"><p>Select a conversation</p></div>';
    document.getElementById('headerName') && (document.getElementById('headerName').innerText = '');
    document.getElementById('headerId') && (document.getElementById('headerId').innerText = '');

    try { await initIndexedDB(); } catch (e) {}
    renderAccountSwitcher();
    if (typeof startAppSync === 'function') startAppSync();
}

/* ----------------------- switcher UI --------------------------- */
function accountIcon(type) {
    if (type === 'telegram') return 'send';
    return 'chat';   // whatsapp / default
}
function renderAccountSwitcher() {
    const host = document.getElementById('accountSwitcher');
    if (!host) return;
    if (ACCOUNTS.length <= 1) { host.innerHTML = ''; host.style.display = 'none'; return; }
    host.style.display = '';
    const tokens = getTokens();
    host.innerHTML = ACCOUNTS.map(a => {
        const active = a.id === currentAccountId;
        const ready = active || !!tokens[a.id];
        return `<button class="acct-chip ${active ? 'active' : ''}" title="${escapeHtmlAttr(a.name)}${ready ? '' : ' (tap to connect)'}" onclick="switchAccount('${a.id}')">
            <span class="material-symbols-rounded">${accountIcon(a.type)}</span><span class="acct-name">${escapeHtmlAttr(a.name)}</span>${ready ? '' : '<span class="acct-dot"></span>'}
        </button>`;
    }).join('');
}
function escapeHtmlAttr(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/* ----------------------- account management (Settings) --------- */
function renderAccountsSettings() {
    const host = document.getElementById('accountsList');
    if (!host) return;
    host.innerHTML = ACCOUNTS.map((a, i) => `
        <div class="acct-row">
            <span class="material-symbols-rounded">${accountIcon(a.type)}</span>
            <div class="acct-row-main">
                <input class="acct-input" value="${escapeHtmlAttr(a.name)}" onchange="updateAccountField(${i},'name',this.value)" placeholder="Name">
                <input class="acct-input small" value="${escapeHtmlAttr(a.url)}" onchange="updateAccountField(${i},'url',this.value)" placeholder="https://...onrender.com">
            </div>
            ${a.id === 'wa1' ? '' : `<button class="icon-btn" title="Remove" onclick="removeAccount(${i})"><span class="material-symbols-rounded">delete</span></button>`}
        </div>`).join('') +
        `<button class="m3-btn tonal" style="margin-top:10px" onclick="addAccountRow()"><span class="material-symbols-rounded">add</span> Add account</button>`;
}
function updateAccountField(i, field, val) {
    if (!ACCOUNTS[i]) return;
    val = (val || '').trim();
    if (field === 'url') val = val.replace(/\/+$/, '');
    ACCOUNTS[i][field] = val;
    saveAccounts(); renderAccountSwitcher();
}
function addAccountRow() {
    const id = 'acc' + Date.now().toString(36);
    ACCOUNTS.push({ id, name: 'New account', url: '', type: 'whatsapp' });
    saveAccounts(); renderAccountsSettings(); renderAccountSwitcher();
}
function removeAccount(i) {
    if (!ACCOUNTS[i] || ACCOUNTS[i].id === 'wa1') return;
    const removed = ACCOUNTS[i].id;
    ACCOUNTS.splice(i, 1); saveAccounts();
    if (currentAccountId === removed) switchAccount(ACCOUNTS[0].id);
    renderAccountsSettings(); renderAccountSwitcher();
}
function setAccountType(i, type) { if (ACCOUNTS[i]) { ACCOUNTS[i].type = type; saveAccounts(); renderAccountsSettings(); renderAccountSwitcher(); } }
