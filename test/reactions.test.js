'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Room } = require('../src/main/room');
const { REACTIONS } = require('../src/main/wire');
const { FakePlayer, wait } = require('./fake');

// Everyone is connected to the first one, who starts the session.
async function party(t, names) {
  const nets = names.map((name) => Object.assign(new EventEmitter(), { id: name[0].repeat(64), name, friends: {}, online: () => true }));
  const [hub, ...guests] = nets;
  const by = new Map(nets.map((n) => [n.id, n]));
  for (const g of guests) { hub.friends[g.id] = { name: g.name }; g.friends[hub.id] = { name: hub.name }; }
  for (const n of nets) n.send = (id, m) => { if (!n.friends[id]) return false; const copy = JSON.parse(JSON.stringify(m)); setTimeout(() => by.get(id).emit('message', n.id, copy), 5); return true; };
  const people = nets.map((net) => {
    const player = new FakePlayer(); const room = new Room({ net, player }); const seen = [];
    room.on('reaction', (e, from) => seen.push([e, by.get(from)?.name]));
    t.after(() => { room.close(); player.stop(); });
    return { net, room, seen };
  });
  for (const g of guests) people[0].room.invite(g.id);
  await wait(20);
  for (const p of people.slice(1)) p.room.join(hub.id);
  await wait(1100); // the list of who is there follows at most once a second
  return people;
}

test('a reaction reaches everyone else once, with the name of who sent it', async (t) => {
  const [ana, ben, cid] = await party(t, ['ana', 'ben', 'cid']);
  assert.equal(ben.room.react('🔥'), true);
  assert.equal(ana.room.react('❤️'), true);
  await wait(60);
  assert.deepEqual(ana.seen, [['🔥', 'ben']]);
  assert.deepEqual(ben.seen, [['❤️', 'ana']]);
  assert.deepEqual(cid.seen.sort(), [['❤️', 'ana'], ['🔥', 'ben']].sort());
});

test('only known reactions get through, and not a flood of them', async (t) => {
  const [ana, ben] = await party(t, ['ana', 'ben']);
  for (const e of ['<b>hi</b>', '', null, 7, ['🔥'], 'constructor', '__proto__']) {
    assert.equal(ben.room.react(e), false);
    ben.net.send(ana.net.id, { t: 'react', e });
    ana.net.send(ben.net.id, { t: 'react', e, by: ana.net.id });
  }
  await wait(40);
  assert.deepEqual([ana.seen, ben.seen], [[], []]);
  for (let i = 0; i < 100; i++) { ben.net.send(ana.net.id, { t: 'react', e: '🔥' }); ana.net.send(ben.net.id, { t: 'react', e: '🔥', by: `${i}` }); }
  await wait(60);
  assert.deepEqual([ana.seen.length, ben.seen.length], [12, 12]);
  await wait(1000);
  assert.equal(ben.room.react('🔥'), true);
  await wait(40);
  assert.equal(ana.seen.length, 13, 'and later ones are welcome again');
});

test('there has to be somebody to react to', async (t) => {
  const [ana, ben] = await party(t, ['ana', 'ben']);
  ben.net.send(ana.net.id, { t: 'react', e: '🔥' });
  ben.room.leave();
  await wait(60);
  assert.equal(ana.seen.length, 1);
  assert.deepEqual([ana.room.react('🔥'), ben.room.react('🔥')], [false, false]);
  ben.net.send(ana.net.id, { t: 'react', e: '🔥' }); // a friend, but not in the session
  await wait(40);
  assert.equal(ana.seen.length, 1);
  assert.equal(Object.keys(REACTIONS).length, 6);
});
