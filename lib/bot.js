'use strict';

// Discord bot for the RPS book. Owner-only: it answers the Discord account that owns the bot
// application (or its team), and nobody else — the book includes your own tendencies.
//   paste a replay link     → reply with an "Open replay" button; when you open it, the reply turns
//                              into the throw-by-throw breakdown ("1st throw — X: Rock · Y: Paper …")
//   /rps user name:<name>   → that player's stats (ephemeral: only you see it)
//   /rps replay url:<link>  → same as pasting, for when the bot can't read the channel
//   /rps log                → also post replays you open directly in this channel (again: off)
//
// The bot never fetches a replay: each one needs a Cloudflare check that only a real browser
// passes. Your browser hands the rounds to the local service, which calls deliver().
//
// createHandlers() is everything but the network (tested with plain objects);
// createBot() wires it to discord.js (injectable for tests).

const rps = require('./rps');
const { formatFromCode } = require('./presence');

const PENDING_TTL_MS = 2 * 60 * 60 * 1000;      // forget an unopened link after two hours
const MAX_LINKS_PER_MESSAGE = 5;                // Discord allows five buttons per row
const INTERACTION_EDIT_MS = 14 * 60 * 1000;     // interaction tokens die at 15 minutes
const NO_MENTIONS = { parse: [] };              // nothing the bot writes may ping anyone
const BUDGET = 1900;

function formatName(code) {
  const f = formatFromCode(code);
  return f ? `${f.name}${f.rated ? ' (Rated)' : ''}` : undefined;
}

function createHandlers(ctx) {
  const { store, log = () => {}, embed, linkButtons, sendToChannel, now = () => Date.now(),
    isOwner = () => false, canSee = () => true, canPost = () => true } = ctx;
  const pending = new Map(); // duelId → Set of replies tracking it (the same link can be pasted twice)

  function sweep() {
    const t = now();
    for (const [id, set] of pending) {
      for (const r of set) if (t - r.at > PENDING_TTL_MS) set.delete(r);
      if (!set.size) pending.delete(id);
    }
  }

  function render(reply) {
    const items = [...reply.items.values()];
    const each = Math.floor(BUDGET / items.length) - 4;
    const parts = items.map((it) => (it.done
      ? rps.formatRounds(it.done.result, { url: it.url, added: it.done.added, formatName: it.done.fmt, maxLength: each })
      : `⏳ Open [this replay](${it.url}) and I'll record its rock-paper-scissors.`));
    const waiting = items.filter((it) => !it.done);
    let content = parts.join('\n\n');
    if (reply.note && waiting.length) content += `\n${reply.note}`;
    return { content: content.slice(0, 2000), components: waiting.length ? linkButtons(waiting.map((it) => it.url)) : [], allowedMentions: NO_MENTIONS };
  }

  async function track(links, send, { note } = {}) {
    sweep();
    const reply = { items: new Map(links.slice(0, MAX_LINKS_PER_MESSAGE).map((l) => [l.duelId, { url: l.url }])), at: now(), note, edit: null };
    reply.edit = await send(render(reply));
    for (const id of reply.items.keys()) {
      if (!pending.has(id)) pending.set(id, new Set());
      pending.get(id).add(reply);
    }
    return reply;
  }

  // Called by the service when a replay's rounds arrive from the browser.
  async function deliver(result, added) {
    if (!result) return 'ignored';
    sweep();
    const fmt = formatName(result.format);
    const replies = pending.get(result.duelId);
    let shown = 0;
    if (replies) {
      for (const reply of [...replies]) {
        const it = reply.items.get(result.duelId);
        it.done = { result, added, fmt };
        try { await reply.edit(render(reply)); shown++; replies.delete(reply); }
        catch (e) { delete it.done; log(`could not update a reply: ${e.message}`); } // keep it: a re-open retries
      }
      if (!replies.size) pending.delete(result.duelId);
      if (shown) return 'replied';
    }
    const where = store.get('log');
    if (where && where.channelId && sendToChannel && result.rounds.length) {
      try {
        await sendToChannel(where.channelId, { content: rps.formatRounds(result, { added, formatName: fmt, maxLength: BUDGET }), allowedMentions: NO_MENTIONS });
        return 'logged';
      } catch (e) { log(`could not post to the log channel: ${e.message}`); }
    }
    return replies ? 'failed' : 'stored';
  }

  async function onMessage(message) {
    if (!message || (message.author && message.author.bot)) return;
    if (!isOwner(message.author && message.author.id)) return; // strangers' links never reach the book's replies
    const links = rps.parseReplayUrls(message.content);
    if (!links.length) return;
    await track(links, async (payload) => {
      const msg = await message.reply({ ...payload, allowedMentions: { ...NO_MENTIONS, repliedUser: false } });
      return (p) => msg.edit(p);
    });
  }

  async function onInteraction(i) {
    if (i.commandName !== 'rps') return undefined;
    const owner = isOwner(i.user && i.user.id);

    if (i.isAutocomplete && i.isAutocomplete()) {
      if (!owner) return i.respond([]);
      const choices = store.search(i.options.getFocused(), 25).map((p) => ({ name: `${p.name} · ${p.n} throw${p.n > 1 ? 's' : ''}`.slice(0, 100), value: p.name.slice(0, 100) }));
      return i.respond(choices);
    }
    if (!(i.isChatInputCommand && i.isChatInputCommand())) return undefined;
    if (!owner) return i.reply({ content: 'This bot only answers its owner.', flags: ctx.ephemeral, allowedMentions: NO_MENTIONS });

    const sub = i.options.getSubcommand();
    if (sub === 'user') {
      const asked = i.options.getString('name', true);
      const name = store.resolve(asked);
      if (!name) return i.reply({ content: `Never seen **${rps.md(asked)}** throw. Paste one of their replays and open it, and I'll start counting.`, flags: ctx.ephemeral, allowedMentions: NO_MENTIONS });
      const rows = store.rows();
      const card = rps.statsCard(rps.stats(rows, name), rps.overall(rows, store.get('me')));
      return i.reply({ embeds: [embed(card)], flags: ctx.ephemeral, allowedMentions: NO_MENTIONS });
    }
    if (sub === 'replay') {
      const links = rps.parseReplayUrls(i.options.getString('url', true));
      if (!links.length) return i.reply({ content: "That isn't a DuelingBook replay link (it looks like `duelingbook.com/replay?id=…`).", flags: ctx.ephemeral, allowedMentions: NO_MENTIONS });
      // In a channel the bot can't see, only the interaction token can edit — and it lasts 15 minutes.
      const blind = !canSee(i);
      await track(links, async (payload) => {
        await i.reply(payload);
        const msg = blind ? null : await i.fetchReply();
        const born = i.createdTimestamp || now();
        return (p) => (now() - born < INTERACTION_EDIT_MS || !msg ? i.editReply(p) : msg.edit(p));
      }, { note: blind ? "_I can't see this channel, so open it within 15 minutes or the result won't show here._" : undefined });
      return undefined;
    }
    if (sub === 'log') {
      const cur = store.get('log');
      if (cur && cur.channelId === i.channelId) {
        store.set('log', null);
        return i.reply({ content: "Stopped posting replays here. They're still recorded.", flags: ctx.ephemeral, allowedMentions: NO_MENTIONS });
      }
      if (!canPost(i)) return i.reply({ content: "I can't post in this channel. Give me View Channel and Send Messages here, then run it again.", flags: ctx.ephemeral, allowedMentions: NO_MENTIONS });
      store.set('log', { guildId: i.guildId || null, channelId: i.channelId });
      return i.reply({ content: 'Replays you open without pasting them here will also be posted in this channel.', flags: ctx.ephemeral, allowedMentions: NO_MENTIONS });
    }
    return undefined;
  }

  return { onMessage, onInteraction, deliver, pending };
}

