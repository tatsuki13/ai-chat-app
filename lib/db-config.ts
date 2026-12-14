type Environment = Readonly<Record<string, string | undefined>>;

export function resolveDatabaseConfig(
  consumer: "app" | "cli",
  env: Environment = process.env,
) {
  const provider = env.DB_PROVIDER?.trim().toLowerCase() || "local";
  if (provider !== "neon" && provider !== "local") {
    throw new Error("DB_PROVIDER must be neon or local");
  }

  const localOnlyValue = env.DB_LOCAL_ONLY?.trim().toLowerCase() || (provider === "local" ? "1" : "0");
  if (!["0", "1", "false", "true"].includes(localOnlyValue)) {
    throw new Error("DB_LOCAL_ONLY must be 0, 1, false, or true");
  }
  const localOnly = localOnlyValue === "1" || localOnlyValue === "true";
  if (localOnly && provider !== "local") {
    throw new Error("DB_LOCAL_ONLY requires DB_PROVIDER=local");
  }

  const variable = provider === "local" ? "LOCAL_DATABASE_URL"
    : consumer === "cli" && env.DATABASE_URL_UNPOOLED?.trim() ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL";
  const value = env[variable]?.trim();
  if (!value) throw new Error(`${variable} is not set`);

  let url: URL;
  let database: string;
  try {
    url = new URL(value);
    database = decodeURIComponent(url.pathname.slice(1));
    // Check escaped credentials here so malformed input cannot reach driver error logs.
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch {
    throw new Error(`${variable} must be a valid PostgreSQL URL`);
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !database
      || /[\u0000-\u001f\u007f]/u.test(database) || url.hash || url.port === "0") {
    throw new Error(`${variable} must be a valid PostgreSQL URL`);
  }

  if (provider === "local") {
    if (url.hostname !== "127.0.0.1") throw new Error("LOCAL_DATABASE_URL must use 127.0.0.1");
    if (!url.username || database.includes("/")) throw new Error("LOCAL_DATABASE_URL requires a user and database");

    // Rebuild the URL with only supported parameters. Neither driver may override the TCP target.
    const allowed = new URLSearchParams();
    for (const [key, param] of url.searchParams) {
      if (allowed.has(key) || !(key === "schema" && param === "public"
        || key === "sslmode" && param === "disable")) {
        throw new Error("LOCAL_DATABASE_URL only supports schema=public and sslmode=disable");
      }
      allowed.set(key, param);
    }
    allowed.set("sslmode", "disable");
    url.port ||= "5432";
    url.search = allowed.toString();
  }

  return {
    connectionString: provider === "local" ? url.toString() : value,
    target: { provider, host: url.hostname, port: Number(url.port || 5432), database, localOnly },
  };
}

export function describeLlmProviders(env: Environment = process.env) {
  function describe(value: string | undefined) {
    const provider = value?.trim().toLowerCase() || "openai";
    return provider === "openai" || provider === "ollama" ? provider : "invalid";
  }
  return {
    dialogue: describe(env.LLM_DIALOGUE_PROVIDER?.trim() || env.LLM_PROVIDER),
    minutes: describe(env.LLM_MINUTES_PROVIDER?.trim() || env.LLM_PROVIDER),
  };
}
