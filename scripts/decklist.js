#!/usr/bin/env node
'use strict';
// Decklist from the replays you've opened (saved by the presence userscript).
//   node scripts/decklist.js <DuelingBook username> [duelId ...]
const fs = require('node:fs');
const path = require('node:path');
const { buildDecklist, formatDecklist } = require('../lib/decklist');

const dir = process.env.DBRPC_DATA_DIR ? path.join(process.env.DBRPC_DATA_DIR, 'replays') : path.join(__dirname, '..', 'data', 'replays');
const [player, ...ids] = process.argv.slice(2);
if (!player) { console.error('usage: node scripts/decklist.js <username> [duelId ...]'); process.exit(2); }
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)) : [];
const pick = ids.length ? files.filter((f) => ids.includes(f.replace('.json', ''))) : files;
const archives = pick.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
console.log(formatDecklist(buildDecklist(archives, player)));
