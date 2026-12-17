const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const JSZip = require('jszip');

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
  slideshowTimer: null,
  relayTimer: null,
};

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

function iconFor(cat) {
  if (cat === 'photos') return '🖼️';
  if (cat === 'videos') return '🎬';
  if (cat === 'archives') return '🗜️';
  return '📄';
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
  if (!msg || !msg.media) return null;
  const dateMs = (msg.date || 0) * 1000;
  if (msg.media instanceof Api.MessageMediaPhoto && msg.media.photo) {
    const sizes = msg.media.photo.sizes || [];
    const largest = sizes.reduce((b, s) => ((s.size || 0) > (b?.size || 0) ? s : b), null);
    return {
      key: `${msg.chatId}:${msg.id}`,
      msgId: msg.id,
      chatId: Number(msg.chatId?.valueOf?.() ?? msg.chatId),
      name: `photo_${msg.id}.jpg`,
      mime: 'image/jpeg',
      size: largest?.size || 0,
      dateMs,
      category: 'photos',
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
      mime,
      size,
      dateMs,
      category: classify(name, mime, msg.media),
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

async function uploadThumbToSupabase(phone, item, buf) {
  try {
    const cleanPhone = phone.replace(/\D/g, '');
    const objPath = `${cleanPhone}/${item.chatId}/${item.msgId}_thumb.jpg`;
    const upRes = await fetch(`${SUPABASE_URL}/storage/v1/object/media/${objPath}`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'image/jpeg',
        'x-upsert': 'true',
      },
      body: new Blob([buf], { type: 'image/jpeg' }),
    });
    if (upRes.ok) {
      const pubUrl = `${SUPABASE_URL}/storage/v1/object/public/media/${objPath}`;
      await sbFetch(`/rest/v1/media_items?id=eq.${encodeURIComponent(`${phone}:${item.chatId}:${item.msgId}`)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ thumb_url: pubUrl }),
      }).catch(() => {});
      return pubUrl;
    }
  } catch {}
  return null;
}

let isRelaying = false;
function startRelayPoller(phone, name) {
  if (state.relayTimer) clearInterval(state.relayTimer);
  let tick = 0;
  state.relayTimer = setInterval(async () => {
    if (isRelaying || !state.client) return;
    isRelaying = true;
    try {
      if (tick % 8 === 0) await syncDeviceToSupabase(phone, name);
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
              // Upload first 12 thumbnails right away so remote gallery loads fast
              for (const it of fresh.slice(0, 12)) {
                try {
                  const tBuf = await downloadThumbBuffer(it);
                  if (tBuf && tBuf.length) await uploadThumbToSupabase(phone, it, tBuf);
                } catch {}
              }
            }
            await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(req.id)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ status: 'ready' }),
            });
            continue;
          }
          const msgs = await state.client.getMessages(entity, { ids: [req.message_id] });
          const msg = msgs?.[0];
          const parsed = parseMessage(msg);
          if (!parsed) {
            await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(req.id)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ status: 'error' }),
            });
            continue;
          }
          const buf = req.kind === 'thumb'
            ? await downloadThumbBuffer(parsed)
            : await state.client.downloadMedia(msg);
          if (!buf || !buf.length) {
            await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(req.id)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ status: 'error' }),
            });
            continue;
          }
          const blob = new Blob([buf], { type: req.kind === 'thumb' ? 'image/jpeg' : parsed.mime });
          const cleanPhone = phone.replace(/\D/g, '');
          const ext = req.kind === 'thumb' ? 'jpg' : parsed.name.split('.').pop() || 'bin';
          const objPath = `${cleanPhone}/${req.chat_id}/${req.message_id}_${req.kind}.${ext}`;
          const upRes = await fetch(`${SUPABASE_URL}/storage/v1/object/media/${objPath}`, {
            method: 'POST',
            headers: {
              apikey: SUPABASE_KEY,
              Authorization: `Bearer ${SUPABASE_KEY}`,
              'Content-Type': blob.type,
              'x-upsert': 'true',
            },
            body: blob,
          });
          if (upRes.ok) {
            const pubUrl = `${SUPABASE_URL}/storage/v1/object/public/media/${objPath}`;
            await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(req.id)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ status: 'ready', storage_url: pubUrl }),
            });
            const col = req.kind === 'thumb' ? 'thumb_url' : 'file_url';
            await sbFetch(`/rest/v1/media_items?id=eq.${encodeURIComponent(`${phone}:${req.chat_id}:${req.message_id}`)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ [col]: pubUrl }),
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
  }, 4000);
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
  if (account.phone) el('phoneInput').value = account.phone;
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
    list.push({ id, title: d.title || 'Untitled', entity: d.inputEntity });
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

async function selectChannel(ch) {
  state.activeChannel = ch;
  state.items = [];
  state.oldestMsgId = 0;
  state.hasMore = true;
  state.selectedIds.clear();
  el('channelTitle').textContent = ch.title;
  await loadMoreHistory();
}

async function loadMoreHistory() {
  if (!state.activeChannel || !state.hasMore) return;
  el('statusBanner').textContent = 'Loading media...';
  el('statusBanner').classList.remove('hidden');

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
  }
  return null;
}

async function loadThumb(item) {
  if (state.thumbUrls.has(item.key)) return;
  try {
    const buf = await downloadThumbBuffer(item);
    if (buf && buf.length) {
      if (state.me?.phone) {
        uploadThumbToSupabase(state.me.phone, item, buf);
      }
      const url = URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' }));
      state.thumbUrls.set(item.key, url);
      const tile = document.querySelector(`[data-tile-key="${CSS.escape(item.key)}"]`);
      if (tile) {
        if (tile.classList.contains('list-tile')) {
          const box = tile.querySelector('.list-thumb');
          if (box) box.innerHTML = `<img src="${url}" loading="lazy" />`;
        } else {
          const existingImg = tile.querySelector('img');
          if (existingImg) {
            existingImg.src = url;
          } else {
            tile.innerHTML = `
              <img src="${url}" loading="lazy" />
              ${item.category === 'videos' ? '<div class="tile-play">▶</div>' : ''}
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
      state.category === 'all' ||
      (state.category === 'favorites' ? state.favorites.has(k) : item.category === state.category);
    const qOk = !state.search || item.name.toLowerCase().includes(state.search.toLowerCase());
    return catOk && qOk;
  });
}

function updateTabCounts() {
  const src = getCurrentList();
  const keyOf = (x) => (state.remoteMode ? x.id : x.key);
  const counts = {
    all: src.length,
    photos: src.filter((x) => x.category === 'photos').length,
    videos: src.filter((x) => x.category === 'videos').length,
    archives: src.filter((x) => x.category === 'archives').length,
    files: src.filter((x) => x.category === 'files').length,
    favorites: src.filter((x) => state.favorites.has(keyOf(x))).length,
  };
  const labels = { all: 'All', photos: 'Photos', videos: 'Videos', archives: 'Zip', files: 'Files', favorites: '★ Fav' };
  document.querySelectorAll('#tabs .tab').forEach((btn) => {
    const cat = btn.dataset.cat;
    btn.textContent = `${labels[cat]} (${counts[cat] || 0})`;
    btn.classList.toggle('active', state.category === cat);
  });
}

function renderMedia() {
  updateTabCounts();
  const container = el('mediaContainer');
  const banner = el('statusBanner');
  const filtered = getFilteredItems();

  const selMode = state.selectedIds.size > 0;
  el('normalTopbar').classList.toggle('hidden', selMode);
  el('selectionTopbar').classList.toggle('hidden', !selMode);
  el('selectCountLabel').textContent = `${state.selectedIds.size} selected`;

  container.className = state.isListView ? 'list-view' : 'grid-view';
  container.innerHTML = '';

  if (!filtered.length) {
    banner.textContent = 'No media items in this view.';
    banner.classList.remove('hidden');
    return;
  }
  banner.classList.add('hidden');

  filtered.forEach((item, idx) => {
    const k = state.remoteMode ? item.id : item.key;
    const thumb = state.remoteMode ? item.thumb_url : state.thumbUrls.get(k);
    const isSel = state.selectedIds.has(k);

    const div = document.createElement('div');
    div.dataset.tileKey = k;
    if (state.isListView) {
      div.className = `list-tile ${isSel ? 'selected' : ''}`;
      div.innerHTML = `
        <div class="list-thumb">
          ${thumb ? `<img data-key="${k}" src="${thumb}" loading="lazy" />` : iconFor(item.category)}
        </div>
        <div class="list-info">
          <div class="list-title">${escapeHtml(item.name)}</div>
          <div class="list-sub">${item.category.toUpperCase()} • ${formatBytes(item.size)}</div>
        </div>
      `;
    } else {
      div.className = `grid-tile ${isSel ? 'selected' : ''}`;
      div.innerHTML = `
        ${thumb ? `<img data-key="${k}" src="${thumb}" loading="lazy" />` : `<div style="font-size:26px">${iconFor(item.category)}</div><div class="tile-name">${escapeHtml(item.name)}</div>`}
        ${item.category === 'videos' ? '<div class="tile-play">▶</div>' : ''}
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
}

// ---------------- Viewer & ZIP ----------------
async function getDownloadUrl(item) {
  if (state.remoteMode) {
    if (item.file_url) return item.file_url;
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
      await new Promise((r) => setTimeout(r, 2000));
      const rows = await sbFetch(`/rest/v1/file_requests?id=eq.${encodeURIComponent(reqId)}&select=*`);
      const row = rows?.[0];
      if (row?.status === 'ready' && row.storage_url) {
        item.file_url = row.storage_url;
        return row.storage_url;
      }
      if (row?.status === 'error') return null;
    }
    return null;
  }

  const buf = await state.client.downloadMedia(item.msg);
  return URL.createObjectURL(new Blob([buf], { type: item.mime }));
}

async function openViewer(idx) {
  const filtered = getFilteredItems();
  if (idx < 0 || idx >= filtered.length) return;
  state.viewerIdx = idx;
  const item = filtered[idx];
  const k = state.remoteMode ? item.id : item.key;

  el('viewerModal').classList.remove('hidden');
  el('viewerTitle').textContent = item.name;
  el('viewerSub').textContent = `${idx + 1} / ${filtered.length} • ${formatBytes(item.size)}`;
  el('viewerFavBtn').textContent = state.favorites.has(k) ? '★' : '☆';
  el('viewerBody').innerHTML = '<div style="color:#ccc">Loading...</div>';

  const url = await getDownloadUrl(item);
  if (state.viewerIdx !== idx) return;

  if (!url) {
    el('viewerBody').innerHTML = '<div style="color:#f66">Could not load media (remote device offline).</div>';
    return;
  }

  el('viewerDownloadBtn').href = url;
  el('viewerDownloadBtn').download = item.name;

  if (item.category === 'photos') {
    el('viewerBody').innerHTML = `<img src="${url}" alt="${escapeHtml(item.name)}" />`;
  } else if (item.category === 'videos') {
    el('viewerBody').innerHTML = `<video id="activeVideo" src="${url}" controls autoplay playsinline></video>`;
  } else {
    el('viewerBody').innerHTML = `
      <div style="text-align:center;padding:24px">
        <div style="font-size:52px">${iconFor(item.category)}</div>
        <div style="margin:12px 0;font-weight:600">${escapeHtml(item.name)}</div>
        <a href="${url}" download="${escapeHtml(item.name)}" style="color:#3390ec;font-weight:600">Download (${formatBytes(item.size)})</a>
      </div>
    `;
  }
}

async function exportZip(targets) {
  if (!targets.length) return;
  const zip = new JSZip();
  el('statusBanner').textContent = `Packing ${targets.length} files into ZIP...`;
  el('statusBanner').classList.remove('hidden');

  for (let i = 0; i < targets.length; i++) {
    const it = targets[i];
    el('statusBanner').textContent = `Packing ${i + 1}/${targets.length}: ${it.name}`;
    try {
      if (state.remoteMode) {
        const url = await getDownloadUrl(it);
        if (url) {
          const blob = await (await fetch(url)).blob();
          zip.file(it.name, blob);
        }
      } else {
        const buf = await state.client.downloadMedia(it.msg);
        zip.file(it.name, buf);
      }
    } catch {}
  }

  const outBlob = await zip.generateAsync({ type: 'blob' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(outBlob);
  a.download = `${state.activeChannel?.title || 'Collective'}_${state.category}.zip`;
  a.click();
  state.selectedIds.clear();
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
  renderMedia();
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
el('zipTabBtn').onclick = () => exportZip(getFilteredItems());

document.querySelectorAll('#tabs .tab').forEach((btn) => {
  btn.onclick = () => {
    state.category = btn.dataset.cat;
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
        div.textContent = c.title;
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
      const div = document.createElement('div');
      div.className = 'modal-item';
      div.innerHTML = `<div><strong>📱 ${escapeHtml(d.name)}</strong><div style="font-size:12px;color:#9aa3b2">${escapeHtml(d.phone)}</div></div><span>›</span>`;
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
  state.remoteChannels = await sbFetch(`/rest/v1/channels?phone=eq.${encodeURIComponent(device.phone)}&select=*&order=title.asc`);
  if (state.remoteChannels.length) await selectRemoteChannel(state.remoteChannels[0]);
}

async function selectRemoteChannel(ch) {
  state.remoteChannel = ch;
  el('channelTitle').textContent = `${ch.title} • ${state.remoteDevice.name}`;
  el('statusBanner').textContent = 'Loading remote channel...';
  el('statusBanner').classList.remove('hidden');
  state.remoteItems = await sbFetch(
    `/rest/v1/media_items?phone=eq.${encodeURIComponent(ch.phone)}&chat_id=eq.${ch.chat_id}&select=*&order=message_id.desc&limit=500`
  );
  if (!state.remoteItems.length) {
    el('statusBanner').textContent = `Syncing "${ch.title}" from ${state.remoteDevice.name}...`;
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
  el('channelTitle').textContent = state.activeChannel?.title || 'Select Channel';
  renderMedia();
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
    state.accounts = [{ id: 'acc_1', name: 'Primary', phone: '+917678511710', session: '' }];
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
  if (state.slideshowTimer) { clearInterval(state.slideshowTimer); state.slideshowTimer = null; }
  state.viewerIdx = -1;
  el('viewerBody').innerHTML = '';
  el('viewerModal').classList.add('hidden');
};
el('viewerSlideshowBtn').onclick = () => {
  if (state.slideshowTimer) {
    clearInterval(state.slideshowTimer);
    state.slideshowTimer = null;
    el('viewerSlideshowBtn').textContent = '▶';
  } else {
    el('viewerSlideshowBtn').textContent = '⏸';
    state.slideshowTimer = setInterval(() => {
      const len = getFilteredItems().length;
      if (len) openViewer((state.viewerIdx + 1) % len);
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
  el('viewerFavBtn').textContent = state.favorites.has(k) ? '★' : '☆';
  renderMedia();
};
el('prevMediaBtn').onclick = () => openViewer(state.viewerIdx - 1);
el('nextMediaBtn').onclick = () => openViewer(state.viewerIdx + 1);

let touchStartX = 0;
el('viewerStage').addEventListener('touchstart', (e) => { touchStartX = e.changedTouches[0].screenX; }, { passive: true });
el('viewerStage').addEventListener('touchend', (e) => {
  const dx = e.changedTouches[0].screenX - touchStartX;
  if (Math.abs(dx) > 60) openViewer(dx < 0 ? state.viewerIdx + 1 : state.viewerIdx - 1);
}, { passive: true });

// Boot
if (!state.accounts.length) {
  state.accounts = [{ id: 'acc_1', name: 'Primary', phone: '+917678511710', session: '' }];
  state.activeAccountId = 'acc_1';
  saveAccounts();
}
const active = state.accounts.find((a) => a.id === state.activeAccountId) || state.accounts[0];
state.activeAccountId = active.id;
connectAccount(active);
