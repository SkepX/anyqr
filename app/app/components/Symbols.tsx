"use client";
import { useEffect, useState } from "react";
import { fetchConfig, type QrpayBrowserConfig } from "../lib/client-sdk";

/**
 * Names that depend on the network, rendered from the server's config.
 *
 * Every page used to say "tUSDM" and "preprod" in its markup, which would
 * have been the first thing wrong on mainnet. These read the configured
 * network instead, and render nothing until they know it rather than
 * guess.
 */
function useConfig(): QrpayBrowserConfig | null {
  const [cfg, setCfg] = useState<QrpayBrowserConfig | null>(null);
  useEffect(() => {
    let live = true;
    fetchConfig()
      .then((c) => live && setCfg(c))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return cfg;
}

/** The stablecoin's symbol: "USDM" on mainnet, "tUSDM" on a testnet. */
export function Stable() {
  return <>{useConfig()?.symbols.stable ?? ""}</>;
}

/** "Preprod", "Preview" or "Mainnet". */
export function NetworkName() {
  return <>{useConfig()?.network ?? ""}</>;
}

/** A small pill naming the testnet; nothing at all on mainnet. */
export function TestnetPill({ className = "" }: { className?: string }) {
  const net = useConfig()?.network;
  if (!net || net === "Mainnet") return null;
  return <span className={`pill ${className}`}>{net.toLowerCase()}</span>;
}

/** The symbol of one order's coin, e.g. "USDCx"; the default's if unknown. */
export function CoinSymbol({ coin }: { coin?: { policyId: string; assetName: string } | null }) {
  const cfg = useConfig();
  if (!cfg) return null;
  const hit = cfg.stablecoins.find(
    (c) => c.policyId === coin?.policyId && c.assetName === coin?.assetName,
  );
  return <>{hit?.symbol ?? cfg.symbols.stable}</>;
}

/** Every accepted coin, for copy that is about all of them: "USDM or USDCx". */
export function StableList() {
  const cfg = useConfig();
  if (!cfg) return null;
  const s = cfg.stablecoins.map((c) => c.symbol);
  return <>{s.length > 1 ? `${s.slice(0, -1).join(", ")} or ${s.at(-1)}` : s[0]}</>;
}
