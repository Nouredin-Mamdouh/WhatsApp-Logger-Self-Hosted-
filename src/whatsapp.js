const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    Browsers,
    downloadMediaMessage
} = require('@whiskeysockets/baileys');
const { db, col, colName } = require('./firebase');
const { useFirestoreAuthState } = require('./authState');
const { upsertChat, upsertMessage, markMessageDeleted, editMessage, isQuotaError, isCacheReady, chatsCache, messagesCache } = require('./cache');
const { describeMessage, extractEdit, extractRevoke, unwrap } = require('./messageParser');
const { decryptSecretEdit, isMessageEdit } = require('./secretEdit');

// --- BAILEYS SETUP ---
let qrCodeData = null;
let sock = null;
let isConnected = false;

let consecutiveAuthFailures = 0;
let consecutiveConnectFailures = 0;

let contactsSeen = 0;          // saved-contact events received (used to report a resync)
let resyncing = false;
let autoResyncTried = false;   // the automatic first-time name sync runs at most once per process

// Baileys swallows its own sync failures into a silent logger. This one stays quiet except for warnings,
// errors and app-state sync lines, which go to the Logs page (each distinct line at most once a minute).
function makeBaileysLogger() {
    const recent = new Map();
    const interesting = /sync|snapshot|patch|app.?state|offline/i;
    const emit = (lvl, a, b) => {
        let msg = typeof a === 'string' ? a : (typeof b === 'string' ? b : '');
        let detail = '';
        if (a && typeof a === 'object') {
            const e = a.error || a.err;
            detail = typeof e === 'string' ? e : (e && (e.message || e.stack)) || '';
            if (!msg) msg = a.msg || a.name || '';
        }
        if (lvl === 'info' && !interesting.test(msg)) return;
        const line = `Baileys ${lvl}: ${msg}${detail ? ' | ' + String(detail).split('\n')[0].slice(0, 160) : ''}`.trim();
        const now = Date.now();
        if (now - (recent.get(line) || 0) < 60000) return;
        recent.set(line, now);
        if (recent.size > 200) recent.clear();
        console.log('System: ' + line);
    };
    const noop = () => {};
    const log = {
        level: 'info',
        trace: noop,
        debug: (a) => { try { if (a?.syncAction) onSyncAction(a.syncAction); } catch (e) { /* ignore */ } },
        info: (a, b) => emit('info', a, b),
        warn: (a, b) => emit('warn', a, b),
        error: (a, b) => emit('error', a, b),
        fatal: (a, b) => emit('error', a, b),
        child: () => log
    };
    return log;
}

// Each start gets a generation number; events from older sockets are ignored.
// This is what makes relog safe (the old socket can never restart or rewrite auth).
let generation = 0;
let startTimer = null;
let currentAuth = null;

function scheduleStart(ms) {
    if (startTimer) clearTimeout(startTimer);
    startTimer = setTimeout(() => { startTimer = null; startWhatsApp(); }, ms);
}

// Finds a stored message by id (the edit may arrive under a different JID spelling than the original)
function findStoredMessage(chatId, id) {
    const direct = messagesCache.get(chatId)?.get(id);
    if (direct) return { chatId, msg: direct };
    for (const [cid, map] of messagesCache) {
        const m = map.get(id);
        if (m) return { chatId: cid, msg: m };
    }
    return null;
}

// Who sent a message: normalized user parts of every JID spelling (phone/LID), group JID excluded
function authorIds(key, meIds) {
    if (key.fromMe) return ['me'];
    const out = new Set();
    for (const j of [key.participant, key.participantAlt, key.remoteJid, key.remoteJidAlt]) {
        if (!j || typeof j !== 'string' || j.endsWith('@g.us') || j.endsWith('@broadcast')) continue;
        out.add(j.split('@')[0].split(':')[0]);
    }
    return [...out];
}

async function handleSecretEdit(msg, se, remoteJid) {
    const id = se.targetMessageKey?.id;
    const found = id && findStoredMessage(se.targetMessageKey.remoteJid || remoteJid, id);
    if (!found || !found.msg.ms) {
        console.log(`System: Encrypted edit for ${id} skipped (${found ? 'original has no saved secret' : 'original not in log'}).`);
        if (found) editMessage(found.chatId, id, '[--- Edited: new text could not be read ---]', Math.floor(Date.now() / 1000));   // at least flag it as edited
        return;
    }
    const k = msg.key;
    // Only the author may edit: ignore forged edits from other group members
    const origIds = found.msg.sa;
    if (!Array.isArray(origIds) || !origIds.length) {
        console.log(`System: Encrypted edit for ${id} skipped (original sender unknown).`);
        return;
    }
    const editIds = authorIds(k);
    if (!editIds.some(x => origIds.includes(x))) {
        console.log(`System: Encrypted edit for ${id} rejected (editor is not the original sender).`);
        return;
    }
    const me = sock?.user || {};
    const senders = [k.participant, k.remoteJid, k.participantAlt, k.remoteJidAlt, ...(k.fromMe ? [me.id, me.lid] : [])];
    // The key may have been derived with the phone JID while the chat is addressed by LID (or the reverse)
    const chat = chatsCache.get(found.chatId) || chatsCache.get(k.remoteJid);
    if (chat?.phoneNumber) senders.push(`${chat.phoneNumber}@s.whatsapp.net`);
    const lm = sock?.signalRepository?.lidMapping;
    for (const j of [k.participant, k.remoteJid]) {
        if (!j || j.endsWith('@g.us')) continue;
        try {
            if (j.endsWith('@lid') && lm?.getPNForLID) senders.push(await lm.getPNForLID(j));
            if (j.endsWith('@s.whatsapp.net') && lm?.getLIDForPN) senders.push(await lm.getLIDForPN(j));
        } catch (e) {}
    }
    const decoded = decryptSecretEdit(se, { secret: Buffer.from(found.msg.ms, 'base64'), senders });
    if (!decoded) {
        console.log(`System: Encrypted edit for ${id} could not be decrypted. tried=[${[...new Set(senders.filter(Boolean))].join(' | ')}] iv=${se.encIv?.length} payload=${se.encPayload?.length} secret=${found.msg.ms ? Buffer.from(found.msg.ms, 'base64').length : 0}`);
        editMessage(found.chatId, id, '[--- Edited: new text could not be read ---]', Math.floor(Date.now() / 1000));
        return;
    }
    const edit = extractEdit(decoded, { id, remoteJid: found.chatId }, undefined);
    let text = edit?.text;
    let ts = edit?.ts;
    if (!text) {
        const d = describeMessage(decoded.protocolMessage?.editedMessage || decoded);
        text = d?.text;
    }
    if (!text) {
        console.log(`System: Encrypted edit for ${id} decrypted but had no text (keys=[${Object.keys(decoded).join(',')}]).`);
        return;
    }
    if (!ts) {
        const ms = decoded.protocolMessage?.timestampMs;
        ts = ms ? Math.floor((typeof ms.toNumber === 'function' ? ms.toNumber() : Number(ms)) / 1000) : Math.floor(Date.now() / 1000);
    }
    editMessage(found.chatId, id, text, ts);
}

