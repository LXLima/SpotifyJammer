'use strict';
// Building blocks for the page and everything on it that moves. app.js decides what to show.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter((k) => k !== null && k !== undefined)); return n; };
const art = (node, url) => { node.style.backgroundImage = /^https:\/\/[^"'()\\]+$/.test(url || '') ? `url("${url}")` : ''; return node; };
// The cover for a row: Spotify keeps every album cover in a small size too, which is far less work.
const small = (url) => (devicePixelRatio > 1.4 ? url : (url || '').replace(/(\/image\/ab67616d0000)(1e02|b273)/, '$14851'));
const NS = 'http://www.w3.org/2000/svg';
function glyph(path) {
  const s = document.createElementNS(NS, 'svg'); const p = document.createElementNS(NS, 'path');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); p.setAttribute('d', path);
  s.append(p);
  return s;
}
const initial = (name) => ([...(name || '').trim()][0] || '?').toUpperCase();

const calm = matchMedia('(prefers-reduced-motion: reduce)');
const OUT = 'cubic-bezier(.16,1,.3,1)';
const move = (node, frames, duration, more = {}) => (calm.matches ? null : node.animate(frames, { duration, easing: OUT, ...more }));

// Things on screen come in one after the other. Waits a frame, so that scrolling is done first.
function enter(box, items, x = 0) {
  requestAnimationFrame(() => {
    const { top, bottom } = box.getBoundingClientRect();
    let i = 0;
    for (const n of box.querySelectorAll(items)) {
      const at = n.getBoundingClientRect();
      if (at.bottom < top) continue;
      if (at.top > bottom) break;
      move(n, [{ opacity: 0, translate: x ? `${x}px 0` : '0 12px', offset: 0 }], 480, { delay: 18 * i++, fill: 'backwards' });
    }
  });
}

// What moves for as long as music plays: the colours behind everything turn, and three bars
// bounce on the song in a list. Slow movements need few frames, however fast the screen is.
// While you work or play in another window, everything takes it easy.
let beat = 0;
const beside = () => !document.hasFocus();
setInterval(() => {
  if (document.hidden || calm.matches || document.body.classList.contains('paused')) return;
  if (beside() && Date.now() % 1000 > 250) return;
  beat++;
  for (const c of $('wash').children) c.style.rotate = `${beat * 0.5}deg`;
  for (const n of document.querySelectorAll('.live .art')) ['--a', '--b', '--d'].forEach((k, i) => n.style.setProperty(k, `${(11 + 8 * Math.sin(beat * (0.8 + i * 0.31) + i * 2)).toFixed(1)}px`));
}, 125);

// ---- the song ----
// The new cover comes in from the side the music moves to and pushes the old one out.
function showCover(url, dir) {
  const box = $('cover');
  if (box.dataset.url === url) return;
  const first = box.dataset.url === undefined;
  box.dataset.url = url;
  const show = (img) => {
    if (box.dataset.url !== url) return; // skipped past while it was loading
    const old = [...box.querySelectorAll('i')];
    if (!first) slideOff();
    const face = art(el('i', { className: img ? '' : 'bare' }), img ? url : '');
    box.append(face);
    wash(img);
    if (!first) move(face, [{ opacity: 0, translate: `${dir * 44}px 0`, scale: 0.92, offset: 0 }], 620);
    for (const n of old) {
      const gone = move(n, [{ opacity: 0, translate: `${dir * -44}px 0`, scale: 0.92 }], 420, { fill: 'forwards' });
      if (gone) gone.onfinish = () => n.remove(); else n.remove();
    }
  };
  if (!url) { show(null); return; }
  const img = new Image();
  img.src = url;
  if (img.complete && img.width) { show(img); return; }
  img.onload = () => show(img);
  img.onerror = () => show(null);
}
// Fetches the covers that may be next, so that they are here when the song is.
const ready = new Map();
function prepare(urls) {
  for (const url of ready.keys()) if (!urls.includes(url)) ready.delete(url);
  for (const url of urls) if (!ready.has(url) && /^https:/.test(url)) { const img = new Image(); img.src = url; ready.set(url, img); }
}
// The window takes on the colours of the cover. A tiny blurred picture, stretched: next to no work.
function wash(img) {
  const old = [...$('wash').children];
  if (img) {
    const c = el('canvas', { width: 96, height: 96 });
    c.style.rotate = `${beat * 0.5}deg`;
    const g = c.getContext('2d');
    g.filter = 'blur(9px) saturate(1.9) brightness(.5)';
    g.drawImage(img, -24, -24, 144, 144);
    $('wash').append(c);
    move(c, [{ opacity: 0, offset: 0 }], 1400, { easing: 'ease' });
  }
  for (const n of old) {
    const gone = move(n, [{ opacity: 0 }], 1400, { easing: 'ease', fill: 'forwards' });
    if (gone) gone.onfinish = () => n.remove(); else n.remove();
  }
}
function words(node, text, dir) {
  if (node.textContent === text) return;
  node.textContent = text;
  move(node, [{ opacity: 0, translate: `${dir * 26}px 0`, offset: 0 }], 520);
}

// ---- winter ----
// Snow falls behind everything and gathers on the cover until the song changes. It hangs still
// in the air while the music is paused.
const snow = { on: false, flakes: [], timer: null, last: 0, speed: 0, depth: 0 };
function winter(on) {
  if (on === snow.on) return;
  snow.on = on;
  document.body.classList.toggle('winter', on);
  clearTimeout(snow.timer);
  snow.speed = snow.depth = 0; snow.flakes = [];
  if (on) fall();
}
function fall() {
  snow.timer = setTimeout(fall, beside() ? 90 : 40);
  const now = performance.now();
  const dt = Math.min(200, now - snow.last) / 1000; snow.last = now;
  const c = $('snow'); const w = innerWidth; const h = innerHeight;
  const blowing = !document.body.classList.contains('paused') && !calm.matches;
  const sized = c.width === w && c.height === h;
  if (document.hidden || (sized && !blowing && snow.speed < 0.01)) return;
  if (!sized) { c.width = w; c.height = h; }
  snow.speed += ((blowing ? 1 : 0) - snow.speed) * (1 - Math.exp(-dt * 3));
  const many = Math.min(130, Math.round((w * h) / 9000));
  while (snow.flakes.length < many) { const near = Math.random() ** 1.6; snow.flakes.push({ x: Math.random(), y: Math.random(), r: 0.8 + near * 2, v: 14 + near * 34, sway: Math.random() * 6.3, alpha: 0.22 + near * 0.5 }); }
  snow.flakes.length = many;
  const g = c.getContext('2d');
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#eaf4ff';
  for (const f of snow.flakes) {
    f.y += (f.v * dt * snow.speed) / h; f.sway += dt * snow.speed * 0.7;
    if (f.y > 1.02) { f.y = -0.02; f.x = Math.random(); }
    g.globalAlpha = f.alpha;
    g.beginPath();
    g.arc(f.x * w + Math.sin(f.sway) * 14, f.y * h, f.r, 0, 7);
    g.fill();
  }
  snow.depth = calm.matches ? 1 : Math.min(1, snow.depth + (dt * snow.speed) / 30);
  $('cap').style.scale = `1 ${snow.depth.toFixed(3)}`;
}
// The snow on the cover comes down with it.
function slideOff() {
  if (!snow.on || snow.depth < 0.1) return;
  const lump = $('cap').cloneNode(true);
  lump.removeAttribute('id'); lump.classList.add('cap');
  $('cover').append(lump);
  const down = move(lump, [{ opacity: 0, translate: '0 90px', rotate: '3deg' }], 620, { easing: 'cubic-bezier(.5,0,.9,.6)', fill: 'forwards' });
  if (down) down.onfinish = () => lump.remove(); else lump.remove();
  snow.depth = 0;
  $('cap').style.scale = '1 0';
}

// ---- rows that change place ----
const places = (rows) => new Map(rows.map((r) => [r, r.getBoundingClientRect()]));
// Rows glide from where they were seen, so a change halfway a movement picks it up from there.
function glide(rows, was) {
  if (calm.matches) return;
  for (const r of rows) r.glide?.cancel();
  const now = places(rows);
  for (const r of rows) {
    const from = r.landing || was.get(r); const to = now.get(r);
    delete r.landing;
    if ((to.top > innerHeight || to.bottom < 0) && !(from && from.top < innerHeight)) continue;
    if (!from) { r.glide = move(r, [{ opacity: 0, translate: '18px 0', offset: 0 }], 420); continue; }
    const x = Math.round(from.left - to.left); const y = Math.round(from.top - to.top);
    if (x || y) r.glide = move(r, [{ translate: `${x}px ${y}px`, offset: 0 }], 460);
  }
}
// A picture of a row that is gone stays a moment to slip away: towards the player when its turn has come.
function slip(row, box, played) {
  if (calm.matches) return;
  const copy = row.cloneNode(true);
  copy.classList.remove('q', 'lifted');
  copy.classList.add('slipping');
  copy.inert = true;
  copy.style.top = `${row.offsetTop}px`;
  box.append(copy);
  move(copy, [{ opacity: 0, translate: played ? '-70px 0' : '50px 0', scale: played ? 1 : 0.96 }], 320, { easing: 'ease-out', fill: 'forwards' }).onfinish = () => copy.remove();
}

// ---- reactions ----
// One leaps from the face of whoever sent it and floats up past the cover. Letting the browser
// animate them would redraw the window at the full speed of the screen, so they are moved here,
// sixty times a second, and only while there are any.
const any = (from, to) => from + Math.random() * (to - from);
const soft = (p) => 1 - (1 - p) ** 3;
const flights = new Set();
let flying = false;
function launch(e, x, y, size, ms, path) {
  if (flights.size > 40) return;
  const node = el('i', { textContent: e });
  node.style.cssText = `left:${x}px;top:${y}px;font-size:${size}px;opacity:0`;
  $('air').append(node);
  take(ms, (p) => {
    const { x: dx = 0, y: dy = 0, turn = 0, scale = 1, show = 1 } = path(p);
    node.style.transform = `translate(calc(${dx.toFixed(1)}px - 50%),calc(${dy.toFixed(1)}px - 50%)) rotate(${turn.toFixed(1)}deg) scale(${scale.toFixed(3)})`;
    node.style.opacity = show.toFixed(2);
  }, () => node.remove());
}
function take(ms, step, end) {
  flights.add({ ms, step, end, from: performance.now() });
  if (!flying) { flying = true; requestAnimationFrame(fly); }
}
function fly() {
  const now = performance.now();
  for (const f of flights) {
    const p = (now - f.from) / f.ms;
    if (p >= 1) { flights.delete(f); f.end(); } else f.step(p);
  }
  flying = flights.size > 0;
  if (flying) setTimeout(() => requestAnimationFrame(fly), 12);
}
// Springs out, a little too far, and settles.
const pop = (p) => (p >= 1 ? 1 : 1 - Math.cos(p * 7.5) * Math.exp(-p * 5));
let latest = null; // for when the other side answers with the same one
function react(e, from, mine) {
  if (document.hidden || !from) return;
  const face = from.getBoundingClientRect(); const box = $('now').getBoundingClientRect();
  const x = face.left + face.width / 2; const y = face.top + face.height / 2;
  const still = calm.matches;
  const rise = still ? 60 : Math.max(130, y - box.top - any(0, 90));
  const aside = still ? 0 : (box.left + box.width / 2 - x) * any(0.2, 0.8); const sway = still ? 0 : any(9, 20) * (Math.random() < 0.5 ? -1 : 1);
  launch(e, x, y, 42, still ? 1400 : any(1700, 2100), (p) => ({
    x: aside * p + sway * Math.sin(p * 7), y: still ? -rise : -rise * soft(p), turn: sway * Math.cos(p * 7) * (1 - p),
    scale: still ? 1 : pop(p * 5), show: Math.min(1, p * 14, (1 - p) * 3.4) }));
  if (!still) take(420, (p) => { from.style.scale = 1 + 0.16 * Math.sin(p * Math.PI); }, () => { from.style.scale = ''; });
  const now = performance.now();
  if (latest?.e === e && latest.mine !== mine && now - latest.at < 1600) { latest = null; cheer(e); } else latest = { e, mine, at: now };
}
// Both of you, at the same moment.
function cheer(e) {
  if (calm.matches) return;
  const box = $('cover').getBoundingClientRect();
  const x = box.left + box.width / 2; const y = box.top + box.height / 2;
  launch(e, x, y, 92, 1100, (p) => ({ scale: pop(p * 3), show: Math.min(1, p * 9, (1 - p) * 3) }));
  for (let i = 0; i < 10; i++) {
    const turn = (i / 10) * 6.283 + any(-0.2, 0.2); const far = any(90, 150);
    launch(e, x, y, 24, any(800, 1050), (p) => ({ x: Math.cos(turn) * far * soft(p), y: Math.sin(turn) * far * soft(p), scale: Math.min(1, 0.3 + p * 3), show: Math.min(1, p * 8, (1 - p) * 2.2) }));
  }
}

// ---- the cord ----
// One strand for each person, strung between the faces. All strands have the same shape, shifted
// by how far ahead or behind that person hears the song: in step they lie on top of each other.
const FULL = 150; // ms at which the strands are as far apart as they get
const cord = { strands: new Map(), playing: false, joined: false, energy: 0, join: 0, t: 0, spark: null, frame: 0, last: 0 };
const bend = (u) => Math.sin(u) * 0.62 + Math.sin(u * 2.3 + 1.3) * 0.26 + Math.sin(u * 3.9 + 0.4) * 0.12;

// A few milliseconds cannot be heard, so they hardly show either.
const apart = (ms) => Math.sign(ms) * Math.min(1, Math.abs(ms) / FULL) ** 1.3 * 2.4;

// people: [{ id, color, drift }], you first. Without a connection the cord comes loose.
function strum(people, playing, joined) {
  for (const p of people) {
    const s = cord.strands.get(p.id) || { shift: 0, seen: 0 };
    cord.strands.set(p.id, Object.assign(s, { color: p.color, to: apart(p.drift ?? 0), known: p.drift !== null }));
  }
  for (const id of cord.strands.keys()) if (!people.some((p) => p.id === id)) cord.strands.delete(id);
  cord.playing = playing; cord.joined = joined;
  cord.frame ||= requestAnimationFrame(drawCord);
}
// Something was pressed: a spark runs from whoever did it to the other side.
function spark(mine) {
  if (calm.matches) return;
  const ends = [$('here'), $('there')];
  if (!mine) ends.reverse();
  const bump = (n, delay) => move(n, [{ scale: 1 }, { scale: 1.16 }, { scale: 1 }], 420, { delay, easing: 'ease-out' });
  bump(ends[0], 0); bump(ends[1], 430);
  cord.spark = { mine, p: 0 };
  cord.frame ||= requestAnimationFrame(drawCord);
}
function drawCord(time) {
  const c = $('cord'); const g = c.getContext('2d');
  const w = c.clientWidth; const h = c.clientHeight;
  const dt = Math.min(50, time - cord.last) / 1000; cord.last = time;
  cord.frame = 0;
  if (!w || !cord.strands.size) return;
  const near = (from, to, rate) => (calm.matches ? to : to + (from - to) * Math.exp(-dt * rate));
  cord.energy = near(cord.energy, cord.playing ? (cord.joined ? 1 : 0.5) : 0, 5);
  cord.join = near(cord.join, cord.joined ? 1 : 0, 3.5);
  if (!calm.matches) cord.t += dt * cord.energy * 2.1;

  const dpr = devicePixelRatio;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  g.globalCompositeOperation = 'screen';
  g.lineCap = 'round';
  const y = (x, shift) => h / 2 + h * 0.4 * cord.energy * Math.sin((Math.PI * x) / w) ** 0.8 * bend((x / w) * 6.5 - cord.t + shift);
  let first = true;
  let lit = null;
  for (const s of cord.strands.values()) {
    s.shift = near(s.shift, s.to, 4);
    s.seen = near(s.seen, first || s.known ? 1 : 0.25, 4);
    if (cord.spark && cord.spark.mine === first) lit = s;
    const path = new Path2D();
    for (let x = 0; x < w + 5; x += 5) path.lineTo(x, y(Math.min(x, w), s.shift));
    // Yours reaches out and fades as long as nobody holds the other end.
    const ink = g.createLinearGradient(0, 0, w, 0);
    ink.addColorStop(0, s.color);
    ink.addColorStop(1, s.color + Math.round(cord.join * 255).toString(16).padStart(2, '0'));
    g.strokeStyle = ink;
    for (const [width, alpha] of [[9, 0.17], [2.4, 1]]) { g.lineWidth = width; g.globalAlpha = alpha * s.seen * (first ? 1 : cord.join); g.stroke(path); }
    first = false;
  }
  if (cord.spark) {
    cord.spark.p += dt / 0.48;
    if (cord.spark.p >= 1) cord.spark = null;
    else if (lit) {
      const p = cord.spark.p; const x = w * (cord.spark.mine ? p : 1 - p); const at = y(x, lit.shift);
      const glow = g.createRadialGradient(x, at, 0, x, at, 17);
      glow.addColorStop(0, '#ffffff'); glow.addColorStop(0.25, lit.color); glow.addColorStop(1, `${lit.color}00`);
      g.globalAlpha = 1; g.fillStyle = glow;
      g.fillRect(x - 17, at - 17, 34, 34);
    }
  }
  const resting = !cord.playing && cord.energy < 0.004 && Math.abs(cord.join - (cord.joined ? 1 : 0)) < 0.01 && !cord.spark;
  // Asking for every frame of a 240 Hz screen would keep a processor busy. A slow wave needs far fewer.
  if (!resting && !calm.matches) cord.frame = setTimeout(() => requestAnimationFrame(drawCord), cord.spark ? 8 : beside() ? 80 : 26);
}

// ---- opening ----
// You and your friend come in from either side, meet, bounce once and land as the logo. It never
// holds anything up: everything underneath loads and can be clicked meanwhile.
function hello() {
  const box = $('hello');
  if (document.hidden || calm.matches) { box.remove(); return; }
  const [ground, mark] = box.children; const [you, both, them] = mark.children;
  const logo = document.querySelector('h1 svg');
  const from = mark.getBoundingClientRect(); const to = logo.getBoundingClientRect();
  const linear = { easing: 'linear', fill: 'both' };
  const arrive = (side) => [
    { opacity: 0, translate: `${side * 90}px 0`, scale: '1 .3', easing: OUT },
    { opacity: 1, translate: '0 0', scale: '1 1', offset: 0.55, easing: 'ease-out' },
    { scale: '1 1.3', offset: 0.7, easing: 'ease-in-out' }, { scale: '1 .85', offset: 0.86, easing: 'ease-in-out' }, { opacity: 1, translate: '0 0', scale: '1 1' }];
  move(you, arrive(-1), 540, linear);
  move(them, arrive(1), 540, { ...linear, delay: 50 });
  move(both, [{ opacity: 0, scale: '1 0', easing: OUT }, { opacity: 1, scale: '1 1.18', offset: 0.6, easing: 'ease-in-out' }, { scale: '1 .92', offset: 0.82, easing: 'ease-in-out' }, { opacity: 1, scale: '1 1' }], 430, { ...linear, delay: 150 });
  move(ground, [{ opacity: 0 }], 360, { delay: 460, easing: 'ease', fill: 'forwards' });
  move(document.querySelector('aside'), [{ translate: '-20px 0', offset: 0 }], 620, { delay: 460, fill: 'backwards' });
  move($('stage'), [{ translate: '0 26px', offset: 0 }], 620, { delay: 490, fill: 'backwards' });
  move($('side'), [{ translate: '30px 0', offset: 0 }], 620, { delay: 520, fill: 'backwards' });
  logo.style.opacity = 0;
  move(mark, [{ translate: `${to.left - from.left}px ${to.top - from.top}px`, scale: to.width / from.width }], 440, { delay: 520, easing: 'cubic-bezier(.6,0,.15,1)', fill: 'forwards' })
    .onfinish = () => { logo.style.opacity = ''; box.remove(); };
}
hello();
