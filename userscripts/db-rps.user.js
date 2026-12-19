// ==UserScript==
// @name         DuelingBook RPS Book
// @namespace    duelingbook-rpc
// @version      2.1.0
// @description  Remembers every rock-paper-scissors throw you see — in duels you play, duels you watch, and replays you open — and shows an opponent's history while you pick.
// @author       duelingbook-rpc
// @match        https://www.duelingbook.com/*
// @match        https://duelingbook.com/*
// @run-at       document-start
// @updateURL    https://raw.githubusercontent.com/ProgrammerSweettart/duelingbook-rpc/main/userscripts/db-rps.user.js
// @downloadURL  https://raw.githubusercontent.com/ProgrammerSweettart/duelingbook-rpc/main/userscripts/db-rps.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM.getValue
// @grant        GM.setValue
// ==/UserScript==

/*
  WHERE THROWS COME FROM
    live duels + watched duels   inbound {action:'Duel', play:'RPS', player1, player1_choice,
                                 player2, player2_choice, winner} — sent to everyone in the room,
                                 after both have committed. A tie re-rolls with another message.
    replays                      the replay page POSTs to /view-replay and gets the whole duel,
                                 RPS rounds included; the viewer then deletes them before playback
                                 (data.plays.splice). We read the response before that happens.
                                 Each replay needs a Cloudflare check that you pass in your own
                                 browser — this script never touches it, it only reads the result.

  Nothing here reads a choice before it is revealed to both players.

  TWO HALVES
    pageMain()  injected into the page: hooks WebSocket + XMLHttpRequest, draws the panel.
    sandbox     owns the book in Tampermonkey storage, which is shared by duelingbook.com AND
                www.duelingbook.com (where replays live) — localStorage is per-domain and isn't.
    They talk over CustomEvents on document.

  Console (any duelingbook page): __dbrps.stats('Name') · __dbrps.players() · __dbrps.export()
                                  __dbrps.import(json) · __dbrps.clear()
*/

