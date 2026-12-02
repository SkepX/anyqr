import { NextResponse } from "next/server";
import { errorResponse, findOrder, readEvents, summarise } from "../../../lib/disputes";

export const dynamic = "force-dynamic";

/** A dispute's public state: no shop and no alert, only where it stands. */
export async function GET(req: Request) {
  try {
    const orderId = new URL(req.url).searchParams.get("orderId") ?? "";
    const order = await findOrder(orderId);
    return NextResponse.json(summarise(order, await readEvents(order.orderId)));
  } catch (e) {
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
