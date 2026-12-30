'use strict';
// Things that cross each other: a pause and a song ending, a link and a song, Spotify opening
// or refusing a song. Nobody may end up on something no one asked for.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { Room } = require('../src/main/room');
const { FakePlayer, link, track, uri, wait } = require('./fake');

const name = (u) => u.split(':').at(-1).replace(/0+$/, '');
const plain = (n, ms = 60000) => '123456'.slice(0, n).split('').map((c, i) => track(c, i ? 60000 : ms));

async function jam(t, { songs = plain(5), leader = 'A', delay = 40, from = 1000, settle = 3300, setup = () => {}, waitJoin = true } = {}) {
  const net = link(delay, 15);
  const pa = new FakePlayer({ lag: [30, 60], event: 15 });
  const pb = new FakePlayer({ lag: [30, 70], event: 15 });
  const A = new Room({ net: net.a, player: pa });
  const B = new Room({ net: net.b, player: pb });
  t.after(() => { A.close(); B.close(); pa.stop(); pb.stop(); });
  pb.list = [track('m'), track('n')]; pb._set({ playing: track('m'), paused: false, position: 5000 });
  await pa.play(leader === 'A' ? songs : [track('z')], from);
  await setup(pa, pb);
  A.invite(net.b.id);
  await wait(delay + 60);
  B.join(net.a.id);
  if (waitJoin) await wait(leader === 'A' ? settle : 2500);
  if (leader === 'B') { await pb.play(songs, from); await wait(settle); }
  const j = { net, pa, pb, A, B, dj: leader === 'A' ? pa : pb, heard: { a: [], b: [] }, kinds: [], problems: [] };
  for (const [p, l] of [[pa, j.heard.a], [pb, j.heard.b]]) p.on('state', (s) => { const k = s.track ? name(s.track.uri) : '-'; if (k !== l.at(-1)) l.push(k); });
  for (const [who, r] of [['A', A], ['B', B]]) {
    r.sync.on('intent', (i) => j.kinds.push(`${who} ${i.kind} ${name(i.track.uri)}`));
    r.sync.on('problem', (p) => p && j.problems.push(`${who} ${p}`));
  }
  j.left = () => j.dj.playing.duration - j.dj.pos();
  j.both = async (song, paused = false) => {
    const ok = () => [pa, pb].every((p) => name(p.playing.uri) === song && p.paused === paused) && Math.abs(pa.pos() - pb.pos()) <= 100;
    for (const end = Date.now() + 5000; Date.now() < end && !ok();) await wait(50);
    const is = (p) => `${name(p.playing.uri)}${p.paused ? ' paused' : ''} at ${Math.round(p.pos())}`;
    assert.ok(ok(), `wanted both on ${song}${paused ? ', paused' : ''}: host ${is(pa)}, guest ${is(pb)}`);
  };
  return j;
}
// The advert plays before the next song of that player.
function advert(p, ms = 1500) {
  const go = p._advance;
  p._advance = function (...a) {
    this._advance = go;
    this.ad = true;
    this._set({ playing: { ...track('ad'), uri: 'spotify:ad:x' }, position: 0, paused: false });
    clearTimeout(this.end);
    this.adTimer = setTimeout(() => { this.ad = false; go.apply(this, a); }, ms);
  };
}

