import assert from 'node:assert/strict';
import test from 'node:test';
import {
  InteractionResponseFlags,
  InteractionType,
} from 'discord-interactions';

import { COMMANDS, CommandNames } from '../src/commands.js';
import { handleDiscordInteraction } from '../src/handlers/discord.js';
import {
  MAX_BIND_ATTEMPTS_PER_WINDOW,
  beginAccountBinding,
  completeAccountBinding,
  generateBindCode,
  hashBindCode,
  normalizeBindCode,
  unlinkDiscordAccount,
  unlinkMinecraftAccount,
} from '../src/services/account-bindings.js';

const ENV = { MINECRAFT_API_KEY: 'test-minecraft-api-key' };
const DISCORD_ID = '123456789012345678';
const UUID = '64c459dd-48d0-471e-9d70-f21bbb20d7cb';
const OTHER_UUID = '029dc2a8-1fc3-4c8c-954e-7f070ad2023e';

test('Discord command metadata and handlers keep binding data private', async () => {
  const players = COMMANDS.find((command) => command.name === CommandNames.PLAYERS);
  const unbind = COMMANDS.find((command) => command.name === CommandNames.UNBIND);
  assert.equal(players.default_member_permissions, '32');
  assert.ok(unbind);

  const response = await handleDiscordInteraction({
    type: InteractionType.APPLICATION_COMMAND,
    data: { name: CommandNames.PLAYERS },
    member: { permissions: '0', user: { id: DISCORD_ID, username: 'Discord User' } },
  }, {});
  const body = await response.json();
  assert.equal(body.data.flags, InteractionResponseFlags.EPHEMERAL);
  assert.match(body.data.content, /管理伺服器/);
});

test('binding codes use the unambiguous alphabet and are stored only as keyed digests', async () => {
  assert.equal(generateBindCode((bytes) => bytes.set([0, 1, 2, 3, 4, 5, 6, 7])), 'ABCDEFGH');
  assert.equal(normalizeBindCode('abcdefgh'), 'ABCDEFGH');
  assert.equal(normalizeBindCode('ABCDI234'), '');

  const db = new MemoryD1(1_700_000_000_000);
  const result = await begin(db, {
    discordName: 'Discord\n\u202eUser',
    fillRandom: (bytes) => bytes.fill(0),
  });
  assert.equal(result.status, 'created');
  assert.equal(result.code, 'AAAAAAAA');
  assert.equal(db.bindings[0].discord_name, 'Discord User');
  assert.equal(db.bindings[0].bind_code.length, 64);
  assert.notEqual(db.bindings[0].bind_code, result.code);
  assert.equal(db.bindings[0].bind_code, await hashBindCode(result.code, ENV.MINECRAFT_API_KEY));

  const cooldown = await beginAccountBinding({
    db,
    env: ENV,
    discordId: DISCORD_ID,
    discordName: 'Discord User',
    minecraftName: 'PlayerOne',
    now: db.now + 5_000,
  });
  assert.equal(cooldown.status, 'cooldown');
});

test('a valid code atomically binds the authenticated Minecraft identity once', async () => {
  const db = new MemoryD1(1_700_000_000_000);
  const pending = await begin(db);
  const result = await completeAccountBinding({
    db,
    env: ENV,
    minecraftUuid: UUID,
    minecraftName: 'PlayerOne',
    bindCode: pending.code,
    now: db.now + 1_000,
  });

  assert.deepEqual(result, {
    status: 'bound',
    discordId: DISCORD_ID,
    discordName: 'Discord User',
    minecraftUuid: UUID,
    minecraftName: 'PlayerOne',
  });
  assert.equal(db.bindings[0].bind_code, null);
  assert.equal(db.bindings[0].mc_uuid, UUID);

  const replay = await completeAccountBinding({
    db,
    env: ENV,
    minecraftUuid: OTHER_UUID,
    minecraftName: 'PlayerOne',
    bindCode: pending.code,
    now: db.now + 2_000,
  });
  assert.equal(replay.status, 'invalid_or_expired');
  assert.equal(db.bindings[0].mc_uuid, UUID);
});

