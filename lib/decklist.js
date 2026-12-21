'use strict';

// Decklists from saved replays — only cards DuelingBook itself showed. Pure; see test/decklist.test.js.
//
// What counts as "seen" (verified against real socket traffic, see captures/):
//   PUBLIC   plays the server sends to SPECTATORS with the card's identity: summons, activations,
//            Declare, To GY, To hand, Banish, Move, Xyz overlays. Always used.
//   VIEWER   draws, Sets, face-down banishes and opening hands (Pick first.cards). DuelingBook's own
//            replay viewer shows these ("Show Hand"/"Show Both") — so they're used only where it
//            would: replay version >= 2, not concealed, and either the link owner's seat or a
//            replay that offered Show Both (page global master === 2).
//   NEVER    side-deck/siding lists (Siding with cards, Swap cards, …) and deck views: hidden even
//            in DuelingBook's own viewer. Never read, whatever the replay contains.
// Copies = the most distinct copies seen in a single game (a floor: unseen copies may exist).

const PUBLIC_PLAYS = new Set(['Normal Summon', 'SS ATK', 'SS DEF', 'Activate ST', 'Declare', 'To GY', 'To hand', 'Banish', 'Move', 'OL ATK', 'OL DEF']);
const NEVER_PLAYS = new Set(['Siding with cards', 'Swap cards', 'Reset deck', 'Swap skill', 'Remove skill', 'Show deck', 'Show ED', 'View deck', 'View ED', 'Siding']);
const NEW_GAME = new Set(['Begin next duel', 'Back to RPS']);
const EXTRA_RE = /\b(fusion|synchro|xyz|link)\b/i;

const nameOf = (p) => (p && typeof p.username === 'string' ? p.username : undefined);

function ownerSeat(archive) {
  const d = archive.data || {};
  const uid = Number(archive.userId) || 0;
  if (!uid) return null;
  // compared only to find the link owner's seat; the other seat's user_id is never kept or shown
  if (d.player1 && Number(d.player1.user_id) === uid) return nameOf(d.player1);
  if (d.player2 && Number(d.player2.user_id) === uid) return nameOf(d.player2);
  return null;
}

function privateAllowed(archive, player) {
  const d = archive.data || {};
  if (!(Number(d.version) >= 2) || d.conceal) return false;
  if (ownerSeat(archive) === player) return true;
  return archive.master === 2;
}

const isExtra = (card) => EXTRA_RE.test(`${card.monster_color || ''} ${card.type || ''} ${card.card_type || ''}`);

function buildDecklist(archives, player) {
  const cards = new Map(); // name → { name, extra, copies, games:Set, replays:Set, firstGame, viaPublic, viaPrivate }
  const notes = [];
  let games = 0, replays = 0;
  for (const archive of archives) {
    const d = archive.data;
    if (!d || !Array.isArray(d.plays)) continue;
    const seats = [nameOf(d.player1), nameOf(d.player2)];
    if (!seats.includes(player)) continue;
    replays++;
    const priv = privateAllowed(archive, player);
    if (!priv) notes.push(`replay ${d.id}: only public plays used (hands not shown for this seat)`);
    let game = 1;
    let perGame = new Map(); // name → { ids:Set, hand:number }
    const flush = () => {
      for (const [name, g] of perGame) {
        const c = cards.get(name);
        c.copies = Math.max(c.copies, g.ids.size, g.hand);
        c.games.add(`${d.id}:${game}`);
      }
      if (perGame.size) games++;
      perGame = new Map();
    };
    const see = (card, instanceId, how) => {
      if (!card || typeof card.name !== 'string' || !card.name) return;
      if (!cards.has(card.name)) cards.set(card.name, { name: card.name, extra: isExtra(card), copies: 0, games: new Set(), replays: new Set(), firstGame: game, viaPublic: false, viaPrivate: false });
      const c = cards.get(card.name);
      c.replays.add(d.id);
      c.firstGame = Math.min(c.firstGame, game);
      if (how === 'public') c.viaPublic = true; else c.viaPrivate = true;
      if (!perGame.has(card.name)) perGame.set(card.name, { ids: new Set(), hand: 0 });
      const g = perGame.get(card.name);
      if (instanceId !== undefined && instanceId !== null) g.ids.add(instanceId); else g.ids.add(`anon${g.ids.size}`);
    };
    for (const play of d.plays) {
      if (!play || typeof play.play !== 'string') continue;
      if (NEW_GAME.has(play.play)) { flush(); game++; continue; }
      if (NEVER_PLAYS.has(play.play)) continue;
      if (play.play === 'Pick first') {
        // opening hands: first half player1, second half player2 (replay version > 1)
        if (!priv || !Array.isArray(play.cards) || !play.cards.length) continue;
        const half = play.cards.length / 2;
        const mine = seats[0] === player ? play.cards.slice(0, half) : play.cards.slice(half);
        const tally = new Map();
        for (const c of mine) if (c && c.name) tally.set(c.name, (tally.get(c.name) || 0) + 1);
        for (const c of mine) see(c, null, 'private');
        for (const [name, n] of tally) { const g = perGame.get(name); g.hand = Math.max(g.hand, n); g.ids.clear(); }
        continue;
      }
      if (play.username !== player || !play.card) continue;
      if (PUBLIC_PLAYS.has(play.play)) see(play.card, play.id, 'public');
      else if (priv) see(play.card, play.id, 'private');
    }
    flush();
  }
  const list = [...cards.values()].map((c) => ({
    name: c.name, extra: c.extra, copies: Math.max(1, c.copies),
    games: c.games.size, replays: c.replays.size, firstGame: c.firstGame,
    seen: c.viaPublic ? 'played' : 'in hand only',
  }));
  const byCount = (a, b) => b.copies - a.copies || b.games - a.games || a.name.localeCompare(b.name);
  return {
    player, replays, games, notes,
    main: list.filter((c) => !c.extra).sort(byCount),
    extra: list.filter((c) => c.extra).sort(byCount),
  };
}

function formatDecklist(dl) {
  if (!dl.replays) return `No saved replays include ${dl.player}.`;
  const line = (c) => `${c.copies}× ${c.name}  — ${c.games} game${c.games > 1 ? 's' : ''}${c.seen === 'in hand only' ? ', never played (seen in hand)' : ''}${c.firstGame > 1 ? `, first seen game ${c.firstGame}` : ''}`;
  const sum = (xs) => xs.reduce((n, c) => n + c.copies, 0);
  const out = [
    `${dl.player} — from ${dl.replays} replay${dl.replays > 1 ? 's' : ''}, ${dl.games} game${dl.games > 1 ? 's' : ''}`,
    'Every card below was shown by DuelingBook in these replays. Counts are the most copies seen in one game — the real deck may run more.',
    '',
    `Main (${sum(dl.main)} seen):`, ...dl.main.map(line),
    '', `Extra (${sum(dl.extra)} seen):`, ...(dl.extra.length ? dl.extra.map(line) : ['(none seen)']),
  ];
  if (dl.notes.length) out.push('', 'Notes:', ...dl.notes.map((n) => `- ${n}`));
  return out.join('\n');
}

module.exports = { buildDecklist, formatDecklist, privateAllowed, ownerSeat, PUBLIC_PLAYS, NEVER_PLAYS };
