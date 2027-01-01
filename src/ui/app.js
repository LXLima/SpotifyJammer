'use strict';
const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
// Same points in both, so one shape can turn into the other.
const PLAY = 'M7 4L13.6 8.1L13.6 15.9L7 20zM13.5 8L20 12L20 12L13.5 16z';
const PAUSE = 'M6 4L10 4L10 20L6 20zM14 4L18 4L18 20L14 20z';
const BACK = 'M15.4 5.4 14 4l-8 8 8 8 1.4-1.4L8.8 12z';

let v = null;
let tab = 'next';
let open = null; // the playlist being looked at
let lists = {}; // owner -> playlists
let drawn = {};
let filter = ''; // typed above the list of playlists
const copying = new Set(); // owner|playlist, also while looking at something else
let sure = null; // the friend whose Remove was pressed once
let sureTimer;
let dragging = false;
let toastTimer;
const WINTER_ENDS = new Date(2027, 2, 1); // the theme is there for one winter only
let back = 0; // when Previous was last pressed, because then the songs move the other way

function toast(text, action) {
  const box = $('toast');
  const close = () => box.classList.remove('show', 'asks');
  // Never take a question away from under the pointer or the keyboard.
  const hide = () => { if (action && box.matches(':hover, :focus-within')) toastTimer = setTimeout(hide, 1000); else close(); };
  box.replaceChildren(el('span', { textContent: text }), ...(action ? [btn(action.name, () => { close(); action.run(); })] : []));
  box.classList.add('show');
  box.classList.toggle('asks', !!action);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hide, action ? 9000 : 4500);
}
const say = (text) => { $('say').textContent = text; };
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
  const had = node.contains(document.activeElement) ? document.activeElement : null;
  const label = had && nameOf(had);
  node.replaceChildren(...make());
  if (had && !had.isConnected) [...node.querySelectorAll(had.tagName)].find((n) => nameOf(n) === label)?.focus({ preventScroll: true });
}
const nameOf = (n) => n.getAttribute('aria-label') || n.textContent;
function icon(kind, label, path, fn) {
  const b = btn('', fn, 'icon');
  b.append(glyph(path)); b.dataset.do = kind; b.title = label;
  return b;
}

const face = (name) => el('span', { className: 'face', textContent: initial(name) });
const met = new Set(); // whose row has been on screen
const blocked = (f) => !f.online && /HOLEPUNCH/.test(f.error || '');
function people() {
  const ready = v.spotify === 'ready';
  const shut = new Set((v.room?.members || []).filter((m) => m.ready === false).map((m) => m.id));
  const lost = v.room?.lost ? [v.room.host] : v.room?.away.map((m) => m.id) || [];
  const inRoom = v.room ? [v.room.host, ...v.room.members.map((m) => m.id)] : [];
  const data = [v.friends.map((f) => [f.id, f.name, f.status, f.online, blocked(f)]), v.requests, v.invites, inRoom, v.room?.invited, v.room?.role, [...shut], ready, sure, lost];
  draw('people', data, $('people'), () => {
    const rows = v.requests.map((r) => {
      const row = el('div', { className: 'person on calls' }, face(r.name), el('b', { textContent: r.name }), el('small', { textContent: 'wants to be friends' }),
        el('div', { className: 'acts' }, btn('Accept', () => tap('accept', { id: r.id }), 'go'), btn('Decline', () => tap('decline', { id: r.id }))));
      row.dataset.asks = r.id;
      return row;
    });
    for (const f of v.friends) {
      const together = inRoom.includes(f.id);
      const invited = v.invites.includes(f.id);
      const status = f.status === 'outgoing' ? 'They need to open SpotifyJammer and accept'
        : lost.includes(f.id) ? 'Reconnecting…' : blocked(f) ? 'Could not connect directly. Try another network or a phone hotspot.'
          : !f.online ? 'Offline' : shut.has(f.id) ? 'Their Spotify is not open' : together ? 'Listening with you' : invited ? 'Wants you to listen along' : 'Online';
      const acts = [];
      const start = (text, name) => { const b = btn(text, () => tap(name, { id: f.id }), 'go'); b.disabled = !ready; return b; };
      if (f.online && !together) {
        if (invited) acts.push(start('Join', 'join'));
        else if (v.room?.invited.includes(f.id)) acts.push(btn('Invite again', () => tap('invite', { id: f.id })));
        else if (v.room?.role !== 'guest') acts.push(start('Listen together', 'invite'));
      }
      const why = acts.some((b) => b.disabled) ? el('small', { textContent: 'Connect Spotify first' }) : null;
      if (!together) acts.push(btn(sure === f.id ? 'Really remove?' : 'Remove', () => {
        const again = sure === f.id;
        clearTimeout(sureTimer);
        sure = again ? null : f.id;
        if (again) tap('removeFriend', { id: f.id }); else sureTimer = setTimeout(() => { sure = null; render(); }, 4000);
        render();
        [...$('people').children].find((n) => n.dataset.friend === f.id)?.querySelector('.quiet')?.focus();
      }, sure === f.id ? 'quiet sure' : 'quiet'));
      const line = el('small', { textContent: status });
      if (status === 'Online') line.dataset.rtt = f.id;
      const row = el('div', { className: `person${f.online ? ' on' : ''}${together ? ' with' : invited ? ' calls' : ''}` }, face(f.name), el('b', { textContent: f.name }), line, why, acts.length ? el('div', { className: 'acts' }, ...acts) : null);
      row.dataset.friend = f.id;
      rows.push(row);
    }
    if (!rows.length) rows.push(el('p', { className: 'empty', textContent: 'Send your code to a friend and paste theirs below. One of you adding the other is enough.' }));
    return rows;
  });
  [...$('people').querySelectorAll('.person')].forEach((n, i) => {
    const id = n.dataset.friend || `?${n.dataset.asks}`;
    if (!met.has(id)) move(n, [{ opacity: 0, translate: '-16px 0', offset: 0 }], 500, { delay: 40 * i, fill: 'backwards' });
    met.add(id);
  });
  $('my-name').textContent = v.me.name;
  $('my-face').textContent = $('here').textContent = initial(v.me.name);
  // Changes all the time, so it must not redraw the buttons next to it.
  for (const n of $('people').querySelectorAll('[data-rtt]')) {
    const rtt = v.rtts[n.dataset.rtt];
    n.textContent = `Online${rtt == null ? '' : `, ${Math.max(1, Math.round(rtt / 2))} ms away`}`;
  }
}

const NOTICES = {
  searching: null, ready: null,
  starting: ['Connecting to Spotify…'],
  missing: ['Spotify for desktop is not installed on this PC. Install it from spotify.com, then come back.'],
  closed: ['Spotify is closed.', 'Open Spotify'],
  'needs-restart': ['Spotify was opened on its own, so it has to reopen before you can listen together. Press play again afterwards. To avoid this, open Spotify from here.', 'Reopen Spotify'],
  failed: ['Sign in to Spotify if it asks. SpotifyJammer connects by itself.', 'Try again'],
};
const ENDED = 'The session ended.';
let told = false;
function notice() {
  // Nothing went wrong and nothing needs doing, so this one passes by itself.
  if (v.problem !== ENDED) told = false;
  else if (!told) { told = true; toast(ENDED); window.jam.do('dismissProblem'); }
  const problem = v.problem !== ENDED && v.problem;
  const n = NOTICES[v.spotify] || (problem ? [problem, 'Dismiss', 'dismissProblem'] : null);
  $('notice').hidden = !n;
  if (!n) return;
  $('notice').firstElementChild.textContent = n[0];
  const b = $('notice').lastElementChild;
  b.hidden = !n[1];
  b.textContent = n[1] || '';
  b.onclick = () => tap(n[2] || 'launch');
}

