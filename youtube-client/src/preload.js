const { ipcRenderer, webFrame, contextBridge } = require('electron');

// The built-in Feed page (ytc://feed/) gets a small API; YouTube pages don't.
if (location.protocol === 'ytc:') {
  contextBridge.exposeInMainWorld('ytc', {
    state: () => ipcRenderer.invoke('feed:state'),
    fetch: (id, force) => ipcRenderer.invoke('feed:fetch', id, force),
    add: (input) => ipcRenderer.invoke('feed:add', input),
    remove: (id) => ipcRenderer.invoke('feed:remove', id),
    import: (list) => ipcRenderer.invoke('feed:import', list),
    watched: (videoId) => ipcRenderer.invoke('feed:watched', videoId),
    prefs: (prefs) => ipcRenderer.invoke('feed:prefs', prefs),
  });
}

// Settings are fetched synchronously so the codec patch is in place before
// any of YouTube's own scripts run.
const config = ipcRenderer.sendSync('get-page-config');

// --- uBlock Origin scriptlets ------------------------------------------------
// Must run before any of the page's own scripts: YouTube puts the ad schedule
// in an inline script at the top of the page, and uBO's rules that strip it
// only work if they are already in place when that script runs.
// But preload runs before <html> exists, and uBO's scriptlets expect it (in a
// browser, uBO injects them at document_start, once <html> is there). So wait
// for <html>: a MutationObserver callback runs as a microtask, which the parser
// always drains before it runs the page's first script.
const scriptlets = ipcRenderer.sendSync('blocker:scriptlets', location.href);
function runScriptlets() {
  // Each runs separately so one failing scriptlet can't stop the rest.
  for (const script of scriptlets) webFrame.executeJavaScript(script).catch(() => {});
}
if (scriptlets.length) {
  if (document.documentElement) {
    runScriptlets();
  } else {
    const mo = new MutationObserver(() => {
      if (!document.documentElement) return;
      mo.disconnect();
      runScriptlets();
    });
    mo.observe(document, { childList: true });
  }
}

// --- Codec preference -------------------------------------------------------
// YouTube picks a codec by asking MediaSource.isTypeSupported(). Saying "no" to
// the codecs the chip can't decode in hardware keeps playback on the media
// engine instead of the CPU, which saves a lot of battery and heat.
if (config.blockedCodecs.length) {
  webFrame.executeJavaScript(`(() => {
    const blocked = ${JSON.stringify(config.blockedCodecs)};
    const isBlocked = (t) => typeof t === 'string' && blocked.some((c) => t.toLowerCase().includes(c));
    if (window.MediaSource) {
      const orig = MediaSource.isTypeSupported.bind(MediaSource);
      MediaSource.isTypeSupported = (t) => !isBlocked(t) && orig(t);
    }
    const canPlay = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = function (t) { return isBlocked(t) ? '' : canPlay.call(this, t); };
    if (navigator.mediaCapabilities) {
      const decodingInfo = navigator.mediaCapabilities.decodingInfo.bind(navigator.mediaCapabilities);
      navigator.mediaCapabilities.decodingInfo = (cfg) =>
        cfg && cfg.video && isBlocked(cfg.video.contentType)
          ? Promise.resolve({ supported: false, smooth: false, powerEfficient: false })
          : decodingInfo(cfg);
    }
  })();`);
}

// --- Ad auto-skipper ----------------------------------------------------------
// Safety net alongside the filter engine: if an ad ever slips past the
// filters, this skips it.
let skipperOn = config.adSkipper;
ipcRenderer.on('ad-skipper', (_e, on) => { skipperOn = on; });

function tick() {
  if (!skipperOn) return;
  const player = document.querySelector('#movie_player');
  if (!player) return;
  if (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting')) {
    const video = player.querySelector('video');
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      video.muted = true;
      video.currentTime = video.duration;
    }
  }
  document.querySelectorAll(
    '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-ad-overlay-close-button'
  ).forEach((b) => b.click());
}

window.addEventListener('DOMContentLoaded', () => {
  // Only watch the player, and only its class changes, to keep idle CPU near zero.
  let observed = false;
  const attach = () => {
    const player = document.querySelector('#movie_player');
    if (player && !observed) {
      observed = true;
      new MutationObserver(tick).observe(player, { attributes: true, attributeFilter: ['class'] });
    }
  };
  // The skip button appears a few seconds into an ad without a class change, so
  // also poll lightly, but only while the page is visible.
  setInterval(() => { if (!document.hidden) { attach(); tick(); } }, 1000);
});