function pageMain() {
  'use strict';
  if (window.__dbrps) return;

  const EV_THROWS = '__dbrps_throws', EV_BOOK = '__dbrps_book', EV_HELLO = '__dbrps_hello', EV_CMD = '__dbrps_cmd';
  const LETTER = { Rock: 'R', Paper: 'P', Scissors: 'S', R: 'R', P: 'P', S: 'S' };
  const NAME = { R: 'Rock', P: 'Paper', S: 'Scissors' };
  const BEATS = { R: 'P', P: 'S', S: 'R' };
  const MIN_N = 6, ALPHA = 0.10;

  let book = { throws: [], me: undefined };
  const g = (n) => { try { return window[n]; } catch { return undefined; } };
  const me = () => (typeof g('username') === 'string' && g('username')) || book.me;

  // ------------------------------------------------------------ bridge
  const send = (type, payload) => document.dispatchEvent(new CustomEvent(type, { detail: JSON.stringify(payload) }));
  document.addEventListener(EV_BOOK, (e) => {
    try { const b = JSON.parse(e.detail); if (b && Array.isArray(b.throws)) book = b; } catch { return; }
    render(true);
  });

  // ------------------------------------------------------------ extracting throws
  // Identity of a round = duel + the server's duel clock (`seconds`), which the replay stores too:
  // the same round seen live and later in its replay is one throw, and a page reload mid-duel
  // can't make a re-roll collide with the opener. Falls back to a local count without `seconds`.
  function throwsFrom(m, duelId, round, src) {
    const p1 = m.player1 && (m.player1.username || m.player1), p2 = m.player2 && (m.player2.username || m.player2);
    const c1 = LETTER[m.player1_choice], c2 = LETTER[m.player2_choice];
    if (typeof p1 !== 'string' || typeof p2 !== 'string' || !c1 || !c2) return [];
    const who = m.winner || '';
    const res = (n) => (who === '' ? 'T' : who === n ? 'W' : 'L');
    const t = Date.now();
    const sec = Number.isFinite(Number(m.seconds)) && m.seconds !== '' && m.seconds !== null ? Number(m.seconds) : null;
    const id = sec !== null ? `s${sec}` : `i${round}`;
    return [[p1, c1, p2], [p2, c2, p1]].map(([p, c, vs]) => ({ k: `${duelId}|${p}|${id}`, t, p, c, r: res(p), i: round, s: sec, d: duelId, vs, src }));
  }

  const liveRounds = new Map();
  function onLive(m) {
    const d = Number(g('duelId')) || 0;
    const i = liveRounds.get(d) || 0;
    liveRounds.set(d, i + 1);
    const rows = throwsFrom(m, d || `t${Date.now()}`, i, 'live');
    if (rows.length) send(EV_THROWS, { rows, me: typeof g('username') === 'string' ? g('username') : undefined });
  }

  function onReplay(text) {
    let data; try { data = JSON.parse(text); } catch { return; }
    if (!data || !Array.isArray(data.plays)) return;
    const d = Number(data.id) || Number(g('duelId')) || 0;
    const names = { player1: data.player1 && data.player1.username, player2: data.player2 && data.player2.username };
    let round = 0;
    const rows = [];
    for (const play of data.plays) {
      if (!play || play.play !== 'RPS') continue;
      // replay plays may omit the names; the duel header always has them, in the same order
      const m = Object.assign({ player1: names.player1, player2: names.player2 }, play);
      rows.push(...throwsFrom(m, d, round++, 'replay'));
    }
    if (rows.length) { send(EV_THROWS, { rows }); toast(`RPS book: ${rows.length / 2} round${rows.length > 2 ? 's' : ''} from this replay`); }
    else toast('RPS book: no RPS rounds in this replay');
  }

  // ------------------------------------------------------------ hooks
  try {
    const Native = window.WebSocket;
    window.WebSocket = new Proxy(Native, {
      construct(target, args) {
        const ws = Reflect.construct(target, args);
        try {
          ws.addEventListener('message', (e) => {
            if (typeof e.data !== 'string' || e.data.indexOf('"RPS"') === -1) return;
            let m; try { m = JSON.parse(e.data); } catch { return; }
            if (m && m.action === 'Duel' && m.play === 'RPS') onLive(m);
          });
        } catch { /* ignore */ }
        return ws;
      },
    });
  } catch (e) { console.warn('[dbrps] WebSocket hook failed', e); }

  try {
    const open = XMLHttpRequest.prototype.open, sendX = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      try { this.__dbrpsReplay = /view-replay/.test(String(url)); } catch { /* ignore */ }
      return open.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      if (this.__dbrpsReplay) {
        this.addEventListener('load', () => { try { if (this.status === 200) onReplay(this.responseText); } catch { /* never break the page */ } });
      }
      return sendX.apply(this, arguments);
    };
  } catch (e) { console.warn('[dbrps] XHR hook failed', e); }

  // ------------------------------------------------------------ statistics
  // one-sided exact binomial tail P(X >= k), each throw this choice with p = 1/3
  function tailAtLeast(k, n, p = 1 / 3) {
    if (k <= 0) return 1;
    if (k > n) return 0;
    const lg = (x) => {
      const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
      let y = x, tmp = x + 5.5;
      tmp -= (x + 0.5) * Math.log(tmp);
      let ser = 1.000000000190015;
      for (let j = 0; j < 6; j++) ser += c[j] / ++y;
      return -tmp + Math.log(2.5066282746310005 * ser / x);
    };
    let s = 0;
    for (let x = k; x <= n; x++) s += Math.exp(lg(n + 1) - lg(x + 1) - lg(n - x + 1) + x * Math.log(p) + (n - x) * Math.log(1 - p));
    return Math.min(1, s);
  }
  const tally = (rows) => { const c = { R: 0, P: 0, S: 0 }; rows.forEach((x) => { if (c[x.c] !== undefined) c[x.c]++; }); return c; };
  const topOf = (c) => ['R', 'P', 'S'].sort((a, b) => c[b] - c[a])[0];

  function stats(name) {
    const rows = book.throws.filter((x) => x.p === name);
    const n = rows.length, counts = tally(rows);
    // Within a duel, in clock order: a throw is an OPENER unless the previous round was a tie
    // (that's a re-roll). A rematch's first throw is an opener too.
    const openers = [];
    let repeats = 0, chances = 0;
    const byDuel = new Map();
    rows.forEach((x) => { if (!byDuel.has(x.d)) byDuel.set(x.d, []); byDuel.get(x.d).push(x); });
    const order = (x) => (x.s !== null && x.s !== undefined ? x.s : x.i);
    for (const list of byDuel.values()) {
      list.sort((a, b) => order(a) - order(b));
      list.forEach((x, j) => {
        const prev = list[j - 1];
        if (!prev || prev.r !== 'T') openers.push(x);
        else { chances++; if (x.c === prev.c) repeats++; } // re-roll after a tie: same throw again?
      });
    }
    const openCounts = tally(openers);
    const top = topOf(counts), p = tailAtLeast(counts[top], n);
    const lean = n >= MIN_N && p < ALPHA ? top : null;
    const mine = me();
    const record = { W: 0, L: 0, T: 0 };
    book.throws.filter((x) => x.p === mine && x.vs === name).forEach((x) => record[x.r]++);
    return { name, n, counts, openCounts, openN: openers.length, lean, p, counter: lean ? BEATS[lean] : null,
      repeats, chances, last: rows.slice(-6).map((x) => x.c).reverse(), myRecord: record, duels: byDuel.size };
  }
  function overall() {
    const mine = me();
    const rows = book.throws.filter((x) => x.p !== mine);
    const counts = tally(rows), top = topOf(counts), n = rows.length;
    const p = tailAtLeast(counts[top], n);
    return { n, counts, top, p, counter: n >= MIN_N * 3 && p < ALPHA ? BEATS[top] : null };
  }
  function players() {
    const mine = me(), m = new Map();
    book.throws.forEach((x) => { if (x.p !== mine) m.set(x.p, (m.get(x.p) || 0) + 1); });
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }

  // ------------------------------------------------------------ UI
  let panel, body, shown = false, toastEl;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function build() {
    if (panel || !document.body) return;
    panel = document.createElement('div');
    panel.setAttribute('style', 'position:fixed;right:10px;top:84px;z-index:2147483000;width:232px;background:rgba(16,18,24,.94);color:#e9e9ef;border:1px solid #39405a;border-radius:8px;font:12px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;padding:9px 10px;display:none;box-shadow:0 6px 24px rgba(0,0,0,.45);user-select:none');
    body = document.createElement('div');
    panel.appendChild(body);
    document.body.appendChild(panel);
  }
  function toast(msg) {
    if (!document.body) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.setAttribute('style', 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483000;background:rgba(16,18,24,.94);color:#e9e9ef;border:1px solid #39405a;border-radius:8px;font:13px -apple-system,Segoe UI,Roboto,sans-serif;padding:8px 14px;transition:opacity .4s');
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.opacity = '1';
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { toastEl.style.opacity = '0'; }, 3500);
  }
  const bar = (c, n, total) => {
    const pct = total ? Math.round((n / total) * 100) : 0;
    const col = c === 'R' ? '#e2574c' : c === 'P' ? '#4c8fe2' : '#e2b24c';
    return `<div style="display:flex;align-items:center;gap:5px;margin:1px 0"><span style="width:12px;color:#9aa0b5">${c}</span><span style="flex:1;height:7px;background:#272c3d;border-radius:4px;overflow:hidden"><span style="display:block;height:100%;width:${pct}%;background:${col}"></span></span><span style="width:46px;text-align:right;color:#aeb4c8">${n} · ${pct}%</span></div>`;
  };
  const dim = (s) => `<div style="color:#8b91a6">${s}</div>`;
  const call = (who, sub) => `<div style="margin-top:6px;padding:5px 6px;background:#1d2a1d;border:1px solid #37562f;border-radius:5px">${sub}<br><b style="color:#9ae27a">throw ${NAME[who]}</b></div>`;

  function cardFor(name) {
    const s = stats(name);
    if (!s.n) return null;
    let out = bar('R', s.counts.R, s.n) + bar('P', s.counts.P, s.n) + bar('S', s.counts.S, s.n);
    out += dim(`${s.n} throw${s.n > 1 ? 's' : ''} · ${s.duels} duel${s.duels > 1 ? 's' : ''}${s.last.length ? ` · last ${s.last.join(' ')}` : ''}`);
    if (s.openN >= MIN_N) { const t = topOf(s.openCounts); out += dim(`opens ${NAME[t]} ${Math.round((s.openCounts[t] / s.openN) * 100)}% (${s.openN})`); }
    if (s.chances >= 5) out += dim(`after a tie, repeats ${Math.round((s.repeats / s.chances) * 100)}% (${s.chances})`);
    if (s.lean) out += call(s.counter, `leans <b>${NAME[s.lean]}</b> · p=${s.p.toFixed(3)}`);
    else out += `<div style="margin-top:5px;color:#8b91a6">no read${s.n < MIN_N ? ` yet — need ${MIN_N}+` : ' — looks random'}</div>`;
    const r = s.myRecord;
    if (r.W + r.L + r.T) out += dim(`you vs them: ${r.W}W ${r.L}L ${r.T}T`);
    return out;
  }

  function render(force) {
    build();
    if (!panel) return;
    let label; try { label = g('currentLabel'); } catch { label = ''; }
    if (label !== 'rps_start') { if (shown) { panel.style.display = 'none'; shown = false; } return; }
    if (shown && !force) return;
    const mine = me();
    const p1 = g('player1') && g('player1').username, p2 = g('player2') && g('player2').username;
    const them = [p1, p2].filter((x) => x && x !== mine);
    let html = `<div style="font-weight:600;margin-bottom:6px">RPS book</div>`;
    let haveRead = false;
    them.forEach((nm, idx) => {
      const card = cardFor(nm);
      html += `${idx ? '<div style="height:8px"></div>' : ''}<div style="font-weight:600;margin-bottom:3px">${esc(nm)}</div>`;
      html += card || dim('never seen them before');
      if (card && stats(nm).lean) haveRead = true;
    });
    if (!them.length) html += dim('waiting for the players…');
    // the fallback for a stranger: what everyone you've ever recorded does
    const o = overall();
    if (o.n) {
      html += `<div style="margin-top:8px;padding-top:6px;border-top:1px solid #2c3246"><div style="font-weight:600;margin-bottom:3px">everyone (${o.n})</div>`;
      html += bar('R', o.counts.R, o.n) + bar('P', o.counts.P, o.n) + bar('S', o.counts.S, o.n);
      if (!haveRead && o.counter) html += call(o.counter, `most people throw <b>${NAME[o.top]}</b> · p=${o.p.toFixed(3)}`);
      else if (!o.counter) html += `<div style="margin-top:4px;color:#8b91a6">${o.n < MIN_N * 3 ? `need ${MIN_N * 3}+ throws for a crowd read` : 'no crowd lean'}</div>`;
      html += `</div>`;
    }
    body.innerHTML = html;
    panel.style.display = 'block';
    shown = true;
  }

  window.__dbrps = {
    stats, overall, players,
    export: () => JSON.stringify(book),
    import: (json) => { const p = typeof json === 'string' ? JSON.parse(json) : json; send(EV_CMD, { cmd: 'import', throws: p.throws || [] }); return 'sent'; },
    clear: () => { send(EV_CMD, { cmd: 'clear' }); return 'cleared'; },
    get size() { return book.throws.length; },
  };

  send(EV_HELLO, { me: typeof g('username') === 'string' ? g('username') : undefined });
  const start = () => { build(); setInterval(() => render(false), 400); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}