// WhatsApp rejects outdated client versions with status 405. fetchLatestBaileysVersion() only reads the
// constant in the Baileys repo (which lags behind), so ask web.whatsapp.com first and keep it as fallback.
async function resolveWaVersion() {
    const live = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) });
    if (live.isLatest) {
        console.log(`System: Using WhatsApp Web version ${live.version.join('.')} (live).`);
        return live.version;
    }
    const { version } = await fetchLatestBaileysVersion({ signal: AbortSignal.timeout(10000) });
    console.log(`System: Live version lookup failed (${live.error?.message || 'unknown error'}). Using Baileys version ${version.join('.')}.`);
    return version;
}

// Baileys asks for only ONE batch of 100 queued (offline) items. With a bigger queue WhatsApp then waits,
// and live messages are held behind it. Keep asking until WhatsApp says the queue is finished.
function drainOfflineQueue(s) {
    let timer = null;
    let requests = 0;
    const stop = () => { clearInterval(timer); timer = null; };
    s.ws.on('CB:ib,,offline_preview', () => {
        if (timer) return;
        console.log('System: Offline queue found, requesting batches until it is finished.');
        timer = setInterval(() => {
            if (!s.ws.isOpen || requests >= 500) {
                console.log(`System: Stopped requesting offline batches after ${requests} request(s), queue not finished.`);
                return stop();
            }
            requests++;
            s.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] })
                .catch(err => console.log(`System: Offline batch request failed: ${err.message}`));
        }, 3000);
    });
    s.ws.on('CB:ib,,offline', () => {
        if (timer) console.log(`System: Offline queue finished after ${requests} extra batch request(s).`);
        stop();
    });
    s.ev.on('connection.update', (u) => { if (u.connection === 'close') stop(); });
}

// --- MEDIA + CALLS (added) ---------------------------------------------------
// Photos, voice notes, stickers and small videos/files are downloaded right away (before they can be
// deleted) and stored in Firestore collection "media". Firestore documents max out at 1 MiB, so anything
// larger than ~700 KB is skipped and keeps its text placeholder.
const MEDIA_TYPES = new Set(['image', 'voice', 'audio', 'sticker', 'video', 'gif', 'document']);
const MAX_MEDIA_BYTES = 12 * 1024 * 1024;   // 12 MB cap per file, to protect the free 1 GiB Firestore quota
const CHUNK_CHARS = 900 * 1024;               // base64 characters per Firestore document (limit is 1 MiB)
function mediaMime(msg, type) {
    const c = unwrap(msg.message).content;
    const m = c.imageMessage || c.audioMessage || c.stickerMessage || c.videoMessage || c.documentMessage || {};
    return m.mimetype || ({ image: 'image/jpeg', sticker: 'image/webp', voice: 'audio/ogg', audio: 'audio/mpeg', video: 'video/mp4', gif: 'video/mp4' }[type]) || 'application/octet-stream';
}
async function saveMedia(msg, type, chatId) {
    if (!MEDIA_TYPES.has(type)) return;
    try {
        const buf = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock?.updateMediaMessage });
        if (!buf || buf.length > MAX_MEDIA_BYTES) {
            console.log(`System: Media ${msg.key.id} skipped (${buf ? Math.round(buf.length / 1024) + ' KB' : 'empty'}).`);
            return;
        }
        const mime = mediaMime(msg, type);
        const b64 = buf.toString('base64');
        const parts = Math.ceil(b64.length / CHUNK_CHARS);
        const ref = col('media').doc(msg.key.id);
        // Large files are split across sub-documents media/{id}/parts/{n}
        for (let i = 0; i < parts; i++) {
            await ref.collection('parts').doc(String(i)).set({ data: b64.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS) });
        }
        await ref.set({ chat: chatId, mime, size: buf.length, parts, at: Math.floor(Date.now() / 1000) });
        upsertMessage(chatId, msg.key.id, { media: true, mime });
        console.log(`System: Media ${msg.key.id} saved (${Math.round(buf.length / 1024)} KB, ${parts} part(s)).`);
    } catch (err) {
        console.error(`System: Media download failed for ${msg.key.id}: ${err.message}`);
    }
}
function logCall(call) {
    if (!call.id || !(call.chatId || call.from)) return;
    // The offer / accept / end events of one call can name the chat differently (phone vs LID),
    // so find the call's existing entry anywhere first.
    const found0 = findMessageAnywhere(`call-${call.id}`);
    const chatId = found0?.chatId || call.chatId || call.from;
    const kind = call.isVideo ? 'video call' : 'voice call';
    const status = {
        offer: `Incoming ${kind}`, ringing: `Incoming ${kind}`, timeout: `Missed ${kind}`,
        reject: `Declined ${kind}`, accept: `Answered ${kind}`, terminate: `Ended ${kind}`
    }[call.status];
    if (!status) return;
    if ((call.status === 'offer' || call.status === 'ringing') && found0) return;
    const ts = Math.floor((call.date ? new Date(call.date).getTime() : Date.now()) / 1000);
    const evTs = ts; // the moment this event happened on WhatsApp's side
    const id = `call-${call.id}`;
    const existing = found0?.msg;
    // Keep the first time (when it rang); only the label changes as the call progresses.
    // "Ended" never overwrites "Missed"/"Declined".
    // A call that ends without ever being answered is a missed call.
    if (call.status === 'terminate') {
        if (existing && (existing.call === 'ended' || /Missed|Declined|Ended/.test(existing.text))) return;
        if (existing?.call === 'accept') {
            // The phone took the call; this device only sees it leave. The real length arrives later
            // in the phone's call-history record (if WhatsApp sends one).
            upsertMessage(chatId, id, { call: 'ended' });
            return;
        }
        call = { ...call, status: 'timeout' };
        return logCall(call);
    }
    if (call.status === 'timeout' && existing && /Answered|Outgoing|Incoming .*·/.test(existing.text) && existing.call !== 'offer' && existing.call !== 'ringing') return;
    upsertMessage(chatId, id, {
        id, type: 'call', text: `[--- ${status} ---]`, senderId: chatId,
        senderName: 'Call', timestamp: existing?.timestamp || ts, fromMe: false, call: call.status,
        callStart: existing?.callStart || ts, video: !!call.isVideo,
        ...(call.status === 'accept' ? (noteSelfActivity(evTs, 'answered a call'), { answeredAt: evTs }) : {}),
        // An unanswered call can't ring for more than a couple of minutes; ignore late/replayed events
        ...(['timeout', 'reject'].includes(call.status) && evTs - (existing?.callStart || ts) <= 180 ? { callEnd: evTs } : {})
    });
    upsertChat(chatId, { id: chatId, lastActive: ts, preview: `[--- ${status} ---]` });
    console.log(`System: Call event (${call.status}) logged.`);
}

// --- OUTGOING CALLS (added) ----------------------------------------------------
// The phone syncs its call history (incoming AND outgoing) to linked devices as app-state
// "callLogAction" records. Baileys doesn't handle them and only passes them to logger.debug,
// so we pick them up there.
const CALL_RESULTS = ['Connected', 'Rejected', 'Cancelled', 'Answered elsewhere', 'Missed', 'Invalid',
    'Unavailable', 'Upcoming', 'Failed', 'Abandoned', 'Ongoing'];
