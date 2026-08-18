import assert from 'node:assert/strict';
import test from 'node:test';

import { postChat, postServerStatus } from '../src/handlers/minecraft.js';
import {
  normalizeDeletionDelaySeconds,
  resolveDiscordChannelIds,
  sendDiscordMessages,
} from '../src/services/discord-messages.js';

function createDatabase(syncChannels = []) {
  return {
    prepare(sql) {
      return {
        bind() {
          return {
            async run() {},
          };
        },
        async all() {
          assert.match(sql, /sync_channels/);
          return {
            results: syncChannels.map((channel_id) => ({ channel_id })),
          };
        },
      };
    },
    async batch() {},
  };
}

function createQueue() {
  const calls = [];
  return {
    calls,
    async send(...args) {
      calls.push(args);
    },
  };
}

test('Worker validates module-owned deletion instructions without inspecting event types', () => {
  assert.equal(normalizeDeletionDelaySeconds(600), 600);
  assert.equal(normalizeDeletionDelaySeconds(1), 1);
  assert.equal(normalizeDeletionDelaySeconds(0), 0);
  assert.equal(normalizeDeletionDelaySeconds(-1), 0);
  assert.equal(normalizeDeletionDelaySeconds(600.5), 0);
  assert.equal(normalizeDeletionDelaySeconds('600'), 0);
  assert.equal(normalizeDeletionDelaySeconds(12 * 60 * 60 + 1), 0);
});

test('requested channel IDs are validated, deduplicated, and preferred', async () => {
  const env = {
    DB: createDatabase(['333']),
    DISCORD_CHANNEL_ID: '444',
  };

  const channelIds = await resolveDiscordChannelIds(
    { channels: [' 111 ', '111', 'bad/path', 222] },
    env
  );

  assert.deepEqual(channelIds, ['111']);
});

test('channel resolution falls back from D1 to the default channel', async () => {
  assert.deepEqual(
    await resolveDiscordChannelIds({}, {
      DB: createDatabase(['222', '222']),
      DISCORD_CHANNEL_ID: '333',
    }),
    ['222']
  );

  assert.deepEqual(
    await resolveDiscordChannelIds({}, {
      DB: createDatabase(),
      DISCORD_CHANNEL_ID: '333',
    }),
    ['333']
  );
});

test('each successfully-created temporary message gets one 600-second deletion job', async () => {
  const queue = createQueue();
  const env = { DISCORD_TOKEN: ' token ', DISCORD_MESSAGE_DELETIONS: queue };
  const responses = [
    Response.json({ id: '9001', channel_id: '101' }),
    new Response('upstream error', { status: 503 }),
  ];

  const result = await sendDiscordMessages({
    channelIds: ['101', '102'],
    content: 'temporary',
    env,
    deleteAfterSeconds: 600,
    fetchImpl: async () => responses.shift(),
  });

  assert.deepEqual(result, { sent: 1, failed: 1, deletionScheduled: 1 });
  assert.deepEqual(queue.calls, [
    [
      { channel_id: '101', message_id: '9001' },
      { delaySeconds: 600 },
    ],
  ]);
});

test('queue failure does not roll back a sent Discord message', async () => {
  const env = {
    DISCORD_TOKEN: 'token',
    DISCORD_MESSAGE_DELETIONS: {
      async send() {
        throw new Error('queue unavailable');
      },
    },
  };

  const result = await sendDiscordMessages({
    channelIds: ['101'],
    content: 'temporary',
    env,
    deleteAfterSeconds: 600,
    fetchImpl: async () => Response.json({ id: '9001', channel_id: '101' }),
  });

  assert.deepEqual(result, { sent: 1, failed: 0, deletionScheduled: 0 });
});

test('module deletion instruction applies independently of the event name', async (t) => {
  const queue = createQueue();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => Response.json({ id: '9001', channel_id: '101' });

  const env = {
    DB: createDatabase(),
    DISCORD_TOKEN: 'token',
    DISCORD_MESSAGE_DELETIONS: queue,
  };
  const response = await postChat(
    new Request('https://worker.example/api/mc/chat', {
      method: 'POST',
      body: JSON.stringify({
        event: 'player_leave',
        username: 'Alex',
        message: 'left',
        channels: ['101'],
        delete_after_seconds: 37,
      }),
    }),
    env
  );

  assert.equal(response.status, 200);
  assert.deepEqual(queue.calls, [[
    { channel_id: '101', message_id: '9001' },
    { delaySeconds: 37 },
  ]]);
  assert.deepEqual((await response.json()).data, {
    sent: 1,
    failed: 0,
    deletionScheduled: 1,
  });
});

test('module-marked chat and server status notifications are temporary', async (t) => {
  const queue = createQueue();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let nextMessageId = 9000;
  globalThis.fetch = async (_url, init) => {
    assert.equal(init.method, 'POST');
    nextMessageId += 1;
    return Response.json({ id: String(nextMessageId), channel_id: '101' });
  };

  const env = {
    DB: createDatabase(),
    DISCORD_TOKEN: 'token',
    DISCORD_MESSAGE_DELETIONS: queue,
  };

  const chatResponse = await postChat(
    new Request('https://worker.example/api/mc/chat', {
      method: 'POST',
      body: JSON.stringify({
        event: 'player_join',
        username: 'Alex',
        message: 'joined',
        channels: ['101'],
        delete_after_seconds: 600,
      }),
    }),
    env
  );
  const statusResponse = await postServerStatus(
    new Request('https://worker.example/api/mc/server/status', {
      method: 'POST',
      body: JSON.stringify({
        status: 'online',
        players_online: 1,
        players_max: 20,
        version: '1.21.11',
        tps: 20,
        channels: ['101'],
        delete_after_seconds: 600,
      }),
    }),
    env
  );

  assert.equal(chatResponse.status, 200);
  assert.equal(statusResponse.status, 200);
  assert.equal(queue.calls.length, 2);
  assert.deepEqual(queue.calls.map((call) => call[1]), [
    { delaySeconds: 600 },
    { delaySeconds: 600 },
  ]);
});

test('notifications without a valid module deletion instruction remain permanent', async (t) => {
  const queue = createQueue();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => new Response(null, { status: 204 });

  const env = {
    DB: createDatabase(),
    DISCORD_TOKEN: 'token',
    DISCORD_MESSAGE_DELETIONS: queue,
  };
  const response = await postChat(
    new Request('https://worker.example/api/mc/chat', {
      method: 'POST',
      body: JSON.stringify({
        event: 'player_join',
        username: 'Alex',
        message: 'joined',
        channels: ['101'],
      }),
    }),
    env
  );

  assert.equal(response.status, 200);
  assert.deepEqual(queue.calls, []);
  assert.deepEqual((await response.json()).data, {
    sent: 1,
    failed: 0,
    deletionScheduled: 0,
  });
});
