import { config } from "./config.js";
import { openDb } from "./db.js";
import { getCatalog, startSimulator } from "./domain/commerce.js";
import { createApp } from "./http/app.js";

async function main() {
  const db = await openDb();
  await getCatalog(db);
  const app = createApp(db);
  const stopSim = startSimulator(db);
  const server = app.listen(config.port, () => {
    console.log(`Twiggy running on http://localhost:${config.port}`);
    console.log(`  MCP endpoint:  ${config.publicUrl.replace(/\/$/, "")}/mcp`);
    console.log(`  Database:      ${db.kind === "postgres" ? "Postgres (DATABASE_URL)" : `embedded PGlite (${config.pgliteDir})`}`);
    console.log(`  Genie (Gemini): ${config.geminiApiKey ? config.geminiModel : "disabled - set GEMINI_API_KEY in .env"}`);
  });
  const shutdown = async () => {
    stopSim();
    server.close();
    await db.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
