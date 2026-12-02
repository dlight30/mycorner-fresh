import { NextResponse } from "next/server";
import { payBanks } from "@/lib/bank-charge";
import { paystackReady } from "@/lib/paystack";
/** Public, read-only: the banks Paystack says customers can pay from. No secret ever leaves the server. */
export async function GET() {
  if (!paystackReady()) return NextResponse.json({ error: "Online payment is not available right now." }, { status: 503 });
  const r = await payBanks();
  if (!r.ok && !r.banks.length) return NextResponse.json({ error: "Could not load banks. Please try again." }, { status: 502 });
  if (!r.ok) return NextResponse.json({ error: "The bank list is incomplete right now. Please try again." }, { status: 502 });
  return NextResponse.json({ banks: r.banks });
}
