import "server-only";

/**
 * A fixed-window request limit, per key, in this server instance's memory.
 *
 * A floor, not a wall: each instance counts on its own, so a burst spread
 * across instances gets through several times. It stops one client
 * hammering one instance, which is the common case. The wall is a Vercel
 * Firewall rate-limit rule on /api/* (docs/MAINNET.md).
 */
const windows = new Map<string, { start: number; count: number }>();

/** Whether this request is within the limit; counts it if so. */
export function allow(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  if (windows.size > 50_000)
    for (const [k, w] of windows) if (now - w.start >= windowMs) windows.delete(k);
  const w = windows.get(key);
  if (!w || now - w.start >= windowMs) {
    windows.set(key, { start: now, count: 1 });
    return true;
  }
  if (w.count >= max) return false;
  w.count++;
  return true;
}

/** The caller's address as the platform reports it. */
export function clientIp(req: Request): string {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown"
  );
}
