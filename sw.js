self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith('/tg-stream/')) return;
  event.respondWith(handleStreamRequest(event, url));
});

async function fetchRangeFromClient(event, key, start, end) {
  let client = event.clientId ? await self.clients.get(event.clientId) : null;
  if (!client) {
    const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    client = allClients[0];
  }
  if (!client) throw new Error('No active window');

  return await new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => reject(new Error('Timeout')), 25000);
    channel.port1.onmessage = (e) => {
      clearTimeout(timer);
      if (e.data && e.data.error) reject(new Error(e.data.error));
      else resolve(e.data.buffer);
    };
    client.postMessage(
      { type: 'TG_STREAM_RANGE', key, start, end },
      [channel.port2]
    );
  });
}

async function handleStreamRequest(event, url) {
  try {
    const request = event.request;
    const key = decodeURIComponent(url.pathname.replace('/tg-stream/', ''));
    const totalSize = Number(url.searchParams.get('size') || 0);
    const mime = url.searchParams.get('mime') || 'video/mp4';

    const rangeHeader = request.headers.get('range');
    if (!rangeHeader) {
      let pos = 0;
      let cancelled = false;
      const stream = new ReadableStream({
        async pull(controller) {
          if (cancelled || (totalSize > 0 && pos >= totalSize)) {
            controller.close();
            return;
          }
          const chunkEnd = totalSize > 0
            ? Math.min(totalSize - 1, pos + 1024 * 1024 - 1)
            : pos + 1024 * 1024 - 1;
          const buf = await fetchRangeFromClient(event, key, pos, chunkEnd);
          const u8 = new Uint8Array(buf);
          if (!u8.byteLength) {
            controller.close();
            return;
          }
          pos += u8.byteLength;
          controller.enqueue(u8);
        },
        cancel() {
          cancelled = true;
        },
      });
      const headers = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
      };
      if (totalSize > 0) headers['Content-Length'] = String(totalSize);
      return new Response(stream, { status: 200, headers });
    }

    let start = 0;
    let end = totalSize > 0 ? Math.min(totalSize - 1, 1024 * 1024 - 1) : 1024 * 1024 - 1;
    const m = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
    if (m) {
      start = Number(m[1]);
      if (m[2]) {
        end = Math.min(Number(m[2]), start + 2 * 1024 * 1024 - 1);
      } else {
        end = totalSize > 0 ? Math.min(totalSize - 1, start + 1024 * 1024 - 1) : start + 1024 * 1024 - 1;
      }
    }
    if (totalSize > 0 && end >= totalSize) end = totalSize - 1;
    if (totalSize > 0 && start >= totalSize) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${totalSize}` } });
    }

    const buf = await fetchRangeFromClient(event, key, start, end);
    const u8 = new Uint8Array(buf);
    const actualEnd = start + u8.byteLength - 1;
    const headers = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(u8.byteLength),
      'Content-Range': `bytes ${start}-${actualEnd}/${totalSize > 0 ? totalSize : '*'}`,
    };
    return new Response(u8, { status: 206, headers });
  } catch (err) {
    return new Response(err.message || 'Stream error', { status: 500 });
  }
}