function now() {
  const t = v.now?.track;
  const dir = Date.now() - back < 3000 ? -1 : 1;
  const waiting = v.room?.waiting.length;
  words($('title'), v.now?.ad ? (v.now.voice ? 'Your DJ is talking' : 'Advert') : t?.name || 'Nothing playing', dir);
  words($('artist'), waiting ? (v.now?.voice ? 'Only you hear this. Then you both carry on' : 'Waiting for an advert or a DJ to finish, then you both carry on') : t ? [t.artists, t.album].filter(Boolean).join(' · ') : 'Search for a song, or play one of your playlists', dir);
  showCover(t?.image || '', dir);
  const paused = v.now?.paused !== false;
  document.body.classList.toggle('paused', paused);
  $('toggle').querySelector('path').setAttribute('d', paused ? PLAY : PAUSE);
  $('toggle').setAttribute('aria-label', paused ? 'Play' : 'Pause');
  for (const id of ['toggle', 'prev', 'next', 'bar']) $(id).disabled = !t || v.spotify !== 'ready';
}

// ---- volume: only what you hear yourself ----
let loud = null; // { to, at }: set here just now, while Spotify may still report the old one
let loudSent = 0;
let loudTimer;
let before = 0; // what Mute goes back to
const loudness = () => (loud && Date.now() - loud.at < 900 ? loud.to : Math.round((v.volume || 0) * 100));
function volume() {
  const at = loudness();
  before ||= at;
  for (const id of ['volume', 'mute']) $(id).disabled = v.spotify !== 'ready' || v.volume === null;
  $('volume').value = at;
  $('volume').style.setProperty('--p', at / 100);
  $('volume').setAttribute('aria-valuetext', `${at}%`);
  $('mute').dataset.level = Math.ceil(at / 50);
  $('mute').title = at ? 'Mute' : 'Unmute'; $('mute').setAttribute('aria-label', $('mute').title);
}
function setVolume(to) {
  if (!v || $('volume').disabled) return;
  loud = { to: Math.min(100, Math.max(0, Math.round(to))), at: Date.now() };
  volume();
  clearTimeout(loudTimer);
  loudTimer = setTimeout(() => { // while the slider moves, a few times a second is plenty
    loudSent = Date.now();
    tap('volume', { to: loud.to / 100 });
    loudTimer = setTimeout(volume, 950); // from then on, what Spotify says
  }, Math.max(0, loudSent + 40 - Date.now()));
}

let heard = null; // the last change to the music that we know of
function lane() {
  const r = v.room;
  $('lane').hidden = !r;
  document.body.classList.toggle('together', !!r);
  if (!r) { heard = null; return; }
  const lost = r.lost || (r.away.length > 0 && !r.members.length);
  const others = [...r.members, ...r.away.map((m) => ({ ...m, drift: null }))];
  const all = [{ id: v.me.id, name: 'You', drift: r.drift, color: '#ffc53d' }, ...others.map((m) => ({ ...m, color: '#ff7f6e' }))];
  const known = all.filter((m) => m.drift !== null);
  const gap = known.length > 1 ? Math.round(Math.max(...known.map((m) => m.drift)) - Math.min(...known.map((m) => m.drift))) : null;
  const shut = others.find((m) => m.ready === false);
  $('gap').textContent = lost ? `Reconnecting to ${others.find((m) => m.id === r.host)?.name || others[0]?.name || 'your friend'}…` : !others.length ? (r.role === 'guest' ? 'Joining…' : 'Waiting for your friend') : shut ? `${shut.name}'s Spotify is not open` : !r.dj ? 'Play a song to begin' : gap === null ? 'Lining up…' : v.now?.paused ? 'Paused together' : `${gap} ms apart`;
  const dj = r.dj === v.me.id ? 'your' : others.find((m) => m.id === r.dj)?.name;
  $('dj').textContent = lost ? 'The music carries on here' : !dj ? '' : dj === 'your' ? 'Playing from your queue' : `Playing from ${dj}'s queue`;
  draw('there', others.map((m) => [m.id, m.name]), $('there'), () => (others.length ? others.map((m) => face(m.name)) : [el('span', { className: 'face gone' })]));
  strum(all, !!r.dj && !v.now?.paused, others.length > 0 && !lost);
  $('there').classList.toggle('lost', !!lost);
  // Songs that follow each other by themselves were nobody's doing.
  if (r.last && heard !== null && heard !== r.last.rev && others.length && !lost && !['advance', 'queue'].includes(r.last.kind)) spark(r.last.by === v.me.id);
  heard = r.last?.rev ?? null;
}

// ---- a moment ahead of Spotify ----
// Spotify needs a while to skip, and then reports the new song before the queue behind it. So a
// change shows right away, and stays until Spotify agrees or clearly does something else.
let fact = null; // what was reported last
let hop = null; // { track, upcoming, via: songs we may still see on the way, at, until }
let hopTimer;
const past = []; // the songs before this one, for Previous
const agrees = (list, guess) => !guess.length || (list.length > 0 && guess.every((t, i) => i >= list.length || list[i].uri === t.uri));

function ahead(x) {
  const n = x.now; const time = Date.now();
  if (hop && (x.spotify !== 'ready' || !n?.track || n.ad || time > hop.until)) hop = null;
  if (!hop) return x;
  const here = n.track.uri === hop.track.uri;
  if (!here && !hop.via.has(n.track.uri)) { hop = null; return x; }
  // Even when all is well we watch a little longer: the old queue may still come by.
  if (here && !hop.landed) { hop.landed = true; hop.until = Math.min(hop.until, time + 900); }
  if (here && agrees(n.upcoming, hop.upcoming) && !hop.via.has(n.track.uri)) return x;
  const where = here && !hop.via.has(n.track.uri) ? {} : { paused: false, position: time - hop.at, ts: time };
  return { ...x, now: { ...n, track: hop.track, upcoming: hop.upcoming, ...where } };
}
function update(x = fact) {
  const old = real(); const was = v?.now?.track;
  fact = x;
  v = ahead(x);
  const t = v.now?.track;
  if (was && t && was.uri !== t.uri) {
    // The next song began by itself, or your friend skipped, and the queue still has to follow.
    if (!hop && old[0]?.uri === t.uri && v.now.upcoming[0]?.uri === t.uri) { hop = { track: t, upcoming: old.slice(1), via: new Set(), landed: true, at: Date.now(), until: Date.now() + 900 }; v = ahead(x); }
    if (past[past.length - 1]?.uri === t.uri) past.pop(); else past.push(was);
    if (past.length > 30) past.shift();
  }
  clearTimeout(hopTimer);
  if (hop) hopTimer = setTimeout(update, hop.until - Date.now() + 5);
  rename(old); settle(); render();
  prepare([...upNext().slice(0, 3), past[past.length - 1]].map((s) => s?.image).filter(Boolean));
}
function foresee(track, upcoming, ms = 4000) {
  if (!track?.name || v.spotify !== 'ready' || !v.now?.track || v.now.ad) return;
  const via = hop?.via || new Set();
  via.add(v.now.track.uri);
  hop = { track, upcoming, via, at: Date.now(), until: Date.now() + ms };
  jump = null;
  update();
}
const giveUp = () => { hop = null; update(); };
function skip() {
  back = 0;
  const [t] = upNext(); const list = [...real()];
  if (t) { const i = spot(list, t); if (i >= 0) list.splice(i, 1); foresee(t, list); }
  act('next').catch(giveUp);
}
// Like Spotify: a song that has been going for a while starts over first.
function previous() {
  back = Date.now();
  const t = v.now?.track; const list = [...real()];
  if (t && playhead() > 3000) { jump = { ms: 0, at: back, uri: t.uri }; frame(); sing(); } else if (t && past.length) {
    const i = list.findIndex((x) => !x.queued);
    list.splice(i < 0 ? list.length : i, 0, { ...t, uid: '', queued: false });
    foresee(past[past.length - 1], list, 2000);
  }
  act('previous').catch(giveUp);
}

