'use strict';
// Replays a db-capture JSON through the real userscript (userscripts/db-presence.user.js) in a vm
// sandbox: socket messages go through the hooked WebSocket, global changes are applied to the fake
// window, and the sequence of computed states is checked. Skips if no capture is present.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const capDir = path.join(__dirname, '..', 'captures');
const capture = fs.existsSync(capDir) ? fs.readdirSync(capDir).filter((f) => /^dbcap-.*\.json$/.test(f)).sort().pop() : null;

function loadUserscript(reveal, { pathname = '/' } = {}) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'userscripts', 'db-presence.user.js'), 'utf8');
  const els = {};
  class FakeWS {
    constructor(url) { this.url = url; this.listeners = {}; }
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
    emit(data) { for (const f of this.listeners.message || []) f({ data }); }
    send() {} // patched by the userscript's outbound hook
  }
  function FakeXHR() { this.l = {}; this.status = 0; this.responseText = ''; }
  FakeXHR.prototype.open = function (m, url) { this.url = url; };
  FakeXHR.prototype.send = function () {};
  FakeXHR.prototype.addEventListener = function (t, f) { (this.l[t] = this.l[t] || []).push(f); };
  FakeXHR.prototype.respond = function (body) { this.status = 200; this.responseText = body; (this.l.load || []).forEach((f) => f()); };
  const mem = new Map();
  if (reveal) mem.set('dbrpc.reveal', reveal);
  const storage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  let clock = 0;
  const stubEl = () => ({ textContent: '', remove() {}, appendChild() {}, hasAttribute: () => false, setAttribute() {} });
  const win = {
    Date: class extends Date { static now() { return clock; } }, // the userscript only calls Date.now()
    setClock: (t) => { clock = t; },
    // Enough DOM for the injector to run harmlessly; the test then calls pageMain() itself.
    document: {
      readyState: 'complete',
      getElementById: (id) => els[id] || null,
      addEventListener() {}, dispatchEvent() {},
      createElement: stubEl, documentElement: stubEl(), head: null,
    },
    CustomEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    location: { href: 'https://www.duelingbook.com' + pathname, pathname },
    navigator: { sendBeacon: (url, body) => { win.__beacons.push(JSON.parse(body)); } },
    localStorage: storage, sessionStorage: storage,
    // what the service would receive, split by endpoint
    __presencePosts: [], __rpsPosts: [], __replayPosts: [], __beacons: [], __pagehide: [], __headers: [], master: 2,
    fetch: async (url, opts) => {
      win.__headers.push(opts.headers || {});
      const body = JSON.parse(opts.body);
      if (/\/rps$/.test(url)) win.__rpsPosts.push(body);
      else if (/\/replay$/.test(url)) win.__replayPosts.push(body);
      else { win.__lastPost = body; win.__presencePosts.push(body); }
      return { ok: true };
    },
    XMLHttpRequest: FakeXHR,
    setInterval: () => 0, setTimeout: () => 0, clearTimeout() {},
    addEventListener: (type, f) => { if (type === 'pagehide') win.__pagehide.push(f); }, console,
    WebSocket: FakeWS,
  };
  win.window = win;
  vm.createContext(win);
  vm.runInContext(src, win);
  win.pageMain(); // the page half, which the real script injects into the page
  return { win, els };
}

