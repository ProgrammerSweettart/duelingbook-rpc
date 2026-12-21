#!/usr/bin/env node
'use strict';

// DuelingBook → Discord Rich Presence bridge.
// Receives state from the Tampermonkey userscript over localhost and mirrors it to Discord.
//
//   POST /presence   { v:1, kind:'none'|'deck'|'duel', ... }   (see lib/presence.js)
//   GET  /health     JSON status
//   GET  /           human-readable status
//   GET  /userscripts/<name>.user.js   serves the userscripts so Tampermonkey can install/update from a URL
//   POST /rps        RPS rounds from the browser: {kind:'live', duelId, round, msg, me} | {kind:'replay', data}
//   GET  /rps/player?name=X   that player's RPS stats (JSON)
//   POST /replay     a replay you opened, as your browser received it → data/replays/<duelId>.json
//                    (decklists: node scripts/decklist.js <username>)
//
// Runs under launchd (see install.sh); logs go to stdout → ~/Library/Logs/duelingbook-rpc.log

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execSync } = require('node:child_process');

const { DiscordPresence } = require('./lib/discord');
const { normalizeState, toActivity } = require('./lib/presence');
const rps = require('./lib/rps');
const { RpsStore } = require('./lib/rps-store');

// Overridable so the test suite can run a throwaway instance beside the real one.
const CONFIG_PATH = process.env.DBRPC_CONFIG || path.join(__dirname, 'config.json');
const DATA_DIR = process.env.DBRPC_DATA_DIR || path.join(__dirname, 'data');
const SECRETS_PATH = path.join(__dirname, 'secrets.json');
const MAX_BODY = 64 * 1024;
const STARTED_AT = Date.now();

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// launchd agents don't always inherit the per-user TMPDIR, and that's where Discord's IPC socket
// lives on macOS (discord-ipc-N). Pin it from the confstr so the lookup is identical to a shell.
if (process.platform === 'darwin' && !process.env.TMPDIR) {
  try {
    process.env.TMPDIR = execSync('getconf DARWIN_USER_TEMP_DIR', { encoding: 'utf8' }).trim();
    log(`TMPDIR was unset; using ${process.env.TMPDIR}`);
  } catch (e) {
    log(`could not resolve DARWIN_USER_TEMP_DIR: ${e.message}`);
  }
}

function loadConfig() {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return {
    clientId: String(raw.clientId || ''),
    port: Number(process.env.DBRPC_PORT) || Number(raw.port) || 41337,
    host: raw.host || '127.0.0.1',
    largeImageKey: raw.largeImageKey || undefined,
    largeImageText: raw.largeImageText || undefined,
    staleAfterMs: (Number(raw.staleAfterSeconds) || 60) * 1000,
    allowedOrigins: Array.isArray(raw.allowedOrigins) && raw.allowedOrigins.length
      ? raw.allowedOrigins
      : ['https://www.duelingbook.com', 'https://duelingbook.com'],
  };
}

let cfg = loadConfig();
const discord = new DiscordPresence({ clientId: cfg.clientId, log });

// ---- RPS book + Discord bot ----
const store = new RpsStore(path.join(DATA_DIR, 'rps.json'), { log });
function botToken() {
  if (process.env.DUELINGBOOK_BOT_TOKEN) return process.env.DUELINGBOOK_BOT_TOKEN.trim();
  try { const t = JSON.parse(fs.readFileSync(SECRETS_PATH, 'utf8')).botToken; return typeof t === 'string' && t.trim() ? t.trim() : null; } catch { return null; }
}
let bot = null;
if (!process.env.DBRPC_NO_BOT) {
  const token = botToken();
  if (token) {
    try { bot = require('./lib/bot').createBot({ token, store, log }); }
    catch (e) { log(`Discord bot off: couldn't load it (${e.message}). Re-run the installer to fetch discord.js.`); }
  }
  else log('Discord bot off — run setup-bot.sh to turn on the RPS bot');
}