const toNum = (v) => (v == null ? 0 : (typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v)));
function findMessageAnywhere(id) {
    for (const [chatId, m] of messagesCache) if (m.has(id)) return { chatId, msg: m.get(id) };
    return null;
}
function fmtDuration(secs) {
    if (!secs) return '';
    const m = Math.floor(secs / 60), s = secs % 60;
    return m ? `${m} min ${s} s` : `${s} s`;
}
function callLabel({ incoming, video, result, duration }) {
    const kind = video ? 'video call' : 'voice call';
    let text;
    if (incoming) {
        text = result === 'Connected' ? `Incoming ${kind}` : result === 'Rejected' ? `Declined ${kind}` : `Missed ${kind}`;
    } else {
        text = result === 'Connected' ? `Outgoing ${kind}` : `Outgoing ${kind} (no answer${result && result !== 'Missed' ? ': ' + result.toLowerCase() : ''})`;
    }
    const d = fmtDuration(duration);
    return `[--- ${text}${d ? ' · ' + d : ''} ---]`;
}
function saveCallRecord({ callId, peer, incoming, video, result, duration, startTime, endTime }) {
    if (!callId || !peer || peer === 'status@broadcast') return;
    const id = `call-${callId}`;
    const now = Math.floor(Date.now() / 1000);
    const toSec = (t) => (t ? (t > 1e11 ? Math.floor(t / 1000) : Math.floor(t)) : 0);
    const dur = duration || 0;
    // The phone writes this record when the call ENDS. Its own start time is often missing or wrong,
    // so: end = when the phone recorded it, start = end - duration.
    // The record's own start time is correct (it matches what WhatsApp shows). Only if it is missing
    // fall back to "recorded at minus duration".
    let start = toSec(startTime);
    if (!start || start < 1577836800 || start > now + 60) {
        const rec = toSec(endTime) || now;
        start = Math.min(rec, now) - dur;
    }
    const end = start + dur;
    const found = findMessageAnywhere(id);
    const chatId = found?.chatId || peer;
    const text = callLabel({ incoming, video, result, duration: dur });
    upsertMessage(chatId, id, {
        id, type: 'call', text, senderId: chatId, senderName: incoming ? 'Call' : 'Me',
        timestamp: start, fromMe: !incoming, call: 'logged', callDuration: dur,
        callStart: start, callEnd: end, video: !!video, callResult: result || null, timesFixed: 3
    });
    if (!incoming) noteSelfActivity(end, dur ? 'on a call' : 'made a call');
    const prev = chatsCache.get(chatId) || {};
    if (start >= (prev.lastActive || 0)) upsertChat(chatId, { id: chatId, lastActive: start, preview: text, previewFromMe: !incoming });
    console.log(`System: Call history record (${incoming ? 'incoming' : 'outgoing'}, ${result || 'unknown'}, ${dur}s, raw start ${startTime || '-'}, recorded ${endTime || '-'}) logged.`);
}
function onSyncAction(sa) {
    const v = sa?.syncAction?.value;
    if (v?.clearChatAction) {
        const jid = (sa.index || [])[1];
        const ts = toNum(v.timestamp || sa.syncAction?.timestamp);
        const at = ts ? (ts > 1e11 ? Math.floor(ts / 1000) : ts) : Math.floor(Date.now() / 1000);
        if (jid && chatsCache.has(jid) && (chatsCache.get(jid).clearedOnPhoneAt || 0) < at) upsertChat(jid, { clearedOnPhoneAt: at });
        return;
    }
    const rec = sa?.syncAction?.value?.callLogAction?.callLogRecord;
    if (!rec) return;
    const me = (sock?.user?.id || '').split(':')[0].split('@')[0];
    const meLid = (sock?.user?.lid || '').split(':')[0].split('@')[0];
    const isMe = (j) => { const u = String(j || '').split(':')[0].split('@')[0]; return u && (u === me || u === meLid); };
    const other = (rec.participants || []).map(p => p.userJid).find(j => j && !isMe(j));
    const idx = (sa.index || []).find(x => typeof x === 'string' && x.includes('@') && !isMe(x));
    const peer = rec.groupJid || other || (!isMe(rec.callCreatorJid) ? rec.callCreatorJid : null) || idx;
    saveCallRecord({
        callId: rec.callId, peer, incoming: !!rec.isIncoming, video: !!rec.isVideo,
        result: CALL_RESULTS[rec.callResult ?? -1], duration: toNum(rec.duration), startTime: toNum(rec.startTime),
        endTime: toNum(sa?.syncAction?.timestamp)
    });
}
// Some WhatsApp versions instead drop a "call log" message into the chat.
const CALL_OUTCOMES = ['Connected', 'Missed', 'Failed', 'Rejected', 'Accepted elsewhere', 'Ongoing', 'Silenced', 'Unavailable'];
function handleCallLogMessage(msg) {
    const c = unwrap(msg.message).content.callLogMesssage || unwrap(msg.message).content.callLogMessage;
    if (!c) return false;
    const fromMe = !!msg.key.fromMe;
    saveCallRecord({
        callId: msg.key.id, peer: msg.key.remoteJid, incoming: !fromMe, video: !!c.isVideo,
        result: CALL_OUTCOMES[c.callOutcome ?? -1], duration: toNum(c.durationSecs), startTime: toNum(msg.messageTimestamp)
    });
    return true;
}

// Clear the unread counter for a chat and every other id of the same contact (phone number vs LID)
function clearUnread(chatId) {
    const base = chatsCache.get(chatId);
    const phone = base?.phoneNumber || chatId.split('@')[0];
    const now = Math.floor(Date.now() / 1000);
    chatsCache.forEach((c, id) => {
        if (!(id === chatId || (c.phoneNumber || id.split('@')[0]) === phone)) return;
        if (c.unread) upsertChat(id, { unread: 0 });
        // everything you hadn't seen yet in this chat is now seen (newest 60 only, to keep writes low)
        const msgs = messagesCache.get(id);
        if (!msgs) return;
        const unseen = [...msgs.values()].filter(m => !m.fromMe && !m.seenAt && m.type !== 'call').sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, 60);
        for (const m of unseen) upsertMessage(id, m.id, { seenAt: now });
    });
}

// --- TICKS (added) -------------------------------------------------------------
// 1 = pending (clock), 2 = sent (one grey tick), 3 = delivered (two grey ticks), 4 = read, 5 = played (two blue).
// Read only: the logger never sends receipts of its own.
const STATUS_NAMES = { ERROR: 0, PENDING: 1, SERVER_ACK: 2, DELIVERY_ACK: 3, READ: 4, PLAYED: 5 };
function setTickStatus(key, status) {
    const st = typeof status === 'string' ? STATUS_NAMES[status] : Number(status);
    if (!st || !key?.id) return;
    const found = findMessageAnywhere(key.id);
    if (!found) return;
    if (!found.msg.fromMe) {
        // A "read" receipt for someone else's message = you opened the chat on your phone
        if (st >= 4) {
            noteSelfActivity(undefined, 'read a chat');
            if (!found.msg.seenAt) upsertMessage(found.chatId, key.id, { seenAt: Math.floor(Date.now() / 1000) });
            clearUnread(found.chatId);
        }
        return;
    }
    if ((found.msg.status || 0) >= st) return;
    const now = Math.floor(Date.now() / 1000);
    upsertMessage(found.chatId, key.id, {
        status: st,
        ...(st === 3 && !found.msg.deliveredAt ? { deliveredAt: now } : {}),
        ...(st >= 4 && !found.msg.readAt ? { readAt: now } : {})
    });
}

