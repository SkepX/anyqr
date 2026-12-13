import type { NextConfig } from "next";

/**
 * Refuse to build a mainnet bundle that carries test affordances.
 *
 * NEXT_PUBLIC_ variables are inlined into the client bundle at build time,
 * so a runtime "not on mainnet" check is too late for a seed: the bytes are
 * already public the moment the page loads. The only safe place to stop
 * them is here, before the bundle exists.
 */
function assertMainnetSafe() {
  const net = (v?: string) => v?.trim().toLowerCase();
  const server = net(process.env.CARDANO_NETWORK);
  const client = net(process.env.NEXT_PUBLIC_CARDANO_NETWORK);
  if (server && client && server !== client)
    throw new Error(
      `CARDANO_NETWORK (${server}) and NEXT_PUBLIC_CARDANO_NETWORK (${client}) disagree; the browser and the server would be on different chains`,
    );
  if (server !== "mainnet" && client !== "mainnet") return;
  const forbidden = [
    "NEXT_PUBLIC_DEMO_WALLET",
    "NEXT_PUBLIC_DEMO_SEED_BUYER",
    "NEXT_PUBLIC_DEMO_SEED_BUYER2",
    "NEXT_PUBLIC_DEMO_SEED_BUYER3",
    "NEXT_PUBLIC_DEMO_SEED_BUYER4",
    "NEXT_PUBLIC_DEMO_SEED_BUYER5",
    "NEXT_PUBLIC_DEMO_SEED_MERCHANT",
    "NEXT_PUBLIC_DEMO_SEED_RESOLVER1",
    "NEXT_PUBLIC_DEMO_SEED_RESOLVER2",
    "NEXT_PUBLIC_ENABLE_CLAIMS_TEST",
    "ALLOW_ANY_RECLAIM_PROVIDER",
    "KERI_ALLOW_NO_WITNESSES",
    "ADMIN_SEED",
    "RELAYER_SEED",
  ].filter((k) => process.env[k]?.trim());
  if (forbidden.length)
    throw new Error(`refusing to build for mainnet with test settings present: ${forbidden.join(", ")}`);
}
assertMainnetSafe();

const nextConfig: NextConfig = {
  env: {
    // Unique per build — /api/version serves it so open tabs can detect
    // a new deploy and reload themselves (CLI deploys don't set git SHAs).
    NEXT_PUBLIC_BUILD_AT: String(Date.now()),
  },
  serverExternalPackages: [
    "@lucid-evolution/lucid",
    "@lucid-evolution/utils",
    "@lucid-evolution/plutus",
    "@lucid-evolution/wallet",
    "@lucid-evolution/provider",
    "@anastasia-labs/cardano-multiplatform-lib-nodejs",
    "@qrpay/sdk",
    // Reclaim's result verifier pulls in a native regex engine (re2) and
    // zk circuits it reads from disk at runtime; neither can be bundled.
    "@reclaimprotocol/client",
    "@reclaimprotocol/attestor-core",
    "@reclaimprotocol/zk-symmetric-crypto",
    "re2",
  ],
  // Vercel runs Node with --no-experimental-detect-module, so a .js file
  // is CommonJS unless a package.json says otherwise. esprima-next ships
  // its ESM build as plain .js with no such marker; the Reclaim client
  // imports it by name and failed to load on Vercel ("esprima-next does
  // not provide an export named 'ArrayExpression'"), taking every dispute
  // route down. patches/esprima-next@5.8.4.patch adds the marker; this
  // makes sure the function ships it, which the trace alone did not.
  outputFileTracingIncludes: {
    "/api/**/*": ["./node_modules/.pnpm/esprima-next@*/node_modules/esprima-next/dist/esm/package.json"],
  },
};

export default nextConfig;
