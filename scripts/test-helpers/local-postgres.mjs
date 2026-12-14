import { Client } from "pg";
import { tsLoader } from "./load-ts.mjs";

const { resolveDatabaseConfig } = tsLoader()("lib/db-config.ts");

export function testDatabaseConfig(env = process.env) {
  const app = resolveDatabaseConfig("app", env);
  const cli = resolveDatabaseConfig("cli", env);
  const { provider, host, port, database, localOnly } = app.target;
  if (provider !== "local" || host !== "127.0.0.1" || port !== 55432 || database !== "acp_test"
      || !localOnly || app.connectionString !== cli.connectionString) {
    throw new Error("Tests require DB_LOCAL_ONLY and the same 127.0.0.1:55432/acp_test for app and CLI");
  }
  return app;
}

export async function verifyTestDatabase(config) {
  const client = new Client({ connectionString: config.connectionString, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    const { rows: [server] } = await client.query(`
      SELECT current_database() AS database, host(inet_server_addr()) AS host,
             inet_server_port() AS port, current_setting('server_version_num')::int / 10000 AS major,
             pg_encoding_to_char(encoding) AS encoding,
             (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AS privileged,
             pg_get_userbyid(datdba) = current_user AS database_owner
      FROM pg_database, pg_roles
      WHERE datname = current_database() AND rolname = current_user
    `);
    if (server?.database !== "acp_test" || server.host !== "127.0.0.1" || server.port !== 55432
        || server.major !== 17 || server.encoding !== "UTF8" || server.privileged || !server.database_owner) {
      throw new Error("unexpected server identity or role privileges");
    }
  } catch (error) {
    throw new Error(`Could not verify PG17 acp_test on 127.0.0.1:55432 (${error?.code ?? "identity_check"})`);
  } finally {
    await client.end();
  }
}
