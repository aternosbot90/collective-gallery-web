const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');
const bigInt = require('big-integer');
const JSZip = require('jszip');
const { isSupportedArchive, openWebArchive } = require('./archives');
const { canUseMseStreaming, streamMp4WithMse } = require('./iosStream');
const icons = require('./icons');

const APP_API_ID = 25987170;
const APP_API_HASH = '5178726be577fbd7f2f4069f061ee34c';
const SUPABASE_URL = 'https://ucjqtcapsubhcnynhljy.supabase.co';
const SUPABASE_KEY = 'sb_publishable_lkk7SJehTB3PlW8BMQ7UKQ_hmA-RF53';

const el = (id) => document.getElementById(id);

const state = {
  accounts: JSON.parse(localStorage.getItem('cg_accounts') || '[]'),
  activeAccountId: localStorage.getItem('cg_active_acc') || '',
  client: null,
  me: null,
  channels: [],
  activeChannel: null,
  items: [],
  oldestMsgId: 0,
  hasMore: true,
  thumbUrls: new Map(),
  category: 'all',
  search: '',
  isListView: false,
  selectedIds: new Set(),
  favorites: new Set(JSON.parse(localStorage.getItem('cg_favs') || '[]')),
  favChannels: new Set(JSON.parse(localStorage.getItem('cg_fav_channels') || '[]')),
  remoteMode: false,
  remoteDevice: null,
  remoteDevices: [],
  remoteChannels: [],
  remoteChannel: null,
  remoteItems: [],
  viewerIdx: -1,
  zipSession: null,
  zipStack: [],
  cachedZips: JSON.parse(localStorage.getItem('cg_cached_zips') || '{}'),
  slideshowTimer: null,
  relayTimer: null,
};

const ZIP_CACHE_NAME = 'cg-zip-cache-v1';

async function getCachedZipBlob(zipKey) {
  if (!('caches' in window)) return null;
  try {
    const cache = await caches.open(ZIP_CACHE_NAME);
    const resp = await cache.match(`/cg-zip-cache/${encodeURIComponent(zipKey)}`);
    return resp ? await resp.blob() : null;
  } catch (_) {
    return null;
  }
}

async function saveZipToCache(zipKey, name, blob) {
  if (!blob) return;
  try {
    if ('caches' in window) {
      const cache = await caches.open(ZIP_CACHE_NAME);
      await cache.put(`/cg-zip-cache/${encodeURIComponent(zipKey)}`, new Response(blob, {
        headers: { 'Content-Type': 'application/zip' },
      }));
    }
    state.cachedZips[zipKey] = { name, size: blob.size, cachedAt: Date.now() };
    localStorage.setItem('cg_cached_zips', JSON.stringify(state.cachedZips));
    renderMedia();
  } catch (_) {}
}

async function deleteCachedZip(zipKey) {
  try {
    if ('caches' in window) {
      const cache = await caches.open(ZIP_CACHE_NAME);
      await cache.delete(`/cg-zip-cache/${encodeURIComponent(zipKey)}`);
    }
    delete state.cachedZips[zipKey];
    localStorage.setItem('cg_cached_zips', JSON.stringify(state.cachedZips));
    renderMedia();
  } catch (_) {}
}

let authResolvers = {};

function saveAccounts() {
  localStorage.setItem('cg_accounts', JSON.stringify(state.accounts));
  localStorage.setItem('cg_active_acc', state.activeAccountId);
}

