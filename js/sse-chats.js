async function loadChats() {
    const list = document.getElementById('contactList'); 
    const token = localStorage.getItem('wp_api_token');
    if(!token) return handleLogout();
    
    const cachedChats = await getCachedChats();
    if (cachedChats && cachedChats.length > 0) {
        cachedChats.sort((a,b) => (b.lastActive || 0) - (a.lastActive || 0) || a.id.localeCompare(b.id));
        renderChatList(cachedChats);
    } else {
        list.innerHTML = '';
        for(let i=0; i<5; i++) list.innerHTML += `<div class="skel-contact fade-in"><div class="skeleton skel-avatar"></div><div class="skel-text-col"><div class="skeleton" style="width:60%; height:16px;"></div><div class="skeleton" style="width:40%; height:12px;"></div></div></div>`;
    }

    if (!navigator.onLine) return; 

    if (chatEventSource) {
        chatEventSource.close();
        chatEventSource = null;
    }

    function connectChatsStream() {
        chatEventSource = new EventSource(`${RENDER_BACKEND_URL}/api/chats/stream?token=${token}`);

        chatEventSource.addEventListener('initial', async (e) => {
            chatEventRetryCount = 0;
            try {
                const rawChats = JSON.parse(e.data);
                // Normalize subIds to ids to prevent silent crashes
                const chats = rawChats.map(g => ({ ...g, ids: g.subIds || g.ids }));
                
                rawChatsMap.clear();
                chats.forEach(g => {
                    if (g.ids) {
                        g.ids.forEach(id => {
                            const { ids: _i, subIds: _s, ...rest } = g;
                            rawChatsMap.set(id, { ...rest, id: id });
                        });
                    }
                });
                
                chats.sort((a,b) => (b.lastActive || 0) - (a.lastActive || 0) || a.id.localeCompare(b.id));
                await saveCachedChats(chats);
                renderChatList(chats);
            } catch (err) {
                console.error("Chat list initial parse error:", err);
            }
        });

        chatEventSource.addEventListener('update', async (e) => {
            try {
                const changes = JSON.parse(e.data);
                let needsRebuild = false;
                
                changes.forEach(change => {
                    if (change.type === 'added' || change.type === 'modified') {
                        rawChatsMap.set(change.doc.id, change.doc);
                        needsRebuild = true;
                    } else if (change.type === 'removed') {
                        rawChatsMap.delete(change.doc.id);
                        needsRebuild = true;
                    }
                });
                
                if (needsRebuild) {
                    const groups = {};
                    rawChatsMap.forEach((d, docId) => {
                        const phone = d.phoneNumber || docId.split('@')[0];
                        if (!groups[phone]) {
                            groups[phone] = { main: { id: docId, ...d }, ids: [docId], unread: d.unread || 0, pinned: d.pinned || null, muteEndTime: d.muteEndTime || null, archived: !!d.archived, savedName: d.savedName, blocked: !!d.blocked, deletedOnPhoneAt: d.deletedOnPhoneAt || null, clearedOnPhoneAt: d.clearedOnPhoneAt || null };
                        } else {
                            groups[phone].ids.push(docId);
                            groups[phone].unread += d.unread || 0;
                            groups[phone].pinned = Math.max(groups[phone].pinned || 0, d.pinned || 0) || null;
                            groups[phone].muteEndTime = (groups[phone].muteEndTime === -1 || d.muteEndTime === -1) ? -1 : (Math.max(groups[phone].muteEndTime || 0, d.muteEndTime || 0) || null);
                            groups[phone].archived = !!(groups[phone].archived || d.archived);
                            groups[phone].blocked = !!(groups[phone].blocked || d.blocked);
                            groups[phone].deletedOnPhoneAt = Math.max(groups[phone].deletedOnPhoneAt || 0, d.deletedOnPhoneAt || 0) || null;
                            groups[phone].clearedOnPhoneAt = Math.max(groups[phone].clearedOnPhoneAt || 0, d.clearedOnPhoneAt || 0) || null;
                            if (d.savedName) groups[phone].savedName = d.savedName;
                            if ((d.lastActive || 0) > (groups[phone].main.lastActive || 0)) {
                                groups[phone].main = { id: docId, ...d };
                            }
                        }
                    });
                    
                    const chats = Object.values(groups).map(g => ({...g.main, ids: g.ids, unread: g.unread, pinned: g.pinned, muteEndTime: g.muteEndTime, archived: g.archived, blocked: g.blocked, deletedOnPhoneAt: g.deletedOnPhoneAt, clearedOnPhoneAt: g.clearedOnPhoneAt, savedName: g.savedName || g.main.savedName, displayName: g.savedName || g.main.displayName, notifyOnly: g.savedName ? false : g.main.notifyOnly})).sort((a,b) => (b.lastActive || 0) - (a.lastActive || 0) || a.id.localeCompare(b.id));
                    await saveCachedChats(chats);
                    renderChatList(chats);
                }
            } catch (err) {
                console.error("Chat list update parse error:", err);
            }
        });

        chatEventSource.onerror = (err) => {
            chatEventSource.close();
            chatEventRetryCount++;
            const backoff = Math.min(1000 * Math.pow(2, chatEventRetryCount), 30000);
            setTimeout(connectChatsStream, backoff);
        };
    }
    
    connectChatsStream();
}

