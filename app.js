'use strict';

const SUPABASE_URL = 'https://ucjqtcapsubhcnynhljy.supabase.co';
const SUPABASE_KEY = 'sb_publishable_lkk7SJehTB3PlW8BMQ7UKQ_hmA-RF53';

const state = {
  devices: [],
  activeDevice: null,
  channels: [],
  activeChannel: null,
  items: [],
  category: 'all',
  search: '',
  isListView: false,
  favorites: new Set(JSON.parse(localStorage.getItem('cg_favs') || '[]')),
  viewerIdx: -1,
  slideshowTimer: null,
};

const el = (id) => document.getElementById(id);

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
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function getFilteredItems() {
  return state.items.filter((item) => {
    const catOk =
      state.category === 'all' ||
      (state.category === 'favorites' ? state.favorites.has(item.id) : item.category === state.category);
    const qOk = !state.search || item.name.toLowerCase().includes(state.search.toLowerCase());
    return catOk && qOk;
  });
}

function updateTabCounts() {
  const counts = {
    all: state.items.length,
    photos: state.items.filter((x) => x.category === 'photos').length,
    videos: state.items.filter((x) => x.category === 'videos').length,
    archives: state.items.filter((x) => x.category === 'archives').length,
    files: state.items.filter((x) => x.category === 'files').length,
    favorites: state.items.filter((x) => state.favorites.has(x.id)).length,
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

  container.className = state.isListView ? 'list-view' : 'grid-view';
  container.innerHTML = '';

  if (!state.activeDevice) {
    banner.textContent = 'No registered Android devices found yet.';
    banner.classList.remove('hidden');
    return;
  }
  if (!filtered.length) {
    banner.textContent = 'No media items in this view.';
    banner.classList.remove('hidden');
    return;
  }
  banner.classList.add('hidden');

  filtered.forEach((item, idx) => {
    const div = document.createElement('div');
    if (state.isListView) {
      div.className = 'list-tile';
      div.innerHTML = `
        <div class="list-thumb">
          ${item.thumb_url ? `<img src="${item.thumb_url}" loading="lazy" />` : iconFor(item.category)}
        </div>
        <div class="list-info">
          <div class="list-title">${escapeHtml(item.name)}</div>
          <div class="list-sub">${item.category.toUpperCase()} • ${formatBytes(item.size)}</div>
        </div>
      `;
    } else {
      div.className = 'grid-tile';
      div.innerHTML = `
        ${item.thumb_url ? `<img src="${item.thumb_url}" loading="lazy" />` : `<div style="font-size:26px">${iconFor(item.category)}</div><div class="tile-name">${escapeHtml(item.name)}</div>`}
        ${item.category === 'videos' ? '<div class="tile-play">▶</div>' : ''}
        ${item.size && item.category !== 'photos' ? `<div class="tile-badge">${formatBytes(item.size)}</div>` : ''}
      `;
    }
    div.onclick = () => openViewer(idx);
    container.appendChild(div);
  });
}

function iconFor(cat) {
  if (cat === 'photos') return '🖼️';
  if (cat === 'videos') return '🎬';
  if (cat === 'archives') return '🗜️';
  return '📄';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function loadDevices() {
  el('statusBanner').textContent = 'Loading devices...';
  el('statusBanner').classList.remove('hidden');
  state.devices = await sbFetch('/rest/v1/devices?select=*&order=last_seen.desc');
  if (state.devices.length && !state.activeDevice) {
    await selectDevice(state.devices[0]);
  } else {
    renderMedia();
  }
}

async function selectDevice(device) {
  state.activeDevice = device;
  state.channels = await sbFetch(`/rest/v1/channels?phone=eq.${encodeURIComponent(device.phone)}&select=*&order=title.asc`);
  const preferred = state.channels.find((c) => c.title.toLowerCase() === 'collective_contribute') || state.channels[0] || null;
  if (preferred) {
    await selectChannel(preferred);
  } else {
    state.activeChannel = null;
    state.items = [];
    el('channelTitle').textContent = `${device.name} (no channels)`;
    renderMedia();
  }
}

async function selectChannel(ch) {
  state.activeChannel = ch;
  el('channelTitle').textContent = `${ch.title} • ${state.activeDevice.name}`;
  state.items = await sbFetch(
    `/rest/v1/media_items?phone=eq.${encodeURIComponent(ch.phone)}&chat_id=eq.${ch.chat_id}&select=*&order=message_id.desc&limit=500`
  );
  renderMedia();
}

async function requestRemoteFile(item) {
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
    if (row && row.status === 'ready' && row.storage_url) {
      item.file_url = row.storage_url;
      return row.storage_url;
    }
    if (row && row.status === 'error') return null;
  }
  return null;
}

async function openViewer(idx) {
  const filtered = getFilteredItems();
  if (idx < 0 || idx >= filtered.length) return;
  state.viewerIdx = idx;
  const item = filtered[idx];

  el('viewerModal').classList.remove('hidden');
  el('viewerTitle').textContent = item.name;
  el('viewerSub').textContent = `${idx + 1} / ${filtered.length} • ${formatBytes(item.size)}`;
  el('viewerFavBtn').textContent = state.favorites.has(item.id) ? '★' : '☆';
  el('viewerBody').innerHTML = '<div style="color:#ccc">Loading from cloud / device...</div>';

  const url = await requestRemoteFile(item);
  if (state.viewerIdx !== idx) return;

  if (!url) {
    el('viewerBody').innerHTML = '<div style="color:#f66">Device is offline or timed out.</div>';
    return;
  }

  el('viewerDownloadBtn').href = url;
  el('viewerDownloadBtn').download = item.name;

  if (item.category === 'photos') {
    el('viewerBody').innerHTML = `<img src="${url}" alt="${escapeHtml(item.name)}" />`;
  } else if (item.category === 'videos') {
    el('viewerBody').innerHTML = `
      <video id="activeVideo" src="${url}" controls autoplay playsinline></video>
    `;
  } else {
    el('viewerBody').innerHTML = `
      <div style="text-align:center;padding:24px">
        <div style="font-size:52px">${iconFor(item.category)}</div>
        <div style="margin:12px 0;font-weight:600">${escapeHtml(item.name)}</div>
        <a href="${url}" download="${escapeHtml(item.name)}" style="color:#3390ec;font-weight:600">Download File (${formatBytes(item.size)})</a>
      </div>
    `;
  }
}

function closeViewer() {
  stopSlideshow();
  state.viewerIdx = -1;
  el('viewerBody').innerHTML = '';
  el('viewerModal').classList.add('hidden');
}

function stopSlideshow() {
  if (state.slideshowTimer) {
    clearInterval(state.slideshowTimer);
    state.slideshowTimer = null;
  }
  el('viewerSlideshowBtn').textContent = '▶';
}

function toggleSlideshow() {
  if (state.slideshowTimer) {
    stopSlideshow();
    return;
  }
  el('viewerSlideshowBtn').textContent = '⏸';
  state.slideshowTimer = setInterval(() => {
    const filtered = getFilteredItems();
    if (!filtered.length) return;
    const next = (state.viewerIdx + 1) % filtered.length;
    openViewer(next);
  }, 3500);
}

// Wire UI events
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
  if (state.activeChannel) selectChannel(state.activeChannel);
  else loadDevices();
};

