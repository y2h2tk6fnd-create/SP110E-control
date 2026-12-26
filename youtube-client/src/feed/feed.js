'use strict';
const api = window.ytc;
const $ = (s) => document.querySelector(s);
const NS_YT = 'http://www.youtube.com/xml/schemas/2015';
const NS_MEDIA = 'http://search.yahoo.com/mrss/';
const MAX_CARDS = 400;

let state;                 // from main: channels, watched, since, prefs
let watched = new Set();
let videos = new Map();    // channelId -> [video]
let failed = new Map();    // channelId -> error message
let only = null;           // channel filter
let loading = 0;

// ---------- helpers ----------------------------------------------------------
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function ago(t) {
  const s = (t - Date.now()) / 1000;
  for (const [unit, n] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(s) >= n) return rtf.format(Math.round(s / n), unit);
  }
  return 'just now';
}
const views = (n) => (n == null ? '' : `${new Intl.NumberFormat(undefined, { notation: 'compact' }).format(n)} views · `);

function parseFeed(xml, ch) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  return [...doc.getElementsByTagName('entry')].map((e) => {
    const id = e.getElementsByTagNameNS(NS_YT, 'videoId')[0]?.textContent;
    const link = e.querySelector('link')?.getAttribute('href') || `https://www.youtube.com/watch?v=${id}`;
    const stats = e.getElementsByTagNameNS(NS_MEDIA, 'statistics')[0];
    return {
      id,
      channelId: ch.id,
      channel: ch.title,
      title: e.querySelector('title')?.textContent || '(untitled)',
      published: Date.parse(e.querySelector('published')?.textContent) || 0,
      views: stats ? Number(stats.getAttribute('views')) : null,
      short: link.includes('/shorts/'),
      url: link.includes('/shorts/') ? link : `https://www.youtube.com/watch?v=${id}`,
    };
  }).filter((v) => v.id);
}

