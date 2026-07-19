# MC Discord Bot Worker

Cloudflare Worker for the DeadRecall Minecraft ↔ Discord bridge. Normal Minecraft chat remains permanent. The following Worker-owned notification types are deleted after exactly 600 seconds:

- `player_join`
- `player_first_join`
- `death_backpack_created`
- `death_backpack_recovered`
- every Discord notification created by `POST /api/mc/server/status`

Caller-provided `delete_after_seconds` values do not broaden this allowlist.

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

`wrangler.toml` binds the same queue as producer and consumer under `DISCORD_MESSAGE_DELETIONS`. The producer stores only `channel_id` and `message_id`, with a 600-second delivery delay. The consumer treats Discord HTTP 204 and 404 as complete, retries 429 according to Discord's retry delay, retries 5xx/network failures with bounded backoff, and discards malformed, authentication, or permission failures.

Configure secrets without checking them into source control:

```sh
npx wrangler secret put DISCORD_TOKEN
npx wrangler secret put MINECRAFT_API_KEY
```

Existing deployments that still use the legacy names `DISCORD_BOT_TOKEN` and `MC_API_KEY` remain supported. `DISCORD_TOKEN` takes precedence over its legacy alias. Minecraft authentication accepts both configured API keys so the canonical key can be added and tested before the legacy key is retired.

Successful temporary-message scheduling and terminal deletion emit the structured log markers `discord_message_deletion_scheduled` and `discord_message_deletion_terminal`. Their payloads contain only Discord channel/message IDs, delay or HTTP status; credentials are never logged.

Then verify and deploy:

```sh
npm test
npm run check
npm run deploy
```

For the production smoke test, trigger one allowlisted DeadRecall event, record its Discord message ID and creation time, and confirm that it no longer exists shortly after 600 seconds. Also send ordinary Minecraft chat and confirm that it remains present.
