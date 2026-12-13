// What a Cardano wallet adds to let its user pay a shop's QR code through
// anyqr. Plain JavaScript over the public SDK, so it runs in a browser
// wallet, a mobile wallet's JS layer or a server alike.
//
//   const lucid = await Lucid(provider, "Mainnet");
//   lucid.selectWallet.fromAPI(await window.cardano.lace.enable());
//   await payQr({ lucid, network: "Mainnet", qrText, localPerUsd, shopPaid });
//
// The user signs three transactions: place, send the shop's code, confirm.
// Between them a merchant accepts the order and pays the shop in local money
// from their own bank app. Nothing here holds a key or talks to an anyqr
// server.
import {
  DEPLOYMENTS,
  anyqrClient,
  cancelUnaccepted,
  confirmAndRelease,
  encryptForMerchant,
  merchantAddressOf,
  minorPerMajor,
  parseQr,
  placeOrder,
  quote,
  setPaymentAddr,
} from "@qrpay/sdk";

/** The spread a merchant is offered on top of the rate, as anyqr's own pay page offers it. */
const MERCHANT_SPREAD_BPS = 200;

/**
 * Pay one QR code. Resolves when the escrow has paid the merchant.
 *
 * `localPerUsd`  the local currency per US dollar, from any source you trust.
 *                A merchant accepts only if the price suits them.
 * `amount`       for a code that leaves the amount to the payer, in major units.
 * `shopPaid`     resolves once the user says the shop has been paid (the shop's
 *                own screen shows it). Confirming releases the escrow, so it
 *                must come from the user, never from a timer.
 * `onUpdate`     progress, for the wallet's screen.
 */
export async function payQr({
  lucid,
  network,
  qrText,
  localPerUsd,
  amount,
  coin,
  shopPaid,
  onUpdate = () => {},
  acceptWindowMin = 10,
}) {
  // 1. Read the code. A bad checksum is a bad scan, not a shop.
  const shop = parseQr(qrText);
  if (!shop) throw new Error("not a payment code anyqr reads");
  if (!shop.checksumValid) throw new Error("the code's checksum is wrong: scan again");
  const major = shop.amount ?? amount;
  if (!major) throw new Error("this code leaves the amount to you: pass `amount`");

  // 2. Price it. Everything rounds up, so the escrow covers the bill and both fees.
  const scale = minorPerMajor(shop.currency);
  const fiatMinor = BigInt(Math.round(major * scale));
  const price = quote({
    fiatMinor,
    minorPerMajor: scale,
    localPerUsd,
    merchantSpreadBps: MERCHANT_SPREAD_BPS,
    protocolFeeBps: DEPLOYMENTS[network].fee.bps,
  });
  onUpdate({ step: "priced", shop: shop.payeeName ?? shop.paymentAddress, price });

  // 3. Lock the stablecoin. Merchants watching the escrow see the order now.
  const anyqr = anyqrClient(lucid, coin ? { stablecoin: coin } : {});
  const orderId = randomOrderId();
  const placed = await run(() =>
    placeOrder(anyqr).execute({
      orderId,
      usdcAmount: price.usdcUnits,
      fiatAmount: fiatMinor,
      fiatCurrency: shop.currency,
      acceptWindowMin,
      completeWindowMin: 30,
    }),
  );
  onUpdate({ step: "placed", orderId, txHash: placed.txHash });

  // 4. Wait for a merchant. Nobody within the window: take the money back.
  let order;
  try {
    order = await anyqr.waitForStatus(orderId, "Accepted", {
      timeoutMs: acceptWindowMin * 60_000,
      intervalMs: 5_000,
    });
  } catch {
    const back = await run(() => cancelUnaccepted(anyqr).execute({ orderId }));
    onUpdate({ step: "cancelled", orderId, txHash: back.txHash });
    return { orderId, outcome: "cancelled" };
  }
  onUpdate({ step: "accepted", orderId });

  // 5. Send the shop's code to that merchant, encrypted to their key: on UPI
  //    or Pix the code is enough to pay the shop, so it never goes on chain in
  //    the clear.
  const encrypted = encryptForMerchant(qrText, order.datum.merchant_pubkey);
  const sent = await run(() => setPaymentAddr(anyqr).execute({ orderId, encrypted }));
  onUpdate({ step: "code-sent", orderId, txHash: sent.txHash });

  // 6. The merchant pays the shop from their bank app. The user sees it land.
  await shopPaid({ orderId });

  // 7. Confirm, and the escrow pays the merchant in the same transaction.
  order = await anyqr.waitForOrder(orderId, (o) => o.datum.encrypted_payment_addr === encrypted, {
    describe: "the shop's code on chain",
  });
  const merchantAddress = await merchantAddressOf(order, network);
  const released = await run(() =>
    confirmAndRelease(anyqr).execute({ orderId, merchantAddress }),
  );
  onUpdate({ step: "released", orderId, txHash: released.txHash });
  return { orderId, outcome: "paid", txHash: released.txHash, price };
}

function randomOrderId() {
  return [...crypto.getRandomValues(new Uint8Array(8))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Execute a step, rebuilding once if the node refuses it for spending coins
 * the step before already spent. A provider's view of a wallet can lag a
 * block behind its last transaction; waiting a block and rebuilding is the
 * answer, not an error to show.
 */
async function run(build) {
  for (let attempt = 0; ; attempt++) {
    const r = await build();
    if (r.isOk()) return r.value;
    const said = `${r.error.message} ${r.error.cause?.message ?? r.error.cause ?? ""}`;
    if (attempt > 0 || !/TxSubmitError|BadInputsUTxO|already been included|All inputs are spent/i.test(said))
      throw r.error;
    await new Promise((ok) => setTimeout(ok, 40_000));
  }
}
