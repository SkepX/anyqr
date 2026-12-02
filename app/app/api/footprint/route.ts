import { NextResponse } from "next/server";
import { footprint } from "../../lib/footprint";

export const dynamic = "force-dynamic";

/**
 * The declared footprint, served so anyone can check what we claim against
 * what is on chain. Publishing it is the point: a footprint nobody can
 * fetch is an assertion, not evidence.
 */
export async function GET() {
  try {
    return NextResponse.json(footprint());
  } catch (e) {
    return NextResponse.json(
      { error: String(e instanceof Error ? e.message : e) },
      { status: 500 },
    );
  }
}
