const path = require('path');
const { app, BrowserWindow, Menu, session, shell, dialog, ipcMain, nativeTheme, powerSaveBlocker } = require('electron');
const { loadBlocker } = require('./blocker');
const settings = require('./settings');
const { chipInfo } = require('./hardware');
const feed = require('./feed-service');

const isMac = process.platform === 'darwin';
const HOME = 'https://www.youtube.com/';
const ALLOWED_HOSTS = /(^|\.)(youtube\.com|youtu\.be|google\.com|googlevideo\.com|ytimg\.com|ggpht\.com|gstatic\.com|youtube-nocookie\.com)$/;
// A regular Chrome UA – Google blocks sign-in from UAs that say "Electron".
const USER_AGENT = `Mozilla/5.0 (${
  isMac ? 'Macintosh; Intel Mac OS X 10_15_7'
  : process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
  : 'X11; Linux x86_64'
}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;

// On macOS the window uses an inset title bar: the traffic lights sit on top of
// YouTube's own header, which is shifted right and made draggable.
const MAC_CHROME_CSS = `
  ytd-masthead #start { padding-left: 72px !important; }
  #masthead-container, ytd-masthead #container { -webkit-app-region: drag; }
  ytd-masthead #start > *, ytd-masthead #center, ytd-masthead #end,
  ytd-masthead button, ytd-masthead a, ytd-masthead input { -webkit-app-region: no-drag; }