describe('races', { concurrency: true }, () => {
  for (const leader of ['A', 'B']) test(`an advert between two songs, ${leader === 'A' ? 'host' : 'guest'} leads`, async (t) => {
    const j = await jam(t, { songs: plain(4, 8000), leader });
    advert(j.dj);
    await wait(j.left() + 4000);
    await j.both('2');
    assert.ok(j.heard.a.filter((x) => x === '1').length <= 1 && j.heard.b.filter((x) => x === '1').length <= 1, `nobody hears the old song again: ${j.heard.a} / ${j.heard.b}`);
  });

  test('losing the link near the end of a song', async (t) => {
    const j = await jam(t, { songs: plain(4, 8000) });
    j.net.cut();
    await wait(j.left() + 6000);
    assert.equal(name(j.pb.playing.uri), '2');
    assert.ok(!j.heard.b.includes('1') || j.heard.b.indexOf('1') === 0, `the guest just plays on: ${j.heard.b}`);
    j.net.restore();
    await wait(1500);
    await j.both('2');
  });

  for (const leader of ['A', 'B']) test(`the last song of the list, ${leader === 'A' ? 'host' : 'guest'} leads`, async (t) => {
    const j = await jam(t, { songs: plain(1, 7000), leader });
    j.heard.a.length = j.heard.b.length = 0;
    await wait(j.left() + 3500);
    await j.both('1', true);
    assert.ok(j.heard.a.length <= 3 && j.heard.b.length <= 3, `no jumping about: ${j.heard.a} / ${j.heard.b}`);
  });

  test('pausing in the last moments of a song', async (t) => {
    const j = await jam(t, { songs: plain(3, 8000) });
    await wait(j.left() - 280);
    await j.pa.pause();
    await wait(3000);
    assert.equal(j.pa.paused, true);
    await j.both(name(j.pa.playing.uri), true);
  });

  for (const [what, act] of [['a seek', (j) => j.B.sync.seek(20000)], ['a stall correction', (j) => j.B.sync._propose('seek', j.pb.snap())]]) {
    test(`${what} that crosses a pause leaves it paused`, async (t) => {
      const j = await jam(t, { leader: 'B' });
      act(j);
      await wait(5);
      j.A.sync.pause();
      await wait(1500);
      await j.both('1', true);
    });
  }

  for (const after of [20, 80]) test(`a pause ${after} ms after the DJ rolls on still counts`, async (t) => {
    const j = await jam(t, { songs: plain(3, 8000), leader: 'B', delay: 100 });
    await new Promise((r) => { const f = (i) => { if (i.kind === 'advance') { j.B.sync.off('intent', f); r(); } }; j.B.sync.on('intent', f); });
    await wait(after);
    j.A.sync.pause();
    await wait(1500);
    await j.both('2', true);
    assert.ok(j.pa.pos() < 2000, 'in the new song, not at the end of the old one');
  });

  for (const ms of [1800, 400]) test(`a song picked ${ms} ms before the end is a choice`, async (t) => {
    const j = await jam(t, { songs: plain(3, 9000) });
    await wait(j.left() - ms);
    await j.pb.play([track('9'), track('8')], 0);
    await wait(1500);
    await j.both('9');
    assert.equal(j.A.tl.dj, j.net.b.id);
  });

  test('repeat-one is followed', async (t) => {
    const j = await jam(t, { songs: plain(2, 8000) });
    j.pa._advance = function () { this.plays++; this._set({ position: 0 }); };
    await wait(j.left() + 1500);
    await j.both('1');
    assert.ok(j.pa.pos() < 7000);
  });

  test('previous in Spotify right after a skip in the app', async (t) => {
    const j = await jam(t);
    j.A.sync.next();
    await wait(600);
    j.pa.index = 0; j.pa.plays++; j.pa._set({ playing: j.pa.list[0], position: 0 });
    await wait(1500);
    await j.both('1');
  });

  test('a song that ends just before the link blinks does not deafen the guest', async (t) => {
    const j = await jam(t, { songs: plain(3, 8000) });
    await wait(j.left() - 500);
    j.pa._set({ position: 6500 });
    await wait(5);
    j.pb._set({ position: 7990 }); // a little ahead: waits for the DJ to confirm
    await wait(60);
    const { holdTimer } = j.B.sync;
    assert.ok(holdTimer);
    j.net.cut(); await wait(50); j.net.restore();
    await wait(300);
    assert.notEqual(j.B.sync.holdTimer, holdTimer, 'let go; waiting anew for the next song is fine');
    await wait(3000);
    await j.pb.play([track('9')], 0);
    await wait(1000);
    await j.both('9');
  });

  test('a command under way while the link blinks does not end drift correction', async (t) => {
    const j = await jam(t);
    j.pb.serial(1200);
    j.B.sync._nudge();
    j.net.cut(); await wait(100); j.net.restore();
    await wait(3000);
    assert.equal(j.B.sync.busy, 0);
    j.pb._set({ position: j.pb.pos() + 600 });
    await wait(3000);
    await j.both('1');
  });
});