// ---- reactions: six beads on the cord, or the keys 1 to 6 ----
let reachable = false; // someone is there to see them
let reacted = 0;
let offered;
const others = () => (v?.room ? [...v.room.members, ...v.room.away] : []);
function beads() {
  const on = !!v.room && v.room.members.length > 0 && !v.room.lost;
  draw('beads', Object.keys(v.reactions), $('beads'), () => Object.entries(v.reactions).map(([e, name], i) => {
    const b = btn(e, () => { move(b, [{ scale: 0.7 }, { scale: 1 }], 380); send(e); });
    b.title = `${name} (${i + 1})`; b.setAttribute('aria-label', name); b.style.setProperty('--i', i);
    return b;
  }));
  $('beads').inert = !on;
  $('lane').classList.toggle('reachable', on);
  if (on && !reachable) offer(7000);
  reachable = on;
}
// Bring the beads out for a moment, so that they are found, and at hand for an answer.
function offer(ms) {
  $('lane').classList.add('offer');
  clearTimeout(offered);
  offered = setTimeout(() => $('lane').classList.remove('offer'), ms);
}
let toldOld = '';
function send(e) {
  if (!reachable || performance.now() - reacted < 110) return;
  reacted = performance.now();
  react(e, $('here'), true); // right away: nothing to wait for
  tap('react', { e });
  const old = v.room.members.find((m) => !m.reacts);
  if (old && toldOld !== old.id) { toldOld = old.id; toast(`${old.name} needs a newer SpotifyJammer to see reactions. It updates by itself after this session.`); }
}
window.jam.onReaction(({ e, by }) => {
  const i = others().findIndex((m) => m.id === by);
  if (i < 0) return;
  react(e, $('there').children[i], false);
  offer(4000);
  say(`${others()[i].name}: ${v.reactions[e]}`);
});

