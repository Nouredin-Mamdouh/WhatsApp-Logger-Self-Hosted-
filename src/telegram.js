// ---------------------------------------------------------------------------
// Telegram logger (MTProto via gramjs). Drop-in replacement for whatsapp.js:
// it feeds the SAME cache (upsertChat / upsertMessage / markMessageDeleted /
// editMessage) so every API route and the whole viewer work unchanged.
//
// Enabled when LOGGER_TYPE=telegram. Needs TG_API_ID and TG_API_HASH
// (free, from https://my.telegram.org). The user links by entering their
// phone number + the login code Telegram sends (and 2FA password if set),
// on the backend's home page. The session string is saved in Firestore.
// Telegram has an OFFICIAL client API, so this does not risk a ban.
// ---------------------------------------------------------------------------
const { col, colName } = require('./firebase');
const { upsertChat, upsertMessage, markMessageDeleted, editMessage, chatsCache, messagesCache } = require('./cache');

let TelegramClient, Api, StringSession, NewMessage, EditedMessage, DeletedMessage, Raw;
try {
    ({ TelegramClient, Api } = require('telegram'));
    ({ StringSession } = require('telegram/sessions'));
    ({ NewMessage } = require('telegram/events'));
    ({ EditedMessage } = require('telegram/events/EditedMessage'));
    ({ DeletedMessage } = require('telegram/events/DeletedMessage'));
    ({ Raw } = require('telegram/events/Raw'));
} catch (e) {
    console.error('System: Telegram library not installed. Run `npm i telegram`. ' + e.message);
}

const API_ID = Number(process.env.TG_API_ID || 0);
const API_HASH = (process.env.TG_API_HASH || '').trim();

let client = null;
let connected = false;
let me = null;                 // our own user
let login = { phone: '', phoneCodeHash: '', needPassword: false, status: 'idle', error: '' };

const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
const CHUNK_CHARS = 900 * 1024;

// ------------------------------- helpers -----------------------------------
const toSec = (d) => {
    if (!d) return Math.floor(Date.now() / 1000);
    if (typeof d === 'number') return d > 1e11 ? Math.floor(d / 1000) : Math.floor(d);
    if (d.getTime) return Math.floor(d.getTime() / 1000);
    return Math.floor(Date.now() / 1000);
};
const idStr = (v) => (v == null ? '' : (v.value != null ? String(v.value) : String(v)));

// A WhatsApp-style id so the viewer's group/user logic (…@g.us / …@s.whatsapp.net) just works.
function chatViewId(rawId, isUser) { return `tg${idStr(rawId)}@${isUser ? 's.whatsapp.net' : 'g.us'}`; }
function msgKey(rawChatId, msgId) { return `${idStr(rawChatId)}_${msgId}`; }

function entityName(ent) {
    if (!ent) return '';
    if (ent.title) return ent.title;
    const fn = [ent.firstName, ent.lastName].filter(Boolean).join(' ').trim();
    if (fn) return fn;
    if (ent.username) return '@' + ent.username;
    return '';
}

function mediaInfo(message) {
    const m = message.media;
    if (!m) return null;
    const cn = m.className || '';
    if (cn === 'MessageMediaPhoto' || message.photo) return { type: 'image', mime: 'image/jpeg', label: 'Image' };
    if (message.sticker) return { type: 'sticker', mime: 'image/webp', label: 'Sticker' };
    if (message.voice) return { type: 'voice', mime: 'audio/ogg', label: 'Voice' };
    if (message.videoNote) return { type: 'video', mime: 'video/mp4', label: 'Video note' };
    if (message.gif) return { type: 'gif', mime: 'video/mp4', label: 'GIF' };
    if (message.video) return { type: 'video', mime: 'video/mp4', label: 'Video' };
    if (message.audio) return { type: 'audio', mime: 'audio/mpeg', label: 'Audio' };
    if (message.document) {
        const dm = message.document;
        return { type: 'document', mime: (dm && dm.mimeType) || 'application/octet-stream', label: 'Document' };
    }
    if (cn === 'MessageMediaGeo' || cn === 'MessageMediaGeoLive') return { type: 'location', mime: '', label: 'Location' };
    if (cn === 'MessageMediaContact') return { type: 'contact', mime: '', label: 'Contact' };
    if (cn === 'MessageMediaPoll') return { type: 'poll', mime: '', label: 'Poll' };
    return { type: 'document', mime: '', label: 'Attachment' };
}

