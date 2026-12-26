// Main-process side of the Feed page: the channel list, channel lookup and
// fetching each channel's public RSS feed (latest 15 uploads, no API key).
const path = require('path');
const { pathToFileURL } = require('url');
const { ipcMain, net, protocol } = require('electron');
const settings = require('./settings');
const innertube = require('./innertube');

const SCHEME = 'ytc';
const FEED_URL = `${SCHEME}://feed/`;
const CACHE_MS = 10 * 60 * 1000;
const MAX_WATCHED = 5000;
const CHANNEL_ID = /^UC[\w-]{22}$/;

const cache = new Map(); // channelId -> { at, xml }
let since = null;        // "new since" timestamp for this app run

// Must run before app 'ready'.
function registerScheme() {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function setup(ses) {
  const pageDir = path.join(__dirname, 'feed');
  ses.protocol.handle(SCHEME, (req) => {
    const { host, pathname } = new URL(req.url);
    const file = path.normalize(path.join(pageDir, pathname === '/' ? 'index.html' : pathname));
    if (host !== 'feed' || !file.startsWith(pageDir + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });

  async function fetchFeedXml(id, force = false) {
    const hit = cache.get(id);
    if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.xml;
    const res = await ses.fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}`);
    if (!res.ok) throw new Error(`YouTube returned ${res.status}`);
    const xml = await res.text();
    cache.set(id, { at: Date.now(), xml });
    return xml;
  }

  // Accepts a channel ID, an @handle, or any YouTube channel/video URL.
  async function resolveChannel(input) {
    input = String(input || '').trim();
    if (!input) throw new Error('Enter a channel link, @handle or channel ID.');
    let id = (input.match(/\b(UC[\w-]{22})\b/) || [])[1];

    if (!id) {
      let url;
      if (/^https?:\/\//i.test(input)) url = input;
      else if (/^(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(input)) url = `https://${input}`;
      else url = `https://www.youtube.com/@${input.replace(/^@/, '')}`;
      const host = new URL(url).hostname;
      if (!/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) throw new Error('That isn\'t a YouTube link.');

      const res = await ses.fetch(url);
      if (res.url && new URL(res.url).hostname.startsWith('consent.')) {
        throw new Error('YouTube is showing its cookie prompt. Open YouTube in the app once, accept it, then try again.');
      }
      if (!res.ok) throw new Error(res.status === 404 ? 'Channel not found.' : `YouTube returned ${res.status}`);
      const html = await res.text();
      id = (
        html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/) ||
        html.match(/"externalId":"(UC[\w-]{22})"/) ||
        html.match(/<meta itemprop="(?:channelId|identifier)" content="(UC[\w-]{22})"/) ||
        html.match(/"channelId":"(UC[\w-]{22})"/) || []
      )[1];
      if (!id) throw new Error('Couldn\'t find a channel at that address.');
    }

    const xml = await fetchFeedXml(id, true);
    const title = decodeEntities((xml.match(/<title>([^<]*)<\/title>/) || [])[1] || id);
    return { id, title };
  }

  const yt = innertube.create(ses);
  const channels = () => settings.get('channels') || [];

  async function addChannel(input) {
    const ch = await resolveChannel(input);
    const list = channels();
    if (list.some((c) => c.id === ch.id)) return { channel: ch, added: false };
    settings.set('channels', [...list, ch].sort((a, b) => a.title.localeCompare(b.title)));
    return { channel: ch, added: true };
  }

  function markWatched(videoId) {
    if (!/^[\w-]{11}$/.test(videoId)) return;
    const w = settings.get('watched') || [];
    if (w.includes(videoId)) return;
    w.push(videoId);
    settings.set('watched', w.slice(-MAX_WATCHED));
  }

  // Only the Feed page may call these.
  const handle = (name, fn) => ipcMain.handle(name, (e, ...args) => {
    if (!e.senderFrame || !e.senderFrame.url.startsWith(FEED_URL)) throw new Error('forbidden');
    return fn(...args);
  });

  handle('feed:state', () => {
    if (since === null) {
      since = settings.get('feedLastViewed') || 0;
      settings.set('feedLastViewed', Date.now());
    }
    return {
      channels: channels(),
      watched: settings.get('watched') || [],
      since,
      prefs: { hideShorts: true, unwatchedOnly: false, ...(settings.get('feedPrefs') || {}) },
      isMac: process.platform === 'darwin',
    };
  });
  handle('feed:fetch', (id, force) => {
    if (!CHANNEL_ID.test(id)) throw new Error('bad channel id');
    return fetchFeedXml(id, !!force);
  });
  handle('feed:add', (input) => addChannel(input));
  handle('feed:remove', (id) => {
    settings.set('channels', channels().filter((c) => c.id !== id));
    cache.delete(id);
  });
  handle('feed:import', (list) => {
    const have = new Set(channels().map((c) => c.id));
    const fresh = (Array.isArray(list) ? list : [])
      .filter((c) => c && CHANNEL_ID.test(c.id) && !have.has(c.id) && have.add(c.id))
      .map((c) => ({ id: c.id, title: String(c.title || c.id).slice(0, 200) }));
    settings.set('channels', [...channels(), ...fresh].sort((a, b) => a.title.localeCompare(b.title)));
    return fresh.length;
  });
  handle('feed:watched', (videoId) => markWatched(videoId));
  handle('feed:search', (req) => {
    if (!req || (typeof req.query !== 'string' && typeof req.continuation !== 'string')) throw new Error('bad search');
    return yt.search(req);
  });
  handle('feed:prefs', (prefs) => {
    settings.set('feedPrefs', { ...(settings.get('feedPrefs') || {}), ...prefs });
  });

  return { addChannel, markWatched };
}

module.exports = { registerScheme, setup, FEED_URL, SCHEME };
