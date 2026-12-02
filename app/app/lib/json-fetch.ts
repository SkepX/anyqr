/**
 * Read a JSON response without exploding on one that is not JSON.
 *
 * A server error, a restart, or a tunnel hiccup answers with an HTML
 * error page. Calling `.json()` on that throws
 * `Unexpected token '<', "<!doctype "...`, which tells the person
 * nothing and sends whoever debugs it looking for a parsing bug rather
 * than the failed request it actually was.
 *
 * Returns the status alongside the body so callers can report both, and
 * a readable message in place of the body when the response was not JSON.
 */
export interface JsonResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  /** Set when the response could not be read as JSON. */
  error: string | null;
}

export async function fetchJson<T>(
  input: string,
  init?: RequestInit,
): Promise<JsonResult<T>> {
  let res: Response;
  try {
    res = await fetch(input, init);
  } catch (e) {
    // Offline, DNS, a dead tunnel: never reached the server at all.
    return {
      ok: false,
      status: 0,
      data: null,
      error: `could not reach the server (${String(e instanceof Error ? e.message : e)})`,
    };
  }

  const text = await res.text();
  if (!text)
    return {
      ok: false,
      status: res.status,
      data: null,
      error: `the server returned an empty response (${res.status})`,
    };

  try {
    return { ok: res.ok, status: res.status, data: JSON.parse(text) as T, error: null };
  } catch {
    // Almost always an HTML error page. Say so, and show enough of it to
    // tell a 502 from a 404 without pasting a whole document.
    const looksHtml = /^\s*<(!doctype|html)/i.test(text);
    return {
      ok: false,
      status: res.status,
      data: null,
      error: looksHtml
        ? `the server returned an error page (${res.status}) instead of a result`
        : `the server returned something unreadable (${res.status}): ${text.slice(0, 120)}`,
    };
  }
}
