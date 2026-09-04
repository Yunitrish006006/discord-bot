import { AutoRouter } from 'itty-router';
import { verifyDiscordRequest } from './middleware/verify.js';
import { authenticateMinecraft } from './middleware/auth.js';
import { handleDiscordInteraction } from './handlers/discord.js';
import { handleMessageDeletionQueue } from './queues/message-deletions.js';
import {
  postChat,
  postAttachments,
  getMessages,
  ackMessages,
  getPlayers,
  getPlayer,
  bindPlayer,
  deletePlayerBinding,
  getInventory,
  putInventory,
  patchInventoryItem,
  getSettings,
  getSetting,
  putSetting,
  postServerStatus,
  postPresence,
} from './handlers/minecraft.js';
import {
  adaptorPresenceStub,
  ensureAdaptorPresence,
} from './presence/binding.js';

export { AdaptorPresence } from './presence/adaptor-presence.js';
export { ensureAdaptorPresence } from './presence/binding.js';

const router = AutoRouter();

// ===================================================
// Discord 互動端點（Ed25519 簽名驗證）
// ===================================================

router.post('/', async (request, env) => {
  const { isValid, interaction } = await verifyDiscordRequest(request, env);

  if (!isValid || !interaction) {
    return new Response('Bad request signature', { status: 401 });
  }

  return handleDiscordInteraction(interaction, env);
});

// ===================================================
// Minecraft REST API（API Key 認證）
// ===================================================

// API Key 驗證中介層：攔截所有 /api/mc/* 路由
router.all('/api/mc/*', (request, env) => {
  return authenticateMinecraft(request, env);
});

// --- 聊天訊息 ---
router.post('/api/mc/chat', postChat);
router.post('/api/mc/attachments', postAttachments);
router.get('/api/mc/messages', getMessages);
router.post('/api/mc/messages/ack', ackMessages);

// --- 玩家綁定 ---
router.get('/api/mc/players', getPlayers);
router.post('/api/mc/players/bind', bindPlayer);
router.get('/api/mc/players/:mc_uuid', getPlayer);
router.delete('/api/mc/players/:mc_uuid', deletePlayerBinding);

// --- 玩家背包 ---
router.get('/api/mc/inventory/:mc_uuid', getInventory);
router.put('/api/mc/inventory/:mc_uuid', putInventory);
router.patch('/api/mc/inventory/:mc_uuid/:item_id', patchInventoryItem);

// --- 伺服器設定 ---
router.get('/api/mc/settings', getSettings);
router.get('/api/mc/settings/:key', getSetting);
router.put('/api/mc/settings/:key', putSetting);
router.post('/api/mc/server/status', postServerStatus);
router.post('/api/mc/presence', postPresence);

// ===================================================
// 健康檢查
// ===================================================

router.get('/health', () => {
  return Response.json({ status: 'ok', timestamp: new Date().toISOString() });
});

router.get('/presence/health', async (_request, env) => {
  if (!env.ADAPTOR_PRESENCE) {
    return Response.json({ configured: false, connected: false, ready: false }, { status: 503 });
  }
  return adaptorPresenceStub(env).fetch('https://presence.internal/ensure', { method: 'POST' });
});

// ===================================================
// 404 — 其餘所有路由
// ===================================================

router.all('*', () => {
  return new Response('Not Found', { status: 404 });
});

// Worker 入口：同一個 Worker 同時處理 HTTP 與延遲刪除 Queue。
export default {
  ...router,
  queue: handleMessageDeletionQueue,
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(ensureAdaptorPresence(env));
  },
};