// ---------- loading ----------------------------------------------------------
async function loadAll(force = false) {
  failed.clear();
  const queue = [...state.channels];
  loading = queue.length;
  setStatus();
  const worker = async () => {
    for (let ch; (ch = queue.shift());) {
      try { videos.set(ch.id, parseFeed(await api.fetch(ch.id, force), ch)); }
      catch (e) { failed.set(ch.id, e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
      loading--;
      scheduleRender();
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  setStatus();
}

// ---------- rendering --------------------------------------------------------
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

function visibleVideos() {
  const { hideShorts, unwatchedOnly } = state.prefs;
  const all = only ? (videos.get(only) || []) : [...videos.values()].flat();
  return all
    .filter((v) => !(hideShorts && v.short) && !(unwatchedOnly && watched.has(v.id)))
    .sort((a, b) => b.published - a.published)
    .slice(0, MAX_CARDS);
}

function render() {
  if (!$('#searchView').hidden) return;
  const hasChannels = state.channels.length > 0;
  $('#empty').hidden = hasChannels;
  $('#chips').hidden = !hasChannels;
  renderChips();

  const tpl = $('#cardTpl').content;
  const frag = document.createDocumentFragment();
  for (const v of visibleVideos()) {
    const card = tpl.cloneNode(true).firstElementChild;
    const isNew = state.since > 0 && v.published > state.since && !watched.has(v.id);
    card.classList.toggle('watched', watched.has(v.id));
    card.querySelector('.thumb').href = v.url;
    card.querySelector('img').onerror = (e) => { e.target.style.visibility = 'hidden'; };
    card.querySelector('img').src = `https://i.ytimg.com/vi/${v.id}/${v.short ? 'hq2' : 'mqdefault'}.jpg`;
    const badge = card.querySelector('.badge');
    if (isNew) badge.textContent = 'NEW';
    else if (v.short) { badge.textContent = 'SHORT'; badge.classList.add('short'); }
    const title = card.querySelector('.title');
    title.href = v.url;
    title.textContent = v.title;
    title.title = v.title;
    const chBtn = card.querySelector('.channel');
    chBtn.textContent = v.channel;
    chBtn.onclick = () => { only = only === v.channelId ? null : v.channelId; render(); scrollTo(0, 0); };
    card.querySelector('.sub').textContent = `${views(v.views)}${ago(v.published)}`;
    for (const a of card.querySelectorAll('a')) a.addEventListener('click', () => api.watched(v.id));
    frag.appendChild(card);
  }
  $('#grid').replaceChildren(frag);
  setStatus();
}

function renderChips() {
  const mk = (label, id) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.setAttribute('aria-pressed', String(only === id));
    b.onclick = () => { only = id; render(); };
    return b;
  };
  $('#chips').replaceChildren(mk('All', null), ...state.channels.map((c) => mk(c.title, c.id)));
}

function setStatus() {
  const parts = [];
  if (loading > 0) parts.push(`Loading ${loading} channel${loading === 1 ? '' : 's'}…`);
  const fresh = [...videos.values()].flat().filter((v) => state.since > 0 && v.published > state.since && !watched.has(v.id)).length;
  if (!loading && fresh) parts.push(`${fresh} new since your last visit`);
  if (failed.size) {
    const names = [...failed.keys()].map((id) => state.channels.find((c) => c.id === id)?.title || id);
    parts.push(`Couldn't load: ${names.join(', ')}`);
  }
  $('#status').textContent = parts.join(' · ');
}

// ---------- channel management ----------------------------------------------
function renderChannelList() {
  const ul = $('#chanList');
  ul.replaceChildren(...state.channels.map((c) => {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = `https://www.youtube.com/channel/${c.id}`;
    a.textContent = c.title;
    const rm = document.createElement('button');
    rm.textContent = 'Remove';
    rm.onclick = async () => {
      await api.remove(c.id);
      state.channels = state.channels.filter((x) => x.id !== c.id);
      videos.delete(c.id);
      if (only === c.id) only = null;
      renderChannelList(); render();
    };
    li.append(a, rm);
    return li;
  }));
}

function msg(text, isErr = false) {
  const m = $('#addMsg');
  m.textContent = text;
  m.classList.toggle('err', isErr);
}

async function refreshChannels() {
  state.channels = (await api.state()).channels;
  renderChannelList();
}

$('#addForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#addInput').value;
  msg('Looking up channel…');
  try {
    const { channel, added } = await api.add(input);
    msg(added ? `Added ${channel.title}.` : `${channel.title} is already in your list.`);
    $('#addInput').value = '';
    await refreshChannels();
    if (added) {
      videos.set(channel.id, parseFeed(await api.fetch(channel.id, false), channel));
      render();
    }
  } catch (err) {
    msg(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true);
  }
});

// Google Takeout › YouTube › subscriptions/subscriptions.csv
// Columns: Channel Id, Channel Url, Channel Title
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

$('#importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const list = parseCsv(await file.text())
    .map((r) => ({ id: (r[0] || '').trim(), title: (r[2] || '').trim() }))
    .filter((c) => /^UC[\w-]{22}$/.test(c.id));
  if (!list.length) return msg('No channels found in that file. Use subscriptions.csv from Google Takeout.', true);
  const n = await api.import(list);
  msg(`Imported ${n} new channel${n === 1 ? '' : 's'}.`);
  await refreshChannels();
  render();
  loadAll();
});

function openDialog() {
  renderChannelList();
  msg('');
  $('#dlg').showModal();
  $('#addInput').focus();
}
$('#manage').onclick = openDialog;
$('#emptyManage').onclick = openDialog;
$('#dlgClose').onclick = () => $('#dlg').close();

// ---------- search -------------------------------------------------------------
const cleanErr = (e) => e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
let searchSeq = 0;
let searchCont = null;

function videoCard(v) {
  const card = $('#cardTpl').content.cloneNode(true).firstElementChild;
  const url = `https://www.youtube.com/watch?v=${v.id}`;
  card.classList.toggle('watched', watched.has(v.id));
  card.querySelector('.thumb').href = url;
  const img = card.querySelector('img');
  img.onerror = () => { img.style.visibility = 'hidden'; };
  img.src = `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`;
  card.querySelector('.badge').textContent = v.live ? 'LIVE' : '';
  card.querySelector('.duration').textContent = v.duration || '';
  const title = card.querySelector('.title');
  title.href = url;
  title.textContent = v.title;
  title.title = v.title;
  const ch = card.querySelector('.channel');
  ch.textContent = v.channel;
  ch.onclick = () => { if (v.channelId) location.href = `https://www.youtube.com/channel/${v.channelId}`; };
  card.querySelector('.sub').textContent = [v.views, v.published].filter(Boolean).join(' · ');
  for (const a of card.querySelectorAll('a')) a.addEventListener('click', () => api.watched(v.id));
  return card;
}

