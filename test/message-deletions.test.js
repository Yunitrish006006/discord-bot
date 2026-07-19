import assert from 'node:assert/strict';
import test from 'node:test';

import { processDeletionMessage } from '../src/queues/message-deletions.js';

function createMessage(body = { channel_id: '101', message_id: '9001' }, attempts = 1) {
  const events = [];
  return {
    body,
    attempts,
    events,
    ack() {
      events.push({ type: 'ack' });
    },
    retry(options) {
      events.push({ type: 'retry', options });
    },
  };
}

const env = { DISCORD_TOKEN: ' token ' };

for (const status of [204, 404]) {
  test(`Discord HTTP ${status} is terminal success`, async () => {
    const message = createMessage();
    await processDeletionMessage(message, env, {
      fetchImpl: async (_url, init) => {
        assert.equal(init.method, 'DELETE');
        assert.equal(init.headers.Authorization, 'Bot token');
        return new Response(null, { status });
      },
    });
    assert.deepEqual(message.events, [{ type: 'ack' }]);
  });
}

test('Discord HTTP 429 retries using Retry-After', async () => {
  const message = createMessage();
  await processDeletionMessage(message, env, {
    fetchImpl: async () => new Response('{}', {
      status: 429,
      headers: { 'Retry-After': '1.2' },
    }),
  });
  assert.deepEqual(message.events, [
    { type: 'retry', options: { delaySeconds: 2 } },
  ]);
});

test('Discord HTTP 429 falls back to the JSON retry_after value', async () => {
  const message = createMessage();
  await processDeletionMessage(message, env, {
    fetchImpl: async () => Response.json({ retry_after: 2.1 }, { status: 429 }),
  });
  assert.deepEqual(message.events, [
    { type: 'retry', options: { delaySeconds: 3 } },
  ]);
});

test('Discord 5xx and network failures retry with bounded exponential delay', async () => {
  const serverFailure = createMessage(undefined, 3);
  await processDeletionMessage(serverFailure, env, {
    fetchImpl: async () => new Response(null, { status: 503 }),
  });
  assert.deepEqual(serverFailure.events, [
    { type: 'retry', options: { delaySeconds: 8 } },
  ]);

  const networkFailure = createMessage(undefined, 20);
  await processDeletionMessage(networkFailure, env, {
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  assert.deepEqual(networkFailure.events, [
    { type: 'retry', options: { delaySeconds: 256 } },
  ]);
});

test('authentication, permission, and malformed jobs are not retried', async () => {
  for (const status of [400, 401, 403]) {
    const message = createMessage();
    await processDeletionMessage(message, env, {
      fetchImpl: async () => new Response(null, { status }),
    });
    assert.deepEqual(message.events, [{ type: 'ack' }]);
  }

  const malformed = createMessage({ channel_id: '../bad', message_id: '9001' });
  await processDeletionMessage(malformed, env, {
    fetchImpl: async () => {
      assert.fail('malformed jobs must not call Discord');
    },
  });
  assert.deepEqual(malformed.events, [{ type: 'ack' }]);
});

test('a missing bot token is terminal and never exposed to retry loops', async () => {
  const message = createMessage();
  await processDeletionMessage(message, { DISCORD_TOKEN: ' ' }, {
    fetchImpl: async () => assert.fail('missing token must not call Discord'),
  });
  assert.deepEqual(message.events, [{ type: 'ack' }]);
});
