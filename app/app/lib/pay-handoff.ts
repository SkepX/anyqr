/**
 * How the scanner hands a shop to the pay page: its payment ID, name,
 * amount, currency and, for most codes, the code itself.
 *
 * Never in a query string. That reached the web host's request logs, on
 * the navigation and on every reload of the pay page. It travels after "#",
 * which browsers never send, and in this tab's storage, because a
 * navigation inside the app renders the pay page before the address bar
 * shows the new "#": read from the address alone, every scanned shop
 * arrived blank (found by smoke-corridors.mjs on Preprod, 6 Dec 2026).
 */

const KEY = "anyqr.pay.handoff";

/** Remember the hand-off for this tab; returns what goes after "#". */
export function handOff(qs: URLSearchParams): string {
  const s = qs.toString();
  try {
    sessionStorage.setItem(KEY, s);
  } catch {
    /* storage blocked: a reload still reads the "#" */
  }
  return s;
}

/**
 * The hand-off, in the browser only: the "#" when the address bar has it
 * (a reload, a shared link), then an old-style query string, then this
 * tab's storage (the navigation from /scan).
 */
export function handedOff(search: URLSearchParams): URLSearchParams {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  if (fragment.has("pa")) return fragment;
  if (search.has("pa")) return search;
  try {
    return new URLSearchParams(sessionStorage.getItem(KEY) ?? "");
  } catch {
    return search;
  }
}
