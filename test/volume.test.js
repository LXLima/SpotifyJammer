'use strict';
// Your volume is yours: it follows Spotify's own, and nobody else gets to see or change it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Bridge } = require('../src/main/spotify/bridge');
const { Room } = require('../src/main/room');
const inject = require('../src/main/spotify/inject');
const { FakePlayer, link, track, wait } = require('./fake');

// Loads the page's side next to a stand-in for Spotify's own volume, and collects what it reports.
async function page(PlaybackAPI, run) {
  const player = { getState: () => null, getQueue: () => null, getEvents: () => new EventEmitter() };
  const all = { PlayerAPI: player, PlaybackAPI };
  const main = { __reactContainer$x: { memoizedProps: { registry: { resolve: (s) => { const x = all[Symbol.keyFor(s)]; if (!x) throw new Error('none'); return x; } } } } };
  const news = [];
  global.window = { __jamEmit: (text) => news.push(JSON.parse(text)) };
  global.document = { getElementById: () => main, body: { children: [] } };
  try { assert.equal(inject(), 'ready'); await wait(5); await run(global.window.__jam, news); } finally { delete global.window; delete global.document; }
}

test('reports the volume of Spotify when it starts and when it changes, and sets it', async () => {
  const events = new EventEmitter();
  const asked = [];
  await page({ getEvents: () => events, getVolume: async () => 0.4, setVolume: async (to) => { asked.push(to); } }, async (jam, news) => {
    events.emit('volume', { data: { volume: 0.7 } });
    events.emit('volume', { data: { volume: -1 } }); // playing on a speaker that has no volume to set
    assert.deepEqual(news.filter((n) => 'volume' in n), [{ volume: 0.4 }, { volume: 0.7 }, { volume: null }]);
    assert.ok(news.filter((n) => 'track' in n).every((n) => !('volume' in n)), 'what goes into a session does not mention it');
    for (const to of [0.25, 7, -1]) await jam.call('setVolume', { to });
    assert.deepEqual(asked, [0.25, 1, 0]);
    jam.dispose();
    assert.equal(events.listenerCount('volume'), 0);
  });
});

test('a Spotify without a volume to control works as before', () => page(undefined, async (jam, news) => {
  assert.ok(news.every((n) => !('volume' in n)));
  await assert.rejects(jam.call('setVolume', { to: 1 }), /does not support/);
}));

test('the bridge keeps the volume apart from the state of the player', () => {
  const b = new Bridge();
  const seen = [];
  b.on('state', (s) => seen.push(s)); b.on('volume', () => seen.push(b.volume));
  const tell = (x) => b._receive({ method: 'Runtime.bindingCalled', params: { name: '__jamEmit', payload: JSON.stringify(x) } });
  tell({ track: null, paused: true });
  tell({ volume: 0.3 });
  assert.deepEqual(seen, [{ track: null, paused: true }, 0.3]);
  assert.equal('volume' in b.state, false);
});

test('changing it during a session sends nothing and changes nothing for the friend', async (t) => {
  const net = link(10, 2);
  const [pa, pb] = [new FakePlayer(), new FakePlayer()];
  const [A, B] = [new Room({ net: net.a, player: pa }), new Room({ net: net.b, player: pb })];
  t.after(() => { A.close(); B.close(); pa.stop(); pb.stop(); });
  const sent = [];
  for (const side of [net.a, net.b]) { const send = side.send; side.send = (id, m) => { sent.push(JSON.stringify(m)); return send(id, m); }; }
  pb._emit(); // open, with nothing on
  await pa.play(['1', '2', '3'].map((c) => track(c)));
  A.invite(net.b.id); await wait(60); B.join(net.a.id); await wait(2500);
  assert.equal(pb.playing.uri, pa.playing.uri);
  const did = () => pb.log.filter((c) => c !== 'seek').join(); // it may line itself up at any time
  const before = did(); const on = A.sync.tl.turn;
  for (const to of [1, 0, 0.5]) { await pa.setVolume(to); await wait(60); }
  await wait(400);
  assert.deepEqual([pa.volume, pb.volume], [0.5, 0.6]);
  assert.deepEqual([A.sync.tl.turn, A.sync.tl.paused, did()], [on, false, before]);
  assert.ok(sent.length > 5 && sent.every((m) => !/volume|loud/i.test(m)));
  // And a friend who asks for it anyway is not understood.
  net.b.send(net.a.id, { t: 'volume', to: 1, volume: 1 }); await wait(80);
  assert.equal(pa.volume, 0.5);
});
