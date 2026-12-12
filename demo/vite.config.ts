import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { defineConfig, type Plugin } from "vite";

const LOG_DIR = join(import.meta.dirname, "logs");
const VERSION = (JSON.parse(readFileSync(join(import.meta.dirname, "package.json"), "utf8")) as { version: string }).version;
const MAX_BYTES = 50 * 1024 * 1024;

function saveLogsToDisk(): Plugin {
  return {
    name: "human-pulse-save-logs",
    configureServer(server) {
      server.middlewares.use("/api/log", (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) {
            res.statusCode = 413;
            res.end();
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          try {
            const log = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            log.server = { receivedAt: new Date().toISOString(), remoteAddress: req.socket.remoteAddress };
            mkdirSync(LOG_DIR, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const result = typeof log.result?.outcome === "string" ? log.result.outcome.replace(/[^a-z-]/gi, "") : "run";
            const file = `${stamp}-${result}.json`;
            writeFileSync(join(LOG_DIR, file), JSON.stringify(log, null, 1));
            server.config.logger.info(`[human-pulse] saved logs/${file} (${Math.round(size / 1024)} KB)`);
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ saved: `logs/${file}` }));
          } catch (err) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: String(err) }));
          }
        });
      });
    },
  };
}

export default defineConfig({
  plugins: [saveLogsToDisk()],
  define: { __APP_VERSION__: JSON.stringify(VERSION) },
  server: { port: 5173, strictPort: true },
});
