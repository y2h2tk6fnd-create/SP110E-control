const path = require('path');
const { app, BrowserWindow, Menu, session, shell, dialog } = require('electron');
const { loadBlocker } = require('./blocker');

const HOME = 'https://www.youtube.com/';
const ALLOWED_HOSTS = /(^|\.)(youtube\.com|youtu\.be|google\.com|googlevideo\.com|ytimg\.com|ggpht\.com|gstatic\.com|youtube-nocookie\.com)$/;
// A regular Chrome UA – Google blocks sign-in from UAs that say "Electron".
const USER_AGENT = `Mozilla/5.0 (${
  process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7'
  : process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
  : 'X11; Linux x86_64'
}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;

let win;
let blocker;
let blockedCount = 0;
let adBlockOn = true;
let skipperOn = true;
const ses = () => session.fromPartition('persist:youtube');

function updateTitle() {
  if (!win) return;
  const page = win.webContents.getTitle() || 'YouTube';
  win.setTitle(`${page} — ${adBlockOn ? `🛡 ${blockedCount} blocked` : 'blocking off'}`);
}

async function applyBlocker({ refresh = false } = {}) {
  if (blocker && blocker.isBlockingEnabled(ses())) blocker.disableBlockingInSession(ses());
  blocker = await loadBlocker({ forceRefresh: refresh });
  blocker.on('request-blocked', () => { blockedCount++; updateTitle(); });
  if (adBlockOn) blocker.enableBlockingInSession(ses());
}

function setAdBlock(on) {
  adBlockOn = on;
  if (!blocker) return;
  const active = blocker.isBlockingEnabled(ses());
  if (on && !active) blocker.enableBlockingInSession(ses());
  if (!on && active) blocker.disableBlockingInSession(ses());
  win.webContents.reload();
  updateTitle();
}

function buildMenu() {
  const nav = (fn) => () => win && fn(win.webContents);
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    {
      label: 'Navigate',
      submenu: [
        { label: 'Home', accelerator: 'Alt+Home', click: nav((wc) => wc.loadURL(HOME)) },
        { label: 'Back', accelerator: 'Alt+Left', click: nav((wc) => wc.navigationHistory.goBack()) },
        { label: 'Forward', accelerator: 'Alt+Right', click: nav((wc) => wc.navigationHistory.goForward()) },
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: nav((wc) => wc.reload()) },
        { type: 'separator' },
        { label: 'Open current page in browser', click: nav((wc) => shell.openExternal(wc.getURL())) },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Blocker',
      submenu: [
        { label: 'Ad & tracker blocking', type: 'checkbox', checked: adBlockOn, click: (i) => setAdBlock(i.checked) },
        { label: 'Auto-skip ads that slip through', type: 'checkbox', checked: skipperOn,
          click: (i) => { skipperOn = i.checked; win.webContents.send('ad-skipper', skipperOn); } },
        { type: 'separator' },
        { label: 'Update filter lists now', click: async () => {
            try { await applyBlocker({ refresh: true }); win.webContents.reload();
              dialog.showMessageBox(win, { message: 'Filter lists updated.' });
            } catch (e) { dialog.showErrorBox('Update failed', e.message); }
          } },
      ],
    },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow() {
  ses().setUserAgent(USER_AGENT);
  ses().registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'preload.js') });

  try { await applyBlocker(); }
  catch (e) { console.error('[blocker] disabled, could not load lists:', e.message); }

  win = new BrowserWindow({
    width: 1280, height: 800, backgroundColor: '#0f0f0f', autoHideMenuBar: false,
    webPreferences: { partition: 'persist:youtube', contextIsolation: true, sandbox: false },
  });

  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    if (ALLOWED_HOSTS.test(new URL(url).hostname)) { wc.loadURL(url); }
    else { shell.openExternal(url); }
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (!ALLOWED_HOSTS.test(new URL(url).hostname)) { e.preventDefault(); shell.openExternal(url); }
  });
  wc.on('page-title-updated', (e) => { e.preventDefault(); updateTitle(); });
  wc.on('did-finish-load', () => wc.send('ad-skipper', skipperOn));

  buildMenu();
  win.loadURL(process.argv.find((a) => a.startsWith('https://')) || HOME);
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
