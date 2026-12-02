import { z } from "zod";
import { beginSpend, walletPkh, orderUnit } from "./_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams } from "./_prepare.js";
const Params = z.object({ orderId: z.string() });
export const refund = (client) => {
    const prepare = (raw) => parseParams(Params, raw).asyncAndThen((p) => client.findOrderById(p.orderId).andThen((order) => fromTx(async () => {
        const user = await walletPkh(client.cfg.lucid);
        const userAddr = await client.cfg.lucid.wallet().address();
        const now = Date.now();
        return beginSpend(client, order, "Refund")
            .pay.ToAddress(userAddr, {
            [orderUnit(order)]: order.datum.usdc_amount,
        })
            .addSignerKey(user)
            .validFrom(Number(order.datum.complete_deadline) + 1000)
            .validTo(now + 5 * 60_000)
            .complete({ setCollateral: COLLATERAL_LOVELACE });
    })));
    const execute = (raw) => executeTx(prepare(raw));
    return { prepare, execute };
};
//# sourceMappingURL=refund.js.map