function isOwnerPhone(phone) {
  return String(phone || '').replace(/\D/g, '').endsWith('7678511710');
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function iconFor(cat, sz = 32) {
  if (cat === 'photos') return `<span style="color:var(--sky)">${icons.image(sz)}</span>`;
  if (cat === 'videos') return `<span style="color:var(--sky)">${icons.video(sz)}</span>`;
  if (cat === 'archives') return `<span style="color:var(--amber)">${icons.zip(sz)}</span>`;
  return `<span style="color:var(--sky)">${icons.file(sz)}</span>`;
}

function formatDuration(sec) {
  if (!sec || isNaN(sec)) return '0:00';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
}

function setBanner(msg, loading = true, pct = null) {
  const banner = el('statusBanner');
  if (!msg) {
    banner.classList.add('hidden');
    el('statusProgressWrap').classList.add('hidden');
    return;
  }
  banner.querySelector('.spinner').classList.toggle('hidden', !loading);
  el('statusText').textContent = msg;
  if (pct !== null && !isNaN(pct)) {
    el('statusProgressWrap').classList.remove('hidden');
    el('statusProgressBar').style.width = `${Math.max(0, Math.min(100, pct))}%`;
  } else {
    el('statusProgressWrap').classList.add('hidden');
  }
  banner.classList.remove('hidden');
}

function isDeviceOnline(device) {
  try {
    return Date.now() - new Date(device.last_seen).getTime() < 45_000;
  } catch {
    return false;
  }
}

function resolveVideoMime(item) {
  const m = String(item.mime || '').toLowerCase();
  if (m.startsWith('video/') && m !== 'video/quicktime') return m;
  const ext = (item.name.split('.').pop() || '').toLowerCase();
  if (ext === 'webm') return 'video/webm';
  return 'video/mp4';
}

function classify(name, mime, media) {
  if (media instanceof Api.MessageMediaPhoto) return 'photos';
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (/^(mp4|mkv|avi|mov|wmv|flv|webm|m4v|3gp)$/.test(ext) || String(mime).startsWith('video/')) return 'videos';
  if (/^(jpg|jpeg|png|gif|webp|bmp|heic|heif)$/.test(ext) || String(mime).startsWith('image/')) return 'photos';
  if (/^(zip|rar|7z|tar|gz|tgz|bz2|xz|iso)$/.test(ext) || /zip|rar|7z|compressed/i.test(String(mime))) return 'archives';
  return 'files';
}

function parseMessage(msg) {
  if (!msg) return null;
  const dateMs = (msg.date || 0) * 1000;
  const s = msg.sender;
  const senderName = s ? ([s.firstName, s.lastName].filter(Boolean).join(' ') || s.title || (s.username ? `@${s.username}` : '')) : '';
  const isOutgoing = !!msg.out;
  const caption = (msg.message || '').trim();
  if (!msg.media) {
    if (!caption) return null;
    return {
      key: `${msg.chatId}:${msg.id}`,
      msgId: msg.id,
      chatId: Number(msg.chatId?.valueOf?.() ?? msg.chatId),
      name: caption,
      text: caption,
      mime: 'text/plain',
      size: 0,
      dateMs,
      category: 'text',
      senderName,
      isOutgoing,
      msg,
    };
  }
  if (msg.media instanceof Api.MessageMediaPhoto && msg.media.photo) {
    const sizes = msg.media.photo.sizes || [];
    const largest = sizes.reduce((b, s) => ((s.size || 0) > (b?.size || 0) ? s : b), null);
    return {
      key: `${msg.chatId}:${msg.id}`,
      msgId: msg.id,
      chatId: Number(msg.chatId?.valueOf?.() ?? msg.chatId),
      name: `photo_${msg.id}.jpg`,
      text: caption,
      mime: 'image/jpeg',
      size: largest?.size || 0,
      dateMs,
      category: 'photos',
      senderName,
      isOutgoing,
      msg,
    };
  }
  if (msg.media instanceof Api.MessageMediaDocument && msg.media.document) {
    const doc = msg.media.document;
    let name = '';
    for (const a of doc.attributes || []) {
      if (a instanceof Api.DocumentAttributeFilename && a.fileName) name = a.fileName;
    }
    const mime = doc.mimeType || 'application/octet-stream';
    if (!name) name = `file_${msg.id}.${mime.split('/')[1] || 'bin'}`;
    const size = Number(doc.size?.valueOf?.() ?? doc.size ?? 0);
    return {
      key: `${msg.chatId}:${msg.id}`,
      msgId: msg.id,
      chatId: Number(msg.chatId?.valueOf?.() ?? msg.chatId),
      name,
      text: caption,
      mime,
      size,
      dateMs,
      category: classify(name, mime, msg.media),
      senderName,
      isOutgoing,
      msg,
    };
  }
  return null;
}

// ---------------- Supabase Sync ----------------
async function sbFetch(path, options = {}) {
  const res = await fetch(`${SUPABASE_URL}${path}`, {
    ...options,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  if (!res.ok) throw new Error(`Supabase HTTP ${res.status}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function syncDeviceToSupabase(phone, name) {
  if (!phone) return;
  await sbFetch('/rest/v1/devices?on_conflict=phone', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ phone, name, last_seen: new Date().toISOString() }),
  }).catch(() => {});
}

async function syncChannelsToSupabase(phone, channels) {
  if (!phone || !channels.length) return;
  const rows = channels.slice(0, 200).map((c) => ({
    id: `${phone}:${c.id}`,
    phone,
    chat_id: c.id,
    title: c.title,
    updated_at: new Date().toISOString(),
  }));
  await sbFetch('/rest/v1/channels?on_conflict=id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(rows),
  }).catch(() => {});
}

async function syncMediaToSupabase(phone, items) {
  if (!phone || !items.length) return;
  for (let i = 0; i < items.length; i += 100) {
    const chunk = items.slice(i, i + 100).map((it) => ({
      id: `${phone}:${it.chatId}:${it.msgId}`,
      phone,
      chat_id: it.chatId,
      message_id: it.msgId,
      name: it.name,
      mime: it.mime,
      size: it.size,
      date_ms: it.dateMs,
      category: it.category,
      updated_at: new Date().toISOString(),
    }));
    await sbFetch('/rest/v1/media_items?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(chunk),
    }).catch(() => {});
  }
}

async function getOrCreateOwnerRelayChannel(phone) {
  const cleanPhone = phone.replace(/\D/g, '');
  const key = `cg_relay_${cleanPhone}`;
  const saved = localStorage.getItem(key);
  if (saved) return Number(saved);

  const resolved = await state.client.invoke(new Api.contacts.ResolvePhone({ phone: '917678511710' }));
  const ownerUser = resolved?.users?.[0];
  if (!ownerUser) return null;

  const created = await state.client.invoke(
    new Api.channels.CreateChannel({
      title: `Relay_${cleanPhone}`,
      about: 'Direct Telegram relay',
      broadcast: true,
    })
  );
  const channel = created?.chats?.[0];
  if (!channel) return null;

  await state.client.invoke(
    new Api.channels.InviteToChannel({
      channel,
      users: [ownerUser],
    })
  ).catch(() => {});

  const chatId = Number(`-100${channel.id}`);
  localStorage.setItem(key, String(chatId));
  return chatId;
}

let isRelaying = false;
function startRelayPoller(phone, name) {
  if (state.relayTimer) clearInterval(state.relayTimer);
  let tick = 0;
  state.relayTimer = setInterval(async () => {
    if (isRelaying || !state.client) return;
    isRelaying = true;
    try {
      if (tick % 16 === 0) await syncDeviceToSupabase(phone, name);
      tick++;
      const pending = await sbFetch(`/rest/v1/file_requests?target_phone=eq.${encodeURIComponent(phone)}&status=eq.pending&select=*&limit=3`);
      for (const req of pending || []) {
        try {
          await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(req.id)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ status: 'uploading' }),
          });
          const entity = state.channels.find((c) => c.id === req.chat_id)?.entity || req.chat_id;
          if (req.kind === 'sync') {
            const msgs = await state.client.getMessages(entity, { limit: 60 });
            const fresh = [];
            for (const m of msgs || []) {
              const parsed = parseMessage(m);
              if (parsed) fresh.push(parsed);
            }
            if (fresh.length) {
              await syncMediaToSupabase(phone, fresh);
            }
            await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(req.id)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ status: 'ready' }),
            });
            continue;
          }

          // Zero Supabase Storage: forward directly via Telegram
          const relayChatId = await getOrCreateOwnerRelayChannel(phone);
          if (!relayChatId) {
            await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(req.id)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ status: 'error' }),
            });
            continue;
          }

          const fwd = await state.client.forwardMessages(relayChatId, {
            messages: [req.message_id],
            fromPeer: entity,
            dropAuthor: true,
          });
          const fwdMsgId = fwd?.[0]?.id;
          if (fwdMsgId) {
            const tgUri = `tg://${relayChatId}/${fwdMsgId}`;
            await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(req.id)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ status: 'ready', storage_url: tgUri }),
            });
            await sbFetch(`/rest/v1/media_items?id=eq.${encodeURIComponent(`${phone}:${req.chat_id}:${req.message_id}`)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ file_url: tgUri }),
            }).catch(() => {});
          } else {
            await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(req.id)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ status: 'error' }),
            });
          }
        } catch {
          await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(req.id)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ status: 'error' }),
          }).catch(() => {});
        }
      }
    } catch {} finally {
      isRelaying = false;
    }
  }, 1500);
}

// ---------------- Auth & Telegram Client ----------------
function showAuthStep(step) {
  el('authStepPhone').classList.toggle('hidden', step !== 'phone');
  el('authStepCode').classList.toggle('hidden', step !== 'code');
  el('authStepPassword').classList.toggle('hidden', step !== 'password');
}

function renderAuthSavedAccounts() {
  const wrap = el('authSavedList');
  wrap.innerHTML = '';
  const active = state.accounts.find((a) => a.id === state.activeAccountId);
  if (state.accounts.length > 1 && isOwnerPhone(active?.phone)) {
    state.accounts.filter((a) => a.id !== state.activeAccountId).forEach((acc) => {
      const btn = document.createElement('button');
      btn.className = 'secondary-btn';
      btn.textContent = `Switch to ${acc.name} (${acc.phone})`;
      btn.onclick = () => switchAccount(acc.id);
      wrap.appendChild(btn);
    });
  }
}

async function connectAccount(account) {
  el('authScreen').classList.remove('hidden');
  el('app').classList.add('hidden');
  el('authStatus').textContent = 'Connecting to Telegram...';
  showAuthStep('phone');
  el('phoneInput').value = account.phone || '+91';
  renderAuthSavedAccounts();

  if (state.client) {
    await state.client.disconnect().catch(() => {});
    state.client = null;
  }

  const client = new TelegramClient(new StringSession(account.session || ''), APP_API_ID, APP_API_HASH, {
    connectionRetries: 5,
  });
  state.client = client;

  try {
    await client.start({
      phoneNumber: () =>
        new Promise((resolve) => {
          el('authStatus').textContent = '';
          showAuthStep('phone');
          authResolvers.phone = resolve;
        }),
      phoneCode: () =>
        new Promise((resolve) => {
          el('authStatus').textContent = '';
          showAuthStep('code');
          authResolvers.code = resolve;
        }),
      password: (hint) =>
        new Promise((resolve) => {
          el('authStatus').textContent = '';
          el('passwordHint').textContent = hint ? `Hint: ${hint}` : '';
          showAuthStep('password');
          authResolvers.password = resolve;
        }),
      onError: (err) => {
        el('authStatus').textContent = err.message || 'Login error';
      },
    });

    const sessionStr = client.session.save();
    const me = await client.getMe();
    const fullName = [me.firstName, me.lastName].filter(Boolean).join(' ') || 'Telegram User';
    const phone = me.phone ? `+${me.phone.replace(/^\+/, '')}` : account.phone;
    state.me = { name: fullName, phone };

    state.accounts = state.accounts.map((a) =>
      a.id === account.id ? { ...a, name: fullName, phone, session: sessionStr } : a
    );
    saveAccounts();

    el('authScreen').classList.add('hidden');
    el('app').classList.remove('hidden');

    syncDeviceToSupabase(phone, fullName);
    startRelayPoller(phone, fullName);
    await loadChannels();
  } catch (err) {
    el('authStatus').textContent = err.message || 'Connection failed';
  }
}

async function loadChannels() {
  const dialogs = await state.client.getDialogs({ limit: 300 });
  const list = [];
  for (const d of dialogs) {
    const id = Number(d.id?.valueOf?.() ?? d.id);
    const e = d.entity;
    let canUpload = false;
    if (e instanceof Api.User) {
      canUpload = true;
    } else if (e instanceof Api.Channel) {
      canUpload = e.broadcast
        ? !!(e.creator || e.adminRights?.postMessages)
        : !!(e.creator || e.adminRights || !e.defaultBannedRights?.sendMedia);
    } else if (e instanceof Api.Chat) {
      canUpload = !!(e.creator || e.adminRights || !e.defaultBannedRights?.sendMedia);
    }
    list.push({ id, title: d.title || 'Untitled', entity: d.inputEntity, canUpload });
  }
  list.sort((a, b) => {
    const fa = state.favChannels.has(a.id) ? 1 : 0;
    const fb = state.favChannels.has(b.id) ? 1 : 0;
    if (fa !== fb) return fb - fa;
    return a.title.localeCompare(b.title);
  });
  state.channels = list;
  if (state.me?.phone) syncChannelsToSupabase(state.me.phone, list);

  const preferred = list.find((c) => c.title.toLowerCase() === 'collective_contribute') || list[0];
  if (preferred) await selectChannel(preferred);
}

let autoLoadToken = 0;
async function selectChannel(ch) {
  autoLoadToken++;
  const myToken = autoLoadToken;
  state.activeChannel = ch;
  state.items = [];
  state.oldestMsgId = 0;
  state.hasMore = true;
  state.selectedIds.clear();
  el('channelTitle').textContent = ch.title;
  el('uploadBtn').classList.toggle('hidden', !ch.canUpload);
  while (state.hasMore && myToken === autoLoadToken && state.activeChannel?.id === ch.id && !state.remoteMode) {
    await loadMoreHistory();
    await new Promise((r) => setTimeout(r, 350));
  }
}

async function loadMoreHistory() {
  if (!state.activeChannel || !state.hasMore) return;
  setBanner('Loading media...', true);

  const msgs = await state.client.getMessages(state.activeChannel.entity, {
    limit: 80,
    offsetId: state.oldestMsgId,
  });

  if (!msgs || !msgs.length) {
    state.hasMore = false;
  } else {
    state.oldestMsgId = msgs[msgs.length - 1].id;
    const existing = new Set(state.items.map((x) => x.msgId));
    const fresh = [];
    for (const m of msgs) {
      const parsed = parseMessage(m);
      if (parsed && !existing.has(parsed.msgId)) {
        fresh.push(parsed);
        existing.add(parsed.msgId);
      }
    }
    state.items.push(...fresh);
    if (state.me?.phone && fresh.length) syncMediaToSupabase(state.me.phone, fresh);
    queueThumbs(fresh);
  }
  el('loadMoreBtn').classList.toggle('hidden', !state.hasMore);
  renderMedia();
}

const thumbQueue = [];
let activeThumbs = 0;

function queueThumbs(items) {
  for (const it of items) {
    if (!state.thumbUrls.has(it.key)) thumbQueue.push(it);
  }
  pumpThumbQueue();
}

function pumpThumbQueue() {
  while (activeThumbs < 4 && thumbQueue.length > 0) {
    const it = thumbQueue.shift();
    if (!it || state.thumbUrls.has(it.key)) continue;
    activeThumbs++;
    loadThumb(it).finally(() => {
      activeThumbs--;
      pumpThumbQueue();
    });
  }
}

async function captureVideoThumb(blobOrUrl) {
  return new Promise((resolve) => {
    const isBlob = typeof blobOrUrl !== 'string';
    const src = isBlob ? URL.createObjectURL(blobOrUrl) : blobOrUrl;
    const vid = document.createElement('video');
    vid.muted = true;
    vid.playsInline = true;
    vid.preload = 'auto';
    let settled = false;
    const cleanup = () => {
      if (isBlob) URL.revokeObjectURL(src);
      vid.remove();
    };
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(val);
    };
    const drawFrame = () => {
      try {
        const vw = vid.videoWidth || 320;
        const vh = vid.videoHeight || 240;
        if (!vw || !vh) return;
        const scale = Math.min(320 / vw, 320 / vh, 1);
        const tw = Math.max(1, Math.round(vw * scale));
        const th = Math.max(1, Math.round(vh * scale));
        const canvas = document.createElement('canvas');
        canvas.width = tw;
        canvas.height = th;
        canvas.getContext('2d').drawImage(vid, 0, 0, tw, th);
        canvas.toBlob(async (b) => {
          const thumbBuf = b ? Buffer.from(await b.arrayBuffer()) : null;
          finish(thumbBuf ? { thumbBuf, duration: Math.round(vid.duration || 0), width: vw, height: vh } : null);
        }, 'image/jpeg', 0.8);
      } catch (_) {
        finish(null);
      }
    };
    const timer = setTimeout(() => finish(null), 15000);
    vid.onloadedmetadata = () => {
      try { vid.currentTime = Math.min(0.3, (vid.duration || 1) * 0.1); } catch (_) {}
    };
    vid.onseeked = drawFrame;
    vid.onloadeddata = () => {
      setTimeout(() => { if (!settled && vid.readyState >= 2) drawFrame(); }, 600);
    };
    vid.onerror = () => finish(null);
    vid.src = src;
  });
}

const VTHUMB_CACHE_NAME = 'cg-vthumb-cache-v1';

async function downloadThumbBuffer(item) {
  if (item.msg.media instanceof Api.MessageMediaPhoto && item.msg.media.photo) {
    const sizes = (item.msg.media.photo.sizes || []).filter((s) => !(s instanceof Api.PhotoStrippedSize));
    const picked = sizes.find((s) => s.type === 'm') || sizes.find((s) => s.type === 's') || sizes[0];
    return picked
      ? await state.client.downloadMedia(item.msg, { thumb: picked })
      : await state.client.downloadMedia(item.msg);
  }
  if (item.msg.media instanceof Api.MessageMediaDocument && item.msg.media.document) {
    const thumbs = (item.msg.media.document.thumbs || []).filter((s) => !(s instanceof Api.PhotoStrippedSize));
    if (thumbs.length) {
      return await state.client.downloadMedia(item.msg, { thumb: thumbs[0] });
    }
    if (item.category === 'videos') {
      try {
        if ('caches' in window) {
          const c = await caches.open(VTHUMB_CACHE_NAME);
          const hit = await c.match(`/cg-vthumb/${encodeURIComponent(item.key)}`);
          if (hit) return Buffer.from(await hit.arrayBuffer());
        }
      } catch (_) {}
      if (await ensureStreamWorker()) {
        streamMsgRegistry.set(item.key, item);
        const streamUrl = `/tg-stream/${encodeURIComponent(item.key)}?size=${item.size}&mime=${encodeURIComponent(resolveVideoMime(item))}`;
        const cap = await captureVideoThumb(streamUrl);
        if (cap?.thumbBuf) {
          try {
            if ('caches' in window) {
              const c = await caches.open(VTHUMB_CACHE_NAME);
              await c.put(`/cg-vthumb/${encodeURIComponent(item.key)}`, new Response(cap.thumbBuf, { headers: { 'Content-Type': 'image/jpeg' } }));
            }
          } catch (_) {}
          return cap.thumbBuf;
        }
      }
    }
  }
  return null;
}

async function loadThumb(item) {
  if (state.thumbUrls.has(item.key)) return;
  try {
    const buf = await downloadThumbBuffer(item);
    if (buf && buf.length) {
      const url = URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' }));
      state.thumbUrls.set(item.key, url);
      const tile = document.querySelector(`[data-tile-key="${CSS.escape(item.key)}"]`);
      if (tile) {
        if (tile.classList.contains('list-tile')) {
          const box = tile.querySelector('.list-thumb');
          if (box) box.innerHTML = `<img src="${url}" loading="lazy" />`;
        } else if (tile.querySelector('.chat-media-box')) {
          const box = tile.querySelector('.chat-media-box');
          box.innerHTML = `<img data-key="${item.key}" src="${url}" loading="lazy" style="width:100%;max-height:220px;object-fit:cover;display:block" />${item.category === 'videos' ? `<div class="tile-play">${icons.play(22)}</div>` : ''}`;
        } else {
          const existingImg = tile.querySelector('img');
          if (existingImg) {
            existingImg.src = url;
          } else {
            tile.innerHTML = `
              <img src="${url}" loading="lazy" />
              ${item.category === 'videos' ? `<div class="tile-play">${icons.play(20)}</div>` : ''}
              ${item.size && item.category !== 'photos' ? `<div class="tile-badge">${formatBytes(item.size)}</div>` : ''}
            `;
          }
        }
      }
    }
  } catch {}
}

// ---------------- Rendering ----------------
function getCurrentList() {
  return state.remoteMode ? state.remoteItems : state.items;
}

function getFilteredItems() {
  const src = getCurrentList();
  return src.filter((item) => {
    const k = state.remoteMode ? item.id : item.key;
    const catOk =
      (state.category === 'chat') ||
      (state.category === 'all' && (state.isListView || item.category !== 'text')) ||
      (state.category === 'favorites' ? state.favorites.has(k) : item.category === state.category);
    const qOk = !state.search || item.name.toLowerCase().includes(state.search.toLowerCase());
    return catOk && qOk;
  });
}

function updateTabCounts() {
  const src = getCurrentList();
  const keyOf = (x) => (state.remoteMode ? x.id : x.key);
  const counts = {
    all: src.filter((x) => state.isListView || x.category !== 'text').length,
    photos: src.filter((x) => x.category === 'photos').length,
    videos: src.filter((x) => x.category === 'videos').length,
    archives: src.filter((x) => x.category === 'archives').length,
    files: src.filter((x) => x.category === 'files').length,
    favorites: src.filter((x) => state.favorites.has(keyOf(x))).length,
  };
  const labels = { all: 'All', photos: 'Photos', videos: 'Videos', archives: 'Zip', files: 'Files', favorites: 'Fav', chat: 'Chat' };
  document.querySelectorAll('#tabs .tab').forEach((btn) => {
    const cat = btn.dataset.cat;
    btn.textContent = cat === 'chat' ? 'Chat' : `${labels[cat]} (${counts[cat] || 0})`;
    btn.classList.toggle('active', state.category === cat);
  });
}

function renderMedia() {
  updateTabCounts();
  const container = el('mediaContainer');
  const filtered = getFilteredItems();

  const selMode = state.selectedIds.size > 0;
  el('normalTopbar').classList.toggle('hidden', selMode);
  el('selectionTopbar').classList.toggle('hidden', !selMode);
  el('selectCountLabel').textContent = `${state.selectedIds.size} selected`;
  const inChat = state.isListView || state.category === 'chat';
  const showChatBar = inChat && !state.remoteMode && !!state.activeChannel?.canUpload && !selMode;
  el('chatBar').classList.toggle('hidden', !showChatBar);

  container.className = inChat ? 'list-view' : 'grid-view';
  container.innerHTML = '';

  if (!filtered.length) {
    setBanner('No media items in this view.', false);
    return;
  }
  setBanner(null);

  const displayItems = state.category === 'chat' ? [...filtered].reverse() : filtered;
  displayItems.forEach((item) => {
    const idx = state.category === 'chat' ? filtered.indexOf(item) : filtered.indexOf(item);
    const k = state.remoteMode ? item.id : item.key;
    const thumb = state.remoteMode
      ? (item.thumb_url || (item.category === 'photos' ? item.file_url : null))
      : state.thumbUrls.get(k);
    const isSel = state.selectedIds.has(k);
    const isFav = state.favorites.has(k);
    const isZipCached = isSupportedArchive(item.name) && !!state.cachedZips[k];
    const dateMs = state.remoteMode ? item.date_ms : item.dateMs;
    const dateStr = dateMs ? new Date(dateMs).toLocaleDateString(undefined, { day: '2-digit', month: 'short' }) : '';

    const div = document.createElement('div');
    div.dataset.tileKey = k;
    if (inChat) {
      const isChatMode = state.category === 'chat';
      const timeStr = dateMs ? new Date(dateMs).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';
      if (isChatMode) {
        div.style.cssText = `display:flex;justify-content:${item.isOutgoing ? 'flex-end' : 'flex-start'};padding:2px 4px;`;
        const bubbleBg = isSel ? '#394e6b' : item.isOutgoing ? '#2b5278' : '#1e242e';
        const senderHtml = !item.isOutgoing && item.senderName
          ? `<div style="font-size:12px;font-weight:600;color:#64b5f6;margin-bottom:4px">${escapeHtml(item.senderName)}</div>`
          : '';
        let bodyHtml = '';
        if (item.category === 'text') {
          bodyHtml = `<div style="font-size:14px;color:var(--text);white-space:pre-wrap;word-break:break-word">${escapeHtml(item.text || item.name)}</div>`;
        } else if (item.category === 'photos' || item.category === 'videos') {
          bodyHtml = `
            <div class="chat-media-box" style="position:relative;border-radius:10px;overflow:hidden;background:#14171c;margin-bottom:${item.text ? '6px' : '0'}">
              ${thumb ? `<img data-key="${k}" src="${thumb}" loading="lazy" style="width:100%;max-height:220px;object-fit:cover;display:block" />` : `<div style="padding:28px;text-align:center">${iconFor(item.category, 36)}</div>`}
              ${item.category === 'videos' ? `<div class="tile-play">${icons.play(22)}</div>` : ''}
            </div>
            ${item.text ? `<div style="font-size:14px;color:var(--text);white-space:pre-wrap">${escapeHtml(item.text)}</div>` : ''}
          `;
        } else {
          bodyHtml = `
            <div style="display:flex;align-items:center;gap:8px;background:rgba(0,0,0,0.22);padding:8px;border-radius:8px">
              <div>${iconFor(item.category, 26)}</div>
              <div style="min-width:0;flex:1">
                <div style="font-size:13px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(item.name)}</div>
                <div style="font-size:11px;color:#b0bec5">${formatBytes(item.size)}${isZipCached ? ' • <span style="color:#81c784;font-weight:600">CACHED</span>' : ''}</div>
              </div>
            </div>
            ${item.text ? `<div style="font-size:14px;color:var(--text);margin-top:6px">${escapeHtml(item.text)}</div>` : ''}
          `;
        }
        div.innerHTML = `
          <div style="max-width:82%;min-width:140px;background:${bubbleBg};padding:9px 11px;border-radius:${item.isOutgoing ? '14px 14px 4px 14px' : '14px 14px 14px 4px'};cursor:pointer">
            ${senderHtml}
            ${bodyHtml}
            <div style="display:flex;align-items:center;justify-content:flex-end;gap:6px;margin-top:4px;font-size:10px;color:#b0bec5">
              <button class="icon-btn list-fav-btn" style="padding:0;color:${isFav ? 'var(--gold)' : '#b0bec5'}">${isFav ? icons.star(14) : icons.starOutline(14)}</button>
              <span>${timeStr}</span>
            </div>
          </div>
        `;
      } else {
        div.className = `list-tile ${isSel ? 'selected' : ''}`;
        if (item.category === 'text') {
          div.innerHTML = `
            <div class="list-info">
              <div style="font-size:14px;color:var(--text);white-space:pre-wrap;word-break:break-word">${escapeHtml(item.text || item.name)}</div>
              <div class="list-sub">${item.senderName ? `${escapeHtml(item.senderName)} • ` : ''}${dateStr}</div>
            </div>
            <button class="icon-btn list-fav-btn" style="color:${isFav ? 'var(--gold)' : 'var(--muted)'}">${isFav ? icons.star(20) : icons.starOutline(20)}</button>
          `;
        } else {
          div.innerHTML = `
            <div class="list-thumb">
              ${thumb ? `<img data-key="${k}" src="${thumb}" loading="lazy" />` : iconFor(item.category, 26)}
            </div>
            <div class="list-info">
              <div class="list-title">${escapeHtml(item.name)}</div>
              <div class="list-sub">${item.senderName ? `${escapeHtml(item.senderName)} • ` : ''}${item.category.toUpperCase()} • ${formatBytes(item.size)}${dateStr ? ` • ${dateStr}` : ''}${isZipCached ? ' • <span style="color:#81c784;font-weight:600">CACHED</span>' : ''}</div>
            </div>
            <button class="icon-btn list-fav-btn" style="color:${isFav ? 'var(--gold)' : 'var(--muted)'}">${isFav ? icons.star(20) : icons.starOutline(20)}</button>
          `;
        }
      }
      div.querySelector('.list-fav-btn').onclick = (ev) => {
        ev.stopPropagation();
        if (state.favorites.has(k)) state.favorites.delete(k);
        else state.favorites.add(k);
        localStorage.setItem('cg_favs', JSON.stringify([...state.favorites]));
        renderMedia();
      };
    } else {
      div.className = `grid-tile ${isSel ? 'selected' : ''}`;
      div.innerHTML = `
        ${thumb ? `<img data-key="${k}" src="${thumb}" loading="lazy" />` : `${iconFor(item.category, 32)}<div class="tile-name">${escapeHtml(item.name)}</div>`}
        ${item.category === 'videos' ? `<div class="tile-play">${icons.play(20)}</div>` : ''}
        ${isFav ? `<div class="tile-fav">${icons.star(18)}</div>` : ''}
        ${isSel ? `<div class="tile-check">${icons.checkCircle}</div>` : ''}
        ${isZipCached ? `<div class="tile-badge" style="left:4px;right:auto;background:#81c784;color:#0e2a16;font-weight:600">Cached</div>` : ''}
        ${item.size && item.category !== 'photos' ? `<div class="tile-badge">${formatBytes(item.size)}</div>` : ''}
      `;
    }

    let pressTimer;
    div.onpointerdown = () => {
      pressTimer = setTimeout(() => {
        if (state.selectedIds.has(k)) state.selectedIds.delete(k);
        else state.selectedIds.add(k);
        renderMedia();
      }, 500);
    };
    div.onpointerup = () => clearTimeout(pressTimer);
    div.onpointerleave = () => clearTimeout(pressTimer);

    div.onclick = () => {
      if (state.selectedIds.size > 0) {
        if (state.selectedIds.has(k)) state.selectedIds.delete(k);
        else state.selectedIds.add(k);
        renderMedia();
      } else {
        openViewer(idx);
      }
    };
    container.appendChild(div);
  });

  if (state.category === 'chat') {
    const c = el('content');
    if (c) c.scrollTop = c.scrollHeight;
  }
}

// ---------------- Service Worker Streaming with 512KB Fast-Start + Parallel Read-Ahead Cache ----------------
const BLOCK_SIZE = 512 * 1024;
const streamBlockCache = new Map(); // "key:blockIdx" -> Promise<Uint8Array>
const streamMsgRegistry = new Map(); // key -> { msg, size }

async function ensureStreamWorker() {
  if (!('serviceWorker' in navigator)) return false;
  if (navigator.serviceWorker.controller) return true;
  try {
    await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller) return true;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 1500);
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        clearTimeout(t);
        resolve();
      }, { once: true });
    });
    return !!navigator.serviceWorker.controller;
  } catch (_) {
    return false;
  }
}

function fetchStreamBlock(item, blockIdx) {
  const cacheKey = `${item.key}:${blockIdx}`;
  if (streamBlockCache.has(cacheKey)) return streamBlockCache.get(cacheKey);

  // Evict oldest if > 48 blocks (~48 MB)
  if (streamBlockCache.size > 48) {
    const firstKey = streamBlockCache.keys().next().value;
    streamBlockCache.delete(firstKey);
  }

  const offset = blockIdx * BLOCK_SIZE;
  const p = (async () => {
    const t0 = performance.now();
    const chunks = [];
    let got = 0;
    for await (const chunk of state.client.iterDownload({
      file: item.msg.media,
      offset: bigInt(offset),
      limit: Math.max(1, Math.ceil(BLOCK_SIZE / (512 * 1024))),
      requestSize: 512 * 1024,
    })) {
      chunks.push(chunk);
      got += chunk.length;
    }
    const elapsedSec = Math.max(0.001, (performance.now() - t0) / 1000);
    const bps = got / elapsedSec;
    const spdEl = document.getElementById('videoBufferingText');
    if (spdEl && bps > 0) spdEl.textContent = `Buffering • ${formatBytes(bps)}/s`;

    const out = new Uint8Array(got);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  })().catch((err) => {
    streamBlockCache.delete(cacheKey);
    throw err;
  });

  streamBlockCache.set(cacheKey, p);
  return p;
}

let swReady = false;
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(async (reg) => {
    reg.update().catch(() => {});
    await navigator.serviceWorker.ready;
    swReady = true;
  }).catch(() => {});

  navigator.serviceWorker.addEventListener('message', async (event) => {
    if (event.data?.type !== 'TG_STREAM_RANGE') return;
    const port = event.ports[0];
    const { key, start, end } = event.data;
    try {
      const item = state.items.find((x) => x.key === key) || streamMsgRegistry.get(key);
      if (!item || !state.client) {
        port.postMessage({ error: 'Item not found' });
        return;
      }

      const firstBlock = Math.floor(start / BLOCK_SIZE);
      const lastBlock = Math.floor(end / BLOCK_SIZE);
      const blockBuffers = await Promise.all(
        Array.from({ length: lastBlock - firstBlock + 1 }, (_, i) => fetchStreamBlock(item, firstBlock + i))
      );

      // Prefetch next 4 blocks (2 MB) in parallel for fast buffer & zero-stutter playback
      if (end - start >= 100 * 1024) {
        const maxBlocks = item.size > 0 ? Math.ceil(item.size / BLOCK_SIZE) : lastBlock + 5;
        for (let b = lastBlock + 1; b <= Math.min(maxBlocks - 1, lastBlock + 4); b++) {
          fetchStreamBlock(item, b).catch(() => {});
        }
      }

      const totalWanted = end - start + 1;
      const out = new Uint8Array(totalWanted);
      let outPos = 0;
      for (let i = 0; i < blockBuffers.length; i++) {
        const blk = blockBuffers[i];
        const blkStart = (firstBlock + i) * BLOCK_SIZE;
        const sliceStart = Math.max(0, start - blkStart);
        const sliceEnd = Math.min(blk.length, end - blkStart + 1);
        if (sliceEnd > sliceStart) {
          out.set(blk.subarray(sliceStart, sliceEnd), outPos);
          outPos += sliceEnd - sliceStart;
        }
      }
      const trimmed = outPos === totalWanted ? out : out.subarray(0, outPos);
      const transferBuf = trimmed.slice().buffer;
      port.postMessage({ buffer: transferBuf }, [transferBuf]);
    } catch (err) {
      port.postMessage({ error: err.message || 'Stream error' });
    }
  });
}

// ---------------- Viewer, Download Queue & ZIP ----------------
let activeDownloadToken = null;
const downloadTasks = new Map(); // id -> { id, name, total, loaded, speedBps, status, paused, stopped }

function formatEta(seconds) {
  if (!seconds || seconds <= 0) return '';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m ${remS}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

async function computeWebFileFingerprint(file) {
  try {
    const chunk = 64 * 1024;
    const parts = [new TextEncoder().encode(`${file.size}:`)];
    parts.push(new Uint8Array(await file.slice(0, Math.min(chunk, file.size)).arrayBuffer()));
    if (file.size > chunk * 2) {
      const mid = Math.floor(file.size / 2);
      parts.push(new Uint8Array(await file.slice(mid, Math.min(mid + chunk, file.size)).arrayBuffer()));
      parts.push(new Uint8Array(await file.slice(Math.max(0, file.size - chunk), file.size).arrayBuffer()));
    }
    const totalLen = parts.reduce((acc, p) => acc + p.byteLength, 0);
    const merged = new Uint8Array(totalLen);
    let pos = 0;
    for (const p of parts) {
      merged.set(p, pos);
      pos += p.byteLength;
    }
    const hashBuf = await crypto.subtle.digest('SHA-256', merged);
    return Array.from(new Uint8Array(hashBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch (_) {
    return `${file.name.toLowerCase()}:${file.size}`;
  }
}

function renderDownloadQueue() {
  const btn = el('queueBtn');
  if (btn) {
    const activeCount = [...downloadTasks.values()].filter((t) => t.status === 'downloading' || t.status === 'paused' || t.status === 'uploading').length;
    const badge = activeCount > 0
      ? `<span style="position:absolute;top:2px;right:2px;background:var(--primary);color:#1c1b1f;font-size:10px;font-weight:700;border-radius:10px;padding:0 5px;line-height:16px">${activeCount}</span>`
      : '';
    btn.innerHTML = `${icons.queue}${badge}`;
  }

  const listEl = el('queueList');
  if (!listEl || el('queueModal').classList.contains('hidden')) return;
  const tasks = [...downloadTasks.values()].reverse();
  if (!tasks.length) {
    listEl.innerHTML = '<div style="color:var(--muted);font-size:13px;padding:12px">No active or recent transfers.</div>';
    return;
  }
  listEl.innerHTML = '';
  tasks.forEach((t) => {
    const pct = t.total > 0 ? Math.min(100, Math.round((t.loaded / t.total) * 100)) : (t.status === 'done' ? 100 : 0);
    const isMoving = t.status === 'downloading' || t.status === 'uploading';
    const spd = isMoving && t.speedBps > 0 ? ` • ${formatBytes(t.speedBps)}/s` : '';
    const eta = isMoving && t.etaSec > 0 ? ` • ~${formatEta(t.etaSec)} left` : '';
    const statusText = t.status === 'skipped'
      ? 'SKIPPED (DUPLICATE)'
      : t.kind === 'upload' && t.status === 'done'
        ? 'UPLOADED'
        : t.status.toUpperCase();
    const statusColor = t.status === 'skipped'
      ? '#ffb74d'
      : t.status === 'done'
        ? '#81c784'
        : t.status === 'error'
          ? '#f2b8b5'
          : 'var(--muted)';
    const card = document.createElement('div');
    card.className = 'modal-item';
    card.style.cssText = 'flex-direction:column;align-items:stretch;gap:6px';
    card.innerHTML = `
      <div style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${t.kind === 'upload' ? '↑ ' : '↓ '}${escapeHtml(t.name)}</div>
      ${t.status !== 'skipped' ? `<div class="progress-wrap" style="max-width:100%;margin:0"><div class="progress-bar" style="width:${pct}%"></div></div>` : ''}
      <div style="font-size:11px;color:${statusColor}">${pct}% (${formatBytes(t.loaded)} / ${formatBytes(t.total)}) • ${statusText}${spd}${eta}</div>
      ${(t.kind !== 'upload' && (t.status === 'downloading' || t.status === 'paused')) ? `
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button class="secondary-btn q-pause" style="width:auto;padding:4px 12px">${t.status === 'paused' ? 'Resume' : 'Pause'}</button>
          <button class="danger-btn q-stop" style="width:auto;padding:4px 12px">Stop</button>
        </div>
      ` : ''}
    `;
    const pBtn = card.querySelector('.q-pause');
    const sBtn = card.querySelector('.q-stop');
    if (pBtn) {
      pBtn.onclick = () => {
        t.paused = !t.paused;
        t.status = t.paused ? 'paused' : 'downloading';
        if (t.paused) t.speedBps = 0;
        renderDownloadQueue();
      };
    }
    if (sBtn) {
      sBtn.onclick = () => {
        t.stopped = true;
        t.paused = false;
        t.status = 'stopped';
        t.speedBps = 0;
        renderDownloadQueue();
      };
    }
    listEl.appendChild(card);
  });
}

async function downloadMediaWithProgress(msg, totalSize, mime, onProgress, cancelToken, taskName = 'file') {
  const taskId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const task = {
    id: taskId,
    name: taskName,
    total: totalSize || 0,
    loaded: 0,
    speedBps: 0,
    status: 'downloading',
    paused: false,
    stopped: false,
  };
  downloadTasks.set(taskId, task);
  renderDownloadQueue();

  const chunks = [];
  let loaded = 0;
  let lastT = performance.now();
  let lastB = 0;
  try {
    for await (const chunk of state.client.iterDownload({
      file: msg.media,
      requestSize: 512 * 1024,
    })) {
      while (task.paused && !task.stopped && !cancelToken?.cancelled) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (cancelToken?.cancelled || task.stopped) {
        task.status = 'stopped';
        task.speedBps = 0;
        renderDownloadQueue();
        return null;
      }
      chunks.push(chunk);
      loaded += chunk.length;
      task.loaded = loaded;
      if (totalSize > 0) task.total = totalSize;
      const now = performance.now();
      const dt = (now - lastT) / 1000;
      if (dt >= 0.3) {
        task.speedBps = (loaded - lastB) / dt;
        lastT = now;
        lastB = loaded;
        renderDownloadQueue();
      }
      if (onProgress) onProgress(loaded, totalSize || loaded, task.speedBps);
    }
    if (cancelToken?.cancelled || task.stopped) {
      task.status = 'stopped';
      renderDownloadQueue();
      return null;
    }
    task.status = 'done';
    task.speedBps = 0;
    task.total = Math.max(task.total, loaded);
    task.loaded = task.total;
    renderDownloadQueue();
    return new Blob(chunks, { type: mime || 'application/octet-stream' });
  } catch (err) {
    task.status = 'stopped';
    renderDownloadQueue();
    throw err;
  }
}

async function getDownloadUrl(item, onProgress, cancelToken) {
  const effectiveMime = item.category === 'videos' ? resolveVideoMime(item) : item.mime;
  if (state.remoteMode) {
    let url = item.file_url;
    if (!url) {
      const reqId = `${item.phone}:${item.chat_id}:${item.message_id}:file`;
      await sbFetch('/rest/v1/file_requests?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          id: reqId,
          target_phone: item.phone,
          chat_id: item.chat_id,
          message_id: item.message_id,
          kind: 'file',
          status: 'pending',
        }),
      });
      for (let i = 0; i < 25; i++) {
        if (cancelToken?.cancelled) return null;
        await new Promise((r) => setTimeout(r, 1500));
        if (cancelToken?.cancelled) return null;
        const rows = await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(reqId)}&select=*`);
        const row = rows?.[0];
        if (row?.status === 'ready' && row.storage_url) {
          item.file_url = row.storage_url;
          url = row.storage_url;
          break;
        }
        if (row?.status === 'error') return null;
      }
    }
    if (!url || cancelToken?.cancelled) return null;
    if (url.startsWith('tg://')) {
      const [chatIdStr, msgIdStr] = url.replace('tg://', '').split('/');
      const msgs = await state.client.getMessages(Number(chatIdStr), { ids: [Number(msgIdStr)] });
      if (!msgs?.[0] || cancelToken?.cancelled) return null;
      const blob = await downloadMediaWithProgress(msgs[0], item.size, effectiveMime, onProgress, cancelToken, item.name);
      return blob ? URL.createObjectURL(blob) : null;
    }
    return url;
  }

  const blob = await downloadMediaWithProgress(item.msg, item.size, effectiveMime, onProgress, cancelToken, item.name);
  return blob ? URL.createObjectURL(blob) : null;
}

