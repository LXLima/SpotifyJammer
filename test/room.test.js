'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { Room } = require('../src/main/room');
const { Decoder, encode } = require('../src/main/wire');
const { FakePlayer, link, track, uri, wait } = require('./fake');

async function jam(t, { delay = 30, jitter = 10, durations = 60000 } = {}) {
  const net = link(delay, jitter);
  const pa = new FakePlayer({ lag: [15, 35] });
  const pb = new FakePlayer({ lag: [40, 80] });
  pb.list = [track('mine')]; pb._set({ playing: track('mine'), paused: false, position: 5000 });
  const A = new Room({ net: net.a, player: pa });
  const B = new Room({ net: net.b, player: pb });
  t.after(() => { A.close(); B.close(); pa.stop(); pb.stop(); });
  const songs = ['1', '2', '3', '4'].map((c) => track(c, durations));
  await pa.play(songs, 1000);
  A.invite(net.b.id);
  await wait(delay + jitter + 60);
  B.join(net.a.id);
  await wait(3500);
  return { net, pa, pb, A, B, songs, gap: () => pa.pos() - pb.pos() };
}
const close = (j, max, label) => assert.ok(Math.abs(j.gap()) <= max, `${label}: ${j.gap().toFixed(0)} ms apart (limit ${max})`);

