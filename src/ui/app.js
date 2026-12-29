'use strict';
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter((k) => k !== null && k !== undefined)); return n; };
const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const art = (node, url) => { node.style.backgroundImage = /^https:\/\/[^"'()\\]+$/.test(url || '') ? `url("${url}")` : ''; return node; };
const PLAY = 'M7 4v16l13-8z';
const PAUSE = 'M6 4h4v16H6zM14 4h4v16h-4z';

let v = null;
let tab = 'next';
let open = null; // the playlist being looked at
let lists = {}; // owner -> playlists
let drawn = {};
let dragging = false;
let toastTimer;

function toast(text) { $('toast').textContent = text; $('toast').classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('show'), 4500); }
async function act(name, args) {
  const r = await window.jam.do(name, args);
  if (r.error) { toast(r.error); throw new Error(r.error); }
  return r.data;
}
const tap = (name, args) => act(name, args).catch(() => {});
const btn = (text, fn, className = '') => el('button', { type: 'button', textContent: text, className, onclick: (e) => { e.stopPropagation(); fn(e); } });

// Only touch the page where something changed, so clicks and focus are never lost.
function draw(key, data, node, make) {
  const sig = JSON.stringify(data);
  if (drawn[key] === sig) return;
  drawn[key] = sig;
  node.replaceChildren(...make());
}

function people() {
  const inRoom = v.room ? [v.room.host, ...v.room.members.map((m) => m.id)] : [];
  const data = [v.friends, v.requests, v.invites, inRoom, v.room?.invited, Object.values(v.rtts).map((r) => r && Math.round(r / 5))];
  draw('people', data, $('people'), () => {
    const rows = v.requests.map((r) => el('div', { className: 'person on' }, el('b', { textContent: r.name }), el('small', { textContent: 'wants to be friends' }),
      el('div', { className: 'acts' }, btn('Accept', () => tap('accept', { id: r.id }), 'go'), btn('Decline', () => tap('decline', { id: r.id })))));
    for (const f of v.friends) {
      const together = inRoom.includes(f.id);
      const invited = v.invites.includes(f.id);
      const rtt = v.rtts[f.id];
      const status = f.status === 'outgoing' ? 'They need to open SpotifyJammer and accept'
        : !f.online ? 'Offline' : together ? 'Listening with you' : invited ? 'Wants you to listen along' : `Online${rtt == null ? '' : `, ${Math.max(1, Math.round(rtt / 2))} ms away`}`;
      const acts = [];
      if (f.online && !together) {
        if (invited) acts.push(btn('Join', () => tap('join', { id: f.id }), 'go'));
        else if (v.room?.invited.includes(f.id)) acts.push(btn('Invite again', () => tap('invite', { id: f.id })));
        else if (v.room?.role !== 'guest') acts.push(btn('Listen together', () => tap('invite', { id: f.id }), 'go'));
      }
      const remove = btn('Remove', () => { if (remove.dataset.sure) tap('removeFriend', { id: f.id }); else { remove.dataset.sure = 1; remove.textContent = 'Really remove?'; } }, 'quiet');
      if (!together) acts.push(remove);
      rows.push(el('div', { className: `person${f.online ? ' on' : ''}` }, el('b', { textContent: f.name }), el('small', { textContent: status }), acts.length ? el('div', { className: 'acts' }, ...acts) : null));
    }
    if (!rows.length) rows.push(el('p', { className: 'empty', textContent: 'Send your code to a friend and paste theirs below. One of you adding the other is enough.' }));
    return rows;
  });
}

const NOTICES = {
  searching: null, ready: null,
  starting: ['Connecting to Spotify…'],
  missing: ['Spotify for desktop is not installed on this PC. Install it from spotify.com, then come back.'],
  closed: ['Spotify is closed.', 'Open Spotify'],
  'needs-restart': ['Spotify needs to close and reopen once so SpotifyJammer can control it. Your music will stop for a few seconds.', 'Reopen Spotify'],
  failed: ['SpotifyJammer could not connect to Spotify.', 'Try again'],
};
function notice() {
  const n = NOTICES[v.spotify] || (v.problem ? [v.problem] : null) || (v.room?.lost ? ['Connection lost. Reconnecting to your friend…'] : null);
  $('notice').hidden = !n;
  if (!n) return;
  $('notice').firstElementChild.textContent = n[0];
  const b = $('notice').lastElementChild;
  b.hidden = !n[1];
  b.textContent = n[1] || '';
  b.onclick = () => tap('launch');
}

function now() {
  const t = v.now?.track;
  $('title').textContent = v.now?.ad ? 'Advert' : t?.name || 'Nothing playing';
  const waiting = v.room?.waiting.length;
  $('artist').textContent = waiting ? 'Waiting for an advert to finish, then you both carry on' : t ? [t.artists, t.album].filter(Boolean).join(' · ') : 'Play something in Spotify';
  art($('cover'), t?.image);
  const paused = v.now?.paused !== false;
  $('toggle').querySelector('path').setAttribute('d', paused ? PLAY : PAUSE);
  $('toggle').setAttribute('aria-label', paused ? 'Play' : 'Pause');
  for (const id of ['toggle', 'prev', 'next', 'bar']) $(id).disabled = !t || v.spotify !== 'ready';
}

function lane() {
  const r = v.room;
  $('lane').hidden = !r;
  if (!r) return;
  const others = r.members;
  const all = [{ id: v.me.id, name: 'You', drift: r.drift, c: 'var(--you)' }, ...others.map((m) => ({ ...m, c: 'var(--them)' }))];
  const known = all.filter((m) => m.drift !== null);
  const gap = known.length > 1 ? Math.round(Math.max(...known.map((m) => m.drift)) - Math.min(...known.map((m) => m.drift))) : null;
  $('gap').textContent = !others.length ? (r.role === 'guest' ? 'Joining…' : 'Waiting for your friend to join') : gap === null ? 'Lining up…' : v.now?.paused ? 'Paused together' : `${gap} ms apart`;
  const dj = r.dj === v.me.id ? 'your' : others.find((m) => m.id === r.dj)?.name;
  $('dj').textContent = !dj ? '' : dj === 'your' ? 'Playing from your queue' : `Playing from ${dj}'s queue`;
  const marks = $('marks');
  const seen = new Set();
  const leftmost = [...all].sort((p, q) => (p.drift ?? 0) - (q.drift ?? 0))[0];
  all.forEach((m, i) => {
    seen.add(m.id);
    let n = [...marks.children].find((x) => x.dataset.id === m.id);
    if (!n) { n = el('div', { className: 'mark' }, el('span')); n.dataset.id = m.id; marks.append(n); }
    const x = 50 + Math.max(-150, Math.min(150, m.drift ?? 0)) / 3;
    n.style.setProperty('--c', m.c);
    n.style.left = `${x}%`;
    n.classList.toggle('flip', all.length > 1 && m === leftmost);
    n.style.opacity = m.drift === null ? 0.35 : 1;
    n.firstChild.style.top = `${Math.min(2, i) * 17}px`;
    n.firstChild.textContent = m.name;
  });
  for (const n of [...marks.children]) if (!seen.has(n.dataset.id)) n.remove();
}

function tabs() {
  const owners = v.friends.filter((f) => f.online);
  if (tab !== 'next' && tab !== 'me' && !owners.some((f) => f.id === tab)) { tab = 'next'; open = null; }
  draw('tabs', [owners.map((f) => [f.id, f.name]), tab], $('tabs'), () =>
    [['next', 'Up next'], ['me', 'My playlists'], ...owners.map((f) => [f.id, `${f.name}'s playlists`])].map(([id, name]) => {
      const b = btn(name, () => { tab = id; open = null; drawn.pane = null; render(); if (id !== 'next') load(id); });
      b.classList.toggle('on', id === tab);
      return b;
    }));
}

async function load(owner) {
  if (owner === 'me' && v.spotify !== 'ready') { lists[owner] = { error: 'Connect Spotify first.' }; render(); return; }
  if (!lists[owner]?.items) lists[owner] = { loading: true };
  render();
  const r = await window.jam.do('playlists', { owner });
  lists[owner] = r.error ? { error: r.error } : { items: r.data };
  render();
}
async function look(owner, p) {
  open = { owner, p, loading: true, filter: '' };
  render();
  const mine = open;
  const r = await window.jam.do('tracks', { owner, uri: p.uri });
  if (open !== mine) return;
  Object.assign(open, { loading: false, error: r.error, tracks: r.data });
  render();
}

const trackRow = (t, onPlay, extra) => {
  const row = el('div', { className: `row${onPlay ? ' click' : ''}` }, art(el('div', { className: 'art' }), t.image),
    el('div', {}, el('b', { textContent: t.name }), el('small', { textContent: t.artists })), extra || el('span'), el('time', { textContent: t.duration ? clock(t.duration) : '' }));
  if (onPlay) { row.tabIndex = 0; row.ondblclick = onPlay; row.onkeydown = (e) => { if (e.key === 'Enter' && e.target === row) onPlay(); }; row.title = 'Double-click to play'; }
  return row;
};

function pane() {
  const node = $('pane');
  if (tab === 'next') {
    const list = v.now?.upcoming || [];
    draw('pane', ['next', list.map((t) => t.uri)], node, () => (list.length ? list.map((t) => trackRow(t)) : [el('p', { className: 'empty', textContent: 'The queue is empty. Play a playlist, or add songs to the queue in Spotify.' })]));
    return;
  }
  if (open) {
    const { p, owner } = open;
    const key = `${owner}|${p.uri}`;
    draw('pane', ['open', key, open.loading, open.error, open.busy, open.filter, v.copies.includes(key)], node, () => {
      const head = el('div', { className: 'bar' }, btn('Back', () => { open = null; render(); }), el('h3', { textContent: p.name }));
      if (open.loading) return [head, el('p', { className: 'empty', textContent: `Loading ${p.count || ''} songs…` })];
      if (open.error) return [head, el('p', { className: 'empty', textContent: open.error })];
      const play = (i) => tap('play', { owner, uri: p.uri, tracks: open.tracks, index: i });
      const filter = el('input', { id: 'filter', placeholder: 'Find in playlist', value: open.filter });
      filter.setAttribute('aria-label', 'Find in playlist');
      filter.oninput = () => { open.filter = filter.value; const at = filter.selectionStart; render(); const n = $('filter'); n.focus(); n.setSelectionRange(at, at); };
      head.append(filter, btn('Play', () => play(0), 'go'));
      if (owner !== 'me') {
        const b = btn(open.busy ? 'Copying…' : v.copies.includes(key) ? 'Add new songs to my copy' : 'Copy to my Spotify', async () => {
          const mine = open; mine.busy = true; render();
          const r = await window.jam.do('import', { owner, uri: p.uri, name: p.name });
          mine.busy = false; render();
          toast(r.error || (r.data.added ? `${r.data.added} songs added to your Spotify` : 'Your copy already has every song'));
        });
        b.disabled = !!open.busy;
        head.append(b);
      }
      const q = open.filter.toLowerCase();
      const hits = open.tracks.map((t, i) => [t, i]).filter(([t]) => !q || `${t.name} ${t.artists} ${t.album}`.toLowerCase().includes(q));
      const rows = hits.slice(0, 500).map(([t, i]) => trackRow(t, () => play(i), btn('Queue', () => act('queue', { uri: t.uri }).then(() => toast(`Queued ${t.name}`)).catch(() => {}))));
      if (hits.length > 500) rows.push(el('p', { className: 'empty', textContent: `Showing 500 of ${hits.length}. Search to find the rest; Play uses the whole list.` }));
      if (!hits.length) rows.push(el('p', { className: 'empty', textContent: q ? 'No songs match.' : 'No playable songs here.' }));
      return [head, ...rows];
    });
    return;
  }
  const l = lists[tab] || { loading: true };
  draw('pane', ['lists', tab, l], node, () => {
    if (l.loading) return [el('p', { className: 'empty', textContent: 'Loading playlists…' })];
    if (l.error) return [el('div', { className: 'bar' }, el('p', { className: 'empty', textContent: l.error }), btn('Try again', () => load(tab)))];
    if (!l.items.length) return [el('p', { className: 'empty', textContent: 'No playlists yet.' })];
    const owner = tab;
    return l.items.map((p) => {
      const row = el('div', { className: 'row click', tabIndex: 0 }, art(el('div', { className: 'art' }), p.image), el('div', {}, el('b', { textContent: p.name }), el('small', { textContent: p.owner })), el('span'), el('time', { textContent: p.count ? `${p.count} songs` : '' }));
      row.onclick = () => look(owner, p);
      row.onkeydown = (e) => { if (e.key === 'Enter') look(owner, p); };
      return row;
    });
  });
}

function version() {
  const u = v.app.update;
  const text = { checking: 'checking for updates…', current: 'up to date', failed: 'could not check for updates', downloading: `downloading ${u?.version}, ${u?.percent}%`,
    ready: `${u?.version} installs when you stop listening together`, installing: `installing ${u?.version}, reopening in a moment…` }[u?.state];
  const line = `Version ${v.app.version}${text ? `: ${text}` : ''}`;
  if ($('version').textContent !== line) $('version').textContent = line;
}

function render() { if (!v) return; version(); people(); notice(); now(); lane(); tabs(); pane(); }

function frame() {
  if (v?.now?.track && !dragging) {
    const n = v.now;
    const pos = Math.min(n.track.duration, n.position + (n.paused ? 0 : Date.now() - n.ts));
    $('elapsed').textContent = clock(pos);
    $('total').textContent = clock(n.track.duration);
    $('bar').value = n.track.duration ? (pos / n.track.duration) * 1000 : 0;
  }
}
setInterval(frame, 200);

$('bar').oninput = () => { dragging = true; $('elapsed').textContent = clock(($('bar').value / 1000) * (v.now?.track?.duration || 0)); };
$('bar').onchange = () => { dragging = false; tap('seek', { ms: ($('bar').value / 1000) * (v.now?.track?.duration || 0) }); };
$('toggle').onclick = () => tap('toggle');
$('next').onclick = () => tap('next');
$('prev').onclick = () => tap('previous');
$('leave').onclick = () => tap('leave');
$('copy').onclick = () => act('copyCode').then(() => toast('Your code is copied. Send it to your friend.')).catch(() => {});
$('add').onsubmit = (e) => { e.preventDefault(); if ($('code').value.trim()) act('addFriend', { code: $('code').value }).then(() => { $('code').value = ''; }).catch(() => {}); };
$('open-settings').onclick = () => {
  $('s-name').value = v.me.name; $('s-trim').value = v.settings.trim; $('s-share').checked = v.settings.shareLibrary; $('s-auto').checked = v.settings.autoJoin;
  $('s-trim-out').textContent = `${v.settings.trim} ms`;
  $('settings').showModal();
};
$('s-trim').oninput = () => { $('s-trim-out').textContent = `${$('s-trim').value} ms`; tap('settings', { trim: Number($('s-trim').value) }); };
$('settings').onclose = () => tap('settings', { name: $('s-name').value, shareLibrary: $('s-share').checked, autoJoin: $('s-auto').checked });
document.addEventListener('keydown', (e) => { if (e.code === 'Space' && !e.target.closest('input,button,dialog')) { e.preventDefault(); tap('toggle'); } });

window.jam.onView((x) => { v = x; render(); });
act('view').then((x) => { v = x; render(); }).catch(() => {});
