'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildDecklist, formatDecklist, privateAllowed } = require('../lib/decklist');

const card = (name, extra) => ({ name, id: name.length * 7, card_type: 'Monster', monster_color: extra ? 'Synchro' : 'Effect' });
const play = (p, username, c, id) => ({ play: p, username, card: c, id });
// a two-game match uploaded by "Owner" (user 998566)
function archive({ version = 4, conceal = false, master = 2, userId = 998566 } = {}) {
  return {
    userId, master,
    data: {
      id: 88000001, version, conceal,
      player1: { username: 'Owner', user_id: 998566 }, player2: { username: 'Opp', user_id: 123 },
      plays: [
        { play: 'Pick first', username: 'Owner', cards: [card('Ash Blossom'), card('Ash Blossom'), card('Pot'), card('Brick'), card('Ash Blossom'), card('Opp Card'), card('Opp Card'), card('Opp Card'), card('Opp Card'), card('Opp Card')] },
        play('Draw card', 'Owner', card('Starter'), 11),
        play('Normal Summon', 'Owner', card('Starter'), 11),
        play('Activate ST', 'Owner', card('Pot'), 3),
        play('SS ATK', 'Owner', card('Big Synchro', true), 40),
        play('To GY', 'Opp', card('Opp Monster'), 90),                 // the opponent's card: never ours
        play('Set ST', 'Owner', card('Secret Trap'), 12),             // private, but the owner's seat is viewer-shown
        { play: 'Siding with cards', username: 'Owner', main: [card('Side Bomb')], side: [card('Side Bomb'), card('Side Bomb')], card: card('Side Bomb') },
        { play: 'Swap cards', username: 'Owner', cards: [card('Swap Secret')], card: card('Swap Secret') },
        { play: 'Begin next duel' },
        play('Activate ST', 'Owner', card('Sided Card'), 55),
        play('Activate ST', 'Owner', card('Sided Card'), 56),           // a second copy in the same game
        play('Activate ST', 'Owner', card('Sided Card'), 56),           // same copy again: not a third
      ],
    },
  };
}

test('only cards DuelingBook showed; siding lists are never read', () => {
  const dl = buildDecklist([archive()], 'Owner');
  const names = [...dl.main, ...dl.extra].map((c) => c.name);
  assert.ok(!names.includes('Side Bomb') && !names.includes('Swap Secret'), 'nothing from Siding with cards / Swap cards');
  assert.ok(!names.includes('Opp Monster') && !names.includes('Opp Card'), "the opponent's cards aren't ours");
  const get = (n) => [...dl.main, ...dl.extra].find((c) => c.name === n);
  assert.equal(get('Ash Blossom').copies, 3, 'three in the opening hand at once');
  assert.equal(get('Ash Blossom').seen, 'in hand only');
  assert.equal(get('Starter').copies, 1, 'drawn and then summoned: the same copy');
  assert.equal(get('Secret Trap').seen, 'in hand only');
  assert.equal(get('Sided Card').copies, 2, 'two distinct copies in one game');
  assert.equal(get('Sided Card').firstGame, 2, 'first seen in game 2: likely sided in');
  assert.deepEqual(dl.extra.map((c) => c.name), ['Big Synchro']);
  assert.equal(dl.games, 2);
  const text = formatDecklist(dl);
  assert.match(text, /3× Ash Blossom .*never played/);
  assert.match(text, /2× Sided Card .*first seen game 2/);
  assert.match(text, /Extra \(1 seen\):\n1× Big Synchro/);
});

test("hands count only where DuelingBook's viewer shows them", () => {
  const owner = (o) => privateAllowed(archive(o), 'Owner');
  const opp = (o) => privateAllowed(archive(o), 'Opp');
  assert.equal(owner({}), true, "the link owner's seat");
  assert.equal(owner({ version: 1 }), false, 'old replay versions hide hands');
  assert.equal(owner({ conceal: true }), false, 'concealed replays hide hands');
  assert.equal(opp({ master: 2 }), true, 'the other seat, when the viewer offered Show Both');
  assert.equal(opp({ master: 1 }), false, 'the other seat, without Show Both');
  // public-only decklist for a seat whose hands weren't shown
  const dl = buildDecklist([archive({ conceal: true })], 'Owner');
  const names = [...dl.main, ...dl.extra].map((c) => c.name).sort();
  assert.deepEqual(names, ['Big Synchro', 'Pot', 'Sided Card', 'Starter'], 'only what was played in public');
  assert.match(formatDecklist(dl), /only public plays used/);
});

test('a real spectated duel: every card listed was publicly played by that player', { skip: !fs.existsSync(path.join(__dirname, '..', 'captures')) && 'no captures' }, () => {
  const dir = path.join(__dirname, '..', 'captures');
  const file = fs.readdirSync(dir).filter((f) => /^dbcap-.*\.json$/.test(f)).sort().pop();
  const events = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).events;
  let duel = 0;
  const plays = [];
  for (const e of events) {
    if (e.type === 'globals-diff' && e.changed && e.changed.duelId) duel = e.changed.duelId.to;
    if (duel === 85223199 && e.type === 'ws-in' && e.json && e.json.action === 'Duel') plays.push(e.json);
  }
  assert.ok(plays.length > 100);
  const arch = { userId: null, master: null, data: { id: 85223199, player1: { username: "J's Back" }, player2: { username: 'GalaxiaxD' }, plays } };
  for (const who of ["J's Back", 'GalaxiaxD']) {
    const dl = buildDecklist([arch], who);
    const listed = [...dl.main, ...dl.extra];
    assert.ok(listed.length > 3, `${who}: some cards found`);
    const proof = new Set(plays.filter((p) => p.username === who && p.card && p.card.name).map((p) => p.card.name));
    for (const c of listed) assert.ok(proof.has(c.name), `${who}: "${c.name}" must come from one of their own plays`);
    assert.ok(listed.every((c) => c.seen === 'played'), 'a spectator never sees hands');
  }
});
