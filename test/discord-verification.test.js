import assert from 'node:assert/strict';
import test from 'node:test';

import {
  claimDiscordInteraction,
  isFreshDiscordTimestamp,
  verifyDiscordRequest,
} from '../src/middleware/verify.js';

const INTERACTION_ID = '123456789012345678';
const NOW = 1_700_000_000_000;

test('Discord signature timestamps have a narrow symmetric freshness window', () => {
  assert.equal(isFreshDiscordTimestamp(String(NOW / 1000), NOW), true);
  assert.equal(isFreshDiscordTimestamp(String(NOW / 1000 - 299), NOW), true);
  assert.equal(isFreshDiscordTimestamp(String(NOW / 1000 + 299), NOW), true);
  assert.equal(isFreshDiscordTimestamp(String(NOW / 1000 - 301), NOW), false);
  assert.equal(isFreshDiscordTimestamp('not-a-timestamp', NOW), false);
});

test('verified interaction IDs can be atomically claimed only once', async () => {
  const db = new ReceiptD1();
  assert.equal(await claimDiscordInteraction(db, INTERACTION_ID, NOW), true);
  assert.equal(await claimDiscordInteraction(db, INTERACTION_ID, NOW + 1), false);
});

test('request verification rejects stale signatures and replayed command bodies', async () => {
  const db = new ReceiptD1();
  const verifySignature = async () => true;
  const freshTimestamp = String(NOW / 1000);
  const first = await verifyDiscordRequest(request(freshTimestamp), {
    DB: db,
    DISCORD_PUBLIC_KEY: 'test-public-key',
  }, { now: NOW, verifySignature });
  assert.equal(first.isValid, true);
  assert.equal(first.interaction.id, INTERACTION_ID);

  const replay = await verifyDiscordRequest(request(freshTimestamp), {
    DB: db,
    DISCORD_PUBLIC_KEY: 'test-public-key',
  }, { now: NOW + 1, verifySignature });
  assert.equal(replay.isValid, false);

  let staleSignatureChecked = false;
  const stale = await verifyDiscordRequest(request(String(NOW / 1000 - 301)), {
    DB: new ReceiptD1(),
    DISCORD_PUBLIC_KEY: 'test-public-key',
  }, {
    now: NOW,
    verifySignature: async () => {
      staleSignatureChecked = true;
      return true;
    },
  });
  assert.equal(stale.isValid, false);
  assert.equal(staleSignatureChecked, false);
});

function request(timestamp) {
  return new Request('https://worker.example/', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-ed25519': 'test-signature',
      'x-signature-timestamp': timestamp,
    },
    body: JSON.stringify({ type: 2, id: INTERACTION_ID, data: { name: 'unbind' } }),
  });
}

class ReceiptD1 {
  constructor() {
    this.receipts = new Map();
  }

  prepare(sql) {
    return new ReceiptStatement(this, sql);
  }
}

class ReceiptStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql.replace(/\s+/g, ' ').trim();
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  async run() {
    if (this.sql.startsWith('INSERT OR IGNORE')) {
      const [id, receivedAt] = this.values;
      if (this.db.receipts.has(id)) return { meta: { changes: 0 } };
      this.db.receipts.set(id, receivedAt);
      return { meta: { changes: 1 } };
    }
    if (this.sql.startsWith('DELETE FROM discord_interaction_receipts')) {
      const [cutoff] = this.values;
      let deleted = 0;
      for (const [id, receivedAt] of this.db.receipts) {
        if (receivedAt < cutoff) {
          this.db.receipts.delete(id);
          deleted += 1;
        }
      }
      return { meta: { changes: deleted } };
    }
    throw new Error(`Unsupported SQL: ${this.sql}`);
  }
}
