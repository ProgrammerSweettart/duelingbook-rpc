'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rps = require('../lib/rps');
const { RpsStore } = require('../lib/rps-store');

const capDir = path.join(__dirname, '..', 'captures');
const caps = fs.existsSync(capDir) ? fs.readdirSync(capDir).filter((f) => /^dbcap-.*\.json$/.test(f)).sort() : [];
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rps-'));
const book = (rounds) => rounds.flatMap((r) => rps.rowsFromRound(r, 1000));
const live = (o) => rps.roundFromLive(Object.assign({ player1: 'Sweettart', player2: 'Opp', player1_choice: 'Rock', player2_choice: 'Rock', winner: '' }, o), o.d || 1, o.i || 0);

test('finds replay links in a message', () => {
  const links = rps.parseReplayUrls('gg https://www.duelingbook.com/replay?id=745503-88121732, and <https://duelingbook.com/replay?id=1487-88121765&master=1>. also www.example.com/replay?id=3 and http://www.duelingbook.com/replay?id=99!');
  assert.deepEqual(links.map((l) => [l.duelId, l.userId, l.url]), [
    [88121732, 745503, 'https://www.duelingbook.com/replay?id=745503-88121732'],
    [88121765, 1487, 'https://www.duelingbook.com/replay?id=1487-88121765&master=1'],
    [99, null, 'https://www.duelingbook.com/replay?id=99'],
  ], 'links are rebuilt from their ids');
  for (const wrapped of ['||https://www.duelingbook.com/replay?id=1-2||', '**https://www.duelingbook.com/replay?id=1-2**', '`https://www.duelingbook.com/replay?id=1-2`', '[click](https://www.duelingbook.com/replay?id=1-2abc)']) {
    assert.equal(rps.parseReplayUrls(wrapped)[0].url, 'https://www.duelingbook.com/replay?id=1-2', `nothing around it leaks into the link: ${wrapped}`);
  }
  assert.deepEqual(rps.parseReplayUrls('https://www.duelingbook.com/replay?id=5 https://duelingbook.com/replay?id=5'), [{ url: 'https://www.duelingbook.com/replay?id=5', duelId: 5, userId: null }], 'one entry per duel');
  assert.deepEqual(rps.parseReplayUrls(null), []);
});

test('pulls every RPS round out of a replay, in order', () => {
  const res = rps.roundsFromReplay({
    id: 88121732, format: 'gr', player1: { username: 'Alpha' }, player2: { username: 'Beta' },
    plays: [
      { play: 'RPS', seconds: 3, player1_choice: 'Rock', player2_choice: 'Rock', winner: '' }, // names omitted: from the header
      { play: 'RPS', seconds: 6, player1_choice: 'Paper', player2_choice: 'Scissors', winner: 'Beta' },
      { play: 'Pick first', username: 'Beta' }, { play: 'Normal Summon', card: { id: 1 } }, { play: 'Back to RPS' },
      { play: 'RPS', seconds: 901, player1: 'Alpha', player2: 'Beta', player1_choice: 'Scissors', player2_choice: 'Paper', winner: 'Alpha' },
      { play: 'RPS', player1_choice: 'Lizard', player2_choice: 'Rock' },                         // garbage is skipped
    ],
  });
  assert.equal(res.duelId, 88121732); assert.equal(res.format, 'gr'); assert.deepEqual(res.players, ['Alpha', 'Beta']);
  assert.deepEqual(res.rounds.map((r) => `${r.i}:${r.c1}${r.c2}:${r.winner || 'tie'}`), ['0:RR:tie', '1:PS:Beta', '2:SP:Alpha']);
  assert.equal(rps.roundsFromReplay({ id: 1 }), null, 'no plays → not a replay');
  const text = rps.formatRounds(res, { url: 'https://x/replay?id=1', added: 3, formatName: 'Goat Format' });
  assert.match(text, /^\*\*Alpha\*\* vs \*\*Beta\*\* · Goat Format · \[replay\]/);
  assert.match(text, /1st throw — Alpha: \*\*Rock\*\* · Beta: \*\*Rock\*\* \(tie\)/);
  assert.match(text, /2nd throw — Alpha: \*\*Paper\*\* · Beta: \*\*Scissors\*\* \(Beta wins\)\n— rematch —\n3rd throw/);
  assert.match(text, /Recorded 3 new rounds\./);
  assert.match(rps.formatRounds(res, { added: 0 }), /Already had all 3 rounds/);
  assert.match(rps.formatRounds({ players: ['A', 'B'], rounds: [] }), /No rock-paper-scissors/);
});

