import { getAddressDetails } from "@lucid-evolution/lucid";
import { koiosUrl, type Network } from "./network.js";
import { MESSAGE_LABEL, orderIdOfMessage, stepOfMessage } from "./tag.js";
import type { StoredOrder } from "./client.js";

interface KoiosAddr {
  bech32: string;
  cred: string;
}
interface KoiosTx {
  tx_hash: string;
  metadata: Record<string, unknown> | null;
  inputs: { payment_addr: KoiosAddr; tx_hash: string; tx_index: number }[];
}

/**
 * The address to pay the merchant of an accepted order, read from the chain.
 *
 * `confirmAndRelease` pays a full address, and the datum names the merchant
 * by payment key hash only. The address is the one the merchant's own
 * wallet paid from when it accepted, so this walks the order back through
 * its escrow inputs to the transaction tagged "accept" and takes the input
 * spent with that key.
 *
 * Not just any address with the key. Anyone can make one from the
 * merchant's payment key and a stake key of their own, and a payout there is
 * the merchant's to spend but missing from their wallet's balance.
 *
 * Asks Koios, which needs no key. A web page cannot reach Koios directly
 * (it answers no cross-origin requests), so pass `koios` as a proxy of your
 * own there; a wallet extension or a server can use the default.
 */
export async function merchantAddressOf(
  order: StoredOrder,
  network: Network,
  opts: { koios?: string; fetch?: typeof fetch } = {},
): Promise<string> {
  const merchant = order.datum.merchant;
  if (!merchant) throw new Error(`order ${order.datum.order_id} has not been accepted`);
  const base = (opts.koios ?? koiosUrl(network)).replace(/\/$/, "");
  const get = opts.fetch ?? fetch;
  const script = getAddressDetails(order.utxo.address).paymentCredential?.hash;

  // Each state change spends the order and writes it back, so the escrow
  // input of each transaction leads to the one before. An order is at most
  // a few steps past its accept (set-addr, mark-paid, dispute).
  let txHash = order.utxo.txHash;
  for (let hop = 0; hop < 8; hop++) {
    const r = await get(`${base}/tx_info`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ _tx_hashes: [txHash], _inputs: true, _metadata: true }),
    });
    if (!r.ok) throw new Error(`Koios tx_info answered ${r.status}`);
    const [tx] = (await r.json()) as KoiosTx[];
    if (!tx) throw new Error(`Koios does not know transaction ${txHash} yet`);
    const msg = tx.metadata?.[String(MESSAGE_LABEL)];
    if (stepOfMessage(msg) === "accept" && orderIdOfMessage(msg) === order.datum.order_id) {
      const paid = tx.inputs.find((i) => i.payment_addr.cred === merchant);
      if (!paid)
        throw new Error(`the accept ${txHash} spent nothing from the merchant ${merchant}`);
      return paid.payment_addr.bech32;
    }
    const previous = tx.inputs.find((i) => i.payment_addr.cred === script);
    if (!previous) throw new Error(`no accept found behind order ${order.datum.order_id}`);
    txHash = previous.tx_hash;
  }
  throw new Error(`no accept within 8 steps of order ${order.datum.order_id}`);
}
