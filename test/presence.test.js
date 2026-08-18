import assert from 'node:assert/strict';
import test from 'node:test';
import { DiscordGatewayPresence } from '../src/presence/discord-gateway.js';
import { postPresence } from '../src/handlers/minecraft.js';
import worker from '../src/server.js';

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    this.closed = null;
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  async emit(type, event = {}) {
    await Promise.all((this.listeners.get(type) || []).map((listener) => listener(event)));
  }

  open() {
    this.readyState = 1;
  }

  async message(payload) {
    await this.emit('message', { data: JSON.stringify(payload) });
  }

  send(payload) {
    this.sent.push(JSON.parse(payload));
  }

  close(code, reason) {
    this.readyState = 3;
    this.closed = { code, reason };
    void this.emit('close', { code, reason, wasClean: true });
  }
}

class FakeTimers {
  constructor() {
    this.nextId = 1;
    this.timeouts = new Map();
    this.intervals = new Map();
  }

  setTimeout = (callback, delay) => {
    const id = this.nextId++;
    this.timeouts.set(id, { callback, delay });
    return id;
  };

  clearTimeout = (id) => this.timeouts.delete(id);

  setInterval = (callback, delay) => {
    const id = this.nextId++;
    this.intervals.set(id, { callback, delay });
    return id;
  };

  clearInterval = (id) => this.intervals.delete(id);

  async runNextTimeout() {
    const entry = [...this.timeouts.entries()].sort((a, b) => a[1].delay - b[1].delay)[0];
    assert.ok(entry, 'expected a scheduled timeout');
    this.timeouts.delete(entry[0]);
    await entry[1].callback();
  }

  runIntervals() {
    for (const { callback } of [...this.intervals.values()]) callback();
  }
}

function harness() {
  const sockets = [];
  const timers = new FakeTimers();
  const logs = [];
  let now = Date.parse('2026-08-10T15:00:00.000Z');
  const gateway = new DiscordGatewayPresence({
    token: 'secret-token',
    applicationId: '1471476372223557664',
    activity: 'Minecraft Bridge',
    socketFactory: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    now: () => now,
    random: () => 0,
    setTimeoutFn: timers.setTimeout,
    clearTimeoutFn: timers.clearTimeout,
    setIntervalFn: timers.setInterval,
    clearIntervalFn: timers.clearInterval,
    log: {
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      error: (message) => logs.push(['error', message]),
    },
  });
  return { gateway, sockets, timers, logs, advance: (ms) => { now += ms; } };
}

async function hello(socket, interval = 41_250) {
  socket.open();
  await socket.message({ op: 10, d: { heartbeat_interval: interval } });
}

async function ready(socket, sequence = 7) {
  await socket.message({
    op: 0,
    t: 'READY',
    s: sequence,
    d: {
      session_id: 'session-1',
      resume_gateway_url: 'wss://gateway-resume.discord.gg',
      user: { id: '1471476372223557664', username: 'Adaptor' },
    },
  });
}

test('Gateway identifies with only the Guilds intent and an online activity', async () => {
  const { gateway, sockets, timers } = harness();
  assert.equal(await gateway.ensureConnected(), true);
  assert.equal(sockets.length, 1);
  assert.match(sockets[0].url, /^wss:\/\/gateway\.discord\.gg/);

  await hello(sockets[0]);
  assert.deepEqual(sockets[0].sent[0], {
    op: 2,
    d: {
      token: 'secret-token',
      intents: 1,
      properties: {
        os: 'cloudflare-workers',
        browser: 'totem-discord-bridge',
        device: 'totem-discord-bridge',
      },
      presence: {
        since: null,
        activities: [{ name: 'Minecraft Bridge', type: 3 }],
        status: 'online',
        afk: false,
      },
    },
  });

  await timers.runNextTimeout();
  assert.deepEqual(sockets[0].sent[1], { op: 1, d: null });
});

test('module-owned presence is used for Identify and live Gateway updates', async () => {
  const { gateway, sockets } = harness();
  gateway.setPresenceInstruction({
    status: 'online',
    activity_name: '3/20 人在線',
    activity_type: 0,
  });

  await gateway.ensureConnected();
  await hello(sockets[0]);
  assert.deepEqual(sockets[0].sent[0].d.presence, {
    since: null,
    activities: [{ name: '3/20 人在線', type: 0 }],
    status: 'online',
    afk: false,
  });

  await ready(sockets[0]);
  gateway.setPresenceInstruction({
    status: 'idle',
    activity_name: '伺服器離線',
    activity_type: 0,
  });
  assert.deepEqual(sockets[0].sent.at(-1), {
    op: 3,
    d: {
      since: null,
      activities: [{ name: '伺服器離線', type: 0 }],
      status: 'idle',
      afk: false,
    },
  });
  assert.deepEqual(gateway.status().presence, {
    status: 'idle',
    activity_name: '伺服器離線',
    activity_type: 0,
  });
});

