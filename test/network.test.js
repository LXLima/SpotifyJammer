'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const DHT = require('hyperdht');
const createTestnet = require('hyperdht/testnet');
const { Network, parseCode } = require('../src/main/network');
const { Decoder, encode, cleanTimeline, cleanIntent } = require('../src/main/wire');
const { PeerClock } = require('../src/main/clock');
const { track, wait } = require('./fake');

const make = (name, bootstrap, more) => new Network({ seed: crypto.randomBytes(32), token: crypto.randomBytes(8).toString('hex'), name, dht: { bootstrap }, ...more });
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

// Two that are already friends.
const pair = async (bootstrap, more = {}, other = more) => {
  const a = make('Ana', bootstrap, more), b = make('Ben', bootstrap, other);
  a.friends[b.id] = { name: 'Ben', status: 'friend' };
  b.friends[a.id] = { name: 'Ana', status: 'friend' };
  await a.start(); await b.start();
  await until(() => a.online(b.id) && b.online(a.id));
  return [a, b];
};
// Someone who speaks the protocol but follows none of its manners.
function rude(bootstrap, to, first = []) {
  const dht = new DHT({ bootstrap });
  const socket = dht.connect(Buffer.from(to.id, 'hex'));
  const p = { id: socket.publicKey.toString('hex'), got: [], closed: false, say: (m) => socket.write(encode(m)), bytes: (b) => socket.write(b), end: () => dht.destroy({ force: true }) };
  const d = new Decoder((m) => p.got.push(m));
  socket.on('error', () => {}); socket.on('data', (x) => d.push(x)); socket.on('close', () => { p.closed = true; });
  socket.on('open', () => { p.open = true; first.forEach(p.say); });
  return p;
}

test('friends learn which version the other runs, strangers learn nothing', async () => {
  const testnet = await createTestnet(3);
  const a = make('Ana', testnet.bootstrap, { version: '0.3.1' });
  const b = make('Ben', testnet.bootstrap, { version: '0.3.0' });
  const heard = [];
  a.on('friend-version', (id, v) => heard.push(['a', id === b.id, v]));
  b.on('friend-version', (id, v) => heard.push(['b', id === a.id, v]));
  await a.start(); await b.start();
  const spy = rude(testnet.bootstrap, a);
  await until(() => spy.got.length);
  assert.deepEqual(Object.keys(spy.got[0]).sort(), ['friend', 't', 'v']);
  b.add(a.code);
  await until(() => a.requests.size === 1);
  assert.equal(heard.length, 0, 'not before accepting');
  a.accept(b.id);
  await until(() => heard.length === 2);
  assert.deepEqual(heard.sort(), [['a', true, '0.3.0'], ['b', true, '0.3.1']]);
  a.conns.get(b.id).socket.destroy();
  await until(() => heard.length === 4);
  await Promise.all([a.close(), b.close(), spy.end()]);
  await testnet.destroy();
});

test('a peer that sends no version, or a strange one, is still a friend', async () => {
  const testnet = await createTestnet(3);
  for (const version of [undefined, '1.2', '1.2.3-x', 12, { a: 1 }, '1'.repeat(99)]) {
    const heard = [];
    const a = make('Ana', testnet.bootstrap, { version: '0.3.0' }), b = make('Ben', testnet.bootstrap, { version });
    a.friends[b.id] = { name: 'Ben', status: 'friend' }; b.friends[a.id] = { name: 'Ana', status: 'friend' };
    a.on('friend-version', (id, v) => heard.push(v));
    await a.start(); await b.start();
    await until(() => a.online(b.id) && b.online(a.id));
    assert.deepEqual(heard, []);
    await Promise.all([a.close(), b.close()]);
  }
  await testnet.destroy();
});

test('declining sticks until we add them ourselves', async () => {
  const testnet = await createTestnet(3);
  const a = make('Ana', testnet.bootstrap, { limits: { declined: 2 } });
  const b = make('Ben', testnet.bootstrap);
  await a.start(); await b.start();
  b.add(a.code);
  await until(() => a.requests.size === 1);
  let asked = 0;
  a.on('change', () => { asked += a.requests.size; });
  a.decline(b.id);
  await wait(3500); // their app tries again meanwhile
  assert.deepEqual([asked, a.requests.size, a.conns.size], [0, 0, 0]);
  a.add(b.code);
  await until(() => a.online(b.id) && b.online(a.id));
  for (const id of ['x', 'y', 'z']) a.decline(id);
  assert.deepEqual([...a.declined], ['y', 'z'], 'the list stays short');
  await Promise.all([a.close(), b.close()]);
  await testnet.destroy();
});

