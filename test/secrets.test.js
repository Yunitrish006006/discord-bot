import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getDiscordToken,
  getMinecraftApiKey,
  getMinecraftApiKeys,
} from '../src/config/secrets.js';
import { authenticateMinecraft } from '../src/middleware/auth.js';
import { processDeletionMessage } from '../src/queues/message-deletions.js';
import { sendDiscordMessage } from '../src/services/discord-messages.js';

test('canonical secret names take precedence and legacy names remain compatible', () => {
  assert.equal(
    getDiscordToken({
      DISCORD_TOKEN: ' canonical ',
      DISCORD_BOT_TOKEN: 'legacy',
    }),
    'canonical'
  );
  assert.equal(
    getDiscordToken({ DISCORD_TOKEN: ' ', DISCORD_BOT_TOKEN: ' legacy ' }),
    'legacy'
  );
  assert.equal(
    getMinecraftApiKey({ MC_API_KEY: ' legacy-api-key ' }),
    'legacy-api-key'
  );
  assert.deepEqual(
    getMinecraftApiKeys({
      MINECRAFT_API_KEY: 'canonical-api-key',
      MC_API_KEY: 'legacy-api-key',
    }),
    ['canonical-api-key', 'legacy-api-key']
  );
  assert.equal(getMinecraftApiKey({}), '');
});

test('Minecraft authentication accepts the deployed MC_API_KEY alias', () => {
  const authorized = authenticateMinecraft(
    new Request('https://worker.example/api/mc/chat', {
      headers: { 'X-API-Key': 'legacy-api-key' },
    }),
    { MC_API_KEY: ' legacy-api-key ' }
  );
  assert.equal(authorized, null);

  const legacyDuringRotation = authenticateMinecraft(
    new Request('https://worker.example/api/mc/chat', {
      headers: { 'X-API-Key': 'legacy-api-key' },
    }),
    {
      MINECRAFT_API_KEY: 'new-api-key',
      MC_API_KEY: 'legacy-api-key',
    }
  );
  assert.equal(legacyDuringRotation, null);

  const missingConfiguration = authenticateMinecraft(
    new Request('https://worker.example/api/mc/chat', {
      headers: { 'X-API-Key': 'anything' },
    }),
    {}
  );
  assert.equal(missingConfiguration.status, 401);
});

test('Discord producer accepts the deployed DISCORD_BOT_TOKEN alias', async () => {
  let authorization;
  const result = await sendDiscordMessage({
    channelId: '101',
    content: 'permanent',
    env: { DISCORD_BOT_TOKEN: ' legacy-token ' },
    fetchImpl: async (_url, init) => {
      authorization = init.headers.Authorization;
      return new Response(null, { status: 204 });
    },
  });

  assert.equal(authorization, 'Bot legacy-token');
  assert.deepEqual(result, { sent: true, deletionScheduled: false });
});

test('Discord deletion consumer accepts the deployed DISCORD_BOT_TOKEN alias', async () => {
  const events = [];
  let authorization;
  await processDeletionMessage(
    {
      body: { channel_id: '101', message_id: '9001' },
      attempts: 1,
      ack() {
        events.push('ack');
      },
      retry() {
        events.push('retry');
      },
    },
    { DISCORD_BOT_TOKEN: ' legacy-token ' },
    {
      fetchImpl: async (_url, init) => {
        authorization = init.headers.Authorization;
        return new Response(null, { status: 204 });
      },
    }
  );

  assert.equal(authorization, 'Bot legacy-token');
  assert.deepEqual(events, ['ack']);
});