function channelRow(c) {
  const row = $('#chanTpl').content.cloneNode(true).firstElementChild;
  const img = row.querySelector('img');
  img.onerror = () => { img.style.visibility = 'hidden'; };
  img.src = c.thumbnail;
  const a = row.querySelector('.chan-title');
  a.href = `https://www.youtube.com/channel/${c.id}`;
  a.textContent = c.title;
  row.querySelector('.sub').textContent = [c.handle, c.subscribers].filter(Boolean).join(' · ');
  const btn = row.querySelector('.chan-add');
  const mark = () => { btn.textContent = '✓ In My Feed'; btn.disabled = true; };
  if (state.channels.some((x) => x.id === c.id)) mark();
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = 'Adding…';
    try {
      await api.import([{ id: c.id, title: c.title }]);
      state.channels = (await api.state()).channels;
      mark();
      videos.set(c.id, parseFeed(await api.fetch(c.id, false), { id: c.id, title: c.title }));
    } catch (e) {
      btn.disabled = false;
      btn.textContent = 'Add to My Feed';
      $('#searchStatus').textContent = cleanErr(e);
    }
  };
  return row;
}

async function runSearch(query, more = false) {
  const seq = ++searchSeq;
  $('#searchTitle').textContent = `Results for “${query}”`;
  $('#moreResults').hidden = true;
  if (!more) {
    $('#channelResults').replaceChildren();
    $('#searchGrid').replaceChildren();
    scrollTo(0, 0);
  }
  $('#searchStatus').textContent = 'Searching…';
  try {
    const r = await api.search(more ? { continuation: searchCont } : { query });
    if (seq !== searchSeq) return; // a newer search started
    if (!more) $('#channelResults').append(...r.channels.slice(0, 3).map(channelRow));
    $('#searchGrid').append(...r.videos.map(videoCard));
    searchCont = r.continuation;
    $('#moreResults').hidden = !searchCont;
    const n = $('#searchGrid').children.length;
    $('#searchStatus').textContent = n ? '' : 'No videos found.';
  } catch (e) {
    if (seq === searchSeq) $('#searchStatus').textContent = `Search failed: ${cleanErr(e)}`;
  }
}

// The view follows the URL hash: #search=… shows results, no hash shows the feed.
function route() {
  const m = location.hash.match(/^#search=(.*)$/);
  const query = m ? decodeURIComponent(m[1]) : '';
  $('#feedView').hidden = !!query;
  $('#feedControls').hidden = !!query;
  $('#searchView').hidden = !query;
  if (query) $('#empty').hidden = true;
  $('#q').value = query;
  document.title = query ? `${query} – Search` : 'My Feed';
  if (query) runSearch(query);
  else { render(); }
}
addEventListener('hashchange', route);

$('#searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#q').value.trim();
  if (!q) return;
  const hash = `#search=${encodeURIComponent(q)}`;
  if (location.hash === hash) runSearch(q); else location.hash = hash;
  $('#q').blur();
});
$('#moreResults').onclick = () => runSearch(decodeURIComponent(location.hash.slice(8)), true);
$('#home').onclick = (e) => { e.preventDefault(); if (location.hash) location.hash = ''; else scrollTo(0, 0); };

// ---------- toolbar -----------------------------------------------------------
for (const key of ['hideShorts', 'unwatchedOnly']) {
  $(`#${key}`).addEventListener('change', (e) => {
    state.prefs[key] = e.target.checked;
    api.prefs({ [key]: e.target.checked });
    render();
  });
}
$('#refresh').onclick = () => loadAll(true);
addEventListener('keydown', (e) => {
  const typing = document.activeElement.tagName === 'INPUT';
  if (e.key === 'r' && !e.metaKey && !e.ctrlKey && !e.altKey && !$('#dlg').open && !typing && !location.hash) loadAll(true);
  if (e.key === '/' && !typing && !$('#dlg').open) { e.preventDefault(); $('#q').focus(); }
});

// ---------- start ---------------------------------------------------------------
(async () => {
  state = await api.state();
  watched = new Set(state.watched);
  document.body.classList.toggle('mac', state.isMac);
  for (const k of document.querySelectorAll('.kbd')) k.textContent = state.isMac ? k.dataset.mac : k.dataset.other;
  $('#hideShorts').checked = state.prefs.hideShorts;
  $('#unwatchedOnly').checked = state.prefs.unwatchedOnly;
  route();
  if (state.channels.length) loadAll();
})();
