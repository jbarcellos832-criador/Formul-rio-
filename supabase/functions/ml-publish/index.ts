// Supabase Edge Function: publishes one catalog product as a real listing
// on the buyer's own Mercado Livre account, using the access/refresh token
// stored by ml-callback.
//
// Deploy:
//   supabase functions deploy ml-publish
//   (keep JWT verification ON — this must only run for the logged-in buyer)
//
// Required secrets (same project as ml-callback):
//   SUPABASE_URL, SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
//   ML_CLIENT_ID, ML_CLIENT_SECRET
//
// Called from the painel as:
//   await supabaseClient.functions.invoke('ml-publish', {
//     body: { title, price, quantity, description, imageBase64 }
//   });
// (imageBase64 is a data URL, e.g. "data:image/jpeg;base64,...")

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

async function getUserFromAuthHeader(req: Request) {
  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace("Bearer ", "");
  if (!token) return null;

  const { data, error } = await adminClient.auth.getUser(token);
  if (error || !data.user) return null;
  return data.user;
}

async function getValidAccessToken(userId: string) {
  const { data: conn, error } = await adminClient
    .from("ml_connections")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (error || !conn) {
    throw new Error("not_connected");
  }

  const expiresAt = new Date(conn.expires_at).getTime();
  const now = Date.now();

  // Refresh if it's already expired or expiring in under 2 minutes.
  if (expiresAt - now > 2 * 60 * 1000) {
    return conn.access_token as string;
  }

  const refreshRes = await fetch("https://api.mercadolibre.com/oauth/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: ML_CLIENT_ID,
      client_secret: ML_CLIENT_SECRET,
      refresh_token: conn.refresh_token,
    }),
  });

  if (!refreshRes.ok) {
    const errBody = await refreshRes.text();
    console.log("ML token refresh failed:", errBody);
    throw new Error("refresh_failed");
  }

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
  if (!res.ok) throw new Error("category_lookup_failed");
  const results = await res.json();
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error("category_not_found");
  }
  return {
    categoryId: results[0].category_id as string,
    domainId: results[0].domain_id as string | undefined,
  };
}