function runReplay(reveal) {
  const { events } = JSON.parse(fs.readFileSync(path.join(capDir, capture), 'utf8'));
  const { win, els } = loadUserscript(reveal);
  const ws = new win.WebSocket('wss://duel.duelingbook.com:8443/'); // goes through the hook
  const transitions = [];
  let last = null;
  const iso = (t) => new Date(t).toISOString().slice(11, 19);
  const step = (t) => {
    win.setClock(t);
    const s = win.__dbrpc.tick(); // what would actually be posted (after browsing settle)
    const key = JSON.stringify(s);
    if (key !== last) { last = key; transitions.push(Object.assign({ at: iso(t) }, s)); }
  };
  // Apply events, but sample the state the way the userscript does (a poll, not per-event): only
  // after all events that landed within the same few ms of site-side work have been applied.
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const next = events[i + 1];
    const sampleAfter = !next || next.t - e.t > 500; // a 1 s poll sees the site only once its handlers have settled
    switch (e.type) {
      case 'globals': Object.assign(win, e.primitives); break;
      case 'globals-diff': for (const [k, v] of Object.entries(e.changed)) { if (v.to === '[deleted]') delete win[k]; else win[k] = v.to; } break;
      case 'duel':
        if ('deckData' in e.snap) win.deckData = e.snap.deckData && typeof e.snap.deckData === 'object' ? e.snap.deckData : undefined;
        for (const k of ['player1', 'player2']) if (e.snap[k] && typeof e.snap[k] === 'object') win[k] = { username: e.snap[k].username, lifepoints: e.snap[k].lifepoints };
        break;
      case 'screen': win.currentLabel = e.currentLabel; els.decklist_cb = { selectedOptions: e.deckName ? [{ textContent: e.deckName }] : [] }; break;
      case 'ws-in':
        // mirror how main.js maintains window.decks: the login list, then single-deck responses upsert by id
        if (e.json && e.json.action === 'Connected' && Array.isArray(e.json.decks)) win.decks = e.json.decks.map((d) => ({ id: d.id, label: d.name }));
        if (e.json && e.json.action === 'Load decks' && e.json.id && e.json.name) win.decks = (win.decks || []).filter((d) => d.id !== e.json.id).concat([{ id: e.json.id, label: e.json.name }]);
        if (e.json) ws.emit(JSON.stringify(e.json)); else if (e.raw) ws.emit(e.raw);
        break;
      case 'ws-out': if (e.json) ws.send(JSON.stringify(e.json)); break;
      default: break;
    }
    win.setClock(e.t);
    if (sampleAfter) step(e.t);
  }
  return { transitions, events, win };
}

const drain = async () => { for (let k = 0; k < 50; k++) await new Promise((r) => setImmediate(r)); };

