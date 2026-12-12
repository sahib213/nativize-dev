import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4?target=deno";
import { parseTestMessage, sendTestPush } from "./message.ts";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers });
  if (req.method !== "POST") return reply({ error: "Method not allowed." }, 405);
  const jwt = (req.headers.get("Authorization") || "").match(/^Bearer ([A-Za-z0-9._-]{20,5000})$/i)?.[1];
  if (!jwt) return reply({ error: "Sign in to send a test." }, 401);
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const { data: { user }, error } = await admin.auth.getUser(jwt);
    if (error || !user) return reply({ error: "Sign in to send a test." }, 401);
    const limit = await admin.rpc("nativize_check_rate_limit", { bucket: "push-test:" + user.id, max_hits: 12, window_seconds: 900 });
    if (limit.error) return reply({ error: "Try again in a few minutes." }, /too many/i.test(limit.error.message) ? 429 : 503);
    const plan = await admin.from("billing_entitlements").select("plan_id,status").eq("user_id", user.id).maybeSingle();
    if (plan.error) return reply({ error: "Could not check your plan." }, 503);
    if (!["starter", "pro", "max"].includes(plan.data?.plan_id || "") || !["active", "trialing"].includes(plan.data?.status || "")) return reply({ error: "A paid Studio plan is required to send tests." }, 402);
    const reader = req.body?.getReader();
    if (!reader) return reply({ error: "Enter the test message details." }, 400);
    let buffer = new Uint8Array(12_000), size = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (size + chunk.value.length > buffer.length) { await reader.cancel(); return reply({ error: "Test message is too large." }, 413); }
      buffer.set(chunk.value, size); size += chunk.value.length;
    }
    let input;
    try {
      const value = JSON.parse(new TextDecoder().decode(buffer.subarray(0, size)));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Enter the test message details.");
      input = parseTestMessage(value);
    } catch (failure) { return reply({ error: failure instanceof SyntaxError ? "Invalid test message." : (failure as Error).message }, 400); }
    buffer.fill(0);
    const result = await sendTestPush(input);
    return result.accepted ? reply(result) : reply({ error: result.message }, 422);
  } catch { return reply({ error: "Could not send the Firebase test." }, 503); }
});