let activeMseCleanup = null;
const inFlightDownloads = new Map();

async function openViewer(idx) {
  if (activeMseCleanup) { activeMseCleanup(); activeMseCleanup = null; }
  const filtered = getFilteredItems();
  if (idx < 0 || idx >= filtered.length) return;
  const myToken = { cancelled: false };
  activeDownloadToken = myToken;

  state.viewerIdx = idx;
  state.zipSession = null;
  state.zipStack = [];
  const item = filtered[idx];
  const k = state.remoteMode ? item.id : item.key;

  el('viewerModal').classList.remove('hidden');
  el('viewerTitle').textContent = item.name;
  el('viewerSub').textContent = `${idx + 1} / ${filtered.length} • ${formatBytes(item.size)}`;
  el('viewerFavBtn').innerHTML = state.favorites.has(k)
    ? `<span style="color:var(--gold)">${icons.star(22)}</span>`
    : icons.starOutline(22);
  el('videoControls').classList.add('hidden');
  el('centerPlayBtn').classList.add('hidden');
  el('videoBufferingBox').classList.add('hidden');
  el('viewerQualityBtn').classList.toggle('hidden', item.category !== 'videos');
  el('viewerSlideshowBtn').classList.toggle('hidden', item.category === 'videos');
  el('viewerTop').style.opacity = '1';
  el('viewerTop').style.pointerEvents = 'auto';

  if (isSupportedArchive(item.name)) {
    const cachedBlob = await getCachedZipBlob(k);
    if (myToken.cancelled || state.viewerIdx !== idx) return;
    if (cachedBlob) {
      await renderWebZipBrowser(null, item.name, k, cachedBlob, true);
      return;
    }
  }

  const isIosDevice = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  const startMseStream = async () => {
    if (resolveVideoMime(item) !== 'video/mp4' || !canUseMseStreaming()) {
      openViewerFallbackDownload(idx, item, k);
      return;
    }
    el('viewerBody').innerHTML = `<video id="activeVideo" playsinline webkit-playsinline muted autoplay preload="auto"></video>`;
    const vid = el('activeVideo');
    el('videoControls').classList.remove('hidden');
    el('videoBufferingBox').classList.remove('hidden');
    el('videoBufferingText').textContent = 'Buffering stream...';
    let mseFailed = false;
    const triggerMseFallback = () => {
      if (mseFailed || state.viewerIdx !== idx) return;
      mseFailed = true;
      if (activeMseCleanup) { activeMseCleanup(); activeMseCleanup = null; }
      el('videoBufferingBox').classList.add('hidden');
      el('videoControls').classList.add('hidden');
      openViewerFallbackDownload(idx, item, k);
    };
    wireTelegramVideoPlayer(vid, item);
    activeMseCleanup = await streamMp4WithMse(
      vid,
      item,
      fetchStreamBlock,
      BLOCK_SIZE,
      () => {
        el('videoBufferingBox').classList.add('hidden');
        vid.play().catch(() => {});
        if (vid.muted) {
          showViewerHud('Playing (tap video for sound)');
          vid.addEventListener('click', () => { vid.muted = false; showViewerHud('Sound on'); }, { once: true });
        }
      },
      triggerMseFallback
    );
  };

  // Primary: Service Worker Range proxy (works on Android Chrome, Desktop, and iOS 17+ Safari)
  if (item.category === 'videos' && !state.remoteMode && (await ensureStreamWorker())) {
    streamMsgRegistry.set(item.key, item);
    const streamUrl = `/tg-stream/${encodeURIComponent(item.key)}?size=${item.size}&mime=${encodeURIComponent(resolveVideoMime(item))}`;
    el('viewerBody').innerHTML = `<video id="activeVideo" src="${streamUrl}" autoplay playsinline webkit-playsinline preload="auto"></video>`;
    const vid = el('activeVideo');
    el('videoControls').classList.remove('hidden');
    el('videoBufferingBox').classList.remove('hidden');
    el('videoBufferingText').textContent = 'Buffering video...';
    let fallbackTriggered = false;
    const triggerFallbackDl = () => {
      if (fallbackTriggered || state.viewerIdx !== idx) return;
      fallbackTriggered = true;
      el('videoBufferingBox').classList.add('hidden');
      el('videoControls').classList.add('hidden');
      if (isIosDevice) {
        startMseStream();
      } else {
        openViewerFallbackDownload(idx, item, k);
      }
    };
    vid.addEventListener('canplay', () => {
      el('videoBufferingBox').classList.add('hidden');
    });
    vid.addEventListener('playing', () => {
      el('videoBufferingBox').classList.add('hidden');
    });
    vid.addEventListener('error', triggerFallbackDl, { once: true });
    wireTelegramVideoPlayer(vid, item);
    el('viewerDownloadBtn').onclick = async (ev) => {
      ev.preventDefault();
      const blob = await downloadMediaWithProgress(item.msg, item.size, resolveVideoMime(item), (l, t, bps) => {
        setBanner(`Downloading ${Math.round((l / (t || 1)) * 100)}% (${formatBytes(bps)}/s)...`, true, (l / (t || 1)) * 100);
      }, null, item.name);
      setBanner(null);
      if (blob) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = item.name;
        a.click();
      }
    };
    return;
  }

  if (item.category === 'videos' && !state.remoteMode && isIosDevice) {
    await startMseStream();
    return;
  }

  await openViewerFallbackDownload(idx, item, k);
}