test('replays the captured match through the userscript', { skip: !capture && 'no captures/dbcap-*.json' }, async () => {
  const { transitions, events, win } = runReplay();
  await drain(); // the RPS queue flushes asynchronously, as it would between real ticks
  // eslint-disable-next-line no-console
  console.log('  transitions:\n' + transitions.map((t) => '    ' + JSON.stringify(t)).join('\n'));

  const duels = transitions.filter((t) => t.kind === 'duel');
  const decks = transitions.filter((t) => t.kind === 'deck');
  const browsing = transitions.filter((t) => t.kind === 'browsing');
  assert.ok(browsing.some((b) => b.screen === 'main_menu') && browsing.some((b) => b.screen === 'duel_room'), 'browsing states for lobby screens');
  assert.ok(!browsing.some((b) => b.screen === 'profile_viewer' && b.at >= '01:57:30' && b.at < '01:57:45'), 'the 4-second pass through a profile at 01:57:32 is never reported');
  assert.ok(browsing.some((b) => b.pool && b.pool.formatCode === 'ar' && b.pool.isMatch), 'pool wait state with format from the outbound Join pool');
  assert.ok(browsing.some((b) => b.hosting && b.hosting.formatCode === 'uu' && b.hosting.isMatch), 'hosting wait state with format from the outbound Host duel');
  // spectating (second capture): series score from 'Watch duel', concessions applied between syncs
  const watching = transitions.filter((t) => t.kind === 'watching');
  assert.ok(watching.length > 0, 'watching states present');
  assert.ok(watching.every((w) => w.formatCode), 'watch format always known (from the Watch duel response)');
  // the capture snapshots player objects ~50 ms after 'Watch duel' (the site fills them synchronously), so allow one nameless sample per join
  for (let i = 0; i < watching.length; i++) if (!watching[i].players) assert.ok(watching[i + 1] && watching[i + 1].players && watching[i + 1].at <= watching[i].at.replace(/\d\d$/, (ss) => String(+ss + 5).padStart(2, '0')), `players known within seconds of joining at ${watching[i].at}`);
  // joined a series past its first best-of-3 → only the series is known
  const w3 = watching.find((w) => w.at >= '01:57:36' && w.at < '01:58:00');
  assert.equal(w3.game, undefined); assert.equal(String(w3.seriesScore), '0,2,0'); assert.equal(w3.seriesGame, 3);
  // first witnessed siding → exact best-of-3 from then on ("(0-1-0)" in the siding text at 02:03:10)
  const w2s = watching.find((w) => w.at >= '02:03:10' && w.siding);
  assert.equal(String(w2s.score), '0,1,0'); assert.equal(w2s.game, 2);
  // rejoined at series 0-3; GalaxiaxD's concession at 02:06:17 → bo3 text "(1-1-0)" → siding for game 3 of 3
  const w5s = watching.find((w) => w.at >= '02:06:17' && w.siding);
  assert.equal(String(w5s.score), '1,1,0'); assert.equal(w5s.game, 3); assert.equal(String(w5s.seriesScore), '1,3,0', 'series moved provisionally by the concession');
  // final concession then 'Back to RPS' (1-4-0): a fresh best-of-3, series game 6
  const w6 = watching.filter((w) => w.at >= '02:13:03').pop();
  assert.equal(w6.game, 1); assert.equal(String(w6.score), '0,0,0'); assert.equal(w6.seriesGame, 6); assert.equal(String(w6.seriesScore), '1,4,0');
  assert.ok(watching.some((w) => w.turn > 1), 'turn counter present while watching');
  assert.ok(!transitions.some((t) => t.away), 'never AFK in this capture');
  assert.ok(duels.filter((d) => d.players).every((d) => d.players[0] === 'Sweettart'), 'player1 is always me');
  assert.ok(duels.some((d) => d.lp && d.lp[0] !== d.lp[1]), 'life points tracked');
  assert.ok(decks.length >= 3, 'deck editor visits are reported (names are withheld by the default reveal policy)');
  // match 1: Advanced rated, quit during game 1
  const m1 = duels.filter((d) => d.startedAt === duels[0].startedAt);
  assert.equal(m1[0].formatCode, 'ar');
  assert.equal(m1[0].rated, true);
  assert.deepEqual([m1[0].game, m1[0].of, m1[0].siding], [1, 3, false]);
  assert.ok(m1.every((d) => d.formatCode === 'ar'), 'format never blanks during match 1');
  // match 2: Unlimited unrated, game 1 → siding → game 2 → over
  const m2 = duels.filter((d) => d.startedAt !== duels[0].startedAt);
  assert.ok(m2.length >= 3, 'match 2 has game1/siding/game2 states');
  assert.ok(m2.every((d) => d.formatCode === 'uu' && d.rated === false && d.of === 3), 'match 2 facts stable');
  const phases = m2.map((d) => `${d.game}${d.siding ? 's' : ''}`).filter((v, i, a) => v !== a[i - 1]);
  assert.deepEqual(phases, ['1', '2s', '2'], 'game 1 → siding for game 2 → game 2');
  assert.equal(String(m2.find((d) => d.siding).score), '0,1,0', 'my concession shows as a loss before Begin next duel confirms it');
  assert.equal(String(m2[m2.length - 1].lp), '4300,6000', 'life points at the end of game 2'); // String(): the array comes from the vm realm
  assert.ok(m2.every((d) => d.deck === undefined && d.lastCard === undefined), 'unrated match reveals neither deck nor card art');
  assert.ok(duels.filter((d) => d.rated).every((d) => d.kind === 'duel'), 'rated duels present to compare against');
  assert.ok(m2.some((d) => d.turn === 4), 'turn counter');
  win.__dbrpc.tick();
  assert.equal(win.__lastPost.me, 'Sweettart');
  assert.equal(win.__lastPost.avatar, 'https://images.duelingbook.com/card-pics/15902.jpg', 'pic 15902.jpg resolves to card art, as getAvatarStart() does');
  assert.equal(new Set(m2.map((d) => d.startedAt)).size, 3, 'per-phase timer: game 1, siding, game 2');
  assert.ok(watching.some((w) => w.watchers >= 1), 'spectator count while watching');
  // J's Back conceded the deciding game at 02:12:57 while I watched → result card naming the winner, gone once Back to RPS restarts the duel
  const wres = transitions.find((t) => t.kind === 'result' && t.winner);
  assert.ok(wres && wres.at >= '02:12:57' && wres.at < '02:13:03', 'spectator result card right after the final concession');
  assert.equal(wres.winner, 'GalaxiaxD');
  assert.equal(wres.score, undefined, 'rejoined mid-best-of-3 with no siding witnessed → no score to claim');
  assert.equal(transitions[transitions.indexOf(wres) + 1].kind, 'watching', 'back to watching on the rematch');
  // every RPS round the socket delivered went to /rps, with the duel and the server's clock
  const live = win.__rpsPosts.filter((x) => x.kind === 'live');
  assert.deepEqual(live.map((x) => `${x.duelId}:${x.msg.seconds}:${x.msg.player2_choice}`), [
    '85222691:14:Scissors', '85222855:16:Scissors', '85222855:24:Rock', '85223199:1654:Paper', '85223199:1657:Rock']);
  assert.ok(live.every((x) => x.me === 'Sweettart'), 'tells the service who "you" are');
  assert.deepEqual(Object.keys(live[0].msg).sort(), ['player1', 'player1_choice', 'player2', 'player2_choice', 'seconds', 'winner'], 'only the round, nothing else from the socket');
  const res = transitions.find((t) => t.kind === 'result');
  assert.ok(res && res.at >= '01:40:49' && res.at < '01:41:01', 'result card right after the final concession');
  assert.equal(res.won, false); assert.equal(String(res.score), '0,2,0');

  // after the final Admit defeat {over:true} the duel state ends (result screen → browsing 'Match over'), before Quit duel
  const lastDuelIdx = transitions.lastIndexOf(m2[m2.length - 1]);
  assert.notEqual(transitions[lastDuelIdx + 1].kind, 'duel');
  assert.ok(transitions[lastDuelIdx + 1].at < '01:41:01', 'duel ended at match end (01:40:50), not at Quit duel (01:41:01)');
});

