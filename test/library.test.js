'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Library } = require('../src/main/library');
const { track, uri, wait } = require('./fake');

const LIST = `spotify:playlist:${'L'.repeat(22)}`;
function setup(theirs) {
  const lists = new Map();
  const data = { copies: {}, shareLibrary: true };
  const page = (names, { offset, limit }) => ({ total: names.length, count: Math.min(limit, names.length - offset), tracks: names.slice(offset, offset + limit).map((n) => track(n)) });
  const bridge = { status: 'ready', async call(name, a) {
    await wait(5);
    if (name === 'library') return [...lists.keys()].map((u) => ({ uri: u, name: 'x', owner: '', image: '', count: 1 }));
    if (name === 'tracks') return page(lists.get(a.uri), a);
    if (name === 'createPlaylist') { const u = `spotify:playlist:${String(lists.size).padEnd(22, 'C')}`; lists.set(u, []); return u; }
    if (name === 'addToPlaylist') lists.get(a.uri).push(...a.uris.map((u) => u.split(':')[2][0]));
    return null;
  } };
  const net = { send: () => true };
  const lib = new Library({ net, room: new EventEmitter(), bridge, store: { get: (k) => data[k], set: (k, v) => { data[k] = v; } } });
  lib._ask = async (_peer, _what, a) => { await wait(5); return page(theirs, { offset: a.offset, limit: 200 }); };
  return { lib, lists };
}

test('a copied playlist keeps deliberate repeats, and updating adds only what is new', async () => {
  const theirs = ['i', 'b', 'i', 'c'];
  const { lib, lists } = setup(theirs);
  assert.deepEqual(await lib.import('ana', LIST, 'Mix'), { added: 4, total: 4 });
  const [mine] = [...lists.values()];
  assert.deepEqual(mine, ['i', 'b', 'i', 'c']);
  assert.equal((await lib.import('ana', LIST, 'Mix')).added, 0);
  theirs.push('b', 'd');
  assert.equal((await lib.import('ana', LIST, 'Mix')).added, 2);
  assert.deepEqual(mine, ['i', 'b', 'i', 'c', 'b', 'd']);
});

test('pressing copy twice makes one playlist', async () => {
  const { lib, lists } = setup(['a', 'b']);
  await Promise.all([lib.import('ana', LIST, 'Mix'), lib.import('ana', LIST, 'Mix')]);
  assert.deepEqual([...lists.values()], [['a', 'b']]);
});

test('a playlist that never ends is cut off', async () => {
  const { lib } = setup([]);
  let asked = 0;
  lib._ask = async () => { asked++; return { total: 1e6, count: 1e-9, tracks: [track('a')] }; };
  await lib.tracks('ana', LIST);
  assert.equal(asked, 1);
  assert.equal(uri('a'), track('a').uri);
});
