import { getMinecraftApiKey } from '../config/secrets.js';

export const BIND_CODE_TTL_SECONDS = 10 * 60;
export const BIND_CODE_REISSUE_COOLDOWN_SECONDS = 30;
export const BIND_ATTEMPT_WINDOW_SECONDS = 10 * 60;
export const MAX_BIND_ATTEMPTS_PER_WINDOW = 5;

const BIND_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BIND_CODE_LENGTH = 8;
const MINECRAFT_NAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/;
const MINECRAFT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DISCORD_ID_PATTERN = /^\d{17,20}$/;

export function normalizeMinecraftName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return MINECRAFT_NAME_PATTERN.test(name) ? name : '';
}

export function normalizeMinecraftUuid(value) {
  const uuid = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return MINECRAFT_UUID_PATTERN.test(uuid) ? uuid : '';
}

export function normalizeBindCode(value) {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (code.length !== BIND_CODE_LENGTH) return '';
  for (const character of code) {
    if (!BIND_CODE_ALPHABET.includes(character)) return '';
  }
  return code;
}

export function generateBindCode(fillRandom = (bytes) => crypto.getRandomValues(bytes)) {
  const bytes = new Uint8Array(BIND_CODE_LENGTH);
  fillRandom(bytes);
  let code = '';
  for (const byte of bytes) {
    code += BIND_CODE_ALPHABET[byte & 31];
  }
  return code;
}

export async function hashBindCode(code, secret) {
  const normalizedCode = normalizeBindCode(code);
  const normalizedSecret = typeof secret === 'string' ? secret.trim() : '';
  if (!normalizedCode || !normalizedSecret) {
    throw new Error('Binding code hashing is not configured');
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(normalizedSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const digest = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`totem-discord-binding-v1\0${normalizedCode}`)
  );
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('');
}

export function parseDatabaseTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  const timestamp = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  return Date.parse(timestamp);
}

export async function beginAccountBinding({
  db,
  env,
  discordId,
  discordName,
  minecraftName,
  now = Date.now(),
  fillRandom,
}) {
  const normalizedDiscordId = typeof discordId === 'string' ? discordId.trim() : '';
  const normalizedDiscordName = boundedText(discordName, 80);
  const normalizedMinecraftName = normalizeMinecraftName(minecraftName);
  const secret = getMinecraftApiKey(env);
  if (!DISCORD_ID_PATTERN.test(normalizedDiscordId)
      || !normalizedDiscordName
      || !normalizedMinecraftName) {
    return { status: 'invalid_request' };
  }
  if (!secret) return { status: 'unavailable' };

  const existing = await db.prepare(
    'SELECT id, mc_uuid, mc_name, bind_code, bind_code_at FROM player_bindings WHERE discord_id = ?'
  ).bind(normalizedDiscordId).first();
  if (existing?.mc_uuid) {
    return { status: 'already_bound', minecraftName: existing.mc_name || '' };
  }

  const previousIssuedAt = parseDatabaseTimestamp(existing?.bind_code_at);
  const cooldownMillis = BIND_CODE_REISSUE_COOLDOWN_SECONDS * 1000;
  if (existing?.bind_code && Number.isFinite(previousIssuedAt) && now - previousIssuedAt < cooldownMillis) {
    return {
      status: 'cooldown',
      retryAfterSeconds: Math.max(1, Math.ceil((cooldownMillis - (now - previousIssuedAt)) / 1000)),
    };
  }

  let code = '';
  let codeHash = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    code = generateBindCode(fillRandom);
    codeHash = await hashBindCode(code, secret);
    const collision = await db.prepare(
      'SELECT id FROM player_bindings WHERE bind_code = ? AND discord_id <> ?'
    ).bind(codeHash, normalizedDiscordId).first();
    if (!collision) break;
    code = '';
    codeHash = '';
  }
  if (!codeHash) return { status: 'unavailable' };

  await db.prepare(
    `INSERT INTO player_bindings (discord_id, discord_name, mc_name, bind_code, bind_code_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT (discord_id) DO UPDATE SET
       discord_name = excluded.discord_name,
       mc_name = excluded.mc_name,
       bind_code = excluded.bind_code,
       bind_code_at = excluded.bind_code_at`
  ).bind(
    normalizedDiscordId,
    normalizedDiscordName,
    normalizedMinecraftName,
    codeHash
  ).run();

  return { status: 'created', code, expiresInSeconds: BIND_CODE_TTL_SECONDS };
}