`;

// Allowed in the main window: YouTube/Google pages and the built-in Feed page.
const isInApp = (url) => {
  try { const u = new URL(url); return url.startsWith(feed.FEED_URL) || ALLOWED_HOSTS.test(u.hostname); }
  catch { return false; }
};

feed.registerScheme();

// The adblocker injects uBO scriptlets without handling their errors; one that
// doesn't apply to a page rejects harmlessly. Keep that out of the logs.
process.on('unhandledRejection', (err) => {
  if (String(err && err.message).startsWith('Script failed to execute')) return;
  console.error(err);
});
let feedService;

const chip = chipInfo();
const ses = () => session.fromPartition('persist:youtube');
let win;
let blocker;
let blockedCount = 0;
let audioBlockerId = null;

// ---------------------------------------------------------------------------
// Ad blocking
// ---------------------------------------------------------------------------
async function applyBlocker({ refresh = false } = {}) {
  if (blocker && blocker.isBlockingEnabled(ses())) blocker.disableBlockingInSession(ses());
  blocker = await loadBlocker({ forceRefresh: refresh });
  // The library injects uBO scriptlets through an async round trip, which lands
  // after YouTube's inline scripts have already handed the player its ad data.
  // preload.js injects them synchronously instead (see 'blocker:scriptlets'),
  // so drop them from the library's own, late injection to avoid running twice.
  const getCosmeticsFilters = blocker.getCosmeticsFilters.bind(blocker);
  blocker.getCosmeticsFilters = (opts) => {
    const result = getCosmeticsFilters(opts);
    return opts && opts.callerContext ? { ...result, scripts: [] } : result;
  };
  blocker.on('request-blocked', () => { blockedCount++; scheduleStatusUpdate(); });
  if (process.env.YTC_DEBUG) {
    // Requests to YouTube or its video servers that a filter blocked or
    // redirected, with the filter responsible.
    const isYt = (url) => /(^|\.)(youtube\.com|googlevideo\.com|ytimg\.com)$/.test(new URL(url).hostname);
    const log = (kind) => (request, result) => {
      if (!isYt(request.url)) return;
      const filter = result && result.filter ? result.filter.toString() : '?';
      console.log(`[${kind}] ${request.type} ${request.url.slice(0, 160)}\n          by filter: ${filter}`);
    };
    blocker.on('request-blocked', log('blocked'));
    blocker.on('request-redirected', log('redirected'));
  }
  if (settings.get('adBlock')) blocker.enableBlockingInSession(ses());
}

function setAdBlock(on) {
  settings.set('adBlock', on);
  if (blocker) {
    const active = blocker.isBlockingEnabled(ses());
    if (on && !active) blocker.enableBlockingInSession(ses());
    if (!on && active) blocker.disableBlockingInSession(ses());
  }
  win?.webContents.reload();
  updateStatus();
}

// The blocked count is shown in the window title (Windows/Linux) or in the
// Blocker menu (macOS, where the title bar is hidden). Updates are batched so
// a burst of blocked requests doesn't rebuild the menu hundreds of times.
let statusTimer = null;
function scheduleStatusUpdate() {
  if (!statusTimer) statusTimer = setTimeout(() => { statusTimer = null; updateStatus(); }, 1000);
}
function updateStatus() {
  if (isMac) { buildMenu(); return; }
  if (!win) return;
  const page = win.webContents.getTitle() || 'YouTube';
  win.setTitle(`${page} — ${settings.get('adBlock') ? `🛡 ${blockedCount} blocked` : 'blocking off'}`);
}

// ---------------------------------------------------------------------------
// Codec policy (see preload.js)
// ---------------------------------------------------------------------------
function blockedCodecs() {
  switch (settings.get('codec')) {
    case 'h264': return ['av01', 'vp9', 'vp09', 'vp8'];
    case 'any': return [];
    default: return chip.hwAv1 ? [] : ['av01'];
  }
}
// Called synchronously by preload.js at document start, before any page script.
ipcMain.on('blocker:scriptlets', (e, url) => {
  // Note: assigning e.returnValue sends the reply, so it is assigned exactly once.
  let scripts = [];
  if (blocker && settings.get('adBlock') && typeof url === 'string' && /^https?:/.test(url)) {
    try {
      const { hostname } = new URL(url);
      const domain = hostname.split('.').slice(-2).join('.');
      const result = blocker.getCosmeticsFilters({
        url, hostname, domain,
        getBaseRules: false, getInjectionRules: true, getExtendedRules: false,
        getRulesFromHostname: true, getRulesFromDOM: false,
      });
      if (result.active !== false) scripts = result.scripts;
    } catch (err) {
      console.error('[blocker] scriptlets:', err.message);
    }
  }
  e.returnValue = scripts;
});

ipcMain.on('get-page-config', (e) => {
  e.returnValue = { blockedCodecs: blockedCodecs(), adSkipper: settings.get('adSkipper'), debug: !!process.env.YTC_DEBUG };
});

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------
function withPage(fn) { return () => win && fn(win.webContents); }

// Going back skips YouTube pages that were redirected to an app page (they'd
// only redirect again) and app pages (the feed, search) when asked to.
function goBackSkipping(wc, skipAppPages) {
  const h = wc.navigationHistory;
  const entries = h.getAllEntries();
  for (let i = h.getActiveIndex() - 1; i >= 0; i--) {
    const url = entries[i].url;
    if (wouldRedirect(url)) continue;
    if (skipAppPages && url.startsWith(feed.FEED_URL)) continue;
    h.goToIndex(i);
    return;
  }
}

// ⌘E: to My Feed, and from My Feed back to wherever you were.
function toggleFeed(wc) {
  if (!wc.getURL().startsWith(feed.FEED_URL)) wc.loadURL(feed.FEED_URL);
  else goBackSkipping(wc, true);
}

// Whether appPageFor() would redirect this URL (without its side effects).
function wouldRedirect(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!/(^|\.)youtube\.com$/.test(u.hostname)) return false;
  return u.pathname === '/results' || (settings.get('feedAsHome') && (u.pathname === '/' || u.pathname === ''));
}

// YouTube's home page and search results are replaced by the app's own pages.
// Returns the app URL to show instead, or null to leave the page alone.
function appPageFor(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/(^|\.)youtube\.com$/.test(u.hostname)) return null;
  if (u.pathname === '/results') {
    const q = u.searchParams.get('search_query') || u.searchParams.get('q') || '';
    return q ? `${feed.FEED_URL}#search=${encodeURIComponent(q)}` : feed.FEED_URL;
  }
  const isHome = u.pathname === '/' || u.pathname === '';
  if (!isHome) { allowYouTubeHome = false; return null; }
  if (settings.get('feedAsHome') && !allowYouTubeHome) return feed.FEED_URL;
  return null;
}