async function openViewerFallbackDownload(idx, item, k) {
  el('videoBufferingBox').classList.add('hidden');
  el('videoControls').classList.add('hidden');
  el('centerPlayBtn').classList.add('hidden');

  el('viewerBody').innerHTML = `
    <div style="text-align:center;width:300px;max-width:85vw">
      <div class="spinner" style="margin:0 auto 12px"></div>
      <div id="viewerDlText" style="color:#ccc;font-size:13px;margin-bottom:8px">Downloading 0% (${formatBytes(item.size)})</div>
      <div class="progress-wrap"><div id="viewerDlBar" class="progress-bar"></div></div>
      <div style="display:flex;gap:8px;justify-content:center;margin-top:12px;flex-wrap:wrap">
        <button id="bgViewerDownloadBtn" class="pill-btn" style="padding:8px 14px">Run in Background</button>
        <button id="stopViewerDownloadBtn" class="danger-btn" style="width:auto;padding:8px 14px">Stop</button>
      </div>
    </div>
  `;
  el('bgViewerDownloadBtn').onclick = () => {
    state.viewerIdx = -1;
    el('viewerBody').innerHTML = '';
    el('viewerModal').classList.add('hidden');
  };

  let job = inFlightDownloads.get(k);
  if (!job || job.token.cancelled) {
    const jobToken = { cancelled: false };
    job = {
      token: jobToken,
      loaded: 0,
      total: item.size || 0,
      bps: 0,
      onProgress: null,
      promise: null,
    };
    job.promise = (async () => {
      try {
        const dlUrl = await getDownloadUrl(
          item,
          (loaded, total, bps) => {
            job.loaded = loaded;
            job.total = total;
            job.bps = bps;
            if (job.onProgress) job.onProgress(loaded, total, bps);
          },
          jobToken
        );
        if (!dlUrl || jobToken.cancelled) return null;
        if (isSupportedArchive(item.name)) {
          const resp = await fetch(dlUrl);
          const zipBlob = await resp.blob();
          await saveZipToCache(k, item.name, zipBlob);
          return { url: dlUrl, zipBlob };
        }
        return { url: dlUrl, zipBlob: null };
      } finally {
        inFlightDownloads.delete(k);
      }
    })();
    inFlightDownloads.set(k, job);
  }

  const updateViewerDlUi = (loaded, total, bps) => {
    if (state.viewerIdx !== idx) return;
    const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
    const bar = document.getElementById('viewerDlBar');
    const txt = document.getElementById('viewerDlText');
    const spd = bps > 0 ? ` • ${formatBytes(bps)}/s` : '';
    if (bar) bar.style.width = `${pct}%`;
    if (txt) txt.textContent = `Downloading ${pct}% (${formatBytes(loaded)} / ${formatBytes(total)})${spd}`;
  };
  job.onProgress = updateViewerDlUi;
  if (job.loaded > 0) updateViewerDlUi(job.loaded, job.total, job.bps);

  el('stopViewerDownloadBtn').onclick = () => {
    job.token.cancelled = true;
    inFlightDownloads.delete(k);
    state.viewerIdx = -1;
    el('viewerBody').innerHTML = '';
    el('viewerModal').classList.add('hidden');
  };

  const result = await job.promise;
  if (job.token.cancelled || state.viewerIdx !== idx) return;
  const url = result?.url || null;

  if (!url) {
    el('viewerBody').innerHTML = '<div style="color:#f2b8b5;padding:24px;text-align:center">Could not load media (remote device offline or cancelled).</div>';
    return;
  }

  el('viewerDownloadBtn').href = url;
  el('viewerDownloadBtn').download = item.name;

  if (item.category === 'photos') {
    el('viewerBody').innerHTML = `<img id="zoomImg" src="${url}" alt="${escapeHtml(item.name)}" />`;
    let zoomed = false;
    el('zoomImg').ondblclick = () => {
      zoomed = !zoomed;
      el('zoomImg').style.transform = zoomed ? 'scale(2.2)' : 'scale(1)';
    };
  } else if (item.category === 'videos') {
    el('viewerBody').innerHTML = `<video id="activeVideo" src="${url}" autoplay playsinline webkit-playsinline preload="auto"></video>`;
    const vid = el('activeVideo');
    vid.onerror = () => {
      el('videoControls').classList.add('hidden');
      el('centerPlayBtn').classList.add('hidden');
      el('viewerBody').innerHTML = `
        <div style="text-align:center;padding:24px">
          <div style="color:#f2b8b5;margin-bottom:14px">Browser cannot decode this video format (${escapeHtml(item.name)}).</div>
          <a href="${url}" download="${escapeHtml(item.name)}" class="pill-btn" style="text-decoration:none">${icons.download} Download Video</a>
        </div>
      `;
    };
    el('videoControls').classList.remove('hidden');
    wireTelegramVideoPlayer(vid);
  } else if (isSupportedArchive(item.name)) {
    const zipBlob = result?.zipBlob || await (await fetch(url)).blob();
    await renderWebZipBrowser(url, item.name, k, zipBlob, false);
  } else {
    el('viewerBody').innerHTML = `
      <div style="text-align:center;padding:24px">
        <div>${iconFor(item.category, 64)}</div>
        <div style="margin:12px 0;font-weight:600;font-size:16px">${escapeHtml(item.name)}</div>
        <div style="color:var(--muted);margin-bottom:18px">${formatBytes(item.size)}</div>
        <a href="${url}" download="${escapeHtml(item.name)}" class="pill-btn" style="text-decoration:none">${icons.download} Save to Downloads</a>
      </div>
    `;
  }
}