// Each scenario is mostly waiting, so they run side by side.
describe('a session', { concurrency: true }, () => {
test('joining lands on the same song, in step', async (t) => {
  const j = await jam(t);
  assert.equal(j.pb.playing.uri, uri('1'));
  assert.equal(j.pb.paused, false);
  close(j, 70, 'after join');
});

test('pause and play from either side reach both', async (t) => {
  const j = await jam(t);
  await j.pb.pause(); // the guest presses pause inside Spotify
  await wait(250);
  assert.equal(j.pa.paused, true);
  close(j, 30, 'paused by guest');
  await wait(800);
  assert.equal(j.pa.paused && j.pb.paused, true, 'stays paused');
  await j.pa.resume();
  await wait(2500);
  assert.equal(j.pb.paused, false);
  close(j, 70, 'resumed by host');
});

test('buttons in the app start both at a scheduled moment', async (t) => {
  const j = await jam(t);
  j.B.sync.pause();
  await wait(700);
  assert.ok(j.pa.paused && j.pb.paused);
  j.B.sync.resume();
  await wait(500);
  assert.ok(!j.pa.paused && !j.pb.paused);
  close(j, 90, 'right after a scheduled start');
});

test('seek and song choice from the guest are followed', async (t) => {
  const j = await jam(t);
  await j.pb.seek(30000);
  await wait(1800);
  assert.ok(j.pa.pos() > 30000);
  close(j, 70, 'after seek');
  await j.pb.play([track('9'), track('8')], 0);
  await wait(2500);
  assert.equal(j.pa.playing.uri, uri('9'));
  assert.equal(j.A.tl.dj, j.net.b.id, 'whoever picks the music leads');
  close(j, 70, 'after guest picks a song');
});

  test('seeking just after an automatic correction still counts', async (t) => {
    const j = await jam(t);
    await j.B.sync._nudge();
    await j.pb.seek(30000);
    await wait(1800);
    assert.ok(j.pa.pos() > 30000, 'the seek reached the host');
    close(j, 70, 'after the seek');
  });

  test('pausing right after a new song starts is not held up', async (t) => {
    const j = await jam(t);
    j.pb.log.length = 0;
    await j.pa.play([track('7'), track('8'), track('9')], 0);
    await wait(700);
    j.pb.serial(1500); // the guest's Spotify is busy loading
    await j.pa.pause();
    await wait(2200);
    assert.equal(j.pb.paused, true);
    assert.equal(j.pa.paused, true, 'nothing un-paused the host');
    assert.ok(!j.pb.log.includes('clogged'), 'the queue was left alone while loading');
    close(j, 30, 'paused');
  });

  test('a long stall is not mistaken for someone seeking', async (t) => {
    const j = await jam(t);
    const kinds = [];
    j.B.sync.on('intent', (i) => kinds.push(i.kind));
    await j.pb.stallFor(1900);
    await wait(2000);
    assert.deepEqual(kinds, []);
    close(j, 50, 'after a stall');
    assert.ok(!j.pb.log.includes('setQueue'), 'suggested songs do not trigger a queue rewrite');
  });

  test('settles quickly after a seek that has to load', async (t) => {
    const j = await jam(t);
    j.pb.stall = 650;
    await j.pa.seek(40000);
    await wait(3500);
    close(j, 50, 'after a stalled seek');
    assert.ok(j.B.sync.lag.seek < 250, `learned lag stays sane: ${j.B.sync.lag.seek}`);
  });

  test('rolls into the next song without restarting it', async (t) => {
  const j = await jam(t, { durations: 9000 });
  j.pb.log.length = 0;
  await wait(6500);
  assert.equal(j.pa.playing.uri, uri('2'));
  assert.equal(j.pb.playing.uri, uri('2'));
  assert.ok(!j.pb.log.includes('play'), `guest followed naturally: ${j.pb.log}`);
  close(j, 80, 'after song change');
});

test('skip works from both, and two skips at once count once', async (t) => {
  const j = await jam(t);
  j.pa.next(); j.pb.next();
  await wait(2500);
  assert.equal(j.pa.playing.uri, uri('2'));
  assert.equal(j.pb.playing.uri, uri('2'));
  j.B.sync.next();
  await wait(2000);
  assert.equal(j.pa.playing.uri, uri('3'));
  assert.equal(j.pb.playing.uri, uri('3'));
});

test('queueing works in both directions', async (t) => {
  const j = await jam(t);
  await j.pb.addToQueue([uri('q')]);
  await wait(600);
  assert.equal(j.pa.snap().upcoming[0].uri, uri('q'), 'guest queue reaches the DJ');
  await j.pa.addToQueue([uri('r')]);
  await wait(3800);
  assert.deepEqual(j.pb.snap().upcoming.slice(0, 2).map((t) => t.uri), [uri('q'), uri('r')]);
});

test('an advert on one side makes the other wait', async (t) => {
  const j = await jam(t);
  j.pb.ad = true; j.pb._set({ paused: false });
  await wait(400);
  assert.equal(j.pa.paused, true, 'host waits');
  j.pb.ad = false; j.pb._set({ paused: false });
  await wait(2500);
  assert.ok(!j.pa.paused && !j.pb.paused);
  close(j, 70, 'after the advert');
});

test('survives a dropped connection', async (t) => {
  const j = await jam(t);
  j.net.cut();
  await wait(300);
  await j.pa.seek(40000);
  await wait(300);
  j.net.restore();
  await wait(3500);
  assert.equal(j.A.members.size, 1);
  close(j, 70, 'after reconnect');
});

test('a long dropout: both play on, every button works, and nobody has to join again', async (t) => {
  const j = await jam(t, { durations: 7000 });
  const asked = [];
  j.B.on('invite', () => asked.push(1));
  j.net.cut();
  await wait(4500);
  assert.deepEqual([j.pa.playing.uri, j.pb.playing.uri], [uri('2'), uri('2')], 'the next song starts on both');
  assert.deepEqual([j.pa.paused, j.pb.paused, j.B.lost, j.A.lostFriends()], [false, false, true, [j.net.b.id]]);
  j.B.sync.pause();
  await wait(400);
  assert.deepEqual([j.pb.paused, j.pb.playing.uri, j.pa.paused], [true, uri('2'), false], 'pausing stays with the song that is on');
  j.B.sync.resume();
  await wait(500);
  j.B.sync.next();
  await wait(500);
  assert.deepEqual([j.pb.paused, j.pb.playing.uri], [false, uri('3')]);
  j.net.restore();
  await wait(2500);
  assert.deepEqual([j.B.role, j.B.lost, j.A.members.size, j.A.lostFriends(), asked.length], ['guest', false, 1, [], 0]);
  assert.equal(j.pb.playing.uri, j.pa.playing.uri);
  // These songs are short, and the end of a song is left alone. The next one sorts it out.
  for (let i = 0; i < 25 && Math.abs(j.gap()) > 50; i++) await wait(300);
  await wait(300);
  close(j, 70, 'after coming back');
});

test('a lost friend is let go after a while, or by leaving', async (t) => {
  const j = await jam(t);
  j.B.patience = () => 300;
  j.net.cut();
  await wait(500);
  assert.deepEqual([j.B.role, j.B.problem], [null, 'Lost the connection to your friend.']);
  j.net.restore();
  await wait(200);
  assert.deepEqual([j.B.role, j.B.invites.size], [null, 1], 'then it takes a press on Join');
  j.B.join(j.net.a.id);
  await wait(500);
  j.B.patience = () => 60000;
  j.net.cut();
  await wait(100);
  j.B.leave();
  j.net.restore();
  await wait(300);
  assert.equal(j.B.role, null, 'who left is not pulled back in');
});

test('losing a friend during their advert starts the music again', async (t) => {
  const j = await jam(t);
  j.pa.ad = true; j.pa._set({ paused: false });
  await wait(400);
  assert.equal(j.pb.paused, true, 'waiting for the advert');
  j.net.cut();
  await wait(700);
  assert.equal(j.pb.paused, false);
});

test('stays in step on a slow, jittery link', async (t) => {
  const j = await jam(t, { delay: 120, jitter: 60 });
  await wait(2500);
  close(j, 90, 'slow link');
  await j.pa.pause();
  await wait(700);
  assert.equal(j.pb.paused, true);
  close(j, 30, 'paused on slow link');
});
});

