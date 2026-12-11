const express = require('express');
const { db } = require('../firebase');
const { chatsCache, messagesCache, isCacheReady, upsertChat, upsertMessage, getStats, pub, renamedSince } = require('../cache');
const { VERSION } = require('../config');
const { getIsConnected, getAvatar, getContactAbout, getGroupInfo, subscribePresence, getPresence } = require('../whatsapp');
const { clients, enforceConnectionCeiling } = require('../sseManager');
const { verifyApiToken } = require('../auth');

const router = express.Router();

router.get('/ping', (req, res) => {
    res.status(200).send('Pong');
});

// Private health report: cache size, queued writes, snapshot and quota state
router.get('/api/health', verifyApiToken, (req, res) => {
    res.json({
        version: VERSION,
        uptimeSeconds: Math.floor(process.uptime()),
        whatsappConnected: getIsConnected(),
        ...getStats()
    });
});

// Profile picture preview for a chat (added)
router.get('/api/avatar/:jid', verifyApiToken, async (req, res) => {
    try {
        const rec = await getAvatar(String(req.params.jid), req.query.size === 'full');
        if (!rec || !rec.data) return res.status(404).end();
        res.set('Content-Type', rec.mime || 'image/jpeg');
        res.set('Cache-Control', 'private, max-age=86400');
        res.send(Buffer.from(rec.data, 'base64'));
    } catch (e) { res.status(404).end(); }
});

// Online / typing / last seen for the given chats (added). Subscribes politely, then answers from memory.
router.get('/api/presence', verifyApiToken, (req, res) => {
    const jids = String(req.query.jids || '').split(',').filter(Boolean).slice(0, 20);
    subscribePresence(jids).catch(() => {});
    res.json(getPresence(jids));
});

// Contact / group details for the info panel (added)
router.get('/api/contact/:jid', verifyApiToken, async (req, res) => {
    const ids = String(req.params.jid).split(',').filter(Boolean).slice(0, 6);
    const chats = ids.map(id => ({ id, ...(chatsCache.get(id) || {}) }));
    const pick = (k) => { for (const c of chats) if (c[k] != null && c[k] !== '') return c[k]; return null; };
    let messages = 0, media = 0, calls = 0, deleted = 0, first = null;
    for (const id of ids) {
        const msgs = messagesCache.get(id); if (!msgs) continue;
        msgs.forEach(m => { messages++; if (m.media) media++; if (m.type === 'call') calls++; if (m.deleted) deleted++; if (!first || (m.timestamp || 0) < first) first = m.timestamp; });
    }
    const main = ids.find(i => i.endsWith('@s.whatsapp.net')) || ids[0];
    const [about, group] = await Promise.all([getContactAbout(main), getGroupInfo(main)]);
    res.json({
        ids, phoneNumber: pick('phoneNumber') || (main.endsWith('@s.whatsapp.net') ? main.split('@')[0] : null),
        lid: ids.find(i => i.endsWith('@lid')) || null, savedName: pick('savedName'), pushName: pick('pushName'),
        username: pick('username'), customName: pick('customName'), displayName: pick('displayName'),
        blocked: chats.some(c => c.blocked), muteEndTime: pick('muteEndTime'), pinned: pick('pinned'), archived: chats.some(c => c.archived),
        deletedOnPhoneAt: pick('deletedOnPhoneAt'), clearedOnPhoneAt: pick('clearedOnPhoneAt'),
        about, group, stats: { messages, media, calls, deleted, firstLogged: first }
    });
});

// Star / unstar messages. Stored only in this logger, never sent to WhatsApp. (added)
router.post('/api/star', verifyApiToken, (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const starred = !!req.body?.starred;
    let n = 0;
    messagesCache.forEach((msgs, chatId) => {
        ids.forEach(id => { if (msgs.has(id)) { upsertMessage(chatId, id, { starred, starredAt: starred ? Math.floor(Date.now() / 1000) : null }); n++; } });
    });
    res.json({ ok: true, updated: n });
});
router.get('/api/starred', verifyApiToken, (req, res) => {
    const out = [];
    messagesCache.forEach((msgs, chatId) => {
        msgs.forEach(m => {
            if (!m.starred) return;
            const c = chatsCache.get(chatId) || {};
            out.push({ ...m, chatId, chatName: c.customName || c.displayName || c.phoneNumber || chatId.split('@')[0] });
        });
    });
    out.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    res.json(out);
});