function tabs() {
  const owners = v.friends.filter((f) => f.online);
  if (!['next', 'search', 'lyrics', 'me'].includes(tab) && !owners.some((f) => f.id === tab)) { tab = 'next'; open = null; }
  draw('tabs', [owners.map((f) => [f.id, f.name]), tab], $('tabs'), () =>
    [['next', 'Up next'], ['search', 'Search'], ['lyrics', 'Lyrics'], ['me', 'My playlists'], ...owners.map((f) => [f.id, `${f.name}'s playlists`])].map(([id, name]) => {
      const b = btn(name, () => show(id));
      b.classList.toggle('on', id === tab);
      if (id === tab) b.setAttribute('aria-current', 'page');
      return b;
    }));
  ink();
}
// The pill behind the current tab slides along.
let inked = '';
function ink() {
  const b = $('tabs').querySelector('.on');
  const at = `${b.offsetLeft} ${b.offsetWidth}`;
  if (at === inked) return;
  inked = at;
  $('tabs').style.setProperty('--x', `${b.offsetLeft}px`);
  $('tabs').style.setProperty('--w', `${b.offsetWidth}px`);
  b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
new ResizeObserver(() => { if (v) ink(); }).observe($('tabs'));

let from = 0; // the side the next page comes in from
function show(id) {
  const all = [...$('tabs').children]; const old = all.findIndex((b) => b.classList.contains('on'));
  tab = id; open = null; drawn.pane = null; filter = '';
  if (id === 'lyrics') askAgain();
  tabs();
  from = Math.sign([...$('tabs').children].findIndex((b) => b.classList.contains('on')) - old) * 26;
  render();
  $('pane').scrollTop = 0;
  if (id === 'lyrics') follow(false);
  else if (id === 'search') $('find-song').select();
  else if (id !== 'next') load(id);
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
  open = { owner, p, loading: true, filter: '', from: $('pane').scrollTop };
  from = 26;
  render();
  $('pane').scrollTop = 0;
  const mine = open;
  const r = await window.jam.do('tracks', { owner, uri: p.uri });
  if (open !== mine) return;
  Object.assign(open, { loading: false, error: r.error, tracks: r.data });
  render();
}

// A click selects a song and brings out its Play button; a double click plays it.
function trackRow(t, i, play) {
  const go = btn('', play, 'play');
  go.append(glyph(PLAY)); go.setAttribute('aria-label', `Play ${t.name}`);
  const row = el('div', { className: 'row click song' }, art(el('div', { className: 'art' }, go), small(t.image)),
    el('div', {}, el('b', { textContent: t.name }), el('small', { textContent: t.artists })),
    el('div', { className: 'acts' }, btn('Queue', (e) => enqueue(t, e.currentTarget), 'quiet')), el('time', { textContent: t.duration ? clock(t.duration) : '' }));
  row.tabIndex = 0;
  row.dataset.uri = t.uri;
  row.classList.toggle('picked', open?.picked === i);
  row.addEventListener('focusin', () => {
    for (const r of $('pane').querySelectorAll('.picked')) r.classList.remove('picked');
    row.classList.add('picked');
    if (open) open.picked = i;
  });
  row.ondblclick = (e) => { if (!e.target.closest('button')) play(); };
  row.onkeydown = (e) => { if (e.key === 'Enter' && e.target === row) play(); else step(row, e); };
  return row;
}
const adding = new Set(); // queued a moment ago, and not in the queue yet
function mark() {
  const waits = new Set([...upNext().filter((t) => t.queued).map((t) => t.uri), ...adding]);
  for (const r of $('pane').querySelectorAll('.song')) {
    r.classList.toggle('live', r.dataset.uri === v.now?.track?.uri);
    const b = r.querySelector('.acts button'); const text = waits.has(r.dataset.uri) ? 'Queued' : 'Queue';
    if (b.textContent !== text) b.textContent = text;
  }
}
// Grey shapes where songs or lines will be.
const bones = (what, ...kids) => { const n = el('div', { className: 'bones' }, ...kids); n.setAttribute('role', 'status'); n.setAttribute('aria-label', what); return n; };
const long = (n, i) => { n.style.setProperty('--long', `${34 + ((i * 29) % 41)}%`); return n; };
const rowBones = (what) => bones(what, ...Array.from({ length: 9 }, (_, i) => long(el('div', { className: 'row' }, el('div', { className: 'art' }), el('div', {}, el('b'), el('small'))), i)));
// A list of hundreds of songs would hold everything up if it were built at once. So it starts with
// what fits on the screen, and the rest is there before you have scrolled to it.
const AT_ONCE = 30;
const HEIGHT = 58; // of a row
function growing(count, make) {
  const more = (from, n) => Array.from({ length: Math.min(n, count - from) }, (_, i) => make(from + i));
  const rows = more(0, AT_ONCE);
  let built = rows.length;
  if (built === count) return rows;
  const rest = el('div', { className: 'rest' }); // keeps the scrollbar honest
  const fit = () => { rest.style.height = `${(count - built) * HEIGHT}px`; };
  fit();
  const near = new IntersectionObserver(([{ isIntersecting, boundingClientRect: at, rootBounds }]) => {
    if (!rest.isConnected) { near.disconnect(); return; }
    if (!isIntersecting) return;
    const next = more(built, Math.max(AT_ONCE, Math.ceil((rootBounds.bottom - at.top) / HEIGHT)));
    built += next.length;
    rest.before(...next);
    fit();
    mark();
    near.disconnect();
    if (built < count) near.observe(rest); else rest.remove(); // look again: it may still be near
  }, { root: $('pane'), rootMargin: '900px' });
  near.observe(rest);
  return [...rows, rest];
}
// The arrow keys move between rows.
function step(row, e) {
  if (e.altKey || e.ctrlKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return false;
  const rows = [...$('pane').querySelectorAll('.row')];
  const to = rows.indexOf(row) + (e.key === 'ArrowUp' ? -1 : 1);
  if (to < 0) $('find-song')?.focus(); else rows[to]?.focus();
  e.preventDefault();
  return true;
}
const finder = (id, label, value, set) => {
  const n = el('input', { id, placeholder: label, value });
  n.setAttribute('aria-label', label);
  n.oninput = () => { set(n.value); const at = n.selectionStart; render(); const now = $(id); now.focus(); now.setSelectionRange(at, at); };
  return n;
};

async function enqueue(t, from) {
  const keys = from.matches('button:focus-visible'); // not from the search box: you may be typing the next one
  const add = async (force) => {
    adding.add(t.uri); mark();
    const done = () => { adding.delete(t.uri); mark(); };
    try { const r = await act('queue', { uri: t.uri, force }); if (r?.duplicate) done(); else setTimeout(done, 3000); return r; } catch (e) { done(); throw e; }
  };
  try {
    const r = await add(false);
    if (!r?.duplicate) { toast(`${r.playing ? 'Playing' : 'Queued'} ${t.name}`); return; }
    toast(v.now?.track?.uri === t.uri ? `Playing now: ${t.name}` : `Already up next: ${t.name}`, { name: 'Add anyway', run: () => {
      if (keys && from.isConnected) from.focus();
      add(true).then(() => toast(`Queued ${t.name} again`)).catch(() => {});
    } });
    if (keys) $('toast').querySelector('button').focus();
  } catch { /* act has said why */ }
}

// Spotify's DJ has no songs to look at: it makes them up while it plays.
function djRow(p) {
  const start = () => { toast('Starting your DJ…'); act('playDj', { uri: p.uri }).then(() => $('toast').classList.remove('show')).catch(() => {}); };
  const go = btn('', start, 'play');
  go.append(glyph(PLAY)); go.setAttribute('aria-label', `Play ${p.name}`);
  const row = el('div', { className: 'row click', tabIndex: 0 }, art(el('div', { className: 'art' }, go), p.image),
    el('div', {}, el('b', { textContent: p.name }), el('small', { textContent: 'Picks songs for you. Only you hear it talk.' })));
  row.onclick = start;
  row.onkeydown = (e) => { if (e.key === 'Enter' && e.target === row) start(); else step(row, e); };
  return row;
}

// ---- search ----
let typed = '';
let found = null; // { q, loading?, error?, tracks?, of: what those tracks answer }
let findTimer;
const answers = new Map(); // so that taking back a letter costs nothing
const asked = new Map(); // on their way
async function answer(q) {
  if (answers.has(q)) return { data: answers.get(q) };
  if (!asked.has(q)) asked.set(q, window.jam.do('search', { q }).finally(() => asked.delete(q)));
  const r = await asked.get(q);
  if (r.data) answers.set(q, r.data);
  if (answers.size > 40) answers.delete(answers.keys().next().value);
  return r;
}
function find(text, pause = 200) {
  typed = text;
  clearTimeout(findTimer);
  const q = text.trim().toLowerCase();
  if (found?.q === q && !found.error) return;
  if (!q || answers.has(q)) { found = q ? { q, of: q, tracks: answers.get(q) } : null; render(); $('pane').scrollTop = 0; return; }
  findTimer = setTimeout(async () => {
    const mine = found = { q, loading: true, tracks: found?.tracks, of: found?.of };
    render();
    const r = await answer(q);
    if (found !== mine) return;
    found = r.error ? { q, error: r.error } : { q, of: q, tracks: r.data };
    render();
    $('pane').scrollTop = 0;
  }, pause);
}
// Type, Enter, and the first song found is queued. The next one can be typed right away.
async function queueFirst(box) {
  const q = box.value.trim().toLowerCase();
  find(box.value, 0);
  if (!q) return;
  box.select();
  const [t] = (await answer(q)).data || [];
  if (t) enqueue(t, box);
}
function searchPane(node) {
  draw('pane', ['search'], node, () => {
    drawn.found = null;
    const box = el('input', { id: 'find-song', placeholder: 'Search for a song', value: typed, autocomplete: 'off', spellcheck: false, maxLength: 200 });
    box.setAttribute('aria-label', 'Search for a song');
    box.oninput = () => find(box.value);
    box.onkeydown = (e) => {
      if (e.key === 'Enter') { if (!e.repeat) queueFirst(box); } else if (e.ctrlKey) return;
      else if (e.key === 'ArrowDown') { e.preventDefault(); $('found').querySelector('.row[tabindex]')?.focus(); }
      else if (e.key === 'Escape' && box.value) { box.value = ''; find(''); }
    };
    return [el('div', { className: 'bar' }, box), el('div', { id: 'found' })];
  });
  const f = found; const ready = v.spotify === 'ready';
  $('found').classList.toggle('stale', !!(f?.loading && f.tracks));
  draw('found', [ready, f?.of, f?.error, !!f?.tracks, !!f?.loading && !f.tracks], $('found'), () => {
    if (!ready && !f?.tracks) return [blank('Waiting for Spotify', 'You can search once Spotify is connected.')];
    if (!f) return [blank('Find any song', 'Type a song and press Enter to queue the first one found. In a session it is in the queue for everyone.')];
    if (f.error) return [blank('Could not search', f.error, btn('Try again', () => find(typed, 0)))];
    if (!f.tracks) return [rowBones('Searching')];
    if (!f.tracks.length) return [blank('Nothing found', 'Try fewer words, or only the artist.')];
    enter($('found'), '.row');
    return f.tracks.map((t, i) => trackRow(t, i, () => playFound(t)));
  });
}
// Plays right away, and what was up next still follows.
function playFound(t) {
  back = 0;
  const list = upNext(); const rest = list.filter((x) => !x.queued && x.uri !== t.uri);
  foresee(t, [...list.filter((x) => x.queued), ...rest]);
  act('play', { owner: 'search', tracks: [t, ...rest], index: 0 }).catch(giveUp);
}

// ---- up next ----
// An entry is a song plus its uid, because the same song can be in the queue twice. Edits
// show at once and are laid over what Spotify reports until it reports them too.
let edits = [];
let editTimer;
let drag = null;
const isEntry = (a, b) => a.uri === b.uri && (a.uid || '') === (b.uid || '');
const spot = (list, e) => list.findIndex((t) => isEntry(t, e));
const order = (list) => list.map((t) => `${t.uid || ''}|${t.uri}`).join();
const real = () => v?.now?.upcoming || [];
const upNext = () => edits.reduce(applyEdit, real());

function applyEdit(list, e) {
  const i = spot(list, e);
  if (i < 0) return list;
  const rest = list.filter((_, k) => k !== i);
  if (e.op === 'remove') return rest;
  let to = e.before ? spot(rest, e.before) : rest.findIndex((t) => !t.queued);
  if (e.before && to < 0) return list;
  if (to < 0) to = rest.length;
  rest.splice(to, 0, { ...list[i], queued: e.before ? !!rest[to].queued : true });
  return rest;
}
const changes = (list, e) => order(applyEdit(list, e)) !== order(list);

function edit(op, t, before = null) {
  const e = { op, uri: t.uri, uid: t.uid || '', before: before && { uri: before.uri, uid: before.uid || '' } };
  if (!v.queue?.editable || !changes(upNext(), e)) return;
  // Several quick steps with one song: only where it ends up matters.
  const last = edits[edits.length - 1];
  if (op === 'move' && last?.op === 'move' && !last.sent && isEntry(last, e)) edits.pop();
  edits.push(e);
  settle();
}

// Sends edits one at a time and lets go of each once Spotify's own list agrees.
function settle() {
  const time = Date.now();
  const list = real();
  edits.forEach((e, i) => { if (e.sent && !e.done && !changes(list, e)) for (const x of edits.slice(0, i + 1)) x.done ||= time; });
  if (edits.some((e) => e.sent && !e.done && time - e.sent > 6000)) { edits = []; toast('Spotify did not make that change'); }
  // Kept a little longer than needed: Spotify's list can flicker back while it catches up.
  edits = edits.filter((e) => !e.done || time - e.done < 600);
  const e = edits.find((x) => !x.sent);
  if (e && !edits.some((x) => x.sent && !x.done && time - x.sent < 1500)) {
    e.sent = time;
    const args = { uri: e.uri, uid: e.uid };
    act(e.op === 'remove' ? 'queueRemove' : 'queueMove', e.op === 'remove' ? args : { ...args, before: e.before })
      .catch(() => { edits = edits.filter((x) => x !== e && x.sent); render(); });
  }
  clearTimeout(editTimer);
  if (edits.length) editTimer = setTimeout(() => { settle(); render(); }, 200);
}
// Moving a song can give it a new uid. Edits still waiting have to follow it.
function rename(old) {
  const list = real();
  for (const e of edits) {
    if (!e.sent || e.done || e.op !== 'move' || spot(list, e) >= 0 || spot(old, e) < 0) continue;
    const fresh = list.filter((t) => t.uri === e.uri && spot(old, t) < 0);
    if (fresh.length !== 1) continue;
    for (const x of edits) if (!x.sent) for (const ref of [x, x.before]) if (ref && isEntry(ref, e)) ref.uid = fresh[0].uid || '';
  }
}

const moveTo = (t, before) => edit('move', t, before);
function moveLast(t) { // "after the last one" cannot be asked for, so the last one steps in front instead
  const list = upNext(); const i = spot(list, t); const last = list[list.length - 1];
  if (i < 0 || isEntry(last, t)) return;
  if (i < list.length - 2) moveTo(t, last);
  moveTo(last, t);
}
const does = {
  up: (t, list, i) => { if (i > 0) moveTo(t, list[i - 1]); },
  down: (t, list, i) => {
    const [next, after] = list.slice(i + 1);
    if (!next) return;
    if (next.queued && !after?.queued) moveTo(t, null); else if (after) moveTo(t, after); else moveLast(t);
  },
  top: (t, list, i) => { if (i > 0) moveTo(t, list[0].queued ? list[0] : null); },
  remove: (t) => edit('remove', t),
};
function doTo(row, what) {
  const t = row.entry; const list = upNext(); const i = spot(list, t);
  if (i < 0 || !v.queue?.editable) return;
  does[what](t, list, i);
  const to = spot(upNext(), t);
  render();
  if (to < 0) say(`Removed ${t.name}`); else if (to !== i) say(`${t.name} is now number ${to + 1}`);
  document.activeElement.closest('.q')?.scrollIntoView({ block: 'nearest' });
}

const TOOLS = [
  ['top', 'Play next', 'M5 4h14v2.4H5zM12 8.5l6.5 7H14V20h-4v-4.5H5.5z'],
  ['up', 'Move up', 'M12 7l7 8H5z'],
  ['down', 'Move down', 'M12 17l-7-8h14z'],
  ['remove', 'Remove', 'M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12 19 17.6 17.6 19 12 13.4 6.4 19 5 17.6 10.6 12 5 6.4z'],
];
function queueRow() {
  const row = el('div', { className: 'row slot q' }, el('span', { className: 'n' }), el('div', { className: 'art' }),
    el('div', {}, el('b'), el('small', {}, el('span'), el('em'))),
    el('div', { className: 'edit' }, ...TOOLS.map(([kind, label, path]) => icon(kind, label, path, () => doTo(row, kind)))),
    el('time'));
  row.setAttribute('role', 'listitem');
  row.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown Delete');
  row.onfocus = () => { for (const r of $('pane').querySelectorAll('.q')) reach(r, r === row); };
  row.onkeydown = (e) => {
    const up = e.key === 'ArrowUp'; const down = e.key === 'ArrowDown';
    if ((up || down) && e.ctrlKey) return; // the volume
    if ((up || down) && e.altKey) doTo(row, up ? 'up' : 'down');
    else if (step(row, e)) return;
    else if (e.key === 'Delete') doTo(row, 'remove');
    else return;
    e.preventDefault();
  };
  return row;
}
// One row at a time is in the Tab order; the arrow keys move between rows.
function reach(row, on) { for (const n of [row, ...row.querySelectorAll('button')]) n.tabIndex = on ? 0 : -1; }

function fill(row, t, i, list) {
  row.entry = t;
  const others = list.flatMap((x, k) => (x.uri === t.uri && k !== i ? [k + 1] : []));
  const note = [v.now?.track?.uri === t.uri && 'Playing now', others.length && `Also at ${others.slice(0, 3).join(', ')}${others.length > 3 ? ' and more' : ''}`].filter(Boolean).join('. ');
  const sig = JSON.stringify([t, i, note, list.length]);
  if (row.sig === sig) return;
  row.sig = sig;
  const [n, cover, words, tools, time] = row.children;
  n.textContent = i + 1;
  art(cover, small(t.image));
  words.firstChild.textContent = t.name;
  words.lastChild.firstChild.textContent = t.artists;
  words.lastChild.lastChild.textContent = note;
  time.textContent = t.duration ? clock(t.duration) : '';
  for (const b of tools.children) {
    b.setAttribute('aria-label', `${b.title}: ${t.name}`);
    b.disabled = (i === 0 && ['up', 'top'].includes(b.dataset.do)) || (i === list.length - 1 && b.dataset.do === 'down');
  }
}

let shown = ''; // the order the rows are in
function queuePane(node) {
  draw('pane', ['next'], node, () => [
    el('p', { id: 'q-why', className: 'aside' }),
    el('div', { id: 'queue' }, ...[['q-hand', 'Queued by hand'], ['q-list', 'From the playlist']].map(([id, name]) => {
      const list = el('div', { id }); list.setAttribute('role', 'list'); list.setAttribute('aria-label', name);
      return el('section', {}, el('h3', { textContent: name }), list);
    }), el('div', { id: 'drop', hidden: true })),
    el('div', { id: 'q-none', className: 'blank' }, el('strong', { textContent: 'Nothing up next' }), el('p'), el('div', {}, btn('Search for a song', () => show('search'), 'go'), btn('Browse my playlists', () => show('me'))))]);
  const editable = !!v.queue?.editable;
  if (drag && !editable) { endDrag(false); return; }
  if (drag) return; // the list holds still under the pointer; the drop uses the latest one
  const list = upNext();
  $('q-why').textContent = (list.length && !editable && v.queue?.reason) || '';
  $('q-none').hidden = list.length > 0;
  $('q-none').children[1].textContent = v.spotify === 'ready' ? 'Find a song to queue, or play a playlist.' : 'Songs show up here once Spotify is connected.';
  $('q-none').lastChild.hidden = v.spotify !== 'ready';
  $('queue').classList.toggle('fixed', !editable);

  const old = [...node.querySelectorAll('.q')];
  const sig = order(list);
  const was = old.length && (sig !== shown || old.some((r) => r.landing)) ? places(old) : null;
  shown = sig;
  const focus = document.activeElement;
  const at = old.findIndex((r) => r.contains(focus));
  const free = new Set(old);
  const take = (test) => { for (const r of free) if (test(r)) { free.delete(r); return r; } return null; };
  // The same entry keeps its row, and also when only its uid changed.
  const exact = list.map((t) => take((r) => isEntry(r.entry, t)));
  const rows = list.map((t, i) => exact[i] || take((r) => r.entry.uri === t.uri) || queueRow());
  if (was && free.size <= 6) for (const r of free) if (was.get(r).top < innerHeight) slip(r, $('queue'), r.entry.uri === v.now?.track?.uri);
  for (const r of free) r.remove();
  let hand = list.findIndex((t) => !t.queued);
  if (hand < 0) hand = list.length;
  for (const [box, part] of [[$('q-hand'), rows.slice(0, hand)], [$('q-list'), rows.slice(hand)]]) {
    part.forEach((r, i) => { if (box.children[i] !== r) box.insertBefore(r, box.children[i] || null); });
    box.parentNode.hidden = !part.length;
  }
  rows.forEach((r, i) => fill(r, list[i], i, list));
  if (was && free.size === old.length) enter(node, '.q'); else if (was) glide(rows, was);
  if (at >= 0 && (document.activeElement !== focus || focus.disabled)) {
    const to = focus.isConnected && !focus.disabled ? focus : old[at].isConnected ? old[at] : rows[Math.min(at, rows.length - 1)] || $('tabs').firstChild;
    to.focus({ preventScroll: true });
  }
  const entry = rows.find((r) => r.contains(document.activeElement)) || rows.find((r) => r.tabIndex === 0) || rows[0];
  for (const r of rows) reach(r, r === entry);
}

// ---- dragging a row ----
function dropLines() {
  const lines = [];
  for (const box of [$('q-hand'), $('q-list')]) {
    const rows = [...box.children];
    for (const r of rows) lines.push({ y: r.getBoundingClientRect().top, before: r.entry });
    if (rows.length) lines.push({ y: rows[rows.length - 1].getBoundingClientRect().bottom, before: null, last: box.id === 'q-list' });
  }
  return lines;
}
function aim() {
  const line = dropLines().reduce((a, b) => (Math.abs(b.y - drag.y) < Math.abs(a.y - drag.y) ? b : a));
  const list = [...$('pane').querySelectorAll('.q')].map((r) => r.entry);
  const stays = line.last ? isEntry(list[list.length - 1], drag.entry) : !changes(list, { op: 'move', uri: drag.entry.uri, uid: drag.entry.uid, before: line.before });
  drag.to = stays ? null : line;
  $('drop').hidden = stays;
  $('drop').style.top = `${line.y - $('queue').getBoundingClientRect().top}px`;
  drag.ghost.style.transform = `translate(${drag.x + 14}px,${drag.y + 10}px)`;
}
function startDrag() {
  drag.on = true;
  drag.ghost = el('div', { id: 'ghost' }, art(el('div'), drag.entry.image), el('span', { textContent: drag.entry.name }));
  document.body.append(drag.ghost);
  move(drag.ghost, [{ opacity: 0, scale: 0.9, offset: 0 }], 260);
  drag.row.classList.add('lifted');
  document.body.classList.add('moving');
  $('pane').setPointerCapture(drag.pointer);
  drag.timer = setInterval(() => { // near an edge the list scrolls along
    const box = $('pane').getBoundingClientRect();
    const by = drag.y < box.top + 44 ? drag.y - box.top - 44 : drag.y > box.bottom - 44 ? drag.y - box.bottom + 44 : 0;
    if (by) { $('pane').scrollTop += Math.max(-14, Math.min(14, by / 3)); aim(); }
  }, 16);
}
function endDrag(drop) {
  const d = drag;
  drag = null;
  if (!d?.on) return;
  clearInterval(d.timer);
  if (drop && d.to) d.row.landing = d.ghost.getBoundingClientRect(); // it glides into place from here
  d.ghost.remove();
  d.row.classList.remove('lifted');
  document.body.classList.remove('moving');
  $('drop').hidden = true;
  const list = upNext();
  if (drop && d.to && spot(list, d.entry) >= 0) {
    // What we aimed at may have started playing meanwhile: use the next one still there.
    const rows = [...$('pane').querySelectorAll('.q')].map((r) => r.entry);
    const before = d.to.before && rows.slice(spot(rows, d.to.before)).find((t) => !isEntry(t, d.entry) && spot(list, t) >= 0);
    if (d.to.last || (d.to.before && !before)) moveLast(d.entry); else moveTo(d.entry, before);
    say(`${d.entry.name} is now number ${spot(upNext(), d.entry) + 1}`);
  }
  render();
}
$('pane').addEventListener('pointerdown', (e) => {
  const row = e.target.closest('.q');
  if (!row || e.button !== 0 || e.target.closest('button') || !v.queue?.editable) return;
  drag = { row, entry: row.entry, pointer: e.pointerId, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY };
});
window.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.pointer) return;
  if (!(e.buttons & 1)) { endDrag(false); return; }
  drag.x = e.clientX; drag.y = e.clientY;
  if (!drag.on && Math.hypot(drag.x - drag.x0, drag.y - drag.y0) > 5) startDrag();
  if (drag.on) aim();
});
window.addEventListener('pointerup', () => endDrag(true));
window.addEventListener('pointercancel', () => endDrag(false));
window.addEventListener('blur', () => endDrag(false));
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drag?.on) { e.preventDefault(); endDrag(false); } }, true);

