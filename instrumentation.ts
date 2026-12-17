export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { describeLlmProviders, resolveDatabaseConfig } = await import("./lib/db-config");
    console.info("[app startup]", {
      database: resolveDatabaseConfig("app").target,
      llmProviders: describeLlmProviders(),
    });
  }
}
