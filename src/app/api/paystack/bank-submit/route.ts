import { NextResponse } from "next/server";
import { fail, payableOrder, viewOf } from "@/lib/bank-charge";
import { checkSubmit, type SubmitKind } from "@/lib/bank-pay";
import { paystackSubmitCharge } from "@/lib/paystack";

const KINDS: SubmitKind[] = ["otp", "pin", "birthday", "phone"];
/** Answer the step Paystack asked for (OTP, PIN, birthday or phone). The charge reference comes from our database, never from the browser. */
export async function POST(req: Request) {
  const b = await req.json().catch(() => ({}));
  const kind = b?.kind as SubmitKind; const value = typeof b?.value === "string" ? b.value.trim() : "";
  if (!KINDS.includes(kind)) return fail("Invalid request.", 400);
  const bad = checkSubmit(kind, value); if (bad) return fail(bad, 400);
  const p = await payableOrder(b?.ref, b?.secret); if ("err" in p) return p.err;
  const { rec, orderId } = p;
  if (rec?.status === "paid") return NextResponse.json({ stage: "success" });
  if (rec?.charge_channel !== "bank" || !rec.provider_reference) return fail("There is no bank payment in progress for this order.", 409);
  const reference = rec.provider_reference;
  const body = kind === "otp" ? { otp: value, reference } : kind === "pin" ? { pin: value, reference } : kind === "birthday" ? { birthday: value, reference } : { phone: value.replace(/[\s-]/g, ""), reference };
  const r = await paystackSubmitCharge(kind, body);
  // A refused step (wrong OTP) is shown in Paystack's own words so the customer can retry the same step; the charge itself is still open.
  if (!r.ok) return NextResponse.json({ stage: kind, retry: true, message: typeof r.json?.message === "string" ? r.json.message.slice(0, 200) : "That was not accepted. Please check it and try again." });
  return NextResponse.json(await viewOf(orderId, reference, r.json.data));
}
