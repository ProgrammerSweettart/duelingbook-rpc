'use strict';

// Rock-paper-scissors book: pure functions only (no I/O) — see test/rps-lib.test.js.
//
// Where rounds come from (both reach the service through the presence userscript):
//   live    inbound {action:'Duel', play:'RPS', player1, player1_choice, player2, player2_choice,
//           winner, seconds} — sent to everyone in the room once both players have committed.
//           A tie re-rolls and sends another.
//   replay  the replay page POSTs to /view-replay (after a Cloudflare check passed in the user's
//           own browser) and receives the whole duel — header like 'Accept user' (id, format,
//           player1/2) plus plays[], RPS rounds included. The viewer deletes those before playback.
//
// A round's identity is duel id + the server's duel clock (`seconds`), which the replay keeps:
// the same round seen live and again in its replay is stored once.

const LETTER = Object.assign(Object.create(null), { Rock: 'R', Paper: 'P', Scissors: 'S', R: 'R', P: 'P', S: 'S' });
const letter = (v) => (typeof v === 'string' && Object.prototype.hasOwnProperty.call(LETTER, v) ? LETTER[v] : undefined);
const NAME = { R: 'Rock', P: 'Paper', S: 'Scissors' };
const BEATS = { R: 'P', P: 'S', S: 'R' }; // what to throw against each
const MIN_N = 6;      // fewest throws before any per-player read is claimed
const ALPHA = 0.10;   // one-sided binomial tail needed to call a lean

const REPLAY_URL_RE = /https?:\/\/(?:www\.)?duelingbook\.com\/replay\?[^\s<>]*?\bid=(?:(\d+)-)?(\d+)[^\s<>]*/gi;

function parseReplayUrls(text) {
  if (typeof text !== 'string') return [];
  const out = [];
  const seen = new Set();
  for (const m of text.matchAll(REPLAY_URL_RE)) {
    const duelId = Number(m[2]);
    if (!duelId || seen.has(duelId)) continue;
    seen.add(duelId);
    // rebuild the link from the ids: whatever surrounded it (spoiler bars, markdown, a hidden
    // [text](link)) can't reach the button or our message, and it stays well under 512 chars
    const userId = m[1] ? Number(m[1]) : null;
    const master = /[?&]master=1\b/.test(m[0]) ? '&master=1' : '';
    out.push({ url: `https://www.duelingbook.com/replay?id=${userId ? `${userId}-` : ''}${duelId}${master}`, duelId, userId });
  }
  return out;
}

const cleanName = (v) => {
  const s = v && typeof v === 'object' ? v.username : v;
  return typeof s === 'string' && s.trim() ? s.trim().slice(0, 40) : undefined;
};
const seconds = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function roundFrom(msg, duelId, i, src, fallbackNames) {
  if (!msg || typeof msg !== 'object') return null;
  const p1 = cleanName(msg.player1) || (fallbackNames && fallbackNames[0]);
  const p2 = cleanName(msg.player2) || (fallbackNames && fallbackNames[1]);
  const c1 = letter(msg.player1_choice), c2 = letter(msg.player2_choice);
  if (!p1 || !p2 || p1 === p2 || !c1 || !c2) return null;
  const winner = typeof msg.winner === 'string' && (msg.winner === p1 || msg.winner === p2) ? msg.winner : '';
  return { duelId, s: seconds(msg.seconds), i, p1, p2, c1, c2, winner, src };
}

function roundFromLive(msg, duelId, i) {
  return roundFrom(msg, Number(duelId) || 0, Number(i) || 0, 'live');
}

function roundsFromReplay(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.plays)) return null;
  const duelId = Number(data.id) || 0;
  const names = [cleanName(data.player1), cleanName(data.player2)];
  const rounds = [];
  let i = 0;
  for (const play of data.plays) {
    if (!play || play.play !== 'RPS') continue;
    // replay plays may omit the names; the duel header has them in the same order
    const r = roundFrom(play, duelId, i, 'replay', names);
    if (r) { rounds.push(r); i++; }
  }
  return { duelId, players: names, format: typeof data.format === 'string' ? data.format : undefined, rounds };
}

// One round → two rows, one per player.
function rowsFromRound(round, t = Date.now()) {
  if (!round) return [];
  const id = round.s !== null ? `s${round.s}` : `i${round.i}`;
  const res = (n) => (round.winner === '' ? 'T' : round.winner === n ? 'W' : 'L');
  return [[round.p1, round.c1, round.p2], [round.p2, round.c2, round.p1]].map(([p, c, vs]) => ({
    k: `${round.duelId}|${p}|${id}`, t, p, c, r: res(p), i: round.i, s: round.s, d: round.duelId, vs, src: round.src,
  }));
}

