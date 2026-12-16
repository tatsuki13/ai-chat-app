export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { resolveDatabaseConfig } = await import("./lib/db-config");
    const { describeLlmConfiguration } = await import("./lib/ai/provider");
    console.info("[app startup]", {
      database: resolveDatabaseConfig("app").target,
      llm: describeLlmConfiguration(),
    });
  }
}