async function saveMedia(message, info, viewChatId, keyId) {
    if (!info || !['image', 'voice', 'audio', 'sticker', 'video', 'gif', 'document'].includes(info.type)) return;
    try {
        const buf = await client.downloadMedia(message, {});
        if (!buf || buf.length > MAX_MEDIA_BYTES) return;
        const b64 = Buffer.from(buf).toString('base64');
        const parts = Math.ceil(b64.length / CHUNK_CHARS);
        const ref = col('media').doc(keyId);
        for (let i = 0; i < parts; i++) await ref.collection('parts').doc(String(i)).set({ data: b64.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS) });
        await ref.set({ chat: viewChatId, mime: info.mime, size: buf.length, parts, at: Math.floor(Date.now() / 1000) });
        upsertMessage(viewChatId, keyId, { media: true, mime: info.mime });
    } catch (e) { /* media may be unavailable */ }
}

// ------------------------------ message in ---------------------------------
async function describe(message) {
    let text = message.message || '';
    const info = mediaInfo(message);
    let type = 'text';
    if (info) {
        type = info.type;
        if (!text) text = `[--- ${info.label} ---]`;
        else text = `[--- ${info.label} ---] ${text}`;   // caption
    }
    if (message.action) {   // service messages (joined, pinned, call, etc.)
        const act = message.action.className || 'Action';
        if (/PhoneCall/i.test(act)) {
            type = 'call';
            const reason = message.action.reason ? message.action.reason.className : '';
            text = `[--- ${message.action.video ? 'Video call' : 'Voice call'}${/Missed/i.test(reason) ? ' (missed)' : ''} ---]`;
        } else {
            type = 'system';
            text = `[--- ${act.replace(/^MessageAction/, '')} ---]`;
        }
    }
    return { text, type, info };
}

async function handleMessage(message, isEdit) {
    try {
        if (!message) return;
        const rawChat = message.chatId != null ? message.chatId : (await message.getChat())?.id;
        if (rawChat == null) return;
        const isUser = !!message.isPrivate;
        const viewChatId = chatViewId(rawChat, isUser);
        const keyId = msgKey(rawChat, message.id);
        const ts = toSec(message.date);
        const fromMe = !!message.out;

        const { text, type, info } = await describe(message);

        if (isEdit) {
            editMessage(viewChatId, keyId, text, ts);
            return;
        }

        // sender (for group display)
        let senderName = fromMe ? 'Me' : '';
        let senderPhone = null;
        if (!isUser && !fromMe) {
            try { const s = await message.getSender(); senderName = entityName(s) || 'Unknown'; if (s && s.phone) senderPhone = String(s.phone); } catch (e) { senderName = 'Unknown'; }
        }

        const data = {
            id: keyId, text, type,
            senderId: viewChatId, senderName: senderName || (fromMe ? 'Me' : 'Unknown'),
            timestamp: ts, fromMe
        };
        if (!isUser && !fromMe && senderName) { data.senderName = senderName; if (senderPhone) data.senderPhone = senderPhone; }
        if (type === 'call') { data.type = 'call'; data.call = 'logged'; data.video = /Video/.test(text); }

        // reply quote
        try {
            const rid = message.replyTo && (message.replyTo.replyToMsgId || message.replyToMsgId);
            if (rid) {
                const qKey = msgKey(rawChat, rid);
                const orig = messagesCache.get(viewChatId)?.get(qKey);
                data.quote = { id: qKey, text: (orig?.text || '').slice(0, 300), name: orig ? (orig.fromMe ? 'You' : orig.senderName) : null, fromMe: orig ? !!orig.fromMe : false };
            }
        } catch (e) {}

        upsertMessage(viewChatId, keyId, data);
        if (info) saveMedia(message, info, viewChatId, keyId);

        // chat preview + bump
        const prev = chatsCache.get(viewChatId) || {};
        const preview = text;
        if (ts >= (prev.lastActive || 0)) {
            upsertChat(viewChatId, {
                id: viewChatId, lastActive: ts, preview,
                previewFromMe: fromMe,
                previewSender: fromMe ? 'You' : (!isUser ? senderName : ''),
                ...(fromMe ? { unread: 0 } : {})
            });
        }
        if (!prev.displayName && !prev.savedName) ensureChatName(viewChatId, rawChat, isUser, message).catch(() => {});
    } catch (e) {
        console.error('System: Telegram message handling failed:', e.message);
    }
}

