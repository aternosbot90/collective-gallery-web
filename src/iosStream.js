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
  const trackQueues = new Map();
  let readyFired = false;
  let allAppended = false;

  const pumpSb = (entry) => {
    if (aborted || entry.busy || !entry.queue.length || ms.readyState !== 'open') return;
    if (entry.sb.updating) return;
    entry.busy = true;
    const seg = entry.queue[0];
    try {
      entry.sb.appendBuffer(seg);
      entry.queue.shift();
    } catch (err) {
      entry.busy = false;
      if (err?.name === 'QuotaExceededError' && videoEl.currentTime > 20) {
        try {
          entry.busy = true;
          entry.sb.remove(0, videoEl.currentTime - 15);
          return;
        } catch (_) {
          entry.busy = false;
        }
      }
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
        mp4.setSegmentOptions(t.id, entry, { nbSamples: 45 });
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

  const appendBlock = async (blockIdx) => {
    const u8 = await fetchStreamBlock(item, blockIdx);
    if (aborted || !u8 || !u8.byteLength) return false;
    const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    ab.fileStart = blockIdx * blockSize;
    mp4.appendBuffer(ab);
    return true;
  };

  ms.addEventListener('sourceopen', async () => {
    try {
      const totalBlocks = item.size > 0 ? Math.ceil(item.size / blockSize) : 1000;
      const fetchedEndBlocks = new Set();

      // Fetch block 0 first (ftyp + moov if faststart)
      if (!(await appendBlock(0))) {
        if (!aborted) onFallback();
        return;
      }

      // If moov atom wasn't in block 0, probe the end of the file (last 2 blocks) so non-faststart MP4s still stream!
      if (!readyFired && totalBlocks > 1) {
        const tailStart = Math.max(1, totalBlocks - 2);
        for (let tb = tailStart; tb < totalBlocks; tb++) {
          if (aborted) return;
          fetchedEndBlocks.add(tb);
          await appendBlock(tb);
        }
      }

      if (!readyFired && totalBlocks > 2) {
        // Still no moov found in head or tail -> try block 1 before giving up
        await appendBlock(1);
      }

      if (!readyFired) {
        if (!aborted) onFallback();
        return;
      }

      // Now stream remaining blocks sequentially with 2-block parallel prefetch
      for (let b = 1; b < totalBlocks; b++) {
        if (aborted) return;
        if (fetchedEndBlocks.has(b)) continue;
        for (let p = 1; p <= 2; p++) {
          if (b + p < totalBlocks && !fetchedEndBlocks.has(b + p)) {
            fetchStreamBlock(item, b + p).catch(() => {});
          }
        }
        // Throttle buffer if way ahead of playback (> 25s buffered)
        while (!aborted && videoEl.buffered.length > 0) {
          const bufEnd = videoEl.buffered.end(videoEl.buffered.length - 1);
          if (bufEnd - videoEl.currentTime < 25) break;
          await new Promise((r) => setTimeout(r, 400));
        }
        if (aborted) return;
        const ok = await appendBlock(b);
        if (!ok) break;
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
