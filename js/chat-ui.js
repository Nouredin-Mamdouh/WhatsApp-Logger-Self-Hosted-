async function openChat(ids, name, el, isGroup, displayId, lastActive) {
    activeChatId = ids[0];
    activeChatIds = ids;
    isCurrentChatGroup = isGroup;
    
    document.getElementById('headerName').innerText = name;
    document.getElementById('chatHeaderContent').style.opacity = '1';
    
    const timeStr = lastActive ? formatLastActive(lastActive) : "Online";
    document.getElementById('headerId').innerText = `${displayId} • ${timeStr}`;
    document.getElementById('headerAvatar').innerHTML = avatarHtml({ ids, id: ids[0] }, isGroup ? `<span class="material-symbols-rounded">group</span>` : escapeHTML(name.replace(/^~ /, '')[0] || '?').toUpperCase());
    
    if (window.matchMedia('(max-width: 768px)').matches) {
        window.history.pushState({chatOpen: true}, "");
        document.getElementById('sidebar').classList.add('inactive');
        document.getElementById('chatArea').classList.add('active');
    }
    
    const container = document.getElementById('messagesContainer');
    container.innerHTML = `<div class="skel-msg-group"><div class="skeleton skel-bubble skel-left"></div><div class="skeleton skel-bubble skel-right" style="width:60%"></div><div class="skeleton skel-bubble skel-left" style="width:30%"></div></div>`;
    
    await refreshActiveChatUI(true);
    const hp = document.getElementById('headerPresence'); if (hp) hp.style.display = 'none';
    if (typeof pollPresence === 'function') setTimeout(pollPresence, 300);
}

async function refreshActiveChatUI(isInitialOpen = false) {
    if (!activeChatIds || activeChatIds.length === 0) return;
    
    let cachedMsgs = [];
    for (const id of activeChatIds) {
        const msgs = await getCachedMessages(id);
        cachedMsgs = cachedMsgs.concat(msgs);
    }
    
    const msgsMap = new Map();
    cachedMsgs.forEach(m => msgsMap.set(m.id, m));
    
    const c = document.getElementById('messagesContainer');
    const wasAtBottom = (c.scrollHeight - c.scrollTop - c.clientHeight) <= 100;
    
    if (cachedMsgs.length > 0) {
        renderMsgs(msgsMap);
        
        if (isInitialOpen || wasAtBottom) {
            if (isInitialOpen) {
                scrollToBottom('auto');
            } else {
                setTimeout(() => scrollToBottom('smooth'), 50);
            }
        } else if (!isInitialOpen && !wasAtBottom) {
            document.getElementById('newMsgBadge').classList.remove('hidden');
            document.getElementById('scrollFab').classList.add('visible');
        }
    } else {
        c.innerHTML = '<div class="empty-state"><p>No messages recorded</p></div>';
    }
}