// Em categorias de catálogo obrigatório, o ML recusa título livre com
// "The fields [title] are invalid for requested call". Procura um produto
// de catálogo compatível pra publicar vinculado a ele em vez de usar título.
// domain_id é o filtro mais confiável aqui — category_id sozinho costuma
// não bater com nada mesmo quando existe produto de catálogo compatível.
async function searchCatalogProductId(
  query: string,
  { categoryId, domainId }: { categoryId: string; domainId?: string },
  accessToken: string,
  trace: string[],
) {
  const params = new URLSearchParams({ status: "active", site_id: "MLB", q: query });
  if (domainId) params.set("domain_id", domainId);
  else params.set("category_id", categoryId);

  const res = await fetch(`https://api.mercadolibre.com/products/search?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const body = await res.text();
    trace.push(`q="${query}" -> HTTP ${res.status}: ${body.slice(0, 200)}`);
    return null;
  }
  const data = await res.json();
  const results = data.results || [];
  trace.push(`q="${query}" -> ${results.length} resultado(s)`);
  return results.length ? (results[0].id as string) : null;
}

async function findCatalogProductId(
  title: string,
  category: { categoryId: string; domainId?: string },
  accessToken: string,
  trace: string[],
) {
  // A busca pelo título completo (otimizado pra SEO, cheio de palavras-chave)
  // costuma não achar nada no catálogo — tenta de novo só com as primeiras
  // palavras, que tendem a ser o nome real do produto.
  const fullMatch = await searchCatalogProductId(title, category, accessToken, trace);
  if (fullMatch) return fullMatch;

  const shortQuery = title.split(/\s+/).slice(0, 4).join(" ");
  if (shortQuery && shortQuery !== title) {
    return await searchCatalogProductId(shortQuery, category, accessToken, trace);
  }
  return null;
}

function isTitleInvalidError(errBody: string) {
  // Checagem bem permissiva: só exige que a palavra "title" e a palavra
  // "invalid" apareçam em qualquer formato/posição no corpo do erro.
  return /title/i.test(errBody) && /invalid/i.test(errBody);
}

// Some categories require extra top-level attributes (e.g. "family_name",
// used by ML to group item variations) that aren't part of our normal
// payload. ML reports these as "body.required_fields" with the missing
// names inside brackets, e.g. "[family_name]" — pull them out so we can
// retry once with a sensible default value for each.
function extractMissingBodyFields(errBody: string): string[] {
  if (!errBody.includes("body.required_fields")) return [];
  const match = errBody.match(/\[([a-zA-Z0-9_, ]+)\]"\s*\}/);
  if (!match) return [];
  return match[1].split(",").map((s) => s.trim()).filter(Boolean);
}

function dataUrlToBlob(dataUrl: string) {
  const [header, base64] = dataUrl.split(",");
  const mimeMatch = header.match(/data:(.*);base64/);
  const mime = mimeMatch ? mimeMatch[1] : "image/jpeg";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function uploadPicture(imageBase64: string, accessToken: string) {
  const blob = dataUrlToBlob(imageBase64);
  const form = new FormData();
  form.append("file", blob, "product.jpg");

  const res = await fetch("https://api.mercadolibre.com/pictures/items/upload", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}` },
    body: form,
  });

  if (!res.ok) {
    const errBody = await res.text();
    console.log("ML picture upload failed:", errBody);
    throw new Error("picture_upload_failed");
  }

  const pic = await res.json();
  return pic.id as string;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
  }

  const user = await getUserFromAuthHeader(req);
  if (!user) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  }

  let payload: {
    title?: string;
    price?: number;
    quantity?: number;
    description?: string;
    imageBase64?: string;
    images?: string[];
  };
  try {
    payload = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400);
  }

  const { title: rawTitle, price, quantity, description, imageBase64, images } = payload;
  // Painel sends a list of data URLs under "images"; keep imageBase64 as a
  // fallback for older callers that still send a single image.
  const imageList = (images && images.length ? images : imageBase64 ? [imageBase64] : []);
  if (!rawTitle || !price || !quantity || !imageList.length) {
    return jsonResponse({ ok: false, error: "missing_fields" }, 400);
  }
  // Mercado Livre rejects titles over 60 characters with a generic
  // "[title] invalid for requested call" error, so trim defensively.
  const title = rawTitle.trim().slice(0, 60).trim();

  try {
    const accessToken = await getValidAccessToken(user.id);
    const category = await predictCategory(title, accessToken);
    const categoryId = category.categoryId;
    const pictureIds = await Promise.all(
      imageList.slice(0, 10).map((img) => uploadPicture(img, accessToken)),
    );

    const baseItemBody = {
      price,
      currency_id: "BRL",
      available_quantity: quantity,
      buying_mode: "buy_it_now",
      listing_type_id: "gold_special",
      condition: "new",
      pictures: pictureIds.map((id) => ({ id })),
      // Frete grátis ajuda a competir pela posição de destaque quando o
      // produto cai num catálogo compartilhado do ML (vários vendedores
      // no mesmo anúncio) — é um dos fatores que pesam nessa disputa.
      shipping: { mode: "me2", free_shipping: true },
    };

    let itemRes = await fetch("https://api.mercadolibre.com/items", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...baseItemBody, title, category_id: categoryId }),
    });

    if (!itemRes.ok) {
      // Guarda sempre o texto de erro da tentativa mais recente — nunca
      // reaproveita um corpo de uma resposta anterior (bug anterior: ao
      // cair no erro final, às vezes mostrava a mensagem da 1ª tentativa
      // em vez da última, escondendo o motivo real de falhas seguintes).
      let lastErrBody = await itemRes.text();
      const catalogTrace: string[] = [];

      // Categoria de catálogo obrigatório: tenta de novo vinculado a um
      // produto do catálogo do ML, em vez de usar o título livre.
      const titleInvalidOnFirstTry = isTitleInvalidError(lastErrBody);
      let foundCatalogProductId: string | null = null;
      if (titleInvalidOnFirstTry) {
        foundCatalogProductId = await findCatalogProductId(title, category, accessToken, catalogTrace);
        const catalogProductId = foundCatalogProductId;
        if (catalogProductId) {
          itemRes = await fetch("https://api.mercadolibre.com/items", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              ...baseItemBody,
              category_id: categoryId,
              catalog_product_id: catalogProductId,
              catalog_listing: true,
            }),
          });
          if (!itemRes.ok) lastErrBody = await itemRes.text();
        }
      }

      // Categoria pede atributos extras no corpo (ex: "family_name") que
      // não mandamos por padrão — completa com o título e tenta de novo.
      if (!itemRes.ok) {
        const missingFields = extractMissingBodyFields(lastErrBody);
        if (missingFields.length) {
          // ML asks for these as literal top-level body properties (not
          // nested under "attributes"), e.g. { ..., "family_name": "..." }.
          const extraFields: Record<string, string> = {};
          for (const field of missingFields) extraFields[field] = title;
          itemRes = await fetch("https://api.mercadolibre.com/items", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              ...baseItemBody,
              title,
              category_id: categoryId,
              ...extraFields,
            }),
          });
          if (!itemRes.ok) lastErrBody = await itemRes.text();
        }
      }

      if (!itemRes.ok) {
        const traceSuffix = catalogTrace.length ? ` | catálogo: ${catalogTrace.join("; ")}` : "";
        // Prova direta: mostra se a detecção reconheceu o erro de título,
        // pra descartar de vez qualquer dúvida sem precisar de logs.
        const hasTitle = /title/i.test(lastErrBody);
        const hasInvalid = /invalid/i.test(lastErrBody);
        const debugSuffix = ` | debug: titleInvalidOnFirstTry=${titleInvalidOnFirstTry} len=${lastErrBody.length} hasTitle=${hasTitle} hasInvalid=${hasInvalid} RAW>>>${lastErrBody}<<<RAW catalogTraceLen=${catalogTrace.length} foundCatalogProductId=${foundCatalogProductId ?? "null"}`;
        console.log("ML item creation failed:", lastErrBody, traceSuffix, debugSuffix);
        return jsonResponse(
          { ok: false, error: "item_creation_failed", detail: lastErrBody + traceSuffix + debugSuffix },
          502,
        );
      }
    }

    const item = await itemRes.json();

    if (description) {
      await fetch(`https://api.mercadolibre.com/items/${item.id}/description`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ plain_text: description }),
      });
    }

    // O ML pode juntar esse anúncio num catálogo compartilhado com outros
    // vendedores (campo catalog_listing / catalog_product_id na resposta).
    // Avisa o front-end pra mostrar isso pro vendedor, em vez dele só
    // descobrir depois que outro vendedor está ganhando a posição.
    const catalogMatched = Boolean(item.catalog_listing || item.catalog_product_id);

    return jsonResponse({
      ok: true,
      id: item.id,
      permalink: item.permalink,
      catalogMatched,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown_error";
    console.log("ml-publish error:", message);
    return jsonResponse({ ok: false, error: message }, 502);
  }
});
