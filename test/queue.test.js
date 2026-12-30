'use strict';
// The shared queue: anyone may change it, the DJ's Spotify owns it, and the same song may be
// in it more than once. None of it may disturb the song that is playing.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { Room } = require('../src/main/room');
const { applyIntent, applyEdit } = require('../src/main/timeline');
const { cleanTimeline, cleanIntent, cleanQueueEdit } = require('../src/main/wire');
const { FakePlayer, link, track, uri, wait } = require('./fake');

// A follower rewrites its own queue only after three quiet seconds, so some of this takes a while.
const LONGEST = 11000; // when this PC is busy
const name = (u) => u.split(':')[2].replace(/0+$/, '');
const names = (list) => list.map((t) => name(t.uri)).filter((n) => !n.startsWith('suggested')).join(' ');

async function jam(t, { songs = '1 2 3 4 5', leader = 'A', own = [], messy = true, setup = () => {}, duration = 60000 } = {}) {
  const net = link(40, 15);
  const pa = new FakePlayer({ lag: [30, 70], event: 15 });
  const pb = new FakePlayer({ lag: [40, 90], event: 15 });
  setup(pa, pb, net);
  const A = new Room({ net: net.a, player: pa });
  const B = new Room({ net: net.b, player: pb });
  pa.messy = pb.messy = messy;
  t.after(() => { A.close(); B.close(); pa.stop(); pb.stop(); });
  const list = songs.split(' ').map((c) => track(c, duration));
  pb.queue = own.map((c) => track(c));
  pb.list = [track('m')]; pb._set({ playing: track('m'), paused: false, position: 5000 });
  await pa.play(leader === 'A' ? list : [track('z')], 1000);
  A.invite(net.b.id);
  await wait(150);
  B.join(net.a.id);
  await wait(3000);
  if (leader === 'B') { await pb.play(list, 1000); await wait(3000); }
  const j = { net, pa, pb, A, B, dj: leader === 'A' ? pa : pb, jumps: [], kinds: [] };
  // Anything a listener would notice: a stop, another song, or a jump.
  for (const p of [pa, pb]) {
    let last = p.snap();
    const now = p.playing.uri;
    p.on('state', (s) => {
      if (s.paused || s.track.uri !== now || Math.abs(s.position - (last.position + s.ts - last.ts)) > 150) j.jumps.push(`${p === pa ? 'A' : 'B'} ${name(s.track.uri)}@${Math.round(s.position)}${s.paused ? ' paused' : ''}`);
      last = s;
    });
  }
  for (const r of [A, B]) r.sync.on('intent', (i) => j.kinds.push(i.kind));
  // The queue as both people see it, and as both Spotifys will play it.
  j.shows = (want, label = 'queue') => {
    assert.equal(names(A.sync.tl.upcoming), want, `${label}, shown to the host`);
    assert.equal(names(B.sync.tl.upcoming), want, `${label}, shown to the guest`);
  };
  j.plays = async (want, label = 'queue') => {
    for (const end = Date.now() + LONGEST; Date.now() < end && [A.sync.tl?.upcoming, B.sync.tl?.upcoming, pa.snap().upcoming, pb.snap().upcoming].some((l) => !l || names(l) !== want);) await wait(100);
    j.shows(want, label);
    assert.equal(names(pa.snap().upcoming), want, `${label}, in the host's Spotify`);
    assert.equal(names(pb.snap().upcoming), want, `${label}, in the guest's Spotify`);
  };
  j.on = async (song) => {
    const apart = () => Math.abs(pa.pos() - pb.pos());
    for (const end = Date.now() + 4000; Date.now() < end && (name(pa.playing.uri) !== song || name(pb.playing.uri) !== song || apart() > 100);) await wait(50);
    assert.deepEqual([name(pa.playing.uri), name(pb.playing.uri)], [song, song], 'what the host and the guest hear');
    assert.ok(apart() <= 100, `${Math.round(apart())} ms apart`);
  };
  j.quiet = () => assert.deepEqual(j.jumps, [], 'the music was left alone');
  return j;
}
// The nth copy of a song, as a person would point at it in the window of that room.
const pick = (room, song, n = 0) => { const { uri: u, uid } = room.sync.tl.upcoming.filter((t) => t.uri === uri(song))[n]; return { uri: u, uid }; };

