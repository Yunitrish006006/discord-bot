import { getMinecraftApiKey } from '../config/secrets.js';

/**
 * Minecraft API Key 認證中介層
 * 檢查 X-API-Key header 是否有效
 */
export function authenticateMinecraft(request, env) {
  const apiKey = request.headers.get('X-API-Key');
  const configuredApiKey = getMinecraftApiKey(env);

  if (!apiKey || !configuredApiKey || apiKey !== configuredApiKey) {
    return Response.json(
      { success: false, error: 'Unauthorized' },
      { status: 401 }
    );
  }

  // 認證通過，回傳 null
  return null;
}