async function ensureChatName(viewChatId, rawChat, isUser, message) {
    try {
        let ent = null;
        try { ent = await (message ? message.getChat() : client.getEntity(rawChat)); } catch (e) {}
        if (!ent) return;
        const name = entityName(ent);
        const patch = { id: viewChatId };
        if (name) { patch.displayName = name; patch.savedName = name; }
        if (ent.username) patch.username = ent.username;
        if (ent.phone) patch.phoneNumber = String(ent.phone);
        upsertChat(viewChatId, patch);
    } catch (e) {}
}

function handleDeleted(event) {
    try {
        const ids = event.deletedIds || [];
        // Telegram deletes often don't name the chat. Search the cache by any chat that has the composite id.
        for (const did of ids) {
            let found = false;
            for (const [cid, map] of messagesCache) {
                // composite key ends with _<id>
                for (const key of map.keys()) {
                    if (key.endsWith('_' + did)) { markMessageDeleted(cid, key); found = true; break; }
                }
                if (found) break;
            }
        }
    } catch (e) {}
}

// ------------------------------ dialogs (chat list) ------------------------
async function loadDialogs() {
    try {
        const dialogs = await client.getDialogs({ limit: 300 });
        let n = 0;
        for (const d of dialogs) {
            try {
                const ent = d.entity;
                if (!ent) continue;
                const isUser = d.isUser;
                const rawId = ent.id;
                const viewChatId = chatViewId(rawId, isUser);
                const name = entityName(ent);
                const patch = {
                    id: viewChatId,
                    lastActive: toSec(d.date) || toSec(d.message && d.message.date),
                    unread: d.unreadCount || 0,
                    pinned: d.pinned ? 1 : null,
                    archived: !!d.archived
                };
                if (name) { patch.displayName = name; patch.savedName = name; }
                if (ent.username) patch.username = ent.username;
                if (ent.phone) patch.phoneNumber = String(ent.phone);
                if (d.message) {
                    patch.preview = d.message.message || (mediaInfo(d.message) ? `[--- ${mediaInfo(d.message).label} ---]` : '');
                    patch.previewFromMe = !!d.message.out;
                }
                upsertChat(viewChatId, patch);
                n++;
            } catch (e) {}
        }
        console.log(`System: Telegram chat list loaded (${n} chats).`);
    } catch (e) { console.error('System: Telegram dialogs load failed:', e.message); }
}

// ------------------------------ session store ------------------------------
async function loadSession() {
    try { const s = await col('tg_session').doc('session').get(); return s.exists ? (s.data().value || '') : ''; } catch (e) { return ''; }
}
async function saveSession(str) {
    try { await col('tg_session').doc('session').set({ value: str, at: Date.now() }); } catch (e) {}
}
async function clearSession() { try { await col('tg_session').doc('session').delete(); } catch (e) {} }

// ------------------------------ connect ------------------------------------
function makeClient(sessionStr) {
    return new TelegramClient(new StringSession(sessionStr || ''), API_ID, API_HASH, {
        connectionRetries: 10, autoReconnect: true, retryDelay: 2000, useWSS: true,
        baseLogger: { log() {}, info() {}, warn() {}, error(m) { console.error('TG:', m); }, debug() {} }
    });
}

function attachHandlers() {
    client.addEventHandler((e) => handleMessage(e.message, false), new NewMessage({}));
    client.addEventHandler((e) => handleMessage(e.message, true), new EditedMessage({}));
    client.addEventHandler((e) => handleDeleted(e), new DeletedMessage({}));
}

async function start() {
    if (!TelegramClient) { console.error('System: Telegram library missing; cannot start.'); return; }
    if (!API_ID || !API_HASH) { console.error('System: TG_API_ID / TG_API_HASH not set. Add them in Render, then relink.'); return; }
    const sessionStr = await loadSession();
    client = makeClient(sessionStr);
    try {
        await client.connect();
        if (await client.checkAuthorization()) {
            connected = true;
            me = await client.getMe();
            console.log(`System: Telegram connected as ${entityName(me) || me.id}. Logger active.`);
            attachHandlers();
            await loadDialogs();
            // label our own "Saved Messages" chat
            try { if (me) upsertChat(chatViewId(me.id, true), { displayName: `${entityName(me)} (You)`, savedName: `${entityName(me)} (You)` }); } catch (e) {}
        } else {
            console.log('System: Telegram not linked yet. Open the backend page and enter your phone number.');
        }
    } catch (e) {
        console.error('System: Telegram connect failed:', e.message);
    }
}