function renderMsgs(map) {
    const container = document.getElementById('messagesContainer');
    container.innerHTML = '';
    currentMessages = Array.from(map.values()).sort((a,b) => a.timestamp - b.timestamp);
    
    if(currentMessages.length === 0) {
        container.innerHTML = '<div class="empty-state"><p>No messages recorded</p></div>';
        return;
    }

    let lastDateStr = ""; let currentGroup = null;
    // "Cleared / deleted on your phone" markers for this chat
    const chatState = (typeof _lastAllChats !== 'undefined' ? _lastAllChats : []).find(c => (c.ids || [c.id]).some(i => (activeChatIds || []).includes(i))) || {};
    const markers = [];
    if (chatState.clearedOnPhoneAt) markers.push({ ts: chatState.clearedOnPhoneAt, icon: 'mop', text: 'You cleared this chat on your phone' });
    if (chatState.deletedOnPhoneAt) markers.push({ ts: chatState.deletedOnPhoneAt, icon: 'delete', text: 'You deleted this chat on your phone' });
    markers.sort((a, b) => a.ts - b.ts);
    const markerHtml = (mk) => `<div class="clear-divider"><span class="material-symbols-rounded">${mk.icon}</span>${mk.text} &middot; ${new Date(mk.ts * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}<span class="clear-sub">Messages above are only kept here</span></div>`;

    currentMessages.forEach((m, index) => {
        const date = new Date(m.timestamp * 1000);
        const dateStr = date.toDateString();
        while (markers.length && markers[0].ts <= m.timestamp) {
            const mk = markers.shift();
            const holder = document.createElement('div'); holder.innerHTML = markerHtml(mk);
            (currentGroup || container).appendChild(holder.firstChild);
        }

        if(dateStr !== lastDateStr) {
            if(currentGroup) container.appendChild(currentGroup);
            currentGroup = document.createElement('div');
            currentGroup.className = 'chat-date-group';
            const div = document.createElement('div'); div.className = 'date-divider'; div.innerText = formatDividerDate(m.timestamp);
            currentGroup.appendChild(div);
            lastDateStr = dateStr;
        }

        const div = document.createElement('div');
        div.className = `msg-bubble ${m.fromMe ? 'msg-out' : 'msg-in'}`;
        
        const nextMsg = currentMessages[index + 1]; const prevMsg = currentMessages[index - 1];
        const isSamePrev = (prevMsg && prevMsg.fromMe === m.fromMe && (!isCurrentChatGroup || prevMsg.senderName === m.senderName) && new Date(prevMsg.timestamp*1000).toDateString() === dateStr);
        const isSameNext = (nextMsg && nextMsg.fromMe === m.fromMe && (!isCurrentChatGroup || nextMsg.senderName === m.senderName) && new Date(nextMsg.timestamp*1000).toDateString() === dateStr);

        if (isSamePrev && isSameNext) div.classList.add('group-mid'); else if (isSamePrev) div.classList.add('group-bot'); else if (isSameNext) div.classList.add('group-top');
        
        const showSenderName = !m.fromMe && isCurrentChatGroup && m.senderName && m.senderName !== "Unknown" && !isSamePrev; 
        div.id = `msg-${m.timestamp}`; div.dataset.date = dateStr; div.dataset.mid = m.id;
        if (typeof selectedMsgIds !== 'undefined' && selectedMsgIds.has(m.id)) div.classList.add('selected');

        if (m.deleted) div.classList.add('msg-deleted');
        const latestEdit = Array.isArray(m.edits) && m.edits.length ? m.edits[m.edits.length - 1].text : null;
        const formattedText = formatMessageBody(latestEdit != null ? latestEdit : m.text);
        const timeFmt = { hour: '2-digit', minute: '2-digit' };
        const delWho = m.fromMe ? 'You deleted this' : (isCurrentChatGroup ? 'Deleted for everyone' : 'They deleted this');
        const delWhen = m.deletedAt ? ` &middot; ${new Date(m.deletedAt * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : '';
        const deletedLabel = m.deleted ? `<div class="msg-del-label"><span class="material-symbols-rounded">delete</span>${delWho}${delWhen}</div>` : '';
        let callInfo = '';
        if (m.type === 'call' && (m.callStart || m.callEnd)) {
            const t = (x) => new Date(x * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
            const d = m.callDuration ? `${Math.floor(m.callDuration / 60)} min ${m.callDuration % 60} s` : '';
            callInfo = `<div class="msg-call-info">${m.video ? 'Video (camera on)' : 'Voice'}${m.callStart ? ' &middot; started ' + t(m.callStart) : ''}${m.callEnd && m.callEnd !== m.callStart && (m.callDuration || m.callEnd - m.callStart <= 180) ? ' &middot; ended ' + t(m.callEnd) : ''}${d ? ' &middot; ' + d : ''}</div>`;
        }
        const editList = Array.isArray(m.edits) ? m.edits : [];
        let editsHtml = '';
        if (editList.length) {
            const versions = [{ text: m.text, ts: m.timestamp, label: 'Original' }, ...editList.slice(0, -1).map((e, i) => ({ ...e, label: `Edit ${i + 1}` }))];
            editsHtml = `<details class="msg-edit"><summary class="msg-edit-label">Edited &middot; ${new Date((editList[editList.length - 1].ts || m.timestamp) * 1000).toLocaleTimeString([], timeFmt)} &middot; show ${versions.length > 1 ? 'earlier versions' : 'original'}</summary>${versions.map(v => `<div class="msg-edit-old"><div class="msg-edit-sub">${v.label} &middot; ${new Date((v.ts || m.timestamp) * 1000).toLocaleTimeString([], timeFmt)}</div><div class="msg-text">${formatMessageBody(v.text || '')}</div></div>`).join('')}</details>`;
        }

        let mediaHtml = '';
        if (m.media) {
            const src = `${RENDER_BACKEND_URL}/api/media/${encodeURIComponent(m.id)}?token=${encodeURIComponent(localStorage.getItem('wp_api_token') || '')}`;
            const mime = m.mime || '';
            if (mime.startsWith('image/')) mediaHtml = `<a href="${src}" target="_blank" rel="noopener"><img class="msg-media" src="${src}" loading="lazy" alt="Photo"></a>`;
            else if (mime.startsWith('audio/')) mediaHtml = `<audio class="msg-media" controls preload="none" src="${src}"></audio>`;
            else if (mime.startsWith('video/')) mediaHtml = `<video class="msg-media" controls preload="none" src="${src}"></video>`;
            else mediaHtml = `<a class="msg-media-file" href="${src}" target="_blank" rel="noopener">Open file</a>`;
        }
        const callIcon = m.type === 'call' ? callIconHtml(m) : '';
        const ticks = (m.fromMe && m.type !== 'call') ? tickHtml(m) : '';

        let quoteHtml = '';
        if (m.quote && m.quote.id) {
            const qOrig = currentMessages.find(x => x.id === m.quote.id);
            const qName = m.quote.fromMe ? 'You' : (m.quote.name || (qOrig && qOrig.senderName && qOrig.senderName !== 'Unknown' && qOrig.senderName !== 'Me' ? qOrig.senderName : (isCurrentChatGroup ? 'Someone' : document.getElementById('headerName').innerText)));
            const qText = (m.quote.text || (qOrig ? qOrig.text : '') || 'Message').replace(/\[--- (.*?) ---\]/g, '$1');
            quoteHtml = `<div class="msg-quote ${m.quote.fromMe ? 'q-me' : ''}" data-qid="${escapeHTML(m.quote.id)}"><div class="q-name">${escapeHTML(qName)}</div><div class="q-text">${escapeHTML(qText)}</div></div>`;
        }
        const senderLine = showSenderName ? `<div class="msg-sender">${escapeHTML(m.senderName)}${m.senderPhone ? `<span class="msg-sender-phone">+${escapeHTML(m.senderPhone)}</span>` : ''}</div>` : '';
        div.innerHTML = `${senderLine}${quoteHtml}${deletedLabel}${mediaHtml}${m.type === 'call' ? callCardHtml(m) : `<div class="msg-text">${formattedText || 'Media'}</div>`}${editsHtml}<div class="msg-meta">${m.type === 'call' && m.callEnd && m.callDuration ? '' : ''}${m.starred ? '<span class="material-symbols-rounded msg-star">star</span>' : ''}${m.edits && m.edits.length ? '<span class="msg-edited-tag">Edited</span>' : ''}${date.toLocaleTimeString([], timeFmt)}${ticks}</div>`;
        // Reactions under the bubble
        const rx = Object.values(m.reactions || {}).filter(r => r.emoji);
        if (rx.length) {
            const counts = {};
            rx.forEach(r => { counts[r.emoji] = (counts[r.emoji] || 0) + 1; });
            const tip = rx.map(r => `${r.emoji} ${r.name || (r.fromMe ? 'You' : 'Them')} · ${new Date(r.ts * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`).join('\n');
            div.insertAdjacentHTML('beforeend', `<div class="msg-reactions" title="${escapeHTML(tip)}">${Object.entries(counts).map(([e, n]) => `<span>${escapeHTML(e)}${n > 1 ? ' ' + n : ''}</span>`).join('')}</div>`);
            div.classList.add('has-reactions');
        }
        if (currentGroup) currentGroup.appendChild(div);
    });

    if(currentGroup) container.appendChild(currentGroup);
    markers.forEach(mk => { const holder = document.createElement('div'); holder.innerHTML = markerHtml(mk); container.appendChild(holder.firstChild); });
}

function scrollToBottom(behavior = 'auto') {
    const c = document.getElementById('messagesContainer');
    c.scrollTo({ top: c.scrollHeight, behavior: behavior });
    document.getElementById('newMsgBadge').classList.add('hidden');
}

/* ---- added: WhatsApp-style ticks and call icons ---- */
function tickHtml(m) {
    const st = m.status || 2;
    const tip = st >= 4 ? `Seen${m.readAt ? ' ' + new Date(m.readAt * 1000).toLocaleString() : ''}` : st === 3 ? `Delivered${m.deliveredAt ? ' ' + new Date(m.deliveredAt * 1000).toLocaleString() : ''}` : 'Sent';
    const icon = st >= 3 ? 'done_all' : 'done';
    return `<span class="msg-ticks ${st >= 4 ? 'read' : ''}" title="${tip}"><span class="material-symbols-rounded">${icon}</span></span>`;
}
function callOutcome(m) {
    const t = m.text || '';
    if (/Missed|no answer|Declined/.test(t)) return 'missed';
    return 'ok';
}
function callIconHtml(m) {
    const video = m.video || /video call/.test(m.text || '');
    const missed = callOutcome(m) === 'missed';
    const outgoing = m.fromMe || /Outgoing/.test(m.text || '');
    const main = video ? (missed ? 'missed_video_call' : 'videocam') : (missed ? 'phone_missed' : 'call');
    const dir = outgoing ? 'call_made' : 'call_received';
    return `<span class="call-icons ${missed ? 'missed' : ''}"><span class="material-symbols-rounded">${main}</span><span class="material-symbols-rounded dir">${dir}</span></span>`;
}

/* ---- added: Calls page (like WhatsApp's Calls tab) ---- */
async function openCallsPage() {
    activeChatId = null; activeChatIds = [];
    document.getElementById('headerName').innerText = 'Calls';
    document.getElementById('headerId').innerText = 'All logged calls, newest first';
    document.getElementById('headerAvatar').innerHTML = '<span class="material-symbols-rounded">call</span>';
    document.getElementById('chatHeaderContent').style.opacity = '1';
    if (window.matchMedia('(max-width: 768px)').matches) {
        window.history.pushState({ chatOpen: true }, "");
        document.getElementById('sidebar').classList.add('inactive');
        document.getElementById('chatArea').classList.add('active');
    }
    const c = document.getElementById('messagesContainer');
    c.innerHTML = '<div class="empty-state"><p>Loading calls…</p></div>';
    try {
        const token = localStorage.getItem('wp_api_token');
        const res = await fetch(`${RENDER_BACKEND_URL}/api/calls`, { headers: { 'Authorization': `Bearer ${token}` } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const calls = await res.json();
        if (!calls.length) { c.innerHTML = '<div class="empty-state"><p>No calls logged yet</p></div>'; return; }
        const t = (x) => new Date(x * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        c.innerHTML = '<div class="calls-list">' + calls.map(m => {
            const missed = callOutcome(m) === 'missed';
            const outgoing = m.fromMe || /Outgoing/.test(m.text || '');
            const video = m.video || /video call/.test(m.text || '');
            const when = new Date((m.callEnd || m.callStart || m.timestamp) * 1000);
            const today = new Date(); const y = new Date(Date.now() - 86400000);
            const day = when.toDateString() === today.toDateString() ? 'Today' : when.toDateString() === y.toDateString() ? 'Yesterday' : when.toLocaleDateString([], { day: 'numeric', month: 'long' });
            const d = m.callDuration ? ` &middot; ${Math.floor(m.callDuration / 60) ? Math.floor(m.callDuration / 60) + ' min ' : ''}${m.callDuration % 60} s` : '';
            const fake = { ids: [m.chatId], id: m.chatId };
            const letter = escapeHTML((m.chatName || '?').replace(/^~ /, '')[0] || '?').toUpperCase();
            return `<div class="call-row ripple-surface" data-chat="${escapeHTML(m.chatId)}">
                <div class="avatar">${avatarHtml(fake, letter)}</div>
                <div class="call-main">
                    <div class="call-name ${missed ? 'missed' : ''}">${escapeHTML(m.chatName || m.chatId)}</div>
                    <div class="call-sub"><span class="material-symbols-rounded ${missed ? 'missed' : 'ok'}">${missed && !outgoing ? 'call_received' : outgoing ? 'call_made' : 'call_received'}</span>${day}, ${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${d}</div>
                </div>
                <span class="material-symbols-rounded call-kind">${video ? 'videocam' : 'call'}</span>
            </div>`;
        }).join('') + '</div>';
        c.querySelectorAll('.call-row').forEach(row => row.addEventListener('click', () => {
            const el = document.getElementById('chat-' + row.dataset.chat.replace(/[^a-zA-Z0-9]/g, '-'));
            if (el) el.click();
        }));
    } catch (err) {
        c.innerHTML = `<div class="empty-state"><p>Could not load calls (${escapeHTML(err.message)})</p></div>`;
    }
}

/* ---- WhatsApp-style call card ---- */
function callCardHtml(m) {
    const t = m.text || '';
    const video = m.video || /video call/.test(t);
    const outgoing = m.fromMe || /Outgoing/.test(t);
    const missed = /Missed|Declined|no answer/.test(t);
    let title = video ? 'Video call' : 'Voice call';
    if (/Missed/.test(t)) title = `Missed ${video ? 'video' : 'voice'} call`;
    let sub;
    if (m.callDuration) {
        const mins = Math.floor(m.callDuration / 60), secs = m.callDuration % 60;
        sub = mins ? `${mins} min ${secs} s` : `${secs} s`;
    } else if (/Declined/.test(t)) sub = 'Declined';
    else if (/no answer/.test(t)) sub = 'No answer';
    else if (/Missed/.test(t)) sub = 'Tap to call back';
    else if (/Answered/.test(t)) {
        const age = Date.now() / 1000 - (m.answeredAt || m.callStart || 0);
        sub = (m.call === 'ended' || m.call === 'accept') && age < 3 * 3600 && !m.callEnd ? 'Answered on your phone · ongoing or length not shared' : 'Answered on your phone · length not shared by WhatsApp';
        if (m.answeredAt) sub += ` · picked up ${new Date(m.answeredAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    }
    else if (/Incoming/.test(t)) sub = (Date.now() / 1000 - (m.callStart || 0)) < 120 ? 'Ringing now…' : 'Rang';
    else sub = '';
    const tm = (x) => new Date(x * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const span = m.callStart && m.callEnd && m.callDuration ? `${tm(m.callStart)} – ${tm(m.callEnd)}` : '';
    const icon = video ? (missed ? 'missed_video_call' : 'videocam') : (missed ? 'phone_missed' : (outgoing ? 'phone_forwarded' : 'phone_callback'));
    return `<div class="call-card ${missed ? 'missed' : ''}"><div class="call-card-icon"><span class="material-symbols-rounded">${icon}</span></div>
        <div class="call-card-text"><div class="call-card-title">${title}</div><div class="call-card-sub">${sub}${span ? ' &middot; ' + span : ''}</div></div></div>`;
}

/* Tap a quote to jump to the original message */
document.getElementById('messagesContainer').addEventListener('click', e => {
    const q = e.target.closest('.msg-quote');
    if (!q || (typeof selectedMsgIds !== 'undefined' && selectedMsgIds.size)) return;
    const target = document.querySelector(`.msg-bubble[data-mid="${CSS.escape(q.dataset.qid)}"]`);
    if (target) { target.scrollIntoView({ behavior: 'smooth', block: 'center' }); target.classList.add('flash'); setTimeout(() => target.classList.remove('flash'), 1600); }
    else if (typeof showToast === 'function') showToast('Original message was sent before the logger started');
});
