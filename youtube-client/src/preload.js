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
// The engine decodes each scriptlet argument with decodeURIComponent, which
// throws on a literal '%' in a rule. Fall back to the raw argument instead.
const safeArgs = (script) => script.replace(
  '.map((a) => decodeURIComponent(a))',
  '.map((a) => { try { return decodeURIComponent(a); } catch (e) { return a; } })');

// Run them the way uBO does: together, sharing one `scriptletGlobals`, so the
// first scriptlet captures pristine native functions (JSON.stringify, fetch…)
// and the rest reuse them instead of wrapping each other's wrappers. Each gets
// its own function scope, because several bundle the same helper classes
// (e.g. JSONPath) that would otherwise clash, and its own try/catch, so one
// failing scriptlet can't stop the rest.
function runScriptlets() {
  const wrap = (script) => `try { (function (scriptletGlobals) {\n${safeArgs(script)}\n})(__ytcGlobals); } catch (e) {}`;
  const combined = `(() => { const __ytcGlobals = {};\n${scriptlets.map(wrap).join('\n')}\n})();`;
  webFrame.executeJavaScript(combined).catch(() => {
    // A syntax error in one scriptlet rejects the whole batch: run them one by one.
    for (const script of scriptlets) {
      webFrame.executeJavaScript(`(function (scriptletGlobals) {\n${safeArgs(script)}\n})({});`).catch(() => {});
    }
  });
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

const ytcDebug = (...a) => { if (config.debug) console.warn('[ytc]', ...a); };

// A separate ad video is short. When YouTube stitches the ad into the video
// stream itself, the <video> element's duration is the whole stream, and
// jumping to its end would end (or break) the real video. Those ads are
// muted and sped through instead.
const MAX_SEPARATE_AD_SECONDS = 180;
let speeding = null; // { video, rate, muted } while speeding through a stitched ad

function restoreSpeed() {
  if (!speeding) return;
  const { video, rate, muted } = speeding;
  speeding = null;
  video.playbackRate = rate;
  video.muted = muted;
  ytcDebug('skipper: ad over, normal speed restored');
}

function tick() {
  if (!skipperOn) { restoreSpeed(); return; }
  const player = document.querySelector('#movie_player');
  if (!player) return;
  const video = player.querySelector('video');
  const adShowing = player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting');
  if (!adShowing) { restoreSpeed(); return; }
  if (video && Number.isFinite(video.duration) && video.duration > 0) {
    if (video.duration <= MAX_SEPARATE_AD_SECONDS) {
      if (video.currentTime < video.duration - 0.5) {
        ytcDebug(`skipper: separate ad (${Math.round(video.duration)}s), jumping to its end`);
        video.muted = true;
        video.currentTime = video.duration;
      }
    } else if (!speeding) {
      ytcDebug(`skipper: ad inside the video stream (${Math.round(video.duration)}s), muting and speeding through`);
      speeding = { video, rate: video.playbackRate, muted: video.muted };
      video.muted = true;
      video.playbackRate = 16;
    }
  }
  document.querySelectorAll(
    '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-ad-overlay-close-button'
  ).forEach((b) => { ytcDebug('skipper: clicking skip button'); b.click(); });
}

// Debug mode: report errors from the video element itself.
let watchedVideo = null;
function watchVideoErrors() {
  if (!config.debug) return;
  const video = document.querySelector('#movie_player video');
  if (!video || video === watchedVideo) return;
  watchedVideo = video;
  video.addEventListener('error', () => {
    const err = video.error;
    ytcDebug('video element error:', err ? `code ${err.code} ${err.message}` : 'unknown');
  });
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
  setInterval(() => { if (!document.hidden) { attach(); tick(); watchVideoErrors(); } }, 1000);
  // YouTube shows "Something went wrong" in its own error screen.
  if (config.debug) {
    new MutationObserver(() => {
      const msg = document.querySelector('#movie_player .ytp-error-content-wrap-reason, #movie_player .ytp-error');
      if (msg && msg.textContent.trim() && msg.dataset.ytcLogged !== '1') {
        msg.dataset.ytcLogged = '1';
        ytcDebug('player error screen:', msg.textContent.trim().slice(0, 200));
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  }
});
