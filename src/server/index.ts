import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { WorkbenchStore } from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4185);
const DB_PATH =
  process.env.TATEM_WORKBENCH_DB ??
  path.resolve(process.cwd(), "data", "tatem-workbench.sqlite3");

const staticClientDir = path.resolve(__dirname, "..", "..", "client");
const store = new WorkbenchStore(DB_PATH);
const app = createApp(store, staticClientDir);

const server = app.listen(PORT, HOST, () => {
  console.log(`Tatem Workspace Workbench listening at http://${HOST}:${PORT}`);
  console.log(`SQLite WAL database: ${DB_PATH}`);
});

function shutdown() {
  server.close(() => {
    store.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