describe('the queue', { concurrency: true }, () => { // mostly waiting, so all at once
describe('changing it', { concurrency: true }, () => {
  for (const leader of ['A', 'B']) for (const who of ['A', 'B']) {
    test(`${who === 'A' ? 'host' : 'guest'} edits while the ${leader === 'A' ? 'host' : 'guest'} leads`, async (t) => {
      const j = await jam(t, { leader });
      const room = j[who];
      assert.deepEqual(room.queueEditable(), { ok: true });
      assert.equal(room.editQueue({ op: 'remove', ...pick(room, '3') }), true);
      await wait(400);
      j.shows('2 4 5', 'removed');
      room.editQueue({ op: 'move', ...pick(room, '5'), before: pick(room, '2') });
      await wait(400);
      j.shows('5 2 4', 'moved up');
      room.editQueue({ op: 'add', uris: [uri('q')] });
      await wait(400);
      j.shows('q 5 2 4', 'added');
      assert.equal(room.sync.tl.upcoming[0].queued, true);
      room.editQueue({ op: 'move', ...pick(room, '4'), before: null });
      await wait(400);
      j.shows('q 4 5 2', 'moved to the end of the hand-queued songs');
      await j.plays('q 4 5 2', 'later');
      j.quiet();
      await j.on('1');
      room.sync.next();
      await wait(2500);
      await j.on('q');
    });
  }

  test('an edit in the first moments of a song does not restart it', async (t) => {
    const j = await jam(t, { songs: '1 2 2 3' });
    j.A.sync.next();
    await wait(700);
    j.jumps.length = 0;
    const from = j.pa.pos(), since = performance.now();
    j.B.editQueue({ op: 'remove', ...pick(j.B, '2') });
    await j.plays('3');
    assert.ok(Math.abs(j.pa.pos() - from - (performance.now() - since)) < 150, 'the DJ played on');
    await j.on('2');
  });

  test('two people editing at once end up with the same queue', async (t) => {
    const j = await jam(t, { songs: '1 2 3 4 5 6' });
    j.A.editQueue({ op: 'move', ...pick(j.A, '5'), before: pick(j.A, '2') });
    j.B.editQueue({ op: 'remove', ...pick(j.B, '3') });
    j.B.editQueue({ op: 'move', ...pick(j.B, '2'), before: pick(j.B, '6') });
    j.A.editQueue({ op: 'remove', ...pick(j.A, '3') });
    await j.plays('5 4 2 6');
    j.quiet();
  });

  test('an edit for an entry that is gone is harmless', async (t) => {
    const j = await jam(t);
    const gone = pick(j.B, '3');
    j.A.editQueue({ op: 'remove', ...gone });
    await wait(300);
    j.kinds.length = 0;
    j.B.editQueue({ op: 'remove', ...gone });
    j.B.editQueue({ op: 'move', ...gone, before: null });
    j.B.editQueue({ op: 'move', ...pick(j.B, '4'), before: gone });
    j.B.editQueue({ op: 'remove', uri: uri('4'), uid: 'nonsense' });
    await wait(700);
    await j.plays('2 4 5');
    assert.deepEqual(j.kinds, []);
    j.quiet();
  });

  test('a skip that crosses an edit neither loses a song nor brings one back', async (t) => {
    const j = await jam(t, { leader: 'B' });
    j.A.sync.next(); // to 2, while the guest takes it out
    j.B.editQueue({ op: 'remove', ...pick(j.B, '2') });
    await wait(2500);
    await j.on(name(j.A.tl.track.uri));
    assert.ok(!names(j.A.sync.tl.upcoming).includes('2'));
    assert.equal(names(j.A.sync.tl.upcoming), names(j.B.sync.tl.upcoming));
  });

  test('a friend on 0.2.0 leads: no editing, but adding works', async (t) => {
    const j = await jam(t, { leader: 'B', setup: (pa, pb) => { pb.old = true; } });
    const r = j.A.queueEditable();
    assert.deepEqual(r, { ok: false, reason: 'Your friend needs SpotifyJammer 0.3.0 to change the queue.' });
    const sent = [];
    const send = j.net.a.send;
    j.net.a.send = (id, m) => { sent.push(m.t); return send(id, m); };
    assert.equal(j.A.editQueue({ op: 'add', uris: [uri('q')] }), true);
    await wait(500);
    assert.ok(sent.includes('enqueue') && !sent.includes('queue-edit'), 'in words 0.2.0 understands');
    j.shows('q 2 3 4 5');
  });

  test('a host on 0.2.0 drops the uids: the DJ keeps leading without a stream of messages', async (t) => {
    const strip = (m) => { const { turn, baseTurn, ...rest } = m; if (rest.upcoming) rest.upcoming = rest.upcoming.map(({ uid, queued, ...x }) => x); return rest; };
    const j = await jam(t, { leader: 'B', setup: (pa, pb, net) => { const send = net.b.send, back = net.a.send; net.b.send = (id, m) => send(id, strip(m)); net.a.send = (id, m) => back(id, strip(m)); } });
    j.kinds.length = 0;
    for (let i = 0; i < 6; i++) { j.pb._emit(); await wait(300); }
    assert.ok(j.kinds.filter((k) => k === 'queue').length <= 1, `sent ${j.kinds}`);
    assert.deepEqual(j.B.queueEditable(), { ok: true }, 'our own queue is always ours to change');
    j.B.sync.next();
    await wait(1500);
    await j.on('2');
  });

  test('new uids are passed on, and nothing is said twice', async (t) => {
    const j = await jam(t);
    await wait(2000);
    assert.deepEqual(j.kinds.filter((k) => k === 'queue'), [], 'silent while nothing changes');
    j.pa._list = j.pa.list.map((x) => ({ ...x, uid: `new-${x.uid}` }));
    j.pa._emit();
    await wait(300);
    assert.ok(j.B.sync.tl.upcoming[0].uid.startsWith('new-'));
    j.B.editQueue({ op: 'remove', ...pick(j.B, '2') });
    await wait(400);
    j.shows('3 4 5');
    await wait(1000);
    assert.equal(j.kinds.filter((k) => k === 'queue').length, 2);
  });
});

describe('the same song more than once', { concurrency: true }, () => {
  test('removing and moving one copy leaves the others alone', async (t) => {
    const j = await jam(t, { songs: '1 2 3 2 4 2' });
    j.B.editQueue({ op: 'remove', ...pick(j.B, '2', 1) });
    await wait(400);
    j.shows('2 3 4 2');
    j.B.editQueue({ op: 'move', ...pick(j.B, '2', 1), before: pick(j.B, '3') });
    await wait(400);
    j.shows('2 2 3 4');
    await j.plays('2 2 3 4');
    j.quiet();
  });

  for (const leader of ['A', 'B']) test(`twice in a row, played out, ${leader === 'A' ? 'host' : 'guest'} leads`, async (t) => {
    const j = await jam(t, { songs: '1 1 2 3', leader, duration: 9000 });
    const starts = { a: 0, b: 0 };
    j.pa.on('state', (s) => { if (s.position < 60 && !s.paused) starts.a++; });
    await wait(9000 - j.dj.pos() + 2500);
    await j.on('1');
    assert.ok(j.pa.pos() < 4000, 'the second time');
    j.shows('2 3');
    await wait(9000 - j.dj.pos() + 2500);
    await j.on('2');
    assert.ok(!j.jumps.some((x) => / [12]@[89]\d{3}/.test(x)), `nobody went back to the end of a song: ${j.jumps}`);
  });

  for (const [who, press] of [['host', (j) => j.A.sync.next()], ['guest', (j) => j.B.sync.next()], ['DJ in Spotify', (j) => j.pa.next()], ['guest in Spotify', (j) => j.pb.next()]]) {
    test(`Next moves past a repeated song, pressed by the ${who}`, async (t) => {
      const j = await jam(t, { songs: '1 1 1 2 3' });
      press(j);
      await wait(2500);
      await j.on('1'); j.shows('1 2 3');
      assert.ok(j.pa.pos() < 3000, 'from its start');
      press(j);
      await wait(2500);
      await j.on('1'); j.shows('2 3');
      press(j);
      await wait(2500);
      await j.on('2');
      await j.plays('3');
    });
  }

  test('both pressing Next at once count once', async (t) => {
    const j = await jam(t, { songs: '1 1 2 3' });
    j.A.sync.next(); j.B.sync.next();
    await wait(2500);
    await j.on('1');
    j.shows('2 3');
  });

  for (const who of ['A', 'B']) test(`skipping quickly lands on the right copy, pressed by the ${who === 'A' ? 'host' : 'guest'}`, async (t) => {
    const j = await jam(t, { songs: '1 2 3 2 4' });
    for (let i = 0; i < 3; i++) { j[who].sync.next(); await wait(60); }
    await wait(700);
    await j.plays('4');
    await j.on('2');
  });

  test('skipping quickly back to the song that is on', async (t) => {
    const j = await jam(t, { songs: '1 2 1 3', leader: 'B' });
    j.A.sync.next(); await wait(40); j.A.sync.next();
    await wait(700);
    await j.plays('3');
    await j.on('1');
  });

  test('a guest can queue a song again, twice, or while it is up next', async (t) => {
    const j = await jam(t, { songs: '1 2 3' });
    await j.pb.addToQueue([uri('3')]);
    await wait(500);
    j.shows('3 2 3', 'was already up next');
    await j.pb.addToQueue([uri('q')]);
    await j.pb.addToQueue([uri('q')]);
    await j.plays('3 q q 2 3', 'queued twice');
    for (let i = 0; i < 3; i++) { j.A.sync.next(); await wait(700); }
    await j.on('q');
    await j.plays('2 3');
    await wait(1600);
    await j.pb.addToQueue([uri('q')]);
    await j.plays('q 2 3', 'queued once more');
    j.A.editQueue({ op: 'add', uris: [uri('q')] });
    await wait(400);
    j.shows('q q 2 3', 'an explicit repeat goes through');
  });

  test('both queueing one song at the same moment gives it once', async (t) => {
    const j = await jam(t, { songs: '1 2 3' });
    j.pa.addToQueue([uri('q')]); j.pb.addToQueue([uri('q')]);
    await wait(3200);
    await j.plays('q 2 3');
    j.B.editQueue({ op: 'add', uris: [uri('q')] });
    await wait(400);
    j.shows('q q 2 3', 'later on it is a repeat');
  });

  test('a rewritten queue leaves no second copy of the list behind it', async (t) => {
    const j = await jam(t, { songs: '1 2 3 4 5 6 7 8', own: ['o', 'p'] });
    await wait(3000);
    await j.plays('2 3 4 5 6 7 8', "the guest's own songs are put away");
    j.A.editQueue({ op: 'remove', ...pick(j.A, '3') });
    await j.plays('2 4 5 6 7 8');
    j.B.leave();
    await wait(300);
    assert.deepEqual(j.pb.queue.map((x) => name(x.uri)), ['o', 'p'], 'and given back at the end');
  });

  test('picking a new list while following does not play the old one first', async (t) => {
    const j = await jam(t, { songs: '1 2 3 4 5 6' });
    j.A.editQueue({ op: 'remove', ...pick(j.A, '2') });
    j.A.editQueue({ op: 'add', uris: [uri('r')] });
    await j.plays('r 3 4 5 6');
    assert.ok(j.pb.queue.length > 1, 'the guest mirrors the list by queueing it');
    await j.pb.play([track('9'), track('8'), track('7')], 0);
    await wait(500);
    j.shows('r 8 7', 'only what was queued by hand stays');
    await j.plays('r 8 7');
    assert.ok(!j.kinds.includes('enqueue'));
    await j.on('9');
  });

  test("the old DJ's songs are not queued again when a guest takes over", async (t) => {
    const j = await jam(t, { songs: '1 2 3' });
    await j.pa.addToQueue([uri('r')]);
    await wait(300);
    const asked = [];
    j.A.sync.on('enqueue', (u) => asked.push(...u));
    await j.pb.play([track('9'), track('8')], 0);
    await wait(500);
    await j.plays('8');
    await wait(1500);
    assert.deepEqual(asked, []);
  });

  test("a guest's own queue stays out of the session when the link blinks", async (t) => {
    const j = await jam(t, { own: ['o'] });
    await wait(2000);
    const slow = j.pb.setQueue.bind(j.pb);
    j.pb.setQueue = async (...a) => { await wait(500); return slow(...a); };
    j.net.cut(); await wait(200); j.net.restore();
    await j.plays('2 3 4 5');
    j.B.leave();
    await wait(700);
    assert.deepEqual(j.pb.queue.map((x) => name(x.uri)), ['o']);
  });

  test('leaving and joining again waits for the own queue to be back', async (t) => {
    const j = await jam(t, { own: ['o'] });
    await wait(2000);
    const slow = j.pb.setQueue.bind(j.pb);
    j.pb.setQueue = async (...a) => { await wait(500); return slow(...a); };
    j.B.leave();
    await wait(100);
    j.A.invite(j.net.b.id);
    await wait(150);
    j.B.join(j.net.a.id);
    await j.plays('2 3 4 5');
  });
});

});

