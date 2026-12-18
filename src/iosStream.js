const MP4Box = require('mp4box');

function canUseMseStreaming() {
  return !!(window.ManagedMediaSource || window.MediaSource);
}

async function streamMp4WithMse(videoEl, item, fetchStreamBlock, blockSize, onReadyPlay, onFallback) {
  const MSE = window.ManagedMediaSource || window.MediaSource;
  if (!MSE) {
    onFallback();
    return () => {};
  }

  let aborted = false;
  const ms = new MSE();
  if (window.ManagedMediaSource && ms instanceof window.ManagedMediaSource) {
    videoEl.disableRemotePlayback = true;
  }
  const objUrl = URL.createObjectURL(ms);
  videoEl.src = objUrl;

  const mp4 = MP4Box.createFile();
  const trackQueues = new Map(); // sb -> { sb, queue: ArrayBuffer[], busy: false }
  let readyFired = false;
  let allAppended = false;

  const pumpSb = (entry) => {
    if (aborted || entry.busy || !entry.queue.length || ms.readyState !== 'open') return;
    if (entry.sb.updating) return;
    entry.busy = true;
    try {
      const seg = entry.queue.shift();
      entry.sb.appendBuffer(seg);
    } catch (_) {
      entry.busy = false;
      onFallback();
    }
  };

  const maybeEndStream = () => {
    if (!allAppended || ms.readyState !== 'open') return;
    for (const entry of trackQueues.values()) {
      if (entry.busy || entry.queue.length || entry.sb.updating) return;
    }
    try { ms.endOfStream(); } catch (_) {}
  };

  mp4.onError = () => {
    if (!aborted) onFallback();
  };

  mp4.onReady = (info) => {
    if (aborted || ms.readyState !== 'open') return;
    readyFired = true;
    try {
      const tracks = info.tracks.filter((t) => t.type === 'video' || t.type === 'audio');
      if (!tracks.length) {
        onFallback();
        return;
      }
      for (const t of tracks) {
        const mime = `${t.type === 'video' ? 'video/mp4' : 'audio/mp4'}; codecs="${t.codec}"`;
        if (!MSE.isTypeSupported(mime)) continue;
        const sb = ms.addSourceBuffer(mime);
        const entry = { sb, queue: [], busy: false };
        trackQueues.set(t.id, entry);
        sb.addEventListener('updateend', () => {
          entry.busy = false;
          pumpSb(entry);
          maybeEndStream();
        });
        mp4.setSegmentOptions(t.id, entry, { nbSamples: 60 });
      }
      if (!trackQueues.size) {
        onFallback();
        return;
      }
      const initSegs = mp4.initializeSegmentation();
      for (const seg of initSegs) {
        const entry = seg.user;
        entry.queue.push(seg.buffer);
        pumpSb(entry);
      }
      mp4.start();
      onReadyPlay();
    } catch (_) {
      onFallback();
    }
  };

  mp4.onSegment = (id, entry, buffer) => {
    if (aborted) return;
    entry.queue.push(buffer);
    pumpSb(entry);
  };

  ms.addEventListener('sourceopen', async () => {
    try {
      const totalBlocks = item.size > 0 ? Math.ceil(item.size / blockSize) : 1000;
      for (let b = 0; b < totalBlocks; b++) {
        if (aborted) return;
        if (b + 1 < totalBlocks) fetchStreamBlock(item, b + 1).catch(() => {});
        const u8 = await fetchStreamBlock(item, b);
        if (aborted) return;
        if (!u8 || !u8.byteLength) break;
        const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
        ab.fileStart = b * blockSize;
        mp4.appendBuffer(ab);
        if (b >= 2 && !readyFired) {
          // Non-faststart MP4 (moov atom at end): fall back to full download
          aborted = true;
          onFallback();
          return;
        }
      }
      allAppended = true;
      mp4.flush();
      maybeEndStream();
    } catch (_) {
      if (!aborted) onFallback();
    }
  }, { once: true });

  return () => {
    aborted = true;
    URL.revokeObjectURL(objUrl);
  };
}

module.exports = { canUseMseStreaming, streamMp4WithMse };
