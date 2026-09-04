# MC Discord Bot Worker

Cloudflare Worker for the DeadRecall Minecraft ↔ Discord bridge.

TotemDiscordBridge is the only authority for message lifetime policy. It adds a numeric
`delete_after_seconds` field when a notification should expire. This Worker does not inspect event
names or maintain a second allowlist; it validates that the requested delay is a positive integer no
greater than 12 hours, then schedules the Discord message deletion for that exact delay. Requests
without a valid deletion instruction remain permanent.

Authenticated tooling can upload up to 10 files per Discord message through
`POST /api/mc/attachments` using `multipart/form-data`. Supply repeated `files`
parts, optional `content`, and optional `channels` as a JSON array. The endpoint
uses the same Minecraft API key and configured-channel fallback as chat.

## Discord ↔ Minecraft account linking

Account linking is a two-sided proof of control:

1. A Discord user runs `/bind <mc_username>` and receives an ephemeral eight-character code.
2. That exact Minecraft account logs in and runs `/discordlink verify <code>`.
3. TotemDiscordBridge supplies the authenticated player's UUID and current name to
   `POST /api/mc/players/bind` with the Minecraft API key.
4. The Worker atomically consumes the code and stores the one-to-one Discord ID ↔ Minecraft UUID
   relationship in D1.

Codes expire after ten minutes, are generated with Web Crypto, and are stored only as an
HMAC-SHA-256 digest. Issuance has a short cooldown and verification is limited per Minecraft UUID.
The requested Minecraft name must match the logged-in account. `/unbind` on Discord and
`/discordlink unlink` in Minecraft can each remove only the caller's own mapping. `/players` is
restricted to members with Manage Server and its response is ephemeral.

Signed Discord interaction timestamps must be within five minutes, and each command/component
interaction ID is atomically claimed in D1 once. This prevents a captured `/unbind` request from
being replayed against a later binding.

Never paste a code into ordinary Minecraft chat: chat is public bridge content. The linking flow
uses a slash command so the code is neither broadcast nor stored as a chat message.

The production module currently marks player join, first join, player leave, death-backpack
creation/recovery, and server-status notifications for deletion after 600 seconds. Change that
policy in TotemDiscordBridge, not in this Worker.

## Cloudflare Gateway presence

Cloudflare HTTP interactions alone do not make a Bot appear online. This Worker therefore binds one
singleton `AdaptorPresence` Durable Object that opens an outbound Discord Gateway WebSocket using
only the non-privileged `Guilds` intent. It sets `Adaptor` online but has no interaction or message
handlers, never calls Minecraft APIs, and owns no notification or deletion policy.

TotemDiscordBridge also owns the bot-status presentation. On server start, stop, player join, and
player leave, the module sends a validated `discord_presence` instruction containing the Discord
status, activity text, and activity type. The Worker only persists and executes that instruction;
it does not derive player counts or decide how they should be displayed. The current module format
is `3/20 人在線` while the server is running and `伺服器離線` after a normal shutdown. Count-only
updates use `POST /api/mc/presence`, so they do not create extra Discord channel messages.

A Cron Trigger checks the connection once per minute, while the Gateway client maintains Discord
heartbeats, resumes recoverable sessions, applies bounded reconnect backoff, and stops reconnecting
on fatal authentication or intent errors. `GET /presence/health` safely ensures the singleton is
awake and reports connection health without exposing credentials. Presence reuses the Worker's
existing `DISCORD_TOKEN` secret; never add the Totem Codex token to this Worker.

Outbound WebSockets cannot use Durable Object hibernation, so the single 128 MB instance accrues
about 11,060 GB-s of duration per full day. This fits Cloudflare's current 13,000 GB-s/day Free-plan
allowance only when the account has little other Durable Object duration usage.

## Local verification

```sh
npm ci
npm test
npm run check
```

`npm run check` builds the Worker with Wrangler's deployment dry run without publishing it.

## Queue and deployment

Create the queue once in the Cloudflare account before the first deployment:

```sh
npx wrangler queues create discord-message-deletions
```

`wrangler.toml` binds the same queue as producer and consumer under `DISCORD_MESSAGE_DELETIONS`. The producer stores only `channel_id` and `message_id`, using the validated delay supplied by TotemDiscordBridge. The consumer treats Discord HTTP 204 and 404 as complete, retries 429 according to Discord's retry delay, retries 5xx/network failures with bounded backoff, and discards malformed, authentication, or permission failures.

Configure secrets without checking them into source control:

```sh
npx wrangler secret put DISCORD_TOKEN
npx wrangler secret put MINECRAFT_API_KEY
```

Existing deployments that still use the legacy names `DISCORD_BOT_TOKEN` and `MC_API_KEY` remain supported. `DISCORD_TOKEN` takes precedence over its legacy alias. Minecraft authentication accepts both configured API keys so the canonical key can be added and tested before the legacy key is retired.

Apply the D1 schema before deploying a Worker that enables account linking. The command is
idempotent and adds the `binding_attempts` rate-limit table to existing databases:

```sh
npm run db:migrate:remote
```

Successful temporary-message scheduling and terminal deletion emit the structured log markers `discord_message_deletion_scheduled` and `discord_message_deletion_terminal`. Their payloads contain only Discord channel/message IDs, delay or HTTP status; credentials are never logged.

Then verify and deploy:

```sh
npm test
npm run check
npm run deploy
npm run register
```

Register commands after the Worker deployment so `/unbind` is never visible before its handler is
live. Install the matching TotemDiscordBridge JAR in the same maintenance window.

For the production smoke test, trigger one module-marked event, record its Discord message ID and creation time, and confirm that it no longer exists shortly after the module-selected delay. Also send ordinary Minecraft chat and confirm that it remains present.
