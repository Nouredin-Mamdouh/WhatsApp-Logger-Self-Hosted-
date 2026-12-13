/* msg-actions.js (added): hold / right-click a message to select it, like WhatsApp.
   Top bar: message info (sent / delivered / seen), star (only in this app), copy.
   Nothing here is ever sent to WhatsApp. */
const selectedMsgIds = new Set();

function msgById(id) { return (currentMessages || []).find(m => m.id === id); }
function fmtFull(ts) { return ts ? new Date(ts * 1000).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'; }
function plainText(m) {
    const t = (Array.isArray(m.edits) && m.edits.length ? m.edits[m.edits.length - 1].text : m.text) || '';
    return t.replace(/\[--- (.*?) ---\]/g, '[$1]');
}

function updateSelBar() {
    const bar = document.getElementById('selBar');
    const n = selectedMsgIds.size;
    bar.classList.toggle('hidden', n === 0);
    document.getElementById('selCount').innerText = n;
    document.getElementById('selInfoBtn').style.display = n === 1 ? '' : 'none';
    const all = [...selectedMsgIds].map(msgById).filter(Boolean);
    const allStarred = all.length && all.every(m => m.starred);
    document.getElementById('selStarIcon').innerText = allStarred ? 'star_half' : 'star';
    document.getElementById('selStarBtn').title = allStarred ? 'Unstar' : 'Star';
}
function toggleSelect(id) {
    if (!id) return;
    if (selectedMsgIds.has(id)) selectedMsgIds.delete(id); else selectedMsgIds.add(id);
    document.querySelectorAll(`.msg-bubble[data-mid="${CSS.escape(id)}"]`).forEach(el => el.classList.toggle('selected', selectedMsgIds.has(id)));
    updateSelBar();
}
function clearSelection() {
    selectedMsgIds.clear();
    document.querySelectorAll('.msg-bubble.selected').forEach(el => el.classList.remove('selected'));
    updateSelBar();
}

async function copySelected() {
    const msgs = [...selectedMsgIds].map(msgById).filter(Boolean).sort((a, b) => a.timestamp - b.timestamp);
    const name = document.getElementById('headerName').innerText;
    const lines = msgs.map(m => {
        const when = new Date(m.timestamp * 1000).toLocaleString([], { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        const who = m.fromMe ? 'You' : (m.senderName && m.senderName !== 'Unknown' && m.senderName !== 'Call' ? m.senderName : name);
        return msgs.length === 1 ? plainText(m) : `[${when}] ${who}: ${plainText(m)}`;
    });
    try { await navigator.clipboard.writeText(lines.join('\n')); showToast(`Copied ${msgs.length} message${msgs.length > 1 ? 's' : ''}`); }
    catch (e) { showToast('Copy failed'); }
    clearSelection();
}

async function starSelected() {
    const ids = [...selectedMsgIds];
    const msgs = ids.map(msgById).filter(Boolean);
    const starred = !(msgs.length && msgs.every(m => m.starred));
    try {
        const res = await fetch(`${RENDER_BACKEND_URL}/api/star`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localStorage.getItem('wp_api_token')}` }, body: JSON.stringify({ ids, starred }) });
        if (!res.ok) throw new Error();
        msgs.forEach(m => { m.starred = starred; });
        document.querySelectorAll('.msg-bubble.selected .msg-meta').forEach(meta => {
            const ex = meta.querySelector('.msg-star');
            if (starred && !ex) meta.insertAdjacentHTML('afterbegin', '<span class="material-symbols-rounded msg-star">star</span>');
            if (!starred && ex) ex.remove();
        });
        showToast(starred ? 'Starred (only in this app)' : 'Unstarred');
    } catch (e) { showToast('Could not star'); }
    clearSelection();
}

function showMsgInfo() {
    const m = msgById([...selectedMsgIds][0]);
    if (!m) return;
    const rows = [];
    if (m.fromMe) {
        rows.push(['Sent', fmtFull(m.timestamp)]);
        if (m.type !== 'call') {
            rows.push(['Delivered', m.deliveredAt ? fmtFull(m.deliveredAt) : ((m.status || 0) >= 3 ? 'Yes (time not recorded)' : 'Not yet')]);
            rows.push(['Seen', m.readAt ? fmtFull(m.readAt) : ((m.status || 0) >= 4 ? 'Yes (time not recorded)' : 'Not yet')]);
        }
    } else {
        rows.push(['Received', fmtFull(m.timestamp)]);
        if (m.senderName && m.senderName !== 'Unknown' && m.type !== 'call') rows.push(['From', m.senderName]);
        if (m.type !== 'call') rows.push(['Seen by you', m.seenAt ? fmtFull(m.seenAt) : 'Not yet (or before the logger tracked it)']);
    }
    if (m.type === 'call') {
        if (m.callStart) rows.push(['Call started', fmtFull(m.callStart)]);
        if (m.answeredAt) rows.push(['Answered', fmtFull(m.answeredAt)]);
        if (m.callEnd && m.callDuration) rows.push(['Call ended', fmtFull(m.callEnd)]);
        if (m.callDuration) rows.push(['Duration', `${Math.floor(m.callDuration / 60)} min ${m.callDuration % 60} s`]);
        rows.push(['Type', m.video ? 'Video call' : 'Voice call']);
    }
    if (Array.isArray(m.edits) && m.edits.length) rows.push(['Edited', `${m.edits.length} time${m.edits.length > 1 ? 's' : ''}, last ${fmtFull(m.edits[m.edits.length - 1].ts)}`]);
    if (m.deleted) rows.push(['Deleted', `${m.fromMe ? 'by you' : 'by them'}${m.deletedAt ? ' · ' + fmtFull(m.deletedAt) : ''}`]);
    if (m.starred) rows.push(['Starred', fmtFull(m.starredAt)]);
    Object.values(m.reactions || {}).forEach(r => {
        rows.push([`Reaction · ${r.name || (r.fromMe ? 'You' : 'Them')}`, r.emoji ? `${r.emoji}  ${fmtFull(r.ts)}` : `removed ${fmtFull(r.ts)}`]);
        (r.history || []).forEach(h => rows.push(['  earlier', `${h.emoji}  ${fmtFull(h.ts)}`]));
    });
    const ov = document.createElement('div');
    ov.className = 'msg-info-overlay';
    ov.innerHTML = `<div class="msg-info-card"><div class="msg-info-head"><span>Message info</span><button class="icon-btn" aria-label="Close"><span class="material-symbols-rounded">close</span></button></div>
        <div class="msg-info-preview">${escapeHTML(plainText(m)).slice(0, 400) || '<i>Media</i>'}</div>
        ${rows.map(r => `<div class="msg-info-row"><span>${r[0]}</span><b>${escapeHTML(String(r[1]))}</b></div>`).join('')}
        ${m.fromMe && m.type !== 'call' ? '<div class="msg-info-note">Delivered/Seen times are recorded from when the logger was linked.</div>' : ''}</div>`;
    ov.addEventListener('click', e => { if (e.target === ov || e.target.closest('button')) ov.remove(); });
    document.body.appendChild(ov);
    clearSelection();
}

function showToast(text) {
    let t = document.getElementById('msgToast');
    if (!t) { t = document.createElement('div'); t.id = 'msgToast'; t.className = 'msg-toast'; document.body.appendChild(t); }
    t.innerText = text; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 1800);
}

/* Starred page */
async function openStarredPage() {
    clearSelection();
    activeChatId = null; activeChatIds = [];
    document.getElementById('headerName').innerText = 'Starred messages';
    document.getElementById('headerId').innerText = 'Only saved in this app';
    document.getElementById('headerAvatar').innerHTML = '<span class="material-symbols-rounded">star</span>';
    document.getElementById('chatHeaderContent').style.opacity = '1';
    if (window.matchMedia('(max-width: 768px)').matches) {
        window.history.pushState({ chatOpen: true }, "");
        document.getElementById('sidebar').classList.add('inactive');
        document.getElementById('chatArea').classList.add('active');
    }
    const c = document.getElementById('messagesContainer');
    c.innerHTML = '<div class="empty-state"><p>Loading…</p></div>';
    try {
        const res = await fetch(`${RENDER_BACKEND_URL}/api/starred`, { headers: { 'Authorization': `Bearer ${localStorage.getItem('wp_api_token')}` } });
        const list = await res.json();
        if (!list.length) { c.innerHTML = '<div class="empty-state"><p>No starred messages yet.<br>Hold a message and tap the star.</p></div>'; return; }
        c.innerHTML = '<div class="calls-list">' + list.map(m => `<div class="call-row ripple-surface" data-chat="${escapeHTML(m.chatId)}">
            <div class="avatar">${escapeHTML((m.chatName || '?')[0]).toUpperCase()}</div>
            <div class="call-main"><div class="call-name">${m.fromMe ? 'You' : escapeHTML(m.senderName && m.senderName !== 'Unknown' ? m.senderName : m.chatName)} &middot; <span style="opacity:.7;font-weight:400">${escapeHTML(m.chatName)}</span></div>
            <div class="call-sub" style="white-space:normal">${escapeHTML(plainText(m)).slice(0, 300)}</div>
            <div class="call-sub">${fmtFull(m.timestamp)}</div></div>
            <span class="material-symbols-rounded" style="color:#f5b400">star</span></div>`).join('') + '</div>';
        c.querySelectorAll('.call-row').forEach(row => row.addEventListener('click', () => {
            const el = document.getElementById('chat-' + row.dataset.chat.replace(/[^a-zA-Z0-9]/g, '-'));
            if (el) el.click();
        }));
    } catch (e) { c.innerHTML = '<div class="empty-state"><p>Could not load starred messages</p></div>'; }
}

/* Gestures: hold (touch or mouse) or right-click selects; while selecting, a tap toggles */
(function () {
    const c = document.getElementById('messagesContainer');
    let timer = null, startX = 0, startY = 0, longFired = false;
    const bubbleOf = (e) => e.target.closest && e.target.closest('.msg-bubble[data-mid]');
    c.addEventListener('pointerdown', e => {
        const b = bubbleOf(e); if (!b || e.button === 2) return;
        if (e.target.closest('a, audio, video, details, summary')) return;
        longFired = false; startX = e.clientX; startY = e.clientY;
        timer = setTimeout(() => { longFired = true; toggleSelect(b.dataset.mid); if (navigator.vibrate) navigator.vibrate(20); }, 450);
    });
    const cancel = () => { clearTimeout(timer); timer = null; };
    c.addEventListener('pointerup', cancel);
    c.addEventListener('pointercancel', cancel);
    c.addEventListener('pointermove', e => { if (timer && (Math.abs(e.clientX - startX) > 8 || Math.abs(e.clientY - startY) > 8)) cancel(); });
    c.addEventListener('click', e => {
        const b = bubbleOf(e); if (!b) return;
        if (longFired) { longFired = false; e.preventDefault(); return; }
        if (selectedMsgIds.size > 0 && !e.target.closest('a, audio, video, summary')) { e.preventDefault(); toggleSelect(b.dataset.mid); }
    });
    c.addEventListener('contextmenu', e => { const b = bubbleOf(e); if (!b) return; e.preventDefault(); toggleSelect(b.dataset.mid); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && selectedMsgIds.size) clearSelection(); });
})();

/* Old cached data (e.g. call times before a fix) is dropped once so the viewer reloads it from the server */
(function () {
    const DATA_VERSION = '10';
    const orig = startAppSync;
    startAppSync = async function () {
        if (localStorage.getItem('wp_data_v') !== DATA_VERSION) {
            try {
                if (dbInstance) await new Promise(res => { const tx = dbInstance.transaction(['messages', 'chats'], 'readwrite'); tx.objectStore('messages').clear(); tx.objectStore('chats').clear(); tx.oncomplete = res; tx.onerror = res; tx.onabort = res; setTimeout(res, 4000); });
            } catch (e) {}
            try { maxCachedTimestamp = 0; } catch (e) {}
            localStorage.setItem('wp_data_v', DATA_VERSION);
        }
        return orig.apply(this, arguments);
    };
})();

/* ---- Contact / group info panel with large photo (added) ---- */
function openContactInfo() {
    if (!activeChatIds || !activeChatIds.length) return;
    const ids = activeChatIds.slice();
    const name = document.getElementById('headerName').innerText;
    const tok = encodeURIComponent(localStorage.getItem('wp_api_token') || '');
    const main = ids.find(i => i.endsWith('@s.whatsapp.net')) || ids.find(i => i.endsWith('@g.us')) || ids[0];
    const ov = document.createElement('div');
    ov.className = 'msg-info-overlay';
    ov.innerHTML = `<div class="msg-info-card contact-card"><div class="msg-info-head"><span>${main.endsWith('@g.us') ? 'Group info' : 'Contact info'}</span><button class="icon-btn" aria-label="Close"><span class="material-symbols-rounded">close</span></button></div>
        <div class="contact-photo"><span class="material-symbols-rounded">${main.endsWith('@g.us') ? 'group' : 'person'}</span><img src="${RENDER_BACKEND_URL}/api/avatar/${encodeURIComponent(main)}?size=full&token=${tok}" onload="this.classList.add('ok')" onerror="this.remove()" alt=""></div>
        <div class="contact-name-big">${escapeHTML(name)}</div><div class="contact-rows">Loading…</div></div>`;
    ov.addEventListener('click', e => {
        if (e.target === ov || e.target.closest('.msg-info-head button')) ov.remove();
        const img = e.target.closest('.contact-photo img.ok');
        if (img) openPhotoViewer(img.src);
    });
    document.body.appendChild(ov);
    fetch(`${RENDER_BACKEND_URL}/api/contact/${encodeURIComponent(ids.join(','))}`, { headers: { 'Authorization': `Bearer ${localStorage.getItem('wp_api_token')}` } })
        .then(r => r.json()).then(info => {
            const rows = [];
            const fmt = (t) => t ? new Date(t * 1000).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
            if (info.group) {
                rows.push(['Members', info.group.size]);
                if (info.group.created) rows.push(['Created', fmt(info.group.created)]);
                if (info.group.desc) rows.push(['Description', info.group.desc]);
            } else {
                if (info.phoneNumber) rows.push(['Phone', '+' + info.phoneNumber]);
                if (info.username) rows.push(['Username', '@' + String(info.username).replace(/^@/, '')]);
                if (info.savedName) rows.push(['Saved as', info.savedName]);
                if (info.pushName) rows.push(['WhatsApp name', '~ ' + info.pushName]);
                if (info.about && String(info.about.text || '').trim()) rows.push(['About', info.about.text + (info.about.setAt ? ` (${fmt(info.about.setAt)})` : '')]);
                if (!info.phoneNumber && info.lid) rows.push(['ID', info.lid.split('@')[0] + ' (number hidden by WhatsApp)']);
            }
            if (info.customName) rows.push(['Renamed here', info.customName]);
            const st = [];
            if (info.blocked) st.push('Blocked by you');
            if (info.muteEndTime) st.push(info.muteEndTime === -1 ? 'Muted (always)' : `Muted until ${fmt(Math.floor(info.muteEndTime / (info.muteEndTime > 1e11 ? 1000 : 1)))}`);
            if (info.pinned) st.push('Pinned');
            if (info.archived) st.push('Archived');
            if (info.deletedOnPhoneAt) st.push(`Deleted on your phone ${fmt(info.deletedOnPhoneAt)}`);
            if (info.clearedOnPhoneAt) st.push(`Cleared on your phone ${fmt(info.clearedOnPhoneAt)}`);
            if (st.length) rows.push(['Status', st.join(' · ')]);
            const s = info.stats || {};
            rows.push(['Saved here', `${s.messages || 0} messages · ${s.media || 0} media · ${s.calls || 0} calls · ${s.deleted || 0} deleted`]);
            if (s.firstLogged) rows.push(['Logged since', fmt(s.firstLogged)]);
            ov.querySelector('.contact-rows').innerHTML = rows.map(r => `<div class="msg-info-row"><span>${escapeHTML(r[0])}</span><b>${escapeHTML(String(r[1]))}</b></div>`).join('');
        }).catch(() => { ov.querySelector('.contact-rows').innerText = 'Could not load details.'; });
}
function openPhotoViewer(src) {
    const v = document.createElement('div');
    v.className = 'photo-viewer';
    v.innerHTML = `<img src="${src}" alt=""><button class="icon-btn"><span class="material-symbols-rounded">close</span></button>`;
    v.addEventListener('click', () => v.remove());
    document.body.appendChild(v);
}
(function () {
    const head = document.getElementById('chatHeaderContent');
    ['headerAvatar', 'headerName', 'headerId'].forEach(id => {
        const el = document.getElementById(id);
        if (el) { el.style.cursor = 'pointer'; el.addEventListener('click', () => { if (activeChatIds && activeChatIds.length) openContactInfo(); }); }
    });
})();

/* ---- Online / typing / last seen (added) ---- */
const presenceState = {};
function presenceText(p) {
    if (!p) return '';
    const fresh = Date.now() / 1000 - (p.at || 0) < 120;
    if (fresh && p.state === 'composing') return 'typing…';
    if (fresh && p.state === 'recording') return 'recording audio…';
    if (p.state === 'available' || (fresh && p.state === 'paused')) return 'online';
    if (p.lastSeen) {
        const d = new Date(p.lastSeen * 1000), now = new Date();
        const day = d.toDateString() === now.toDateString() ? 'today' : d.toDateString() === new Date(Date.now() - 864e5).toDateString() ? 'yesterday' : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
        return `last seen ${day} at ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    }
    return '';
}
async function pollPresence() {
    try {
        const visible = [...document.querySelectorAll('#contactList .contact-item[id^="chat-"]')].slice(0, 12);
        const map = {};
        (_lastAllChats || []).forEach(c => (c.ids || [c.id]).forEach(i => { map['chat-' + c.id.replace(/[^a-zA-Z0-9]/g, '-')] = c.ids || [c.id]; }));
        const jids = new Set();
        (activeChatIds || []).forEach(j => jids.add(j));
        visible.forEach(el => (map[el.id] || []).forEach(j => jids.add(j)));
        const list = [...jids].filter(j => !j.endsWith('@g.us')).slice(0, 20);
        if (document.hidden) return;
        const r = await fetch(`${RENDER_BACKEND_URL}/api/presence?jids=${encodeURIComponent(list.join(','))}`, { headers: { 'Authorization': `Bearer ${localStorage.getItem('wp_api_token')}` } });
        if (!r.ok) return;
        const data = await r.json();
        Object.assign(presenceState, data.contacts || {});
        // chat list: green dot for online
        visible.forEach(el => {
            const ids = map[el.id] || [];
            const p = ids.map(i => presenceState[i]).find(Boolean);
            const t = presenceText(p);
            el.querySelector('.avatar')?.classList.toggle('is-online', t === 'online' || /typing|recording/.test(t));
            const pc = el.querySelector('.preview-content');
            if (pc) { if (/typing|recording/.test(t)) { if (!pc.dataset.orig) pc.dataset.orig = pc.innerHTML; pc.innerHTML = `<span class="pv-typing">${t}</span>`; } else if (pc.dataset.orig) { pc.innerHTML = pc.dataset.orig; delete pc.dataset.orig; } }
        });
        // open chat header
        if (activeChatIds && activeChatIds.length) {
            const p = activeChatIds.map(i => presenceState[i]).find(Boolean);
            const t = presenceText(p);
            let el = document.getElementById('headerPresence');
            if (!el) { el = document.createElement('div'); el.id = 'headerPresence'; el.className = 'header-presence'; document.getElementById('headerName').after(el); }
            el.innerText = t;
            el.style.display = t ? '' : 'none';
        }
        // your own activity (from what your phone does)
        const me = document.getElementById('selfActivity') || (() => { const d = document.createElement('div'); d.id = 'selfActivity'; d.className = 'self-activity'; const h = document.querySelector('.sidebar-header'); if (h) h.insertAdjacentElement('afterend', d); return d; })();
        const ya = data.you?.lastActivity;
        if (me) {
            const d = ya ? new Date(ya * 1000) : null;
            const when = d ? (d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })) : '';
            const what = data.you?.what ? ` (${data.you.what})` : '';
            me.innerHTML = `<span class="material-symbols-rounded">person</span><span>` + (ya ? (Date.now() / 1000 - ya < 90 ? `You: active now on WhatsApp${what}` : `You: last active on WhatsApp ${when}${what}`) : 'You: no activity seen yet') + `</span><button class="self-info-btn" title="What does this show?" onclick="showSelfActivityInfo(event)"><span class="material-symbols-rounded">info</span></button>`;
            me.title = 'Based on what the logger can see: messages you send, chats you read, calls you make or answer, and chats you pin, mute or delete. Scrolling or just looking without reading new messages is not visible to it.';
        }
    } catch (e) { /* ignore */ }
}
setInterval(pollPresence, 15000);
setTimeout(pollPresence, 4000);

function showSelfActivityInfo(e) {
    if (e) e.stopPropagation();
    const ov = document.createElement('div');
    ov.className = 'msg-info-overlay';
    ov.innerHTML = `<div class="msg-info-card"><div class="msg-info-head"><span>About "last active"</span><button class="icon-btn" aria-label="Close"><span class="material-symbols-rounded">close</span></button></div>
        <p style="font-size:14px;line-height:1.5;margin:0 0 8px">Shows the last time you <b>did</b> something on WhatsApp: sent a message, read a chat, made or answered a call, or pinned, muted or deleted a chat.</p>
        <p style="font-size:14px;line-height:1.5;margin:0 0 8px">It can't see opening WhatsApp just to scroll, looking at a chat with no new messages, or watching Status — those send nothing to linked devices.</p>
        <p style="font-size:14px;line-height:1.5;margin:0">Exact-to-the-second "online" would need the logger to show you as online to everyone, so it's kept off.</p></div>`;
    ov.addEventListener('click', ev => { if (ev.target === ov || ev.target.closest('.msg-info-head button')) ov.remove(); });
    document.body.appendChild(ov);
}

/* ---- Export contacts / group members as CSV (added). Runs in the browser only. ---- */
function _csvCell(v) { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function _downloadCsv(name, rows) {
    const csv = '\ufeff' + rows.map(r => r.map(_csvCell).join(',')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
}
function exportContactsCsv() {
    const seen = new Map();
    rawChatsMap.forEach((c, id) => {
        if (id.endsWith('@g.us') || id.endsWith('@newsletter') || id.endsWith('@broadcast')) return;
        const phone = c.phoneNumber || (id.endsWith('@s.whatsapp.net') ? id.split('@')[0] : '');
        const key = phone || id;
        const prev = seen.get(key) || {};
        seen.set(key, {
            name: prev.name || c.savedName || c.customName || '',
            whatsappName: prev.whatsappName || c.pushName || (c.notifyOnly ? c.displayName : '') || '',
            phone: phone ? '+' + phone : (prev.phone || ''),
            username: prev.username || (c.username ? '@' + String(c.username).replace(/^@/, '') : ''),
            blocked: prev.blocked || !!c.blocked
        });
    });
    const rows = [['Saved name', 'WhatsApp name', 'Phone', 'Username', 'Blocked by you']];
    [...seen.values()].filter(r => r.phone || r.name).sort((a, b) => (a.name || a.whatsappName || 'zzz').localeCompare(b.name || b.whatsappName || 'zzz'))
        .forEach(r => rows.push([r.name, r.whatsappName, r.phone, r.username, r.blocked ? 'yes' : '']));
    _downloadCsv(`whatsapp-contacts-${new Date().toISOString().slice(0, 10)}.csv`, rows);
    if (typeof showToast === 'function') showToast(`Exported ${rows.length - 1} contacts`);
}
async function exportGroupMembersCsv() {
    const rows = [['Group', 'Archived', 'Member name', 'Phone', 'Last message seen']];
    const groups = [...rawChatsMap.values()].filter(c => String(c.id).endsWith('@g.us'));
    groups.sort((a, b) => (b.archived ? 1 : 0) - (a.archived ? 1 : 0) || String(a.customName || a.displayName || '').localeCompare(String(b.customName || b.displayName || '')));
    for (const g of groups) {
        let msgs = [];
        try { msgs = await getCachedMessages(g.id) || []; } catch (e) {}
        const members = new Map();
        msgs.forEach(m => {
            if (m.fromMe || m.type === 'call') return;
            const key = m.senderPhone || m.senderJid || m.senderName;
            if (!key) return;
            const prev = members.get(key);
            if (!prev || (m.timestamp || 0) > prev.ts) members.set(key, { name: m.senderName && m.senderName !== 'Unknown' ? m.senderName : (prev?.name || ''), phone: m.senderPhone ? '+' + m.senderPhone : (prev?.phone || ''), ts: m.timestamp || 0 });
        });
        const gname = g.customName || g.displayName || g.id;
        if (!members.size) rows.push([gname, g.archived ? 'yes' : '', '(no members seen yet)', '', '']);
        [...members.values()].sort((a, b) => a.name.localeCompare(b.name)).forEach(mb => rows.push([gname, g.archived ? 'yes' : '', mb.name, mb.phone, mb.ts ? new Date(mb.ts * 1000).toLocaleString() : '']));
    }
    _downloadCsv(`whatsapp-group-members-${new Date().toISOString().slice(0, 10)}.csv`, rows);
    if (typeof showToast === 'function') showToast(`Exported ${groups.length} groups`);
}
