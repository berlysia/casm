// Run in the fixture's temporary HOME so the handler and its git subprocesses share it.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createWebHandler } from "../../src/project/web/server.ts";
import { createEnrollToken } from "../../src/project/web/credentials.ts";
import { seed } from "./seed.ts";

const [dir, repo] = process.argv.slice(2) as [string, string];
seed(dir, repo);

const home = process.env.HOME!;
const key = join(home, "key.pem");
const cert = join(home, "cert.pem");
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-keyout",
    key,
    "-out",
    cert,
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=DNS:localhost",
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);

const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) });
server.on("tlsClientError", (error) => {
  console.error("Playwright localhost TLS handshake failed:", error.message);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address() as AddressInfo;
const owner = "owner@example.test";
const handler = await createWebHandler(
  dir,
  {
    owner,
    host: "localhost",
    httpsPort: port,
    port,
    notify: { ntfy: null },
  },
  {
    // The CLIs are not installed here; agy offers two models, the others none.
    listModels: async (agent) => ({
      models:
        agent === "agy"
          ? [
              { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
              { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
            ]
          : [],
    }),
  },
);
server.on("request", (req, res) => {
  // Stand in for Tailscale Serve. Host and Origin still come from the browser.
  req.headers["tailscale-user-login"] = owner;
  handler(req, res);
});
process.on("disconnect", () => {
  server.close();
  server.closeAllConnections();
});
process.send!({ origin: `https://localhost:${port}`, token: createEnrollToken(dir) });
