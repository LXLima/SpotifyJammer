'use strict';
// Estimates how far a peer's clock is from ours, NTP style. The samples with the
// shortest round trip carry the least queueing noise, so only those are used.
const KEEP = 40;

class PeerClock {
  constructor() { this.samples = []; this.offset = 0; this.rtt = null; }

  // sent/received are on our clock, remote is the peer's clock when it answered.
  add(sent, remote, received) {
    const rtt = received - sent;
    if (!(rtt >= 0 && rtt < 5000) || !Number.isFinite(remote)) return;
    this.samples.push({ rtt, offset: remote - (sent + received) / 2 });
    if (this.samples.length > KEEP) this.samples.shift();
    const best = [...this.samples].sort((a, b) => a.rtt - b.rtt).slice(0, Math.max(1, Math.ceil(this.samples.length / 4)));
    this.offset = median(best.map((s) => s.offset));
    this.rtt = median(this.samples.slice(-9).map((s) => s.rtt));
  }

  get ready() { return this.samples.length >= 3; }
}

function median(list) {
  const s = [...list].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

module.exports = { PeerClock, median };