test('binding rejects the wrong Minecraft account and expired codes', async () => {
  const mismatchDb = new MemoryD1(1_700_000_000_000);
  const mismatchPending = await begin(mismatchDb);
  const mismatch = await completeAccountBinding({
    db: mismatchDb,
    env: ENV,
    minecraftUuid: UUID,
    minecraftName: 'OtherPlayer',
    bindCode: mismatchPending.code,
    now: mismatchDb.now + 1_000,
  });
  assert.equal(mismatch.status, 'minecraft_name_mismatch');
  assert.equal(mismatchDb.bindings[0].mc_uuid, null);

  const expiredDb = new MemoryD1(1_700_000_000_000);
  const expiredPending = await begin(expiredDb);
  const expired = await completeAccountBinding({
    db: expiredDb,
    env: ENV,
    minecraftUuid: UUID,
    minecraftName: 'PlayerOne',
    bindCode: expiredPending.code,
    now: expiredDb.now + (10 * 60 + 1) * 1_000,
  });
  assert.equal(expired.status, 'invalid_or_expired');
  assert.equal(expiredDb.bindings[0].bind_code, null);
});

test('verification attempts are rate limited per server-authoritative UUID', async () => {
  const db = new MemoryD1(1_700_000_000_000);
  for (let attempt = 1; attempt <= MAX_BIND_ATTEMPTS_PER_WINDOW; attempt += 1) {
    const result = await completeAccountBinding({
      db,
      env: ENV,
      minecraftUuid: UUID,
      minecraftName: 'PlayerOne',
      bindCode: 'ABCDEFGH',
      now: db.now + attempt,
    });
    assert.equal(result.status, 'invalid_or_expired');
  }
  const limited = await completeAccountBinding({
    db,
    env: ENV,
    minecraftUuid: UUID,
    minecraftName: 'PlayerOne',
    bindCode: 'ABCDEFGH',
    now: db.now + 10,
  });
  assert.equal(limited.status, 'rate_limited');
  assert.ok(limited.retryAfterSeconds > 0);
});

test('either authenticated side can unlink only its own one-to-one binding', async () => {
  const discordDb = await boundDatabase();
  const byDiscord = await unlinkDiscordAccount({ db: discordDb, discordId: DISCORD_ID });
  assert.deepEqual(byDiscord, { status: 'unlinked', minecraftName: 'PlayerOne' });
  assert.equal(discordDb.bindings.length, 0);

  const minecraftDb = await boundDatabase();
  const byMinecraft = await unlinkMinecraftAccount({ db: minecraftDb, minecraftUuid: UUID });
  assert.deepEqual(byMinecraft, { status: 'unlinked', discordName: 'Discord User' });
  assert.equal(minecraftDb.bindings.length, 0);

  const pendingDb = new MemoryD1(1_700_000_000_000);
  await begin(pendingDb);
  const pending = await unlinkDiscordAccount({ db: pendingDb, discordId: DISCORD_ID });
  assert.deepEqual(pending, { status: 'cancelled' });
  assert.equal(pendingDb.bindings.length, 0);
});

test('cleanup failures never disguise an already committed binding mutation', async () => {
  const db = new MemoryD1(1_700_000_000_000);
  const pending = await begin(db);
  db.failAttemptCleanup = true;
  const result = await completeAccountBinding({
    db,
    env: ENV,
    minecraftUuid: UUID,
    minecraftName: 'PlayerOne',
    bindCode: pending.code,
    now: db.now + 1_000,
  });
  assert.equal(result.status, 'bound');
  assert.equal(db.bindings[0].mc_uuid, UUID);

  const unlink = await unlinkMinecraftAccount({ db, minecraftUuid: UUID });
  assert.equal(unlink.status, 'unlinked');
  assert.equal(db.bindings.length, 0);
});

async function begin(db, overrides = {}) {
  return beginAccountBinding({
    db,
    env: ENV,
    discordId: DISCORD_ID,
    discordName: 'Discord User',
    minecraftName: 'PlayerOne',
    now: db.now,
    fillRandom: (bytes) => bytes.set([1, 2, 3, 4, 5, 6, 7, 8]),
    ...overrides,
  });
}

async function boundDatabase() {
  const db = new MemoryD1(1_700_000_000_000);
  const pending = await begin(db);
  const result = await completeAccountBinding({
    db,
    env: ENV,
    minecraftUuid: UUID,
    minecraftName: 'PlayerOne',
    bindCode: pending.code,
    now: db.now + 1_000,
  });
  assert.equal(result.status, 'bound');
  return db;
}

class MemoryD1 {
  constructor(now) {
    this.now = now;
    this.bindings = [];
    this.attempts = new Map();
    this.nextId = 1;
  }

  prepare(sql) {
    return new MemoryStatement(this, sql);
  }
}

class MemoryStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql.replace(/\s+/g, ' ').trim();
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  async first() {
    const [first, second, third, fourth] = this.values;
    if (this.sql.includes('FROM player_bindings WHERE discord_id = ?')
        && !this.sql.includes('mc_uuid IS NOT NULL')) {
      return clone(this.db.bindings.find((row) => row.discord_id === first));
    }
    if (this.sql.includes('WHERE bind_code = ? AND discord_id <> ?')) {
      return clone(this.db.bindings.find((row) => row.bind_code === first && row.discord_id !== second));
    }
    if (this.sql.startsWith('INSERT INTO binding_attempts')) {
      const existing = this.db.attempts.get(first);
      const row = !existing || existing.window_started_at <= third
        ? { window_started_at: second, attempt_count: 1 }
        : { ...existing, attempt_count: existing.attempt_count + 1 };
      this.db.attempts.set(first, row);
      return clone(row);
    }
    if (this.sql.includes('WHERE bind_code = ? AND mc_uuid IS NULL')) {
      return clone(this.db.bindings.find((row) => row.bind_code === first && row.mc_uuid == null));
    }
    if (this.sql.includes('SELECT id, discord_name FROM player_bindings WHERE mc_uuid = ?')) {
      return clone(this.db.bindings.find((row) => row.mc_uuid === first));
    }
    if (this.sql.includes('WHERE discord_id = ? AND mc_uuid IS NOT NULL')) {
      return clone(this.db.bindings.find((row) => row.discord_id === first && row.mc_uuid != null));
    }
    if (this.sql.includes('SELECT discord_name, mc_name FROM player_bindings WHERE mc_uuid = ?')) {
      return clone(this.db.bindings.find((row) => row.mc_uuid === first));
    }
    throw new Error(`Unsupported first SQL: ${this.sql} :: ${[first, second, third, fourth].join(',')}`);
  }

  async run() {
    if (this.sql.startsWith('INSERT INTO player_bindings')) {
      const [discordId, discordName, minecraftName, codeHash] = this.values;
      let row = this.db.bindings.find((binding) => binding.discord_id === discordId);
      if (!row) {
        row = { id: this.db.nextId++, discord_id: discordId, mc_uuid: null, bound_at: null };
        this.db.bindings.push(row);
      }
      Object.assign(row, {
        discord_name: discordName,
        mc_name: minecraftName,
        bind_code: codeHash,
        bind_code_at: sqliteTimestamp(this.db.now),
      });
      return changes(1);
    }
    if (this.sql.startsWith('UPDATE player_bindings SET mc_uuid = ?')) {
      const [uuid, name, id, codeHash] = this.values;
      const duplicate = this.db.bindings.find((row) => row.mc_uuid === uuid && row.id !== id);
      if (duplicate) throw new Error('UNIQUE constraint failed: player_bindings.mc_uuid');
      const row = this.db.bindings.find(
        (binding) => binding.id === id && binding.bind_code === codeHash && binding.mc_uuid == null
      );
      if (!row) return changes(0);
      Object.assign(row, {
        mc_uuid: uuid,
        mc_name: name,
        bind_code: null,
        bind_code_at: null,
        bound_at: sqliteTimestamp(this.db.now),
      });
      return changes(1);
    }
    if (this.sql.startsWith('UPDATE player_bindings SET bind_code = NULL')) {
      const [id, codeHash] = this.values;
      const row = this.db.bindings.find((binding) => binding.id === id && binding.bind_code === codeHash);
      if (!row) return changes(0);
      row.bind_code = null;
      row.bind_code_at = null;
      return changes(1);
    }
    if (this.sql.startsWith('DELETE FROM binding_attempts')) {
      if (this.db.failAttemptCleanup) throw new Error('simulated cleanup failure');
      return changes(this.db.attempts.delete(this.values[0]) ? 1 : 0);
    }
    if (this.sql.startsWith('DELETE FROM player_bindings WHERE discord_id')) {
      return this.deleteBinding((row) => row.discord_id === this.values[0]);
    }
    if (this.sql.startsWith('DELETE FROM player_bindings WHERE mc_uuid')) {
      return this.deleteBinding((row) => row.mc_uuid === this.values[0]);
    }
    throw new Error(`Unsupported run SQL: ${this.sql}`);
  }

  deleteBinding(predicate) {
    const before = this.db.bindings.length;
    this.db.bindings = this.db.bindings.filter((row) => !predicate(row));
    return changes(before - this.db.bindings.length);
  }
}

function sqliteTimestamp(milliseconds) {
  return new Date(milliseconds).toISOString().replace('T', ' ').replace('.000Z', '');
}

function changes(count) {
  return { meta: { changes: count } };
}

function clone(value) {
  return value == null ? null : { ...value };
}
