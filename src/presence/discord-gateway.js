const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const NON_RESUMABLE_CLOSE_CODES = new Set([4004, 4007, 4009, 4010, 4011, 4012, 4013, 4014]);
const ALLOWED_PRESENCE_STATUSES = new Set(['online', 'idle', 'dnd', 'invisible']);
const ALLOWED_ACTIVITY_TYPES = new Set([0, 2, 3, 5]);

function asText(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  throw new Error('Discord Gateway sent an unsupported message type');
}

function safeError(error) {
  return error instanceof Error ? error.message : String(error);
}

export function normalizePresenceInstruction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('discord_presence must be an object');
  }

  const status = typeof value.status === 'string' ? value.status.trim() : '';
  const activityName = typeof value.activity_name === 'string' ? value.activity_name.trim() : '';
  const activityType = value.activity_type;

  if (!ALLOWED_PRESENCE_STATUSES.has(status)) {
    throw new Error('discord_presence.status is invalid');
  }
  if (!activityName || activityName.length > 128) {
    throw new Error('discord_presence.activity_name must contain 1-128 characters');
  }
  if (!Number.isInteger(activityType) || !ALLOWED_ACTIVITY_TYPES.has(activityType)) {
    throw new Error('discord_presence.activity_type is invalid');
  }

  return {
    status,
    activity_name: activityName,
    activity_type: activityType,
  };
}

async function openCloudflareWebSocket(url) {
  const fetchUrl = url.replace(/^wss:/, 'https:');
  const response = await fetch(fetchUrl, { headers: { Upgrade: 'websocket' } });
  const socket = response.webSocket;
  if (!socket) throw new Error(`Discord Gateway rejected WebSocket upgrade with HTTP ${response.status}`);
  return socket;
}

export class DiscordGatewayPresence {
  constructor({
    token,
    applicationId,
    activity = 'Minecraft Bridge',
    socketFactory = openCloudflareWebSocket,
    now = () => Date.now(),
    random = Math.random,
    setTimeoutFn = (callback, delay) => setTimeout(callback, delay),
    clearTimeoutFn = (timer) => clearTimeout(timer),
    setIntervalFn = (callback, delay) => setInterval(callback, delay),
    clearIntervalFn = (timer) => clearInterval(timer),
    log = console,
  }) {
    if (!token?.trim()) throw new Error('Discord Bot token is unavailable');
    if (!/^\d{17,20}$/.test(applicationId)) throw new Error('ADAPTOR_APPLICATION_ID is invalid');

    this.token = token.trim();
    this.applicationId = applicationId;
    this.activity = activity;
    this.presence = {
      status: 'online',
      activity_name: activity,
      activity_type: 3,
    };
    this.socketFactory = socketFactory;
    this.now = now;
    this.random = random;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.log = log;

    this.socket = null;
    this.connecting = false;
    this.socketGeneration = 0;
    this.heartbeatStartTimer = null;
    this.heartbeatInterval = null;
    this.reconnectTimer = null;
    this.sequence = null;
    this.sessionId = null;
    this.resumeGatewayUrl = null;
    this.heartbeatAcknowledged = true;
    this.ready = false;
    this.fatal = false;
    this.reconnectAttempts = 0;
    this.lastReadyAt = null;
    this.lastHeartbeatAckAt = null;
    this.lastSocketOpenAt = null;
    this.lastGatewayMessageAt = null;
    this.lastGatewayOpcode = null;
    this.lastError = null;
  }

  async ensureConnected() {
    if (this.fatal) return false;
    if (this.connecting) return true;
    if (this.socket && [SOCKET_CONNECTING, SOCKET_OPEN].includes(this.socket.readyState)) return true;
    if (this.reconnectTimer !== null) return true;
    await this.connect();
    return true;
  }

  setPresenceInstruction(instruction, { broadcast = true } = {}) {
    this.presence = normalizePresenceInstruction(instruction);
    if (broadcast && this.ready) {
      this.send({ op: 3, d: this.presencePayload() });
    }
    return this.presence;
  }

  presencePayload() {
    return {
      since: null,
      activities: [{ name: this.presence.activity_name, type: this.presence.activity_type }],
      status: this.presence.status,
      afk: false,
    };
  }

