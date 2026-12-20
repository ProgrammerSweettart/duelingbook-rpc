'use strict';
// The bot without a network: createHandlers() with fake Discord objects, and createBot() with a
// scripted fake discord.js for the connection logic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EventEmitter = require('node:events');
const rps = require('../lib/rps');
const { RpsStore } = require('../lib/rps-store');
const { createHandlers, createBot } = require('../lib/bot');

const OWNER = 'owner-1';
function setup({ canSee = true, canPost = true } = {}) {
  const store = new RpsStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-')), 'b.json'), { debounceMs: 0 });
  const sent = [];
  let clock = 1_000_000;
  const h = createHandlers({
    store, ephemeral: 64,
    isOwner: (id) => id === OWNER,
    canSee: () => canSee, canPost: () => canPost,
    embed: (card) => ({ card }),
    linkButtons: (urls) => [{ urls }],
    sendToChannel: async (id, payload) => { sent.push({ id, payload }); },
    now: () => clock,
  });
  return { store, h, sent, tick: (ms) => { clock += ms; }, now: () => clock };
}
function fakeMessage(content, { bot = false, author = OWNER, failEdit = false } = {}) {
  const m = { author: { bot, id: author }, content, replies: [], edits: [] };
  m.reply = async (payload) => { m.replies.push(payload); return { edit: async (p) => { if (failEdit) throw new Error('Missing Access'); m.edits.push(p); } }; };
  return m;
}
function fakeCommand(sub, opts = {}, extra = {}) {
  const i = { commandName: 'rps', channelId: 'chan-1', guildId: 'g-1', user: { id: OWNER }, createdTimestamp: 1_000_000, replies: [], editReplies: [], msgEdits: [], responded: null };
  i.isAutocomplete = () => false;
  i.isChatInputCommand = () => true;
  i.options = { getSubcommand: () => sub, getString: (n) => opts[n], getFocused: () => opts.focused };
  i.reply = async (p) => { i.replies.push(p); };
  i.editReply = async (p) => { i.editReplies.push(p); };
  i.fetchReply = async () => ({ edit: async (p) => { i.msgEdits.push(p); } });
  i.respond = async (c) => { i.responded = c; };
  return Object.assign(i, extra);
}
const replay = (id, p2c = 'Rock') => rps.roundsFromReplay({ id, format: 'gu', player1: { username: 'Alpha' }, player2: { username: 'Beta' },
  plays: [{ play: 'RPS', seconds: 4, player1_choice: 'Paper', player2_choice: p2c, winner: p2c === 'Rock' ? 'Alpha' : '' }] });
const seed = (store, name, choices) => choices.forEach((c, k) => store.add(rps.rowsFromRound(rps.roundFromLive(
  { player1: 'Sweettart', player2: name, player1_choice: 'Rock', player2_choice: c, winner: '', seconds: k }, 500 + k, 0))));
const noPing = (p) => assert.deepEqual(p.allowedMentions && p.allowedMentions.parse, [], 'nothing the bot writes may ping');

test('a pasted link gets an Open button, then turns into the throw-by-throw breakdown', async () => {
  const { h } = setup();
  const m = fakeMessage('gg ||https://www.duelingbook.com/replay?id=745503-88121732|| and https://www.duelingbook.com/replay?id=1487-88121765');
  await h.onMessage(m);
  assert.equal(m.replies.length, 1);
  noPing(m.replies[0]);
  assert.equal(m.replies[0].allowedMentions.repliedUser, false);
  assert.deepEqual(m.replies[0].components, [{ urls: ['https://www.duelingbook.com/replay?id=745503-88121732', 'https://www.duelingbook.com/replay?id=1487-88121765'] }], 'clean links, spoiler bars gone');
  assert.equal(await h.deliver(replay(88121732), 1), 'replied');
  const after = m.edits.at(-1);
  noPing(after);
  assert.match(after.content, /1st throw — Alpha: \*\*Paper\*\* · Beta: \*\*Rock\*\* \(Alpha wins\)/);
  assert.deepEqual(after.components, [{ urls: ['https://www.duelingbook.com/replay?id=1487-88121765'] }]);
  await h.deliver(replay(88121765, 'Paper'), 0);
  assert.deepEqual(m.edits.at(-1).components, []);
  assert.equal(h.pending.size, 0);
});

