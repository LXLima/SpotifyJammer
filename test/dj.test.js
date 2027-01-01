'use strict';
// Spotify's DJ makes up its songs for one person and talks in between. The songs are for
// everyone in the session, the voice is not: the others wait until it is done.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { Room } = require('../src/main/room');
const { Library } = require('../src/main/library');
const { FakePlayer, link, track, uri, wait } = require('./fake');
const EventEmitter = require('events');

async function jam(t) {
  const net = link(40, 15);
  const pa = new FakePlayer({ lag: [30, 60], event: 15 });
  const pb = new FakePlayer({ lag: [30, 70], event: 15 });
  const A = new Room({ net: net.a, player: pa });
  const B = new Room({ net: net.b, player: pb });
  t.after(() => { A.close(); B.close(); pa.stop(); pb.stop(); });
  pb.list = [track('m')]; pb._set({ playing: track('m'), paused: false, position: 5000 });
  await pa.play([...'1234'].map((c) => track(c)), 1000);
  A.invite(net.b.id);
  await wait(100);
  B.join(net.a.id);
  await wait(2500);
  const both = async (song) => {
    const ok = () => [pa, pb].every((p) => p.playing.uri === uri(song) && !p.paused) && Math.abs(pa.pos() - pb.pos()) <= 100;
    for (const end = Date.now() + 4000; Date.now() < end && !ok();) await wait(40);
    assert.ok(ok(), `wanted both on ${song}: ${pa.playing.uri} at ${Math.round(pa.pos())}, ${pb.playing.uri} at ${Math.round(pb.pos())}`);
  };
  return { net, pa, pb, A, B, both };
}
const songs = [...'789'].map((c) => track(c));

describe('the DJ', { concurrency: true }, () => {
  for (const who of ['host', 'guest']) test(`turned on by the ${who}, the other hears its songs`, async (t) => {
    const j = await jam(t);
    const [mine, theirs, room] = who === 'host' ? [j.pa, j.pb, j.A] : [j.pb, j.pa, j.B];
    if (who === 'host') { await j.pb.play([track('5'), track('6')], 0); await j.both('5'); } // so that the host follows too
    assert.equal(room.sync.isDj, false);
    await mine.playDj(songs);
    await wait(400);
    assert.equal(theirs.paused, true, 'the friend waits while it talks');
    await j.both('7');
    assert.equal(room.sync.isDj, true);
    assert.deepEqual(room.sync.tl.upcoming.slice(0, 2).map((x) => x.uri), [uri('8'), uri('9')]);
    await wait(1500);
    await j.both('7');
  });

  test('talking again while it leads only makes the others wait', async (t) => {
    const j = await jam(t);
    await j.pb.playDj(songs, 300);
    await j.both('7');
    await wait(1200);
    await j.pb.playDj([...'89'].map((c) => track(c)));
    await wait(400);
    assert.equal(j.pa.paused, true);
    await j.both('8');
    assert.equal(j.B.sync.isDj, true);
  });

  test('a song the friend picks while it talks is not taken away again', async (t) => {
    const j = await jam(t);
    await j.pb.playDj(songs, 1500);
    await wait(400);
    await j.pa.play([track('3'), track('4')], 0);
    await j.both('3');
    await wait(1500);
    await j.both('3');
    assert.equal(j.A.sync.isDj, true);
  });
});

test('friends are not offered a DJ, which only works for its owner', async () => {
  const DJ = 'spotify:playlist:37i9dQZF1EYkqdzj48dyYq';
  const own = `spotify:playlist:${'L'.repeat(22)}`;
  const list = [DJ, own].map((u) => ({ uri: u, name: 'x', owner: '', image: '', count: 0 }));
  const sent = [];
  const room = new EventEmitter();
  const lib = new Library({ net: { send: (_id, m) => sent.push(m) }, room, bridge: { status: 'ready', call: async () => list }, store: { get: () => true } });
  assert.deepEqual((await lib.playlists('me')).map((p) => !!p.dj), [true, false]);
  await lib._message('ben', { t: 'library-req', id: 1, what: 'playlists' });
  assert.deepEqual(sent[0].data.map((p) => p.uri), [own]);
  await lib._message('ben', { t: 'library-req', id: 2, what: 'tracks', uri: DJ, offset: 0 });
  assert.match(sent[1].error, /not shared/);
  lib._ask = async () => list; // a friend on an older version still sends it
  assert.deepEqual((await lib.playlists('ben')).map((p) => p.uri), [own]);
});
