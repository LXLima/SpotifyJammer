'use strict';
// Skipping quickly must go straight to the last song asked for, on both sides, without
// bouncing through or back to songs that were already passed.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { Room } = require('../src/main/room');
const { FakePlayer, link, track, uri, wait } = require('./fake');

async function jam(t, { delay = 40, jitter = 20, guestLeads = false, lagB = [60, 160] } = {}) {
  const net = link(delay, jitter);
  const messy = true;
  const pa = new FakePlayer({ lag: [40, 120], event: 30 });
  const pb = new FakePlayer({ lag: lagB, event: 30 });
  const A = new Room({ net: net.a, player: pa });
  const B = new Room({ net: net.b, player: pb });
  pa.messy = pb.messy = messy;
  t.after(() => { A.close(); B.close(); pa.stop(); pb.stop(); });
  const songs = '123456789'.split('').map((c) => track(c));
  pb.list = [track('m')]; pb._set({ playing: track('m'), paused: false, position: 0 });
  await pa.play(songs, 1000);
  A.invite(net.b.id);
  await wait(delay + jitter + 100);
  B.join(net.a.id);
  await wait(3000);
  if (guestLeads) { await pb.play(songs, 0); await wait(2500); }
  // Every song each side passes through, in order.
  const seen = { a: [], b: [] };
  const watch = (p, list) => { let last = p.playing.uri; p.on('state', (s) => { if (s.track.uri !== last) { last = s.track.uri; list.push(Number(last.split(':')[2][0])); } }); };
  watch(pa, seen.a); watch(pb, seen.b);
  return { pa, pb, A, B, seen };
}
const forward = (list, end) => assert.ok(list.every((n, i) => !i || n > list[i - 1]) && list.at(-1) === end, `went ${list.join(' > ')}, wanted to end on ${end} without going back`);

describe('skipping quickly', { concurrency: true }, () => {
  for (const [name, opts, who] of [
    ['host leads, host skips', {}, 'A'], ['host leads, guest skips', {}, 'B'],
    ['guest leads, guest skips', { guestLeads: true }, 'B'], ['guest leads, host skips', { guestLeads: true }, 'A'],
    ['guest leads on a slow link', { guestLeads: true, delay: 150, jitter: 80 }, 'B'],
    ['a slow Spotify follows', { lagB: [500, 900] }, 'A'],
  ]) {
    for (const pace of [70, 220]) test(`${name}, a press every ${pace} ms`, async (t) => {
      const j = await jam(t, opts);
      for (let i = 0; i < 3; i++) { j[who].sync.next(); await wait(pace); }
      await wait(6000);
      assert.equal(j.pa.playing.uri, j.pb.playing.uri, 'both on the same song');
      forward(j.seen.a, 4); forward(j.seen.b, 4);
    });
  }
});

describe('going back', { concurrency: true }, () => {
  for (const [name, who, leads] of [['the host, who leads', 'A', false], ['a guest who follows', 'B', false], ['a guest who leads', 'B', true]]) {
    test(`${name}: the song you came from is next again, for both`, async (t) => {
      const j = await jam(t);
      if (leads) { await j.pb.play('3456789'.split('').map((c) => track(c)), 0); await wait(2000); }
      assert.equal(j[who].sync.isDj, who === 'A' || leads);
      const first = leads ? 3 : 1;
      const songs = [1, 2, 3, 4].map((n) => uri(String(first + n)));
      const next = (room) => room.sync.tl.upcoming.slice(0, 3).map((x) => x.uri);
      j[who].sync.next();
      await wait(1200);
      j[who].sync.next();
      await wait(1200);
      j[who].sync.previous();
      await wait(700);
      for (const when of ['right away', 'and later on']) {
        assert.deepEqual([j.pa.playing.uri, j.pb.playing.uri], [songs[0], songs[0]], when);
        assert.deepEqual([next(j.A), next(j.B)], [songs.slice(1), songs.slice(1)], when);
        await wait(5000);
      }
    });
  }

  test('a leader stays in their playlist, and a song that has been going for a while starts over', async (t) => {
    const j = await jam(t);
    j.A.sync.next();
    await wait(1500);
    j.pa.log.length = 0;
    j.A.sync.previous();
    await wait(1000);
    assert.equal(j.pa.playing.uri, uri('1'));
    assert.deepEqual(j.pa.log.filter((x) => ['play', 'previous'].includes(x)), ['previous']);
    await wait(3000);
    j.B.sync.previous();
    await wait(600);
    assert.deepEqual([j.pa.playing.uri, j.pb.playing.uri], [uri('1'), uri('1')]);
    assert.ok(j.pa.pos() < 1500 && j.pb.pos() < 1500, `${j.pa.pos()} and ${j.pb.pos()}`);
  });
});