test('a round seen live and in its replay is one round; a reload mid-duel loses nothing', () => {
  const store = new RpsStore(path.join(tmp(), 'b.json'), { debounceMs: 0 });
  assert.equal(store.add(rps.rowsFromRound(live({ d: 7, i: 0, seconds: 12 }))), 2);
  // page reloaded: the browser's round counter restarted at 0, but the server's clock says 15
  assert.equal(store.add(rps.rowsFromRound(live({ d: 7, i: 0, seconds: 15, player1_choice: 'Paper', player2_choice: 'Scissors', winner: 'Opp' }))), 2);
  const replay = rps.roundsFromReplay({ id: 7, player1: { username: 'Sweettart' }, player2: { username: 'Opp' }, plays: [
    { play: 'RPS', seconds: 12, player1_choice: 'Rock', player2_choice: 'Rock', winner: '' },
    { play: 'RPS', seconds: 15, player1_choice: 'Paper', player2_choice: 'Scissors', winner: 'Opp' }] });
  assert.equal(store.add(replay.rounds.flatMap((r) => rps.rowsFromRound(r))), 0, 'replay adds nothing new');
  const s = rps.stats(store.rows(), 'Opp');
  assert.equal(s.n, 2); assert.equal(s.openN, 1); assert.equal(s.rerolls, 1); assert.equal(s.repeats, 0);
});

test('openers vs re-rolls come from the sequence, and a rematch opens fresh', () => {
  const rows = book([
    live({ d: 1, i: 0, seconds: 10, player2_choice: 'Rock' }),                                   // tie
    live({ d: 1, i: 1, seconds: 13, player2_choice: 'Rock', player1_choice: 'Paper', winner: 'Sweettart' }), // re-roll, repeated Rock
    live({ d: 1, i: 2, seconds: 900, player2_choice: 'Scissors', player1_choice: 'Rock', winner: 'Sweettart' }), // rematch opener
  ]);
  const s = rps.stats(rows, 'Opp');
  assert.equal(s.openN, 2, 'first round + the rematch'); assert.deepEqual({ ...s.openers }, { R: 1, P: 0, S: 1 });
  assert.equal(s.rerolls, 1); assert.equal(s.repeats, 1, 'he threw Rock again after the tie');
});

test('only calls a read when the sample supports it', () => {
  const rocks = (n) => book(Array.from({ length: n }, (_, k) => live({ d: 100 + k, player2_choice: 'Rock', player1_choice: 'Paper', winner: 'Sweettart' })));
  assert.equal(rps.stats(rocks(5), 'Opp').lean, null, 'five is under the floor');
  const s = rps.stats(rocks(9), 'Opp');
  assert.equal(s.lean, 'R'); assert.equal(s.counter, 'P'); assert.ok(s.p < 0.001, `9/9 decisive, p=${s.p}`);
  const even = book(['Rock', 'Paper', 'Scissors'].flatMap((c) => [c, c, c]).map((c, k) => live({ d: 200 + k, player2_choice: c })));
  assert.equal(rps.stats(even, 'Opp').lean, null, 'an even spread is never a read');
  assert.equal(rps.tailAtLeast(0, 5), 1); assert.equal(rps.tailAtLeast(6, 5), 0);
  assert.ok(Math.abs(rps.tailAtLeast(1, 1) - 1 / 3) < 1e-9, 'P(X>=1) for one throw is 1/3');
});