document.querySelectorAll('#tabs .tab').forEach((btn) => {
  btn.onclick = () => {
    state.category = btn.dataset.cat;
    renderMedia();
  };
});

el('deviceBtn').onclick = async () => {
  await loadDevices();
  const list = el('deviceList');
  list.innerHTML = '';
  state.devices.forEach((d) => {
    const item = document.createElement('div');
    item.className = `modal-item ${state.activeDevice?.phone === d.phone ? 'active' : ''}`;
    item.innerHTML = `<div><strong>${escapeHtml(d.name)}</strong><div style="font-size:12px;color:#9aa3b2">${escapeHtml(d.phone)}</div></div><span>›</span>`;
    item.onclick = async () => {
      el('deviceModal').classList.add('hidden');
      await selectDevice(d);
    };
    list.appendChild(item);
  });
  el('deviceModal').classList.remove('hidden');
};

el('channelBtn').onclick = () => {
  const renderChList = (q = '') => {
    const list = el('channelList');
    list.innerHTML = '';
    state.channels
      .filter((c) => !q || c.title.toLowerCase().includes(q.toLowerCase()))
      .forEach((c) => {
        const item = document.createElement('div');
        item.className = `modal-item ${state.activeChannel?.id === c.id ? 'active' : ''}`;
        item.textContent = c.title;
        item.onclick = async () => {
          el('channelModal').classList.add('hidden');
          await selectChannel(c);
        };
        list.appendChild(item);
      });
  };
  el('channelSearchInput').value = '';
  el('channelSearchInput').oninput = (e) => renderChList(e.target.value);
  renderChList();
  el('channelModal').classList.remove('hidden');
};

document.querySelectorAll('.close-btn').forEach((b) => {
  b.onclick = () => el(b.dataset.close).classList.add('hidden');
});

el('viewerBackBtn').onclick = closeViewer;
el('viewerSlideshowBtn').onclick = toggleSlideshow;
el('viewerFavBtn').onclick = () => {
  const filtered = getFilteredItems();
  const item = filtered[state.viewerIdx];
  if (!item) return;
  if (state.favorites.has(item.id)) state.favorites.delete(item.id);
  else state.favorites.add(item.id);
  localStorage.setItem('cg_favs', JSON.stringify([...state.favorites]));
  el('viewerFavBtn').textContent = state.favorites.has(item.id) ? '★' : '☆';
  renderMedia();
};
el('prevMediaBtn').onclick = () => openViewer(state.viewerIdx - 1);
el('nextMediaBtn').onclick = () => openViewer(state.viewerIdx + 1);

// Touch swipe left/right in viewer
let touchStartX = 0;
el('viewerStage').addEventListener('touchstart', (e) => {
  touchStartX = e.changedTouches[0].screenX;
}, { passive: true });
el('viewerStage').addEventListener('touchend', (e) => {
  const dx = e.changedTouches[0].screenX - touchStartX;
  if (Math.abs(dx) > 60) {
    if (dx < 0) openViewer(state.viewerIdx + 1);
    else openViewer(state.viewerIdx - 1);
  }
}, { passive: true });

loadDevices().catch((err) => {
  el('statusBanner').textContent = `Error: ${err.message}`;
});
