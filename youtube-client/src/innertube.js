// Search through YouTube's internal web API (the one youtube.com itself uses).
// It is undocumented and changes from time to time, so parsing is defensive:
// it walks the whole response and picks out the item types it knows.
const FALLBACK_CLIENT_VERSION = '2.20251201.00.00';

const text = (t) => (!t ? '' : t.simpleText != null ? t.simpleText : (t.runs || []).map((r) => r.text).join(''));

function walk(node, visit) {
  if (Array.isArray(node)) { for (const n of node) walk(n, visit); return; }
  if (!node || typeof node !== 'object') return;
  if (visit(node) === false) return;
  for (const k in node) walk(node[k], visit);
}

function bestThumb(thumbs) {
  const list = (thumbs && thumbs.thumbnails) || [];
  const t = list[list.length - 1];
  if (!t) return '';
  return t.url.startsWith('//') ? `https:${t.url}` : t.url;
}

function parseResults(json) {
  const videos = [];
  const channels = [];
  let continuation = null;
  walk(json, (n) => {
    if (n.videoRenderer) {
      const v = n.videoRenderer;
      const owner = (v.ownerText || v.longBylineText || {}).runs || [];
      const ownerNav = owner[0] && owner[0].navigationEndpoint && owner[0].navigationEndpoint.browseEndpoint;
      if (v.videoId) {
        videos.push({
          id: v.videoId,
          title: text(v.title),
          channel: text(v.ownerText || v.longBylineText),
          channelId: ownerNav ? ownerNav.browseId : null,
          published: text(v.publishedTimeText),
          views: text(v.shortViewCountText || v.viewCountText),
          duration: text(v.lengthText),
          live: !v.lengthText && /watching/i.test(text(v.viewCountText)),
        });
      }
      return false;
    }
    if (n.channelRenderer) {
      const c = n.channelRenderer;
      if (c.channelId) {
        channels.push({
          id: c.channelId,
          title: text(c.title),
          handle: text(c.subscriberCountText).startsWith('@') ? text(c.subscriberCountText) : '',
          subscribers: text(c.videoCountText) || text(c.subscriberCountText),
          thumbnail: bestThumb(c.thumbnail),
        });
      }
      return false;
    }
    // Skip ads and Shorts shelves entirely.
    if (n.adSlotRenderer || n.promotedSparklesWebRenderer || n.reelShelfRenderer || n.shelfRenderer) return false;
    if (n.continuationCommand && n.continuationCommand.token) continuation = n.continuationCommand.token;
    return true;
  });
  return { videos, channels, continuation };
}

function create(ses) {
  let clientVersion = null;

  async function getClientVersion() {
    if (clientVersion) return clientVersion;
    try {
      const html = await (await ses.fetch('https://www.youtube.com/')).text();
      clientVersion = (html.match(/"INNERTUBE_CLIENT_VERSION":"([\d.]+)"/) || [])[1] || FALLBACK_CLIENT_VERSION;
    } catch {
      clientVersion = FALLBACK_CLIENT_VERSION;
    }
    return clientVersion;
  }

  async function search({ query, continuation }) {
    const body = {
      context: { client: { clientName: 'WEB', clientVersion: await getClientVersion(), hl: 'en', gl: 'US' } },
      ...(continuation ? { continuation } : { query: String(query).slice(0, 200) }),
    };
    const res = await ses.fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`YouTube search returned ${res.status}`);
    return parseResults(await res.json());
  }

  return { search };
}

module.exports = { create, parseResults };