// Finds the channel of whatever is on screen (channel page, video or Short)
// and adds it to the Feed.
async function addCurrentChannel(wc) {
  const url = wc.getURL();
  let target = null;
  if (/youtube\.com\/(@|channel\/|c\/|user\/)/.test(url)) {
    target = url;
  } else if (/youtube\.com\/(watch|shorts)/.test(url)) {
    target = await wc.executeJavaScript(`(() => {
      const pick = (s) => [...document.querySelectorAll(s)].find((a) => a.offsetParent !== null)?.href;
      return pick('ytd-watch-metadata #owner a[href*="/@"], ytd-watch-metadata #owner a[href*="/channel/"]')
        || pick('ytd-video-owner-renderer a[href]')
        || pick('ytd-reel-video-renderer[is-active] a[href*="/@"], ytd-reel-player-overlay-renderer a[href*="/@"]')
        || null;
    })()`).catch(() => null) || url;
  }
  if (!target) {
    dialog.showMessageBox(win, { type: 'info', message: 'Open a video or a channel page first, then try again.' });
    return;
  }
  try {
    const { channel, added } = await feedService.addChannel(target);
    dialog.showMessageBox(win, {
      type: 'info',
      message: added ? `Added ${channel.title} to My Feed.` : `${channel.title} is already in My Feed.`,
      buttons: ['OK', 'Open My Feed'],
    }).then(({ response }) => { if (response === 1) wc.loadURL(feed.FEED_URL); });
  } catch (e) {
    dialog.showErrorBox('Couldn\'t add channel', e.message);
  }
}

function codecItem(value, label) {
  return {
    label, type: 'radio', checked: settings.get('codec') === value,
    click: () => { settings.set('codec', value); win?.webContents.reload(); },
  };
}

