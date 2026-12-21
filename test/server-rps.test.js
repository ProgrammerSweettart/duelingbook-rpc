'use strict';
// The real server.js, as a throwaway instance: random port, temp config + data, no Discord at all.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srv-'));
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ clientId: 'none', port }));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, DBRPC_CONFIG: path.join(dir, 'config.json'), DBRPC_DATA_DIR: path.join(dir, 'data'), DBRPC_PORT: String(port), DBRPC_NO_DISCORD: '1', DBRPC_NO_BOT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let k = 0; k < 50; k++) {
    try { await fetch(base + '/health'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'text/plain', Origin: 'https://www.duelingbook.com', 'X-DBRPC': '1', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const get = (p, headers = { 'X-DBRPC': '1' }) => fetch(base + p, { headers });
  return { dir, base, port, post, get, child, log: () => out, stop: () => new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); }) };
}

test('POST /rps records live and replay rounds once each; lookups and health reflect them', async () => {
  const s = await boot();
  try {
    const liveMsg = { player1: 'Sweettart', player2: 'GalaxiaxD', player1_choice: 'Scissors', player2_choice: 'Scissors', winner: '', seconds: 16 };
    let r = await (await s.post('/rps', { kind: 'live', duelId: 85222855, round: 0, msg: liveMsg, me: 'Sweettart' })).json();
    assert.deepEqual([r.ok, r.added], [true, 1]);
    r = await (await s.post('/rps', { kind: 'live', duelId: 85222855, round: 0, msg: liveMsg })).json();
    assert.equal(r.added, 0, 'a repeated message is not double-counted');

    r = await (await s.post('/rps', { kind: 'replay', data: { id: 85222855, format: 'uu', player1: { username: 'Sweettart' }, player2: { username: 'GalaxiaxD' }, plays: [
      { play: 'RPS', seconds: 16, player1_choice: 'Scissors', player2_choice: 'Scissors', winner: '' },
      { play: 'RPS', seconds: 24, player1_choice: 'Paper', player2_choice: 'Rock', winner: 'Sweettart' }] } })).json();
    assert.deepEqual([r.ok, r.rounds, r.added], [true, 2, 1], 'the round already seen live is not added again');

    const look = await (await s.get('/rps/player?name=galaxiaxd')).json();
    assert.equal(look.stats.name, 'GalaxiaxD');
    assert.deepEqual(look.stats.counts, { R: 1, P: 0, S: 1 });
    assert.equal(look.crowd.n, 2, '"everyone" leaves out the owner learned from the live message');
    assert.equal((await s.get('/rps/player?name=nobody')).status, 404);

    const h = await (await fetch(`${s.base}/health`)).json();
    assert.deepEqual(h.rps, { rows: 4, players: 2 });
    assert.equal(h.bot.status, 'off');
    assert.match(s.log(), /rps ← replay 85222855: Sweettart vs GalaxiaxD · 2 rounds, 1 new/);
  } finally { await s.stop(); }
});

test('web pages cannot write to the book or read it: null origins, missing header, spoofed host', async () => {
  const s = await boot();
  try {
    const body = { kind: 'live', duelId: 1, round: 0, me: 'Nobody', msg: { player1: 'A', player2: 'B', player1_choice: 'Rock', player2_choice: 'Paper', winner: 'B', seconds: 1 } };
    // a sandboxed iframe sends Origin: null and can't add a custom header without a preflight
    assert.equal((await s.post('/rps', body, { Origin: 'null', 'X-DBRPC': '' })).status, 403);
    const pre = await fetch(s.base + '/rps', { method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-dbrpc' } });
    assert.equal(pre.status, 403, 'no preflight for null origins');
    assert.equal(pre.headers.get('access-control-allow-origin'), null);
    assert.equal(pre.headers.get('access-control-allow-private-network'), null);
    // DuelingBook's own pages do get a preflight that allows the header
    const ok = await fetch(s.base + '/rps', { method: 'OPTIONS', headers: { Origin: 'https://www.duelingbook.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-dbrpc' } });
    assert.equal(ok.status, 204);
    assert.match(ok.headers.get('access-control-allow-headers'), /X-DBRPC/);
    // even an allowed origin needs the header
    assert.equal((await s.post('/rps', body, { 'X-DBRPC': '' })).status, 403);
    assert.equal((await s.get('/rps/player?name=A', {})).status, 403, 'the book is not readable without it');
    // DNS rebinding: a request that arrives under someone else's host name
    const http = require('node:http');
    const rebind = await new Promise((res) => http.request({ host: '127.0.0.1', port: s.port, path: '/health', headers: { Host: 'evil.example' } }, (r) => res(r.statusCode)).end());
    assert.equal(rebind, 403);
    // nothing got in, and "me" was not overwritten
    const h = await (await fetch(s.base + '/health')).json();
    assert.equal(h.rps.rows, 0);
  } finally { await s.stop(); }
});

test('POST /rps refuses junk and foreign pages; the book survives a restart', async () => {
  const s = await boot();
  try {
    assert.equal((await s.post('/rps', '{not json')).status, 400);
    assert.equal((await s.post('/rps', { kind: 'replay', data: { id: 1 } })).status, 400, 'no plays');
    assert.equal((await s.post('/rps', { kind: 'nonsense' })).status, 400);
    assert.equal((await s.post('/rps', { kind: 'live', duelId: 1, round: 0, msg: {} }, { Origin: 'https://evil.example' })).status, 403);
    const tampermonkey = await s.post('/rps', { kind: 'live', duelId: 9, round: 0, msg: { player1: 'A', player2: 'B', player1_choice: 'Rock', player2_choice: 'Paper', winner: 'B', seconds: 3 } }, { Origin: 'null' });
    assert.equal(tampermonkey.status, 200, 'the extension relay (Origin: null) is accepted');
  } finally { await s.stop(); }
  // SIGTERM flushes the debounced save; a new instance on the same data folder sees it
  const file = path.join(s.dir, 'data', 'rps.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).rows.length, 2);
});

test('POST /replay keeps the replay as received, with who shared it and whether Show Both was offered', async () => {
  const s = await boot();
  try {
    const big = Array.from({ length: 900 }, (_, k) => ({ play: 'To GY', username: 'A', id: k, card: { name: `Card ${k}`, effect: 'x'.repeat(200) } }));
    const r = await s.post('/replay', { url: 'https://www.duelingbook.com/replay?id=998566-88171257', master: 2, data: { id: 88171257, player1: { username: 'scrub4life' }, player2: { username: 'Mp' }, plays: big } });
    assert.equal(r.status, 200, 'a replay far bigger than 64 KB is accepted');
    const saved = JSON.parse(fs.readFileSync(path.join(s.dir, 'data', 'replays', '88171257.json'), 'utf8'));
    assert.equal(saved.userId, 998566); assert.equal(saved.master, 2);
    assert.equal(saved.data.plays.length, 900);
    assert.match(s.log(), /replay ← 88171257: scrub4life vs Mp · 900 plays saved/);
    assert.equal((await s.post('/replay', { data: { id: 5 } })).status, 400, 'no plays');
    assert.equal((await s.post('/replay', { data: { plays: [] } })).status, 400, 'no duel id');
    assert.equal((await s.post('/replay', { data: { id: 6, plays: [] } }, { 'X-DBRPC': '' })).status, 403, 'header still required');
  } finally { await s.stop(); }
});
