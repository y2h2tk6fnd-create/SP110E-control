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

// --- On-page buttons ------------------------------------------------------------
// "My Feed" in YouTube's top bar, and "+ My Feed" next to Subscribe on videos.
// YouTube re-renders parts of the page as you browse, so the buttons are put
// back whenever they go missing.
if (location.hostname.endsWith('youtube.com') && window.top === window) {
  const STYLE = `
    .ytc-btn {
      display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 14px;
      border: 0; border-radius: 18px; cursor: pointer; white-space: nowrap;
      font: 500 14px/36px "Roboto", "Arial", sans-serif;
      color: var(--yt-spec-text-primary, #f1f1f1);
      background: var(--yt-spec-badge-chip-background, rgba(255,255,255,0.1));
      -webkit-app-region: no-drag;
    }
    .ytc-btn:hover { background: var(--yt-spec-button-chip-background-hover, rgba(255,255,255,0.2)); }
    .ytc-btn svg { width: 20px; height: 20px; fill: currentColor; }
    #ytc-feed-btn { margin-right: 8px; }
    #ytc-feed-btn.ytc-floating {
      position: fixed; left: 16px; bottom: 16px; z-index: 2147483647; margin: 0;
      color: #fff; background: #272727; box-shadow: 0 2px 10px rgba(0,0,0,.5);
    }
    #ytc-feed-btn.ytc-floating:hover { background: #3f3f3f; }
    #ytc-add-btn { margin-left: 8px; }
    #ytc-add-btn[disabled] { cursor: default; opacity: 0.8; }
    @media (max-width: 656px) { #ytc-feed-btn .ytc-label { display: none; } }
  `;
  const FEED_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v2H4zm0 6h16v2H4zm0 6h10v2H4zm13-1v-3h2v3h3v2h-3v3h-2v-3h-3v-2z"/></svg>';

  function makeButton(id, html, title, onClick) {
    const b = document.createElement('button');
    b.id = id;
    b.className = 'ytc-btn';
    b.title = title;
    b.innerHTML = html;
    b.addEventListener('click', onClick);
    return b;
  }

  const visible = (el) => !!el && el.getClientRects().length > 0;
  const debug = (...a) => { if (config.debug) console.warn('[ytc]', ...a); };

  // Where the button goes: before YouTube's own buttons on the right of the
  // top bar. Several layouts are tried; only a visible one is used.
  function topBarSpot() {
    const candidates = [
      ['ytd-masthead #end #buttons', 'before'],
      ['#masthead #end #buttons', 'before'],
      ['ytd-masthead #end', 'prepend'],
      ['#masthead-container #end', 'prepend'],
      ['ytd-masthead ytd-topbar-menu-button-renderer', 'before'],
      ['ytd-masthead #avatar-btn', 'before'],
    ];
    for (const [sel, how] of candidates) {
      for (const el of document.querySelectorAll(sel)) if (visible(el)) return { el, how, sel };
    }
    return null;
  }

  let startedAt = Date.now();
  let reported = '';
  function feedButton() {
    const existing = document.getElementById('ytc-feed-btn');
    if (existing && visible(existing) && !existing.classList.contains('ytc-floating')) return;
    const spot = topBarSpot();
    if (spot) {
      if (existing) existing.remove();
      const b = makeButton('ytc-feed-btn', `${FEED_ICON}<span class="ytc-label">My Feed</span>`,
        'Open My Feed', () => ipcRenderer.send('feed:open'));
      if (spot.how === 'before') spot.el.before(b); else spot.el.prepend(b);
      if (reported !== spot.sel) { reported = spot.sel; debug('My Feed button placed at', spot.sel); }
      return;
    }
    // No top bar found (YouTube changed its layout, or the page has none):
    // after a few seconds, use a floating button so there is always one.
    if (!existing && Date.now() - startedAt > 3000) {
      const b = makeButton('ytc-feed-btn', `${FEED_ICON}<span class="ytc-label">My Feed</span>`,
        'Open My Feed', () => ipcRenderer.send('feed:open'));
      b.classList.add('ytc-floating');
      document.body.appendChild(b);
      const m = document.querySelector('ytd-masthead, #masthead');
      debug('top bar not found, using floating button. masthead:', m ? m.outerHTML.slice(0, 400) : 'none');
    }
  }

  // The channel link of the video being watched.
  const channelHref = () => {
    const a = document.querySelector('ytd-watch-metadata #owner a[href*="/@"], ytd-watch-metadata #owner a[href*="/channel/"]');
    return a ? a.href : null;
  };

  let lastChannel = null;
  function addButton() {
    const owner = document.querySelector('ytd-watch-metadata #owner');
    const href = channelHref();
    let btn = document.getElementById('ytc-add-btn');
    if (!owner || !href || !location.pathname.startsWith('/watch')) { if (btn) btn.remove(); return; }
    if (btn && btn.parentElement === owner && lastChannel === href) return;
    if (btn) btn.remove();
    lastChannel = href;
    btn = makeButton('ytc-add-btn', '+ My Feed', 'Add this channel to My Feed', async () => {
      btn.disabled = true;
      btn.textContent = 'Adding…';
      const r = await ipcRenderer.invoke('feed:add-from-page', channelHref());
      btn.textContent = r.error ? 'Couldn\'t add' : r.added ? '✓ Added to My Feed' : '✓ In My Feed';
      btn.title = r.error || '';
      if (r.error) setTimeout(() => { btn.disabled = false; btn.textContent = '+ My Feed'; }, 3000);
    });
    owner.appendChild(btn);
  }

  window.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.appendChild(style);
    const refresh = () => { feedButton(); addButton(); };
    refresh();
    setInterval(() => { if (!document.hidden) refresh(); }, 1000);
    // YouTube's own event for in-app navigation.
    document.addEventListener('yt-navigate-finish', () => { startedAt = Date.now(); setTimeout(refresh, 300); });
  });
}