// ---------------------------------------------------------------------------
// Sandbox half: the book lives in Tampermonkey storage (shared across both domains).
// ---------------------------------------------------------------------------
(() => {
  'use strict';
  const KEY = 'book.v2', MAX = 8000;
  const EV_THROWS = '__dbrps_throws', EV_BOOK = '__dbrps_book', EV_HELLO = '__dbrps_hello', EV_CMD = '__dbrps_cmd';
  const getV = (k, d) => { try { if (typeof GM_getValue === 'function') return GM_getValue(k, d); } catch { /* fall through */ } try { const v = localStorage.getItem('dbrps.' + k); return v ? JSON.parse(v) : d; } catch { return d; } };
  const setV = (k, v) => { try { if (typeof GM_setValue === 'function') return GM_setValue(k, v); } catch { /* fall through */ } try { localStorage.setItem('dbrps.' + k, JSON.stringify(v)); } catch { /* ignore */ } };

  let book = getV(KEY, null);
  if (!book || !Array.isArray(book.throws)) book = { throws: [], me: undefined };

  const keys = new Set(book.throws.map((x) => x.k));
  const push = () => document.dispatchEvent(new CustomEvent(EV_BOOK, { detail: JSON.stringify(book) }));
  const persist = () => { if (book.throws.length > MAX) { book.throws = book.throws.slice(-MAX); keys.clear(); book.throws.forEach((x) => keys.add(x.k)); } setV(KEY, book); };

  function merge(rows) {
    let added = 0;
    for (const r of rows || []) {
      if (!r || typeof r.k !== 'string' || keys.has(r.k)) continue;
      keys.add(r.k);
      book.throws.push(r);
      added++;
    }
    if (added) { book.throws.sort((a, b) => a.t - b.t); persist(); }
    return added;
  }

  document.addEventListener(EV_HELLO, (e) => {
    try { const d = JSON.parse(e.detail); if (d.me && d.me !== book.me) { book.me = d.me; persist(); } } catch { /* ignore */ }
    push();
  });
  document.addEventListener(EV_THROWS, (e) => {
    let d; try { d = JSON.parse(e.detail); } catch { return; }
    if (d.me && d.me !== book.me) book.me = d.me; // replay pages aren't logged in; remember who "you" are
    if (merge(d.rows)) push();
  });
  document.addEventListener(EV_CMD, (e) => {
    let d; try { d = JSON.parse(e.detail); } catch { return; }
    if (d.cmd === 'clear') { book = { throws: [], me: book.me }; keys.clear(); persist(); push(); }
    if (d.cmd === 'import') { if (merge(d.throws)) push(); }
  });

  const el = document.createElement('script');
  el.textContent = `(${pageMain})();`;
  (document.head || document.documentElement).appendChild(el);
  el.remove();
})();
