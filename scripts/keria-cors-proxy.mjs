// A CORS shim in front of a local KERIA, so a BROWSER can reach it.
//
// WHY THIS EXISTS. KERIA's admin API answers a CORS preflight with 401
// and no Access-Control-Allow-Origin, because its auth middleware runs
// before anything adds CORS headers. signify-ts signs every request, and
// those signatures travel in custom headers, which is precisely what
// makes a request non-simple and forces a preflight. So every signed call
// from a browser is blocked before it is sent — the page sees only
// "Failed to fetch", and nothing reaches KERIA's logs.
//
// Production already solved this: deploy/keria/Caddyfile intercepts
// OPTIONS and answers it itself. Local development had no proxy at all,
// so the browser path could never work and was never tested — every
// identity suite runs in node, where CORS does not apply. That gap hid a
// completely non-functional merchant identity flow behind a green suite.
//
// This gives local the same shape as production. It adds no authority:
// CORS decides which ORIGIN may send a request, never who may act. KERIA
// still rejects anything whose signature does not verify.
//
//   node scripts/keria-cors-proxy.mjs
//     3911 -> 3901 (admin, the one the browser signs against)
//     3913 -> 3903 (boot)
import { createServer, request as httpRequest } from "node:http";

const PAIRS = [
  // Overridable, because this machine may already be running another KERI
  // stack on the default ports — Veridian's compose, for instance. Pass
  // KERIA_ADMIN / KERIA_BOOT to point the shim at ours instead.
  {
    listen: Number(process.env.CORS_ADMIN_LISTEN ?? 3911),
    target: Number(process.env.KERIA_ADMIN ?? 3901),
    name: "admin",
  },
  {
    listen: Number(process.env.CORS_BOOT_LISTEN ?? 3913),
    target: Number(process.env.KERIA_BOOT ?? 3903),
    name: "boot",
  },
];

/** Mirror the caller's origin rather than "*", because signify sends
 *  credentials and "*" is rejected with credentialed requests. */
function cors(res, origin) {
  res.setHeader("Access-Control-Allow-Origin", origin ?? "*");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Expose-Headers", "*");
}

for (const { listen, target, name } of PAIRS) {
  createServer((req, res) => {
    const origin = req.headers.origin;

    // Answer the preflight here, before KERIA's auth can 401 it.
    if (req.method === "OPTIONS") {
      cors(res, origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        req.headers["access-control-request-headers"] ?? "*",
      );
      res.setHeader("Access-Control-Max-Age", "3600");
      res.writeHead(204);
      res.end();
      return;
    }

    // Everything else is forwarded untouched. Node parses the upstream
    // response, so the status and headers are whatever KERIA actually
    // said — an earlier version parsed the socket by hand and turned
    // KERIA's 401 into a 200, which is exactly the kind of lie a proxy
    // in front of an auth boundary must never tell.
    const headers = { ...req.headers, host: `127.0.0.1:${target}` };
    const upstream = httpRequest(
      { host: "127.0.0.1", port: target, path: req.url, method: req.method, headers },
      (up) => {
        for (const [k, v] of Object.entries(up.headers))
          if (!/^(access-control-|connection|keep-alive)/i.test(k)) res.setHeader(k, v);
        cors(res, origin);
        res.writeHead(up.statusCode ?? 502);
        up.pipe(res);
      },
    );
    upstream.on("error", (e) => {
      if (!res.headersSent) {
        cors(res, origin);
        res.writeHead(502, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: `keria ${name} unreachable: ${e.message}` }));
    });
    req.pipe(upstream);
  }).listen(listen, "127.0.0.1", () =>
    console.log(`keria ${name}: http://127.0.0.1:${listen} -> ${target}`),
  );
}
