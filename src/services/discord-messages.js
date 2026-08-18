import { getDiscordToken } from '../config/secrets.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const MAX_DELETION_DELAY_SECONDS = 12 * 60 * 60;
export const MAX_DISCORD_ATTACHMENTS = 10;
export const MAX_DISCORD_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export function normalizeDeletionDelaySeconds(value) {
  return Number.isInteger(value) && value > 0 && value <= MAX_DELETION_DELAY_SECONDS
    ? value
    : 0;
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

async function enqueueDeletion(env, channelId, messageId, delaySeconds) {
  if (!env.DISCORD_MESSAGE_DELETIONS?.send) {
    throw new Error('DISCORD_MESSAGE_DELETIONS queue binding is unavailable');
  }

  await env.DISCORD_MESSAGE_DELETIONS.send(
    { channel_id: channelId, message_id: messageId },
    { delaySeconds }
  );
}

export async function sendDiscordMessage({
  channelId,
  content,
  env,
  deleteAfterSeconds = 0,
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

  const deletionDelaySeconds = normalizeDeletionDelaySeconds(deleteAfterSeconds);
  if (deletionDelaySeconds === 0) {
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
    await enqueueDeletion(env, createdChannelId, messageId, deletionDelaySeconds);
    console.log('discord_message_deletion_scheduled', JSON.stringify({
      channel_id: createdChannelId,
      message_id: messageId,
      delay_seconds: deletionDelaySeconds,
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
  deleteAfterSeconds = 0,
  fetchImpl = fetch,
}) {
  const results = await Promise.allSettled(
    channelIds.map((channelId) =>
      sendDiscordMessage({
        channelId,
        content,
        env,
        deleteAfterSeconds,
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

function safeAttachmentName(name, index) {
  const normalized = String(name || `attachment-${index + 1}.png`)
    .replace(/[\\/\r\n\0]/g, '_')
    .slice(0, 120);
  return normalized || `attachment-${index + 1}.png`;
}

export function validateDiscordAttachments(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('At least one attachment is required');
  }
  if (files.length > MAX_DISCORD_ATTACHMENTS) {
    throw new Error(`Discord accepts at most ${MAX_DISCORD_ATTACHMENTS} attachments per message`);
  }
  for (const file of files) {
    if (!file || typeof file.size !== 'number' || file.size <= 0) {
      throw new Error('Attachments must be non-empty files');
    }
    if (file.size > MAX_DISCORD_ATTACHMENT_BYTES) {
      throw new Error('An attachment exceeds the 10 MiB bridge limit');
    }
  }
}

export async function sendDiscordAttachmentMessage({
  channelId,
  content,
  files,
  env,
  fetchImpl = fetch,
}) {
  validateDiscordAttachments(files);
  const token = getDiscordToken(env);
  if (!token) {
    throw new Error('DISCORD_TOKEN is unavailable');
  }

  const attachments = files.map((file, index) => ({
    id: index,
    filename: safeAttachmentName(file.name, index),
  }));
  const form = new FormData();
  form.append('payload_json', JSON.stringify({
    content: String(content || '').slice(0, 2000),
    attachments,
  }));
  files.forEach((file, index) => {
    form.append(`files[${index}]`, file, attachments[index].filename);
  });

  const response = await fetchImpl(
    `${DISCORD_API_BASE}/channels/${channelId}/messages`,
    {
      method: 'POST',
      headers: { Authorization: `Bot ${token}` },
      body: form,
    }
  );
  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Discord attachment message returned HTTP ${response.status}: ${details}`);
  }

  const created = await response.json();
  return {
    sent: true,
    channelId: created.channel_id || channelId,
    messageId: created.id || '',
    attachmentCount: Array.isArray(created.attachments)
      ? created.attachments.length
      : files.length,
  };
}

export async function sendDiscordAttachmentMessages({
  channelIds,
  content,
  files,
  env,
  fetchImpl = fetch,
}) {
  validateDiscordAttachments(files);
  const settled = await Promise.allSettled(channelIds.map((channelId) =>
    sendDiscordAttachmentMessage({ channelId, content, files, env, fetchImpl })
  ));
  const messages = [];
  let failed = 0;
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      messages.push(result.value);
    } else {
      failed += 1;
      console.error(`Failed to upload Discord attachments to channel ${channelIds[index]}:`, result.reason);
    }
  });
  return { sent: messages.length, failed, messages };
}
