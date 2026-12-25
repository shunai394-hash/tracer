import assert from "node:assert/strict";
import { classifyProducts, classifyLegacyListing, summarize, supplyProblems } from "../lib/commerce/sellability.mjs";

const now = Date.parse("2026-12-25T00:00:00Z");
const fresh = { source_status: "verified", supplier_product_id: "p1", supplier_variant_id: "v1", ship_to: "JP", tracking_supported: true, inventory: 30, last_checked_at: "2026-12-24T12:00:00Z", supplier_code: "cj", unit_cost: 5, shipping_cost: 4, currency: "USD" };
const stale = { ...fresh, last_checked_at: "2026-11-15T19:03:16Z" };
const price = { selling_price: 4000, fee_amount: 200, expected_profit: 2000, margin_rate: 0.5 };
const live = (channel, id, p = 4000) => ({ channel, status: "published", external_product_id: id, selling_price: p });

assert.deepEqual(supplyProblems(fresh, now), []);
assert.deepEqual(supplyProblems(stale, now), ["supply_check_stale"]);
assert.ok(supplyProblems({ ...fresh, inventory: 0 }, now).includes("no_supplier_stock"));
assert.deepEqual(supplyProblems(null, now), ["no_supplier_offer"]);

const rows = classifyProducts([
  { id: "a", title_ja: "折りたたみ収納ボックス", active: true, variants: [{ id: "a1", offer: fresh, price, listings: [live("shopify", "1"), live("base", "2")] }] },
  { id: "b", title_ja: "折りたたみ収納ボックス（ブラック）", active: true, variants: [{ id: "b1", offer: fresh, price, listings: [live("shopify", "3")] }] },
  { id: "c", title_ja: "メイクブラシ収納", active: true, variants: [{ id: "c1", offer: stale, price, listings: [live("shopify", "4")], newfindPromoted: true }] },
  { id: "d", title_ja: "卓上ケーブル収納", active: true, variants: [{ id: "d1", offer: fresh, price, listings: [live("base", "5", 3900)] }] },
  { id: "e", title_ja: "スマホスタンド", active: true, variants: [{ id: "e1", offer: fresh, price: { ...price, margin_rate: 0.3 }, listings: [] }] },
], now);
const by = Object.fromEntries(rows.map((row) => [row.productId, row]));
assert.equal(by.a.action, "keep", "most-listed copy of a duplicate is kept");
assert.equal(by.b.action, "hide_duplicate");
assert.equal(by.b.duplicateOf, "a");
assert.equal(by.c.action, "stop_supply", "stale CJ check stops the product");
assert.equal(by.d.action, "stop_reprice", "channel price mismatch");
assert.ok(by.d.priceReasons.includes("listing_price_mismatch:base"));
assert.equal(by.e.action, "stop_reprice", "margin under target");

// One sellable variant is enough to keep a multi-variant product.
const [mixed] = classifyProducts([{ id: "m", title_ja: "ギフトセット", active: true, variants: [
  { id: "m1", offer: stale, price, listings: [] },
  { id: "m2", offer: fresh, price, listings: [live("shopify", "9")] },
] }], now);
assert.equal(mixed.action, "keep");

assert.deepEqual(classifyLegacyListing({ manual_inventory: true, inventory: 3 }), { action: "keep", reasons: ["own_stock"] });
assert.equal(classifyLegacyListing({ manual_inventory: true, inventory: 0 }).action, "stop_supply");
assert.equal(classifyLegacyListing({ manual_inventory: false, inventory: 10 }).action, "stop_supply");

const summary = summarize(rows, [{ action: "keep" }]);
assert.deepEqual(summary.actions, { keep: 1, hide_duplicate: 1, stop_supply: 1, stop_reprice: 2 });
assert.deepEqual(summary.publishedListingsToStop, { shopify: 2, base: 1 });
assert.deepEqual(summary.publishedListingsKept, { shopify: 1, base: 1 });
assert.equal(summary.newfindPromotedVariantsToWithdraw, 1);
console.log("sellability audit tests passed");