// ------------------------------ login (web flow) ---------------------------
async function tgStartLogin(phone) {
    if (!API_ID || !API_HASH) throw new Error('TG_API_ID / TG_API_HASH not set on the server.');
    phone = String(phone || '').trim();
    if (!phone) throw new Error('Enter your phone number in full international form, e.g. +60123456789');
    if (!client) client = makeClient('');
    if (!client.connected) await client.connect();
    login = { phone, phoneCodeHash: '', needPassword: false, status: 'code_sent', error: '' };
    const res = await client.sendCode({ apiId: API_ID, apiHash: API_HASH }, phone);
    login.phoneCodeHash = res.phoneCodeHash;
    return { status: 'code_sent' };
}

async function tgSubmitCode(code) {
    if (!login.phoneCodeHash) throw new Error('Request a code first.');
    try {
        await client.invoke(new Api.auth.SignIn({ phoneNumber: login.phone, phoneCodeHash: login.phoneCodeHash, phoneCode: String(code).trim() }));
    } catch (e) {
        if ((e.errorMessage || '').includes('SESSION_PASSWORD_NEEDED')) { login.needPassword = true; login.status = 'password'; return { status: 'password' }; }
        throw e;
    }
    await finishLogin();
    return { status: 'done' };
}

async function tgSubmitPassword(password) {
    await client.signInWithPassword({ apiId: API_ID, apiHash: API_HASH }, {
        password: async () => String(password),
        onError: (err) => { throw err; }
    });
    await finishLogin();
    return { status: 'done' };
}

async function finishLogin() {
    const str = client.session.save();
    await saveSession(str);
    connected = true;
    me = await client.getMe();
    login.status = 'done';
    console.log(`System: Telegram linked as ${entityName(me) || me.id}.`);
    attachHandlers();
    await loadDialogs();
}

function tgLoginState() { return { connected, status: login.status, needPassword: login.needPassword, phone: login.phone, me: me ? entityName(me) : null, configured: !!(API_ID && API_HASH) }; }

// ------------------------------ relog --------------------------------------
async function relog() {
    try { if (client) { try { await client.invoke(new Api.auth.LogOut()); } catch (e) {} await client.disconnect(); } } catch (e) {}
    await clearSession();
    connected = false; me = null; client = null;
    login = { phone: '', phoneCodeHash: '', needPassword: false, status: 'idle', error: '' };
    setTimeout(start, 500);
}

async function resyncContacts() { if (connected) await loadDialogs(); return { received: chatsCache.size }; }

// ------------------------------ avatars ------------------------------------
async function getAvatar(jid, full) {
    try {
        if (!connected || !client) return null;
        const raw = String(jid).replace(/^tg/, '').replace(/@.*/, '').replace('#full', '');
        const buf = await client.downloadProfilePhoto(raw, { isBig: !!full });
        if (!buf || !buf.length) return null;
        return { at: Date.now(), data: Buffer.from(buf).toString('base64'), mime: 'image/jpeg' };
    } catch (e) { return null; }
}

// ------------------------------ compat stubs (same names api.js imports) ----
function getIsConnected() { return connected; }
function getQrCodeData() { return null; }               // Telegram uses phone+code, not QR
function requestPairing() { return null; }
async function getContactAbout() { return null; }
async function getGroupInfo(jid) {
    try {
        if (!connected || !String(jid).endsWith('@g.us')) return null;
        const raw = String(jid).replace(/^tg/, '').replace(/@.*/, '');
        const ent = await client.getEntity(raw);
        return { subject: entityName(ent), desc: ent.about || '', size: ent.participantsCount || 0, created: ent.date ? toSec(ent.date) : null };
    } catch (e) { return null; }
}
function subscribePresence() {}
function getPresence() { return { contacts: {}, you: { lastActivity: null } }; }

module.exports = {
    start, startWhatsApp: start,   // alias so index.js/connector can call either
    getIsConnected, getQrCodeData, requestPairing, relog, resyncContacts,
    getAvatar, getContactAbout, getGroupInfo, subscribePresence, getPresence,
    tgStartLogin, tgSubmitCode, tgSubmitPassword, tgLoginState,
    isTelegram: true
};