test('only the owner is answered: strangers get nothing out of the book', async () => {
  const { h, store } = setup();
  seed(store, 'Sweettart', ['Rock', 'Rock', 'Rock']);
  const theirPaste = fakeMessage('https://www.duelingbook.com/replay?id=5', { author: 'stranger' });
  await h.onMessage(theirPaste);
  assert.equal(theirPaste.replies.length, 0);
  const lookup = fakeCommand('user', { name: 'Sweettart' }, { user: { id: 'stranger' } });
  await h.onInteraction(lookup);
  assert.match(lookup.replies[0].content, /only answers its owner/);
  assert.equal(lookup.replies[0].flags, 64);
  const ac = fakeCommand('user', { focused: '' }, { user: { id: 'stranger' }, isAutocomplete: () => true, isChatInputCommand: () => false });
  await h.onInteraction(ac);
  assert.deepEqual(ac.responded, [], 'autocomplete reveals no names');
  const log = fakeCommand('log', {}, { user: { id: 'stranger' } });
  await h.onInteraction(log);
  assert.equal(store.get('log'), undefined, "a stranger can't move or switch off the log");
});

test('the same link pasted twice: both replies update', async () => {
  const { h } = setup();
  const a = fakeMessage('https://www.duelingbook.com/replay?id=42');
  const b = fakeMessage('again: https://www.duelingbook.com/replay?id=42');
  await h.onMessage(a); await h.onMessage(b);
  assert.equal(await h.deliver(replay(42), 1), 'replied');
  assert.match(a.edits.at(-1).content, /1st throw/); assert.match(b.edits.at(-1).content, /1st throw/);
});

test("a reply that can't be edited is kept for a retry, and falls back to the log channel", async () => {
  const { h, store, sent } = setup();
  store.set('log', { guildId: 'g-1', channelId: 'log-chan' });
  const m = fakeMessage('https://www.duelingbook.com/replay?id=77', { failEdit: true });
  await h.onMessage(m);
  assert.equal(await h.deliver(replay(77), 1), 'logged');
  assert.equal(sent[0].id, 'log-chan'); noPing(sent[0].payload);
  assert.equal(h.pending.size, 1, 'kept: opening it again retries the edit');
});

test('/rps replay in a channel the bot cannot see: warns, and edits through the interaction', async () => {
  const { h, tick } = setup({ canSee: false });
  const i = fakeCommand('replay', { url: 'https://www.duelingbook.com/replay?id=9' });
  await h.onInteraction(i);
  assert.match(i.replies[0].content, /open it within 15 minutes/);
  tick(60 * 1000);
  await h.deliver(replay(9), 1);
  assert.match(i.editReplies.at(-1).content, /1st throw/, 'interaction token, which needs no channel access');
  assert.equal(i.msgEdits.length, 0);
});

test('/rps replay after 15 minutes edits the message itself', async () => {
  const { h, tick } = setup();
  const i = fakeCommand('replay', { url: 'https://www.duelingbook.com/replay?id=10' });
  await h.onInteraction(i);
  tick(20 * 60 * 1000);
  await h.deliver(replay(10), 1);
  assert.equal(i.editReplies.length, 0);
  assert.match(i.msgEdits.at(-1).content, /1st throw/, 'the interaction token has expired by now');
});

