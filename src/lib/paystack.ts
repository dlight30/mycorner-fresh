import crypto from "crypto";
import { adminClient } from "@/lib/supabase/admin";
const key = () => process.env.PAYSTACK_SECRET_KEY ?? "";
/** off: not configured, or a live key without approval. test: sk_test_. live: sk_live_ AND explicit approval flag. */
export function paystackMode(): "off" | "test" | "live" {
  if (key().startsWith("sk_test_")) return "test";
  if (key().startsWith("sk_live_") && process.env.PAYSTACK_LIVE_SELLER_PAYMENTS_APPROVED === "true") return "live";
  return "off";
}
/** Can this seller actually receive an online payment right now? Live money needs their own settlement subaccount; test mode does not. */
export async function sellerCanReceiveOnline(businessId: string): Promise<boolean> {
  const mode = paystackMode(); if (mode === "off") return false; if (mode === "test") return true;
  const { data } = await adminClient().from("business_delivery_settings").select("paystack_subaccount_code").eq("user_id", businessId).maybeSingle();
  return !!data?.paystack_subaccount_code;
}
export const paystackReady = () => paystackMode() !== "off" && !!process.env.SUPABASE_SERVICE_ROLE_KEY;
async function call(path: string, init?: RequestInit) {
  const res = await fetch(`https://api.paystack.co${path}`, { ...init, headers: { Authorization: `Bearer ${key()}`, "Content-Type": "application/json" }, cache: "no-store" });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok && json.status === true, json, http: res.status };
}
export const paystackInit = (body: Record<string, unknown>) => call("/transaction/initialize", { method: "POST", body: JSON.stringify(body) });
export const paystackVerify = (reference: string) => call(`/transaction/verify/${encodeURIComponent(reference)}`);
export function validSignature(raw: string, sig: string | null) {
  if (!sig || !key()) return false;
  const expected = crypto.createHmac("sha512", key()).update(raw).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
/** Never trusts the browser: asks Paystack, then settles in the database (idempotent, amount-checked). */
export async function settleByReference(reference: string, eventId: string): Promise<string> {
  const v = await paystackVerify(reference);
  if (!v.ok) return "verify_failed";
  const d = v.json.data;
  const admin = adminClient();
  if (d.status === "failed") {
    await admin.from("payment_records").update({ status: "failed" }).eq("provider_reference", reference).neq("status", "paid");
    await admin.from("orders").update({ payment_status: "failed" }).eq("payment_method", "paystack").neq("payment_status", "paid").in("id", ((await admin.from("payment_records").select("order_id").eq("provider_reference", reference)).data ?? []).map((r) => r.order_id));
    return "failed";
  }
  if (d.status !== "success") return d.status;
  const { data, error } = await admin.rpc("settle_paystack", { p_ref: reference, p_amount_kobo: d.amount, p_currency: d.currency, p_event_id: eventId, p_payload: d, p_fee_kobo: d.fees ?? 0, p_live: paystackMode() === "live" });
  return error ? "error" : (data as string);
}
/** Active Nigerian banks from Paystack. Follows the cursor so the list is complete. */
export async function paystackBanks(): Promise<{ name: string; code: string }[]> {
  const out: { name: string; code: string }[] = []; let next = "";
  for (let i = 0; i < 6; i++) {
    const r = await call(`/bank?country=nigeria&currency=NGN&use_cursor=true&perPage=100${next ? `&next=${encodeURIComponent(next)}` : ""}`);
    if (!r.ok) return out;
    for (const b of r.json.data ?? []) if (b?.code && b?.name && b.active !== false && !b.is_deleted) out.push({ name: String(b.name), code: String(b.code) });
    next = r.json.meta?.next ?? ""; if (!next) break;
  }
  return out;
}
/** Asks the bank (via Paystack) whose account this is. */
export const paystackResolveAccount = (accountNumber: string, bankCode: string) => call(`/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`);
/** Creates (or, with a code, updates) a seller's settlement subaccount. percentage_charge stays 0: My Corner's commission is sent per order as transaction_charge, so no hidden default cut is ever taken. */
export const paystackSaveSubaccount = (body: Record<string, unknown>, code?: string) => call(code ? `/subaccount/${encodeURIComponent(code)}` : "/subaccount", { method: code ? "PUT" : "POST", body: JSON.stringify({ ...body, percentage_charge: 0 }) });
export const paystackDisable = (code: string, token: string) => call("/subscription/disable", { method: "POST", body: JSON.stringify({ code, token }) });

/** Banks a customer can pay from directly (Pay with Bank). Always asked of Paystack (pay_with_bank=true), never hardcoded. ok:false means the list is incomplete or unavailable, so callers must not treat it as "no banks". */
export async function paystackPayBanks(): Promise<{ ok: boolean; banks: { name: string; code: string; slug: string }[] }> {
  const banks: { name: string; code: string; slug: string }[] = []; let next = "";
  for (let i = 0; i < 6; i++) {
    const r = await call(`/bank?country=nigeria&currency=NGN&pay_with_bank=true&use_cursor=true&perPage=100${next ? `&next=${encodeURIComponent(next)}` : ""}`);
    if (!r.ok) return { ok: false, banks };
    for (const b of r.json.data ?? []) if (b?.code && b?.name && b.active !== false && !b.is_deleted) banks.push({ name: String(b.name), code: String(b.code), slug: String(b.slug ?? "") });
    next = r.json.meta?.next ?? ""; if (!next) break;
  }
  return { ok: true, banks };
}
/** Charge API: start a bank-account charge. Authentication (OTP etc.) is whatever Paystack answers with; never assumed. */
export const paystackCharge = (body: Record<string, unknown>) => call("/charge", { method: "POST", body: JSON.stringify(body) });
/** Answer the step Paystack asked for. `kind` is the suffix of the endpoint: submit_otp | submit_pin | submit_phone | submit_birthday. */
export const paystackSubmitCharge = (kind: "otp" | "pin" | "phone" | "birthday", body: Record<string, unknown>) => call(`/charge/submit_${kind}`, { method: "POST", body: JSON.stringify(body) });
/** Live state of a charge that is not finished yet (GET /charge/:reference). */
export const paystackChargeState = (reference: string) => call(`/charge/${encodeURIComponent(reference)}`);
