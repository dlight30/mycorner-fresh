import { NextResponse } from "next/server";
import { currentState, fail, payableOrder } from "@/lib/bank-charge";
/** Poll an in-progress bank payment. Success only ever means "verified with Paystack and settled in our database". */
export async function POST(req: Request) {
  const b = await req.json().catch(() => ({}));
  const p = await payableOrder(b?.ref, b?.secret); if ("err" in p) return p.err;
  const { rec, orderId } = p;
  if (rec?.status === "paid") return NextResponse.json({ stage: "success" });
  if (rec?.charge_channel !== "bank" || !rec.provider_reference) return fail("There is no bank payment in progress for this order.", 409);
  const s = await currentState(orderId, rec.provider_reference);
  return NextResponse.json(s.view ?? { stage: "pending", message: "Waiting for your bank to confirm." });
}
