'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const createTestnet = require('hyperdht/testnet');
const { Network, parseCode } = require('../src/main/network');
const { Decoder, encode, cleanTimeline, cleanIntent } = require('../src/main/wire');
const { PeerClock } = require('../src/main/clock');
const { track, wait } = require('./fake');

const make = (name, bootstrap, friends) => new Network({ seed: crypto.randomBytes(32), token: crypto.randomBytes(8).toString('hex'), name, friends, dht: { bootstrap } });
const until = async (fn, ms = 12000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error(`timed out: ${fn}`); await wait(25); } };

test('friend code to accepted friendship to reconnect', async () => {
  const testnet = await createTestnet(3);
  const a = make('Ana', testnet.bootstrap);
  const b = make('Ben', testnet.bootstrap);
  await Promise.all([a.start(), b.start()]);
  b.add(a.code);
  await until(() => a.requests.size === 1);
  assert.equal(a.online(b.id), false, 'nothing is shared before accepting');
  assert.equal(b.send(a.id, { t: 'x' }), false);
  a.accept(b.id);
  await until(() => a.online(b.id) && b.online(a.id));
  assert.equal(b.friends[a.id].name, 'Ana');
  const got = new Promise((r) => a.once('message', (id, m) => r([id, m])));
  b.send(a.id, { t: 'hi', n: 1 });
  assert.deepEqual(await got, [b.id, { t: 'hi', n: 1 }]);
  a.conns.get(b.id).socket.destroy();
  await until(() => !a.online(b.id));
  await until(() => a.online(b.id) && b.online(a.id));
  await Promise.all([a.close(), b.close()]);
  await testnet.destroy();
});

test('a stranger without an invite is turned away', async () => {
  const testnet = await createTestnet(3);
  const a = make('Ana', testnet.bootstrap);
  const c = make('Cid', testnet.bootstrap);
  c.friends[a.id] = { name: '?', status: 'outgoing', token: '00'.repeat(8) };
  await a.start(); await c.start();
  await wait(2500);
  assert.equal(a.requests.size, 0);
  assert.equal(a.online(c.id), false);
  await Promise.all([a.close(), c.close()]);
  await testnet.destroy();
});

test('friend codes catch typos', () => {
  const n = { code: require('../src/main/network').makeCode(Buffer.alloc(32, 7), Buffer.alloc(8, 9)) };
  assert.equal(parseCode(` ${n.code}\n`).id, '07'.repeat(32));
  assert.throws(() => parseCode(n.code.replace('B', 'C')), /typo/);
  assert.throws(() => parseCode('JAM-abc'), /complete/);
});

test('messages survive being split, and bad data is dropped', () => {
  const out = [];
  const d = new Decoder((m) => out.push(m));
  const bytes = Buffer.concat([encode({ t: 'a', s: 'é' }), encode({ t: 'b' })]);
  for (const x of bytes) d.push(Buffer.from([x]));
  assert.deepEqual(out, [{ t: 'a', s: 'é' }, { t: 'b' }]);
  assert.throws(() => d.push(Buffer.from([255, 255, 255, 255])));
  assert.equal(cleanIntent({ kind: 'select', track: { uri: 'javascript:alert(1)' } }), null);
  const tl = cleanTimeline({ kind: 'select', track: { ...track('1'), image: 'https://evil.example/x.png' }, upcoming: [{ uri: 'nope' }], position: NaN, at: 5, rev: 1, dj: 'x' });
  assert.equal(tl.track.image, '');
  assert.deepEqual([tl.upcoming.length, tl.position], [0, 0]);
});

test('clock offset is found through jitter', () => {
  const c = new PeerClock();
  let t = 1e6;
  for (let i = 0; i < 40; i++) { const up = 20 + Math.random() ** 3 * 80, down = 20 + Math.random() ** 3 * 80; c.add(t, t + up + 5000, t + up + down); t += 1000; }
  assert.ok(Math.abs(c.offset - 5000) < 8, `offset ${c.offset}`);
});