// ---------------------------------------------------------------- discord.js wiring

function commandDefinitions(D) {
  return new D.SlashCommandBuilder()
    .setName('rps')
    .setDescription('Rock-paper-scissors history of DuelingBook players')
    .setDefaultMemberPermissions(D.PermissionFlagsBits.ManageGuild) // hides it from other members; the owner check is the real lock
    .addSubcommand((s) => s.setName('user').setDescription("Look up a player's throws")
      .addStringOption((o) => o.setName('name').setDescription('DuelingBook username').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('replay').setDescription('Record the RPS from a replay link')
      .addStringOption((o) => o.setName('url').setDescription('duelingbook.com/replay?id=…').setRequired(true)))
    .addSubcommand((s) => s.setName('log').setDescription('Also post replays you open directly in this channel (again to turn off)'))
    .toJSON();
}

function createBot({ token, store, log = () => {}, discord }) {
  const D = discord || require('discord.js');
  const state = { status: 'starting', user: null, messageContent: true, guilds: 0, owner: null };
  let client = null;
  let stopped = false;
  let retryTimer = null;
  let backoff = 5000;
  let ownerIds = new Set();

  const P = D.PermissionFlagsBits;
  const handlers = createHandlers({
    store, log,
    ephemeral: D.MessageFlags.Ephemeral,
    isOwner: (id) => !!id && ownerIds.has(id),
    canSee: (i) => !!i.channel && (!i.appPermissions || i.appPermissions.has(P.ViewChannel)),
    canPost: (i) => !!i.channel && (!i.appPermissions || i.appPermissions.has([P.ViewChannel, P.SendMessages])),
    embed: (card) => {
      const e = new D.EmbedBuilder().setColor(0x5865f2).setTitle(card.title).setDescription(card.description);
      if (card.fields.length) e.addFields(card.fields.map((f) => ({ ...f, value: String(f.value).slice(0, 1024) })));
      if (card.footer) e.setFooter({ text: card.footer.slice(0, 2048) });
      return e;
    },
    linkButtons: (urls) => [new D.ActionRowBuilder().addComponents(urls.slice(0, MAX_LINKS_PER_MESSAGE).map((url, j) =>
      new D.ButtonBuilder().setStyle(D.ButtonStyle.Link).setURL(url).setLabel(urls.length > 1 ? `Open replay ${j + 1}` : 'Open replay')))],
    sendToChannel: async (id, payload) => { const ch = await client.channels.fetch(id); return ch.send(payload); },
  });

  async function register(guild) {
    try { await guild.commands.set([commandDefinitions(D)]); }
    catch (e) { log(`could not register /rps in ${guild.name}: ${e.message}`); }
  }

  function scheduleRetry(withMessageContent) {
    if (stopped || retryTimer) return;
    state.status = 'reconnecting';
    retryTimer = setTimeout(() => { retryTimer = null; connect(withMessageContent); }, backoff);
    if (retryTimer.unref) retryTimer.unref();
    backoff = Math.min(backoff * 2, 5 * 60 * 1000);
  }

  function connect(withMessageContent) {
    if (stopped) return;
    state.messageContent = withMessageContent;
    const intents = [D.GatewayIntentBits.Guilds];
    if (withMessageContent) intents.push(D.GatewayIntentBits.GuildMessages, D.GatewayIntentBits.MessageContent);
    const c = new D.Client({ intents });
    client = c;
    const current = () => !stopped && c === client; // a superseded client must never touch state

    c.once(D.Events.ClientReady, async (ready) => {
      if (!current()) return;
      backoff = 5000;
      state.status = 'ready';
      state.user = ready.user.tag;
      state.guilds = ready.guilds.cache.size;
      try {
        const app = await ready.application.fetch();
        const o = app.owner;
        ownerIds = new Set(o && o.members ? [...o.members.keys()] : (o && o.id ? [o.id] : []));
        state.owner = o ? (o.username || o.name || o.id) : null;
      } catch (e) { log(`couldn't look up who owns the bot (${e.message}); it will answer nobody until restarted`); }
      log(`Discord bot ready as ${ready.user.tag} in ${state.guilds} server${state.guilds === 1 ? '' : 's'}, answering ${state.owner || 'nobody'}${withMessageContent ? '' : ' (slash commands only)'}`);
      for (const g of ready.guilds.cache.values()) await register(g);
    });
    c.on(D.Events.GuildCreate, (g) => { if (current()) { state.guilds = c.guilds.cache.size; register(g); } });
    c.on(D.Events.InteractionCreate, (i) => { if (current()) handlers.onInteraction(i).catch((e) => log(`interaction failed: ${e.message}`)); });
    if (withMessageContent) c.on(D.Events.MessageCreate, (m) => { if (current()) handlers.onMessage(m).catch((e) => log(`message handling failed: ${e.message}`)); });

    // Unrecoverable gateway closes: discord.js stops for good, so we decide what happens next.
    c.on(D.Events.ShardDisconnect, (ev) => {
      if (!current()) return;
      const code = ev && ev.code;
      if (code === 4014 && withMessageContent) { // privileged intent switched off in the portal
        log('Message Content Intent is off in the Developer Portal → reconnecting with slash commands only. Turn it on (Bot → Privileged Gateway Intents) to let me read pasted links.');
        c.destroy().catch(() => {});
        connect(false);
      } else if (code === 4004) {
        state.status = 'invalid-token';
        log('Discord rejected the bot token. Run setup-bot.sh again with a fresh one.');
        c.destroy().catch(() => {});
      } else {
        log(`Discord connection closed (${code}); retrying`);
        c.destroy().catch(() => {});
        scheduleRetry(withMessageContent);
      }
    });

    c.login(token).catch((e) => {
      if (!current()) return; // e.g. the 4014 fallback already replaced this client
      c.destroy().catch(() => {});
      if (e && e.code === 'TokenInvalid') {
        state.status = 'invalid-token';
        log('Discord rejected the bot token. Run setup-bot.sh again with a fresh one.');
        return;
      }
      log(`Discord bot couldn't connect (${e && e.message}); retrying in ${Math.round(backoff / 1000)}s`);
      scheduleRetry(withMessageContent);
    });
  }

  return {
    start() { connect(true); },
    async stop() {
      stopped = true;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (client) await client.destroy().catch(() => {});
    },
    deliver: (result, added) => (state.status === 'ready' ? handlers.deliver(result, added) : Promise.resolve('bot-offline')),
    status: () => ({ ...state, pending: handlers.pending.size }),
  };
}

module.exports = { createHandlers, createBot, commandDefinitions, formatName };