test('a random thrower rarely gets a read: the test corrects for picking the top throw', () => {
  // enumerate every outcome of n uniformly random throws and add up the chance of a (false) lean
  const fact = (k) => (k < 2 ? 1 : k * fact(k - 1));
  for (const n of [8, 10, 15, 20]) {
    let falseRead = 0;
    for (let r = 0; r <= n; r++) for (let p = 0; p <= n - r; p++) {
      const sc = n - r - p;
      const rows = book([...Array(r).fill('Rock'), ...Array(p).fill('Paper'), ...Array(sc).fill('Scissors')].map((c, k) => live({ d: 9000 + k, player2_choice: c })));
      if (rps.stats(rows, 'Opp').lean) falseRead += fact(n) / (fact(r) * fact(p) * fact(sc)) / 3 ** n;
    }
    assert.ok(falseRead <= 0.10, `n=${n}: false reads ${(falseRead * 100).toFixed(1)}% must stay under 10%`);
  }
});

test('the suggested throw beats their whole mix, not just their favourite', () => {
  const mix = (R, P, S) => book([...Array(R).fill('Rock'), ...Array(P).fill('Paper'), ...Array(S).fill('Scissors')].map((c, k) => live({ d: 7000 + k, player2_choice: c })));
  const rs = rps.stats(mix(40, 5, 35), 'Opp');
  assert.equal(rs.lean, 'R');
  assert.equal(rs.counter, 'R', 'Rock ties their Rock and beats their Scissors; Paper would lose to the Scissors');
  assert.match(rps.statsCard(rs).fields.find((f) => f.name === 'Read').value, /Leans \*\*Rock\*\*, then \*\*Scissors\*\* .* best throw: \*\*Rock\*\*/);
  assert.equal(rps.stats(mix(10, 0, 10), 'Opp').lean, null, 'a tie for the top is never called a lean');
  assert.equal(rps.stats(mix(9, 0, 0), 'Opp').counter, 'P');
});

test('latest throws are in the order they were played, even when an old replay is opened later', () => {
  const store = new RpsStore(path.join(tmp(), 'b.json'), { debounceMs: 0 });
  store.add(rps.rowsFromRound(rps.roundFromLive({ player1: 'Me', player2: 'Opp', player1_choice: 'Rock', player2_choice: 'Paper', winner: 'Opp', seconds: 5 }, 90000000, 0), 1000));
  const old = rps.roundsFromReplay({ id: 85000000, player1: { username: 'Me' }, player2: { username: 'Opp' }, plays: [
    { play: 'RPS', seconds: 3, player1_choice: 'Scissors', player2_choice: 'Scissors', winner: '' },
    { play: 'RPS', seconds: 6, player1_choice: 'Rock', player2_choice: 'Scissors', winner: 'Me' }] });
  store.add(old.rounds.flatMap((r) => rps.rowsFromRound(r, 2000)));
  assert.deepEqual(rps.stats(store.rows(), 'Opp').last, ['S', 'S', 'P']);
});

test('junk never gets in: inherited object keys are not throws', () => {
  for (const junk of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(rps.roundFromLive({ player1: 'A', player2: 'B', player1_choice: 'Rock', player2_choice: junk }, 1, 0), null, junk);
  }
});

test('names are shown, never obeyed: no markdown, links, or mention look-alikes', () => {
  const res = rps.roundsFromReplay({ id: 1, player1: { username: '@everyone' }, player2: { username: '[free](http://evil)' }, plays: [{ play: 'RPS', seconds: 1, player1_choice: 'Rock', player2_choice: 'Paper', winner: '[free](http://evil)' }] });
  const text = rps.formatRounds(res);
  assert.ok(!/\]\(http/.test(text.replace(/\\./g, '')) || text.includes('\\]\\(http'), 'the link syntax is escaped');
  assert.match(text, /\\@everyone/);
  assert.match(rps.md('<@123>'), /^\\<\\@123\\>$/);
});

