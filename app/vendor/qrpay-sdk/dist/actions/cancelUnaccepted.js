import { z } from "zod";
import { beginSpend, walletPkh, orderUnit } from "./_common.js";
import { COLLATERAL_LOVELACE, executeTx, fromTx, parseParams } from "./_prepare.js";
const Params = z.object({ orderId: z.string() });
export const cancelUnaccepted = (client) => {
    const prepare = (raw) => parseParams(Params, raw).asyncAndThen((p) => client.findOrderById(p.orderId).andThen((order) => fromTx(async () => {
        const user = await walletPkh(client.cfg.lucid);
        const userAddr = await client.cfg.lucid.wallet().address();
        return beginSpend(client, order, "CancelUnaccepted")
            .pay.ToAddress(userAddr, {
            [orderUnit(order)]: order.datum.usdc_amount,
        })
            .addSignerKey(user)
            .complete({ setCollateral: COLLATERAL_LOVELACE });
    })));
    const execute = (raw) => executeTx(prepare(raw));
    return { prepare, execute };
};
//# sourceMappingURL=cancelUnaccepted.js.map