test("reveal policy: 'ranked' hides deck-building and solo; 'always' still never leaks a set card", { skip: !capture && 'no captures/dbcap-*.json' }, () => {
  // default policy: nothing about what I'm playing escapes outside a rated duel
  const def = runReplay().transitions;
  assert.ok(def.filter((t) => t.kind === 'deck').every((t) => t.deckName === undefined), 'deck editor names stay private');
  assert.ok(def.filter((t) => t.kind === 'solo').every((t) => t.deck === undefined && t.lastCard === undefined), 'solo testing stays private');

  // opted in: the deck and the card art appear, and the face-down rule still holds
  const { transitions, events } = runReplay('always');
  assert.ok(transitions.some((t) => t.kind === 'deck' && t.deckName), 'deck editor names appear when opted in');
  const withCard = transitions.filter((t) => t.lastCard);
  assert.ok(withCard.some((d) => d.lastCard.name === 'Swap Frog' && d.lastCard.id === 4137), 'a face-up play of mine shows as the card art');
  const mine = (play) => events.filter((e) => e.type === 'ws-in' && e.json && e.json.action === 'Duel' && play(e.json.play) && e.json.username === 'Sweettart');
  const setIds = new Set(mine((p) => /^Set /.test(p)).map((e) => e.json.id));
  assert.ok(setIds.size > 0 && !withCard.some((d) => setIds.has(d.lastCard.id)), 'nothing I set face-down ever becomes the art');
  const summoned = new Set(mine((p) => ['Normal Summon', 'SS ATK', 'SS DEF', 'Activate ST', 'To ST', 'OL ATK', 'OL DEF', 'Declare'].includes(p)).filter((e) => e.json.card).map((e) => e.json.card.id));
  for (const d of withCard) assert.ok(summoned.has(d.lastCard.id), `card ${d.lastCard.id} shown only because of a public play`);
});