test('queue edits from a friend are checked', () => {
  const u = uri('1');
  assert.deepEqual(cleanQueueEdit({ t: 'queue-edit', op: 'remove', uri: u, uid: 'x', extra: 1 }), { op: 'remove', uri: u, uid: 'x' });
  assert.deepEqual(cleanQueueEdit({ op: 'move', uri: u, uid: 'x'.repeat(99), before: null }), { op: 'move', uri: u, uid: 'x'.repeat(64), before: null });
  assert.deepEqual(cleanQueueEdit({ op: 'move', uri: u, uid: 'x', before: { uri: u, uid: 'y', z: 1 } }).before, { uri: u, uid: 'y' });
  assert.deepEqual(cleanQueueEdit({ op: 'add', uris: [u, 'nope', [u], 5] }), { op: 'add', uris: [u] });
  for (const bad of [null, {}, { op: 'remove' }, { op: 'remove', uri: [u] }, { op: 'jump', uri: u }, { op: 'add', uris: [] }, { op: 'add', uris: 'x' }, { op: 'move', uri: u, before: { uri: 'x' } }, { op: 'move', uri: u, before: 5 }]) assert.equal(cleanQueueEdit(bad), null, JSON.stringify(bad));
  const tl = cleanTimeline({ kind: 'queue', track: track('1'), upcoming: [{ ...track('2'), uid: 'a', queued: true }, { ...track('3'), uid: 7, queued: 'yes' }], turn: 'abc', position: 0, at: 1, rev: 1, dj: 'x' });
  assert.deepEqual([tl.upcoming[0].uid, tl.upcoming[0].queued, 'uid' in tl.upcoming[1], 'queued' in tl.upcoming[1], tl.turn], ['a', true, false, false, 'abc']);
  assert.equal(cleanIntent({ kind: 'select', track: { ...track('1'), uri: [u] } }), null, 'text hidden in a list is not an address');
});

