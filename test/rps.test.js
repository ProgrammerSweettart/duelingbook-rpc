'use strict';
// Runs the real db-rps.user.js — both halves, talking over a working event bus — against the
// recorded matches (live/watched RPS) and against synthetic /view-replay responses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const capDir = path.join(__dirname, '..', 'captures');
const caps = fs.existsSync(capDir) ? fs.readdirSync(capDir).filter((f) => /^dbcap-.*\.json$/.test(f)).sort() : [];

function load({ username = 'Sweettart', gm = new Map() } = {}) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'userscripts', 'db-rps.user.js'), 'utf8');
  const handlers = {};
  const stub = () => ({ style: {}, innerHTML: '', textContent: '', setAttribute() {}, appendChild() {}, remove() {} });
  class FakeWS {
    constructor() { this.l = {}; }
    addEventListener(t, f) { (this.l[t] = this.l[t] || []).push(f); }
    emit(data) { (this.l.message || []).forEach((f) => f({ data })); }
  }
  function FakeXHR() { this.l = {}; this.status = 0; this.responseText = ''; }
  FakeXHR.prototype.open = function (m, url) { this.url = url; };
  FakeXHR.prototype.send = function () {};
  FakeXHR.prototype.addEventListener = function (t, f) { (this.l[t] = this.l[t] || []).push(f); };
  FakeXHR.prototype.respond = function (body) { this.status = 200; this.responseText = body; (this.l.load || []).forEach((f) => f()); };
  const win = {
    username, duelId: 0, currentLabel: 'duel_start',
    GM_getValue: (k, d) => (gm.has(k) ? JSON.parse(gm.get(k)) : d),
    GM_setValue: (k, v) => gm.set(k, JSON.stringify(v)),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      readyState: 'complete', body: stub(), head: null, documentElement: stub(), createElement: stub,
      addEventListener: (t, f) => { (handlers[t] = handlers[t] || []).push(f); },
      dispatchEvent: (e) => { (handlers[e.type] || []).forEach((f) => f(e)); },
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    setInterval: () => 0, setTimeout: () => 0, clearTimeout() {},
    WebSocket: FakeWS, XMLHttpRequest: FakeXHR, console,
  };
  win.window = win;
  vm.createContext(win);
  vm.runInContext(src, win); // sandbox half: loads storage, registers its listeners
  win.pageMain();             // the page half the real script injects
  return { win, ws: new win.WebSocket(), gm, replay: (body) => { const x = new win.XMLHttpRequest(); x.open('POST', 'https://www.duelingbook.com/view-replay?id=1-2'); x.send(); x.respond(JSON.stringify(body)); } };
}
const counts = (s) => ({ ...s.counts });

function liveEvents() {
  const out = [];
  for (const f of caps) {
    for (const e of JSON.parse(fs.readFileSync(path.join(capDir, f), 'utf8')).events) {
      if (e.type === 'globals-diff' && e.changed && e.changed.duelId) out.push({ duelId: e.changed.duelId.to });
      if (e.type === 'ws-in' && e.json && e.json.action === 'Duel' && e.json.play === 'RPS') out.push({ msg: e.json });
    }
  }
  return out;
}

test('builds a book from duels I played and duels I watched', { skip: !caps.length && 'no captures' }, () => {
  const { win, ws } = load();
  for (const ev of liveEvents()) { if (ev.duelId !== undefined) win.duelId = ev.duelId; else ws.emit(JSON.stringify(ev.msg)); }
  const gx = win.__dbrps.stats('GalaxiaxD');
  assert.equal(gx.n, 4, 'counted once although the two captures overlap');
  assert.deepEqual(counts(gx), { R: 2, P: 1, S: 1 });
  assert.equal(gx.lean, null, 'four throws is not a read');
  assert.deepEqual(counts(win.__dbrps.stats("J's Back")), { R: 0, P: 1, S: 1 }, 'seen only while spectating');
  assert.equal(win.__dbrps.stats('Sweettart').n, 3, 'my own throws are kept');
  assert.equal(win.__dbrps.overall().n, 7, '"everyone" excludes me: 5 rounds x 2 throws, 3 of them mine');
  assert.equal(gx.chances, 2); assert.equal(gx.repeats, 0, 'changed his throw after both ties');
  assert.equal(gx.openN, 2, 'two openers: the first round vs me, and the rematch round while I watched');
  assert.deepEqual({ ...gx.myRecord }, { W: 1, L: 0, T: 1 });
});

test('pulls RPS rounds out of a replay, before the viewer deletes them', () => {
  const { win, replay } = load();
  replay({
    id: 88121732,
    player1: { username: 'Alpha' }, player2: { username: 'Beta' },
    plays: [
      { play: 'RPS', player1_choice: 'Rock', player2_choice: 'Rock', winner: '' },          // names omitted: taken from the header
      { play: 'RPS', player1_choice: 'Paper', player2_choice: 'Scissors', winner: 'Beta' },
      { play: 'Pick first', username: 'Beta' },
      { play: 'Normal Summon', username: 'Alpha', card: { id: 1 } },
      { play: 'Back to RPS' },
      { play: 'RPS', player1: 'Alpha', player2: 'Beta', player1_choice: 'Scissors', player2_choice: 'Paper', winner: 'Alpha' },
    ],
  });
  const a = win.__dbrps.stats('Alpha'), b = win.__dbrps.stats('Beta');
  assert.deepEqual(counts(a), { R: 1, P: 1, S: 1 });
  assert.deepEqual(counts(b), { R: 1, P: 1, S: 1 });
  assert.equal(a.duels, 1);
  const rows = JSON.parse(win.__dbrps.export()).throws.filter((x) => x.p === 'Beta');
  assert.deepEqual(rows.map((x) => `${x.i}${x.c}${x.r}`), ['0RT', '1SW', '2PL'], 'round order, results from each side');
  assert.ok(rows.every((x) => x.src === 'replay' && x.d === 88121732));
});

