import { NextResponse } from "next/server";
import { currentState, fail, payBanks, payableOrder, viewOf } from "@/lib/bank-charge";
import { cleanAccount, isLive, validAccount, validBankCode } from "@/lib/bank-pay";
import { paystackCharge, paystackMode } from "@/lib/paystack";

/** Start (or safely resume) a Pay with Bank charge for one order. One-time orders only: this never touches subscriptions. */
export async function POST(req: Request) {
  const b = await req.json().catch(() => ({}));
  const bankCode = b?.bank_code; const account = typeof b?.account_number === "string" ? cleanAccount(b.account_number) : "";
  if (!validBankCode(bankCode)) return fail("Choose your bank.", 400);
  if (!validAccount(account)) return fail("Enter your 10-digit account number.", 400);
  const p = await payableOrder(b?.ref, b?.secret); if ("err" in p) return p.err;
  const { o, admin, orderId, businessId, rec } = p;

  // The bank must be one Paystack currently lists for Pay with Bank (never a client-supplied code we have not seen).
  const list = await payBanks();
  if (!list.banks.length) return fail("Could not load banks. Please try again.", 502);
  if (!list.banks.some((x) => x.code === bankCode)) return fail("That bank is not available for this payment.", 400);

  const { data: st } = await admin.from("business_delivery_settings").select("allow_online, paystack_subaccount_code").eq("user_id", businessId).single();
  if (!st?.allow_online) return fail("This business has turned off online payment.", 409);
  const sub = st.paystack_subaccount_code as string | null;
  if (paystackMode() === "live" && !sub) return fail("Online payment is not set up for this business yet.", 409);

  if (rec?.status === "paid") return NextResponse.json({ stage: "success" });
  // If an earlier bank charge exists, ask Paystack where it is. Never start a second debit while one could still complete.
  if (rec?.charge_channel === "bank" && rec.provider_reference) {
    const s = await currentState(orderId, rec.provider_reference);
    if (s.view?.stage === "success") return NextResponse.json(s.view);
    if (s.view && isLive(s.view.stage)) return NextResponse.json({ ...s.view, resumed: true });
    if (!s.view && !s.notFound) return fail("We could not confirm your earlier attempt yet. Wait a moment and try again.", 409);
  }

  const { data: bps } = await admin.rpc("plan_commission_bps", { uid: businessId });
  const amount = Math.round(Number(o.total) * 100);
  const fee = sub ? Math.round((amount * ((bps as number) ?? 0)) / 10000) : 0;
  const reference = `MCPS-${o.ref}-${crypto.randomUUID().slice(0, 8)}`;
  const { data: claim } = await admin.rpc("claim_bank_charge", { p_order: orderId, p_expected_ref: rec?.provider_reference ?? null, p_new_ref: reference });
  if (claim === "already_paid") return NextResponse.json({ stage: "success" });
  if (claim === "conflict") return fail("A payment for this order is already being started. Wait a moment and check again.", 409);
  if (claim !== "claimed") return fail("This order cannot be paid online.", 409);

  const r = await paystackCharge({
    email: o.customer_email, amount, currency: "NGN", reference,
    bank: { code: bankCode, account_number: account },
    metadata: { order_ref: o.ref, channel: "pay_with_bank" },
    ...(sub ? { subaccount: sub, bearer: process.env.PAYSTACK_FEE_BEARER ?? "subaccount", ...(fee > 0 ? { transaction_charge: fee } : {}) } : {}),
  });
  if (!r.ok) { const m = typeof r.json?.message === "string" ? r.json.message.slice(0, 200) : ""; return NextResponse.json({ stage: "failed", message: m || "We could not start this bank payment. Check your details and try again." }); }
  return NextResponse.json(await viewOf(orderId, reference, r.json.data));
}