test('the timeline and the queue, on paper', () => {
  const q = (...l) => l.map((x, i) => ({ ...track(x[0]), uid: `${x}${i}`, queued: x.length > 1 }));
  const tl = { dj: 'a', by: 'a', kind: 'select', track: track('1'), upcoming: q('1', '2', '3'), paused: false, position: 0, at: 0, waiting: [], turn: 't1' };
  const press = { kind: 'skip', track: tl.upcoming[0], base: uri('1'), baseTurn: 't1', turn: 't2', paused: false, position: 0, at: 5 };
  const one = applyIntent(tl, press, 'a');
  assert.equal(names(one.upcoming), '2 3');
  assert.equal(applyIntent(one, { ...press, turn: 't3' }, 'b'), null, 'a second press at the same time');
  const crossed = applyIntent({ ...tl, upcoming: q('5', '2', '3') }, { ...press, track: { ...q('x', '2')[1] } }, 'b');
  assert.deepEqual([name(crossed.track.uri), names(crossed.upcoming)], ['2', '5 3'], 'a song put in front meanwhile stays');
  const removed = applyIntent({ ...tl, upcoming: q('5', '3') }, { ...press, track: track('2') }, 'b');
  assert.deepEqual([name(removed.track.uri), names(removed.upcoming)], ['5', '3'], 'a song taken out meanwhile stays out');

  const list = q('1h', '2h', '3', '1', '3');
  const at = (i) => ({ uri: list[i].uri, uid: list[i].uid });
  assert.equal(names(applyEdit(list, { op: 'add', uris: [uri('9')] })), '1 2 9 3 1 3');
  assert.equal(names(applyEdit(list, { op: 'remove', ...at(3) })), '1 2 3 3');
  assert.equal(names(applyEdit(list, { op: 'move', ...at(4), before: at(0) })), '3 1 2 3 1');
  assert.equal(names(applyEdit(list, { op: 'move', ...at(3), before: null })), '1 2 1 3 3');
  assert.equal(applyEdit(list, { op: 'remove', uri: uri('3'), uid: '' }), null, 'unclear which one is meant');
  assert.equal(names(applyEdit(list, { op: 'remove', uri: uri('2'), uid: '' })), '1 3 1 3', 'only one it can be');
  assert.equal(applyEdit(list, { op: 'move', ...at(1), before: { uri: uri('8'), uid: 'x' } }), null);
});