// ---- lyrics ----
const lyrics = new Map(); // song uri -> { loading } | { none } | { error } | { synced, provider, lines }
let line = -1; // the one being sung
let held = 0; // no scrolling along until then, because someone is reading elsewhere
let lineTimer;

function askAgain() { for (const [uri, l] of lyrics) if (l.none || l.error) lyrics.delete(uri); }
function fetchLyrics(uri) {
  if (lyrics.has(uri)) return;
  const asked = { loading: true };
  lyrics.set(uri, asked);
  if (lyrics.size > 20) lyrics.delete(lyrics.keys().next().value);
  setTimeout(async () => { // songs skipped past quickly are not worth asking for
    if (lyrics.get(uri) !== asked) return;
    if (v.now?.track?.uri !== uri || tab !== 'lyrics') { lyrics.delete(uri); return; }
    const r = await window.jam.do('lyrics', { uri });
    if (lyrics.get(uri) !== asked) return;
    const lines = (r.data?.lines || []).filter((l) => typeof l?.text === 'string');
    if (r.error) lyrics.set(uri, { error: r.error });
    else if (lines.some((l) => l.text.trim())) lyrics.set(uri, { synced: !!r.data.synced, provider: r.data.provider, lines });
    else if (v.spotify === 'ready') lyrics.set(uri, { none: true });
    else lyrics.delete(uri);
    render();
    follow(false);
  }, 250);
}

