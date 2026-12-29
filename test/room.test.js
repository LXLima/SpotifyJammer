'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { Room } = require('../src/main/room');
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
