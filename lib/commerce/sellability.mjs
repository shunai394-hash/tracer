// Pure classification for the read-only sellability audit.
// A product may keep selling only when TRACER can prove, per variant, that the
// supplier will fulfil an order to Japan: a verified offer, tracked shipping to
// JP, stock above zero and a check within the freshness window. Everything else
// is a stop candidate. Stopping is never a delete: callers hide/draft only.

export const SUPPLY_FRESH_MS = 24 * 60 * 60_000;
export const TARGET_MARGIN_RATE = 0.5;
// Integer-yen rounding keeps computed margins a hair under the target.
const MARGIN_TOLERANCE = 0.005;

export function normalizeTitleKey(title) {
  return String(title ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/[\s・｜|、,。.\-ー_/]+/g, "")
    .trim();
}

export function supplyProblems(offer, nowMs) {
  if (!offer) return ["no_supplier_offer"];
  const problems = [];
  if (offer.source_status !== "verified") problems.push("offer_status_" + String(offer.source_status ?? "unknown"));
  if (!offer.supplier_product_id) problems.push("supplier_product_id_missing");
  if (!offer.supplier_variant_id) problems.push("supplier_variant_id_missing");
  if (offer.ship_to !== "JP") problems.push("not_shipping_to_jp");
  if (offer.tracking_supported !== true) problems.push("no_tracking");
  if (!(Number(offer.inventory) > 0)) problems.push("no_supplier_stock");
  const checked = typeof offer.last_checked_at === "string" ? Date.parse(offer.last_checked_at) : Number.NaN;
  if (!Number.isFinite(checked)) problems.push("never_checked");
  else if (nowMs - checked > SUPPLY_FRESH_MS) problems.push("supply_check_stale");
  return problems;
}

export function priceProblems(price, listings) {
  if (!price) return ["price_missing"];
  const problems = [];
  if (!(Number(price.expected_profit) > 0)) problems.push("no_profit");
  else if (Number(price.margin_rate) < TARGET_MARGIN_RATE - MARGIN_TOLERANCE) problems.push("margin_below_target");
  for (const listing of listings) {
    if (listing.status === "published" && Number(listing.selling_price) !== Number(price.selling_price)) {
      problems.push("listing_price_mismatch:" + listing.channel);
    }
  }
  return [...new Set(problems)];
}

/**
 * products: [{ id, title_ja, active, variants: [{ id, offer, price, listings, newfindPromoted }] }]
 * Returns one row per product with an action:
 *   keep            – every check passes
 *   stop_supply     – priority 1: no variant has verifiable supply (stock/freight/IDs)
 *   hide_duplicate  – priority 3: same title as a better-placed product
 *   stop_reprice    – priority 4: price missing, no profit, under target or channel price mismatch
 */
