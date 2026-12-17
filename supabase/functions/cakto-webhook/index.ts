// Supabase Edge Function: receives Cakto's purchase webhook,
// creates (or reuses) a Supabase Auth account for the buyer with a random
// password, and e-mails the credentials via Resend.
//
// Deploy:
//   supabase functions deploy cakto-webhook --no-verify-jwt
//
// Required secrets (set with `supabase secrets set NAME=value`):
//   SUPABASE_URL              - filled automatically by Supabase
//   SERVICE_ROLE_KEY          - Project Settings > API > service_role key
//   RESEND_API_KEY            - from resend.com
//   CAKTO_WEBHOOK_SECRET      - the "secret" Cakto shows when you create the
//                                webhook in Cakto's dashboard (Integrações >
//                                Webhooks). Cakto sends it back inside the
//                                JSON body (field "secret"), not a query
//                                param like Applyfy — this function checks
//                                both so either shape works.
//   MAIL_FROM                 - e.g. "Split <contato@splitia.space>"
//   APP_LOGIN_URL             - e.g. "https://splitia.space/"
//
// How to configure in Cakto:
//   1. In Cakto's dashboard: Integrações > Webhooks > Criar webhook.
//   2. URL: https://<SEU-PROJETO>.supabase.co/functions/v1/cakto-webhook
//   3. Events: marque pelo menos "Compra aprovada" (purchase_approved).
//   4. Cakto gera um "secret" para esse webhook — copie e salve como o
//      segredo CAKTO_WEBHOOK_SECRET acima.
//   5. Use o botão "Testar webhook" do Cakto, depois confira os logs desta
//      função (Edge Functions > cakto-webhook > Logs) para ver o payload
//      real e ajustar os nomes de campo marcados com TODO abaixo, se
//      necessário.
//
// IMPORTANT: this function reads the incoming JSON defensively, trying
// several possible field names/shapes, because Cakto's exact payload
// could not be confirmed from this environment (their docs host was
// unreachable). Known from Cakto's public docs: event codes are
// "purchase_approved", "purchase_refused", "checkout_abandonment", and
// each webhook has its own "secret" sent back in the payload.

import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY")!;
const CAKTO_WEBHOOK_SECRET = Deno.env.get("CAKTO_WEBHOOK_SECRET")!;
const MAIL_FROM = Deno.env.get("MAIL_FROM") ?? "Split <onboarding@resend.dev>";
const APP_LOGIN_URL = Deno.env.get("APP_LOGIN_URL") ?? "https://splitia.space/";

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function respond(body: string, status: number) {
  return new Response(body, { status, headers: CORS_HEADERS });
}

const APPROVED_STATUSES = new Set([
  "purchase_approved",
  "transaction_paid",
  "completed",
  "approved",
  "paid",
  "aprovada",
  "aprovado",
  "pago",
  "paga",
  "venda aprovada",
  "compra aprovada",
  "compra_aprovada",
]);

