/**
 * The message tag every anyqr transaction carries.
 *
 * WHY. Adoption is measured from a declared footprint, and a transaction
 * has to be attributable to this project to be counted. The escrow script
 * address identifies the escrow transactions, but a tag does two further
 * things: it survives a script-hash change, and it says WHICH step of the
 * flow a transaction is — which is what turns a pile of script spends into
 * a per-epoch table anyone can reconcile.
 *
 * HOW. CIP-20 transaction messages, metadata label 674: `{msg: [...]}`,
 * each line at most 64 bytes of UTF-8, at least one line. Using the
 * registered label rather than inventing one means existing explorers
 * already display it.
 *
 * THE LINE LAYOUT is positional, and the tag's version is what makes that
 * safe to rely on:
 *
 *   msg[0]  the tag, "anyqr/1" — the thing to declare in the footprint
 *   msg[1]  the flow step
 *   msg[2]  the order id, when the transaction belongs to an order
 *   msg[3]  on `resolve` only: the SHA-256 of the evidence record the
 *           resolvers decided on, or "no-evidence". Their signatures cover
 *           it, so every ruling commits on chain to exactly what it was
 *           based on — see `evidenceOfMessage`.
 *
 * The order id is unprefixed because it has to be. `placeOrder` permits an
 * id of up to 64 hex characters, which fills a CIP-20 line exactly — any
 * prefix at all would push it over the 64-byte limit, and truncating the id
 * would break the only thing it is there for, joining a trade's
 * transactions together. Bump the version before changing this layout.
 */
import type { Action } from "./types.js";

/** CIP-20 transaction message label. */
export const MESSAGE_LABEL = 674;

/** The declared tag. Changing this breaks attribution — don't. */
export const TAG = "anyqr/1";

/** CIP-20 caps each message line at 64 bytes of UTF-8. */
const MAX_LINE_BYTES = 64;

/**
 * Which step of the flow a transaction is.
 *
 * Deliberately not the redeemer's own spelling: these names are a public
 * interface for whoever reconciles the numbers, and they should stay
 * readable even if the on-chain constructors are renamed.
 */
export type FlowStep =
  | "place"
  | "accept"
  | "set-addr"
  | "mark-paid"
  | "confirm-release"
  | "complete"
  | "cancel"
  | "refund"
  | "dispute"
  | "resolve"
  | "timeout-refund"
  | "identity"
  | "quote";

/**
 * Every `Action` constructor, mapped to the step it performs.
 *
 * Exhaustive by construction: the keys are the Aiken constructor names, and
 * a test asserts this map covers the validator's `Action` type exactly. Add
 * a redeemer without a step here and that test fails rather than the
 * transaction going out untagged.
 */
export const STEP_BY_REDEEMER: Record<string, FlowStep> = {
  Accept: "accept",
  SetPaymentAddr: "set-addr",
  MarkPaid: "mark-paid",
  Complete: "complete",
  CancelUnaccepted: "cancel",
  Refund: "refund",
  RaiseDispute: "dispute",
  Resolve: "resolve",
  ConfirmAndRelease: "confirm-release",
  TimeoutRefund: "timeout-refund",
};

/**
 * Steps that are not escrow redeemers.
 *
 * `place` pays INTO the script rather than spending it, and `identity` and
 * `quote` are metadata transactions that touch no escrow at all — so none
 * of them appears in `STEP_BY_REDEEMER`, and a reader has to admit them
 * explicitly rather than by looking up a redeemer.
 */
export const NON_REDEEMER_STEPS: readonly FlowStep[] = [
  "place",
  "identity",
  "quote",
];

/** The constructor name of a redeemer value, whatever its shape. */
export function redeemerName(redeemer: typeof Action): string {
  if (typeof redeemer === "string") return redeemer;
  const keys = Object.keys(redeemer as Record<string, unknown>);
  if (keys.length !== 1)
    throw new Error(
      `expected a single-constructor redeemer, got keys ${JSON.stringify(keys)}`,
    );
  return keys[0];
}

/** The flow step a redeemer performs. */
export function stepOfRedeemer(redeemer: typeof Action): FlowStep {
  const name = redeemerName(redeemer);
  const step = STEP_BY_REDEEMER[name];
  if (!step)
    throw new Error(
      `redeemer ${name} has no flow step — add it to STEP_BY_REDEEMER so the ` +
        "transaction is not published untagged",
    );
  return step;
}

const utf8Length = (s: string): number => new TextEncoder().encode(s).length;

/**
 * CIP-20 metadata for one anyqr transaction.
 *
 * `orderId` is included where there is one, so an indexer can group the
 * three transactions of a trade without reading datums.
 */
export function messageMetadata(
  step: FlowStep,
  orderId?: string,
  extra: readonly string[] = [],
): { msg: string[] } {
  if (extra.length && !orderId)
    throw new Error("extra message lines follow the order id, so they need one");
  const lines = [TAG, step];
  if (orderId) lines.push(orderId, ...extra);
  for (const line of lines) {
    const n = utf8Length(line);
    if (n > MAX_LINE_BYTES)
      throw new Error(
        `CIP-20 message lines cap at ${MAX_LINE_BYTES} bytes, "${line.slice(0, 20)}…" is ${n}`,
      );
  }
  return { msg: lines };
}

/** True if a transaction's label-674 metadata is one of ours. */
export function isAnyqrMessage(meta: unknown): boolean {
  const msg = (meta as { msg?: unknown } | null | undefined)?.msg;
  return Array.isArray(msg) && msg[0] === TAG;
}

/** Every step a tagged transaction may claim to be. */
export const ALL_STEPS: readonly FlowStep[] = [
  ...(Object.values(STEP_BY_REDEEMER) as FlowStep[]),
  ...NON_REDEEMER_STEPS,
];

/** The flow step a tagged transaction reports, or null if not ours. */
export function stepOfMessage(meta: unknown): FlowStep | null {
  if (!isAnyqrMessage(meta)) return null;
  const step = (meta as { msg: string[] }).msg[1] as FlowStep;
  return (ALL_STEPS as string[]).includes(step) ? step : null;
}

/** The order id a tagged transaction reports, or null if it has none. */
export function orderIdOfMessage(meta: unknown): string | null {
  if (!isAnyqrMessage(meta)) return null;
  return (meta as { msg: string[] }).msg[2] ?? null;
}

/**
 * The evidence hash a `resolve` transaction committed to, or null.
 *
 * "no-evidence" reads as null too: a ruling made without a proof is a
 * legitimate outcome (the merchant never produced one), and it is the
 * absence a reader wants to see.
 */
export function evidenceOfMessage(meta: unknown): string | null {
  if (stepOfMessage(meta) !== "resolve") return null;
  const line = (meta as { msg: string[] }).msg[3];
  return line && /^[0-9a-f]{64}$/.test(line) ? line : null;
}