test('replay tab: hands the RPS rounds to the service, and never touches your Discord card', async () => {
  const { win } = loadUserscript(undefined, { pathname: '/replay' });
  const xhr = new win.XMLHttpRequest();
  xhr.open('POST', 'https://www.duelingbook.com/view-replay?id=745503-88121732');
  xhr.send();
  xhr.respond(JSON.stringify({
    id: 88121732, format: 'gr', player1: { username: 'Alpha', pic: '1.jpg', rating: 900 }, player2: { username: 'Beta' },
    plays: [
      { play: 'RPS', seconds: 3, player1_choice: 'Rock', player2_choice: 'Paper', winner: 'Beta' },
      { play: 'Normal Summon', username: 'Alpha', card: { id: 4137, name: 'Swap Frog' } },
      { play: 'Duel message', username: 'Alpha', message: 'gl' },
    ],
  }));
  await drain();
  assert.equal(win.__rpsPosts.length, 1);
  assert.ok(win.__headers.every((h) => h['X-DBRPC'] === '1'), 'every post carries the relay header');
  // the whole replay is kept too, with whether the viewer offered Show Both
  assert.equal(win.__replayPosts.length, 1);
  assert.equal(win.__replayPosts[0].master, 2);
  assert.match(win.__replayPosts[0].url, /\/replay$/);
  assert.equal(win.__replayPosts[0].data.plays.length, 3, 'as received: every play, not just RPS');
  const sent = win.__rpsPosts[0];
  assert.equal(sent.kind, 'replay');
  assert.deepEqual(sent.data.player1, { username: 'Alpha' }, 'only the name leaves the page, not rating or picture');
  assert.deepEqual(sent.data.plays.map((p) => p.play), ['RPS'], 'chat and card plays stay on the page');
  // a replay that isn't a replay request is ignored
  const other = new win.XMLHttpRequest();
  other.open('POST', 'https://www.duelingbook.com/php-scripts/like-replay.php');
  other.send(); other.respond('{"plays":[{"play":"RPS","player1":"X","player2":"Y","player1_choice":"Rock","player2_choice":"Rock","seconds":1}]}');
  win.__dbrpc.tick(); await drain(); // give a wrongly-queued item every chance to be sent
  assert.equal(win.__rpsPosts.length, 1, 'a non-replay request is never read');
  // presence: nothing posted from this tab, and closing it doesn't clear the card
  win.currentLabel = 'duel_start'; win.duel_active = true; win.duelId = 88121732; win.duelist = false;
  win.__dbrpc.tick();
  assert.equal(win.__presencePosts.length, 0, 'a replay tab must not overwrite the main tab\'s card');
  win.__pagehide.forEach((f) => f());
  assert.equal(win.__beacons.length, 0, 'nor clear it on close');
});

test('a round the service rejects is dropped instead of blocking the queue', async () => {
  const { win } = loadUserscript();
  let calls = 0;
  win.fetch = async (url, opts) => {
    if (!/\/rps$/.test(url)) return { ok: true };
    calls++;
    const body = JSON.parse(opts.body);
    if (body.msg.seconds === 1) return { ok: false, status: 400 };     // poison
    if (body.msg.seconds === 3 && calls < 4) throw new Error('Failed to fetch'); // service briefly down
    win.__rpsPosts.push(body); return { ok: true, status: 200 };
  };
  const ws = new win.WebSocket('wss://duel.duelingbook.com:8443/');
  win.duelId = 5;
  for (const sec of [1, 2, 3]) ws.emit(JSON.stringify({ action: 'Duel', play: 'RPS', player1: 'A', player2: 'B', player1_choice: 'Rock', player2_choice: 'Rock', winner: '', seconds: sec }));
  for (let k = 0; k < 4; k++) { win.__dbrpc.tick(); await drain(); }
  assert.deepEqual(win.__rpsPosts.map((x) => x.msg.seconds), [2, 3], 'the 400 was dropped, the outage was retried');
});

