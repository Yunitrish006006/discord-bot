import { verifyKey as verifyDiscordKey } from 'discord-interactions';

export const DISCORD_REQUEST_MAX_SKEW_SECONDS = 5 * 60;
const DISCORD_INTERACTION_RECEIPT_TTL_SECONDS = 10 * 60;
const DISCORD_SNOWFLAKE_PATTERN = /^\d{17,20}$/;

/**
 * Discord Ed25519 簽名驗證中介層
 * 驗證來自 Discord 的請求是否合法
 */
export async function verifyDiscordRequest(request, env, options = {}) {
  const signature = request.headers.get('x-signature-ed25519');
  const timestamp = request.headers.get('x-signature-timestamp');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const publicKey = typeof env?.DISCORD_PUBLIC_KEY === 'string'
    ? env.DISCORD_PUBLIC_KEY.trim()
    : '';
  if (!signature || !timestamp || !publicKey || !isFreshDiscordTimestamp(timestamp, now)) {
    return { isValid: false };
  }

  try {
    const body = await request.text();
    const verifySignature = options.verifySignature || verifyDiscordKey;
    const isValid = await verifySignature(body, signature, timestamp, publicKey);
    if (!isValid) return { isValid: false };

    const interaction = JSON.parse(body);
    // Discord's endpoint-validation PING may omit an interaction snowflake. All real
    // commands/components must be claimed exactly once before handlers can mutate state.
    if (interaction?.type !== 1
        && !(await claimDiscordInteraction(env.DB, interaction?.id, now))) {
      return { isValid: false };
    }
    return { interaction, isValid: true };
  } catch (_error) {
    return { isValid: false };
  }
}

export function isFreshDiscordTimestamp(value, now = Date.now()) {
  if (typeof value !== 'string' || !/^\d{1,13}$/.test(value)) return false;
  const timestampMillis = Number(value) * 1000;
  return Number.isFinite(timestampMillis)
    && Math.abs(now - timestampMillis) <= DISCORD_REQUEST_MAX_SKEW_SECONDS * 1000;
}

export async function claimDiscordInteraction(db, interactionId, now = Date.now()) {
  if (!db || !DISCORD_SNOWFLAKE_PATTERN.test(String(interactionId || ''))) return false;
  const result = await db.prepare(
    `INSERT OR IGNORE INTO discord_interaction_receipts (interaction_id, received_at)
     VALUES (?, ?)`
  ).bind(String(interactionId), now).run();
  const changes = result?.meta?.changes ?? result?.changes ?? 0;
  if (changes !== 1) return false;

  try {
    const cutoff = now - DISCORD_INTERACTION_RECEIPT_TTL_SECONDS * 1000;
    await db.prepare(
      'DELETE FROM discord_interaction_receipts WHERE received_at < ?'
    ).bind(cutoff).run();
  } catch (_error) {
    console.warn('Failed to prune expired Discord interaction receipts');
  }
  return true;
}