describe('Spotify itself', { concurrency: true }, () => {
  test('a guest whose Spotify closes and opens again slips back in', async (t) => {
    const j = await jam(t);
    j.pb.quit();
    await wait(1500);
    assert.equal(j.A.members.get(j.net.b.id).ready, false, 'the host can see it');
    assert.equal(j.pa.paused, false, 'the other plays on');
    j.kinds.length = 0;
    j.pb.reopen([track('old'), track('older')], 7000);
    await wait(2500);
    await j.both('1');
    assert.deepEqual(j.kinds.filter((k) => k.startsWith('B')), [], 'and says nothing');
    assert.equal(j.A.members.get(j.net.b.id).ready, true);
    await wait(1100);
    await j.pb.pause();
    await wait(600);
    assert.equal(j.pa.paused, true, 'after that they count again');
  });

  for (const leader of ['A', 'B']) test(`when the DJ's Spotify closes the song carries on, ${leader === 'A' ? 'host' : 'guest'} leads`, async (t) => {
    const j = await jam(t, { songs: plain(4, 12000), leader });
    const other = leader === 'A' ? j.pb : j.pa;
    j.dj.quit();
    await wait(400);
    assert.equal(j.A.tl.dj, leader === 'A' ? j.net.b.id : j.net.a.id, 'the other one leads');
    assert.equal(other.paused, false);
    await wait(12000 - other.pos() + 1000);
    assert.equal(name(other.playing.uri), '2', 'and gets to the next song');
    j.dj.reopen([track('old')], 7000);
    await wait(2500);
    await j.both('2');
    if (leader === 'A') assert.equal(j.B.members.get(j.net.a.id).ready, true);
  });

  test('alone with Spotify closed, the song waits', async (t) => {
    const j = await jam(t);
    j.B.leave();
    await wait(200);
    j.pa.quit();
    await wait(1200);
    assert.equal(j.A.tl.paused, true);
    j.pa.reopen([track('old')], 7000);
    await wait(1500);
    assert.equal(name(j.pa.playing.uri), '1');
    assert.equal(j.pa.paused, true, 'and does not blast away on its own');
  });

  test('joining before Spotify is open', async (t) => {
    const j = await jam(t, { setup: (pa, pb) => pb.quit(), settle: 1500 });
    assert.equal(j.A.members.get(j.net.b.id).ready, false);
    j.pb.reopen([track('old')], 7000);
    await wait(2500);
    await j.both('1');
    assert.equal(j.A.tl.dj, j.net.a.id);
  });

  test('joining during an advert', async (t) => {
    const j = await jam(t, { setup: async (pa, pb) => { pb.ad = true; pb._set({ playing: { ...track('ad'), uri: 'spotify:ad:x' }, position: 0 }); await wait(50); }, settle: 1200 });
    assert.deepEqual(j.A.tl.waiting, [j.net.b.id], 'the host waits');
    j.pb.ad = false; j.pb._set({ playing: j.pb.list[0], position: 0 });
    await wait(2500);
    await j.both('1');
    assert.equal(j.A.tl.dj, j.net.a.id);
  });

  test('files from the PC cannot be shared, and that is said', async (t) => {
    for (const j of [await jam(t), await jam(t, { leader: 'B' })]) {
      await j.pb.play([{ ...track('L'), uri: 'spotify:local:a:b:c:100' }, track('2')], 0);
      await wait(2000);
      await j.both('1');
      assert.ok(j.problems.some((p) => p.startsWith('B Only songs from Spotify')), `${j.problems}`);
    }
  });

  test('a change the host cannot use is answered with where we are', async (t) => {
    const j = await jam(t);
    const got = [];
    j.net.b.on('message', (id, m) => got.push(m.t));
    await wait(50);
    got.length = 0;
    j.net.b.send(j.net.a.id, { t: 'intent', kind: 'select', track: { uri: [uri('1')] }, seq: 1 });
    await wait(150);
    assert.ok(got.includes('timeline'));
  });

  test('a song that will not play for one of us', async (t) => {
    const j = await jam(t);
    const set = j.pb._set; // Spotify skips on by itself
    j.pb._set = function (x) { set.call(this, x.playing?.uri === uri('2') ? { ...x, playing: track('3') } : x); };
    j.A.sync.next();
    await wait(12500);
    assert.ok(j.problems.some((p) => p.startsWith('B This song will not play')));
    assert.equal(j.pb.paused, true, 'sits this one out');
    assert.equal(name(j.pa.playing.uri), '2');
    const n = j.heard.b.length;
    await wait(2000);
    assert.equal(j.heard.b.length, n, 'and stays quiet');
    j.A.sync.next();
    await wait(1500);
    await j.both('3');
  });

  test('another playback speed is put back, or mentioned', async (t) => {
    const j = await jam(t);
    j.pa._set({}); j.pa.speed = 1.5; j.pa._emit();
    await wait(1500);
    assert.equal(j.pa.speed, 1);
    assert.deepEqual(j.problems, []);
    j.pa._set({}); j.pa.speed = j.pa.fixedSpeed = 1.5; j.pa._emit();
    await wait(11500);
    assert.ok(j.pa.log.filter((x) => x === 'speed').length <= 4, 'not over and over');
    assert.ok(j.problems.some((p) => p.includes('playback speed')), `${j.problems}`);
  });
});