test('a non-client DuelingBook tab (deck, banlist, log…) never posts presence or clears it', () => {
  const { win } = loadUserscript(undefined, { pathname: '/banlist' });
  win.__dbrpc.tick();
  win.__pagehide.forEach((f) => f());
  assert.equal(win.__presencePosts.length, 0);
  assert.equal(win.__beacons.length, 0);
});

test('the real relay path: page half → CustomEvent → GM_xmlhttpRequest, header and path whitelist', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'userscripts', 'db-presence.user.js'), 'utf8');
  const handlers = {}, attrs = new Set(), requests = [];
  const el = () => ({ textContent: '', remove() {}, appendChild() {}, setAttribute() {} });
  const docEl = { hasAttribute: (a) => attrs.has(a), setAttribute: (a) => attrs.add(a), appendChild() {} };
  class FakeWS { constructor() { this.l = {}; } addEventListener(t, f) { (this.l[t] = this.l[t] || []).push(f); } emit(d) { (this.l.message || []).forEach((f) => f({ data: d })); } send() {} }
  let status = 200;
  const win = {
    document: {
      readyState: 'complete', getElementById: () => null, createElement: el, documentElement: docEl, head: null,
      addEventListener: (t, f) => { (handlers[t] = handlers[t] || []).push(f); },
      dispatchEvent: (e) => { (handlers[e.type] || []).forEach((f) => f(e)); },
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    GM_xmlhttpRequest: (req) => { requests.push(req); setImmediate(() => req.onload({ status })); },
    location: { href: 'https://duelingbook.com/', pathname: '/' }, navigator: { sendBeacon() {} },
    localStorage: { getItem: () => null, setItem() {} }, sessionStorage: { getItem: () => null, setItem() {} },
    setInterval: () => 0, setTimeout, clearTimeout, addEventListener() {}, console, WebSocket: FakeWS,
    XMLHttpRequest: function () {}, Date,
  };
  win.XMLHttpRequest.prototype.open = function () {}; win.XMLHttpRequest.prototype.send = function () {};
  win.window = win;
  vm.createContext(win);
  vm.runInContext(src, win); // sandbox half: sets the bridge flag, listens for the page
  win.pageMain();
  const ws = new win.WebSocket('wss://duel.duelingbook.com:8443/');
  win.duelId = 3; win.username = 'Me';
  const round = (sec) => JSON.stringify({ action: 'Duel', play: 'RPS', player1: 'Me', player2: 'Opp', player1_choice: 'Rock', player2_choice: 'Paper', winner: 'Opp', seconds: sec });
  status = 400; ws.emit(round(1));                     // the service refuses this one
  for (let k = 0; k < 3; k++) { win.__dbrpc.tick(); await drain(); }
  status = 200; ws.emit(round(2));
  for (let k = 0; k < 3; k++) { win.__dbrpc.tick(); await drain(); }
  const rpsReqs = requests.filter((r) => r.url.endsWith('/rps'));
  assert.ok(rpsReqs.length >= 2);
  assert.ok(requests.every((r) => r.headers['X-DBRPC'] === '1' && r.url.startsWith('http://127.0.0.1:41337/')), 'header on every relayed request, to the service only');
  assert.deepEqual(JSON.parse(rpsReqs.at(-1).data).msg.seconds, 2, 'the refused round was dropped, not retried forever');
  assert.equal(rpsReqs.filter((r) => JSON.parse(r.data).msg.seconds === 1).length, 1, 'refused exactly once');
  // a page script can't use the relay to reach any other path
  win.document.dispatchEvent(new win.CustomEvent('__dbrpc_send', { detail: JSON.stringify({ id: 99, path: '/admin', body: '{}' }) }));
  assert.equal(requests.at(-1).url, 'http://127.0.0.1:41337/presence', 'unknown paths are forced to /presence');
});
