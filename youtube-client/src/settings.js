const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULTS = {
  adBlock: true,
  adSkipper: true,
  // 'auto'  – block AV1 on chips without a hardware AV1 decoder (M1/M2, Intel)
  // 'h264'  – H.264 only: lowest power use, but YouTube caps it at 1080p
  // 'any'   – let YouTube pick (may be AV1 decoded in software)
  codec: 'auto',
  bounds: null,
  // Show My Feed wherever YouTube would show its home page.
  feedAsHome: true,
};

const file = () => path.join(app.getPath('userData'), 'settings.json');
let cache;

function load() {
  if (!cache) {
    try { cache = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file(), 'utf8')) }; }
    catch { cache = { ...DEFAULTS }; }
  }
  return cache;
}

function set(key, value) {
  load()[key] = value;
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(cache, null, 2));
  } catch (e) { console.error('[settings] save failed:', e.message); }
}

module.exports = { get: (k) => load()[k], set };