export async function completeAccountBinding({
  db,
  env,
  minecraftUuid,
  minecraftName,
  bindCode,
  now = Date.now(),
}) {
  const uuid = normalizeMinecraftUuid(minecraftUuid);
  const name = normalizeMinecraftName(minecraftName);
  if (!uuid || !name) return { status: 'invalid_request' };

  const secret = getMinecraftApiKey(env);
  if (!secret) return { status: 'unavailable' };

  const attempt = await recordBindingAttempt(db, uuid, now);
  if (!attempt.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: attempt.retryAfterSeconds };
  }

  const code = normalizeBindCode(bindCode);
  if (!code) return { status: 'invalid_or_expired' };
  const codeHash = await hashBindCode(code, secret);
  const binding = await db.prepare(
    'SELECT id, discord_id, discord_name, mc_name, bind_code_at FROM player_bindings WHERE bind_code = ? AND mc_uuid IS NULL'
  ).bind(codeHash).first();
  if (!binding) return { status: 'invalid_or_expired' };

  const issuedAt = parseDatabaseTimestamp(binding.bind_code_at);
  if (!Number.isFinite(issuedAt) || now - issuedAt > BIND_CODE_TTL_SECONDS * 1000) {
    await db.prepare(
      'UPDATE player_bindings SET bind_code = NULL, bind_code_at = NULL WHERE id = ? AND bind_code = ?'
    ).bind(binding.id, codeHash).run();
    return { status: 'invalid_or_expired' };
  }

  if (normalizeMinecraftName(binding.mc_name).toLowerCase() !== name.toLowerCase()) {
    return { status: 'minecraft_name_mismatch' };
  }

  const existingMinecraftBinding = await db.prepare(
    'SELECT id, discord_name FROM player_bindings WHERE mc_uuid = ?'
  ).bind(uuid).first();
  if (existingMinecraftBinding && existingMinecraftBinding.id !== binding.id) {
    return { status: 'minecraft_already_bound' };
  }

  try {
    const update = await db.prepare(
      `UPDATE player_bindings
       SET mc_uuid = ?, mc_name = ?, bind_code = NULL, bind_code_at = NULL, bound_at = datetime('now')
       WHERE id = ? AND bind_code = ? AND mc_uuid IS NULL
         AND bind_code_at >= datetime('now', '-10 minutes')`
    ).bind(uuid, name, binding.id, codeHash).run();
    const changes = update?.meta?.changes ?? update?.changes ?? 0;
    if (changes !== 1) return { status: 'invalid_or_expired' };
  } catch (error) {
    if (String(error?.message || error).toLowerCase().includes('unique')) {
      return { status: 'minecraft_already_bound' };
    }
    throw error;
  }

  await clearBindingAttemptsBestEffort(db, uuid);
  return {
    status: 'bound',
    discordId: binding.discord_id,
    discordName: binding.discord_name,
    minecraftUuid: uuid,
    minecraftName: name,
  };
}

export async function unlinkDiscordAccount({ db, discordId }) {
  const normalizedDiscordId = typeof discordId === 'string' ? discordId.trim() : '';
  if (!DISCORD_ID_PATTERN.test(normalizedDiscordId)) return { status: 'invalid_request' };
  const existing = await db.prepare(
    'SELECT mc_uuid, mc_name FROM player_bindings WHERE discord_id = ?'
  ).bind(normalizedDiscordId).first();
  if (!existing) return { status: 'not_linked' };
  await db.prepare('DELETE FROM player_bindings WHERE discord_id = ?').bind(normalizedDiscordId).run();
  if (existing.mc_uuid) await clearBindingAttemptsBestEffort(db, existing.mc_uuid);
  return existing.mc_uuid
    ? { status: 'unlinked', minecraftName: existing.mc_name || '' }
    : { status: 'cancelled' };
}

export async function unlinkMinecraftAccount({ db, minecraftUuid }) {
  const uuid = normalizeMinecraftUuid(minecraftUuid);
  if (!uuid) return { status: 'invalid_request' };
  const existing = await db.prepare(
    'SELECT discord_name, mc_name FROM player_bindings WHERE mc_uuid = ?'
  ).bind(uuid).first();
  if (!existing) return { status: 'not_linked' };
  await db.prepare('DELETE FROM player_bindings WHERE mc_uuid = ?').bind(uuid).run();
  await clearBindingAttemptsBestEffort(db, uuid);
  return { status: 'unlinked', discordName: existing.discord_name || '' };
}

async function recordBindingAttempt(db, uuid, now) {
  const windowMillis = BIND_ATTEMPT_WINDOW_SECONDS * 1000;
  const cutoff = now - windowMillis;
  const row = await db.prepare(
    `INSERT INTO binding_attempts (mc_uuid, window_started_at, attempt_count)
     VALUES (?, ?, 1)
     ON CONFLICT (mc_uuid) DO UPDATE SET
       attempt_count = CASE
         WHEN binding_attempts.window_started_at <= ? THEN 1
         ELSE binding_attempts.attempt_count + 1
       END,
       window_started_at = CASE
         WHEN binding_attempts.window_started_at <= ? THEN excluded.window_started_at
         ELSE binding_attempts.window_started_at
       END
     RETURNING window_started_at, attempt_count`
  ).bind(uuid, now, cutoff, cutoff).first();
  const count = Number(row?.attempt_count || 1);
  const windowStartedAt = Number(row?.window_started_at || now);
  return {
    allowed: count <= MAX_BIND_ATTEMPTS_PER_WINDOW,
    retryAfterSeconds: Math.max(1, Math.ceil((windowStartedAt + windowMillis - now) / 1000)),
  };
}

async function clearBindingAttempts(db, uuid) {
  await db.prepare('DELETE FROM binding_attempts WHERE mc_uuid = ?').bind(uuid).run();
}

async function clearBindingAttemptsBestEffort(db, uuid) {
  try {
    await clearBindingAttempts(db, uuid);
  } catch (_error) {
    // The account mutation already committed. Never turn that success into a misleading 500.
    console.warn('Failed to clear account-binding rate-limit state after a committed mutation');
  }
}

function boundedText(value, maximumLength) {
  const text = typeof value === 'string'
    ? value
      .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    : '';
  return text ? text.slice(0, maximumLength) : '';
}