// Every logged call across all chats, newest first (added)
router.get('/api/calls', verifyApiToken, (req, res) => {
    const calls = [];
    messagesCache.forEach((msgs, chatId) => {
        msgs.forEach((m) => {
            if (m.type !== 'call') return;
            const c = chatsCache.get(chatId) || {};
            calls.push({ ...m, chatId, chatName: c.customName || c.displayName || c.phoneNumber || chatId.split('@')[0] });
        });
    });
    calls.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    res.json(calls.slice(0, 1000));
});

// Stored photo / voice note / sticker for one message (added)
router.get('/api/media/:id', verifyApiToken, async (req, res) => {
    try {
        const snap = await db.collection('media').doc(String(req.params.id)).get();
        if (!snap.exists) return res.status(404).json({ error: 'No media stored for this message' });
        const m = snap.data();
        res.set('Content-Type', m.mime || 'application/octet-stream');
        res.set('Cache-Control', 'private, max-age=31536000, immutable');
        let b64 = m.data || '';
        if (!b64 && m.parts) {
            const snaps = await Promise.all(Array.from({ length: m.parts }, (_, i) => snap.ref.collection('parts').doc(String(i)).get()));
            b64 = snaps.map(p => (p.exists ? p.data().data : '')).join('');
        }
        res.send(Buffer.from(b64, 'base64'));
    } catch (err) {
        res.status(500).json({ error: 'Media lookup failed' });
    }
});

// --- API: Server Sent Events ---
router.get('/api/chats/stream', verifyApiToken, async (req, res) => {
    if (!isCacheReady()) return res.status(503).json({ error: 'Cache still warming, retry shortly' });

    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    if (res.flushHeaders) res.flushHeaders();
    if (res.socket) res.socket.setNoDelay(true);
    res.write('\n');

    const cleanup = () => {
        clients.chats.delete(res);
    };

    enforceConnectionCeiling(req, res, cleanup);
    clients.chats.add(res);

    try {
        const grouped = {};

        chatsCache.forEach((data, docId) => {
            const phone = data.phoneNumber || data.id.split('@')[0];

            if (!grouped[phone]) {
                grouped[phone] = { ...data, ids: [data.id] };
            } else {
                grouped[phone].ids.push(data.id);
                if ((data.lastActive || 0) > (grouped[phone].lastActive || 0)) {
                    grouped[phone].lastActive = data.lastActive;
                    grouped[phone].preview = data.preview || grouped[phone].preview;
                    grouped[phone].previewFromMe = data.previewFromMe;
                    grouped[phone].previewSender = data.previewSender;
                }
                grouped[phone].unread = (grouped[phone].unread || 0) + (data.unread || 0);
                grouped[phone].pinned = Math.max(grouped[phone].pinned || 0, data.pinned || 0) || null;
                grouped[phone].muteEndTime = (grouped[phone].muteEndTime === -1 || data.muteEndTime === -1) ? -1 : (Math.max(grouped[phone].muteEndTime || 0, data.muteEndTime || 0) || null);
                grouped[phone].archived = !!(grouped[phone].archived || data.archived);
                grouped[phone].blocked = !!(grouped[phone].blocked || data.blocked);
                grouped[phone].deletedOnPhoneAt = Math.max(grouped[phone].deletedOnPhoneAt || 0, data.deletedOnPhoneAt || 0) || null;
                grouped[phone].clearedOnPhoneAt = Math.max(grouped[phone].clearedOnPhoneAt || 0, data.clearedOnPhoneAt || 0) || null;
                if (data.savedName && !grouped[phone].savedName) { grouped[phone].savedName = data.savedName; grouped[phone].displayName = data.savedName; grouped[phone].notifyOnly = false; }
                if (data.customName) grouped[phone].customName = data.customName;
            }
        });

        res.write(`event: initial\ndata: ${JSON.stringify(Object.values(grouped))}\n\n`);
    } catch (e) {
        console.error("Error sending initial chats:", e);
    }
});

router.get('/api/messages/stream', verifyApiToken, async (req, res) => {
    if (!isCacheReady()) return res.status(503).json({ error: 'Cache still warming, retry shortly' });

    const { chatId, since } = req.query;
    if (!chatId) return res.status(400).send('Missing chatId');

    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    if (res.flushHeaders) res.flushHeaders();
    if (res.socket) res.socket.setNoDelay(true);
    res.write('\n');

    const cleanup = () => {
        const chatClients = clients.messages.get(chatId);
        if (chatClients) {
            chatClients.delete(res);
            if (chatClients.size === 0) clients.messages.delete(chatId);
        }
    };

    enforceConnectionCeiling(req, res, cleanup);

    if (!clients.messages.has(chatId)) {
        clients.messages.set(chatId, new Set());
    }
    clients.messages.get(chatId).add(res);

    try {
        let initialMessages = [];
        const chatMsgs = messagesCache.get(chatId);

        if (chatMsgs) {
            const sinceTs = since ? parseInt(since, 10) : 0;
            for (const msg of chatMsgs.values()) {
                if (msg.timestamp > sinceTs || (msg.deletedAt && msg.deletedAt > sinceTs) || (msg.editedAt && msg.editedAt > sinceTs)) {
                    initialMessages.push(pub(msg));
                }
            }
            initialMessages.sort((a, b) => a.timestamp - b.timestamp);
        }

        res.write(`event: initial\ndata: ${JSON.stringify(initialMessages)}\n\n`);
    } catch (e) {
        console.error("Error sending initial messages:", e);
    }
});