test('a long rematch session is trimmed but always keeps its summary', () => {
  const long = rps.roundsFromReplay({ id: 2, player1: { username: 'ScissorsSpecialist12' }, player2: { username: 'TheRockThrowerGuy99' },
    plays: Array.from({ length: 40 }, (_, k) => ({ play: 'RPS', seconds: k, player1_choice: 'Rock', player2_choice: 'Paper', winner: 'TheRockThrowerGuy99' })) });
  const text = rps.formatRounds(long, { added: 40, maxLength: 1900 });
  assert.ok(text.length <= 1900, `got ${text.length}`);
  assert.match(text, /…and \d+ more throws\n_Recorded 40 new rounds\._$/);
});

test('stats card says when there is no read and why', () => {
  const few = rps.statsCard(rps.stats(book([live({ player2_choice: 'Paper' })]), 'Opp'));
  assert.match(few.title, /^Opp — 1 throw over 1 duel$/);
  assert.match(few.fields.find((f) => f.name === 'Read').value, /5 more throws/);
  assert.match(few.description, /Paper\s+█{10}\s+1 · 100%/);
  assert.equal(rps.statsCard(rps.stats([], 'Nobody')), null);
  const crowd = rps.overall(book([live({ player2_choice: 'Rock' })]), 'Sweettart');
  assert.equal(crowd.n, 1, '"everyone" leaves out the owner');
  assert.match(rps.statsCard(rps.stats(book([live({})]), 'Opp'), crowd).footer, /Everyone recorded \(1\): Rock 100%/);
});

test('store: case-insensitive lookup, search, settings, survives a restart, quarantines a corrupt file', () => {
  const dir = tmp(), file = path.join(dir, 'b.json');
  const s1 = new RpsStore(file, { debounceMs: 0 });
  s1.add(book([live({ player2: 'GalaxiaxD', player2_choice: 'Rock' }), live({ d: 2, player2: 'Galaxy', player2_choice: 'Paper' })]));
  s1.set('logChannelId', '123');
  s1.saveNow();
  const s2 = new RpsStore(file);
  assert.equal(s2.rows().length, 4); assert.equal(s2.get('logChannelId'), '123');
  assert.equal(s2.resolve('galaxiaxd'), 'GalaxiaxD'); assert.equal(s2.resolve('nope'), undefined);
  assert.deepEqual(s2.search('gal').map((p) => p.name).sort(), ['Galaxy', 'GalaxiaxD'].sort());
  assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.tmp-')), 'no temp file left behind');
  fs.writeFileSync(file, '{not json');
  const logs = [];
  const s3 = new RpsStore(file, { log: (m) => logs.push(m) });
  assert.equal(s3.rows().length, 0);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('b.json.corrupt-')), 'the unreadable book was set aside, not deleted');
  assert.match(logs[0], /unreadable/);
});

test('the recorded matches: duels I played and duels I watched', { skip: !caps.length && 'no captures' }, () => {
  const store = new RpsStore(path.join(tmp(), 'b.json'), { debounceMs: 0 });
  const rounds = new Map();
  let duelId = 0;
  for (const f of caps) {
    for (const e of JSON.parse(fs.readFileSync(path.join(capDir, f), 'utf8')).events) {
      if (e.type === 'globals-diff' && e.changed && e.changed.duelId) duelId = e.changed.duelId.to;
      if (e.type === 'ws-in' && e.json && e.json.action === 'Duel' && e.json.play === 'RPS') {
        const i = rounds.get(duelId) || 0; rounds.set(duelId, i + 1);
        store.add(rps.rowsFromRound(rps.roundFromLive(e.json, duelId, i)));
      }
    }
  }
  const gx = rps.stats(store.rows(), 'GalaxiaxD');
  assert.equal(gx.n, 4, 'counted once although the two captures overlap');
  assert.deepEqual({ ...gx.counts }, { R: 2, P: 1, S: 1 });
  assert.equal(gx.openN, 2); assert.equal(gx.rerolls, 2); assert.equal(gx.repeats, 0);
  assert.deepEqual({ ...rps.stats(store.rows(), "J's Back").counts }, { R: 0, P: 1, S: 1 }, 'seen only while spectating');
  assert.equal(rps.overall(store.rows(), 'Sweettart').n, 7, '5 rounds x 2 throws, 3 of them mine');
});