// Replays you open are kept exactly as your browser received them, so decklists can be rebuilt any
// time (scripts/decklist.js decides what was visible; nothing here filters or interprets them).
function saveReplay(body) {
  const d = body && body.data;
  if (!d || typeof d !== 'object' || !Array.isArray(d.plays)) return { error: 'not a replay' };
  const duelId = Number(d.id);
  if (!Number.isSafeInteger(duelId) || duelId <= 0) return { error: 'no duel id' };
  const m = typeof body.url === 'string' ? /[?&]id=(?:(\d+)-)?(\d+)/.exec(body.url) : null;
  const archive = { savedAt: new Date().toISOString(), url: typeof body.url === 'string' ? body.url.slice(0, 300) : undefined,
    userId: m && m[1] ? Number(m[1]) : null, master: Number.isFinite(Number(body.master)) ? Number(body.master) : null, data: d };
  try {
    const dir = path.join(DATA_DIR, 'replays');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${duelId}.json`), tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(archive));
    fs.renameSync(tmp, file);
  } catch (e) { return { error: `could not save: ${e.message}` }; }
  const who = [d.player1, d.player2].map((p) => (p && p.username) || '?').join(' vs ');
  log(`replay ← ${duelId}: ${who} · ${d.plays.length} plays saved`);
  return { duelId, plays: d.plays.length };
}

function ingestRps(body) {
  if (!body || typeof body !== 'object') return { error: 'bad body' };
  if (typeof body.me === 'string' && body.me && body.me !== store.get('me')) store.set('me', body.me.slice(0, 40));
  if (body.kind === 'live') {
    const added = store.add(rps.rowsFromRound(rps.roundFromLive(body.msg, body.duelId, body.round)));
    return { kind: 'live', added: added ? 1 : 0 };
  }
  if (body.kind === 'replay') {
    const result = rps.roundsFromReplay(body.data);
    if (!result) return { error: 'not a replay' };
    let added = 0;
    for (const r of result.rounds) if (store.add(rps.rowsFromRound(r))) added++;
    log(`rps ← replay ${result.duelId}: ${result.players.join(' vs ')} · ${result.rounds.length} round${result.rounds.length === 1 ? '' : 's'}, ${added} new`);
    if (bot) bot.deliver(result, added).catch((e) => log(`bot delivery failed: ${e.message}`));
    return { kind: 'replay', duelId: result.duelId, rounds: result.rounds.length, added };
  }
  return { error: 'unknown kind' };
}

// ---- presence state ----
let state = { kind: 'none' };
let stateAt = 0;
let lastActivityJson = null;

// Discord's card shows an elapsed time on every Playing activity (from the update time when no timestamp is
// given), so cards without their own clock get one that means "since this card first appeared".
let cardSince = { key: null, at: 0 };
function withClock(activity) {
  if (!activity || activity.startTimestamp) return activity;
  const key = `${activity.details}|${activity.state}`;
  if (key !== cardSince.key) cardSince = { key, at: Date.now() };
  return Object.assign({}, activity, { startTimestamp: cardSince.at });
}

function applyState(next, source) {
  state = next;
  stateAt = Date.now();
  const activity = withClock(toActivity(state, cfg));
  const json = JSON.stringify(activity);
  if (json !== lastActivityJson) {
    lastActivityJson = json;
    log(`state ← ${source}: ${describe(state)}`);
  }
  discord.setActivity(activity);
}

function describe(s) {
  const live = (v) => `${s.formatName || '?'}${s.rated ? ' rated' : ''} ${s.siding ? 'siding for ' : ''}${s.game ? `game ${s.game}/${s.of || '?'}` : `series game ${s.seriesGame || '?'}`}${s.score ? ` [${s.score.join('-')}]` : (s.seriesScore ? ` [series ${s.seriesScore.join('-')}]` : '')}${s.players ? ` ${s.players[0]} vs ${s.players[1]}` : ''}${s.lp ? ` (${s.lp[0]}-${s.lp[1]})` : ''}${s.startedAt ? ` since ${new Date(s.startedAt).toISOString()}` : ''}`;
  const afk = s.away ? ' [AFK]' : '';
  if (s.kind === 'deck') return `deck editor${s.deckName ? ` "${s.deckName}"` : ''}${afk}`;
  if (s.kind === 'duel') return `duel ${live()}${s.turn ? ` turn ${s.turn}` : ''}${s.deck ? ` deck "${s.deck}"` : ''}${s.lastCard ? ` card "${s.lastCard.name || s.lastCard.id}"` : ''}${s.watchers ? ` ${s.watchers} watching` : ''}`;
  if (s.kind === 'watching') return `watching ${live()}${s.watchers ? ` ${s.watchers} watching` : ''}`;
  if (s.kind === 'result') return `match over: ${s.winner ? `${s.winner} won` : (s.won ? 'won' : 'lost')}${s.score ? ` ${s.score.join('-')}` : ''}`;
  if (s.kind === 'solo') return `solo${s.deck ? ` "${s.deck}"` : ''}${s.turn ? ` turn ${s.turn}` : ''}`;
  if (s.kind === 'browsing') return `browsing ${s.pool ? 'pool' : s.hosting ? 'hosting' : s.screen || '?'}${afk}`;
  return 'none';
}

// Watchdog: the userscript heartbeats while a state is active; if the tab dies we clear.
setInterval(() => {
  if (state.kind !== 'none' && Date.now() - stateAt > cfg.staleAfterMs) {
    applyState({ kind: 'none' }, `watchdog (no update for ${Math.round(cfg.staleAfterMs / 1000)}s)`);
  }
}, 5000).unref();

// Hot-reload config.json (client ID, image keys). Port/host changes need a restart.
fs.watchFile(CONFIG_PATH, { interval: 2000 }, () => {
  try {
    const next = loadConfig();
    const prev = cfg;
    cfg = next;
    if (next.clientId !== prev.clientId) discord.setClientId(next.clientId);
    if (next.largeImageKey !== prev.largeImageKey || next.largeImageText !== prev.largeImageText) discord.setActivity(withClock(toActivity(state, cfg)));
    log('config.json reloaded');
  } catch (e) {
    log(`config.json reload failed (keeping previous): ${e.message}`);
  }
});

// ---- HTTP ----
// Who may talk to the service.
//  * Browsers: only DuelingBook pages get CORS headers (and the Private Network grant). Nothing is
//    ever granted to Origin "null", which any sandboxed iframe or data: page can send.
//  * Writes and the book lookup also need the X-DBRPC header. A web page can't attach a custom
//    header cross-origin without a preflight, and the preflight is only granted to DuelingBook —
//    while the userscript's extension relay (GM_xmlhttpRequest) isn't subject to CORS and just sends it.
//  * Host must be this machine (blocks DNS rebinding).
const RELAY_HEADER = 'x-dbrpc';
function corsHeaders(origin) {
  if (!origin || !cfg.allowedOrigins.includes(origin)) return { Vary: 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-DBRPC',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Allow-Private-Network': 'true',
    'Vary': 'Origin',
  };
}
function originAllowed(origin) {
  if (!origin || origin === 'null') return true; // curl, local tools, the extension relay — gated by the header below
  if (/^(moz|chrome)-extension:\/\//.test(origin)) return true;
  return cfg.allowedOrigins.includes(origin);
}
function hostAllowed(host) {
  return typeof host === 'string' && new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\]):${cfg.port}$`).test(host);
}