// ---- getting together, and what others can do to us ----

function pair(t, { start = true } = {}) {
  const net = link(30, 5);
  const [pa, pb] = [new FakePlayer(), new FakePlayer()];
  if (start) for (const [p, n] of [[pa, 'x'], [pb, 'y']]) { p.list = [track(n), track('z')]; p._set({ playing: p.list[0], paused: false, position: 5000 }); }
  const A = new Room({ net: net.a, player: pa });
  const B = new Room({ net: net.b, player: pb });
  const heard = { a: [], b: [] };
  net.a.on('message', (id, m) => heard.a.push(m)); net.b.on('message', (id, m) => heard.b.push(m));
  t.after(() => { A.close(); B.close(); pa.stop(); pb.stop(); });
  return { net, pa, pb, A, B, heard, a: net.a.id, b: net.b.id };
}
const together = async (j) => { j.A.invite(j.b); await wait(80); j.B.join(j.a); await wait(900); };

describe('getting together', { concurrency: true }, () => {
  test('inviting each other at the same time connects', async (t) => {
    const j = pair(t);
    j.A.invite(j.b); j.B.invite(j.a);
    await wait(1500);
    assert.deepEqual([j.A.role, j.B.role], ['host', 'guest'], 'the higher id joins');
    assert.equal(j.A.members.size, 1);
    assert.equal(j.pb.playing.uri, j.pa.playing.uri);
    assert.equal(j.A.invites.size, 0, 'no invite is left over');
  });

  test('who left is not pulled back in by a blink of the link', async (t) => {
    const j = pair(t);
    await together(j);
    const invited = [];
    j.B.on('invite', () => invited.push(1));
    j.net.cut(); await wait(50); j.net.restore(); await wait(600);
    assert.equal(j.B.role, 'guest');
    assert.deepEqual([invited.length, j.B.invites.size], [0, 0], 'no invite to the session they are in');
    j.B.leave();
    await wait(80);
    j.net.cut(); await wait(50); j.net.restore(); await wait(200);
    assert.deepEqual([invited.length, j.B.invites.size, j.A.invited.has(j.b)], [0, 0, false]);
  });

  test('ending a session withdraws the open invites', async (t) => {
    const j = pair(t);
    j.A.invite(j.b);
    await wait(80);
    assert.equal(j.B.invites.size, 1);
    j.A.leave();
    await wait(80);
    assert.equal(j.B.invites.size, 0);
  });

  test('a pause made while the link is down counts once it is back', async (t) => {
    const j = pair(t);
    await together(j);
    await wait(1500);
    j.net.cut();
    await wait(100);
    await j.pb.pause();
    await wait(400);
    j.net.restore();
    await wait(1500);
    assert.deepEqual([j.pa.paused, j.pb.paused], [true, true]);
    j.net.cut();
    await wait(100);
    j.pb.resume();
    await wait(200);
    j.pa.next(); // the song it was meant for is over
    await wait(200);
    j.A.sync.pause();
    j.net.restore();
    await wait(1500);
    assert.deepEqual([j.pa.paused, j.pb.paused], [true, true], 'but only for the same song');
  });

  test('asking to join again and again does not make us shout', async (t) => {
    const j = pair(t);
    await together(j);
    await wait(1100);
    j.heard.b.length = 0;
    for (let i = 0; i < 30; i++) j.net.b.send(j.a, { t: 'join', room: j.A.id });
    for (let i = 0; i < 30; i++) j.net.b.send(j.a, { t: 'status', drift: i });
    await wait(900);
    const count = (k) => j.heard.b.filter((m) => m.t === k).length;
    assert.ok(count('members') <= 2, `${count('members')} member lists`);
    assert.equal(count('ping') <= 2, true, 'no new burst of pings');
    assert.equal(count('timeline'), 30, 'the one who asks still gets an answer');
    await wait(500);
    assert.equal(j.B.members.get(j.b).drift === null, false);
  });

  test('members say whether their Spotify is open, and older apps count as open', async (t) => {
    const j = pair(t);
    await together(j);
    j.net.b.send(j.a, { t: 'status', drift: 3 });
    await wait(80);
    assert.equal(j.A.members.get(j.b).ready, true);
    j.net.a.send(j.b, { t: 'members', list: [{ id: j.a, name: 'Ana' }, null] });
    await wait(80);
    assert.equal(j.B.members.get(j.a).ready, true);
  });
});

