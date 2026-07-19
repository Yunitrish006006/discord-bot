import { getDiscordToken } from '../config/secrets.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const MAX_RATE_LIMIT_DELAY_SECONDS = 24 * 60 * 60;
const MAX_TRANSIENT_DELAY_SECONDS = 5 * 60;

function isValidJob(body) {
  return (
    body &&
    typeof body === 'object' &&
    /^\d+$/.test(body.channel_id || '') &&
    /^\d+$/.test(body.message_id || '')
  );
}

function transientRetryDelay(attempts) {
  const normalizedAttempts = Math.max(1, Number(attempts) || 1);
  return Math.min(MAX_TRANSIENT_DELAY_SECONDS, 2 ** Math.min(normalizedAttempts, 8));
}

async function rateLimitRetryDelay(response, attempts) {
  const headerValue = Number.parseFloat(response.headers.get('Retry-After'));
  if (Number.isFinite(headerValue) && headerValue > 0) {
    return Math.min(MAX_RATE_LIMIT_DELAY_SECONDS, Math.max(1, Math.ceil(headerValue)));
  }

  try {
    const body = await response.json();
    const bodyValue = Number.parseFloat(body?.retry_after);
    if (Number.isFinite(bodyValue) && bodyValue > 0) {
      return Math.min(MAX_RATE_LIMIT_DELAY_SECONDS, Math.max(1, Math.ceil(bodyValue)));
    }
  } catch {
    // Fall through to bounded exponential backoff.
  }

  return transientRetryDelay(attempts);
}

export async function processDeletionMessage(
  message,
  env,
  { fetchImpl = fetch } = {}
) {
  if (!isValidJob(message.body)) {
    console.error('Discarding malformed Discord deletion queue message');
    message.ack();
    return;
  }

  const token = getDiscordToken(env);
  if (!token) {
    console.error('Discarding Discord deletion because DISCORD_TOKEN is unavailable');
    message.ack();
    return;
  }

  const { channel_id: channelId, message_id: messageId } = message.body;
  let response;
  try {
    response = await fetchImpl(
      `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bot ${token}` },
      }
    );
  } catch (error) {
    console.error('Discord message deletion request failed:', error);
    message.retry({ delaySeconds: transientRetryDelay(message.attempts) });
    return;
  }

  if (response.status === 204 || response.status === 404) {
    console.log('discord_message_deletion_terminal', JSON.stringify({
      channel_id: channelId,
      message_id: messageId,
      status: response.status,
    }));
    message.ack();
    return;
  }

  if (response.status === 429) {
    const delaySeconds = await rateLimitRetryDelay(response, message.attempts);
    message.retry({ delaySeconds });
    return;
  }

  if (response.status >= 500 && response.status <= 599) {
    message.retry({ delaySeconds: transientRetryDelay(message.attempts) });
    return;
  }

  console.error(`Discarding Discord deletion after terminal HTTP ${response.status}`);
  message.ack();
}

export async function handleMessageDeletionQueue(batch, env) {
  await Promise.all(
    batch.messages.map((message) => processDeletionMessage(message, env))
  );
}