// Global sync stream: one connection covers messages for ALL chats, so the
// client doesn't need to open a new SSE connection per chat it opens.
router.get('/api/sync/stream', verifyApiToken, async (req, res) => {
    if (!isCacheReady()) return res.status(503).json({ error: 'Cache still warming, retry shortly' });

    const { since } = req.query;

    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    if (res.flushHeaders) res.flushHeaders();
    if (res.socket) res.socket.setNoDelay(true);
    res.write('\n');

    const cleanup = () => {
        clients.sync.delete(res);
    };

    enforceConnectionCeiling(req, res, cleanup);
    clients.sync.add(res);

    try {
        const sinceTs = since ? parseInt(since, 10) : 0;
        const initialMessages = [];
        const renamed = renamedSince(sinceTs);

        messagesCache.forEach((msgMap, chatId) => {
            const isGroup = chatId.endsWith('@g.us');
            for (const msg of msgMap.values()) {
                if (msg.timestamp > sinceTs || (msg.deletedAt && msg.deletedAt > sinceTs) || (msg.editedAt && msg.editedAt > sinceTs)) {
                    initialMessages.push({ ...pub(msg), chatId });
                } else if (isGroup && !msg.fromMe && renamed.size) {
                    const out = pub(msg);
                    if (renamed.has(out.senderName)) initialMessages.push({ ...out, chatId });   // sender was renamed
                }
            }
        });

        initialMessages.sort((a, b) => a.timestamp - b.timestamp);

        res.write(`event: initial\ndata: ${JSON.stringify(initialMessages)}\n\n`);
    } catch (e) {
        console.error("Error sending initial sync payload:", e);
    }
});

// --- API: Full Resync (used by the client's "Reset" flow) ---
// Lightweight manifest: chat metadata + per-chat message counts, no message
// bodies. Lets the client know the true total up front so it can show real
// download progress instead of a fake/local-only percentage.
router.get('/api/export/chats', verifyApiToken, async (req, res) => {
    if (!isCacheReady()) return res.status(503).json({ error: 'Cache still warming, retry shortly' });

    try {
        const chats = [];
        let totalMessages = 0;

        chatsCache.forEach((data, id) => {
            const count = messagesCache.has(id) ? messagesCache.get(id).size : 0;
            totalMessages += count;
            chats.push({ ...data, messageCount: count });
        });

        res.json({ chats, totalMessages });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Plain JSON (not SSE) — all messages for a single chat. Called once per
// chat by the client's resync loop so progress can be updated after each
// chat finishes, instead of waiting on one all-chats blob.
router.get('/api/export/messages', verifyApiToken, async (req, res) => {
    if (!isCacheReady()) return res.status(503).json({ error: 'Cache still warming, retry shortly' });

    const { chatId } = req.query;
    if (!chatId) return res.status(400).json({ error: 'Missing chatId' });

    try {
        const msgMap = messagesCache.get(chatId);
        const messages = msgMap ? Array.from(msgMap.values()).map(pub) : [];
        res.json({ chatId, messages });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- API: Standard Actions ---
router.post('/api/rename', verifyApiToken, async (req, res) => {
    if (!isCacheReady()) return res.status(503).json({ error: 'Cache still warming, retry shortly' });

    const { id, customName } = req.body;
    if (!id || !customName) return res.status(400).json({ error: 'Missing parameters' });

    try {
        // RAM now, Firestore queued (retried if it is down)
        upsertChat(id, { customName });

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/api/export', verifyApiToken, async (req, res) => {
    if (!isCacheReady()) return res.status(503).json({ error: 'Cache still warming, retry shortly' });

    try {
        const exportData = { chats: {}, messages: {} };

        chatsCache.forEach((data, id) => exportData.chats[id] = data);
        messagesCache.forEach((msgMap, chatId) => {
            exportData.messages[chatId] = Array.from(msgMap.values()).map(pub);
        });

        res.json(exportData);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
