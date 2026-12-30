'use strict';
// Every line in here is an invented placeholder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Lyrics, cleanLyrics, lineAt } = require('../src/main/lyrics');
const { uri, wait } = require('./fake');

const sample = () => ({ synced: true, provider: 'Test provider', lines: [{ at: 1000, text: 'first test line' }, { at: 2000, text: 'second test line' }] });
function setup(answer = sample, opts = {}) {
  const s = { on: true, time: 0, asked: [] };
  const bridge = { status: 'ready', async lyrics(u) { s.asked.push(u); return answer(u, s.asked.length); } };
  return { s, bridge, lyrics: new Lyrics({ bridge, enabled: () => s.on, now: () => s.time, ...opts }) };
}

test('gives the lyrics in the agreed shape and asks Spotify once per song', async () => {
  const { s, lyrics } = setup();
  assert.deepEqual(await lyrics.get(uri('A')), sample());
  assert.deepEqual(await lyrics.get(uri('A')), sample());
  assert.deepEqual(s.asked, [uri('A')]);
});

test('only asks for real tracks, when switched on and Spotify is ready', async () => {
  const { s, bridge, lyrics } = setup();
  for (const bad of [undefined, null, 5, {}, [uri('A')], '', 'spotify:track:short', `spotify:episode:${'E'.repeat(22)}`, `${uri('A')}\n`]) assert.equal(await lyrics.get(bad), null);
  s.on = false;
  assert.equal(await lyrics.get(uri('A')), null);
  s.on = true; bridge.status = 'closed';
  assert.equal(await lyrics.get(uri('A')), null);
  assert.equal(s.asked.length, 0);
});

test('switching lyrics off hides them, even mid-request or when remembered', async () => {
  const { s, lyrics } = setup(async () => { await wait(20); return sample(); });
  const asked = lyrics.get(uri('A'));
  s.on = false;
  assert.equal(await asked, null);
  assert.equal(await lyrics.get(uri('A')), null);
});

test('several requests at once share one call', async () => {
  const { s, lyrics } = setup(async () => { await wait(20); return sample(); });
  const all = await Promise.all([lyrics.get(uri('A')), lyrics.get(uri('A')), lyrics.get(uri('A')), lyrics.get(uri('B'))]);
  assert.ok(all.every((l) => l.lines.length === 2));
  assert.deepEqual(s.asked, [uri('A'), uri('B')]);
});

test('a slow call gives up with a clear message, and the next request tries again', async () => {
  assert.equal(setup().lyrics.timeout, 8000);
  const { s, lyrics } = setup((u, n) => (n === 1 ? wait(80).then(() => { throw new Error('too late'); }) : sample()), { timeout: 30 });
  const both = await Promise.allSettled([lyrics.get(uri('A')), lyrics.get(uri('A'))]);
  for (const r of both) assert.match(r.reason.message, /took too long/);
  assert.equal((await lyrics.get(uri('A'))).lines.length, 2);
  assert.equal(s.asked.length, 2);
  await wait(80); // the late failure must not surface as an unhandled rejection
});

test('failures are not remembered', async () => {
  const { s, lyrics } = setup((u, n) => { if (n === 1) throw new Error('Spotify closed'); return sample(); });
  await assert.rejects(lyrics.get(uri('A')), /Spotify closed/);
  assert.equal((await lyrics.get(uri('A'))).synced, true);
  assert.equal(s.asked.length, 2);
});

test('"no lyrics" is remembered only briefly', async () => {
  const { s, lyrics } = setup((u, n) => (n === 1 ? null : sample()));
  assert.equal(await lyrics.get(uri('A')), null);
  s.time = 59000;
  assert.equal(await lyrics.get(uri('A')), null);
  assert.equal(s.asked.length, 1);
  s.time = 60000;
  assert.equal((await lyrics.get(uri('A'))).lines.length, 2);
  assert.equal(s.asked.length, 2);
});

test('only the last 20 songs are remembered', async () => {
  const { s, lyrics } = setup();
  const songs = [...'ABCDEFGHIJKLMNOPQRST'].map(uri);
  for (const u of songs) await lyrics.get(u);
  await lyrics.get(songs[0]); // used again, so the second song is now the oldest
  await lyrics.get(uri('Z'));
  assert.equal(lyrics.cache.size, 20);
  s.asked.length = 0;
  await lyrics.get(songs[0]);
  await lyrics.get(songs[1]);
  assert.deepEqual(s.asked, [songs[1]]);
});

test('text is capped and stripped of control characters', () => {
  const { lines, provider } = cleanLyrics({ provider: 'Test\u0000 provider', lines: [
    { at: 1, text: 'a\u0007b\u001b\u009fc\nd' }, { at: 2, text: 'x'.repeat(500) }, { at: 3, text: `${'y'.repeat(299)}\u{1F3B5}` }, { at: 4, text: 42 }] });
  assert.deepEqual(lines.map((l) => l.text), ['abc d', 'x'.repeat(300), 'y'.repeat(299), '']);
  assert.equal(provider, 'Test provider');
});

test('times come out finite, not negative and sorted', () => {
  const { synced, lines } = cleanLyrics({ synced: true, lines: [
    { at: 3000, text: 'third' }, { at: NaN, text: 'with the third' }, { at: -50, text: 'first' }, null, 'junk', { at: 1000, text: 'second' }, { at: Infinity, text: 'with the second' }] });
  assert.equal(synced, true);
  assert.deepEqual(lines, [{ at: 0, text: 'first' }, { at: 1000, text: 'second' }, { at: 1000, text: 'with the second' }, { at: 3000, text: 'third' }, { at: 3000, text: 'with the third' }]);
});

test('lyrics without usable times are not synced and keep their order', () => {
  for (const at of [0, undefined, null, NaN, -1]) {
    const l = cleanLyrics({ synced: true, lines: [{ at, text: 'zebra test line' }, { at, text: 'apple test line' }] });
    assert.deepEqual(l, { synced: false, provider: '', lines: [{ at: 0, text: 'zebra test line' }, { at: 0, text: 'apple test line' }] });
  }
  const told = cleanLyrics({ synced: false, lines: [{ at: 9, text: 'one' }, { at: 5, text: 'two' }] });
  assert.deepEqual([told.synced, told.lines.map((l) => l.text)], [false, ['one', 'two']]);
});

test('empty lines collapse and the length is limited', () => {
  const texts = (list) => cleanLyrics({ lines: list.map((text, i) => ({ at: i + 1, text })) })?.lines.map((l) => l.text);
  assert.deepEqual(texts(['one', '', ' ', '\u0000', 'two', '', 'three']), ['one', '', 'two', '', 'three']);
  assert.equal(texts(Array(1500).fill('test line')).length, 1000);
  assert.equal(texts(['', ' ', '']), undefined);
  for (const junk of [null, undefined, 'text', {}, { lines: 'text' }, { lines: [] }]) assert.equal(cleanLyrics(junk), null);
});

test('lineAt finds the current line', () => {
  const lines = [{ at: 1000 }, { at: 2000 }, { at: 2000 }, { at: 5000 }];
  for (const [position, index] of [[0, -1], [999, -1], [1000, 0], [1999, 0], [2000, 2], [4999, 2], [5000, 3], [9e9, 3], [NaN, -1], [undefined, -1]]) assert.equal(lineAt(lines, position), index, `at ${position}`);
  assert.equal(lineAt([], 10), -1);
  const many = Array.from({ length: 1000 }, (_, i) => ({ at: i * 37 }));
  for (let p = -5; p < 38000; p += 111) assert.equal(lineAt(many, p), many.findLastIndex((l) => l.at <= p));
});