// ---------------------------------------------------------------- statistics

// One-sided exact binomial tail: P(X >= k) for n throws that each pick this choice with p = 1/3.
// Small n is the normal case, so the exact tail matters more than a normal approximation.
function tailAtLeast(k, n, p = 1 / 3) {
  if (k <= 0) return 1;
  if (k > n) return 0;
  let s = 0;
  for (let x = k; x <= n; x++) s += Math.exp(logChoose(n, x) + x * Math.log(p) + (n - x) * Math.log(1 - p));
  return Math.min(1, s);
}
function logChoose(n, k) { return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1); }
function logGamma(x) { // Lanczos
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log(2.5066282746310005 * ser / x);
}

const tally = (rows) => { const c = { R: 0, P: 0, S: 0 }; for (const x of rows) if (c[x.c] !== undefined) c[x.c]++; return c; };
const topOf = (c) => ['R', 'P', 'S'].reduce((best, k) => (c[k] > c[best] ? k : best), 'R');
const order = (x) => (x.s !== null && x.s !== undefined ? x.s : x.i);

// The most common throw is picked AFTER looking at the data, so its tail probability has to be
// corrected for having three to pick from (Bonferroni). Uncorrected, a perfectly random player
// gets a "read" ~25% of the time at alpha 0.10; corrected, it's under 10% at every sample size.
function leanP(counts, n) { return n ? Math.min(1, 3 * tailAtLeast(counts[topOf(counts)], n)) : 1; }

// Best response to their whole mix, not just to their favourite: the throw with the best expected
// result. Rock gains on their Scissors and loses to their Paper, and so on.
const EDGE = { R: (c) => c.S - c.P, P: (c) => c.R - c.S, S: (c) => c.P - c.R };
function bestResponse(c) { return ['R', 'P', 'S'].reduce((best, t) => (EDGE[t](c) > EDGE[best](c) ? t : best), 'P'); }
const uniqueTop = (c) => { const t = topOf(c); return ['R', 'P', 'S'].filter((k) => c[k] === c[t]).length === 1 ? t : null; };

// Order a player's history the way it was PLAYED: DuelingBook duel ids grow with creation time.
const playedOrder = (a, b) => (Number(a.d) || 0) - (Number(b.d) || 0) || order(a) - order(b) || a.t - b.t;

function stats(allRows, name) {
  const rows = allRows.filter((x) => x.p === name);
  const n = rows.length;
  const counts = tally(rows);
  // Within one duel, in clock order: a throw is an OPENER unless the round before it was a tie,
  // in which case it's a re-roll. A rematch's first throw is an opener too.
  const byDuel = new Map();
  for (const x of rows) { if (!byDuel.has(x.d)) byDuel.set(x.d, []); byDuel.get(x.d).push(x); }
  const openers = [];
  let repeats = 0, rerolls = 0;
  for (const list of byDuel.values()) {
    list.sort((a, b) => order(a) - order(b));
    list.forEach((x, j) => {
      const prev = list[j - 1];
      if (!prev || prev.r !== 'T') openers.push(x);
      else { rerolls++; if (x.c === prev.c) repeats++; }
    });
  }
  const p = leanP(counts, n);
  const top = uniqueTop(counts);
  const lean = n >= MIN_N && p < ALPHA && top ? top : null;
  const latest = [...rows].sort(playedOrder);
  return {
    name, n, counts, duels: byDuel.size,
    openers: tally(openers), openN: openers.length,
    repeats, rerolls,
    lean, p, counter: lean ? bestResponse(counts) : null,
    last: latest.slice(-8).map((x) => x.c),
  };
}

function overall(allRows, exclude) {
  const rows = exclude ? allRows.filter((x) => x.p !== exclude) : allRows;
  const counts = tally(rows), n = rows.length, top = uniqueTop(counts);
  const p = leanP(counts, n);
  return { n, counts, top: top || topOf(counts), p, lean: n >= MIN_N * 3 && p < ALPHA && top ? top : null };
}

// ---------------------------------------------------------------- Discord formatting

