import { getDiscordToken } from '../config/secrets.js';
import { DiscordGatewayPresence, normalizePresenceInstruction } from './discord-gateway.js';

const WATCHDOG_INTERVAL_MS = 5 * 60 * 1000;

export class AdaptorPresence {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.gateway = null;
    this.configurationError = null;
    this.presenceInstruction = null;
    this.initialized = this.state.blockConcurrencyWhile(async () => {
      this.presenceInstruction = await this.state.storage.get('presenceInstruction') || null;
    });
  }

  getGateway() {
    if (this.gateway) return this.gateway;

    const token = getDiscordToken(this.env);
    try {
      this.gateway = new DiscordGatewayPresence({
        token,
        applicationId: this.env.ADAPTOR_APPLICATION_ID?.trim(),
        activity: this.env.ADAPTOR_ACTIVITY?.trim() || 'Minecraft Bridge',
      });
      if (this.presenceInstruction) {
        this.gateway.setPresenceInstruction(this.presenceInstruction, { broadcast: false });
      }
      this.configurationError = null;
    } catch (error) {
      this.configurationError = error instanceof Error ? error.message : String(error);
    }
    return this.gateway;
  }

  async fetch(request) {
    await this.initialized;
    const path = new URL(request.url).pathname;
    if (path === '/ensure' && request.method === 'POST') {
      const gateway = this.getGateway();
      if (!gateway) return Response.json(this.status(), { status: 503 });
      await gateway.ensureConnected();
      await this.scheduleWatchdog();
      return Response.json(this.status());
    }
    if (path === '/presence' && request.method === 'POST') {
      let instruction;
      try {
        instruction = normalizePresenceInstruction(await request.json());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return Response.json({ success: false, error: message }, { status: 400 });
      }

      this.presenceInstruction = instruction;
      await this.state.storage.put('presenceInstruction', instruction);

      const gateway = this.getGateway();
      if (!gateway) return Response.json(this.status(), { status: 503 });
      gateway.setPresenceInstruction(instruction);
      await gateway.ensureConnected();
      await this.scheduleWatchdog();
      return Response.json({ success: true, ...this.status() });
    }
    if (path === '/status' && request.method === 'GET') {
      return Response.json(this.status());
    }
    return new Response('Not Found', { status: 404 });
  }

  async alarm() {
    const gateway = this.getGateway();
    if (gateway) await gateway.ensureConnected();
    await this.scheduleWatchdog();
  }

  async scheduleWatchdog() {
    await this.state.storage.setAlarm(Date.now() + WATCHDOG_INTERVAL_MS);
  }

  status() {
    if (this.gateway) return this.gateway.status();
    return {
      applicationId: this.env.ADAPTOR_APPLICATION_ID?.trim() || null,
      connecting: false,
      connected: false,
      ready: false,
      fatal: Boolean(this.configurationError),
      reconnectAttempts: 0,
      lastReadyAt: null,
      lastHeartbeatAckAt: null,
      lastSocketOpenAt: null,
      lastGatewayMessageAt: null,
      lastGatewayOpcode: null,
      presence: this.presenceInstruction,
      lastError: this.configurationError,
    };
  }
}
