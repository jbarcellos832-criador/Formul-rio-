// Supabase Edge Function: manual fallback to create a buyer's account and
// send the welcome e-mail, for cases where a payment-platform webhook
// (Cakto, Applyfy, etc.) failed to fire or was misconfigured.
//
// Deploy:
//   supabase functions deploy admin-create-account --no-verify-jwt
//
// Call it with a header "x-admin-key" equal to this project's
// SERVICE_ROLE_KEY (so only someone with admin access to the project can
// trigger it):
//
//   curl -X POST https://<PROJETO>.supabase.co/functions/v1/admin-create-account \
//     -H "x-admin-key: <SERVICE_ROLE_KEY>" \
//     -H "Content-Type: application/json" \
//     -d '{"email":"cliente@example.com","name":"Cliente"}'

import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY")!;
const ADMIN_ACCESS_KEY = Deno.env.get("ADMIN_ACCESS_KEY")!;
const MAIL_FROM = Deno.env.get("MAIL_FROM") ?? "Split <onboarding@resend.dev>";
const APP_LOGIN_URL = Deno.env.get("APP_LOGIN_URL") ?? "https://splitia.space/";

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

function respond(body: string, status: number) {
  return new Response(body, { status });
}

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
        Seu acesso ao painel Split já está liberado. Use os dados abaixo para entrar:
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
  if (req.method !== "POST") return respond("Method not allowed", 405);

  if (req.headers.get("x-admin-key") !== ADMIN_ACCESS_KEY) {
    return respond("Unauthorized", 401);
  }

  let payload: { email?: string; name?: string };
  try {
    payload = await req.json();
  } catch {
    return respond("Invalid JSON", 400);
  }

  const email = String(payload.email ?? "").trim().toLowerCase();
  const name = String(payload.name ?? "").trim();
  if (!email) return respond("Missing email", 400);

  const { data: userList } = await supabase.auth.admin.listUsers();
  const existing = userList?.users?.find((u) => u.email === email);
  if (existing) {
    return respond("User already exists, no e-mail sent", 200);
  }

  const password = randomPassword();
  const { error: createError } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: name },
  });
  if (createError) {
    return respond(`Failed to create user: ${createError.message}`, 500);
  }

  await sendWelcomeEmail(email, name, password);

  return respond("OK", 200);
});
