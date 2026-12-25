import { NextResponse } from "next/server";
import { requireAutomationAuth } from "@/lib/security/cron-auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { classifyLegacyListing, classifyProducts, summarize } from "@/lib/commerce/sellability.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

type Row = Record<string, unknown>;
type Query = PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>;

/**
 * Read-only: classifies every TRACER commerce product and every published
 * legacy listing as keep / stop_supply / hide_duplicate / stop_reprice, with the
 * supplier IDs, cost, freight, price and storefront IDs behind each decision,
 * plus the exact storefront refs a withdrawal would touch. Writes nothing.
 */
export async function GET(request: Request) {
  const authError = await requireAutomationAuth(request);
  if (authError) return authError;
  try {
    const db = createSupabaseAdminClient();
    const readAll = async (query: (from: number) => Query, stage: string) => {
      const rows: Row[] = [];
      for (let from = 0; from < 50_000; from += 1000) {
        const { data, error } = await query(from);
        if (error) throw new Error(stage + ":" + error.message);
        rows.push(...((data ?? []) as Row[]));
        if ((data ?? []).length < 1000) return rows;
      }
      throw new Error(stage + ":incomplete");
    };
    const [products, variants, offers, prices, listings, newfind, legacy] = await Promise.all([
      readAll((from) => db.from("commerce_products").select("id,title_ja,active").order("id").range(from, from + 999), "commerce_products"),
      readAll((from) => db.from("commerce_variants").select("id,product_id").order("id").range(from, from + 999), "commerce_variants"),
      readAll((from) => db.from("supplier_offers")
        .select("id,variant_id,supplier_code,supplier_product_id,supplier_variant_id,currency,unit_cost,shipping_cost,inventory,ship_to,tracking_supported,last_checked_at,source_status")
        .order("id").range(from, from + 999), "supplier_offers"),
      readAll((from) => db.from("commerce_prices").select("variant_id,supplier_offer_id,selling_price,fee_amount,expected_profit,margin_rate").order("variant_id").range(from, from + 999), "commerce_prices"),
      readAll((from) => db.from("channel_listings").select("variant_id,channel,status,external_product_id,selling_price").order("id").range(from, from + 999), "channel_listings"),
      readAll((from) => db.from("commerce_events").select("entity_id,status").eq("event_type", "newfind_commerce_delivery").order("id").range(from, from + 999), "newfind_events"),
      readAll((from) => db.from("shop_listings").select("*").eq("published", true).is("archived_at", null).order("id").range(from, from + 999), "shop_listings"),
    ]);

    const offersByVariant = new Map<string, Row[]>();
    const offerById = new Map<string, Row>();
    for (const offer of offers) {
      offerById.set(String(offer.id), offer);
      const list = offersByVariant.get(String(offer.variant_id)) ?? [];
      list.push(offer);
      offersByVariant.set(String(offer.variant_id), list);
    }
    const priceByVariant = new Map(prices.map((row) => [String(row.variant_id), row]));
    const listingsByVariant = new Map<string, Row[]>();
    for (const listing of listings) {
      const list = listingsByVariant.get(String(listing.variant_id)) ?? [];
      list.push(listing);
      listingsByVariant.set(String(listing.variant_id), list);
    }
    // NEWFIND's ledger is keyed by the canonical storefront listing id, which is the commerce variant id.
    const promotedVariants = new Set(newfind.filter((row) => row.status === "processed" || row.status === "sent").map((row) => String(row.entity_id)));
    const variantsByProduct = new Map<string, Row[]>();
    for (const variant of variants) {
      const list = variantsByProduct.get(String(variant.product_id)) ?? [];
      list.push(variant);
      variantsByProduct.set(String(variant.product_id), list);
    }

    const now = Date.now();
    const input = products.map((product) => ({
      id: String(product.id),
      title_ja: String(product.title_ja ?? ""),
      active: product.active === true,
      variants: (variantsByProduct.get(String(product.id)) ?? []).map((variant) => {
        const id = String(variant.id);
        const price = priceByVariant.get(id) ?? null;
        const offer = (price && offerById.get(String(price.supplier_offer_id))) || (offersByVariant.get(id) ?? [])[0] || null;
        return { id, offer, price, listings: listingsByVariant.get(id) ?? [], newfindPromoted: promotedVariants.has(id) };
      }),
    }));
    const rows = classifyProducts(input, now);
    const legacyRows = legacy.map((row) => ({
      listingId: String(row.id),
      title: row.title ?? null,
      manualInventory: row.manual_inventory === true,
      inventory: Number(row.inventory ?? 0),
      sellingPrice: row.selling_price === null || row.selling_price === undefined ? null : Number(row.selling_price),
      shopifyProductId: row.shopify_product_id ?? null,
      baseItemId: row.base_item_id ?? null,
      ...classifyLegacyListing(row),
    }));

    // Storefront refs a withdrawal would send to /api/admin/commerce/catalog-cleanup.
    const withdrawRefs: Array<{ channel: string; externalProductId: string; productId: string; action: string }> = [];
    for (const row of rows) {
      if (!row.active || row.action === "keep") continue;
      for (const listing of row.listings) {
        if (listing.status === "published" && listing.externalProductId) {
          withdrawRefs.push({ channel: listing.channel, externalProductId: String(listing.externalProductId), productId: row.productId, action: row.action });
        }
      }
    }
    for (const row of legacyRows) {
      if (row.action === "keep") continue;
      if (row.shopifyProductId) withdrawRefs.push({ channel: "shopify", externalProductId: String(row.shopifyProductId), productId: "legacy:" + row.listingId, action: row.action });
      if (row.baseItemId) withdrawRefs.push({ channel: "base", externalProductId: String(row.baseItemId), productId: "legacy:" + row.listingId, action: row.action });
    }

    return NextResponse.json({
      ok: true,
      readOnly: true,
      generatedAt: new Date(now).toISOString(),
      summary: { ...summarize(rows, legacyRows), withdrawRefs: withdrawRefs.length },
      products: rows.filter((row: { active: boolean; publishedListings: number }) => row.active || row.publishedListings > 0),
      legacy: legacyRows,
      withdrawRefs,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ ok: false, readOnly: true, error: error instanceof Error ? error.message.slice(0, 300) : String(error) }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