test('presence endpoint forwards the module instruction without deriving player counts', async () => {
  const calls = [];
  const instruction = {
    status: 'online',
    activity_name: '7/20 人在線',
    activity_type: 0,
  };
  const env = {
    ADAPTOR_PRESENCE: {
      idFromName(name) {
        assert.equal(name, 'adaptor-discord-presence-v5');
        return 'presence-id';
      },
      get(id) {
        assert.equal(id, 'presence-id');
        return {
          async fetch(url, init) {
            calls.push({ url, init });
            return Response.json({ ready: true, presence: instruction });
          },
        };
      },
    },
  };

  const response = await postPresence(
    new Request('https://worker.example/api/mc/presence', {
      method: 'POST',
      body: JSON.stringify({ discord_presence: instruction }),
    }),
    env
  );

  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://presence.internal/presence');
  assert.deepEqual(JSON.parse(calls[0].init.body), instruction);
});

test('READY validates the token owner without exposing the token in status', async () => {
  const { gateway, sockets } = harness();
  await gateway.ensureConnected();
  await hello(sockets[0]);
  await ready(sockets[0], 42);

  assert.equal(gateway.status().ready, true);
  assert.equal(gateway.status().applicationId, '1471476372223557664');
  assert.equal(JSON.stringify(gateway.status()).includes('secret-token'), false);

  const bad = harness();
  await bad.gateway.ensureConnected();
  await hello(bad.sockets[0]);
  await bad.sockets[0].message({
    op: 0,
    t: 'READY',
    s: 1,
    d: { session_id: 'wrong', user: { id: '1536391019849977886', username: 'Totem Codex' } },
  });
  assert.equal(bad.gateway.status().fatal, true);
  assert.match(bad.gateway.status().lastError, /expected 1471476372223557664/);
});

test('a missed heartbeat ACK reconnects with the previous session', async () => {
  const { gateway, sockets, timers } = harness();
  await gateway.ensureConnected();
  await hello(sockets[0], 1_000);
  await ready(sockets[0], 11);

  await timers.runNextTimeout();
  assert.deepEqual(sockets[0].sent.at(-1), { op: 1, d: 11 });
  timers.runIntervals();
  assert.match(gateway.status().lastError, /not acknowledged/);

  await timers.runNextTimeout();
  assert.equal(sockets.length, 2);
  await hello(sockets[1], 1_000);
  assert.deepEqual(sockets[1].sent[0], {
    op: 6,
    d: { token: 'secret-token', session_id: 'session-1', seq: 11 },
  });
});

test('heartbeat acknowledgements keep the existing connection healthy', async () => {
  const { gateway, sockets, timers, advance } = harness();
  await gateway.ensureConnected();
  await hello(sockets[0], 1_000);
  await timers.runNextTimeout();
  advance(1_000);
  await sockets[0].message({ op: 11, d: null });
  timers.runIntervals();

  assert.equal(sockets.length, 1);
  assert.equal(gateway.status().connected, true);
  assert.equal(gateway.status().lastHeartbeatAckAt, '2026-08-10T15:00:01.000Z');
});

test('fatal Discord close codes stop automatic reconnect loops', async () => {
  const { gateway, sockets, timers } = harness();
  await gateway.ensureConnected();
  await hello(sockets[0]);
  await sockets[0].emit('close', { code: 4004, reason: 'Authentication failed', wasClean: true });

  assert.equal(gateway.status().fatal, true);
  assert.equal(timers.timeouts.size, 0);
  assert.equal(await gateway.ensureConnected(), false);
});

test('public presence health safely ensures the singleton Durable Object', async () => {
  const calls = [];
  const env = {
    ADAPTOR_PRESENCE: {
      idFromName(name) {
        assert.equal(name, 'adaptor-discord-presence-v5');
        return 'presence-id';
      },
      get(id) {
        assert.equal(id, 'presence-id');
        return {
          fetch(url, init) {
            calls.push({ url, init });
            return Response.json({ connected: true, ready: true });
          },
        };
      },
    },
  };

  const response = await worker.fetch(new Request('https://worker.example/presence/health'), env, {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { connected: true, ready: true });
  assert.deepEqual(calls, [{
    url: 'https://presence.internal/ensure',
    init: { method: 'POST' },
  }]);
});
