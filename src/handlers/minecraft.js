import {
  resolveDiscordChannelIds,
  sendDiscordAttachmentMessages,
  sendDiscordMessages,
} from '../services/discord-messages.js';
import { executeAdaptorPresence } from '../presence/binding.js';
import {
  completeAccountBinding,
  unlinkMinecraftAccount,
} from '../services/account-bindings.js';

/**
 * Minecraft REST API 端點處理
 * 所有端點都需要通過 API Key 認證（在 server.js 中介層處理）
 *
 * 回應格式統一：
 *   成功：{ success: true, data: ... }
 *   失敗：{ success: false, error: "..." }
 */

// ===================================================
// 聊天訊息
// ===================================================

/**
 * POST /api/mc/chat
 * MC → Discord：發送聊天訊息
 * Body: { username: string, message: string }
 */
export async function postChat(request, env) {
  try {
    const body = await request.json();
    const { username, message } = body;

    if (!username || !message) {
      return Response.json(
        { success: false, error: 'Missing username or message' },
        { status: 400 }
      );
    }

    // 存入 D1（source=minecraft，直接標記 delivered，因為會即時轉發）
    await env.DB.prepare(
      'INSERT INTO messages (source, username, content, delivered) VALUES (?, ?, ?, 1)'
    )
      .bind('minecraft', username, message)
      .run();

      const channelIds = await resolveDiscordChannelIds(body, env);

      if (channelIds.length === 0) {
          return Response.json(
              { success: false, error: 'No sync channels configured' },
              { status: 400 }
          );
      }

      const results = await sendDiscordMessages({
        channelIds,
        content: `**[MC] ${username}:** ${message}`,
        env,
        deleteAfterSeconds: body.delete_after_seconds,
      });

      return Response.json({
          success: true,
          data: results,
      });
  } catch (err) {
    console.error('postChat error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/** POST /api/mc/attachments — authenticated multipart image/file upload. */
export async function postAttachments(request, env) {
  try {
    const form = await request.formData();
    const files = form.getAll('files').filter((value) =>
      typeof value === 'object' && value !== null && typeof value.arrayBuffer === 'function'
    );
    let requestedChannels = [];
    const rawChannels = form.get('channels');
    if (typeof rawChannels === 'string' && rawChannels.trim()) {
      requestedChannels = JSON.parse(rawChannels);
    }
    const channelIds = await resolveDiscordChannelIds(
      { channels: requestedChannels },
      env
    );
    if (channelIds.length === 0) {
      return Response.json(
        { success: false, error: 'No sync channels configured' },
        { status: 400 }
      );
    }

    const result = await sendDiscordAttachmentMessages({
      channelIds,
      content: String(form.get('content') || ''),
      files,
      env,
    });
    return Response.json({ success: result.failed === 0, data: result }, {
      status: result.sent > 0 ? 200 : 502,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid attachment request';
    const status = message.includes('required')
      || message.includes('at most')
      || message.includes('exceeds')
      || error instanceof SyntaxError
      ? 400
      : 500;
    console.error('postAttachments error:', message);
    return Response.json({ success: false, error: message }, { status });
  }
}

/**
 * GET /api/mc/messages?since=<timestamp>&limit=50
 * Discord → MC：MC mod 主動拉取待送達的 Discord 訊息
 */
export async function getMessages(request, env) {
  try {
    const url = new URL(request.url);
    const since = url.searchParams.get('since') || '1970-01-01T00:00:00';
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10), 100);

    const messages = await env.DB.prepare(
      `SELECT id, username, content, created_at
       FROM messages
       WHERE source = 'discord' AND delivered = 0 AND created_at > ?
       ORDER BY created_at ASC
       LIMIT ?`
    )
      .bind(since, limit)
      .all();

    return Response.json({
      success: true,
      data: messages.results,
    });
  } catch (err) {
    console.error('getMessages error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/mc/messages/ack
 * MC mod 確認已收到的訊息 ID 列表
 * Body: { ids: number[] }
 */
export async function ackMessages(request, env) {
  try {
    const { ids } = await request.json();

    if (!Array.isArray(ids) || ids.length === 0) {
      return Response.json(
        { success: false, error: 'Missing or empty ids array' },
        { status: 400 }
      );
    }

    // 批量標記已送達
    const placeholders = ids.map(() => '?').join(',');
    await env.DB.prepare(
      `UPDATE messages SET delivered = 1 WHERE id IN (${placeholders})`
    )
      .bind(...ids)
      .run();

    return Response.json({ success: true, data: { acknowledged: ids.length } });
  } catch (err) {
    console.error('ackMessages error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// ===================================================
// 玩家綁定
// ===================================================

/**
 * GET /api/mc/players
 * 取得所有已綁定的玩家
 */
export async function getPlayers(request, env) {
  try {
    const players = await env.DB.prepare(
      'SELECT discord_id, discord_name, mc_uuid, mc_name, bound_at FROM player_bindings WHERE mc_uuid IS NOT NULL ORDER BY bound_at DESC'
    ).all();

    return Response.json({ success: true, data: players.results });
  } catch (err) {
    console.error('getPlayers error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * GET /api/mc/players/:mc_uuid
 * 取得單一玩家的綁定資料
 */
export async function getPlayer(request, env) {
  try {
    const mcUuid = request.params.mc_uuid;

    const player = await env.DB.prepare(
      'SELECT discord_id, discord_name, mc_uuid, mc_name, bound_at FROM player_bindings WHERE mc_uuid = ?'
    )
      .bind(mcUuid)
      .first();

    if (!player) {
      return Response.json(
        { success: false, error: 'Player not found', code: 'not_linked' },
        { status: 404 }
      );
    }

    return Response.json({ success: true, data: player });
  } catch (err) {
    console.error('getPlayer error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/mc/players/bind
 * MC 端觸發帳號綁定（驗證 bind code）
 * Body: { mc_uuid: string, mc_name: string, bind_code: string }
 */
export async function bindPlayer(request, env) {
  try {
    const { mc_uuid, mc_name, bind_code } = await request.json();
    const result = await completeAccountBinding({
      db: env.DB,
      env,
      minecraftUuid: mc_uuid,
      minecraftName: mc_name,
      bindCode: bind_code,
    });
    if (result.status === 'bound') {
      return Response.json({
        success: true,
        data: {
          discord_id: result.discordId,
          discord_name: result.discordName,
          mc_uuid: result.minecraftUuid,
          mc_name: result.minecraftName,
        },
      });
    }

    const failures = {
      invalid_request: [400, 'Invalid Minecraft identity or bind code', 'invalid_request'],
      invalid_or_expired: [404, 'Invalid or expired bind code', 'invalid_or_expired'],
      minecraft_name_mismatch: [409, 'Minecraft account does not match the requested binding', 'minecraft_name_mismatch'],
      minecraft_already_bound: [409, 'Minecraft account is already bound', 'minecraft_already_bound'],
      rate_limited: [429, 'Too many binding attempts', 'rate_limited'],
      unavailable: [503, 'Account binding is not configured', 'unavailable'],
    };
    const [status, error, code] = failures[result.status] || failures.unavailable;
    const headers = result.retryAfterSeconds
      ? { 'Retry-After': String(result.retryAfterSeconds) }
      : undefined;
    const payload = { success: false, error, code };
    if (result.retryAfterSeconds) payload.retry_after_seconds = result.retryAfterSeconds;
    return Response.json(payload, { status, headers });
  } catch (err) {
    console.error('bindPlayer error');
    return Response.json(
      { success: false, error: 'Internal server error', code: 'internal_error' },
      { status: 500 }
    );
  }
}

/** DELETE /api/mc/players/:mc_uuid — 由登入玩家的伺服器權威 UUID 解除綁定。 */
export async function deletePlayerBinding(request, env) {
  try {
    const result = await unlinkMinecraftAccount({
      db: env.DB,
      minecraftUuid: request.params.mc_uuid,
    });
    if (result.status === 'unlinked') {
      return Response.json({
        success: true,
        data: { discord_name: result.discordName },
      });
    }
    if (result.status === 'not_linked') {
      return Response.json(
        { success: false, error: 'Player is not linked', code: 'not_linked' },
        { status: 404 }
      );
    }
    return Response.json(
      { success: false, error: 'Invalid Minecraft UUID', code: 'invalid_request' },
      { status: 400 }
    );
  } catch (_error) {
    console.error('deletePlayerBinding error');
    return Response.json(
      { success: false, error: 'Internal server error', code: 'internal_error' },
      { status: 500 }
    );
  }
}

// ===================================================
// 玩家背包
// ===================================================

/**
 * GET /api/mc/inventory/:mc_uuid
 * 取得玩家背包物品
 */
export async function getInventory(request, env) {
  try {
    const mcUuid = request.params.mc_uuid;

    const items = await env.DB.prepare(
      'SELECT item_id, item_name, quantity, metadata, updated_at FROM player_inventory WHERE mc_uuid = ? ORDER BY item_name ASC'
    )
      .bind(mcUuid)
      .all();

    return Response.json({ success: true, data: items.results });
  } catch (err) {
    console.error('getInventory error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/mc/inventory/:mc_uuid
 * 覆蓋/更新玩家背包（批量）
 * Body: { items: [{ item_id, item_name, quantity, metadata? }] }
 */
export async function putInventory(request, env) {
  try {
    const mcUuid = request.params.mc_uuid;
    const { items } = await request.json();

    if (!Array.isArray(items)) {
      return Response.json(
        { success: false, error: 'items must be an array' },
        { status: 400 }
      );
    }

    // 在一個 batch 中執行：先刪除舊資料，再插入新資料
    const statements = [
      env.DB.prepare('DELETE FROM player_inventory WHERE mc_uuid = ?').bind(mcUuid),
    ];

    for (const item of items) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO player_inventory (mc_uuid, item_id, item_name, quantity, metadata, updated_at)
           VALUES (?, ?, ?, ?, ?, datetime('now'))`
        ).bind(
          mcUuid,
          item.item_id,
          item.item_name,
          item.quantity || 1,
          item.metadata ? JSON.stringify(item.metadata) : null
        )
      );
    }

    await env.DB.batch(statements);

    return Response.json({ success: true, data: { count: items.length } });
  } catch (err) {
    console.error('putInventory error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/mc/inventory/:mc_uuid/:item_id
 * 更新單一物品數量
 * Body: { quantity: number, metadata?: object }
 */
export async function patchInventoryItem(request, env) {
  try {
    const { mc_uuid, item_id } = request.params;
    const { quantity, item_name, metadata } = await request.json();

    if (quantity === undefined) {
      return Response.json(
        { success: false, error: 'Missing quantity' },
        { status: 400 }
      );
    }

    // 若數量為 0，刪除該物品
    if (quantity <= 0) {
      await env.DB.prepare(
        'DELETE FROM player_inventory WHERE mc_uuid = ? AND item_id = ?'
      )
        .bind(mc_uuid, item_id)
        .run();

      return Response.json({ success: true, data: { deleted: true } });
    }

    // Upsert
    await env.DB.prepare(
      `INSERT INTO player_inventory (mc_uuid, item_id, item_name, quantity, metadata, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT (mc_uuid, item_id) DO UPDATE SET
         quantity = excluded.quantity,
         item_name = COALESCE(excluded.item_name, item_name),
         metadata = COALESCE(excluded.metadata, metadata),
         updated_at = excluded.updated_at`
    )
      .bind(
        mc_uuid,
        item_id,
        item_name || item_id,
        quantity,
        metadata ? JSON.stringify(metadata) : null
      )
      .run();

    return Response.json({ success: true });
  } catch (err) {
    console.error('patchInventoryItem error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// ===================================================
// 伺服器設定
// ===================================================

/**
 * GET /api/mc/settings
 * 取得所有伺服器設定
 */
export async function getSettings(request, env) {
  try {
    const settings = await env.DB.prepare(
      'SELECT key, value, updated_at FROM server_settings ORDER BY key ASC'
    ).all();

    return Response.json({ success: true, data: settings.results });
  } catch (err) {
    console.error('getSettings error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * GET /api/mc/settings/:key
 * 取得單一設定
 */
export async function getSetting(request, env) {
  try {
    const key = request.params.key;

    const setting = await env.DB.prepare(
      'SELECT key, value, updated_at FROM server_settings WHERE key = ?'
    )
      .bind(key)
      .first();

    if (!setting) {
      return Response.json(
        { success: false, error: 'Setting not found' },
        { status: 404 }
      );
    }

    return Response.json({ success: true, data: setting });
  } catch (err) {
    console.error('getSetting error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/mc/settings/:key
 * 更新設定（Upsert）
 * Body: { value: string }
 */
export async function putSetting(request, env) {
  try {
    const key = request.params.key;
    const { value } = await request.json();

    if (value === undefined) {
      return Response.json(
        { success: false, error: 'Missing value' },
        { status: 400 }
      );
    }

    await env.DB.prepare(
      `INSERT INTO server_settings (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT (key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`
    )
      .bind(key, String(value))
      .run();

    return Response.json({ success: true });
  } catch (err) {
    console.error('putSetting error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/mc/server/status
 * MC mod 回報伺服器狀態（批量更新多個 settings）
 * Body: { status, tps, players_online, players_max, version, ... }
 */
export async function postServerStatus(request, env) {
  try {
    const body = await request.json();

    const keyMap = {
      status: 'server_status',
      tps: 'server_tps',
      players_online: 'server_players_online',
      players_max: 'server_players_max',
      version: 'server_version',
    };

    const statements = [];
    for (const [bodyKey, settingKey] of Object.entries(keyMap)) {
      if (body[bodyKey] !== undefined) {
        statements.push(
          env.DB.prepare(
            `INSERT INTO server_settings (key, value, updated_at)
             VALUES (?, ?, datetime('now'))
             ON CONFLICT (key) DO UPDATE SET
               value = excluded.value,
               updated_at = excluded.updated_at`
          ).bind(settingKey, String(body[bodyKey]))
        );
      }
    }

    if (statements.length > 0) {
      await env.DB.batch(statements);
    }

    let presenceUpdated = false;
    if (body.discord_presence !== undefined && env.ADAPTOR_PRESENCE) {
      const presenceResponse = await executeAdaptorPresence(env, body.discord_presence);
      presenceUpdated = presenceResponse.ok;
      if (!presenceResponse.ok) {
        console.error('adaptor_presence_update_failed', {
          status: presenceResponse.status,
          response: await presenceResponse.text(),
        });
      }
    }

    const channelIds = await resolveDiscordChannelIds(body, env);
    if (channelIds.length === 0 || statements.length === 0) {
      return Response.json({
        success: true,
        data: { sent: 0, failed: 0, deletionScheduled: 0, presenceUpdated },
      });
    }

    const statusLines = [
      '**Minecraft 伺服器狀態**',
      body.status !== undefined ? `狀態：${body.status}` : null,
      body.version !== undefined ? `版本：${body.version}` : null,
      body.players_online !== undefined || body.players_max !== undefined
        ? `玩家：${body.players_online ?? '?'} / ${body.players_max ?? '?'}`
        : null,
      body.tps !== undefined ? `TPS：${body.tps}` : null,
    ].filter(Boolean);

    const results = await sendDiscordMessages({
      channelIds,
      content: statusLines.join('\n'),
      env,
      deleteAfterSeconds: body.delete_after_seconds,
    });

    return Response.json({ success: true, data: { ...results, presenceUpdated } });
  } catch (err) {
    console.error('postServerStatus error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/mc/presence
 * 執行模組提供的 Discord Presence 指令；Worker 不推導顯示內容。
 * Body: { discord_presence: { status, activity_name, activity_type } }
 */
export async function postPresence(request, env) {
  try {
    const body = await request.json();
    if (body.discord_presence === undefined) {
      return Response.json(
        { success: false, error: 'Missing discord_presence instruction' },
        { status: 400 }
      );
    }

    const response = await executeAdaptorPresence(env, body.discord_presence);
    const data = await response.json().catch(() => null);
    return Response.json(
      response.ok
        ? { success: true, data }
        : { success: false, error: data?.error || 'Presence update failed' },
      { status: response.status }
    );
  } catch (err) {
    console.error('postPresence error:', err);
    return Response.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