test('the same duel seen live and later in its replay counts once', () => {
  const { win, ws, replay } = load();
  win.duelId = 555;
  ws.emit(JSON.stringify({ action: 'Duel', play: 'RPS', player1: 'Sweettart', player1_choice: 'Paper', player2: 'Gamma', player2_choice: 'Rock', winner: 'Sweettart' }));
  replay({ id: 555, player1: { username: 'Sweettart' }, player2: { username: 'Gamma' }, plays: [{ play: 'RPS', player1_choice: 'Paper', player2_choice: 'Rock', winner: 'Sweettart' }] });
  assert.equal(win.__dbrps.stats('Gamma').n, 1);
});

test('a page reload mid-duel keeps both the opener and the re-roll', () => {
  const gm = new Map();
  const before = load({ gm });
  before.win.duelId = 777;
  before.ws.emit(JSON.stringify({ action: 'Duel', play: 'RPS', seconds: 12, player1: 'Sweettart', player1_choice: 'Rock', player2: 'Epsilon', player2_choice: 'Rock', winner: '' }));
  const after = load({ gm });                                    // reloaded: the local round counter is back to 0
  after.win.duelId = 777;
  after.ws.emit(JSON.stringify({ action: 'Duel', play: 'RPS', seconds: 15, player1: 'Sweettart', player1_choice: 'Paper', player2: 'Epsilon', player2_choice: 'Scissors', winner: 'Epsilon' }));
  const e = after.win.__dbrps.stats('Epsilon');
  assert.equal(e.n, 2, 'the re-roll was not mistaken for the opener');
  assert.equal(e.openN, 1); assert.equal(e.chances, 1, 'one re-roll after a tie'); assert.equal(e.repeats, 0);
  // and the replay of that duel, which stores the same clock, adds nothing
  after.replay({ id: 777, player1: { username: 'Sweettart' }, player2: { username: 'Epsilon' }, plays: [
    { play: 'RPS', seconds: 12, player1_choice: 'Rock', player2_choice: 'Rock', winner: '' },
    { play: 'RPS', seconds: 15, player1_choice: 'Paper', player2_choice: 'Scissors', winner: 'Epsilon' }] });
  assert.equal(after.win.__dbrps.stats('Epsilon').n, 2);
});

test('replay pages are not logged in: "you" is remembered from the main site', () => {
  const gm = new Map();
  const main = load({ username: 'Sweettart', gm });            // a duelingbook.com page says hello with your name
  assert.equal(JSON.parse(gm.get('book.v2')).me, 'Sweettart');
  const rp = load({ username: undefined, gm });                  // www.duelingbook.com/replay: no username global
  rp.replay({ id: 9, player1: { username: 'Sweettart' }, player2: { username: 'Delta' }, plays: [{ play: 'RPS', player1_choice: 'Rock', player2_choice: 'Paper', winner: 'Delta' }] });
  assert.equal(rp.win.__dbrps.overall().n, 1, 'only Delta counts toward "everyone"');
  assert.deepEqual({ ...rp.win.__dbrps.stats('Delta').myRecord }, { W: 0, L: 1, T: 0 });
  assert.ok(main);
});

test('only calls a read when the sample supports it', () => {
  const { win, ws } = load();
  const rock = (k) => { win.duelId = 1000 + k; ws.emit(JSON.stringify({ action: 'Duel', play: 'RPS', player1: 'Sweettart', player1_choice: 'Paper', player2: 'Rocky', player2_choice: 'Rock', winner: 'Sweettart' })); };
  for (let k = 0; k < 5; k++) rock(k);
  assert.equal(win.__dbrps.stats('Rocky').lean, null, 'five is under the floor');
  for (let k = 5; k < 9; k++) rock(k);
  const s = win.__dbrps.stats('Rocky');
  assert.equal(s.n, 9); assert.equal(s.lean, 'R'); assert.equal(s.counter, 'P');
  assert.ok(s.p < 0.001, `9/9 should be decisive, p=${s.p}`);
  const flat = load();
  ['Rock', 'Paper', 'Scissors', 'Rock', 'Paper', 'Scissors', 'Rock', 'Paper', 'Scissors'].forEach((c, k) => {
    flat.win.duelId = 2000 + k;
    flat.ws.emit(JSON.stringify({ action: 'Duel', play: 'RPS', player1: 'Sweettart', player1_choice: 'Rock', player2: 'Even', player2_choice: c, winner: '' }));
  });
  assert.equal(flat.win.__dbrps.stats('Even').lean, null, 'an even spread is never a read');
});
