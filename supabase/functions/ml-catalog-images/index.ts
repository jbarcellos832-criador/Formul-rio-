// Supabase Edge Function: for a batch of product titles, finds the matching
// Mercado Livre catalog product (same lookup used by ml-publish) and returns
// its official catalog pictures — used to enrich the local catálogo com
// mais fotos de boa qualidade, sem precisar fazer isso manualmente produto
// por produto.
//
// Deploy:
//   supabase functions deploy ml-catalog-images
//   (keep JWT verification ON — only the logged-in admin should trigger this)
//
// Required secrets (same project as ml-publish):
//   SUPABASE_URL, SERVICE_ROLE_KEY, ML_CLIENT_ID, ML_CLIENT_SECRET
//
// Called from the painel as:
//   await supabaseClient.functions.invoke('ml-catalog-images', {
//     body: { titles: ["Produto 1", "Produto 2", ...] } // batch de ~15-20
//   });
// Resposta: { results: [{ title, images: string[] | null }] } na mesma ordem.

import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SERVICE_ROLE_KEY")!;
const ML_CLIENT_ID = Deno.env.get("ML_CLIENT_ID")!;
const ML_CLIENT_SECRET = Deno.env.get("ML_CLIENT_SECRET")!;

const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

async function getValidAccessToken(userId: string) {
  const { data: conn, error } = await adminClient
    .from("ml_connections")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (error || !conn) throw new Error("not_connected");

  const expiresAt = new Date(conn.expires_at).getTime();
  const now = Date.now();
  if (expiresAt - now > 2 * 60 * 1000) return conn.access_token as string;

  const refreshRes = await fetch("https://api.mercadolibre.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: ML_CLIENT_ID,
      client_secret: ML_CLIENT_SECRET,
      refresh_token: conn.refresh_token,
    }),
  });
  if (!refreshRes.ok) throw new Error("refresh_failed");
  const refreshed = await refreshRes.json();
  const newExpiresAt = new Date(Date.now() + refreshed.expires_in * 1000).toISOString();
  await adminClient
    .from("ml_connections")
    .update({
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token,
      expires_at: newExpiresAt,
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", userId);
  return refreshed.access_token as string;
}

async function predictCategory(title: string, accessToken: string) {
  const res = await fetch(
    `https://api.mercadolibre.com/sites/MLB/domain_discovery/search?q=${encodeURIComponent(title)}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  if (!res.ok) return null;
  const results = await res.json();
  if (!Array.isArray(results) || results.length === 0) return null;
  return {
    categoryId: results[0].category_id as string,
    domainId: results[0].domain_id as string | undefined,
  };
}

async function searchCatalogProductId(
  query: string,
  { categoryId, domainId }: { categoryId: string; domainId?: string },
  accessToken: string,
) {
  const params = new URLSearchParams({ status: "active", site_id: "MLB", q: query });
  if (domainId) params.set("domain_id", domainId);
  else params.set("category_id", categoryId);

  const res = await fetch(`https://api.mercadolibre.com/products/search?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const data = await res.json();
  const results = data.results || [];
  return results.length ? (results[0].id as string) : null;
}

async function findCatalogProductId(
  title: string,
  category: { categoryId: string; domainId?: string },
  accessToken: string,
) {
  const fullMatch = await searchCatalogProductId(title, category, accessToken);
  if (fullMatch) return fullMatch;
  const shortQuery = title.split(/\s+/).slice(0, 4).join(" ");
  if (shortQuery && shortQuery !== title) {
    return await searchCatalogProductId(shortQuery, category, accessToken);
  }
  return null;
}

async function getCatalogDetails(
  catalogProductId: string,
  accessToken: string,
): Promise<{ images: string[] | null; buyBoxPrice: number | null }> {
  const res = await fetch(`https://api.mercadolibre.com/products/${catalogProductId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return { images: null, buyBoxPrice: null };
  const data = await res.json();
  const pictures = Array.isArray(data.pictures) ? data.pictures : [];
  const urls = pictures
    .map((p: { url?: string }) => p.url)
    .filter((u: unknown): u is string => typeof u === "string");
  // /sites/MLB/search (busca geral) está bloqueado pra apps de terceiros
  // ("forbidden"), então usa o preço de quem está ganhando a buy box desse
  // produto de catálogo agora como referência de preço real de mercado.
  const buyBoxPrice =
    data.buy_box_winner && typeof data.buy_box_winner.price === "number"
      ? data.buy_box_winner.price
      : null;
  return { images: urls.length ? urls : null, buyBoxPrice };
}

async function findDetailsForTitle(
  title: string,
  accessToken: string,
): Promise<{ images: string[] | null; lowestPrice: number | null }> {
  const category = await predictCategory(title, accessToken);
  if (!category) return { images: null, lowestPrice: null };
  const catalogProductId = await findCatalogProductId(title, category, accessToken);
  if (!catalogProductId) return { images: null, lowestPrice: null };
  const { images, buyBoxPrice } = await getCatalogDetails(catalogProductId, accessToken);
  return { images, lowestPrice: buyBoxPrice };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace("Bearer ", "");
  if (!token) return jsonResponse({ ok: false, error: "missing_auth" }, 401);
  const { data: userData, error: userError } = await adminClient.auth.getUser(token);
  if (userError || !userData.user) return jsonResponse({ ok: false, error: "unauthorized" }, 401);

  let payload: { titles?: string[]; action?: string; results?: unknown };
  try {
    payload = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400);
  }

  // Modo "save": o navegador manda o array final acumulado de todos os
  // lotes e a própria função salva no storage usando o client admin (sem
  // depender de política de RLS no bucket, que o navegador não tem).
  if (payload.action === "save") {
    const blob = new Blob([JSON.stringify(payload.results ?? [])], { type: "application/json" });
    const { error: uploadError } = await adminClient.storage
      .from("catalog-images")
      .upload("results.json", blob, { upsert: true, contentType: "application/json" });
    if (uploadError) return jsonResponse({ ok: false, error: uploadError.message }, 500);
    return jsonResponse({ ok: true });
  }

  const titles = Array.isArray(payload.titles) ? payload.titles.slice(0, 25) : [];
  if (!titles.length) return jsonResponse({ ok: false, error: "missing_titles" }, 400);

  try {
    const accessToken = await getValidAccessToken(userData.user.id);
    const results = [];
    for (const title of titles) {
      const t = String(title || "");
      let images = null;
      let lowestPrice = null;
      try {
        const details = await findDetailsForTitle(t, accessToken);
        images = details.images;
        lowestPrice = details.lowestPrice;
      } catch { /* mantém null */ }
      results.push({ title, images, lowestPrice });
    }
    return jsonResponse({ ok: true, results });
  } catch (err) {
    return jsonResponse({ ok: false, error: err instanceof Error ? err.message : "unknown_error" }, 502);
  }
});