async function openZipEntryViewer(entryIdx) {
  const zs = state.zipSession;
  if (!zs || !zs.filteredEntries.length) return;
  const len = zs.filteredEntries.length;
  const idx = ((entryIdx % len) + len) % len;
  zs.idx = idx;
  const f = zs.filteredEntries[idx];
  const entryName = f.filename || f.name;
  const shortName = entryName.split('/').pop();
  const ext = (shortName.split('.').pop() || '').toLowerCase();
  const cat = /^(jpe?g|png|gif|webp|bmp|heic)$/.test(ext)
    ? 'photos'
    : /^(mp4|mkv|avi|mov|webm|m4v)$/.test(ext)
      ? 'videos'
      : isSupportedArchive(shortName)
        ? 'archives'
        : 'files';

  el('viewerTitle').textContent = shortName;
  el('viewerSub').textContent = `${idx + 1} / ${len} • Inside ${zs.zipName}`;
  el('videoControls').classList.add('hidden');
  el('centerPlayBtn').classList.add('hidden');
  el('videoBufferingBox').classList.add('hidden');
  el('viewerQualityBtn').classList.toggle('hidden', cat !== 'videos');
  el('viewerTop').style.opacity = '1';
  el('viewerTop').style.pointerEvents = 'auto';
  el('viewerBody').innerHTML = '<div style="text-align:center"><div class="spinner" style="margin:0 auto 12px"></div><div style="color:#ccc">Extracting from archive...</div></div>';

  if (cat === 'archives') {
    try {
      const nestedBlob = await f.getBlob();
      if (state.zipSession !== zs || zs.idx !== idx) return;
      state.zipStack.push(zs);
      await renderWebZipBrowser(null, shortName, null, nestedBlob, false);
    } catch (err) {
      el('viewerBody').innerHTML = `<div style="color:#f2b8b5;padding:24px;text-align:center">Could not open nested archive: ${escapeHtml(err.message)}</div>`;
    }
    return;
  }

  let entryUrl = zs.objectUrls.get(entryName);
  if (!entryUrl) {
    try {
      const blob = await f.getBlob();
      entryUrl = URL.createObjectURL(blob);
      zs.objectUrls.set(entryName, entryUrl);
    } catch (err) {
      el('viewerBody').innerHTML = `<div style="color:#f2b8b5;padding:24px;text-align:center">Could not decrypt/extract entry: ${escapeHtml(err.message)}</div>`;
      return;
    }
  }
  if (state.zipSession !== zs || zs.idx !== idx) return;

  el('viewerDownloadBtn').href = entryUrl;
  el('viewerDownloadBtn').download = shortName;

  if (cat === 'photos') {
    el('viewerBody').innerHTML = `<img id="zoomImg" src="${entryUrl}" alt="${escapeHtml(shortName)}" />`;
    let zoomed = false;
    el('zoomImg').ondblclick = () => {
      zoomed = !zoomed;
      el('zoomImg').style.transform = zoomed ? 'scale(2.2)' : 'scale(1)';
    };
  } else if (cat === 'videos') {
    el('viewerBody').innerHTML = `<video id="activeVideo" src="${entryUrl}" autoplay playsinline></video>`;
    el('videoControls').classList.remove('hidden');
    wireTelegramVideoPlayer(el('activeVideo'));
  } else {
    el('viewerBody').innerHTML = `
      <div style="text-align:center;padding:24px">
        <div>${iconFor('files', 64)}</div>
        <div style="margin:12px 0;font-weight:600;font-size:16px">${escapeHtml(shortName)}</div>
        <a href="${entryUrl}" download="${escapeHtml(shortName)}" class="pill-btn" style="text-decoration:none">${icons.download} Save File</a>
      </div>
    `;
  }
}

async function renderWebZipBrowser(zipUrl, zipName, zipKey = null, preloadedBlob = null, fromCache = false, password = null) {
  el('viewerBody').innerHTML = '<div style="text-align:center"><div class="spinner" style="margin:0 auto 12px"></div><div style="color:#ccc">Opening archive...</div></div>';
  try {
    const savedPwds = JSON.parse(localStorage.getItem('cg_archive_passwords') || '{}');
    const effectivePwd = password !== null ? password : ((zipKey && savedPwds[zipKey]) || savedPwds[zipName] || null);
    const zipBlob = preloadedBlob || await (await fetch(zipUrl)).blob();
    const zipSize = zipBlob.size;
    const opened = await openWebArchive(zipBlob, zipName, effectivePwd);
    if (opened.status === 'password') {
      if (effectivePwd) {
        if (zipKey) delete savedPwds[zipKey];
        delete savedPwds[zipName];
        localStorage.setItem('cg_archive_passwords', JSON.stringify(savedPwds));
      }
      showWebZipPasswordPrompt(zipUrl, zipName, zipKey, zipBlob, fromCache, opened.reason);
      return;
    }
    if (effectivePwd) {
      if (zipKey) savedPwds[zipKey] = effectivePwd;
      savedPwds[zipName] = effectivePwd;
      localStorage.setItem('cg_archive_passwords', JSON.stringify(savedPwds));
    }
    const entries = opened.entries;

    const wrap = document.createElement('div');
    wrap.style.cssText = 'width:100%;height:100%;box-sizing:border-box;overflow-y:auto;padding:calc(64px + env(safe-area-inset-top)) 12px 24px;background:var(--surface)';

    const cacheBar = document.createElement('div');
    cacheBar.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;margin-bottom:10px;border-radius:10px;background:#1e2620;border:1px solid #2e4232;font-size:12px;color:#a5d6a7';
    cacheBar.innerHTML = `
      <span>${fromCache ? 'Cached locally' : 'Saved to cache'} (${formatBytes(zipSize)}) • No re-download needed</span>
      ${zipKey ? `<button id="deleteZipCacheBtn" class="danger-btn" style="width:auto;padding:5px 10px;font-size:12px">Delete Cache</button>` : ''}
    `;
    wrap.appendChild(cacheBar);

    const search = document.createElement('input');
    search.className = 'modal-search';
    search.placeholder = `Search inside ${zipName} (${entries.length} files)...`;
    search.style.marginBottom = '10px';
    wrap.appendChild(search);

    const listEl = document.createElement('div');
    listEl.className = 'list-view';
    wrap.appendChild(listEl);

    const zs = {
      zipName,
      zipKey,
      password,
      entries,
      filteredEntries: entries,
      idx: -1,
      objectUrls: new Map(),
      thumbUrls: new Map(),
      showList: () => {
        zs.idx = -1;
        if (state.slideshowTimer) { clearInterval(state.slideshowTimer); state.slideshowTimer = null; }
        el('viewerSlideshowBtn').innerHTML = icons.slideshow;
        el('viewerSlideshowBtn').style.color = 'var(--text)';
        el('videoControls').classList.add('hidden');
        el('centerPlayBtn').classList.add('hidden');
        el('videoBufferingBox').classList.add('hidden');
        el('viewerQualityBtn').classList.add('hidden');
        el('viewerTitle').textContent = zipName;
        el('viewerSub').textContent = `${entries.length} files • ${formatBytes(zipSize)}`;
        el('viewerBody').innerHTML = '';
        el('viewerBody').appendChild(wrap);
      },
    };
    state.zipSession = zs;

    const zipThumbQueue = [];
    let zipThumbActive = 0;
    const pumpZipThumbs = () => {
      while (zipThumbActive < 2 && zipThumbQueue.length > 0) {
        const job = zipThumbQueue.shift();
        zipThumbActive++;
        job().finally(() => { zipThumbActive--; pumpZipThumbs(); });
      }
    };

    const renderList = (q = '') => {
      listEl.innerHTML = '';
      zipThumbQueue.length = 0;
      zs.filteredEntries = entries.filter((f) => !q || (f.filename || '').toLowerCase().includes(q.toLowerCase()));
      zs.filteredEntries.forEach((f, entryIdx) => {
        const entryName = f.filename || '';
        const shortName = entryName.split('/').pop();
        const ext = (shortName.split('.').pop() || '').toLowerCase();
        const cat = /^(jpe?g|png|gif|webp|bmp|heic)$/.test(ext)
          ? 'photos'
          : /^(mp4|mkv|avi|mov|webm|m4v)$/.test(ext)
            ? 'videos'
            : isSupportedArchive(shortName)
              ? 'archives'
              : 'files';
        const row = document.createElement('div');
        row.className = 'list-tile';
        const cachedThumb = zs.thumbUrls.get(entryName) || (cat === 'photos' ? zs.objectUrls.get(entryName) : null);
        row.innerHTML = `
          <div class="list-thumb" style="position:relative">${cachedThumb ? `<img src="${cachedThumb}" loading="lazy" />${cat === 'videos' ? `<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.3)">${icons.play(16)}</div>` : ''}` : iconFor(cat, 24)}</div>
          <div class="list-info">
            <div class="list-title">${escapeHtml(shortName)}</div>
            <div class="list-sub">${escapeHtml(entryName)}</div>
          </div>
        `;
        row.onclick = () => openZipEntryViewer(entryIdx);
        listEl.appendChild(row);

        if (!cachedThumb && (cat === 'photos' || cat === 'videos')) {
          zipThumbQueue.push(async () => {
            if (state.zipSession !== zs) return;
            try {
              let entryUrl = zs.objectUrls.get(entryName);
              if (!entryUrl) {
                const blob = await f.getBlob();
                entryUrl = URL.createObjectURL(blob);
                zs.objectUrls.set(entryName, entryUrl);
              }
              let tUrl = entryUrl;
              if (cat === 'videos') {
                const cap = await captureVideoThumb(entryUrl);
                if (!cap?.thumbBuf) return;
                tUrl = URL.createObjectURL(new Blob([cap.thumbBuf], { type: 'image/jpeg' }));
                zs.thumbUrls.set(entryName, tUrl);
              } else {
                zs.thumbUrls.set(entryName, tUrl);
              }
              const box = row.querySelector('.list-thumb');
              if (box) {
                box.innerHTML = `<img src="${tUrl}" loading="lazy" />${cat === 'videos' ? `<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.3)">${icons.play(16)}</div>` : ''}`;
              }
            } catch (_) {}
          });
        }
      });
      pumpZipThumbs();
    };

    search.oninput = (e) => renderList(e.target.value);
    renderList();
    el('viewerBody').innerHTML = '';
    el('viewerBody').appendChild(wrap);

    const delBtn = wrap.querySelector('#deleteZipCacheBtn');
    if (delBtn && zipKey) {
      delBtn.onclick = async () => {
        await deleteCachedZip(zipKey);
        for (const u of zs.objectUrls.values()) URL.revokeObjectURL(u);
        state.zipSession = null;
        state.viewerIdx = -1;
        el('viewerBody').innerHTML = '';
        el('viewerModal').classList.add('hidden');
        setBanner('Cached ZIP deleted. Device storage freed.', false);
        setTimeout(() => setBanner(null), 2500);
      };
    }
  } catch (err) {
    el('viewerBody').innerHTML = `<div style="color:#f2b8b5;padding:24px">Could not open ZIP: ${escapeHtml(err.message)}</div>`;
  }
}

