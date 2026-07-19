import { getDiscordToken } from '../config/secrets.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';

export const DELETION_DELAY_SECONDS = 600;

export const TEMPORARY_EVENT_TYPES = new Set([
  'player_join',
  'player_first_join',
  'death_backpack_created',
  'death_backpack_recovered',
]);

export function isTemporaryEvent(event) {
  return typeof event === 'string' && TEMPORARY_EVENT_TYPES.has(event);
}

function normalizeChannelIds(channelIds) {
  if (!Array.isArray(channelIds)) {
    return [];
  }

  return [
    ...new Set(
      channelIds
        .filter((channelId) => typeof channelId === 'string')
        .map((channelId) => channelId.trim())
        .filter((channelId) => /^\d+$/.test(channelId))
    ),
  ];
}

export async function resolveDiscordChannelIds(body, env) {
  const requestedChannelIds = normalizeChannelIds(body?.channels);
  if (requestedChannelIds.length > 0) {
    return requestedChannelIds;
  }

  try {
    const channels = await env.DB.prepare(
      'SELECT channel_id FROM sync_channels'
    ).all();
    const configuredChannelIds = normalizeChannelIds(
      channels.results.map((channel) => channel.channel_id)
    );
    if (configuredChannelIds.length > 0) {
      return configuredChannelIds;
    }
  } catch (error) {
    console.error('Failed to load Discord sync channels:', error);
  }

  return normalizeChannelIds([env.DISCORD_CHANNEL_ID]);
}

async function enqueueDeletion(env, channelId, messageId) {
  if (!env.DISCORD_MESSAGE_DELETIONS?.send) {
    throw new Error('DISCORD_MESSAGE_DELETIONS queue binding is unavailable');
  }

  await env.DISCORD_MESSAGE_DELETIONS.send(
    { channel_id: channelId, message_id: messageId },
    { delaySeconds: DELETION_DELAY_SECONDS }
  );
}

export async function sendDiscordMessage({
  channelId,
  content,
  env,
  temporary = false,
  fetchImpl = fetch,
}) {
  const token = getDiscordToken(env);
  if (!token) {
    throw new Error('DISCORD_TOKEN is unavailable');
  }

  const response = await fetchImpl(
    `${DISCORD_API_BASE}/channels/${channelId}/messages`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bot ${token}`,
      },
      body: JSON.stringify({ content }),
    }
  );

  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Discord create message returned HTTP ${response.status}: ${details}`);
  }

  if (!temporary) {
    return { sent: true, deletionScheduled: false };
  }

  let createdMessage;
  try {
    createdMessage = await response.json();
  } catch (error) {
    console.error('Discord created a temporary message without a readable response:', error);
    return { sent: true, deletionScheduled: false };
  }

  const messageId = createdMessage?.id;
  const createdChannelId = createdMessage?.channel_id || channelId;
  if (!/^\d+$/.test(messageId || '') || !/^\d+$/.test(createdChannelId || '')) {
    console.error('Discord created a temporary message without valid message identifiers');
    return { sent: true, deletionScheduled: false };
  }

  try {
    await enqueueDeletion(env, createdChannelId, messageId);
    console.log('discord_message_deletion_scheduled', JSON.stringify({
      channel_id: createdChannelId,
      message_id: messageId,
      delay_seconds: DELETION_DELAY_SECONDS,
    }));
    return { sent: true, deletionScheduled: true };
  } catch (error) {
    console.error('Discord message sent but deletion could not be scheduled:', error);
    return { sent: true, deletionScheduled: false };
  }
}

export async function sendDiscordMessages({
  channelIds,
  content,
  env,
  temporary = false,
  fetchImpl = fetch,
}) {
  const results = await Promise.allSettled(
    channelIds.map((channelId) =>
      sendDiscordMessage({
        channelId,
        content,
        env,
        temporary,
        fetchImpl,
      })
    )
  );

  let sent = 0;
  let failed = 0;
  let deletionScheduled = 0;

  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      failed += 1;
      console.error(`Failed to send Discord message to channel ${channelIds[index]}:`, result.reason);
      continue;
    }

    sent += 1;
    deletionScheduled += Number(result.value.deletionScheduled);
  }

  return { sent, failed, deletionScheduled };
}