test('what a friend on another version sends that we do not know disturbs nothing', async (t) => {
  const j = await jam(t);
  const problems = [];
  for (const r of [j.A, j.B]) r.sync.on('problem', (p) => p && problems.push(p));
  const { turn } = j.A.tl; const did = () => [j.pa, j.pb].map((p) => p.log.filter((c) => c !== 'seek').length).join();
  const before = did();
  // 0.4.3 and 0.4.4 could send each other emoji.
  for (let i = 0; i < 30; i++) { j.net.b.send(j.net.a.id, { t: 'react', e: '\u{1F525}' }); j.net.a.send(j.net.b.id, { t: 'react', e: '\u{1F525}', by: j.net.a.id }); }
  j.net.b.send(j.net.a.id, { t: 'not thought of yet', x: [null] });
  await wait(700);
  close(j, 70, 'still in step');
  assert.deepEqual([j.A.tl.turn, j.A.tl.paused, did(), problems], [turn, false, before, []]);
  await j.pb.pause(); await wait(300);
  assert.equal(j.pa.paused, true, 'and the buttons still work');
});

test('messages in pieces are cheap to put together, and have a limit', () => {
  const got = [];
  let limit = 1000;
  const d = new Decoder((m) => got.push(m), () => limit);
  assert.throws(() => d.push(encode({ t: 'a', s: 'x'.repeat(2000) })), /too large/);
  const e = new Decoder((m) => got.push(m), () => limit);
  limit = 4e6;
  const big = encode({ t: 'big', s: 'y'.repeat(3e6) });
  const from = performance.now();
  for (let i = 0; i < big.length; i += 100) e.push(big.subarray(i, i + 100));
  assert.ok(performance.now() - from < 1500, `took ${Math.round(performance.now() - from)} ms`);
  assert.equal(got.at(-1).s.length, 3e6);
  e.push(Buffer.concat([encode({ t: 'p' }), encode({ t: 'q' }), encode({ t: 'r' }).subarray(0, 3)]));
  e.push(encode({ t: 'r' }).subarray(3));
  assert.deepEqual(got.slice(-3).map((m) => m.t), ['p', 'q', 'r']);
});
