'use strict';

// The RPS book on disk: one JSON file, written atomically (temp file + rename) and debounced.
// DuelingBook usernames are unique, but lookups from Discord ignore case.

const fs = require('node:fs');
const path = require('node:path');

const MAX_ROWS = 200000; // ~25 MB; far beyond any real book, but a hard ceiling all the same

class RpsStore {
  constructor(file, { log = () => {}, debounceMs = 1000 } = {}) {
    this.file = file;
    this.log = log;
    this.debounceMs = debounceMs;
    this.data = { v: 1, rows: [], settings: {} };
    this.keys = new Set();
    this.timer = null;
    this.load();
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (d && Array.isArray(d.rows)) this.data = { v: 1, rows: d.rows, settings: d.settings || {} };
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // never silently discard a book we couldn't parse: set it aside and start fresh
        const aside = `${this.file}.corrupt-${Date.now()}`;
        try { fs.renameSync(this.file, aside); this.log(`RPS book unreadable (${e.message}); moved to ${aside}`); } catch { /* ignore */ }
      }
    }
    this.keys = new Set(this.data.rows.map((r) => r.k));
  }

  add(rows) {
    let added = 0;
    for (const r of rows || []) {
      if (!r || typeof r.k !== 'string' || this.keys.has(r.k)) continue;
      this.keys.add(r.k);
      this.data.rows.push(r);
      added++;
    }
    if (added) {
      if (this.data.rows.length > MAX_ROWS) {
        this.data.rows.splice(0, this.data.rows.length - MAX_ROWS);
        this.keys = new Set(this.data.rows.map((r) => r.k));
      }
      this.scheduleSave();
    }
    return added;
  }

  rows() { return this.data.rows; }

  // exact name first, then case-insensitive
  resolve(name) {
    if (typeof name !== 'string' || !name.trim()) return undefined;
    const want = name.trim();
    let ci;
    for (const r of this.data.rows) {
      if (r.p === want) return r.p;
      if (!ci && r.p.toLowerCase() === want.toLowerCase()) ci = r.p;
    }
    return ci;
  }

  players() {
    const m = new Map();
    for (const r of this.data.rows) m.set(r.p, (m.get(r.p) || 0) + 1);
    return [...m.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  }

  search(prefix, limit = 25) {
    const q = String(prefix || '').toLowerCase();
    const all = this.players();
    const starts = all.filter((p) => p.name.toLowerCase().startsWith(q));
    const contains = q ? all.filter((p) => !p.name.toLowerCase().startsWith(q) && p.name.toLowerCase().includes(q)) : [];
    return [...starts, ...contains].slice(0, limit);
  }

  get(key) { return this.data.settings[key]; }
  set(key, value) { this.data.settings[key] = value; this.scheduleSave(); }

  scheduleSave() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.saveNow(); }, this.debounceMs);
    if (this.timer.unref) this.timer.unref();
  }

  saveNow() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      const fd = fs.openSync(tmp, 'w');
      try { fs.writeSync(fd, JSON.stringify(this.data)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, this.file); // fsync first, so a power cut can't leave an empty book behind the rename
    } catch (e) {
      this.log(`could not save the RPS book: ${e.message}`);
    }
  }
}

module.exports = { RpsStore };