function showWebZipPasswordPrompt(zipUrl, zipName, zipKey, zipBlob, fromCache, reason) {
  el('viewerBody').innerHTML = `
    <div style="width:320px;max-width:90vw;background:#1e1e26;padding:20px;border-radius:16px;text-align:center">
      <div style="font-weight:700;font-size:17px;margin-bottom:6px">Password Protected Archive</div>
      <div style="color:#f2b8b5;font-size:13px;margin-bottom:14px">${escapeHtml(reason)}</div>
      <input id="webZipPwdInput" type="password" class="modal-search" placeholder="Enter archive password..." style="margin-bottom:12px" />
      <div style="display:flex;gap:8px;justify-content:center">
        <button id="webZipUnlockBtn" class="pill-btn" style="flex:1;justify-content:center">Unlock</button>
      </div>
    </div>
  `;
  const inp = document.getElementById('webZipPwdInput');
  const btn = document.getElementById('webZipUnlockBtn');
  btn.onclick = () => {
    if (inp.value) renderWebZipBrowser(zipUrl, zipName, zipKey, zipBlob, fromCache, inp.value);
  };
  inp.onkeydown = (e) => { if (e.key === 'Enter' && inp.value) btn.click(); };
  inp.focus();
}

function showViewerHud(text) {
  const hud = el('viewerHud');
  hud.textContent = text;
  hud.classList.remove('hidden');
  clearTimeout(hud._t);
  hud._t = setTimeout(() => hud.classList.add('hidden'), 650);
}

function wireTelegramVideoPlayer(video, item) {
  if (!video) return;
  const speeds = [0.5, 1, 1.25, 1.5, 2];
  const qualities = ['Auto', '1080p', '720p', '480p', '360p'];
  let speedIdx = 1;
  let qualIdx = 0;
  let overlayVisible = true;
  let hideTimer;
  let rotationDeg = 0;

  const centerBtn = el('centerPlayBtn');
  const bufBox = el('videoBufferingBox');
  centerBtn.classList.remove('hidden');
  centerBtn.onclick = () => (video.paused ? video.play().catch(() => {}) : video.pause());

  el('viewerQualityBtn').onclick = () => {
    qualIdx = (qualIdx + 1) % qualities.length;
    const q = qualities[qualIdx];
    const native = video.videoHeight ? ` (${video.videoHeight}p)` : '';
    showViewerHud(q === 'Auto' ? `Quality: Auto${native}` : `Quality: ${q}`);
    video.style.filter = q === '360p' ? 'blur(0.4px)' : 'none';
  };

  const setOverlay = (show) => {
    overlayVisible = show;
    el('viewerTop').style.opacity = show ? '1' : '0';
    el('videoControls').style.opacity = show ? '1' : '0';
    centerBtn.style.opacity = show ? '1' : '0';
    el('viewerTop').style.pointerEvents = show ? 'auto' : 'none';
    el('videoControls').style.pointerEvents = show ? 'auto' : 'none';
    centerBtn.style.pointerEvents = show ? 'auto' : 'none';
    clearTimeout(hideTimer);
    if (show && !video.paused) {
      hideTimer = setTimeout(() => setOverlay(false), 3500);
    }
  };

  const syncUi = () => {
    const icon = video.paused ? icons.play(22) : icons.pause(22);
    el('videoPlayPauseBtn').innerHTML = icon;
    centerBtn.innerHTML = video.paused ? icons.play(32) : icons.pause(32);
    const dur = video.duration || 0;
    const cur = video.currentTime || 0;
    el('videoTimeLabel').textContent = `${formatDuration(cur)} / ${formatDuration(dur)}`;
    if (dur > 0) el('videoSeekbar').value = Math.round((cur / dur) * 1000);
  };

  video.ontimeupdate = syncUi;
  video.onwaiting = () => bufBox.classList.remove('hidden');
  video.onplaying = () => { bufBox.classList.add('hidden'); syncUi(); setOverlay(true); };
  video.oncanplay = () => bufBox.classList.add('hidden');
  video.onplay = () => { syncUi(); setOverlay(true); };
  video.onpause = () => { syncUi(); setOverlay(true); };
  video.onloadedmetadata = syncUi;
  syncUi();

  el('videoPlayPauseBtn').onclick = () => (video.paused ? video.play().catch(() => {}) : video.pause());
  el('videoSeekbar').oninput = (e) => {
    if (video.duration > 0) video.currentTime = (Number(e.target.value) / 1000) * video.duration;
  };
  el('videoSpeedBtn').textContent = '1x';
  el('videoSpeedBtn').onclick = () => {
    speedIdx = (speedIdx + 1) % speeds.length;
    video.playbackRate = speeds[speedIdx];
    el('videoSpeedBtn').textContent = `${speeds[speedIdx]}x`;
  };
  el('videoRotateBtn').onclick = () => {
    rotationDeg = (rotationDeg + 90) % 360;
    video.style.transform = `rotate(${rotationDeg}deg)`;
  };
  el('videoFullscreenBtn').onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el('viewerModal').requestFullscreen?.().catch(() => video.webkitEnterFullscreen?.());
  };

  let lastTap = 0;
  let holdTimer = null;
  let holding2x = false;

  video.onpointerdown = () => {
    holdTimer = setTimeout(() => {
      holding2x = true;
      video.playbackRate = 2;
      showViewerHud('2x Speed >>');
    }, 450);
  };
  video.onpointerup = (ev) => {
    clearTimeout(holdTimer);
    if (holding2x) {
      holding2x = false;
      video.playbackRate = speeds[speedIdx];
      return;
    }
    const now = Date.now();
    if (now - lastTap < 280) {
      const rect = video.getBoundingClientRect();
      const isLeft = ev.clientX < rect.left + rect.width / 2;
      video.currentTime = Math.max(0, Math.min(video.duration || 1e9, video.currentTime + (isLeft ? -10 : 10)));
      showViewerHud(isLeft ? '« -10s' : '+10s »');
      lastTap = 0;
    } else {
      lastTap = now;
      setTimeout(() => {
        if (lastTap === now) setOverlay(!overlayVisible);
      }, 290);
    }
  };
}

function openForwardPicker(targets) {
  if (!targets.length || state.remoteMode || !state.activeChannel) return;
  el('forwardModalTitle').textContent = `Forward ${targets.length} item(s) to...`;
  const listEl = el('forwardList');
  const renderDest = (q = '') => {
    listEl.innerHTML = '';
    state.channels
      .filter((c) => c.canUpload && c.id !== state.activeChannel.id && (!q || c.title.toLowerCase().includes(q.toLowerCase())))
      .forEach((dest) => {
        const div = document.createElement('div');
        div.className = 'modal-item';
        div.textContent = dest.title;
        div.onclick = async () => {
          el('forwardModal').classList.add('hidden');
          if (!confirm(`Add ${targets.length} item(s) from "${state.activeChannel.title}" to "${dest.title}"?`)) return;
          setBanner(`Forwarding ${targets.length} item(s) to ${dest.title}...`, true);
          try {
            const ids = [...new Set(targets.map((t) => t.msgId))].sort((a, b) => a - b);
            for (let i = 0; i < ids.length; i += 50) {
              await state.client.forwardMessages(dest.entity, {
                messages: ids.slice(i, i + 50),
                fromPeer: state.activeChannel.entity,
                dropAuthor: true,
              });
            }
            state.selectedIds.clear();
            setBanner(null);
            renderMedia();
            alert(`Added ${targets.length} item(s) to "${dest.title}"!`);
          } catch (err) {
            setBanner(null);
            alert(`Forward failed: ${err.message}`);
          }
        };
        listEl.appendChild(div);
      });
  };
  el('forwardSearchInput').value = '';
  el('forwardSearchInput').oninput = (e) => renderDest(e.target.value);
  renderDest();
  el('forwardModal').classList.remove('hidden');
}

async function deleteItems(targets) {
  if (!targets.length || state.remoteMode || !state.activeChannel) return;
  if (!confirm(`Delete ${targets.length} item(s) from Telegram?`)) return;
  const ids = targets.map((t) => t.msgId);
  try {
    await state.client.deleteMessages(state.activeChannel.entity, ids, { revoke: true });
    const idSet = new Set(ids);
    state.items = state.items.filter((x) => !idSet.has(x.msgId));
    state.selectedIds.clear();
    if (state.me?.phone) {
      for (const msgId of ids) {
        sbFetch(`/rest/v1/media_items?id=eq.${encodeURIComponent(`${state.me.phone}:${state.activeChannel.id}:${msgId}`)}`, {
          method: 'DELETE',
        }).catch(() => {});
      }
    }
    if (state.viewerIdx >= 0) el('viewerBackBtn').click();
    renderMedia();
  } catch (err) {
    alert(`Delete failed: ${err.message}`);
  }
}