  async connect() {
    if (this.fatal) return;
    this.clearReconnectTimer();
    this.connecting = true;
    const generation = ++this.socketGeneration;
    const baseUrl = this.resumeGatewayUrl || GATEWAY_URL;
    const separator = baseUrl.includes('?') ? '&' : '?';
    const url = baseUrl.includes('encoding=') ? baseUrl : `${baseUrl}${separator}v=10&encoding=json`;

    try {
      const socket = await this.socketFactory(url);
      if (generation !== this.socketGeneration) {
        socket.close(4000, 'Superseded connection');
        return;
      }
      this.socket = socket;
      this.lastSocketOpenAt = new Date(this.now()).toISOString();
      socket.addEventListener('open', () => {
        if (this.isCurrent(socket, generation)) {
          this.lastSocketOpenAt = new Date(this.now()).toISOString();
        }
      });
      socket.addEventListener('message', (event) => void this.handleMessage(event, socket, generation));
      socket.addEventListener('close', (event) => this.handleClose(event, socket, generation));
      socket.addEventListener('error', () => this.handleSocketError(socket, generation));
      if (typeof socket.accept === 'function') socket.accept();
    } catch (error) {
      this.lastError = `Gateway connection failed: ${safeError(error)}`;
      this.log.error(this.lastError);
      this.socket = null;
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  async handleMessage(event, socket, generation) {
    if (!this.isCurrent(socket, generation)) return;

    let payload;
    try {
      payload = JSON.parse(asText(event.data));
    } catch (error) {
      this.lastError = `Invalid Discord Gateway payload: ${safeError(error)}`;
      this.log.error(this.lastError);
      return;
    }

    if (Number.isInteger(payload.s)) this.sequence = payload.s;
    this.lastGatewayMessageAt = new Date(this.now()).toISOString();
    this.lastGatewayOpcode = payload.op;

    switch (payload.op) {
      case 0:
        this.handleDispatch(payload);
        break;
      case 1:
        this.sendHeartbeat();
        break;
      case 7:
        this.restartConnection({ resume: true, reason: 'Discord requested reconnect' });
        break;
      case 9: {
        const resumable = payload.d === true;
        if (!resumable) this.clearSession();
        this.restartConnection({
          resume: resumable,
          reason: 'Discord invalidated the Gateway session',
          delayMs: 1_000 + Math.floor(this.random() * 4_000),
        });
        break;
      }
      case 10:
        this.handleHello(payload.d?.heartbeat_interval);
        break;
      case 11:
        this.heartbeatAcknowledged = true;
        this.lastHeartbeatAckAt = new Date(this.now()).toISOString();
        break;
      default:
        break;
    }
  }

  handleHello(intervalMs) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      this.restartConnection({ resume: true, reason: 'Discord sent an invalid heartbeat interval' });
      return;
    }

    this.scheduleHeartbeat(intervalMs);
    if (this.sessionId && this.sequence !== null) {
      this.send({
        op: 6,
        d: { token: this.token, session_id: this.sessionId, seq: this.sequence },
      });
      return;
    }

    this.send({
      op: 2,
      d: {
        token: this.token,
        intents: 1,
        properties: {
          os: 'cloudflare-workers',
          browser: 'totem-discord-bridge',
          device: 'totem-discord-bridge',
        },
        presence: this.presencePayload(),
      },
    });
  }

  handleDispatch(payload) {
    if (payload.t === 'READY') {
      if (payload.d?.user?.id !== this.applicationId) {
        this.fatal = true;
        this.ready = false;
        this.lastError = `Bot token belongs to Application ${payload.d?.user?.id || 'unknown'}, expected ${this.applicationId}`;
        this.log.error(this.lastError);
        this.closeCurrent(4000, 'Application ID mismatch');
        return;
      }

      this.sessionId = payload.d.session_id;
      this.resumeGatewayUrl = payload.d.resume_gateway_url || null;
      this.ready = true;
      this.reconnectAttempts = 0;
      this.lastError = null;
      this.lastReadyAt = new Date(this.now()).toISOString();
      this.log.info(`Adaptor Discord Gateway ready as ${payload.d.user.username}`);
      return;
    }

    if (payload.t === 'RESUMED') {
      this.ready = true;
      this.reconnectAttempts = 0;
      this.lastError = null;
      this.lastReadyAt = new Date(this.now()).toISOString();
      this.log.info('Adaptor Discord Gateway session resumed');
    }
  }

