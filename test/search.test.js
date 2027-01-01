'use strict';
// Searching Spotify through its own page, against a stand-in for that page.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Library } = require('../src/main/library');
const inject = require('../src/main/spotify/inject');
const { uri } = require('./fake');

const HASH = 'ab'.repeat(32);
const DJ = 'spotify:playlist:37i9dQZF1EYkqdzj48dyYq';
const song = (c, more = {}) => ({ item: { data: { uri: uri(c), name: `Song ${c}`, duration: { totalMilliseconds: 1000 }, artists: { items: [{ profile: { name: 'One' } }, { profile: { name: 'Two' } }] },
  albumOfTrack: { name: 'LP', coverArt: { sources: [{ url: 'https://i.scdn.co/image/small', width: 64 }, { url: 'https://i.scdn.co/image/fits', width: 300 }] } }, playability: { playable: true }, ...more } } });

// Loads the page's side with these services, and hands over what it offers.
async function page(services, file, run) {
  const state = { item: null };
  const player = { getState: () => state, getQueue: () => null, getEvents: () => ({ addListener() {} }), play: async (...a) => { services.played?.(state, ...a); } };
  const all = { PlayerAPI: player, ...services };
  const main = { __reactContainer$x: { memoizedProps: { registry: { resolve: (s) => { const x = all[Symbol.keyFor(s)]; if (!x) throw new Error('none'); return x; } } } } };
  const real = global.fetch;
  global.window = {};
  global.document = { getElementById: () => main, body: { children: [] } };
  global.fetch = async () => ({ ok: file !== null, text: async () => file });
  try { assert.equal(inject(), 'ready'); return await run((name, args) => global.window.__jam.call(name, args), state); } finally { delete global.window; delete global.document; global.fetch = real; }
}
const answer = (items) => ({ data: { searchV2: { tracksV2: { items } } } });

test('asks the question that belongs to the installed version, and passes on what can be played', async () => {
  const asked = [];
  const GraphQLLoader = async (question, about) => { asked.push([question.sha256Hash, about.searchTerm]); return answer([song('a'), song('b', { playability: { playable: false } }), song('v', { trackMediaType: 'VIDEO' }), null, song('c', { trackMediaType: 'AUDIO' })]); };
  await page({ GraphQLLoader }, `x=new w.l("searchTracks","query","${HASH}",null)`, async (call) => {
    const lib = new Library({ net: {}, room: { on() {} }, bridge: { call }, store: {} });
    const got = await lib.search('  low tide ');
    assert.deepEqual(got.map((t) => t.uri), [uri('a'), uri('c')]);
    assert.deepEqual([got[0].name, got[0].artists, got[0].album, got[0].image, got[0].duration], ['Song a', 'One, Two', 'LP', 'https://i.scdn.co/image/fits', 1000]);
    assert.deepEqual(await lib.search('   '), []);
  });
  assert.deepEqual(asked, [[HASH, 'low tide']]);
});

test('without that page it asks the question it knows, and says so when Spotify cannot answer', async () => {
  let hash;
  let reply = answer([]);
  await page({ GraphQLLoader: async (q) => { hash = q.sha256Hash; if (!reply) throw new Error('internal details'); return reply; } }, null, async (call) => {
    assert.deepEqual(await call('search', { q: 'x', limit: 5 }), []);
    assert.match(hash, /^[0-9a-f]{64}$/);
    reply = null;
    await assert.rejects(call('search', { q: 'x', limit: 5 }), /^Error: Spotify could not search right now\.$/);
  });
  await page({}, null, (call) => assert.rejects(call('search', { q: 'x', limit: 5 }), /cannot be searched from here/));
});

test('the DJ is started from the address Spotify gives for it, and is not mistaken for songs', async () => {
  const url = 'hm://somewhere/session';
  let opened;
  const PlaylistAPI = { getMetadata: async () => ({ formatListData: { attributes: { lexicon_context_url: url } } }) };
  await page({ PlaylistAPI, played: (state, context) => { opened = context; Object.assign(state, { context: { uri: DJ }, item: { uri: uri('v'), metadata: { is_narration: 'true' } }, positionAsOfTimestamp: 0, timestamp: Date.now() }); } }, null, async (call) => {
    await call('playDj', { uri: DJ });
    assert.deepEqual(opened, { uri: DJ, url });
    const s = await call('snap');
    assert.deepEqual([s.ad, s.voice], [true, true], 'nobody else can hear the voice');
  });
  await page({ PlaylistAPI: { getMetadata: async () => ({}) } }, null, (call) => assert.rejects(call('playDj', { uri: DJ }), /does not offer the DJ/));
});
