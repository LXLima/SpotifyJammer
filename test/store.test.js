'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/main/store');

test('settings survive a damaged file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jammer-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'jammer.json');
  const s = new Store(file, { friends: {}, trim: 0 });
  s.set('friends', { ana: 1 }); s.set('trim', 5);
  for (const bad of ['', '{"friends":', '[]', 'null']) {
    fs.writeFileSync(file, bad);
    const back = new Store(file, { friends: {}, trim: 0 });
    assert.deepEqual([back.get('friends'), back.damaged], [{ ana: 1 }, false], `after ${JSON.stringify(bad)}`);
    back.set('trim', 5); back.set('trim', 5);
  }
  fs.writeFileSync(file, 'x'); fs.writeFileSync(`${file}.bak`, 'x');
  const lost = new Store(file, { friends: {}, trim: 0 });
  assert.deepEqual([lost.get('friends'), lost.damaged], [{}, true]);
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('damaged')), 'the damaged file is kept');
});