  scheduleHeartbeat(intervalMs) {
    this.clearHeartbeat();
    this.heartbeatAcknowledged = true;
    const initialDelay = Math.floor(this.random() * intervalMs);
    this.heartbeatStartTimer = this.setTimeoutFn(() => {
      this.heartbeatStartTimer = null;
      this.sendHeartbeat();
      if (this.socket) {
        this.heartbeatInterval = this.setIntervalFn(() => this.sendHeartbeat(), intervalMs);
      }
    }, initialDelay);
  }

  sendHeartbeat() {
    if (!this.socket || this.socket.readyState !== SOCKET_OPEN) return;
    if (!this.heartbeatAcknowledged) {
      this.restartConnection({ resume: true, reason: 'Discord heartbeat was not acknowledged' });
      return;
    }
    this.send({ op: 1, d: this.sequence });
    this.heartbeatAcknowledged = false;
  }

  send(payload) {
    if (!this.socket || this.socket.readyState !== SOCKET_OPEN) return false;
    this.socket.send(JSON.stringify(payload));
    return true;
  }

  handleClose(event, socket, generation) {
    if (!this.isCurrent(socket, generation)) return;
    this.socket = null;
    this.ready = false;
    this.clearHeartbeat();

    const code = Number(event.code) || 1006;
    this.lastError = `Discord Gateway closed (${code}${event.reason ? `: ${event.reason}` : ''})`;
    if (NON_RESUMABLE_CLOSE_CODES.has(code)) this.clearSession();
    if (FATAL_CLOSE_CODES.has(code)) {
      this.fatal = true;
      this.log.error(`${this.lastError}; automatic reconnect disabled`);
      return;
    }

    this.log.warn(this.lastError);
    this.scheduleReconnect();
  }

  handleSocketError(socket, generation) {
    if (!this.isCurrent(socket, generation)) return;
    this.lastError = 'Discord Gateway WebSocket error';
    this.log.error(this.lastError);
    this.restartConnection({ resume: true, reason: this.lastError });
  }

  restartConnection({ resume, reason, delayMs } = {}) {
    this.lastError = reason || 'Discord Gateway reconnecting';
    this.ready = false;
    if (!resume) this.clearSession();
    this.clearHeartbeat();
    this.closeCurrent(4000, 'Reconnecting');
    this.scheduleReconnect(delayMs);
  }

  closeCurrent(code, reason) {
    const socket = this.socket;
    this.socket = null;
    this.socketGeneration += 1;
    if (socket && socket.readyState <= SOCKET_OPEN) {
      try {
        socket.close(code, reason);
      } catch {
        // A concurrent remote close needs no further handling.
      }
    }
  }

  scheduleReconnect(delayMs) {
    if (this.fatal || this.reconnectTimer !== null) return;
    const attempt = this.reconnectAttempts++;
    const backoff = delayMs ?? Math.min(60_000, 1_000 * (2 ** Math.min(attempt, 6)));
    const jittered = Math.floor(backoff * (0.8 + this.random() * 0.4));
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = null;
      return this.connect();
    }, Math.max(1_000, jittered));
  }

  clearHeartbeat() {
    if (this.heartbeatStartTimer !== null) this.clearTimeoutFn(this.heartbeatStartTimer);
    if (this.heartbeatInterval !== null) this.clearIntervalFn(this.heartbeatInterval);
    this.heartbeatStartTimer = null;
    this.heartbeatInterval = null;
  }

  clearReconnectTimer() {
    if (this.reconnectTimer !== null) this.clearTimeoutFn(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  clearSession() {
    this.sequence = null;
    this.sessionId = null;
    this.resumeGatewayUrl = null;
  }

  isCurrent(socket, generation) {
    return this.socket === socket && this.socketGeneration === generation;
  }

  status() {
    return {
      applicationId: this.applicationId,
      connecting: this.connecting,
      connected: Boolean(this.socket && this.socket.readyState === SOCKET_OPEN),
      ready: this.ready,
      fatal: this.fatal,
      reconnectAttempts: this.reconnectAttempts,
      lastReadyAt: this.lastReadyAt,
      lastHeartbeatAckAt: this.lastHeartbeatAckAt,
      lastSocketOpenAt: this.lastSocketOpenAt,
      lastGatewayMessageAt: this.lastGatewayMessageAt,
      lastGatewayOpcode: this.lastGatewayOpcode,
      presence: this.presence,
      lastError: this.lastError,
    };
  }
}