let _pendingChats = null, _renderQueued = false;
function renderChatList(chats) {
    // Many updates can arrive at once (each new message, each read receipt). Draw once per frame.
    _pendingChats = chats;
    if (_renderQueued) return;
    _renderQueued = true;
    requestAnimationFrame(() => { _renderQueued = false; const c = _pendingChats; _pendingChats = null; renderChatListNow(c); });
}
let showArchived = false, _lastAllChats = [];
function chatDisplayName(c) {
    if (c.customName) return c.customName;
    if (c.displayName) return (c.notifyOnly && !c.savedName ? '~ ' : '') + c.displayName;
    if (c.phoneNumber) return '+' + c.phoneNumber;
    if (String(c.id).endsWith('@lid')) return 'Unknown contact';
    return String(c.id).split('@')[0];
}
function avatarJid(c) {
    const ids = c.ids || [c.id];
    return ids.find(i => i.endsWith('@s.whatsapp.net')) || ids.find(i => i.endsWith('@g.us')) || ids[0];
}
function avatarHtml(c, letterOrIcon) {
    const src = `${RENDER_BACKEND_URL}/api/avatar/${encodeURIComponent(avatarJid(c))}?token=${encodeURIComponent(localStorage.getItem('wp_api_token') || '')}`;
    return `${letterOrIcon}<img class="avatar-img" loading="lazy" src="${src}" alt="" onload="this.classList.add('ok')" onerror="this.remove()">`;
}
function renderChatListNow(chats) {
    _lastAllChats = chats || [];
    // Like WhatsApp: only chats that actually have messages (address-book contacts without any are hidden)
    chats = (chats || []).filter(c => (c.lastActive || (activeChatId && (c.ids || []).includes(activeChatId)))
        && !String(c.id).endsWith('@newsletter') && c.id !== 'status@broadcast' && !String(c.id).endsWith('@broadcast'));
    const archivedCount = chats.filter(c => c.archived).length;
    if (!showArchived) chats = chats.filter(c => !c.archived); else chats = chats.filter(c => c.archived);
    // Pinned chats on top (most recently pinned first), then by last activity
    chats.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.pinned || 0) - (a.pinned || 0) || (b.lastActive || 0) - (a.lastActive || 0));
    const list = document.getElementById('contactList');
    let arch = document.getElementById('archivedRow');
    if (!arch) { arch = document.createElement('div'); arch.id = 'archivedRow'; arch.className = 'contact-item ripple-surface archived-row'; arch.onclick = () => { showArchived = !showArchived; renderChatListNow(_lastAllChats); }; }
    arch.innerHTML = `<div class="avatar arch-icon"><span class="material-symbols-rounded">${showArchived ? 'arrow_back' : 'archive'}</span></div><div class="contact-info"><div class="contact-name">${showArchived ? 'Back to chats' : 'Archived'}</div></div><span class="arch-count">${showArchived ? '' : archivedCount}</span>`;
    arch.style.display = archivedCount || showArchived ? '' : 'none';
    if (list.firstChild !== arch) list.insertBefore(arch, list.firstChild);
    
    if (chats.length === 0) {
        list.innerHTML = `<div style="text-align:center; padding:32px; color:var(--md-sys-color-outline);">No chats found</div>`;
        return;
    }

    if (list.querySelector('.skel-contact') || list.innerHTML.includes('No chats found')) {
        list.innerHTML = '';
    }

    const currentIds = new Set(chats.map(c => 'chat-' + c.id.replace(/[^a-zA-Z0-9]/g, '-')));

    chats.forEach((c) => {
        const safeDomId = 'chat-' + c.id.replace(/[^a-zA-Z0-9]/g, '-');
        let el = document.getElementById(safeDomId);
        
        const primaryName = chatDisplayName(c);
        const isGroup = c.id.includes('@g.us');

        if (!el) {
            el = document.createElement('div');
            el.id = safeDomId;
            el.className = 'contact-item ripple-surface';
            el.innerHTML = `
                <div class="avatar">${avatarHtml(c, isGroup ? '<span class="material-symbols-rounded">group</span>' : escapeHTML(primaryName.replace(/^~ /, '')[0] || '?').toUpperCase())}</div>
                <div class="contact-info" style="min-width: 0;">
                    <div class="contact-name" style="display:flex; justify-content:space-between; align-items:baseline; width:100%;">
                        <span class="name-text" style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis; flex:1;">${escapeHTML(primaryName)}</span>
                        <span class="chat-time" style="font-size: 12px; color: var(--md-sys-color-on-surface-variant); font-weight: 400; margin-left: 8px; flex-shrink: 0;"></span>
                    </div>
                    <div class="contact-sub preview-text" style="display:flex; align-items:center; margin-top:2px; color:var(--md-sys-color-on-surface-variant);">
                        <span class="preview-content" style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis; flex:1; min-width:0;"></span>
                    </div>
                </div>
            `;
            el.dataset.lastActive = c.lastActive;
        } else {
            const nameSpan = el.querySelector('.name-text');
            if (nameSpan.innerText !== primaryName) {
                nameSpan.innerText = primaryName;
                el.querySelector('.avatar').innerHTML = avatarHtml(c, isGroup ? '<span class="material-symbols-rounded">group</span>' : escapeHTML(primaryName.replace(/^~ /, '')[0] || '?').toUpperCase());
            }
            el.dataset.lastActive = c.lastActive;
        }

        list.appendChild(el);
        
        el.onclick = () => openChat(c.ids, primaryName, el, isGroup, c.phoneNumber || c.id, c.lastActive);

        // Update server-side preview directly without extra network reads
        const contentSpan = el.querySelector('.preview-content');
        const timeSpan = el.querySelector('.chat-time');

        if (c.lastActive) {
            const msgDate = new Date(c.lastActive * 1000);
            const today = new Date();
            const isToday = msgDate.toDateString() === today.toDateString();
            
            timeSpan.innerText = isToday 
                ? msgDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) 
                : msgDate.toLocaleDateString([], { month: 'short', day: 'numeric' });
                
            const isGroupChat = c.id.includes('@g.us');
            const who = c.previewFromMe ? 'You' : (isGroupChat && c.previewSender ? c.previewSender : '');
            const pv = (c.preview || 'Media / Call').replace(/\[--- (.*?) ---\]/, '$1');
            contentSpan.innerHTML = (who ? `<span class="pv-who">${escapeHTML(who)}:</span> ` : '') + escapeHTML(pv);
        } else {
            contentSpan.innerHTML = `<span style="font-style: italic; opacity: 0.7;">No messages</span>`;
        }

        let badge = el.querySelector('.unread-badge');
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'unread-badge';
            el.querySelector('.preview-text').appendChild(badge);
        }
        const unread = c.unread || 0;
        const muted = c.muteEndTime && (c.muteEndTime < 0 || c.muteEndTime > Date.now());
        badge.textContent = unread > 99 ? '99+' : String(unread);
        badge.style.display = unread > 0 ? 'inline-flex' : 'none';
        badge.classList.toggle('muted', !!muted);
        let icons = el.querySelector('.chat-icons');
        if (!icons) { icons = document.createElement('span'); icons.className = 'chat-icons'; el.querySelector('.preview-text').insertBefore(icons, badge); }
        const fmtD = (t) => new Date(t * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
        const deleted = c.deletedOnPhoneAt && c.deletedOnPhoneAt >= (c.lastActive || 0);
        const cleared = !deleted && !!c.clearedOnPhoneAt;
        icons.innerHTML = (c.blocked ? '<span class="material-symbols-rounded st-block" title="You blocked this contact">block</span>' : '')
            + (deleted ? `<span class="material-symbols-rounded st-del" title="Chat deleted on your phone (${fmtD(c.deletedOnPhoneAt)}) — kept here">delete</span>` : '')
            + (cleared ? `<span class="material-symbols-rounded st-del ${c.clearedOnPhoneAt < (c.lastActive || 0) ? 'st-old' : ''}" title="You cleared this chat on your phone (${fmtD(c.clearedOnPhoneAt)}) — older messages kept here">mop</span>` : '')
            + (muted ? '<span class="material-symbols-rounded" title="Muted">notifications_off</span>' : '')
            + (c.pinned ? '<span class="material-symbols-rounded" title="Pinned">keep</span>' : '');
        el.dataset.status = [c.blocked ? 'Blocked by you' : '', deleted ? `Deleted on your phone ${fmtD(c.deletedOnPhoneAt)}` : '', cleared ? `Cleared on your phone ${fmtD(c.clearedOnPhoneAt)}` : ''].filter(Boolean).join(' · ');
        el.classList.toggle('is-muted', !!muted);
        timeSpan.classList.toggle('has-unread', unread > 0 && !muted);

        if (activeChatId && c.ids.includes(activeChatId)) {
            const baseId = c.phoneNumber || c.id;
            document.getElementById('headerId').innerText = `${baseId} • ${formatLastActive(c.lastActive)}${el.dataset.status ? ' • ' + el.dataset.status : ''}`;
        }
    });

    Array.from(list.children).forEach(child => {
        if (child.id && child.id.startsWith('chat-') && !currentIds.has(child.id) && child.id !== 'archivedRow') {
            list.removeChild(child);
        }
    });
}