// DuelingBook names are typed by strangers: they must not format, link, or look like a mention.
const md = (s) => String(s).replace(/[\\*_~`|>\[\]()<@#:]/g, (c) => `\\${c}`);

const ORDINAL = (n) => `${n}${[, 'st', 'nd', 'rd'][(n % 100 >> 3 ^ 1) && n % 10] || 'th'}`;

// "Throw 1 — Alpha: Rock · Beta: Rock (tie)"; a rematch's opener gets its own line above it.
function formatRounds(result, { url, added, formatName, maxLength = 1900 } = {}) {
  const [a, b] = result.players;
  const head = `**${md(a || '?')}** vs **${md(b || '?')}**${formatName ? ` · ${formatName}` : ''}${url ? ` · [replay](${url})` : ''}`;
  if (!result.rounds.length) return `${head}\nNo rock-paper-scissors in this replay.`;
  const total = result.rounds.length;
  const tail = added === undefined ? '' : (added === 0 ? `_Already had all ${total} round${total > 1 ? 's' : ''} of this one._`
    : `_Recorded ${added} new round${added > 1 ? 's' : ''}._`);
  const lines = [head];
  let used = head.length + (tail ? tail.length + 1 : 0);
  for (let j = 0; j < total; j++) {
    const r = result.rounds[j];
    const prev = result.rounds[j - 1];
    const block = [];
    if (prev && prev.winner !== '') block.push('— rematch —');
    const outcome = r.winner === '' ? 'tie' : `${md(r.winner)} wins`;
    block.push(`${ORDINAL(j + 1)} throw — ${md(r.p1)}: **${NAME[r.c1]}** · ${md(r.p2)}: **${NAME[r.c2]}** (${outcome})`);
    const more = `…and ${total - j} more throw${total - j > 1 ? 's' : ''}`;
    const cost = block.join('\n').length + 1;
    if (used + cost + more.length + 1 > maxLength) { lines.push(more); break; } // keep room for the summary
    lines.push(...block);
    used += cost;
  }
  if (tail) lines.push(tail);
  return lines.join('\n');
}

const BAR = 10;
function bars(counts, n) {
  return ['R', 'P', 'S'].map((c) => {
    const pct = n ? counts[c] / n : 0;
    const filled = Math.round(pct * BAR);
    return `${NAME[c].padEnd(8)} ${'█'.repeat(filled)}${'░'.repeat(BAR - filled)} ${String(counts[c]).padStart(3)} · ${String(Math.round(pct * 100)).padStart(3)}%`;
  }).join('\n');
}

// Plain data the bot turns into an embed (kept free of discord.js for testing).
function statsCard(s, crowd) {
  if (!s.n) return null;
  const fields = [];
  if (s.openN >= MIN_N) {
    const t = topOf(s.openers);
    fields.push({ name: 'Opens with', value: `${NAME[t]} ${Math.round((s.openers[t] / s.openN) * 100)}% of ${s.openN}`, inline: true });
  }
  if (s.rerolls >= 3) fields.push({ name: 'After a tie', value: `repeats ${Math.round((s.repeats / s.rerolls) * 100)}% of ${s.rerolls}`, inline: true });
  if (s.last.length) fields.push({ name: 'Latest throws', value: s.last.join(' '), inline: false });
  let read;
  if (s.lean) {
    const second = ['R', 'P', 'S'].filter((k) => k !== s.lean).sort((x, y) => s.counts[y] - s.counts[x])[0];
    const mix = s.counter === BEATS[s.lean] ? `**${NAME[s.lean]}**` : `**${NAME[s.lean]}**, then **${NAME[second]}**`;
    read = `Leans ${mix} (p = ${s.p.toFixed(3)}) → best throw: **${NAME[s.counter]}**`;
  }
  else if (s.n < MIN_N) read = `No read yet — ${MIN_N - s.n} more throw${MIN_N - s.n > 1 ? 's' : ''} before I'll call one.`;
  else read = 'No read — their spread is consistent with random.';
  fields.push({ name: 'Read', value: read, inline: false });
  const footer = crowd && crowd.n
    ? `Everyone recorded (${crowd.n}): ${['R', 'P', 'S'].map((c) => `${NAME[c]} ${Math.round((crowd.counts[c] / crowd.n) * 100)}%`).join(' · ')}`
    : undefined;
  return {
    title: `${md(s.name)} — ${s.n} throw${s.n > 1 ? 's' : ''} over ${s.duels} duel${s.duels > 1 ? 's' : ''}`.slice(0, 256),
    description: '```\n' + bars(s.counts, s.n) + '\n```',
    fields, footer,
  };
}

module.exports = {
  LETTER, NAME, BEATS, MIN_N, ALPHA,
  parseReplayUrls, roundFromLive, roundsFromReplay, rowsFromRound,
  tailAtLeast, leanP, bestResponse, stats, overall, formatRounds, statsCard, ORDINAL, md,
};