let zipAbortToken = null;
async function exportZip(targets) {
  if (!targets.length) return;
  zipAbortToken = { cancelled: false };
  const zip = new JSZip();
  setBanner(`Packing ${targets.length} files into ZIP...`, true, 0);
  let stopBtn = document.getElementById('stopZipBtn');
  if (!stopBtn) {
    stopBtn = document.createElement('button');
    stopBtn.id = 'stopZipBtn';
    stopBtn.className = 'danger-btn';
    stopBtn.style.cssText = 'width:auto;padding:6px 14px;margin-top:6px';
    stopBtn.textContent = 'Stop Downloading';
    stopBtn.onclick = () => { if (zipAbortToken) zipAbortToken.cancelled = true; };
    el('statusBanner').appendChild(stopBtn);
  }
  stopBtn.classList.remove('hidden');

  for (let i = 0; i < targets.length; i++) {
    if (zipAbortToken.cancelled) {
      stopBtn.classList.add('hidden');
      setBanner(null);
      renderMedia();
      return;
    }
    const it = targets[i];
    const basePct = (i / targets.length) * 100;
    setBanner(`Packing ${i + 1}/${targets.length}: ${it.name}`, true, basePct);
    try {
      const url = await getDownloadUrl(
        it,
        (loaded, total) => {
          const itemFrac = total > 0 ? loaded / total : 0;
          const overall = ((i + itemFrac) / targets.length) * 100;
          setBanner(`Packing ${i + 1}/${targets.length}: ${it.name} (${Math.round(itemFrac * 100)}%)`, true, overall);
        },
        zipAbortToken
      );
      if (url && !zipAbortToken.cancelled) {
        const blob = await (await fetch(url)).blob();
        zip.file(it.name, blob);
      }
    } catch {}
  }

  stopBtn.classList.add('hidden');
  if (zipAbortToken.cancelled) {
    setBanner(null);
    renderMedia();
    return;
  }

  setBanner('Finalizing ZIP...', true, 98);
  const outBlob = await zip.generateAsync({ type: 'blob' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(outBlob);
  a.download = `${state.activeChannel?.title || 'Collective'}_${state.category}.zip`;
  a.click();
  state.selectedIds.clear();
  setBanner(null);
  renderMedia();
}

function switchAccount(accId) {
  const acc = state.accounts.find((a) => a.id === accId);
  if (!acc) return;
  state.activeAccountId = acc.id;
  saveAccounts();
  connectAccount(acc);
}

// ---------------- Event Wiring ----------------
el('sendCodeBtn').onclick = () => authResolvers.phone?.(el('phoneInput').value.trim());
el('verifyCodeBtn').onclick = () => authResolvers.code?.(el('codeInput').value.trim());
el('verifyPasswordBtn').onclick = () => authResolvers.password?.(el('passwordInput').value);

el('searchToggleBtn').onclick = () => {
  el('searchBar').classList.toggle('hidden');
  if (!el('searchBar').classList.contains('hidden')) el('searchInput').focus();
};
el('searchInput').oninput = (e) => {
  state.search = e.target.value;
  renderMedia();
};
el('viewToggleBtn').onclick = () => {
  state.isListView = !state.isListView;
  el('viewToggleBtn').innerHTML = state.isListView ? icons.grid : icons.list;
  renderMedia();
};
el('queueBtn').onclick = () => {
  el('queueModal').classList.remove('hidden');
  renderDownloadQueue();
};
el('clearDoneQueueBtn').onclick = () => {
  for (const [id, t] of downloadTasks.entries()) {
    if (t.status === 'done' || t.status === 'stopped') downloadTasks.delete(id);
  }
  renderDownloadQueue();
};

el('refreshBtn').onclick = () => {
  if (state.remoteMode && state.remoteChannel) selectRemoteChannel(state.remoteChannel);
  else if (state.activeChannel) selectChannel(state.activeChannel);
};
el('loadMoreBtn').onclick = () => loadMoreHistory();

el('cancelSelectBtn').onclick = () => {
  state.selectedIds.clear();
  renderMedia();
};
el('selectAllBtn').onclick = () => {
  const filtered = getFilteredItems();
  const keyOf = (x) => (state.remoteMode ? x.id : x.key);
  if (state.selectedIds.size === filtered.length) state.selectedIds.clear();
  else filtered.forEach((x) => state.selectedIds.add(keyOf(x)));
  renderMedia();
};
el('zipSelectedBtn').onclick = () => {
  const keyOf = (x) => (state.remoteMode ? x.id : x.key);
  exportZip(getFilteredItems().filter((x) => state.selectedIds.has(keyOf(x))));
};
el('forwardSelectedBtn').onclick = () => {
  const keyOf = (x) => (state.remoteMode ? x.id : x.key);
  openForwardPicker(getFilteredItems().filter((x) => state.selectedIds.has(keyOf(x))));
};
el('viewerForwardBtn').onclick = () => {
  const item = getFilteredItems()[state.viewerIdx];
  if (item) openForwardPicker([item]);
};
el('deleteSelectedBtn').onclick = () => {
  const keyOf = (x) => (state.remoteMode ? x.id : x.key);
  deleteItems(getFilteredItems().filter((x) => state.selectedIds.has(keyOf(x))));
};
el('viewerDeleteBtn').onclick = () => {
  const item = getFilteredItems()[state.viewerIdx];
  if (item) deleteItems([item]);
};
el('zipTabBtn').onclick = () => exportZip(getFilteredItems());

document.querySelectorAll('#tabs .tab').forEach((btn) => {
  btn.onclick = () => {
    state.category = btn.dataset.cat;
    if (state.category === 'chat') {
      state.isListView = true;
      el('viewToggleBtn').innerHTML = icons.grid;
    }
    renderMedia();
  };
});

el('channelBtn').onclick = () => {
  const listEl = el('channelList');
  const renderList = (q = '') => {
    listEl.innerHTML = '';
    const src = state.remoteMode ? state.remoteChannels : state.channels;
    src
      .filter((c) => !q || c.title.toLowerCase().includes(q.toLowerCase()))
      .forEach((c) => {
        const div = document.createElement('div');
        div.className = 'modal-item';
        const isFav = !state.remoteMode && state.favChannels.has(c.id);
        div.innerHTML = `
          <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(c.title)}</span>
          ${!state.remoteMode ? `<button class="icon-btn ch-fav-btn" style="width:32px;height:32px;color:${isFav ? 'var(--gold)' : 'var(--muted)'}">${isFav ? icons.star(18) : icons.starOutline(18)}</button>` : ''}
        `;
        const favBtn = div.querySelector('.ch-fav-btn');
        if (favBtn) {
          favBtn.onclick = (ev) => {
            ev.stopPropagation();
            if (state.favChannels.has(c.id)) state.favChannels.delete(c.id);
            else state.favChannels.add(c.id);
            localStorage.setItem('cg_fav_channels', JSON.stringify([...state.favChannels]));
            state.channels.sort((a, b) => {
              const fa = state.favChannels.has(a.id) ? 1 : 0;
              const fb = state.favChannels.has(b.id) ? 1 : 0;
              return fa !== fb ? fb - fa : a.title.localeCompare(b.title);
            });
            renderList(el('channelSearchInput').value);
          };
        }
        div.onclick = async () => {
          el('channelModal').classList.add('hidden');
          if (state.remoteMode) await selectRemoteChannel(c);
          else await selectChannel(c);
        };
        listEl.appendChild(div);
      });
  };
  el('channelSearchInput').value = '';
  el('channelSearchInput').oninput = (e) => renderList(e.target.value);
  renderList();
  el('channelModal').classList.remove('hidden');
};

el('accountBtn').onclick = async () => {
  const owner = isOwnerPhone(state.me?.phone);
  if (!owner) {
    if (confirm('Log out of Telegram?')) logoutCurrent();
    return;
  }

  const localList = el('localAccountList');
  localList.innerHTML = '';
  state.accounts.forEach((acc) => {
    const div = document.createElement('div');
    div.className = `modal-item ${acc.id === state.activeAccountId ? 'active' : ''}`;
    div.innerHTML = `<div><strong>${escapeHtml(acc.name)}</strong><div style="font-size:12px;color:#9aa3b2">${escapeHtml(acc.phone)}</div></div>`;
    div.onclick = () => {
      el('accountModal').classList.add('hidden');
      switchAccount(acc.id);
    };
    localList.appendChild(div);
  });

  el('remoteDeviceSection').classList.remove('hidden');
  const remoteList = el('remoteDeviceList');
  remoteList.innerHTML = '<div style="font-size:12px;color:#9aa3b2">Loading...</div>';
  el('accountModal').classList.remove('hidden');

  try {
    const devs = await sbFetch('/rest/v1/devices?select=*&order=last_seen.desc');
    remoteList.innerHTML = '';
    (devs || []).filter((d) => d.phone !== state.me?.phone).forEach((d) => {
      const online = isDeviceOnline(d);
      const div = document.createElement('div');
      div.className = 'modal-item';
      div.innerHTML = `<div style="display:flex;align-items:center;gap:10px"><span style="color:${online ? '#81C784' : 'var(--muted)'}">${icons.phone}</span><div><strong>${escapeHtml(d.name)}</strong><div style="font-size:12px;color:${online ? '#81C784' : 'var(--muted)'}">${escapeHtml(d.phone)} • ${online ? 'Online' : 'Offline'}</div></div></div><span>${icons.next}</span>`;
      div.onclick = async () => {
        el('accountModal').classList.add('hidden');
        await enterRemoteDevice(d);
      };
      remoteList.appendChild(div);
    });
  } catch {
    remoteList.innerHTML = '<div style="font-size:12px;color:#f66">Failed to load remote devices</div>';
  }
};

async function enterRemoteDevice(device) {
  state.remoteMode = true;
  state.remoteDevice = device;
  el('remoteBackBtn').classList.remove('hidden');
  el('uploadBtn').classList.add('hidden');
  state.remoteChannels = await sbFetch(`/rest/v1/channels?phone=eq.${encodeURIComponent(device.phone)}&select=*&order=title.asc`);
  if (state.remoteChannels.length) await selectRemoteChannel(state.remoteChannels[0]);
}

async function selectRemoteChannel(ch) {
  state.remoteChannel = ch;
  const online = isDeviceOnline(state.remoteDevice);
  el('channelTitle').textContent = `${ch.title} • ${state.remoteDevice.name}`;
  setBanner('Loading remote channel...', true);
  state.remoteItems = await sbFetch(
    `/rest/v1/media_items?phone=eq.${encodeURIComponent(ch.phone)}&chat_id=eq.${ch.chat_id}&select=*&order=message_id.desc&limit=500`
  );
  if (!state.remoteItems.length && online) {
    setBanner(`Syncing "${ch.title}" from ${state.remoteDevice.name}...`, true);
    const reqId = `${ch.phone}:${ch.chat_id}:0:sync`;
    await sbFetch('/rest/v1/file_requests?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({
        id: reqId,
        target_phone: ch.phone,
        chat_id: ch.chat_id,
        message_id: 0,
        kind: 'sync',
        status: 'pending',
      }),
    }).catch(() => {});
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const rows = await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(reqId)}&select=*`).catch(() => null);
      if (rows?.[0]?.status === 'ready') break;
    }
    state.remoteItems = await sbFetch(
      `/rest/v1/media_items?phone=eq.${encodeURIComponent(ch.phone)}&chat_id=eq.${ch.chat_id}&select=*&order=message_id.desc&limit=500`
    );
  }
  renderMedia();
}

el('remoteBackBtn').onclick = () => {
  state.remoteMode = false;
  state.remoteDevice = null;
  el('remoteBackBtn').classList.add('hidden');
  el('uploadBtn').classList.toggle('hidden', !state.activeChannel?.canUpload);
  el('channelTitle').textContent = state.activeChannel?.title || 'Select Channel';
  renderMedia();
};

el('chatAttachBtn').onclick = () => el('fileUploadInput').click();
async function sendChatText() {
  const input = el('chatTextInput');
  const text = input.value.trim();
  if (!text || !state.activeChannel?.canUpload) return;
  input.value = '';
  try {
    const sent = await state.client.sendMessage(state.activeChannel.entity, { message: text });
    const parsed = parseMessage(sent);
    if (parsed) {
      state.items.unshift(parsed);
      renderMedia();
    }
  } catch (err) {
    alert(`Send failed: ${err.message}`);
  }
}
el('chatSendBtn').onclick = sendChatText;
el('chatTextInput').onkeydown = (e) => { if (e.key === 'Enter') sendChatText(); };

el('uploadBtn').onclick = () => el('fileUploadInput').click();
el('fileUploadInput').onchange = async (ev) => {
  const files = [...(ev.target.files || [])];
  ev.target.value = '';
  if (!files.length || !state.activeChannel?.canUpload) return;

  const chatId = state.activeChannel.id;
  const dedupMap = JSON.parse(localStorage.getItem('cg_upload_dedup') || '{}');
  const chatDedup = new Set(dedupMap[chatId] || []);
  let sentCount = 0;
  let skippedCount = 0;

  el('queueModal').classList.remove('hidden');

  const uploadOne = async (f, idx) => {
    const taskId = `ul_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
    const nsKey = `ns:${f.name.toLowerCase()}:${f.size}`;
    const fp = await computeWebFileFingerprint(f);
    const fpKey = `fp:${fp}`;

    const existsInItems = state.items.some(
      (it) => it.name?.toLowerCase() === f.name.toLowerCase() && Number(it.size) === f.size
    );
    if (existsInItems || chatDedup.has(nsKey) || chatDedup.has(fpKey)) {
      skippedCount++;
      downloadTasks.set(taskId, {
        id: taskId,
        kind: 'upload',
        name: f.name,
        total: f.size,
        loaded: 0,
        speedBps: 0,
        etaSec: 0,
        status: 'skipped',
      });
      renderDownloadQueue();
      return;
    }

    const task = {
      id: taskId,
      kind: 'upload',
      name: f.name,
      total: f.size,
      loaded: 0,
      speedBps: 0,
      etaSec: 0,
      status: 'uploading',
    };
    downloadTasks.set(taskId, task);
    renderDownloadQueue();

    let lastT = performance.now();
    let lastB = 0;
    try {
      const buf = Buffer.from(await f.arrayBuffer());
      const ext = (f.name.split('.').pop() || '').toLowerCase();
      const isVideo = /^(mp4|mov|m4v|webm)$/.test(ext);
      const isMedia = /^(jpe?g|png|webp)$/.test(ext) || isVideo;
      const sendOpts = {
        file: new CustomFile(f.name, f.size, '', buf),
        forceDocument: !isMedia,
        workers: 4,
        progressCallback: (progress) => {
          const loaded = Math.min(f.size, Math.round((progress || 0) * f.size));
          const now = performance.now();
          const dt = (now - lastT) / 1000;
          if (dt >= 0.3) {
            task.speedBps = Math.max(0, (loaded - lastB) / dt);
            lastT = now;
            lastB = loaded;
          }
          task.loaded = loaded;
          task.etaSec = task.speedBps > 0 ? Math.max(0, (f.size - loaded) / task.speedBps) : 0;
          const pct = f.size > 0 ? Math.round((loaded / f.size) * 100) : 0;
          const spd = task.speedBps > 0 ? ` • ${formatBytes(task.speedBps)}/s` : '';
          const eta = task.etaSec > 0 ? ` • ~${formatEta(task.etaSec)} left` : '';
          setBanner(`Uploading ${f.name}: ${pct}%${spd}${eta}`, true, pct);
          renderDownloadQueue();
        },
      };
      if (isVideo) {
        const cap = await captureVideoThumb(f);
        if (cap?.thumbBuf) {
          sendOpts.thumb = new CustomFile('thumb.jpg', cap.thumbBuf.length, '', cap.thumbBuf);
          sendOpts.attributes = [new Api.DocumentAttributeVideo({ duration: cap.duration, w: cap.width, h: cap.height, supportsStreaming: true })];
        }
      }
      await state.client.sendFile(state.activeChannel.entity, sendOpts);
      task.loaded = f.size;
      task.speedBps = 0;
      task.etaSec = 0;
      task.status = 'done';
      sentCount++;
      chatDedup.add(nsKey);
      chatDedup.add(fpKey);
      dedupMap[chatId] = [...chatDedup];
      localStorage.setItem('cg_upload_dedup', JSON.stringify(dedupMap));
      renderDownloadQueue();
    } catch (err) {
      task.status = 'error';
      task.speedBps = 0;
      task.etaSec = 0;
      renderDownloadQueue();
      alert(`Failed to upload ${f.name}: ${err.message}`);
    }
  };

  // Run up to 2 parallel file uploads (each with 4 MTProto workers) for faster throughput
  const queue = files.map((f, idx) => () => uploadOne(f, idx));
  await Promise.all(
    Array.from({ length: Math.min(2, queue.length) }, async () => {
      while (queue.length) {
        const next = queue.shift();
        if (next) await next();
      }
    })
  );

  setBanner(
    skippedCount > 0
      ? `Uploaded ${sentCount} file(s) • Skipped ${skippedCount} duplicate(s).`
      : `Uploaded ${sentCount} file(s).`,
    false
  );
  setTimeout(() => setBanner(null), 3500);
  await selectChannel(state.activeChannel);
};

