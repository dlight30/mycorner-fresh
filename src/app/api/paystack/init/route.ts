import { NextResponse } from "next/server";
import { requestOrigin } from "@/lib/origin";
import { createClient } from "@/lib/supabase/server";
import { adminClient } from "@/lib/supabase/admin";
import { paystackInit, paystackMode, paystackReady } from "@/lib/paystack";
export async function POST(req: Request) {
  const { ref, secret } = await req.json().catch(() => ({}));
  if (typeof ref !== "string" || typeof secret !== "string") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  if (!paystackReady()) return NextResponse.json({ error: "Online payment is not available right now." }, { status: 503 });
  const { data: o } = await createClient().rpc("get_order", { p_ref: ref, p_secret: secret });
  if (!o) return NextResponse.json({ error: "Order not found." }, { status: 404 });
  if (o.payment_method !== "paystack" || o.payment_status === "paid" || o.status === "cancelled") return NextResponse.json({ error: "This order cannot be paid online." }, { status: 409 });
  if (o.currency !== "NGN" || !o.customer_email) return NextResponse.json({ error: "Online payment needs an NGN order and an email address." }, { status: 422 });
  const admin = adminClient();
  const { data: row } = await admin.from("orders").select("id, business_id").eq("ref", o.ref).single();
  const { data: st } = await admin.from("business_delivery_settings").select("allow_online, paystack_subaccount_code").eq("user_id", row!.business_id).single();
  if (!st?.allow_online) return NextResponse.json({ error: "This business has turned off online payment." }, { status: 409 });
  const sub = st.paystack_subaccount_code as string | null;
  // Live mode may only run with an approved seller subaccount so seller funds never sit in the platform account.
  if (paystackMode() === "live" && !sub) return NextResponse.json({ error: "Online payment is not set up for this business yet." }, { status: 409 });
  const { data: bps } = await admin.rpc("plan_commission_bps", { uid: row!.business_id });
  const amount = Math.round(Number(o.total) * 100);
  const fee = sub ? Math.round((amount * ((bps as number) ?? 0)) / 10000) : 0;
  const reference = `MCPS-${o.ref}-${crypto.randomUUID().slice(0, 8)}`;
  const base = requestOrigin(req);
  const r = await paystackInit({ email: o.customer_email, amount, currency: "NGN", reference, callback_url: `${base}/order/${o.ref}${secret.length > 40 ? `?t=${secret}` : ""}`, metadata: { order_ref: o.ref }, ...(sub ? { subaccount: sub, bearer: process.env.PAYSTACK_FEE_BEARER ?? "subaccount", ...(fee > 0 ? { transaction_charge: fee } : {}) } : {}) });
  if (!r.ok) return NextResponse.json({ error: "Could not start the payment. Please try again." }, { status: 502 });
  await admin.from("payment_records").update({ provider_reference: reference, status: "awaiting_payment" }).eq("order_id", row!.id).neq("status", "paid");
  await admin.from("orders").update({ payment_status: "awaiting_payment" }).eq("id", row!.id).neq("payment_status", "paid");
  return NextResponse.json({ url: r.json.data.authorization_url });
}