function buildMenu() {
  const autoLabel = chip.hwAv1
    ? 'Automatic (AV1 allowed: this chip decodes it in hardware)'
    : 'Automatic (no AV1: this chip can\'t decode it in hardware)';

  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    ...(isMac ? [] : [{ label: 'File', submenu: [{ role: 'quit' }] }]),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: withPage((wc) => wc.reload()) },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'History',
      submenu: [
        // Handled in 'before-input-event' so it works whatever has focus;
        // registerAccelerator: false just shows the shortcut in the menu.
        { label: 'My Feed / Back', accelerator: 'CmdOrCtrl+E', registerAccelerator: false, click: withPage(toggleFeed) },
        { label: 'YouTube Home Page', click: withPage((wc) => { allowYouTubeHome = true; wc.loadURL(HOME); }) },
        { label: 'Add This Channel to Feed', accelerator: 'CmdOrCtrl+Shift+A', click: withPage(addCurrentChannel) },
        { label: 'Use My Feed as Home', type: 'checkbox', checked: !!settings.get('feedAsHome'),
          click: (i) => settings.set('feedAsHome', i.checked) },
        { type: 'separator' },
        { label: 'Home', accelerator: 'CmdOrCtrl+Shift+H', click: withPage((wc) => wc.loadURL(homeUrl())) },
        { label: 'Back', accelerator: 'CmdOrCtrl+[', click: withPage((wc) => goBackSkipping(wc, false)) },
        { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: withPage((wc) => wc.navigationHistory.goForward()) },
        { type: 'separator' },
        { label: 'Search…', accelerator: 'CmdOrCtrl+L', click: withPage((wc) =>
            wc.executeJavaScript(`document.querySelector('input[name="search_query"]')?.focus()`)) },
        { label: 'Copy Video Link', accelerator: 'CmdOrCtrl+Shift+C', click: withPage((wc) =>
            require('electron').clipboard.writeText(wc.getURL())) },
        { label: 'Open in Default Browser', click: withPage((wc) => shell.openExternal(wc.getURL())) },
      ],
    },
    {
      label: 'Playback',
      submenu: [
        { label: 'Picture in Picture', accelerator: 'CmdOrCtrl+Shift+P', click: withPage((wc) =>
            wc.executeJavaScript(`(() => {
              const v = document.querySelector('#movie_player video');
              if (!v) return;
              document.pictureInPictureElement ? document.exitPictureInPicture() : v.requestPictureInPicture();
            })()`, true)) },
        { type: 'separator' },
        { label: 'Video Codec', submenu: [
            codecItem('auto', autoLabel),
            codecItem('h264', 'H.264 only (lowest battery use, max 1080p)'),
            codecItem('any', 'Any (let YouTube choose)'),
          ] },
      ],
    },
    {
      label: 'Blocker',
      submenu: [
        { label: settings.get('adBlock') ? `${blockedCount.toLocaleString()} requests blocked` : 'Blocking is off', enabled: false },
        { type: 'separator' },
        { label: 'Block Ads & Trackers', type: 'checkbox', checked: settings.get('adBlock'), click: (i) => setAdBlock(i.checked) },
        { label: 'Auto-Skip Ads That Slip Through', type: 'checkbox', checked: settings.get('adSkipper'),
          click: (i) => { settings.set('adSkipper', i.checked); win?.webContents.send('ad-skipper', i.checked); } },
        { type: 'separator' },
        { label: 'Update Filter Lists Now', click: async () => {
            try {
              await applyBlocker({ refresh: true });
              win?.webContents.reload();
              dialog.showMessageBox(win, { message: 'Filter lists updated.' });
            } catch (e) { dialog.showErrorBox('Update failed', e.message); }
          } },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
const homeUrl = () => (settings.get('feedAsHome') ? feed.FEED_URL : HOME);
// Set by the "YouTube Home Page" menu item: show YouTube's real home page
// until the next visit to any other page.
let allowYouTubeHome = false;

function createWindow(url = homeUrl()) {
  const bounds = settings.get('bounds') || { width: 1280, height: 800 };
  win = new BrowserWindow({
    ...bounds,
    minWidth: 480, minHeight: 320,
    show: false,
    backgroundColor: '#0f0f0f',
    ...(isMac ? {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 18 },
    } : {}),
    webPreferences: {
      partition: 'persist:youtube',
      contextIsolation: true,
      sandbox: false,
      spellcheck: false,
      // Keep playing smoothly when the window is behind others or on another Space.
      backgroundThrottling: false,
    },
  });

  const wc = win.webContents;
  // The adblocker queues one executeJavaScript per uBO scriptlet while a page
  // loads, and YouTube gets well over 10 — each waits on 'did-stop-loading'.
  wc.setMaxListeners(100);
  win.once('ready-to-show', () => win.show());

  // ⌘E (Ctrl+E on Windows/Linux): switch between YouTube's home page and My Feed.
  wc.on('before-input-event', (e, input) => {
    const cmd = isMac ? input.meta && !input.control : input.control && !input.meta;
    if (input.type === 'keyDown' && cmd && !input.alt && !input.shift && input.key.toLowerCase() === 'e') {
      e.preventDefault();
      toggleFeed(wc);
    }
  });

  // `npm run debug`: print the page's errors and warnings in Terminal.
  if (process.env.YTC_DEBUG) {
    wc.on('console-message', (e) => {
      if (e.level !== 'error' && e.level !== 'warning') return;
      const where = e.sourceId ? ` (${e.sourceId.split('?')[0].slice(-60)}:${e.lineNumber})` : '';
      console.log(`[page ${e.level}] ${String(e.message).slice(0, 300)}${where}`);
    });
    wc.on('render-process-gone', (_e, d) => console.log('[page crashed]', d.reason));
    wc.on('did-fail-load', (_e, code, desc, url) => console.log('[load failed]', code, desc, url));
    // YouTube API and video requests that failed, to see what breaks playback.
    const filter = { urls: ['*://*.youtube.com/*', '*://*.googlevideo.com/*'] };
    ses().webRequest.onCompleted(filter, (d) => {
      if (d.statusCode >= 400) console.log(`[http ${d.statusCode}] ${d.method} ${d.url.slice(0, 160)}`);
    });
    ses().webRequest.onErrorOccurred(filter, (d) => {
      if (d.error !== 'net::ERR_BLOCKED_BY_CLIENT') console.log(`[net error] ${d.error} ${d.method} ${d.url.slice(0, 160)}`);
    });
  }

  wc.setWindowOpenHandler(({ url: target }) => {
    if (isInApp(target)) wc.loadURL(target);
    else if (/^https?:/.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, target) => {
    if (!isInApp(target)) { e.preventDefault(); if (/^https?:/.test(target)) shell.openExternal(target); return; }
    const appPage = appPageFor(target);
    if (appPage) { e.preventDefault(); wc.loadURL(appPage); }
  });
  // YouTube moves between its pages without a full page load (the logo, its
  // search bar), so those arrive here instead of 'will-navigate'.
  const redirectToAppPage = (_e, target, isMainFrame) => {
    if (isMainFrame === false) return;
    const appPage = appPageFor(target);
    if (appPage) setImmediate(() => wc.loadURL(appPage));
  };
  wc.on('did-navigate', redirectToAppPage);
  wc.on('did-navigate-in-page', redirectToAppPage);

  // Videos watched anywhere in the app show as watched in My Feed.
  const noteWatched = (_e, target) => {
    const m = target.match(/youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/)([\w-]{11})/);
    if (m) feedService.markWatched(m[1]);
  };
  wc.on('did-navigate', noteWatched);
  wc.on('did-navigate-in-page', noteWatched);
  wc.on('page-title-updated', (e) => { e.preventDefault(); updateStatus(); });

  // macOS title bar integration; removed in full screen, where the traffic lights are hidden.
  let cssKey = null;
  const addChromeCss = async () => {
    if (isMac && !win.isFullScreen() && !cssKey && !wc.getURL().startsWith(feed.FEED_URL)) cssKey = await wc.insertCSS(MAC_CHROME_CSS);
  };
  const removeChromeCss = () => { if (cssKey) { wc.removeInsertedCSS(cssKey); cssKey = null; } };
  wc.on('dom-ready', () => { cssKey = null; addChromeCss(); });
  win.on('enter-full-screen', removeChromeCss);
  win.on('leave-full-screen', addChromeCss);

  // Trackpad swipe (System Settings › Trackpad › "Swipe between pages") for back/forward.
  win.on('swipe', (_e, dir) => {
    if (dir === 'right') goBackSkipping(wc, false);
    if (dir === 'left') wc.navigationHistory.goForward();
  });

  // Stop the Mac from sleeping only while sound is actually playing.
  wc.on('audio-state-changed', ({ audible }) => {
    if (audible && audioBlockerId === null) audioBlockerId = powerSaveBlocker.start('prevent-display-sleep');
    if (!audible && audioBlockerId !== null) { powerSaveBlocker.stop(audioBlockerId); audioBlockerId = null; }
  });

  win.on('close', () => settings.set('bounds', win.getBounds()));
  win.on('closed', () => {
    if (audioBlockerId !== null) { powerSaveBlocker.stop(audioBlockerId); audioBlockerId = null; }
    win = null;
  });

  wc.loadURL(url);
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------
let pendingUrl = process.argv.find((a) => a.startsWith('https://'));

function openUrl(url) {
  if (!isInApp(url)) return shell.openExternal(url);
  if (win) { win.webContents.loadURL(url); win.show(); win.focus(); }
  else if (app.isReady()) createWindow(url);
  else pendingUrl = url;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const url = argv.find((a) => a.startsWith('https://'));
    if (url) openUrl(url);
    else if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(async () => {
    nativeTheme.themeSource = 'dark';
    ses().setUserAgent(USER_AGENT);
    ses().registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'preload.js') });
    feedService = feed.setup(ses());

    try { await applyBlocker(); }
    catch (e) { console.error('[blocker] disabled, could not load lists:', e.message); }

    buildMenu();
    createWindow(pendingUrl || homeUrl());
    pendingUrl = null;
  });

  // macOS convention: closing the window keeps the app in the Dock; clicking
  // the Dock icon opens a new window.
  app.on('window-all-closed', () => { if (!isMac) app.quit(); });
  app.on('activate', () => { if (!win && app.isReady()) createWindow(); });
}
