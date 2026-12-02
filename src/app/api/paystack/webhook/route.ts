import { NextResponse } from "next/server";
import { settleByReference, validSignature } from "@/lib/paystack";
import { settleRenewalFromCharge, settleSubscriptionByReference } from "@/lib/billing";
import { adminClient } from "@/lib/supabase/admin";
export async function POST(req: Request) {
  const raw = await req.text();
  if (!validSignature(raw, req.headers.get("x-paystack-signature"))) return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  let ev; try { ev = JSON.parse(raw); } catch { return NextResponse.json({ error: "Bad payload" }, { status: 400 }); }
  const d = ev.data ?? {}; const eid = `evt:${d.id ?? d.reference ?? d.subscription_code ?? Date.now()}`; let retry = false;
  switch (ev.event) {
    case "charge.success": {
      const ref = String(d.reference ?? ""); let r = "ignored";
      if (ref.startsWith("MCSUB-")) r = await settleSubscriptionByReference(ref, eid);
      else if (ref.startsWith("MCPS-")) r = await settleByReference(ref, eid);
      else if (d.plan?.plan_code && d.customer?.customer_code) r = await settleRenewalFromCharge(d, eid);
      if (["error", "verify_failed", "ongoing", "pending", "processing", "queued"].includes(r)) retry = true; break;
    }
    case "subscription.create": { // 0 = the payment is not settled yet (this event beat charge.success): ask Paystack to retry so the codes are not lost and cancelling can stop the charges
      const { data: saved, error } = await adminClient().rpc("save_paystack_codes", { p_customer_code: d.customer?.customer_code, p_subscription_code: d.subscription_code, p_email_token: d.email_token, p_email: d.customer?.email, p_plan_code: d.plan?.plan_code ?? null });
      if (error || saved === 0) retry = true; break;
    }
    case "invoice.payment_failed": if (d.customer?.customer_code) await adminClient().rpc("mark_past_due", { p_customer_code: d.customer.customer_code, p_subscription_code: d.subscription?.subscription_code ?? null }); break;
    case "subscription.disable": case "subscription.not_renew":
      await adminClient().from("subscriptions").update({ status: "cancelled", cancel_at_period_end: true, cancelled_at: new Date().toISOString() }).eq("paystack_subscription_code", d.subscription_code).eq("status", "active"); break;
  }
  return retry ? NextResponse.json({ error: "retry" }, { status: 500 }) : NextResponse.json({ ok: true });
}
