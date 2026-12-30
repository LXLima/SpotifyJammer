'use strict';
const fs = require('fs');
const path = require('path');

class Store {
  constructor(file, defaults) {
    this.file = file;
    this.data = { ...defaults };
    this.damaged = false;
    // The last good copy comes second: losing this file means losing identity and friends.
    for (const name of [file, `${file}.bak`]) {
      let raw;
      try { raw = fs.readFileSync(name, 'utf8'); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      try {
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not settings');
        this.data = { ...defaults, ...data };
        this.damaged = false;
        return;
      } catch {
        this.damaged = true;
        fs.renameSync(name, `${name}.damaged-${Date.now()}`);
      }
    }
  }
  get(k) { return this.data[k]; }
  set(k, v) { this.data[k] = v; this.save(); }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2));
    try { fs.copyFileSync(this.file, `${this.file}.bak`); } catch { /* first save */ }
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
}
module.exports = { Store };