function send(res, status, body, extra = {}) {
  const isObj = typeof body === 'object';
  const data = isObj ? JSON.stringify(body) : String(body);
  res.writeHead(status, Object.assign({ 'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' }, extra));
  res.end(data);
}

function health() {
  return {
    ok: true,
    uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
    discord: discord.snapshot(),
    state,
    stateAgeSeconds: stateAt ? Math.round((Date.now() - stateAt) / 1000) : null,
    activity: toActivity(state, cfg),
    rps: { rows: store.rows().length, players: store.players().length },
    bot: bot ? bot.status() : { status: 'off' },
    pid: process.pid,
  };
}

const MAX_REPLAY_BODY = 32 * 1024 * 1024; // a long best-of-3 with full card text runs to megabytes

function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const url = new URL(req.url, 'http://localhost');
  if (!hostAllowed(req.headers.host)) return send(res, 403, { ok: false, error: 'host not allowed' });
  if (!originAllowed(origin)) {
    log(`rejected request from origin ${origin}`);
    return send(res, 403, { ok: false, error: 'origin not allowed' });
  }
  const cors = corsHeaders(origin);
  if (req.method === 'OPTIONS') {
    if (!cors['Access-Control-Allow-Origin']) return send(res, 403, { ok: false, error: 'origin not allowed' });
    res.writeHead(204, cors); return res.end();
  }
  const guarded = req.method === 'POST' || url.pathname === '/rps/player';
  if (guarded && req.headers[RELAY_HEADER] !== '1') return send(res, 403, { ok: false, error: 'missing X-DBRPC header' }, cors);

  try {
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, health(), cors);
    if (req.method === 'GET' && url.pathname === '/') {
      const h = health();
      return send(res, 200, [
        'duelingbook-rpc',
        `discord: ${h.discord.status}${h.discord.clientId ? '' : ' (no client ID)'}`,
        `state:   ${describe(state)}${h.stateAgeSeconds !== null ? ` (${h.stateAgeSeconds}s ago)` : ''}`,
        `uptime:  ${h.uptimeSeconds}s`,
        '', 'GET /health for JSON.',
      ].join('\n'), cors);
    }
    if (req.method === 'GET' && /^\/userscripts\/[a-z0-9-]+\.user\.js$/.test(url.pathname)) {
      const file = path.join(__dirname, 'userscripts', path.basename(url.pathname));
      if (!fs.existsSync(file)) return send(res, 404, { ok: false, error: 'not found' }, cors);
      return send(res, 200, fs.readFileSync(file, 'utf8'), Object.assign({ 'Content-Type': 'text/javascript; charset=utf-8' }, cors));
    }
    if (req.method === 'POST' && url.pathname === '/presence') {
      const text = await readBody(req);
      let body;
      try { body = JSON.parse(text); } catch { return send(res, 400, { ok: false, error: 'invalid JSON' }, cors); }
      applyState(normalizeState(body), body && body.source ? String(body.source).slice(0, 40) : 'userscript');
      return send(res, 200, { ok: true, discord: discord.status, state }, cors);
    }
    if (req.method === 'POST' && url.pathname === '/rps') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { ok: false, error: 'invalid JSON' }, cors); }
      const r = ingestRps(body);
      return send(res, r.error ? 400 : 200, Object.assign({ ok: !r.error }, r), cors);
    }
    if (req.method === 'POST' && url.pathname === '/replay') {
      let body;
      try { body = JSON.parse(await readBody(req, MAX_REPLAY_BODY)); } catch (e) { return send(res, e.message === 'body too large' ? 413 : 400, { ok: false, error: e.message === 'body too large' ? 'too large' : 'invalid JSON' }, cors); }
      const r = saveReplay(body);
      return send(res, r.error ? 400 : 200, Object.assign({ ok: !r.error }, r), cors);
    }
    if (req.method === 'GET' && url.pathname === '/rps/player') {
      const name = store.resolve(url.searchParams.get('name') || '');
      if (!name) return send(res, 404, { ok: false, error: 'never seen that player' }, cors);
      const rows = store.rows();
      return send(res, 200, { ok: true, stats: rps.stats(rows, name), crowd: rps.overall(rows, store.get('me')) }, cors);
    }
    return send(res, 404, { ok: false, error: 'not found' }, cors);
  } catch (e) {
    return send(res, 500, { ok: false, error: e.message }, cors);
  }
});

server.on('error', (e) => {
  log(`HTTP server error: ${e.message}`);
  if (e.code === 'EADDRINUSE') {
    log(`port ${cfg.port} is in use — is another instance running? (launchctl list | grep duelingbook)`);
    process.exit(1);
  }
});

server.listen(cfg.port, cfg.host, () => {
  log(`duelingbook-rpc listening on http://${cfg.host}:${cfg.port} (pid ${process.pid}, node ${process.version})`);
  if (!process.env.DBRPC_NO_DISCORD) discord.start();
  if (bot) bot.start();
});

async function shutdown(signal) {
  log(`${signal} — shutting down`);
  server.close();
  store.saveNow();
  await Promise.all([discord.stop(), bot ? bot.stop() : null]);
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => { log(`uncaught: ${e && e.stack || e}`); });
process.on('unhandledRejection', (e) => { log(`unhandled rejection: ${e && e.stack || e}`); });
