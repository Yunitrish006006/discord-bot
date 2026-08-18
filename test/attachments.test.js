import assert from 'node:assert/strict';
import test from 'node:test';

import { postAttachments } from '../src/handlers/minecraft.js';
import {
  sendDiscordAttachmentMessage,
  validateDiscordAttachments,
} from '../src/services/discord-messages.js';

function database() {
  return {
    prepare() {
      return { async all() { return { results: [] }; } };
    },
  };
}

test('attachment messages use Discord multipart fields without overriding content-type', async () => {
  const file = new File([new Uint8Array([1, 2, 3])], 'screen.png', { type: 'image/png' });
  const result = await sendDiscordAttachmentMessage({
    channelId: '101',
    content: 'screenshots',
    files: [file],
    env: { DISCORD_TOKEN: 'token' },
    fetchImpl: async (url, init) => {
      assert.match(url, /\/channels\/101\/messages$/);
      assert.equal(init.headers.Authorization, 'Bot token');
      assert.equal(init.headers['Content-Type'], undefined);
      assert.equal(init.body.get('files[0]').name, 'screen.png');
      assert.deepEqual(JSON.parse(init.body.get('payload_json')).attachments, [
        { id: 0, filename: 'screen.png' },
      ]);
      return Response.json({
        id: '9001',
        channel_id: '101',
        attachments: [{ id: '1' }],
      });
    },
  });
  assert.deepEqual(result, {
    sent: true,
    channelId: '101',
    messageId: '9001',
    attachmentCount: 1,
  });
});

test('attachment endpoint uses requested channels and reports uploaded counts', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (_url, init) => Response.json({
    id: '9002',
    channel_id: '101',
    attachments: [{ filename: init.body.get('files[0]').name }],
  });

  const form = new FormData();
  form.append('content', 'Totem manual');
  form.append('channels', JSON.stringify(['101']));
  form.append('files', new File(['png'], 'manual.png', { type: 'image/png' }));
  const response = await postAttachments(new Request(
    'https://worker.example/api/mc/attachments',
    { method: 'POST', body: form }
  ), { DB: database(), DISCORD_TOKEN: 'token' });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.sent, 1);
  assert.equal(body.data.messages[0].attachmentCount, 1);
});

test('attachment validation rejects empty and oversized batches', () => {
  assert.throws(() => validateDiscordAttachments([]), /required/);
  const files = Array.from({ length: 11 }, (_, index) =>
    new File(['x'], `${index}.png`, { type: 'image/png' })
  );
  assert.throws(() => validateDiscordAttachments(files), /at most 10/);
});
