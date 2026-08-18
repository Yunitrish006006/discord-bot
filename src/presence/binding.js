export const PRESENCE_OBJECT_NAME = 'adaptor-discord-presence-v5';

export function adaptorPresenceStub(env) {
  if (!env.ADAPTOR_PRESENCE) return null;
  const id = env.ADAPTOR_PRESENCE.idFromName(PRESENCE_OBJECT_NAME);
  return env.ADAPTOR_PRESENCE.get(id);
}

export async function ensureAdaptorPresence(env) {
  const stub = adaptorPresenceStub(env);
  if (!stub) return null;

  const response = await stub.fetch('https://presence.internal/ensure', { method: 'POST' });
  if (!response.ok) {
    console.error('adaptor_presence_ensure_failed', { status: response.status });
  }
  return response;
}

export async function executeAdaptorPresence(env, instruction) {
  const stub = adaptorPresenceStub(env);
  if (!stub) {
    return new Response('Adaptor presence is not configured', { status: 503 });
  }

  return stub.fetch('https://presence.internal/presence', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(instruction),
  });
}