test('only real changes are announced', async () => {
  const testnet = await createTestnet(3);
  const [a, b] = await pair(testnet.bootstrap);
  await wait(200);
  let changes = 0;
  a.on('change', () => changes++);
  const c = b.conns.get(a.id);
  for (let i = 0; i < 20; i++) b._raw(c, { t: 'hello', v: 1, name: `Ben ${i}`, friend: true });
  for (let i = 0; i < 20; i++) b.rename('Ben');
  b.send(a.id, { t: 'name', name: '' });
  await wait(300);
  assert.deepEqual([changes, a.friends[b.id].name], [0, 'Ben']);
  b.rename('Benno');
  await until(() => a.friends[b.id].name === 'Benno');
  assert.equal(changes, 1);
  const spy = rude(testnet.bootstrap, a, [{ t: 'hello', v: 1 }]);
  await until(() => spy.closed);
  assert.equal(changes, 1, 'strangers coming and going change nothing');
  await Promise.all([a.close(), b.close(), spy.end()]);
  await testnet.destroy();
});

test('strangers get little time and little room', async () => {
  const testnet = await createTestnet(3);
  const a = make('Ana', testnet.bootstrap, { limits: { helloMs: 1200, strangers: 2 } });
  await a.start();
  const silent = [1, 2].map(() => rude(testnet.bootstrap, a));
  await until(() => a.conns.size === 2);
  const third = rude(testnet.bootstrap, a, [{ t: 'hello', v: 1, name: 'Cid', token: a.token }]);
  await until(() => third.closed);
  assert.equal(a.requests.size, 0);
  await until(() => silent.every((s) => s.closed), 4000);
  // With an invite they may wait for an answer as long as they like.
  const guest = rude(testnet.bootstrap, a, [{ t: 'hello', v: 1, name: 'Dee', token: a.token }]);
  await until(() => a.requests.size === 1);
  await wait(1600);
  assert.deepEqual([guest.closed, a.requests.get(guest.id).name], [false, 'Dee']);
  // Before we accept them there is no reason to send anything big.
  guest.bytes(Buffer.from([0, 0, 0x20, 0]));
  await until(() => guest.closed, 3000);
  assert.equal(a.requests.size, 0);
  await Promise.all([a.close(), third.end(), guest.end(), ...silent.map((s) => s.end())]);
  await testnet.destroy();
});

test('a flood ends the connection, heavy normal use does not', async () => {
  const testnet = await createTestnet(3);
  const [a, b] = await pair(testnet.bootstrap);
  let got = 0, offline = 0;
  a.on('message', () => got++);
  a.on('offline', () => offline++);
  for (let i = 0; i < 150; i++) b.send(a.id, { t: 'x' }); // all at once, as after a hiccup
  for (let i = 0; i < 40; i++) { await wait(50); b.send(a.id, { t: 'x' }); }
  b.send(a.id, { t: 'x', data: 'x'.repeat(3e6) });
  await until(() => got === 191);
  assert.equal(offline, 0);
  for (let i = 0; i < 1000; i++) b.send(a.id, { t: 'x' });
  await until(() => offline === 1);
  assert.ok(got < 191 + 260, `${got} came through`);
  await Promise.all([a.close(), b.close()]);
  await testnet.destroy();
});

test('someone we removed does not keep knocking', async () => {
  const testnet = await createTestnet(3);
  const [a, b] = await pair(testnet.bootstrap);
  let knocks = 0;
  const attach = a._attach;
  a._attach = function (...args) { knocks++; return attach.apply(this, args); };
  a.remove(b.id);
  await wait(6000);
  assert.ok(knocks >= 1 && knocks <= 4, `${knocks} tries in 6 s`);
  assert.deepEqual([b.online(a.id), b.friends[a.id].name], [false, 'Ana']);
  a.add(b.code); // and it still works when we change our mind
  await until(() => a.online(b.id) && b.online(a.id));
  await Promise.all([a.close(), b.close()]);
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

test('a changed PC clock is noticed at once', () => {
  const c = new PeerClock();
  for (let i = 0, t = 1e6; i < 30; i++, t += 1000) c.add(t, t + 30 + 500, t + 60);
  c.add(2e6, 2e6 + 30 + 3500, 2e6 + 60);
  assert.ok(Math.abs(c.offset - 3500) < 5, `offset ${c.offset}`);
});

test('clock offset is found through jitter', () => {
  const c = new PeerClock();
  let t = 1e6;
  for (let i = 0; i < 40; i++) { const up = 20 + Math.random() ** 3 * 80, down = 20 + Math.random() ** 3 * 80; c.add(t, t + up + 5000, t + up + down); t += 1000; }
  assert.ok(Math.abs(c.offset - 5000) < 8, `offset ${c.offset}`);
});