async function startWhatsApp() {
    const logger = makeBaileysLogger();
    const myGen = ++generation;

    let authResult;
    try {
        authResult = await useFirestoreAuthState(db, colName('auth_store'));
    } catch (err) {
        consecutiveAuthFailures++;
        const backoff = isQuotaError(err) ? 30 * 60 * 1000 : Math.min(5000 * Math.pow(2, consecutiveAuthFailures), 300000); // cap 5 min (30 min on quota errors)
        console.error(`System: Auth state read failed (attempt ${consecutiveAuthFailures}). Retrying in ${backoff / 1000}s.`);
        scheduleStart(backoff);
        return;
    }
    if (myGen !== generation) return;   // a relog happened while loading
    consecutiveAuthFailures = 0; // Reset on success

    const { state, saveCreds } = authResult;
    currentAuth = authResult;
    const version = await resolveWaVersion();
    if (myGen !== generation) return;   // a relog happened during the lookup

    console.log("System: Connecting to WhatsApp servers...");

    sock = makeWASocket({
        version,
        logger,
        auth: state,
        browser: Browsers.ubuntu('Chrome'),
        syncFullHistory: true,
        markOnlineOnConnect: false   // don't announce 'online' to contacts every time the socket connects
    });

    drainOfflineQueue(sock);

    sock.ev.on('connection.update', async (update) => {
        if (myGen !== generation) return;
        const { connection, lastDisconnect, qr } = update;
        if (update.receivedPendingNotifications) console.log("System: Pending (offline) messages received from WhatsApp.");

        if (qr) {
            console.log("System: No valid credentials. New QR Code generated.");
            qrCodeData = qr;
            isConnected = false;
        }

        if (connection === 'close') {
            isConnected = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            if (statusCode === DisconnectReason.restartRequired) {
                // Normal right after pairing: flush fresh creds to Firestore before restarting.
                console.log("System: Pairing finished, flushing auth and restarting socket...");
                try {
                    await authResult.flushNow();
                } catch (err) {
                    console.error("System: Flush before restart failed:", err.message);
                }
                scheduleStart(0);
            } else if (shouldReconnect) {
                consecutiveConnectFailures++;
                const backoff = Math.min(5000 * Math.pow(2, consecutiveConnectFailures), 300000); // cap 5 min
                console.log(`System: Connection closed (Status: ${statusCode}). Reconnecting in ${backoff / 1000}s...`);
                scheduleStart(backoff);
            } else {
                console.log("System: Device Logged Out. Wiping session from Firestore.");
                let wiped = true;
                try { await authResult.clearAll(); } catch (err) { wiped = false; console.error("System: Could not wipe auth:", err.message); }
                qrCodeData = null;
                consecutiveConnectFailures = 0;
                scheduleStart(wiped ? 0 : 60 * 1000);   // if the wipe failed, don't hammer the dead session
            }
        } else if (connection === 'open') {
            console.log("System: Connection Open and Authenticated. Firebase Auth Sync Active.");
            scheduleStateResync();
            qrCodeData = null;
            isConnected = true;
            consecutiveConnectFailures = 0; // Reset on success
            authResult.flushNow().catch(() => {});   // persist the fresh session right away

            // First run after names were never stored: fetch them once, automatically.
            if (!autoResyncTried) {
                autoResyncTried = true;
                setTimeout(() => {
                    if (myGen !== generation || !isConnected || !isCacheReady() || chatsCache.size === 0) return;
                    for (const c of chatsCache.values()) if (c.savedName) return;   // names already present
                    resyncContacts()
                        .then(r => console.log(`System: Contact names synced automatically (${r.received} contacts received, sync version ${r.version}, contact key ${r.hasKey ? 'present' : 'missing'}).`))
                        .catch(e => console.log(`System: Automatic contact name sync skipped: ${e.message}`));
                }, 20000);
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);

    // --- Contact names ---------------------------------------------------------
    // The same person can appear as a phone JID and as a LID. Remember which pairs we have seen so a
    // saved name is stored on BOTH, otherwise a chat that arrives as @lid never gets the name.
    const pairs = new Map();
    const norm = j => { const [u, srv] = String(j).split('@'); return u.split(':')[0] + '@' + srv; };   // drop the device suffix
    const pairUp = (a, b) => { if (a && b && a !== b) { a = norm(a); b = norm(b); pairs.set(a, b); pairs.set(b, a); } };
    // Looks only in memory and in Baileys' own stored phone<->LID table (never asks WhatsApp over the network,
    // so hundreds of contacts at once cannot trigger a storm of lookups). The table exists on Baileys 7+.
    const counterpart = async (jid) => {
        jid = norm(jid);
        if (pairs.has(jid)) return pairs.get(jid);
        try {
            const keys = sock?.authState?.keys;
            if (!keys) return null;
            const u = jid.split('@')[0];
            let other = null;
            if (jid.endsWith('@lid')) {
                const pn = (await keys.get('lid-mapping', [`${u}_reverse`]))[`${u}_reverse`];
                if (pn) other = `${pn}@s.whatsapp.net`;
            } else if (jid.endsWith('@s.whatsapp.net')) {
                const lid = (await keys.get('lid-mapping', [u]))[u];
                if (lid) other = `${lid}@lid`;
            }
            if (other) pairUp(jid, other);
            return other;
        } catch (e) { return null; }
    };
    sock.ev.on('lid-mapping.update', (m) => { for (const x of [].concat(m || [])) pairUp(x?.pn, x?.lid); });
    const isPn = j => typeof j === 'string' && j.endsWith('@s.whatsapp.net');
    const isLid = j => typeof j === 'string' && j.endsWith('@lid');

    sock.ev.on('contacts.upsert', async (contacts) => {
        contactsSeen += contacts.length;   // counted up front: saving them below takes a while
        for (const contact of contacts) {
            try {
                const pn = [contact.jid, contact.phoneNumber, contact.id].find(isPn);
                const lid = [contact.lid, contact.id].find(isLid);
                pairUp(pn, lid);

                const ids = new Set([contact.id, contact.lid, contact.jid, contact.phoneNumber].filter(j => typeof j === 'string' && j.includes('@')));
                for (const j of [...ids]) {
                    const other = await counterpart(j);
                    if (other) ids.add(other);
                }
                if (!ids.size) continue;

                const phone = [...ids].find(isPn);
                const data = {};
                if (contact.name) {
                    data.displayName = contact.name;      // the name saved in the phone's address book
                    data.savedName = contact.name;
                } else if (contact.notify) {
                    // Their own WhatsApp profile name: only use it when no saved name is known
                    const hasSaved = [...ids].some(j => chatsCache.get(j)?.savedName);
                    if (!hasSaved) data.displayName = contact.notify;
                }
                if (phone) data.phoneNumber = phone.split('@')[0].split(':')[0];   // lets the UI merge phone and LID chats
                if (contact.username) data.username = contact.username;
                if (contact.notify) data.pushName = contact.notify;

                if (!Object.keys(data).length) continue;
                for (const j of ids) upsertChat(j, data);
            } catch (err) {
                console.error('System: Saving a contact name failed:', err.message);
            }
        }
    });

    // A chat that arrives under one spelling (@lid) inherits the saved name stored under the other
    const inheritName = async (jid) => {
        if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || chatsCache.get(jid)?.savedName) return;
        const other = await counterpart(jid);
        const src = other && chatsCache.get(other);
        if (src?.savedName) {
            const d = { displayName: src.savedName, savedName: src.savedName };
            if (src.phoneNumber) d.phoneNumber = src.phoneNumber;
            upsertChat(jid, d);
        }
    };

    // --- Group names -----------------------------------------------------------
    const groupAttempted = new Map();   // jid -> last attempt time
    const ensureGroupName = async (jid) => {
        if (!jid.endsWith('@g.us')) return;
        if (chatsCache.get(jid)?.displayName) return;
        const last = groupAttempted.get(jid) || 0;
        if (Date.now() - last < 10 * 60 * 1000) return;
        groupAttempted.set(jid, Date.now());
        try {
            const meta = await sock.groupMetadata(jid);
            if (meta?.subject) upsertChat(jid, { displayName: meta.subject, id: jid });
        } catch (err) {}
    };
    sock.ev.on('groups.upsert', (groups) => {
        for (const g of groups || []) if (g?.id && g.subject) upsertChat(g.id, { displayName: g.subject, id: g.id });
    });
    sock.ev.on('groups.update', (updates) => {
        for (const g of updates || []) if (g?.id && g.subject) upsertChat(g.id, { displayName: g.subject, id: g.id });
    });

    // --- Revokes / edits that arrive as updates --------------------------------
    sock.ev.on('messages.update', async (updates) => {
        for (const { key, update } of updates) {
            try {
                if (!key?.id || key.remoteJid === 'status@broadcast') continue;
                const revoked = update?.messageStubType === 1 || update?.messageStubType === 'REVOKE' ||
                    extractRevoke(update?.message);
                if (revoked) { markMessageDeleted(key.remoteJid, key.id); continue; }
                if (update?.status != null) setTickStatus(key, update.status);
                const ts = update?.messageTimestamp ? Number(update.messageTimestamp.low ?? update.messageTimestamp) : undefined;
                const edit = extractEdit(update?.message, key, ts);
                if (edit) editMessage(edit.key.remoteJid || key.remoteJid, edit.key.id, edit.text, edit.ts);
            } catch (err) { console.error('System: messages.update handling failed:', err.message); }
        }
    });

    // When you open a chat on your phone (or mark it unread), the phone tells linked devices
    const applyUnread = (list) => {
        for (const c of list || []) {
            if (!c?.id || typeof c.unreadCount !== 'number') continue;
            if (!chatsCache.has(c.id)) continue;
            const cur = chatsCache.get(c.id).unread || 0;
            const next = c.unreadCount === 0 ? 0 : c.unreadCount < 0 ? Math.max(1, cur) : c.unreadCount;
            if (next === 0) clearUnread(c.id);
            else if (next !== cur) upsertChat(c.id, { unread: next });
        }
    };
    const applyChatState = (list) => {
        for (const c of list || []) {
            if (!c?.id || !chatsCache.has(c.id)) continue;
            const d = {};
            if ('pinned' in c) d.pinned = c.pinned ? Number(c.pinned) || 1 : null;
            if ('muteEndTime' in c) d.muteEndTime = c.muteEndTime ? Number(c.muteEndTime) : null;
            if ('archived' in c) d.archived = !!c.archived;
            if (Object.keys(d).length) upsertChat(c.id, d);
        }
    };
    sock.ev.on('chats.update', (list) => {
        try { applyUnread(list.filter(c => c.unreadCount === 0 || c.unreadCount === -1)); } catch (e) { /* ignore */ }
        try { applyChatState(list); } catch (e) { /* ignore */ }
        // live (not a resync replay): you pinned / muted / archived / opened a chat on your phone or WhatsApp Web
        try {
            if (!resyncing && (list || []).some(c => 'pinned' in c || 'muteEndTime' in c || 'archived' in c || c.unreadCount === 0 || c.unreadCount === -1)) {
                const what = (list || []).some(c => c.unreadCount === 0) ? 'read a chat' : (list || []).some(c => 'pinned' in c) ? 'pinned a chat' : (list || []).some(c => 'muteEndTime' in c) ? 'muted a chat' : 'changed a chat';
                noteSelfActivity(undefined, what);
            }
        } catch (e) { /* ignore */ }
    });
    // You deleted a whole chat on your phone: keep everything here, just mark it
    sock.ev.on('chats.delete', (ids) => {
        const now = Math.floor(Date.now() / 1000);
        for (const id of ids || []) {
            const c = chatsCache.get(id);
            if (c && !c.deletedOnPhoneAt) { upsertChat(id, { deletedOnPhoneAt: now }); console.log('System: A chat was deleted on the phone (kept here).'); if (!resyncing) noteSelfActivity(now, 'deleted a chat'); }
        }
    });
    // Blocks you made (WhatsApp never tells anyone that THEY were blocked)
    const applyBlocks = (jids, blocked) => {
        const users = new Set((jids || []).map(j => String(j).split('@')[0].split(':')[0]));
        chatsCache.forEach((c, id) => {
            const u = id.split('@')[0];
            if (users.has(u) || (c.phoneNumber && users.has(c.phoneNumber))) {
                if (!!c.blocked !== blocked) upsertChat(id, { blocked, blockedChangedAt: Math.floor(Date.now() / 1000) });
            }
        });
    };
    sock.ev.on('blocklist.set', ({ blocklist }) => applyBlocks(blocklist, true));
    sock.ev.on('blocklist.update', ({ blocklist, type }) => applyBlocks(blocklist, type === 'add'));
    setTimeout(async () => {
        try {
            const list = await sock.fetchBlocklist();
            const users = new Set(list.map(j => String(j).split('@')[0]));
            chatsCache.forEach((c, id) => {
                const isB = users.has(id.split('@')[0]) || (c.phoneNumber && users.has(c.phoneNumber));
                if (!!c.blocked !== isB) upsertChat(id, { blocked: isB });
            });
            console.log(`System: Blocklist loaded (${list.length}).`);
        } catch (e) { /* ignore */ }
    }, 20000);

    sock.ev.on('chats.upsert', (list) => { try { applyUnread(list); applyChatState(list); } catch (e) { /* ignore */ } });
    sock.ev.on('messaging-history.set', ({ chats, messages }) => {
        try {
            // newest history message per chat, for the preview line (messages themselves are not stored)
            const latest = new Map();
            for (const m of messages || []) {
                const jid = m?.key?.remoteJid; if (!jid) continue;
                const ts = toNum(m.messageTimestamp);
                if (!latest.has(jid) || ts > latest.get(jid).ts) latest.set(jid, { ts, m });
            }
            let n = 0;
            for (const c of chats || []) {
                if (!c?.id || c.id === 'status@broadcast' || c.id.endsWith('@newsletter')) continue;
                const prev = chatsCache.get(c.id) || {};
                const d = { id: c.id };
                const ts = toNum(c.conversationTimestamp) || toNum(c.lastMessageRecvTimestamp);
                if (ts && ts > (prev.lastActive || 0)) d.lastActive = ts;
                if (typeof c.unreadCount === 'number' && c.unreadCount > 0) d.unread = c.unreadCount;
                else if (c.unreadCount === 0) d.unread = 0;
                if (c.pinned) d.pinned = toNum(c.pinned) || 1;
                if (c.muteEndTime) d.muteEndTime = toNum(c.muteEndTime);
                if (c.archived) d.archived = true;
                if (c.name && !prev.displayName) d.displayName = c.name;
                const lm = latest.get(c.id);
                if (lm && d.lastActive && lm.ts >= d.lastActive - 5) {
                    try {
                        const desc = describeMessage(lm.m.message);
                        if (desc?.text) { d.preview = desc.text; d.previewFromMe = !!lm.m.key.fromMe; d.previewSender = lm.m.key.fromMe ? 'You' : (c.id.endsWith('@g.us') ? (lm.m.pushName || '') : ''); }
                    } catch (e) {}
                }
                if (Object.keys(d).length > 1) { upsertChat(c.id, d); n++; }
            }
            if (n) console.log(`System: Chat list from WhatsApp history: ${n} chat(s) updated.`);
        } catch (e) { console.error('System: History chat list failed:', e.message); }
    });

    // Group chats report read/delivered per person here
    sock.ev.on('message-receipt.update', (updates) => {
        for (const { key, receipt } of updates || []) {
            try {
                if (receipt?.readTimestamp || receipt?.playedTimestamp) setTickStatus(key, 4);
                else if (receipt?.receiptTimestamp) setTickStatus(key, 3);
            } catch (err) { /* ignore */ }
        }
    });

    // Raw call signals: Baileys drops some details (e.g. how long a call lasted when it was answered
    // on the phone). Log them and use the call length when WhatsApp includes it.
    try {
        sock.ws.on('CB:call', (node) => {
            if (myGen !== generation) return;
            try {
                const child = Array.isArray(node?.content) ? node.content.find(c => c && c.tag) : null;
                if (!child) return;
                const a = child.attrs || {};
                const keep = {};
                for (const [k, v] of Object.entries({ ...node.attrs, ...a })) if (typeof v === 'string' && !/^(id|t|e|enc|platform|version)$/.test(k)) keep[k] = v.length > 60 ? v.slice(0, 60) + '…' : v;
                const sub = Array.isArray(child.content) ? child.content.filter(c => c && c.tag).map(c => c.tag + (c.attrs && Object.keys(c.attrs).length ? JSON.stringify(c.attrs).slice(0, 80) : '')).join(',') : '';
                console.log(`System: Call signal <${child.tag}> ${JSON.stringify(keep)}${sub ? ' children=' + sub : ''}`);
                const callId = a['call-id'];
                if (!callId) return;
                const found = findMessageAnywhere(`call-${callId}`);
                if (!found) return;
                const evTs = Number(node.attrs?.t) || Math.floor(Date.now() / 1000);
                const durAttr = Number(a.duration || a['call-duration'] || 0);
                if (child.tag === 'terminate' && durAttr > 0) {
                    const end = evTs;
                    upsertMessage(found.chatId, `call-${callId}`, { callDuration: durAttr, callEnd: end, callStart: found.msg.answeredAt || (end - durAttr), call: 'finished',
                        text: (found.msg.text || '').replace(/ · [^-]*(?= ---\])/, '').replace(/ ---\]$/, ` · ${fmtDuration(durAttr)} ---]`) });
                    console.log(`System: Call length from WhatsApp: ${durAttr}s.`);
                }
            } catch (e) { /* ignore */ }
        });
    } catch (e) { /* ignore */ }

    sock.ev.on('presence.update', ({ id, presences }) => {
        try {
            if (!id || id.endsWith('@g.us')) return;
            const p = presences?.[id] || Object.values(presences || {})[0];
            if (!p) return;
            const prev = presenceMap.get(id) || {};
            const state = p.lastKnownPresence;   // available | unavailable | composing | recording | paused
            presenceMap.set(id, {
                state, at: Math.floor(Date.now() / 1000),
                lastSeen: p.lastSeen || (state === 'unavailable' && prev.state && prev.state !== 'unavailable' ? Math.floor(Date.now() / 1000) : prev.lastSeen) || null
            });
        } catch (e) { /* ignore */ }
    });

    sock.ev.on('call', (calls) => {
        if (myGen !== generation) return;
        for (const call of calls || []) {
            try { logCall(call); } catch (err) { console.error('System: Call logging failed:', err.message); }
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        console.log(`System: Received ${messages.length} message event(s) (type=${type}).`);   // counts only, no content
        if (type !== 'notify' && type !== 'append') return;

        for (const msg of messages) {
            try {
                if (!msg.message) continue;

                const remoteJid = msg.key.remoteJid;
                if (remoteJid === 'status@broadcast') continue;

                // "Delete for everyone": keep the original text and just flag it
                const revokedKey = extractRevoke(msg.message);
                if (revokedKey) {
                    markMessageDeleted(revokedKey.remoteJid || remoteJid, revokedKey.id);
                    continue;
                }

                // Encrypted edits (secretEncryptedMessage): decrypt with the original's messageSecret
                const secretEdit = unwrap(msg.message).content.secretEncryptedMessage;
                if (isMessageEdit(secretEdit)) {
                    await handleSecretEdit(msg, secretEdit, remoteJid);
                    continue;
                }

                // Edits: keep the original AND every edited version
                const edit = extractEdit(msg.message);
                if (edit) {
                    editMessage(edit.key.remoteJid || remoteJid, edit.key.id, edit.text, edit.ts);
                    continue;
                }

                if (handleCallLogMessage(msg)) continue;

                // Reactions: remember who reacted with what, and when (removing a reaction is kept too)
                const reaction = unwrap(msg.message).content.reactionMessage;
                if (reaction?.key?.id) {
                    const target = findMessageAnywhere(reaction.key.id);
                    const rts = toNum(reaction.senderTimestampMs) ? Math.floor(toNum(reaction.senderTimestampMs) / 1000) : (toNum(msg.messageTimestamp) || Math.floor(Date.now() / 1000));
                    const who = msg.key.fromMe ? 'me' : (msg.key.participant || msg.key.participantAlt || remoteJid);
                    const name = msg.key.fromMe ? 'You' : (msg.pushName || (chatsCache.get(remoteJid)?.displayName) || 'Them');
                    if (target) {
                        const reactions = { ...(target.msg.reactions || {}) };
                        const prev = reactions[who];
                        const history = [...(prev?.history || [])];
                        if (prev && prev.emoji) history.push({ emoji: prev.emoji, ts: prev.ts });
                        reactions[who] = { emoji: reaction.text || '', ts: rts, name, fromMe: !!msg.key.fromMe, history: history.slice(-10) };
                        upsertMessage(target.chatId, reaction.key.id, { reactions });
                    }
                    if (msg.key.fromMe && Math.abs(Date.now() / 1000 - rts) < 600) noteSelfActivity(rts, 'reacted to a message');
                    continue;
                }

                // Text, plus a readable placeholder for images, voice notes, stickers, etc.
                const described = describeMessage(msg.message);
                if (!described || !described.text) continue;

                const rawTs = msg.messageTimestamp;
                let timestamp = rawTs ? Number(typeof rawTs === 'object' ? (rawTs.low ?? rawTs) : rawTs) : 0;
                if (!timestamp || !isFinite(timestamp)) {
                    timestamp = Math.floor(Date.now() / 1000);
                    console.log(`System: Message ${msg.key.id} had no timestamp (type=${type}, fromMe=${!!msg.key.fromMe}); used server time.`);
                } else if (timestamp > 1e11) {
                    timestamp = Math.floor(timestamp / 1000);   // milliseconds -> seconds
                }

                if (!remoteJid.endsWith('@g.us') && msg.key.remoteJidAlt) pairUp(remoteJid, msg.key.remoteJidAlt);   // phone <-> LID, Baileys 7+
                const isFromMe = msg.key.fromMe || false;
                // In groups the pushName is the sender; fromMe is always "Me"
                const senderName = isFromMe ? "Me" : (msg.pushName || "Unknown");

                // Memory first, Firestore second (queued and retried if it is down)
                const prevChat = chatsCache.get(remoteJid) || {};
                if (!isFromMe && msg.pushName && !remoteJid.endsWith('@g.us') && prevChat.pushName !== msg.pushName) upsertChat(remoteJid, { pushName: msg.pushName });
                if (!isFromMe && msg.pushName && !remoteJid.endsWith('@g.us') && !prevChat.savedName && !prevChat.displayName) {
                    upsertChat(remoteJid, { id: remoteJid, displayName: msg.pushName, notifyOnly: true });
                }
                upsertChat(remoteJid, {
                    lastActive: timestamp,
                    id: remoteJid,
                    preview: described.text,
                    previewFromMe: isFromMe,
                    previewSender: isFromMe ? 'You' : (remoteJid.endsWith('@g.us') ? (msg.pushName || '') : ''),
                    // Like WhatsApp: replying clears the counter; only live incoming messages add to it
                    ...(type === 'notify' ? { unread: isFromMe ? 0 : (prevChat.unread || 0) + 1 } : {})
                });
                const isLive = type === 'notify' || (type === 'append' && Math.abs(Date.now() / 1000 - timestamp) < 600);
                if (isLive && isFromMe) { clearUnread(remoteJid); noteSelfActivity(timestamp, 'sent a message'); }

                // Keep the message secret: it is the only way to decrypt a later edit of this message
                const ctx = unwrap(msg.message).content.messageContextInfo || msg.message.messageContextInfo;
                const secretB64 = ctx?.messageSecret ? Buffer.from(ctx.messageSecret).toString('base64') : null;

                const data = {
                    text: described.text,
                    type: described.type,
                    senderId: remoteJid,
                    senderName: senderName,
                    timestamp: timestamp,
                    fromMe: isFromMe,
                    id: msg.key.id
                };
                if (described.viewOnce) data.viewOnce = true;
                // Group sender details (for "~ Name  +number" like WhatsApp)
                if (remoteJid.endsWith('@g.us') && !isFromMe) {
                    if (msg.key.participant) data.senderJid = msg.key.participant;
                    const pn = [msg.key.participantAlt, msg.key.participantPn, msg.key.participant].find(j => j && String(j).endsWith('@s.whatsapp.net'));
                    if (pn) data.senderPhone = String(pn).split('@')[0].split(':')[0];
                }
                // Replies: keep what was replied to (who + text), like WhatsApp's quote box
                try {
                    const content = unwrap(msg.message).content || {};
                    let ci = null;
                    for (const v of Object.values(content)) { if (v && typeof v === 'object' && v.contextInfo && v.contextInfo.stanzaId) { ci = v.contextInfo; break; } }
                    if (ci) {
                        const me = [sock?.user?.id, sock?.user?.lid].filter(Boolean).map(j => String(j).split(':')[0].split('@')[0]);
                        const qp = ci.participant || ci.remoteJid || '';
                        const qFromMe = qp ? me.includes(String(qp).split(':')[0].split('@')[0]) : false;
                        let qText = '';
                        try { qText = describeMessage(ci.quotedMessage || {})?.text || ''; } catch (e) {}
                        const orig = findMessageAnywhere(ci.stanzaId);
                        if (!qText && orig) qText = orig.msg.text || '';
                        let qName = qFromMe ? 'You' : (orig?.msg?.senderName && !['Unknown', 'Me'].includes(orig.msg.senderName) ? orig.msg.senderName : '');
                        if (!qName && !qFromMe) { const c = chatsCache.get(qp) || (remoteJid.endsWith('@g.us') ? null : chatsCache.get(remoteJid)); qName = c?.savedName || c?.displayName || c?.pushName || ''; }
                        data.quote = { id: ci.stanzaId, text: String(qText).slice(0, 500), name: qName || null, fromMe: qFromMe || (orig ? !!orig.msg.fromMe : false), jid: qp || null };
                    }
                } catch (e) { /* ignore */ }
                if (isFromMe) data.status = Math.max(2, typeof msg.status === 'string' ? (STATUS_NAMES[msg.status] || 2) : Number(msg.status || 2));
                if (secretB64) data.ms = secretB64;
                data.sa = authorIds(msg.key);
                upsertMessage(remoteJid, msg.key.id, data);
                if (MEDIA_TYPES.has(described.type)) saveMedia(msg, described.type, remoteJid);

                ensureGroupName(remoteJid);
                inheritName(remoteJid).catch(() => {});
            } catch (err) {
                console.error(`System: Logging a message failed: ${err.message}`);
            }
        }
    });
}

// Relog: unlink, wipe the stored session, and start over so a fresh QR is shown.
async function relog() {
    console.log("System: Relog requested. Wiping session and restarting.");
    generation++;                         // silence the old socket
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    const oldSock = sock;
    const oldAuth = currentAuth;
    sock = null;
    currentAuth = null;
    isConnected = false;
    qrCodeData = null;
    consecutiveConnectFailures = 0;
    consecutiveAuthFailures = 0;

    if (oldSock) {
        try { await Promise.race([oldSock.logout(), new Promise(r => setTimeout(r, 5000))]); } catch (e) {}
        try { oldSock.end(undefined); } catch (e) {}
    }
    // Wipe through the live adapter if there is one, otherwise straight from Firestore
    try {
        if (oldAuth) {
            await oldAuth.clearAll();
        } else {
            const legacyAuth = colName('auth_store'); const authCol = db.collection(legacyAuth);
            const batch = db.batch();
            const snap = await authCol.get();
            snap.forEach(d => batch.delete(d.ref));
            await batch.commit();
        }
    } catch (e) {
        scheduleStart(30 * 1000);   // never leave the server without a socket
        throw e;
    }
    scheduleStart(500);
}

// Ask WhatsApp to send every saved contact name again, without relinking.
// Baileys only asks for a full copy when its stored sync version is 0, so reset that version first.
async function resyncContacts() {
    if (!sock || !isConnected) throw new Error('Not connected to WhatsApp right now.');
    if (resyncing) throw new Error('A contact sync is already running.');
    resyncing = true;
    const before = contactsSeen;
    try {
        const collections = ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'];
        const reset = {};
        for (const c of collections) reset[c] = null;
        await sock.authState.keys.set({ 'app-state-sync-version': reset });
        await sock.resyncAppState(collections, false);
        // Baileys releases the contacts shortly AFTER this call returns; wait before counting them
        await new Promise(r => setTimeout(r, 3000));
        let version = 0;
        try {
            const st = (await sock.authState.keys.get('app-state-sync-version', ['critical_unblock_low']))['critical_unblock_low'];
            version = st ? Number(st.version) || 0 : 0;   // 0 = the sync did not complete
        } catch (e) {}
        return {
            received: contactsSeen - before,
            version,
            hasKey: !!sock.authState.creds.myAppStateKeyId   // the phone shares this key when the device is linked
        };
    } finally {
        resyncing = false;
    }
}

// Link with a phone number instead of a QR code (WhatsApp -> Linked devices -> Link with phone number)
async function requestPairing(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) throw new Error('Enter the number with country code, digits only.');
    if (isConnected) throw new Error('Already linked.');
    if (!sock || !qrCodeData) throw new Error('Not ready yet. Wait a few seconds and try again.');
    if (sock.authState.creds.registered) throw new Error('Session already registered.');
    return sock.requestPairingCode(digits);
}

