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
    search: (req) => ipcRenderer.invoke('feed:search', req),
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

// --- Video page layout -----------------------------------------------------------
// Comments in the right-hand column (scrolling on their own), recommendations
// below the player as a grid. Only in YouTube's two-column layout; in a narrow
// window YouTube's own single-column layout is left alone.
if (location.hostname.endsWith('youtube.com') && window.top === window) {
  const WATCH_CSS = `
    ytd-watch-flexy[ytc-layout][is-two-columns_] #secondary {
      position: sticky;
      top: var(--ytd-masthead-height, 56px);
      align-self: flex-start;
      max-height: calc(100vh - var(--ytd-masthead-height, 56px));
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;
    }
    ytd-watch-flexy[ytc-layout][is-two-columns_] #secondary #comments { margin-top: 0; padding-right: 8px; }
    ytd-watch-flexy[ytc-layout] #below > #related { margin-top: 24px; }
    ytd-watch-flexy[ytc-layout] #below > #related ytd-item-section-renderer > #contents,
    ytd-watch-flexy[ytc-layout] #below > #related #items.ytd-watch-next-secondary-results-renderer {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
      gap: 24px 16px;
    }
    /* Homepage-style cards: thumbnail on top, full width; title below.
       YouTube uses two kinds of items for recommendations; both are covered. */
    ytd-watch-flexy[ytc-layout] #below > #related :is(.yt-lockup-view-model, .yt-lockup-view-model-wiz) {
      flex-direction: column !important;
      align-items: stretch !important;
      width: 100% !important;
    }
    ytd-watch-flexy[ytc-layout] #below > #related [class*="lockup-view-model"][class*="content-image"] {
      width: 100% !important;
      max-width: none !important;
      flex: none !important;
      margin: 0 0 12px 0 !important;
      padding: 0 !important;
    }
    ytd-watch-flexy[ytc-layout] #below > #related [class*="lockup-view-model"][class*="metadata"] { padding: 0 !important; }
    ytd-watch-flexy[ytc-layout] #below > #related ytd-compact-video-renderer { margin: 0 !important; }
    ytd-watch-flexy[ytc-layout] #below > #related ytd-compact-video-renderer #dismissible { flex-direction: column !important; }
    ytd-watch-flexy[ytc-layout] #below > #related ytd-compact-video-renderer ytd-thumbnail {
      width: 100% !important;
      height: auto !important;
      aspect-ratio: 16 / 9;
      flex: none !important;
      margin: 0 0 12px 0 !important;
    }
    ytd-watch-flexy[ytc-layout] #below > #related ytd-compact-video-renderer ytd-thumbnail #thumbnail { height: 100% !important; }
    ytd-watch-flexy[ytc-layout] #below > #related ytd-compact-video-renderer .details { padding: 0 !important; }
    ytd-watch-flexy[ytc-layout] #below > #related #video-title { font-size: 1.6rem !important; line-height: 2.2rem !important; }
    [ytc-hidden] { display: none !important; }
    ytd-watch-flexy[ytc-layout] #below > #related :is(yt-related-chip-cloud-renderer, ytd-continuation-item-renderer, ytd-item-section-renderer) {
      grid-column: 1 / -1;
    }
  `;

  // YouTube's "Recommendations not quite right?" feedback box: found by its
  // text, since its markup changes. Only short items are checked, so a video
  // whose title happens to contain the phrase isn't hidden.
  const HIDE_TEXT = /recommendations not quite right/i;
  function hideFeedbackBox(related) {
    for (const el of related.querySelectorAll('#contents > *, #items > *')) {
      if (el.hasAttribute('ytc-hidden')) continue;
      if (el.querySelector('a[href*="/watch"]')) continue; // a video, not the box
      if (HIDE_TEXT.test(el.textContent || '')) el.setAttribute('ytc-hidden', '');
    }
  }

  function arrangeWatch() {
    if (!location.pathname.startsWith('/watch')) return;
    const flexy = document.querySelector('ytd-watch-flexy');
    if (!flexy) return;
    const comments = flexy.querySelector('#comments');
    const related = flexy.querySelector('#related');
    const secondary = flexy.querySelector('#secondary-inner') || flexy.querySelector('#secondary');
    const below = flexy.querySelector('#below');
    if (!comments || !related || !secondary || !below) return;
    flexy.setAttribute('ytc-layout', '');
    hideFeedbackBox(related);
    if (flexy.hasAttribute('is-two-columns_')) {
      if (comments.parentElement !== secondary) secondary.appendChild(comments);
      if (related.parentElement !== below) below.appendChild(related);
    } else if (comments.parentElement !== below) {
      // Single column: the right-hand column is hidden, so comments go back
      // under the video, above the recommendations YouTube put there.
      below.insertBefore(comments, related.parentElement === below ? related : null);
    }
  }

  window.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = WATCH_CSS;
    document.head.appendChild(style);
    arrangeWatch();
    // YouTube rebuilds and moves these sections as you browse and resize.
    setInterval(() => { if (!document.hidden) arrangeWatch(); }, 750);
    document.addEventListener('yt-navigate-finish', () => setTimeout(arrangeWatch, 100));
  });
}
