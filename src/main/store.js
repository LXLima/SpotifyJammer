'use strict';
const fs = require('fs');
const path = require('path');

class Store {
  constructor(file, defaults) {
    this.file = file;
    this.data = { ...defaults };
    let raw = null;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (raw !== null) {
      try { this.data = { ...defaults, ...JSON.parse(raw) }; } catch {
        // Never silently replace someone's identity and friends: keep the damaged file.
        fs.renameSync(file, `${file}.damaged-${Date.now()}`);
      }
    }
  }
  get(k) { return this.data[k]; }
  set(k, v) { this.data[k] = v; this.save(); }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2));
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
}
module.exports = { Store };
