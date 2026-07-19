function firstConfiguredSecret(env, names) {
  for (const name of names) {
    const value = env?.[name];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }

  return '';
}

export function getDiscordToken(env) {
  return firstConfiguredSecret(env, ['DISCORD_TOKEN', 'DISCORD_BOT_TOKEN']);
}

export function getMinecraftApiKey(env) {
  return firstConfiguredSecret(env, ['MINECRAFT_API_KEY', 'MC_API_KEY']);
}