function randomPassword(length = 12): string {
  const chars =
    "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

function welcomeEmailHtml(name: string, email: string, password: string) {
  return `
  <div style="font-family:Manrope,Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;background:#f7f8fa;">
    <div style="background:#111214;border-radius:16px;padding:28px;text-align:center;margin-bottom:24px;">
      <div style="color:#fff;font-weight:800;font-size:22px;letter-spacing:-0.02em;">Split</div>
    </div>
    <div style="background:#fff;border-radius:16px;padding:28px;">
      <h1 style="font-size:19px;margin:0 0 12px;">Bem-vindo(a), ${name || "afiliado"}! 🎉</h1>
      <p style="font-size:14.5px;color:#333;line-height:1.6;margin:0 0 20px;">
        Sua compra foi aprovada e seu acesso ao painel Split já está liberado.
        Use os dados abaixo para entrar:
      </p>
      <div style="background:#f5f6f8;border-radius:12px;padding:16px 18px;margin-bottom:20px;">
        <div style="font-size:12.5px;color:#777;margin-bottom:4px;">E-mail de acesso</div>
        <div style="font-size:15px;font-weight:700;margin-bottom:14px;">${email}</div>
        <div style="font-size:12.5px;color:#777;margin-bottom:4px;">Senha provisória</div>
        <div style="font-size:15px;font-weight:700;">${password}</div>
      </div>
      <a href="${APP_LOGIN_URL}" style="display:inline-block;background:#16c784;color:#06341f;font-weight:800;text-decoration:none;padding:13px 22px;border-radius:10px;font-size:14px;">
        Acessar o painel →
      </a>
      <p style="font-size:12.5px;color:#999;line-height:1.6;margin-top:22px;">
        Por segurança, recomendamos trocar essa senha assim que entrar pela primeira vez.
      </p>
    </div>
  </div>`;
}

async function sendWelcomeEmail(to: string, name: string, password: string) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: MAIL_FROM,
      to,
      subject: "Seu acesso ao Split está liberado 🚀",
      html: welcomeEmailHtml(name, to, password),
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend error ${res.status}: ${body}`);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return respond("Method not allowed", 405);
  }

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return respond("Invalid JSON", 400);
  }

  // Log the raw payload once so you can check Supabase's function logs
  // and confirm the real field names/shape Cakto sends.
  console.log("Cakto webhook payload:", JSON.stringify(payload));

  // Cakto sends its own webhook "secret" back inside the JSON body (not as
  // a query param). Accept it at the top level or nested under "data".
  const data = (payload.data ?? payload) as Record<string, unknown>;
  const secret = String(payload.secret ?? data.secret ?? "");
  if (!CAKTO_WEBHOOK_SECRET || secret !== CAKTO_WEBHOOK_SECRET) {
    return respond("Unauthorized", 401);
  }

  const customer = (data.customer ?? data.client ?? data.cliente ??
    payload.customer ?? {}) as Record<string, unknown>;
  const product = (data.product ?? data.produto ?? {}) as Record<
    string,
    unknown
  >;

  const status = String(
    payload.event ??
      data.event ??
      data.status ??
      payload.status ??
      "",
  ).toLowerCase();
  const email = String(
    customer.email ??
      data.email ??
      payload.email ??
      "",
  ).trim().toLowerCase();
  const name = String(
    customer.name ??
      data.customer_name ??
      payload.name ??
      "",
  ).trim();
  const orderId = String(
    data.id ??
      data.orderId ??
      data.order_id ??
      data.transaction_id ??
      payload.id ??
      crypto.randomUUID(),
  );
  const plan = String(
    product.name ?? data.product_name ?? payload.product_name ?? "",
  );

  if (!email) {
    return respond("Missing customer email", 400);
  }
  if (!APPROVED_STATUSES.has(status)) {
    // Not an approved-sale event (e.g. a refund or abandoned checkout) —
    // acknowledge it but do nothing.
    return respond("Ignored (status not approved)", 200);
  }

  // Idempotency: if we've already processed this exact order, stop here.
  const { data: existing } = await supabase
    .from("purchases")
    .select("id")
    .eq("cakto_order_id", orderId)
    .maybeSingle();
  if (existing) {
    return respond("Already processed", 200);
  }

  const password = randomPassword();

  // Create the Supabase Auth user (or, if the e-mail already has an
  // account from a previous purchase, just reuse it — no new password is
  // sent in that case, only a purchase record is logged).
  const { data: userList } = await supabase.auth.admin.listUsers();
  const alreadyExists = userList?.users?.some((u) => u.email === email);

  if (!alreadyExists) {
    const { error: createError } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: name, plan },
    });
    if (createError) {
      return respond(`Failed to create user: ${createError.message}`, 500);
    }
    await sendWelcomeEmail(email, name, password);
  }

  await supabase.from("purchases").insert({
    cakto_order_id: orderId,
    customer_email: email,
    customer_name: name,
    plan,
    status,
  });

  return respond("OK", 200);
});