const blank = (title, text, ...more) => el('div', { className: 'blank' }, el('strong', { textContent: title }), text ? el('p', { textContent: text }) : null, ...more);
function lyricsPane(node) {
  const t = v.now?.track;
  const ready = v.spotify === 'ready';
  if (v.settings.lyrics === false) lyrics.clear();
  const l = v.settings.lyrics === false ? 'off' : v.now?.ad ? 'ad' : !ready && !lyrics.get(t?.uri)?.lines ? 'closed' : !t ? 'nothing' : (fetchLyrics(t.uri), lyrics.get(t.uri));
  draw('pane', ['lyrics', t?.uri, typeof l === 'string' ? l : [l.loading, l.none, l.error, l.lines?.length]], node, () => {
    line = -1; held = 0;
    node.scrollTop = 0;
    if (l === 'off') return [blank('Lyrics are turned off', '', btn('Turn on lyrics', () => tap('settings', { lyrics: true })))];
    if (l === 'ad') return [blank(v.now.voice ? 'Your DJ is talking' : 'An advert is playing', 'Lyrics come back with the next song.')];
    if (l === 'closed') return [blank('Waiting for Spotify', 'Lyrics show up here once Spotify is connected.')];
    if (l === 'nothing') return [blank('Nothing playing', 'Play a song to see its lyrics.')];
    if (l.loading) return [bones('Looking for lyrics', ...Array.from({ length: 8 }, (_, i) => long(el('div', { className: 'bone' }), i * 3 + 1)))];
    if (l.error) return [blank('Could not get the lyrics', l.error, btn('Try again', () => { lyrics.delete(t.uri); render(); }))];
    if (l.none) return [blank('No lyrics for this song', `Spotify has none for ${t.name}.`)];
    const from = l.provider ? [el('p', { className: 'aside from', textContent: `Lyrics provided by ${l.provider}` })] : [];
    if (!l.synced) return [el('p', { className: 'aside', textContent: 'These lyrics have no timing, so they do not follow the song.' }), el('div', { id: 'words' }, ...l.lines.map((x) => el('p', { textContent: x.text || '\u00a0' }))), ...from];
    return [el('div', { id: 'lines' }, ...l.lines.map((x) => {
      const sung = !['', '♪'].includes(x.text.trim());
      const b = btn(sung ? x.text : '· · ·', () => { held = 0; seek(x.at); follow(true); }, sung ? 'line' : 'line rest');
      b.title = `Go to ${clock(x.at)}`;
      b.tabIndex = -1;
      if (!sung) b.setAttribute('aria-label', 'No words here');
      b.onkeydown = (e) => { const to = e.key === 'ArrowDown' ? b.nextSibling : e.key === 'ArrowUp' ? b.previousSibling : null; if (to) { e.preventDefault(); hold(); to.focus(); } };
      return b;
    })), ...from];
  });
  sing();
}
// Marks the current line and wakes up again when the next one is due.
function sing() {
  clearTimeout(lineTimer);
  const box = $('lines');
  const lines = lyrics.get(v?.now?.track?.uri)?.lines;
  if (tab !== 'lyrics' || !box || !lines) return;
  if (held && held <= Date.now()) { held = 0; follow(true); }
  const pos = playhead();
  let i = -1; // of several lines at one time, the last is current
  while (i + 1 < lines.length && lines[i + 1].at <= pos) i++;
  if (i !== line || line < 0) {
    const moved = i !== line;
    line = i;
    [...box.children].forEach((n, k) => {
      n.classList.toggle('past', k < i); n.classList.toggle('on', k === i);
      if (k === i) n.setAttribute('aria-current', 'true'); else n.removeAttribute('aria-current');
      if (!box.contains(document.activeElement)) n.tabIndex = k === Math.max(0, i) ? 0 : -1;
    });
    if (moved) follow(true);
  }
  const waits = [1000];
  if (held) waits.push(held - Date.now());
  if (!v.now.paused && lines[i + 1]) waits.push(lines[i + 1].at - pos);
  lineTimer = setTimeout(sing, Math.max(15, Math.min(...waits)));
}
function follow(smooth) {
  const n = $('lines')?.children[Math.max(0, line)];
  if (!n || held > Date.now()) return;
  const p = $('pane');
  const top = p.scrollTop + n.getBoundingClientRect().top - p.getBoundingClientRect().top - p.clientHeight * 0.4 + n.offsetHeight / 2;
  p.scrollTo({ top, behavior: smooth && !calm.matches ? 'smooth' : 'instant' });
}
function hold() { if (tab === 'lyrics' && $('lines')) { held = Date.now() + 5000; sing(); } }
for (const kind of ['wheel', 'touchmove']) $('pane').addEventListener(kind, hold, { passive: true });
for (const kind of ['pointerdown', 'pointermove']) $('pane').addEventListener(kind, (e) => { if (e.buttons && e.target === $('pane')) hold(); }); // the scrollbar
$('pane').addEventListener('keydown', (e) => { if (['PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) hold(); });

// What is on the page, roughly: only a new page comes in with a movement.
let place = '';
function pane() {
  fillPane($('pane'));
  mark();
  const l = tab === 'lyrics' ? `${v.now?.track?.uri} ${!!$('lines')}` : open ? `${open.p.uri} ${!!open.loading}` : ['next', 'search'].includes(tab) ? '' : !lists[tab]?.items;
  const old = place;
  place = `${tab} ${l}`;
  if (place === old) return;
  enter($('pane'), '#queue h3, .row, .line, .blank, .bar, .bone, #words', from);
  from = 0;
}
function fillPane(node) {
  if (tab === 'next') { queuePane(node); return; }
  if (tab === 'lyrics') { lyricsPane(node); return; }
  if (tab === 'search') { searchPane(node); return; }
  if (open) {
    const { p, owner } = open;
    const key = `${owner}|${p.uri}`;
    draw('pane', ['open', key, open.loading, open.error, copying.has(key), open.filter, v.copies.includes(key)], node, () => {
      const out = btn('', () => { const top = open.from; open = null; from = -26; render(); $('pane').scrollTop = top; }, 'round');
      out.append(glyph(BACK)); out.title = 'Back'; out.setAttribute('aria-label', 'Back');
      const head = el('div', { className: 'bar' }, out, el('h3', { textContent: p.name }), el('span', { className: 'break' }));
      if (open.loading) return [head, rowBones(`Loading ${p.count || ''} songs`)];
      if (open.error) return [head, el('p', { className: 'empty', textContent: open.error })];
      const play = (i) => tap('play', { owner, uri: p.uri, tracks: open.tracks, index: i });
      head.append(btn('Play', () => play(0), 'go'));
      if (owner !== 'me') {
        const b = btn(copying.has(key) ? 'Copying…' : v.copies.includes(key) ? 'Add new songs to my copy' : 'Copy to my Spotify', async () => {
          copying.add(key); render();
          const r = await window.jam.do('import', { owner, uri: p.uri, name: p.name });
          copying.delete(key); render();
          toast(r.error || (r.data.added ? `${r.data.added} songs added to your Spotify` : 'Your copy already has every song'));
        });
        b.disabled = copying.has(key);
        head.append(b);
      }
      head.append(finder('filter', 'Find in playlist', open.filter, (x) => { open.filter = x; }));
      const q = open.filter.toLowerCase();
      const hits = open.tracks.map((t, i) => [t, i]).filter(([t]) => !q || `${t.name} ${t.artists} ${t.album}`.toLowerCase().includes(q));
      const rows = growing(hits.length, (k) => { const [t, i] = hits[k]; return trackRow(t, i, () => play(i)); });
      const part = open.tracks.length > 500 && (owner !== 'me' || p.uri.includes('collection')); // see play in main.js
      if (part) rows.push(el('p', { className: 'empty', textContent: 'Playing sends 500 songs at most, starting just before the one you pick.' }));
      if (!hits.length) rows.push(el('p', { className: 'empty', textContent: q ? 'No songs match.' : 'No playable songs here.' }));
      return [head, ...rows];
    });
    return;
  }
  const l = lists[tab] || { loading: true };
  draw('pane', ['lists', tab, l, filter], node, () => {
    if (l.loading) return [rowBones('Loading playlists')];
    if (l.error) return [el('div', { className: 'bar' }, el('p', { className: 'empty', textContent: l.error }), btn('Try again', () => load(tab)))];
    if (!l.items.length) return [el('p', { className: 'empty', textContent: 'No playlists yet.' })];
    const owner = tab;
    const q = filter.toLowerCase();
    const hits = l.items.filter((p) => !q || `${p.name} ${p.owner}`.toLowerCase().includes(q));
    const head = el('div', { className: 'bar' }, finder('find-list', 'Find a playlist', filter, (x) => { filter = x; }));
    return [head, hits.length ? '' : el('p', { className: 'empty', textContent: 'No playlists match.' }), ...growing(hits.length, (k) => {
      const p = hits[k];
      if (p.dj) return djRow(p);
      const row = el('div', { className: 'row click', tabIndex: 0 }, art(el('div', { className: 'art' }), p.image), el('div', {}, el('b', { textContent: p.name }), el('small', { textContent: p.owner })), el('span'), el('time', { textContent: p.count ? `${p.count} songs` : '' }));
      row.onclick = () => look(owner, p);
      row.onkeydown = (e) => { if (e.key === 'Enter') look(owner, p); else step(row, e); };
      return row;
    })];
  });
}

function version() {
  const u = v.app.update;
  const soon = u?.state === 'installing' && u.seconds > 0;
  const text = { checking: 'checking for updates…', current: 'up to date', failed: 'could not check for updates', downloading: `downloading ${u?.version}, ${u?.percent}%`,
    ready: v.room ? `${u?.version} installs when you stop listening together` : `${u?.version} is ready`,
    installing: `installing ${u?.version}, reopening in a moment…` }[u?.state];
  const words = soon ? `Installing ${u.version} in ${u.seconds} s, then reopening` : `Version ${v.app.version}${text ? `: ${text}` : ''}`;
  $('version').setAttribute('aria-live', soon ? 'off' : 'polite'); // not a new announcement every second
  if (soon && !$('update').classList.contains('soon')) say(`Version ${u.version} installs in ${u.seconds} seconds and SpotifyJammer reopens. Press Not now to put it off.`);
  const now = u?.state === 'ready' && !v.room;
  $('not-now').hidden = !soon && !now;
  $('not-now').textContent = now ? 'Install now' : 'Not now';
  $('not-now').onclick = () => tap(now ? 'installUpdate' : 'postponeUpdate');
  $('update').classList.toggle('soon', soon);
  $('update').classList.toggle('busy', soon || u?.state === 'downloading');
  $('progress').style.setProperty('--p', `${soon ? (11 - u.seconds) * 10 : u?.percent || 0}%`);
  if ($('version').textContent !== words) $('version').textContent = words;
}

// What could not load while Spotify was away can now.
let wasReady = false;
function reconnected() {
  const ready = v.spotify === 'ready';
  if (ready === wasReady) return;
  wasReady = ready;
  if (!ready) return;
  askAgain();
  if (found?.error) find(typed, 0);
  if (open?.error) look(open.owner, open.p);
  else if (tab === 'me' && !open) load(tab);
}

function render() { if (!v) return; winter(Date.now() < WINTER_ENDS && v.settings.winter !== false); reconnected(); version(); people(); notice(); now(); volume(); lane(); beads(); tabs(); pane(); }

// Where the song is right now. After a jump, trust the jump until the player reports it.
let jump = null;
function playhead() {
  const n = v?.now;
  if (!n?.track) return 0;
  const run = (from, since) => Math.min(n.track.duration || Infinity, from + (n.paused ? 0 : Date.now() - since));
  const pos = run(n.position, n.ts);
  if (!jump) return pos;
  const to = run(jump.ms, jump.at);
  if (jump.uri === n.track.uri && Date.now() - jump.at < 1500 && Math.abs(to - pos) > 700) return to;
  jump = null;
  return pos;
}
function seek(ms) {
  if (!v.now?.track) return;
  jump = { ms, at: Date.now(), uri: v.now.track.uri };
  tap('seek', { ms });
  frame();
  sing();
}
function frame() {
  if (!v || dragging) return;
  const duration = v.now?.track?.duration || 0;
  const pos = playhead();
  $('elapsed').textContent = clock(pos);
  $('total').textContent = clock(duration);
  $('bar').value = duration ? (pos / duration) * 1000 : 0;
  $('bar').style.setProperty('--p', duration ? pos / duration : 0);
  $('bar').setAttribute('aria-valuetext', `${clock(pos)} of ${clock(duration)}`);
}
setInterval(frame, 200);

const barAt = () => ($('bar').value / 1000) * (v.now?.track?.duration || 0);
$('bar').oninput = () => { dragging = true; $('bar').style.setProperty('--p', $('bar').value / 1000); $('elapsed').textContent = clock(barAt()); };
$('bar').onchange = () => { dragging = false; seek(barAt()); };
$('volume').oninput = () => setVolume($('volume').value);
$('volume').onchange = () => { before = loudness() || before; };
$('mute').onclick = () => { const at = loudness(); if (at) before = at; setVolume(at ? 0 : before || 50); };
$('mute').parentNode.addEventListener('wheel', (e) => { e.preventDefault(); setVolume(loudness() - Math.sign(e.deltaY) * Math.max(1, Math.min(5, Math.abs(e.deltaY) / 20))); }, { passive: false });
$('toggle').onclick = () => tap('toggle');
$('next').onclick = skip;
$('prev').onclick = previous;
$('leave').onclick = () => tap('leave');
$('copy').onclick = () => act('copyCode').then(() => toast('Your code is copied. Send it to your friend.')).catch(() => {});
$('add').onsubmit = (e) => { e.preventDefault(); if ($('code').value.trim()) act('addFriend', { code: $('code').value }).then(() => { $('code').value = ''; }).catch(() => {}); };
$('open-settings').onclick = () => {
  $('s-name').value = v.me.name; $('s-trim').value = v.settings.trim; $('s-share').checked = v.settings.shareLibrary; $('s-auto').checked = v.settings.autoJoin; $('s-rejoin').checked = v.settings.rejoin; $('s-background').checked = v.settings.background;
  $('s-lyrics').checked = v.settings.lyrics !== false;
  $('s-winter').checked = v.settings.winter !== false;
  $('s-season').hidden = Date.now() >= WINTER_ENDS;
  $('s-trim-out').textContent = `${v.settings.trim} ms`;
  $('settings').showModal();
};
$('s-trim').oninput = () => { $('s-trim-out').textContent = `${$('s-trim').value} ms`; tap('settings', { trim: Number($('s-trim').value) }); };
$('settings').onclose = () => tap('settings', { name: $('s-name').value, shareLibrary: $('s-share').checked, autoJoin: $('s-auto').checked, rejoin: $('s-rejoin').checked, background: $('s-background').checked, winter: $('s-winter').checked, lyrics: $('s-lyrics').checked });
document.addEventListener('keydown', (e) => { if (e.code === 'Space' && !e.target.closest('input:not([type=range]),button,dialog')) { e.preventDefault(); tap('toggle'); } });
document.addEventListener('keydown', (e) => { // looks in the open playlist, or else in all of Spotify
  if (!v || !e.ctrlKey || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'f' || $('settings').open) return;
  e.preventDefault();
  if (!$('filter') && !$('find-list') && tab !== 'search') show('search');
  ($('filter') || $('find-list') || $('find-song'))?.select();
});
document.addEventListener('keydown', (e) => {
  if (!v || !e.ctrlKey || e.altKey || e.shiftKey || !['ArrowUp', 'ArrowDown'].includes(e.key) || $('settings').open) return;
  e.preventDefault();
  setVolume(loudness() + (e.key === 'ArrowUp' ? 5 : -5));
});
document.addEventListener('keydown', (e) => {
  if (!v || e.ctrlKey || e.altKey || e.metaKey || !/^[1-9]$/.test(e.key) || e.target.closest('input:not([type=range]),dialog')) return;
  const one = Object.keys(v.reactions)[e.key - 1];
  if (one) send(one);
});

window.jam.onView(update);
act('view').then(update).catch(() => {});
