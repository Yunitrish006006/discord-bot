function configuredSecrets(env, names) {
  return [
    ...new Set(
      names
        .map((name) => env?.[name])
        .filter((value) => typeof value === 'string' && value.trim())
        .map((value) => value.trim())
    ),
  ];
}

function firstConfiguredSecret(env, names) {
  return configuredSecrets(env, names)[0] || '';
}

export function getDiscordToken(env) {
  return firstConfiguredSecret(env, ['DISCORD_TOKEN', 'DISCORD_BOT_TOKEN']);
}

export function getMinecraftApiKey(env) {
  return getMinecraftApiKeys(env)[0] || '';
}

export function getMinecraftApiKeys(env) {
  return configuredSecrets(env, ['MINECRAFT_API_KEY', 'MC_API_KEY']);
}
