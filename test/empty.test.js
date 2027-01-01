'use strict';
// Sessions that begin with nothing on: whoever plays something first begins, host or not.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { Room } = require('../src/main/room');
const { FakePlayer, link, track, uri, wait } = require('./fake');

async function empty(t, before = () => {}) {
  const net = link(25, 8);
  const [pa, pb] = [new FakePlayer(), new FakePlayer()];
  pa._emit(); pb._emit(); // both open
  const [A, B] = [new Room({ net: net.a, player: pa }), new Room({ net: net.b, player: pb })];
  t.after(() => { A.close(); B.close(); pa.stop(); pb.stop(); });
  await before(pa, pb);
  A.invite(net.b.id); await wait(90); B.join(net.a.id);
  await wait(2000);
  return { net, pa, pb, A, B };
}
const songs = (...c) => c.map((x) => track(x));
function together(j, c, leader) {
  assert.deepEqual([j.pa.playing?.uri, j.pb.playing?.uri], [uri(c), uri(c)]);
  assert.deepEqual([j.pa.paused, j.pb.paused], [false, false]);
  assert.ok(Math.abs(j.pa.pos() - j.pb.pos()) < 70, `${(j.pa.pos() - j.pb.pos()).toFixed(0)} ms apart`);
  assert.deepEqual([j.A.tl.dj, j.B.tl.dj], [leader, leader]);
}

describe('a session that begins with nothing on', { concurrency: true }, () => {
test('the guest plays the first song, and both lead on from there', async (t) => {
  const j = await empty(t);
  assert.equal(j.B.sync.active, true);
  await j.pb.play(songs('5', '6', '7')); await wait(2500);
  together(j, '5', j.net.b.id);
  assert.equal(j.A.tl.upcoming[0].uri, uri('6'));
  await j.pa.pause(); await wait(600);
  assert.equal(j.pb.paused, true);
  await j.pa.resume(); await wait(1200);
  await j.pa.next(); await wait(2000);
  together(j, '6', j.net.b.id);
});

test('what the guest was listening to is for both when the host has nothing', async (t) => {
  const j = await empty(t, (pa, pb) => pb.play(songs('8', '9'), 4000));
  await wait(1500);
  together(j, '8', j.net.b.id);
  assert.ok(j.pa.pos() > 5000, 'and it did not start over');
});

test('the host plays the first song, and the guest gets their own queue back afterwards', async (t) => {
  const j = await empty(t);
  await j.pb.addToQueue([uri('q')]); await wait(100);
  await j.pa.play(songs('1', '2', '3')); await wait(2500);
  together(j, '1', j.net.a.id);
  await wait(4500); // long enough to take over the host's queue
  j.B.leave(); await wait(700);
  assert.deepEqual(j.pb.queue.map((x) => x.uri), [uri('q')]);
});

test('both play something at the same moment, and end up with one of the two', async (t) => {
  const j = await empty(t);
  await Promise.all([j.pa.play(songs('1', '2')), j.pb.play(songs('5', '6'))]); await wait(3500);
  const on = j.A.tl.track.uri;
  assert.ok([uri('1'), uri('5')].includes(on));
  together(j, on === uri('1') ? '1' : '5', j.A.tl.dj);
});

test('a host with a song on leads, as always, and nothing of the guest gets in between', async (t) => {
  const j = await empty(t, async (pa, pb) => { await Promise.all([pa.play(songs('1', '2')), pb.play(songs('8', '9'))]); });
  await wait(800);
  together(j, '1', j.net.a.id);
});
});