export function classifyProducts(products, nowMs) {
  const rows = products.map((product) => {
    const variants = product.variants.map((variant) => ({
      id: variant.id,
      supply: supplyProblems(variant.offer, nowMs),
      price: priceProblems(variant.price, variant.listings),
    }));
    const listings = product.variants.flatMap((variant) => variant.listings);
    const published = listings.filter((listing) => listing.status === "published");
    const supplyOk = variants.some((variant) => variant.supply.length === 0);
    const priceOk = variants.some((variant) => variant.supply.length === 0 && variant.price.length === 0);
    return {
      productId: product.id,
      title: product.title_ja,
      titleKey: normalizeTitleKey(product.title_ja),
      active: product.active === true,
      variants: product.variants.length,
      supplyOkVariants: variants.filter((variant) => variant.supply.length === 0).length,
      supplyReasons: [...new Set(variants.flatMap((variant) => variant.supply))],
      priceReasons: [...new Set(variants.flatMap((variant) => variant.price))],
      supplyOk,
      priceOk,
      publishedListings: published.length,
      newfindPromotedVariants: product.variants.filter((variant) => variant.newfindPromoted).length,
      listings: listings.map((listing) => ({
        channel: listing.channel,
        status: listing.status,
        externalProductId: listing.external_product_id ?? null,
        price: Number(listing.selling_price),
      })),
      offers: product.variants.map((variant) => variant.offer && ({
        supplier: variant.offer.supplier_code,
        productId: variant.offer.supplier_product_id,
        variantId: variant.offer.supplier_variant_id,
        unitCost: Number(variant.offer.unit_cost),
        shippingCost: Number(variant.offer.shipping_cost),
        currency: variant.offer.currency,
        inventory: Number(variant.offer.inventory),
        lastCheckedAt: variant.offer.last_checked_at ?? null,
      })).filter(Boolean),
      prices: product.variants.map((variant) => variant.price && ({
        sellingPrice: Number(variant.price.selling_price),
        fee: Number(variant.price.fee_amount),
        profit: Number(variant.price.expected_profit),
        margin: Number(variant.price.margin_rate),
      })).filter(Boolean),
      duplicateOf: null,
      action: "keep",
    };
  });

  // Duplicates: among active products sharing a title, keep the one with the
  // most sellable variants, then most live listings, then most variants.
  const groups = new Map();
  for (const row of rows) {
    if (!row.active || !row.titleKey) continue;
    const list = groups.get(row.titleKey) ?? [];
    list.push(row);
    groups.set(row.titleKey, list);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const ranked = [...list].sort((a, b) =>
      (b.supplyOkVariants - a.supplyOkVariants)
      || (b.publishedListings - a.publishedListings)
      || (b.variants - a.variants)
      || String(a.productId).localeCompare(String(b.productId)));
    for (const row of ranked.slice(1)) row.duplicateOf = ranked[0].productId;
  }

  for (const row of rows) {
    if (!row.supplyOk) row.action = "stop_supply";
    else if (row.duplicateOf) row.action = "hide_duplicate";
    else if (!row.priceOk) row.action = "stop_reprice";
    else row.action = "keep";
  }
  return rows;
}

// Legacy shop_listings: only TRACER-held stock (manual_inventory) is provable.
export function classifyLegacyListing(row) {
  const manual = row.manual_inventory === true;
  const stock = Number(row.inventory ?? 0);
  if (manual && stock > 0) return { action: "keep", reasons: ["own_stock"] };
  if (manual) return { action: "stop_supply", reasons: ["own_stock_zero"] };
  return { action: "stop_supply", reasons: ["supplier_supply_unverifiable"] };
}

export function summarize(rows, legacyRows) {
  const count = (list, key) => list.reduce((acc, row) => ({ ...acc, [row[key]]: (acc[row[key]] ?? 0) + 1 }), {});
  const liveRefs = (filter) => {
    const out = { shopify: 0, base: 0 };
    for (const row of rows.filter(filter)) {
      for (const listing of row.listings) if (listing.status === "published" && out[listing.channel] !== undefined) out[listing.channel] += 1;
    }
    return out;
  };
  return {
    commerceProducts: rows.length,
    activeCommerceProducts: rows.filter((row) => row.active).length,
    actions: count(rows.filter((row) => row.active), "action"),
    publishedListingsToStop: liveRefs((row) => row.active && row.action !== "keep"),
    publishedListingsKept: liveRefs((row) => row.active && row.action === "keep"),
    newfindPromotedVariantsToWithdraw: rows.filter((row) => row.active && row.action !== "keep").reduce((n, row) => n + row.newfindPromotedVariants, 0),
    supplyReasonCounts: rows.filter((row) => row.active).flatMap((row) => row.supplyReasons).reduce((acc, r) => ({ ...acc, [r]: (acc[r] ?? 0) + 1 }), {}),
    priceReasonCounts: rows.filter((row) => row.active).flatMap((row) => row.priceReasons.map((r) => r.split(":")[0])).reduce((acc, r) => ({ ...acc, [r]: (acc[r] ?? 0) + 1 }), {}),
    duplicatesFound: rows.filter((row) => row.active && row.duplicateOf).length,
    legacyPublished: legacyRows.length,
    legacyActions: count(legacyRows, "action"),
  };
}