// --- PROFILE PICTURES (added) ------------------------------------------------------
// Only the small preview image, one request every 1.5 s at most, cached for 3 days.
const avatarMem = new Map();      // jid -> { at, mime, data|null }
const avatarQueue = [];
let avatarBusy = false;
async function pumpAvatars() {
    if (avatarBusy) return;
    avatarBusy = true;
    try {
        while (avatarQueue.length) {
            const { jid, resolve } = avatarQueue.shift();
            let rec = { at: Date.now(), data: null, mime: null };
            try {
                if (sock && isConnected) {
                    const real = jid.replace('#full', '');
                    const url = await sock.profilePictureUrl(real, jid.endsWith('#full') ? 'image' : 'preview');
                    if (url) {
                        const r = await fetch(url);
                        if (r.ok) {
                            const buf = Buffer.from(await r.arrayBuffer());
                            rec = { at: Date.now(), data: buf.toString('base64'), mime: r.headers.get('content-type') || 'image/jpeg' };
                        }
                    }
                }
            } catch (e) { /* no picture, hidden by privacy, or not allowed */ }
            avatarMem.set(jid, rec);
            try { await col('avatars').doc(jid.replace(/\//g, '_')).set(rec); } catch (e) {}
            resolve(rec);
            await new Promise(r => setTimeout(r, 1500));
        }
    } finally { avatarBusy = false; }
}
async function getAvatar(jid, full) {
    if (full) jid = jid + '#full';
    const fresh = (r) => r && Date.now() - r.at < 3 * 24 * 3600 * 1000;
    let rec = avatarMem.get(jid);
    if (fresh(rec)) return rec;
    try {
        const snap = await col('avatars').doc(jid.replace(/\//g, '_')).get();
        if (snap.exists && fresh(snap.data())) { avatarMem.set(jid, snap.data()); return snap.data(); }
    } catch (e) {}
    if (avatarQueue.length > 300) return rec || null;
    if (full) { // jump the queue: the user is waiting for it
        return new Promise(resolve => { avatarQueue.unshift({ jid, resolve }); pumpAvatars(); });
    }
    return new Promise(resolve => { avatarQueue.push({ jid, resolve }); pumpAvatars(); });
}

// Re-read pins, mutes, archive, read state and saved names once after each start
let stateResynced = false;
// Your own "message yourself" chat (it may be addressed by your LID) gets your name + "(You)"
function labelSelfChat() {
    const me = sock?.user || {};
    const mine = [me.id, me.lid].filter(Boolean).map(j => String(j).split(':')[0].split('@')[0]);
    chatsCache.forEach((c, id) => {
        if (mine.includes(id.split('@')[0]) && !c.customName) {
            const label = `${me.name || me.verifiedName || 'Me'} (You)`;
            if (c.displayName !== label) upsertChat(id, { displayName: label, savedName: label, notifyOnly: false });
        }
    });
}
// Unread counts from before group read-receipts were handled can be stale: reset them once
async function resetStaleUnreadOnce() {
    try {
        const ref = col('meta').doc('unreadReset');
        const snap = await ref.get();
        if (snap.exists && snap.data().v >= 1) return;
        let n = 0;
        chatsCache.forEach((c, id) => { if (c.unread) { upsertChat(id, { unread: 0 }); n++; } });
        await ref.set({ v: 1, at: Date.now() });
        console.log(`System: Reset ${n} stale unread counter(s) once.`);
    } catch (e) { /* ignore */ }
}
function scheduleStateResync() {
    setTimeout(() => { try { labelSelfChat(); } catch (e) {} resetStaleUnreadOnce(); }, 15000);
    if (stateResynced) return;
    stateResynced = true;
    setTimeout(() => {
        resyncContacts().then(r => { console.log(`System: Chat state resynced (${r.received} contacts).`); setTimeout(() => { try { require('./cache').repairCallTimes(); } catch (e) {} }, 5000); })
            .catch(e => { console.log('System: Chat state resync skipped:', e.message); stateResynced = false; });
    }, 30000);
}

// --- ONLINE / TYPING / LAST SEEN (added) ---------------------------------------------
// Only "subscribes" to a contact's presence (what WhatsApp Web does when you open a chat).
// It never marks YOU as online: the logger stays "unavailable".
const presenceMap = new Map();     // jid -> { state, lastSeen, at }
let selfActivityRebuilt = false;
const subscribedAt = new Map();    // jid -> ms
let selfActivityAt = 0;            // last time you did something on WhatsApp that we can see
let selfActivityWhat = '';
function noteSelfActivity(ts, what) {
    const t = ts || Math.floor(Date.now() / 1000);
    if (t > Math.floor(Date.now() / 1000) + 60) return;
    if (t >= selfActivityAt) { selfActivityAt = t; selfActivityWhat = what || selfActivityWhat; }
}
async function subscribePresence(jids) {
    // WhatsApp only sends online/typing to devices that are themselves "online", and making this
    // logger online would show YOU as online to everyone. So this is off unless PRESENCE=1 is set.
    if (process.env.PRESENCE !== '1') return;
    if (!sock || !isConnected) return;
    let sent = 0;
    for (const jid of jids) {
        if (!jid || jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) continue;
        const last = subscribedAt.get(jid) || 0;
        if (Date.now() - last < 4 * 60 * 1000) continue;      // at most every 4 minutes per contact
        if (sent >= 12) break;                                  // and at most 12 per call
        subscribedAt.set(jid, Date.now());
        try { await sock.presenceSubscribe(jid); sent++; } catch (e) {}
        await new Promise(r => setTimeout(r, 400));
    }
}
function getPresence(jids) {
    // after a restart, rebuild it from everything saved: messages you sent, chats you read,
    // calls you made (until they ended) and calls you answered
    if (!selfActivityRebuilt) {
        selfActivityRebuilt = true;
        messagesCache.forEach(msgs => msgs.forEach(m => {
            if (m.type === 'call') {
                if (m.fromMe && m.callStart) noteSelfActivity((m.callEnd || m.callStart), m.callDuration ? 'on a call' : 'made a call');
                if (m.answeredAt) noteSelfActivity(m.answeredAt, 'answered a call');
            } else if (m.fromMe) noteSelfActivity(m.timestamp, 'sent a message');
            if (m.seenAt) noteSelfActivity(m.seenAt, 'read a chat');
        }));
    }
    const out = {};
    for (const j of jids) if (presenceMap.has(j)) out[j] = presenceMap.get(j);
    return { contacts: out, you: { lastActivity: selfActivityAt || null, what: selfActivityWhat || null } };
}

async function getContactAbout(jid) {
    try {
        if (!sock || !isConnected || jid.endsWith('@g.us')) return null;
        const r = await sock.fetchStatus(jid);
        const st = Array.isArray(r) ? r[0]?.status : r;
        return st?.status ? { text: st.status, setAt: st.setAt ? Math.floor(new Date(st.setAt).getTime() / 1000) : null } : null;
    } catch (e) { return null; }
}
async function getGroupInfo(jid) {
    try {
        if (!sock || !isConnected || !jid.endsWith('@g.us')) return null;
        const g = await sock.groupMetadata(jid);
        return { subject: g.subject, desc: g.desc || '', size: g.size || (g.participants || []).length, created: g.creation || null };
    } catch (e) { return null; }
}

module.exports = {
    subscribePresence,
    getPresence,
    getContactAbout,
    getGroupInfo,
    getAvatar,
    startWhatsApp,
    requestPairing,
    relog,
    resyncContacts,
    flushAuth: () => (currentAuth ? currentAuth.flushNow() : Promise.resolve()),
    getQrCodeData: () => qrCodeData,
    getIsConnected: () => isConnected
};
