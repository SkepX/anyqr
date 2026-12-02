import { z } from "zod";
import { beginSpend, feeAddress, releaseSplit, walletPkh, orderUnit } from "./_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams } from "./_prepare.js";
const Params = z.object({ orderId: z.string() });
export const complete = (client) => {
    const prepare = (raw) => parseParams(Params, raw).asyncAndThen((p) => client.findOrderById(p.orderId).andThen((order) => fromTx(async () => {
        const merchant = await walletPkh(client.cfg.lucid);
        const merchantAddr = await client.cfg.lucid.wallet().address();
        const now = Date.now();
        const { merchantUnits, feeUnits } = releaseSplit(order);
        let tx = beginSpend(client, order, "Complete").pay.ToAddress(merchantAddr, { [orderUnit(order)]: merchantUnits });
        if (feeUnits > 0n)
            tx = tx.pay.ToAddress(feeAddress(client), {
                [orderUnit(order)]: feeUnits,
            });
        return tx
            .addSignerKey(merchant)
            .validFrom(Number(order.datum.dispute_deadline) + 1000)
            .validTo(now + 5 * 60_000)
            .complete({ setCollateral: COLLATERAL_LOVELACE });
    })));
    const execute = (raw) => executeTx(prepare(raw));
    return { prepare, execute };
};
//# sourceMappingURL=complete.js.map