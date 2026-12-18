const { BlobReader, BlobWriter, ZipReader } = require('@zip.js/zip.js');
const { createExtractorFromData } = require('node-unrar-js');
const SevenZip = require('7z-wasm');

let unrarWasmPromise = null;
async function getUnrarWasm() {
  if (!unrarWasmPromise) {
    unrarWasmPromise = fetch('/unrar.wasm').then((r) => {
      if (!r.ok) throw new Error('Failed to load unrar.wasm');
      return r.arrayBuffer();
    });
  }
  return unrarWasmPromise;
}

function isSupportedArchive(name) {
  const lower = String(name || '').toLowerCase();
  return (
    lower.endsWith('.zip') ||
    lower.endsWith('.rar') ||
    lower.endsWith('.7z') ||
    lower.endsWith('.tar') ||
    lower.endsWith('.tar.gz') ||
    lower.endsWith('.tgz') ||
    lower.endsWith('.tar.bz2') ||
    lower.endsWith('.tbz2') ||
    lower.endsWith('.tar.xz') ||
    lower.endsWith('.txz')
  );
}

async function openWebArchive(blob, name, password = null) {
  const lower = String(name || '').toLowerCase();

  if (lower.endsWith('.zip')) {
    const reader = new ZipReader(new BlobReader(blob), password ? { password } : undefined);
    const all = await reader.getEntries();
    const entries = all.filter((f) => !f.directory);
    const hasEnc = entries.some((f) => f.encrypted);
    if (hasEnc && !password) {
      return { status: 'password', reason: 'This ZIP archive is password-protected' };
    }
    if (hasEnc && password) {
      const firstEnc = entries.find((f) => f.encrypted);
      if (firstEnc) {
        try {
          await firstEnc.getData(new BlobWriter(), { password });
        } catch (_) {
          return { status: 'password', reason: 'Incorrect password. Please try again.' };
        }
      }
    }
    return {
      status: 'ok',
      entries: entries.map((f) => ({
        filename: f.filename,
        size: f.uncompressedSize || 0,
        getBlob: () => f.getData(new BlobWriter(), password ? { password } : undefined),
      })),
    };
  }

  if (lower.endsWith('.rar')) {
    const wasmBinary = await getUnrarWasm();
    const data = await blob.arrayBuffer();
    try {
      const extractor = await createExtractorFromData({
        wasmBinary,
        data,
        password: password || undefined,
      });
      const list = extractor.getFileList();
      const headers = [...list.fileHeaders].filter((h) => !h.flags.directory);
      const hasEnc = headers.some((h) => h.flags.encrypted);
      if (hasEnc && !password) {
        return { status: 'password', reason: 'This RAR archive is password-protected' };
      }
      if (hasEnc && password && headers.length > 0) {
        const firstEnc = headers.find((h) => h.flags.encrypted);
        if (firstEnc) {
          const testExt = await createExtractorFromData({ wasmBinary, data, password });
          const res = testExt.extract({ files: [firstEnc.name] });
          const files = [...res.files];
          if (!files[0]?.extraction) {
            return { status: 'password', reason: 'Incorrect password. Please try again.' };
          }
        }
      }
      return {
        status: 'ok',
        entries: headers.map((h) => ({
          filename: h.name,
          size: h.unpSize || 0,
          getBlob: async () => {
            const ext = await createExtractorFromData({
              wasmBinary,
              data,
              password: password || undefined,
            });
            const res = ext.extract({ files: [h.name] });
            const extracted = [...res.files][0];
            if (!extracted?.extraction) throw new Error('Failed to extract RAR entry (check password)');
            return new Blob([extracted.extraction]);
          },
        })),
      };
    } catch (err) {
      const msg = String(err?.message || err || '');
      if (/password|ERAR_BAD_PWD|encrypted|missing password/i.test(msg)) {
        return {
          status: 'password',
          reason: password ? 'Incorrect password. Please try again.' : 'This RAR archive is password-protected',
        };
      }
      throw err;
    }
  }

  // .7z, .tar, .tar.gz, .tgz, .tar.bz2, .tar.xz via 7z-wasm
  let stderrLog = '';
  const sz = await SevenZip({
    locateFile: () => '/7zz.wasm',
    print: () => {},
    printErr: (s) => { stderrLog += `${s}\n`; },
  });
  const extMatch = lower.match(/\.(tar\.gz|tar\.bz2|tar\.xz|7z|tar|tgz|tbz2|txz)$/);
  const inPath = `/archive.${extMatch ? extMatch[1] : '7z'}`;
  const outRoot = '/out';
  const bytes = new Uint8Array(await blob.arrayBuffer());
  sz.FS.writeFile(inPath, bytes);
  try { sz.FS.mkdir(outRoot); } catch (_) {}

  const pwdFlag = password ? `-p${password}` : '-p';
  try {
    sz.callMain(['x', '-y', `-o${outRoot}`, pwdFlag, inPath]);
  } catch (err) {
    if (/password|wrong|encrypted/i.test(stderrLog) || /password|wrong/i.test(String(err))) {
      return {
        status: 'password',
        reason: password ? 'Incorrect password. Please try again.' : 'This archive is password-protected',
      };
    }
    throw new Error(stderrLog.trim() || err?.message || '7z extraction failed');
  }

  if (/Wrong password|Can not open encrypted archive/i.test(stderrLog)) {
    return {
      status: 'password',
      reason: password ? 'Incorrect password. Please try again.' : 'This archive is password-protected',
    };
  }

  const collected = [];
  function walk(dir, prefix = '') {
    for (const item of sz.FS.readdir(dir)) {
      if (item === '.' || item === '..') continue;
      const full = `${dir}/${item}`;
      const stat = sz.FS.stat(full);
      const rel = prefix ? `${prefix}/${item}` : item;
      if (sz.FS.isDir(stat.mode)) {
        walk(full, rel);
      } else {
        const fileBytes = sz.FS.readFile(full);
        collected.push({
          filename: rel,
          size: fileBytes.byteLength,
          getBlob: async () => new Blob([fileBytes]),
        });
      }
    }
  }
  walk(outRoot);
  return { status: 'ok', entries: collected };
}

module.exports = { isSupportedArchive, openWebArchive };