el('addAccountBtn').onclick = () => {
  el('accountModal').classList.add('hidden');
  const newAcc = { id: `acc_${Date.now()}`, name: 'New Account', phone: '+91', session: '' };
  state.accounts.push(newAcc);
  state.activeAccountId = newAcc.id;
  saveAccounts();
  connectAccount(newAcc);
};

function logoutCurrent() {
  el('accountModal').classList.add('hidden');
  state.accounts = state.accounts.filter((a) => a.id !== state.activeAccountId);
  if (!state.accounts.length) {
    state.accounts = [{ id: 'acc_1', name: 'Primary', phone: '', session: '' }];
  }
  state.activeAccountId = state.accounts[0].id;
  saveAccounts();
  connectAccount(state.accounts[0]);
}
el('logoutBtn').onclick = logoutCurrent;

document.querySelectorAll('.close-btn').forEach((b) => {
  b.onclick = () => el(b.dataset.close).classList.add('hidden');
});

el('viewerBackBtn').onclick = () => {
  if (activeMseCleanup) { activeMseCleanup(); activeMseCleanup = null; }
  if (state.zipSession && state.zipSession.idx >= 0) {
    state.zipSession.showList();
    return;
  }
  if (state.zipStack && state.zipStack.length > 0) {
    if (state.zipSession) {
      for (const u of state.zipSession.objectUrls.values()) URL.revokeObjectURL(u);
    }
    const parent = state.zipStack.pop();
    state.zipSession = parent;
    parent.showList();
    return;
  }
  if (state.zipSession) {
    for (const u of state.zipSession.objectUrls.values()) URL.revokeObjectURL(u);
    state.zipSession = null;
  }
  if (state.slideshowTimer) { clearInterval(state.slideshowTimer); state.slideshowTimer = null; }
  state.viewerIdx = -1;
  el('centerPlayBtn').classList.add('hidden');
  el('viewerBody').innerHTML = '';
  el('viewerModal').classList.add('hidden');
};
el('viewerSlideshowBtn').onclick = () => {
  if (state.slideshowTimer) {
    clearInterval(state.slideshowTimer);
    state.slideshowTimer = null;
    el('viewerSlideshowBtn').innerHTML = icons.slideshow;
    el('viewerSlideshowBtn').style.color = 'var(--text)';
    showViewerHud('Slideshow paused');
  } else {
    el('viewerSlideshowBtn').innerHTML = icons.pause(22);
    el('viewerSlideshowBtn').style.color = 'var(--primary)';
    showViewerHud('Slideshow started');
    state.slideshowTimer = setInterval(() => {
      if (state.zipSession && state.zipSession.idx >= 0) {
        const zs = state.zipSession;
        const len = zs.filteredEntries.length;
        if (len > 1) {
          let next = (zs.idx + 1) % len;
          for (let step = 1; step <= len; step++) {
            const cand = (zs.idx + step) % len;
            const fn = (zs.filteredEntries[cand]?.filename || '').toLowerCase();
            if (!isSupportedArchive(fn)) { next = cand; break; }
          }
          openZipEntryViewer(next);
        }
        return;
      }
      const list = getFilteredItems();
      const len = list.length;
      if (len > 1) {
        let next = (state.viewerIdx + 1) % len;
        for (let step = 1; step <= len; step++) {
          const cand = (state.viewerIdx + step) % len;
          if (!isSupportedArchive(list[cand]?.name) && list[cand]?.category !== 'text') {
            next = cand;
            break;
          }
        }
        openViewer(next);
      }
    }, 3500);
  }
};
el('viewerFavBtn').onclick = () => {
  const item = getFilteredItems()[state.viewerIdx];
  if (!item) return;
  const k = state.remoteMode ? item.id : item.key;
  if (state.favorites.has(k)) state.favorites.delete(k);
  else state.favorites.add(k);
  localStorage.setItem('cg_favs', JSON.stringify([...state.favorites]));
  el('viewerFavBtn').innerHTML = state.favorites.has(k)
    ? `<span style="color:var(--gold)">${icons.star(22)}</span>`
    : icons.starOutline(22);
  renderMedia();
};
el('prevMediaBtn').onclick = () => {
  if (state.zipSession && state.zipSession.idx >= 0) openZipEntryViewer(state.zipSession.idx - 1);
  else openViewer(state.viewerIdx - 1);
};
el('nextMediaBtn').onclick = () => {
  if (state.zipSession && state.zipSession.idx >= 0) openZipEntryViewer(state.zipSession.idx + 1);
  else openViewer(state.viewerIdx + 1);
};

let touchStartX = 0;
el('viewerStage').addEventListener('touchstart', (e) => { touchStartX = e.changedTouches[0].screenX; }, { passive: true });
el('viewerStage').addEventListener('touchend', (e) => {
  const dx = e.changedTouches[0].screenX - touchStartX;
  if (Math.abs(dx) > 60) {
    if (state.zipSession && state.zipSession.idx >= 0) {
      openZipEntryViewer(dx < 0 ? state.zipSession.idx + 1 : state.zipSession.idx - 1);
    } else {
      openViewer(dx < 0 ? state.viewerIdx + 1 : state.viewerIdx - 1);
    }
  }
}, { passive: true });

async function shareFilesWeb(filesToShare) {
  if (!filesToShare.length) return;
  if (navigator.share && navigator.canShare && navigator.canShare({ files: filesToShare })) {
    try {
      await navigator.share({ files: filesToShare, title: filesToShare.length === 1 ? filesToShare[0].name : `${filesToShare.length} files` });
      return;
    } catch (e) {
      if (e?.name === 'AbortError') return;
    }
  }
  for (const f of filesToShare) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f);
    a.download = f.name;
    a.click();
  }
  setBanner('Share sheet for files is supported on mobile browsers; downloaded instead.', false);
  setTimeout(() => setBanner(null), 2600);
}

el('shareSelectedBtn').onclick = async () => {
  const targets = getFilteredItems().filter((it) => state.selectedIds.has(state.remoteMode ? it.id : it.key));
  if (!targets.length) return;
  if (targets.every((t) => t.category === 'text')) {
    const text = targets.map((t) => t.text || t.name).join('\n\n');
    if (navigator.share) {
      try { await navigator.share({ text }); return; } catch (_) {}
    }
    await navigator.clipboard?.writeText(text).catch(() => {});
    setBanner('Text copied to clipboard.', false);
    setTimeout(() => setBanner(null), 2000);
    return;
  }
  setBanner(`Preparing ${targets.length} file(s) to share...`, true, 0);
  const files = [];
  for (let i = 0; i < targets.length; i++) {
    const it = targets[i];
    if (it.category === 'text') continue;
    setBanner(`Preparing ${i + 1}/${targets.length}: ${it.name}...`, true, ((i + 1) / targets.length) * 100);
    const url = await getDownloadUrl(it);
    if (!url) continue;
    const blob = await (await fetch(url)).blob();
    files.push(new File([blob], it.name, { type: blob.type || it.mime || 'application/octet-stream' }));
  }
  setBanner(null);
  await shareFilesWeb(files);
  state.selectedIds.clear();
  renderMedia();
};

el('viewerShareBtn').onclick = async () => {
  if (state.zipSession && state.zipSession.idx >= 0) {
    const f = state.zipSession.filteredEntries[state.zipSession.idx];
    const shortName = (f?.filename || 'file').split('/').pop();
    const href = el('viewerDownloadBtn').href;
    if (href) {
      const blob = await (await fetch(href)).blob();
      await shareFilesWeb([new File([blob], shortName, { type: blob.type || 'application/octet-stream' })]);
    }
    return;
  }
  const item = getFilteredItems()[state.viewerIdx];
  if (!item) return;
  const href = el('viewerDownloadBtn').href;
  let blob;
  if (href && href.startsWith('blob:')) {
    blob = await (await fetch(href)).blob();
  } else {
    setBanner(`Preparing ${item.name} to share...`, true, 0);
    const url = await getDownloadUrl(item);
    setBanner(null);
    if (!url) return;
    blob = await (await fetch(url)).blob();
  }
  await shareFilesWeb([new File([blob], item.name, { type: blob.type || item.mime || 'application/octet-stream' })]);
};

// Mount crisp SVG icons into static controls
el('channelCaret').innerHTML = icons.caret;
el('remoteBackBtn').innerHTML = icons.back;
el('searchToggleBtn').innerHTML = icons.search;
el('viewToggleBtn').innerHTML = icons.list;
el('zipTabBtn').innerHTML = icons.zip(22);
el('uploadBtn').innerHTML = icons.upload;
el('queueBtn').innerHTML = icons.queue;
el('refreshBtn').innerHTML = icons.refresh;
el('accountBtn').innerHTML = icons.account;
el('cancelSelectBtn').innerHTML = icons.close;
el('selectAllBtn').innerHTML = icons.selectAll;
el('zipSelectedBtn').innerHTML = `${icons.zip(18)} ZIP`;
el('shareSelectedBtn').innerHTML = icons.share;
el('forwardSelectedBtn').innerHTML = icons.forward;
el('deleteSelectedBtn').innerHTML = icons.trash;
el('viewerBackBtn').innerHTML = icons.back;
el('viewerSlideshowBtn').innerHTML = icons.slideshow;
el('viewerQualityBtn').innerHTML = icons.hq;
el('viewerDownloadBtn').innerHTML = icons.download;
el('viewerShareBtn').innerHTML = icons.share;
el('viewerForwardBtn').innerHTML = icons.forward;
el('viewerDeleteBtn').innerHTML = icons.trash;
el('chatAttachBtn').innerHTML = icons.upload;
el('chatSendBtn').innerHTML = icons.forward;
el('prevMediaBtn').innerHTML = icons.prev;
el('nextMediaBtn').innerHTML = icons.next;
el('videoRotateBtn').innerHTML = icons.rotate;
el('videoFullscreenBtn').innerHTML = icons.fullscreen;
document.querySelectorAll('.close-btn').forEach((b) => { b.innerHTML = icons.close; });

// Boot
if (!state.accounts.length) {
  state.accounts = [{ id: 'acc_1', name: 'Primary', phone: '', session: '' }];
  state.activeAccountId = 'acc_1';
  saveAccounts();
}
const active = state.accounts.find((a) => a.id === state.activeAccountId) || state.accounts[0];
state.activeAccountId = active.id;
connectAccount(active);
