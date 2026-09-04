-- =============================================
-- mc-discord-bot D1 Database Schema
-- =============================================

-- 聊天訊息暫存（雙向：MC ↔ Discord）
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  source     TEXT    NOT NULL CHECK (source IN ('minecraft', 'discord')),
  username   TEXT    NOT NULL,
  content    TEXT    NOT NULL,
  delivered  INTEGER NOT NULL DEFAULT 0,   -- 0=未送達, 1=已送達
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_messages_source_delivered
  ON messages (source, delivered, created_at);

-- Discord ↔ Minecraft 帳號綁定
CREATE TABLE IF NOT EXISTS player_bindings (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_id   TEXT NOT NULL UNIQUE,
  discord_name TEXT NOT NULL,
  mc_uuid      TEXT UNIQUE,
  mc_name      TEXT,
  bind_code    TEXT,           -- 一次性驗證碼的 HMAC-SHA-256 digest（完成後清除）
  bind_code_at TEXT,           -- 驗證碼產生時間
  bound_at     TEXT            -- 綁定完成時間
);

CREATE INDEX IF NOT EXISTS idx_player_bindings_mc_uuid
  ON player_bindings (mc_uuid);

CREATE INDEX IF NOT EXISTS idx_player_bindings_bind_code
  ON player_bindings (bind_code);

-- 每個伺服器權威 Minecraft UUID 的綁定嘗試視窗。
CREATE TABLE IF NOT EXISTS binding_attempts (
  mc_uuid           TEXT PRIMARY KEY,
  window_started_at INTEGER NOT NULL,
  attempt_count     INTEGER NOT NULL
);

-- 已驗證 Discord interaction 的短期收據，阻擋簽名請求重放。
CREATE TABLE IF NOT EXISTS discord_interaction_receipts (
  interaction_id TEXT PRIMARY KEY,
  received_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discord_interaction_receipts_received_at
  ON discord_interaction_receipts (received_at);

-- 玩家背包物品
CREATE TABLE IF NOT EXISTS player_inventory (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  mc_uuid   TEXT    NOT NULL,
  item_id   TEXT    NOT NULL,
  item_name TEXT    NOT NULL,
  quantity  INTEGER NOT NULL DEFAULT 1,
  metadata  TEXT,              -- JSON 格式的額外資料
  updated_at TEXT   NOT NULL DEFAULT (datetime('now')),
  UNIQUE (mc_uuid, item_id)
);

CREATE INDEX IF NOT EXISTS idx_player_inventory_mc_uuid
  ON player_inventory (mc_uuid);

-- 同步頻道（多伺服器 Discord 頻道同步 MC 聊天）
CREATE TABLE IF NOT EXISTS sync_channels (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id     TEXT NOT NULL,
  guild_name   TEXT NOT NULL,
  channel_id   TEXT NOT NULL UNIQUE,
  channel_name TEXT NOT NULL,
  added_by     TEXT NOT NULL,      -- Discord user ID
  added_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sync_channels_guild
  ON sync_channels (guild_id);

-- 伺服器設定 KV
CREATE TABLE IF NOT EXISTS server_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