test('/rps log: owner-only toggle, refused where the bot cannot post', async () => {
  const { h, store, sent } = setup();
  const on = fakeCommand('log');
  await h.onInteraction(on);
  assert.deepEqual(store.get('log'), { guildId: 'g-1', channelId: 'chan-1' });
  assert.equal(await h.deliver(replay(2), 1), 'logged');
  assert.equal(sent[0].id, 'chan-1');
  await h.onInteraction(fakeCommand('log'));
  assert.equal(store.get('log'), null, 'again turns it off');
  const blind = setup({ canPost: false });
  const refused = fakeCommand('log');
  await blind.h.onInteraction(refused);
  assert.match(refused.replies[0].content, /can't post in this channel/);
  assert.equal(blind.store.get('log'), undefined);
});

test('/rps user: only you see it, any capitalisation, names escaped', async () => {
  const { h, store } = setup();
  seed(store, 'GalaxiaxD', ['Rock', 'Rock', 'Paper']);
  const known = fakeCommand('user', { name: 'galaxiaxd' });
  await h.onInteraction(known);
  assert.equal(known.replies[0].flags, 64); noPing(known.replies[0]);
  assert.match(known.replies[0].embeds[0].card.title, /^GalaxiaxD — 3 throws over 3 duels$/);
  const stranger = fakeCommand('user', { name: '*Nobody*' });
  await h.onInteraction(stranger);
  assert.match(stranger.replies[0].content, /Never seen \*\*\\\*Nobody\\\*\*\* throw/);
});

test('autocomplete lists everyone in the book, for the owner', async () => {
  const { h, store } = setup();
  seed(store, 'GalaxiaxD', ['Rock', 'Paper']); seed(store, 'Galaxy', ['Rock']); seed(store, 'Jadennn1', ['Rock']);
  const ac = fakeCommand('user', { focused: 'gal' }, { isAutocomplete: () => true, isChatInputCommand: () => false });
  await h.onInteraction(ac);
  assert.deepEqual(ac.responded, [{ name: 'GalaxiaxD · 2 throws', value: 'GalaxiaxD' }, { name: 'Galaxy · 1 throw', value: 'Galaxy' }]);
});

test('unopened links are forgotten after two hours; bots and chatter are ignored', async () => {
  const { h, tick } = setup();
  await h.onMessage(fakeMessage('https://www.duelingbook.com/replay?id=77'));
  tick(2 * 60 * 60 * 1000 + 1);
  assert.equal(await h.deliver(replay(77), 1), 'stored');
  const fromBot = fakeMessage('https://www.duelingbook.com/replay?id=1', { bot: true });
  await h.onMessage(fromBot);
  assert.equal(fromBot.replies.length, 0);
});

// ---------------------------------------------------------------- connection logic (createBot)

function fakeDiscord(script) {
  // script(clientIndex, client) → 'ready' | 'fail' | 'invalid' | 'disallowed' | 'pending'
  const D = require('discord.js');
  const made = [];
  class Client extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; this.destroyed = false; this.index = made.length; made.push(this); this.guilds = { cache: new Map() }; }
    async destroy() { this.destroyed = true; }
    login() {
      const what = script(this.index, this);
      if (what === 'ready') {
        setImmediate(() => this.emit(D.Events.ClientReady, { user: { tag: 'Bot#0001' }, guilds: { cache: new Map() }, application: { fetch: async () => ({ owner: { id: OWNER, username: 'owner' } }) } }));
        return Promise.resolve();
      }
      if (what === 'invalid') return Promise.reject(Object.assign(new Error('An invalid token was provided.'), { code: 'TokenInvalid' }));
      if (what === 'disallowed') { // discord.js: ShardDisconnect 4014 first, then login rejects with a plain Error
        setImmediate(() => this.emit(D.Events.ShardDisconnect, { code: 4014 }, 0));
        return new Promise((_, rej) => setTimeout(() => rej(new Error('Used disallowed intents')), 5));
      }
      if (what === 'fail') return Promise.reject(new Error('getaddrinfo ENOTFOUND discord.com'));
      return new Promise(() => {});
    }
  }
  return { fake: { ...D, Client }, made };
}
const waitFor = async (fn, ms = 2000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); } };
const store0 = { get() {}, set() {}, rows: () => [], search: () => [], resolve() {} };

test('a failed first login is retried instead of leaving the bot dead', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { fake, made } = fakeDiscord((n) => (n === 0 ? 'fail' : 'ready'));
  const logs = [];
  const bot = createBot({ token: 'x', store: store0, log: (m) => logs.push(m), discord: fake });
  bot.start();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(bot.status().status, 'reconnecting');
  t.mock.timers.tick(5000);
  t.mock.timers.reset();
  await waitFor(() => bot.status().status === 'ready');
  assert.equal(made.length, 2);
  assert.match(logs.join('\n'), /couldn't connect .* retrying in 5s/);
  await bot.stop();
});

test('Message Content Intent off: exactly one fallback client, no false failure', async () => {
  const { fake, made } = fakeDiscord((n) => (n === 0 ? 'disallowed' : 'ready'));
  const logs = [];
  const bot = createBot({ token: 'x', store: store0, log: (m) => logs.push(m), discord: fake });
  bot.start();
  await waitFor(() => bot.status().status === 'ready');
  await new Promise((r) => setTimeout(r, 30)); // let the superseded client's login rejection land
  assert.equal(made.length, 2, 'not three');
  assert.equal(bot.status().status, 'ready');
  assert.equal(bot.status().messageContent, false);
  assert.ok(!logs.some((l) => /couldn't connect|failed to log in/.test(l)), logs.join(' | '));
  assert.equal(made[1].opts.intents.length, 1, 'fallback asks only for Guilds');
  await bot.stop();
});

test('a rejected token stops retrying and says so', async () => {
  const { fake, made } = fakeDiscord(() => 'invalid');
  const bot = createBot({ token: 'x', store: store0, log: () => {}, discord: fake });
  bot.start();
  await waitFor(() => bot.status().status === 'invalid-token');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(made.length, 1);
  await bot.stop();
});

test('before it connects, deliveries report the bot is offline', async () => {
  const { fake } = fakeDiscord(() => 'pending');
  const bot = createBot({ token: 'x', store: store0, log: () => {}, discord: fake });
  assert.equal(await bot.deliver(replay(1), 1), 'bot-offline');
  await bot.stop();
});
