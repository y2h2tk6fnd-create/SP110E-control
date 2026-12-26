const fs = require('fs/promises');
const path = require('path');
const { app, net } = require('electron');
const { ElectronBlocker } = require('@ghostery/adblocker-electron');
const { lists, exceptions, maxAgeMs } = require('./filters');

const cachePath = () => path.join(app.getPath('userData'), 'engine.bin');

async function readCache() {
  const file = cachePath();
  const stat = await fs.stat(file);
  if (Date.now() - stat.mtimeMs > maxAgeMs) throw new Error('stale');
  return ElectronBlocker.deserialize(new Uint8Array(await fs.readFile(file)));
}

async function buildFresh() {
  // fromLists also downloads uBlock Origin's scriptlet/redirect resources,
  // which is what makes uBO's YouTube "+js(...)" rules work.
  const engine = await ElectronBlocker.fromLists((u) => net.fetch(u), lists, {
    enableCompression: true,
    loadExtendedSelectors: true,
  });
  await fs.mkdir(path.dirname(cachePath()), { recursive: true });
  await fs.writeFile(cachePath(), engine.serialize());
  return engine;
}

async function loadEngine(forceRefresh) {
  if (!forceRefresh) {
    try { return await readCache(); } catch { /* fall through */ }
  }
  try {
    return await buildFresh();
  } catch (err) {
    console.error('[blocker] list download failed:', err.message);
    // Offline: use a stale cache if we have one.
    const buf = await fs.readFile(cachePath()).catch(() => null);
    if (buf) return ElectronBlocker.deserialize(new Uint8Array(buf));
    throw err;
  }
}

async function loadBlocker({ forceRefresh = false } = {}) {
  const engine = await loadEngine(forceRefresh);
  // Applied after loading (not baked into the cache) so changes to the
  // exceptions take effect without re-downloading the lists.
  engine.updateFromDiff({ added: exceptions });
  return engine;
}

module.exports = { loadBlocker };
