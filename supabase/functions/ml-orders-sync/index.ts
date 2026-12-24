import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SERVICE_ROLE_KEY")!;
const ML_CLIENT_ID = Deno.env.get("ML_CLIENT_ID")!;
const ML_CLIENT_SECRET = Deno.env.get("ML_CLIENT_SECRET")!;

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

// Same refresh-on-demand pattern used by ml-publish, so both functions share
// one source of truth for the access token.
async function getValidAccessToken(userId: string): Promise<string> {
  const { data: conn, error } = await supabase
    .from("ml_connections")
    .select("*")
    .eq("user_id", userId)
    .single();

  if (error || !conn) {
    throw new Error("ml_not_connected");
  }

  const expiresAt = new Date(conn.expires_at).getTime();
  const needsRefresh = expiresAt - Date.now() < 5 * 60 * 1000;

  if (!needsRefresh) {
    return conn.access_token;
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
    const body = await refreshRes.text();
    console.log("ML token refresh failed:", body);
    throw new Error("ml_refresh_failed");
  }

  const refreshed = await refreshRes.json();
  const newExpiresAt = new Date(Date.now() + refreshed.expires_in * 1000).toISOString();

  await supabase
    .from("ml_connections")
    .update({
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token,
      expires_at: newExpiresAt,
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", userId);

  return refreshed.access_token;
}

async function getSellerId(accessToken: string): Promise<string> {
  const res = await fetch("https://api.mercadolibre.com/users/me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error("ml_user_lookup_failed");
  const data = await res.json();
  return String(data.id);
}

// Best-effort: the receiver address isn't always embedded in the order
// payload, so fall back to a direct shipment lookup. If that also fails
// (scope/permission issues), we just omit the address instead of failing
// the whole sync — the order itself is still useful without it.
async function getShippingAddress(accessToken: string, shippingId: number | string | undefined) {
  if (!shippingId) return null;
  try {
    const res = await fetch(`https://api.mercadolibre.com/shipments/${shippingId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const addr = data?.receiver_address;
    if (!addr) return null;
    return {
      city: addr.city?.name ?? null,
      state: addr.state?.name ?? null,
    };
  } catch (_e) {
    return null;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const body = await req.json();
    const { userId } = body as { userId: string };
    if (!userId) return json({ error: "missing_user_id" }, 400);

    const accessToken = await getValidAccessToken(userId);
    const sellerId = await getSellerId(accessToken);

    // Only orders still awaiting action: paid but not yet shipped/delivered.
    // Mercado Livre's own order.status covers payment; shipping progress
    // lives on order.shipping.id, resolved separately below.
    const ordersRes = await fetch(
      `https://api.mercadolibre.com/orders/search?seller=${sellerId}&order.status=paid&sort=date_desc&limit=30`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!ordersRes.ok) {
      const errBody = await ordersRes.text();
      console.log("ML orders search failed:", errBody);
      throw new Error("ml_orders_search_failed");
    }
    const ordersData = await ordersRes.json();
    const rawOrders = Array.isArray(ordersData?.results) ? ordersData.results : [];

    const orders = [];
    for (const order of rawOrders) {
      // Skip orders already marked shipped/delivered on Mercado Livre's side —
      // those don't need a "buy from supplier" nudge anymore.
      const shippingStatus = order?.shipping?.status;
      if (shippingStatus === "shipped" || shippingStatus === "delivered") continue;

      const firstItem = order?.order_items?.[0];
      const address = await getShippingAddress(accessToken, order?.shipping?.id);

      orders.push({
        orderId: order.id,
        date: order.date_created,
        title: firstItem?.item?.title ?? "Produto",
        quantity: firstItem?.quantity ?? 1,
        unitPrice: firstItem?.unit_price ?? null,
        totalAmount: order.total_amount ?? null,
        buyerCity: address?.city ?? null,
        buyerState: address?.state ?? null,
        shippingStatus: shippingStatus ?? "pending",
        // When our own listing was published against a shared catalog
        // entry, ML ties the order's item back to that same catalog
        // product — use it to point straight at the real catalog page
        // (comparable offers from other sellers) instead of a loose
        // text search.
        catalogProductId: firstItem?.item?.catalog_product_id ?? null,
      });
    }

    return json({ ok: true, orders });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown_error";
    console.log("ml-orders-sync error:", message);
    const status = message === "ml_not_connected" ? 409 : 500;
    return json({ error: message }, status);
  }
});
