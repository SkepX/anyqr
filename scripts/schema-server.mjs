// Serve the anyqr ACDC schemas so KERIA can resolve them.
//
// A credential names its schema by SAID, and an agent asked to issue or
// verify one fetches the schema over an OOBI. In the vLEI ecosystem that
// is what `vLEI-server` does; this is the same job for one schema, with no
// dependency to install.
//
// It serves whatever is in ./schema, keyed by filename, so a schema can
// only be served under the SAID it actually hashes to.
//
// Usage: node schema-server.mjs [port]     (default 7723, vLEI-server's)
import { createServer } from "node:http";
import { readdirSync, readFileSync } from "node:fs";

const PORT = Number(process.argv[2] ?? process.env.SCHEMA_PORT ?? 7723);
const HOST = process.env.SCHEMA_HOST_BIND ?? "127.0.0.1";
const DIR = new URL("./schema/", import.meta.url).pathname;

const schemas = new Map();
for (const f of readdirSync(DIR)) {
  if (!f.endsWith(".json")) continue;
  schemas.set(f.replace(/\.json$/, ""), readFileSync(`${DIR}${f}`, "utf8"));
}
if (schemas.size === 0) {
  console.error("no schemas in ./schema — run: node acdc-schema.mjs");
  process.exit(1);
}

createServer((req, res) => {
  // KERIA resolves a schema OOBI at /oobi/{said}. Accepting the bare SAID
  // too, because that is what a browser or curl reaches for first.
  const said = (req.url ?? "").replace(/^\/(oobi\/)?/, "").split("?")[0];
  const body = schemas.get(said);
  if (!body) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "no such schema", known: [...schemas.keys()] }));
    return;
  }
  res.writeHead(200, { "content-type": "application/schema+json" });
  res.end(body);
// HOST, not loopback. Bound to 127.0.0.1 this answers only callers
// inside its own container, so Caddy -- a different container -- gets
// connection refused and serves 502 while the server logs look
// perfectly healthy. Locally the default stays loopback, because a
// dev box should not publish a port to its network uninvited.
}).listen(PORT, HOST, () => {
  console.log(`schema server on http://${HOST}:${PORT}`);
  for (const said of schemas.keys()) console.log(`  /oobi/${said}`);
});
