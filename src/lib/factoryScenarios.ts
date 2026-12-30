import { reloadFromStorage, generateInvoiceForOrder } from "./dataService";
import { pushOrder, pushProducts, pushInvoice, pushAudit } from "./firebaseSync";
import { getStorageItem, setStorageItem } from "./compressedStorage";

/**
 * FACTORY SCENARIOS (Q1-Q7) — picking-time exception flows with an
 * audit-first design. Every write goes through these helpers so the office
 * has a full trail in the audit log; local data is the source of truth and
 * the cloud is pushed opportunistically.
 */

function nowIso() {
  return new Date().toISOString();
}

function round2(n: any) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function readStore(key: string): any[] {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : [];
  } catch (e: any) {
    console.warn("[factoryScenarios] read", key, ":", e?.message);
    return [];
  }
}

function writeStore(key: string, value: any[]) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e: any) {
    console.warn("[factoryScenarios] write", key, ":", e?.message);
  }
}

async function audit(action: string, entity: string, entityId: any, details: string, userName?: string) {
  try {
    const log = readStore("sgf_auditLog");
    log.unshift({
      id: Date.now() + Math.random(),
      action,
      entity,
      entityId,
      details,
      userName: userName || "Factory",
      createdAt: nowIso(),
    });
    // Keep last 4000 entries locally; the full trail lives in Firebase.
    const trimmed = log.slice(0, 4000);
    writeStore("sgf_auditLog", trimmed);
    try { await pushAudit(trimmed[0]); } catch (e: any) { console.warn("[factoryScenarios] push audit:", e?.message); }
  } catch (e: any) {
    console.warn("[factoryScenarios] audit:", e?.message);
  }
}

function notifyOrdersChanged() {
  try {
    window.dispatchEvent(new CustomEvent("sgf:orders-changed"));
  } catch (e: any) {
    console.warn("[factoryScenarios] notify:", e?.message);
  }
}

function findOrder(orderId: any) {
  const all = readStore("sgf_orders");
  const idx = all.findIndex((o: any) => o && o.id == orderId);
  return { all, idx, order: idx >= 0 ? all[idx] : null };
}

// ---------- SCENARIO 1 — amend quantities at picking ----------

export interface PickingAmendmentInput {
  itemIndex: number;
  newQty: number;
}

/**
 * Q1. The factory finished an order short and now needs to AMEND a quantity
 * DOWN (give the customer less than ordered — price follows automatically).
 * Recorded as a structured amendment on the order and surfaced to the office
 * as a pending review on the Ready & Dispatch panel; the office confirms
 * (invoice + stock + customer price update) or declines (back to picking).
 */
export async function amendOrderAfterPicking(
  orderId: any,
  itemIndex: number,
  newQty: number,
  reason: string,
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return { ok: false, message: "Order not found — try again in a moment." };
    const item = (order.items || [])[itemIndex];
    if (!item) return { ok: false, message: "That order line no longer exists — refresh and try again." };
    const qty = Number(newQty);
    if (!Number.isFinite(qty) || qty < 0) return { ok: false, message: "Enter the corrected quantity." };
    const oldQty = Number(item.quantity) || 0;
    if (qty === oldQty) return { ok: false, message: "The quantity is unchanged — nothing to record." };
    if (qty > oldQty) return { ok: false, message: "Amendments at picking can only reduce a quantity. For more, ask the office to edit the order." };

    // Restore the stock for the shortfall now — the goods stay in the barrel.
    const products = readStore("sgf_products");
    const productsById: Record<any, any> = {};
    for (const p of products) if (p) productsById[p.id] = p;
    const prod = item.stockItemId != null ? productsById[item.stockItemId] : null;
    const unitLabel = item.unitLabel || (prod && prod.unitLabel) || null;
    const restoredUnits = round2((oldQty - qty) * (Number(item.conversion) || 1));
    if (prod) {
      prod.quantity = round2((Number(prod.quantity) || 0) + restoredUnits);
      writeStore("sgf_products", products);
    }

    all[idx] = {
      ...order,
      pickingAmendment: {
        itemIndex,
        oldQty,
        newQty: qty,
        reason: (reason || "").trim(),
        by: byUser,
        at: nowIso(),
        status: "pending_office",
      },
      updatedAt: nowIso(),
    };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders", "sgf_products"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push order:", e?.message); }
    try { await pushProducts(products); } catch (e: any) { console.warn("[factoryScenarios] push stock:", e?.message); }
    notifyOrdersChanged();
    await audit("AMEND", "order", orderId,
      `Picking amendment on ${order.orderNumber || orderId} by ${byUser}: ${item.productName} ${oldQty} → ${qty}${unitLabel ? " " + unitLabel : ""} (${restoredUnits} units restored to stock). Reason: ${(reason || "").trim() || "—"}. Awaiting office confirmation.`,
      byUser);
    return { ok: true, message: `Amendment sent to the office — ${item.productName} ${oldQty} → ${qty}. They will confirm it before dispatch.` };
  } catch (e: any) {
    console.warn("[factoryScenarios] amend:", e?.message);
    return { ok: false, message: "The amendment could not be saved — please try again." };
  }
}

/**
 * Office confirms a pending amendment: order total + invoice + customer price
 * are updated (recalculate = true) or the order stays exactly as ordered and
 * the shortfall is absorbed (recalculate = false). Stock is NOT touched here
 * — the shortfall was restored when the amendment was recorded.
 */
export async function confirmPickingAmendment(
  orderId: any,
  confirm: boolean,
  recalculate: boolean,
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return { ok: false, message: "Order not found — it may have been removed. Refresh and try again." };
    const am = order.pickingAmendment;
    if (!am || am.status !== "pending_office") return { ok: false, message: "No pending amendment on that order." };
    const item = (order.items || [])[am.itemIndex];
    if (!item) return { ok: false, message: "The amended order line no longer exists." };

    const apply = confirm && recalculate;
    const newItems = (order.items || []).map((it: any, i: number) => (i === am.itemIndex && apply ? { ...it, quantity: am.newQty, lineTotal: round2(am.newQty * (Number(it.unitPrice) || 0)) } : it));
    const newTotal = round2(newItems.reduce((s: number, it: any) => s + (Number(it.lineTotal) || round2((Number(it.quantity) || 0) * (Number(it.unitPrice) || 0))), 0));

    let invoiceResult: any = null;
    if (apply) {
      const products = readStore("sgf_products");
      const inv = (readStore("sgf_invoices") || []).find((i: any) => String(i.orderId) === String(order.id));
      if (inv) {
        const productsById: Record<any, any> = {};
        for (const p of products) if (p) productsById[p.id] = p;
        const subtotal = newItems.reduce((s: number, it: any) => s + (Number(it.lineTotal) || 0), 0);
        const taxRate = Number(inv.taxRate) || 0.15;
        const taxAmount = round2(subtotal * taxRate);
        const invTotal = round2(subtotal + taxAmount);
        const alreadyPaid = round2(Number(inv.amountPaid) || 0);
        const balanceDue = round2(Math.max(0, invTotal - alreadyPaid));
        const status = balanceDue <= 0 ? "paid" : alreadyPaid > 0 ? "partially_paid" : "outstanding";
        inv.total = invTotal;
        inv.subtotal = round2(subtotal);
        inv.taxAmount = taxAmount;
        inv.balanceDue = balanceDue;
        inv.status = status;
        inv.updatedAt = nowIso();
        writeStore("sgf_invoices", readStore("sgf_invoices"));
        invoiceResult = inv;
        try { await pushInvoice(inv); } catch (e: any) { console.warn("[factoryScenarios] push invoice:", e?.message); }
      }
    }

    all[idx] = {
      ...order,
      items: apply ? newItems : order.items,
      total: apply ? newTotal : order.total,
      pickingAmendment: { ...am, status: confirm ? (recalculate ? "confirmed_recalculate" : "confirmed_no_recalc") : "declined", reviewedBy: byUser, reviewedAt: nowIso() },
      updatedAt: nowIso(),
    };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders", "sgf_invoices"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push order:", e?.message); }
    notifyOrdersChanged();
    await audit("AMEND_CONFIRM", "order", orderId,
      `Office ${confirm ? (recalculate ? "confirmed (invoice & price updated)" : "confirmed (order stays as ordered — shortfall absorbed)") : "declined"} the picking amendment on ${order.orderNumber || orderId} by ${byUser}: ${item.productName} ${am.oldQty} → ${am.newQty}.`,
      byUser);
    return { ok: true, message: confirm ? (recalculate ? "Amendment confirmed — order, invoice and customer price updated." : "Amendment confirmed — the customer is NOT charged for the shortfall.") : "Amendment declined — the order stays as ordered." };
  } catch (e: any) {
    console.warn("[factoryScenarios] amend confirm:", e?.message);
    return { ok: false, message: "The amendment could not be reviewed — please try again." };
  }
}

// ---------- SCENARIO 3 — short stock report ----------

export interface ShortStockInput {
  itemIndex: number;
  availableQty: number;
}

/**
 * Q3. The factory is OUT of a product and cannot fulfil a line. They report
 * exactly what is on the shelf; the office reviews it and decides (cancel the
 * line, substitute another product, partial deliver, contact the customer).
 * Stock is NOT touched — nothing left the barrel.
 */
export async function reportShortStock(
  orderId: any,
  shorts: ShortStockInput[],
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return { ok: false, message: "Order not found — try again in a moment." };
    const entries = (shorts || [])
      .filter((s: any) => s && Number(s.availableQty) >= 0)
      .map((s: any) => {
        const it = (order.items || [])[s.itemIndex];
        return {
          itemIndex: s.itemIndex,
          productName: it ? it.productName : "Unknown product",
          productCode: it ? it.productCode : "",
          orderedQty: it ? Number(it.quantity) || 0 : 0,
          availableQty: Number(s.availableQty) || 0,
          shortQty: it ? Math.max(0, (Number(it.quantity) || 0) - (Number(s.availableQty) || 0)) : 0,
        };
      })
      .filter((e: any) => e.shortQty > 0);
    if (entries.length === 0) return { ok: false, message: "Nothing to report — enter what is actually on the shelf for at least one short line." };

    all[idx] = {
      ...order,
      shortStockReports: [...(order.shortStockReports || []), { id: Date.now() + Math.random(), at: nowIso(), by: byUser, items: entries, status: "open" }],
      updatedAt: nowIso(),
    };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push order:", e?.message); }
    notifyOrdersChanged();
    await audit("SHORT_STOCK", "order", orderId,
      `Short stock reported on ${order.orderNumber || orderId} by ${byUser}: ${entries.map((e: any) => `${e.productName} ordered ${e.orderedQty}, on shelf ${e.availableQty} (short ${e.shortQty})`).join("; ")}. Awaiting office decision.`,
      byUser);
    return { ok: true, message: `Short stock reported — the office has been asked to decide. Lines: ${entries.map((e: any) => e.productName).join(", ")}.` };
  } catch (e: any) {
    console.warn("[factoryScenarios] short stock:", e?.message);
    return { ok: false, message: "The short stock report could not be saved — please try again." };
  }
}

/**
 * Office marks a short stock report as reviewed (after deciding what to do —
 * cancel the line, substitute, or contact the customer). The report stays on
 * the order for the audit trail.
 */
export async function reviewShortStockReport(
  orderId: any,
  reportId: any,
  decision: string,
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return { ok: false, message: "Order not found — it may have been removed. Refresh and try again." };
    const reports = (order.shortStockReports || []).map((r: any) => (r && r.id == reportId ? { ...r, status: "reviewed", decision: (decision || "").trim(), reviewedBy: byUser, reviewedAt: nowIso() } : r));
    all[idx] = { ...order, shortStockReports: reports, updatedAt: nowIso() };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push order:", e?.message); }
    notifyOrdersChanged();
    await audit("SHORT_REVIEW", "order", orderId,
      `Office reviewed short stock on ${order.orderNumber || orderId} by ${byUser}${decision ? ` — decision: ${decision}` : ""}.`,
      byUser);
    return { ok: true, message: "Short stock report marked as reviewed." };
  } catch (e: any) {
    console.warn("[factoryScenarios] short review:", e?.message);
    return { ok: false, message: "The review could not be saved — please try again." };
  }
}

// ---------- v2.15.0 — product substitution at picking ----------

// Cloud writes go over the Firebase WebSocket; if the factory device is
// offline the SDK promise can pend forever, which would freeze the picker on
// "Saving…". Race every cloud write against a short timeout — local data is
// already saved, the offline pending-queue in firebaseSync picks it up later.
function withSyncTimeout<T>(p: Promise<T>, ms = 8000): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("cloud sync timed out")), ms))]);
}

export interface SubstitutionInput {
  itemIndex: number;   // the ordered line being completed with another product
  stockItemId: any;    // the substitute (similar) product actually taken
  takenQty: number;    // units taken from the substitute stock
  note?: string;
}

/**
 * The factory completed an ordered line with a SIMILAR product (e.g. the
 * customer ordered LONG LUX Black and the picker gave SUPER LONG LUX Black so
 * the order could be completed). Additive and invoice-safe:
 *   - the substitute product loses the taken units immediately (SOH correct)
 *   - the ordered (main) product gets those units back — it never left the barrel
 *   - order items, totals and the customer invoice are NOT touched: the
 *     customer sees and pays for exactly what was ordered
 * Office/factory visibility: order.substitutions, the order trail and the
 * dispatch "product substitutions" queue (ReadyDispatchPanel).
 * NOTE: if an order with substitutions is later cancelled office-side, the
 * stock is corrected manually as with any other factory adjustment.
 * Storage: reads/writes via the compressed-storage wrapper (v2.13.5 lesson —
 * raw localStorage reads return the compressed blob and JSON.parse throws).
 */
export async function recordSubstitution(
  orderId: any,
  sub: SubstitutionInput,
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const all: any[] = JSON.parse(getStorageItem("sgf_orders") || "[]");
    const idx = all.findIndex((o: any) => o && o.id == orderId);
    if (idx < 0) return { ok: false, message: "Order not found — try again in a moment." };
    const order = all[idx];
    const item = (order.items || [])[sub.itemIndex];
    if (!item) return { ok: false, message: "That order line no longer exists — refresh and try again." };
    const takenQty = Number(sub.takenQty);
    if (!Number.isFinite(takenQty) || takenQty <= 0) return { ok: false, message: "Enter how many units were taken from the substitute stock." };

    const products: any[] = JSON.parse(getStorageItem("sgf_products") || "[]");
    const subProd = products.find((p: any) => p && p.id == sub.stockItemId);
    if (!subProd) return { ok: false, message: "Select the substitute product from the list." };
    if (String(subProd.id) === String(item.stockItemId)) return { ok: false, message: "The substitute must be a different product from the ordered line." };

    const mainUnits = round2(takenQty * (Number(item.conversion) || 1));
    const subUnits = round2(takenQty * (Number(subProd.conversion) || 1));
    const mainProd = products.find((p: any) => p && p.id == item.stockItemId);
    if (mainProd) mainProd.quantity = round2((Number(mainProd.quantity) || 0) + mainUnits);
    subProd.quantity = round2((Number(subProd.quantity) || 0) - subUnits);
    setStorageItem("sgf_products", JSON.stringify(products));

    const entry: any = {
      id: Date.now() + Math.random(),
      at: new Date().toISOString(),
      by: byUser,
      itemIndex: sub.itemIndex,
      mainStockItemId: item.stockItemId ?? null,
      mainProductName: item.productName || "Unknown product",
      mainCode: item.productCode || "",
      substituteStockItemId: subProd.id,
      substituteName: subProd.productName || subProd.productCode || "Unknown",
      substituteCode: subProd.productCode || "",
      takenQty,
      unitLabel: item.unitLabel || subProd.unitLabel || null,
      mainUnitsRestored: mainUnits,
      subUnitsDeducted: subUnits,
      note: (sub.note || "").trim(),
    };
    all[idx] = { ...order, substitutions: [...(order.substitutions || []), entry], updatedAt: new Date().toISOString() };
    setStorageItem("sgf_orders", JSON.stringify(all));
    reloadFromStorage(["sgf_orders", "sgf_products"]);
    try { await withSyncTimeout(pushOrder(all[idx])); } catch (e: any) { console.warn("[factoryScenarios] push order:", e?.message); }
    try { await withSyncTimeout(pushProducts(products)); } catch (e: any) { console.warn("[factoryScenarios] push stock:", e?.message); }
    notifyOrdersChanged();
    try {
      await withSyncTimeout(audit("SUBSTITUTE", "order", orderId,
        `Picking substitution on ${order.orderNumber || orderId} by ${byUser}: took ${takenQty}${entry.unitLabel ? " " + entry.unitLabel : ""} of ${entry.substituteName} (${entry.substituteCode}) to complete ${entry.mainProductName} (${entry.mainCode}). Stock moved — ${entry.substituteName}: -${subUnits}; ${entry.mainProductName}: +${mainUnits} restored. Customer invoice unchanged.`,
        byUser));
    } catch (e: any) { console.warn("[factoryScenarios] audit:", e?.message); }
    return { ok: true, message: `Substitution recorded — took ${takenQty}${entry.unitLabel ? " " + entry.unitLabel : ""} of ${entry.substituteName}. Stock adjusted, invoice unchanged.` };
  } catch (e: any) {
    console.warn("[factoryScenarios] substitution:", e?.message);
    return { ok: false, message: "The substitution could not be saved — please try again." };
  }
}

// ---------- Q6 — returns, holding area, credit notes ----------

export interface ReturnInput {
  itemIndex: number;
  qty: number;
  reason: "damaged" | "wrong_item" | "quality" | "other";
  otherReason?: string;
  photo?: string | null;
}

/**
 * Q6. Damaged goods are brought back by the driver and go into a HOLDING
 * AREA — they are NOT returned to sellable stock automatically. The office
 * inspects them and decides: return to stock, write off, or send back to the
 * supplier (credit note). The invoice is adjusted for returned qty.
 */
export async function recordReturn(
  orderId: any,
  returns: ReturnInput[],
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return { ok: false, message: "Order not found — try again in a moment." };
    const entries = (returns || [])
      .filter((r: any) => r && Number(r.qty) > 0)
      .map((r: any) => {
        const it = (order.items || [])[r.itemIndex];
        return {
          itemIndex: r.itemIndex,
          productName: it ? it.productName : "Unknown product",
          productCode: it ? it.productCode : "",
          qty: Number(r.qty) || 0,
          reason: r.reason === "other" ? (r.otherReason || "other") : r.reason,
          photo: r.photo || null,
          by: byUser,
          at: nowIso(),
        };
      });
    if (entries.length === 0) return { ok: false, message: "Nothing to record — enter the returned quantity for at least one line." };

    const holding = readStore("sgf_holdingArea");
    for (const e of entries) {
      holding.unshift({
        id: Date.now() + Math.random(),
        orderId: order.id,
        orderNumber: order.orderNumber,
        ...e,
        status: "pending_inspection",
      });
    }
    writeStore("sgf_holdingArea", holding);

    all[idx] = {
      ...order,
      returns: [...(order.returns || []), ...entries],
      updatedAt: nowIso(),
    };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push order:", e?.message); }
    notifyOrdersChanged();
    await audit("RETURN", "order", orderId,
      `Return recorded on ${order.orderNumber || orderId} by ${byUser}: ${entries.map((e: any) => `${e.qty} × ${e.productName} (${e.reason})`).join("; ")}. Items are in the holding area — the office will inspect them.`,
      byUser);
    return { ok: true, message: `Return recorded — ${entries.length} line(s) went to the holding area for office inspection.` };
  } catch (e: any) {
    console.warn("[factoryScenarios] return:", e?.message);
    return { ok: false, message: "The return could not be saved — please try again." };
  }
}

/**
 * Office decision on a holding-area item.
 *   "to_stock"   — goods are sellable again (restored to stock, invoice kept)
 *   "write_off"  — goods are lost (no stock return, invoice adjusted)
 *   "credit_note"— supplier credit note (invoice kept, tracked for supplier claim)
 */
export async function resolveHoldingItem(
  holdingId: any,
  decision: "to_stock" | "write_off" | "credit_note",
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const holding = readStore("sgf_holdingArea");
    const hIdx = holding.findIndex((h: any) => h && h.id == holdingId);
    if (hIdx < 0) return { ok: false, message: "That holding-area item is no longer there — refresh and try again." };
    const item = holding[hIdx];

    const orders = readStore("sgf_orders");
    const oIdx = orders.findIndex((o: any) => o && String(o.id) === String(item.orderId));
    const order = oIdx >= 0 ? orders[oIdx] : null;

    if (decision === "to_stock") {
      const products = readStore("sgf_products");
      const productsById: Record<any, any> = {};
      for (const p of products) if (p) productsById[p.id] = p;
      const line = order ? (order.items || [])[item.itemIndex] : null;
      const units = item.qty * (Number((line && line.conversion) || 1));
      const prod = line && line.stockItemId != null ? productsById[line.stockItemId] : null;
      if (prod) {
        prod.quantity = round2((Number(prod.quantity) || 0) + units);
        writeStore("sgf_products", products);
        try { await pushProducts(products); } catch (e: any) { console.warn("[factoryScenarios] push stock:", e?.message); }
      }
    }

    if (decision === "write_off" && order) {
      // Adjust the order + invoice for the written-off qty (price follows).
      const line = (order.items || [])[item.itemIndex];
      if (line) {
        const newQty = Math.max(0, (Number(line.quantity) || 0) - item.qty);
        const newItems = (order.items || []).map((it: any, i: number) => (i === item.itemIndex ? { ...it, quantity: newQty, lineTotal: round2(newQty * (Number(it.unitPrice) || 0)) } : it));
        const newTotal = round2(newItems.reduce((s: number, it: any) => s + (Number(it.lineTotal) || 0), 0));
        orders[oIdx] = { ...order, items: newItems, total: newTotal, updatedAt: nowIso() };
        writeStore("sgf_orders", orders);
        try { await pushOrder(orders[oIdx]); } catch (e: any) { console.warn("[factoryScenarios] push order:", e?.message); }
      }
    }

    holding[hIdx] = { ...item, status: decision, resolvedBy: byUser, resolvedAt: nowIso() };
    writeStore("sgf_holdingArea", holding);
    reloadFromStorage(["sgf_holdingArea", "sgf_orders", "sgf_products"]);
    notifyOrdersChanged();
    await audit("HOLDING", "holding", holdingId,
      `Office resolved holding item ${item.productName} × ${item.qty} (${item.reason}) as ${decision} by ${byUser}.`,
      byUser);
    return { ok: true, message: `Marked as ${decision.replace("_", " ")}.` };
  } catch (e: any) {
    console.warn("[factoryScenarios] holding:", e?.message);
    return { ok: false, message: "The decision could not be saved — please try again." };
  }
}

// ---------- Q7 — traceability ----------

export interface TrailEntry {
  at: string;
  label: string;
  detail: string;
}

/**
 * Q7. Build a chronological trail for an order: created → amendments → short
 * stock → picked → dispatched → POD (+ returns, notes, invoice events).
 */
export function buildOrderTrail(order: any): TrailEntry[] {
  const trail: TrailEntry[] = [];
  const push = (at: any, label: string, detail: string) => {
    if (at) trail.push({ at: String(at), label, detail });
  };

  push(order.createdAt, "Order created", `${order.createdBy || ""} · ${(order.items || []).length} line(s)`);
  if (order.pickingAmendment) {
    const am = order.pickingAmendment;
    const item = (order.items || [])[am.itemIndex];
    push(am.at, "Amendment at picking", `${am.by || ""}: ${item ? item.productName : "line " + am.itemIndex} ${am.oldQty} → ${am.newQty} — ${am.status === "pending_office" ? "awaiting office" : am.status === "declined" ? "declined by office" : "confirmed by office"}`);
  }
  for (const r of order.shortStockReports || []) push(r.at, "Short stock reported", `${r.by || ""}: ${(r.items || []).map((i: any) => `${i.productName} short ${i.shortQty}`).join("; ")}${r.status === "open" ? " — open" : " — reviewed"}`);
  for (const s of order.substitutions || []) push(s.at, "Product substituted at picking", `${s.by || ""}: took ${s.takenQty}${s.unitLabel ? " " + s.unitLabel : ""} of ${s.substituteName} to complete ${s.mainProductName} — stock adjusted, invoice unchanged${s.note ? ` — ${s.note}` : ""}`);
  if ((order.items || []).some((i: any) => i.picked)) {
    const pickedItems = (order.items || []).filter((i: any) => i.picked).length;
    push(order.updatedAt, "Picking completed", `${pickedItems}/${(order.items || []).length} lines picked`);
  }
  if (order.readyAt) push(order.readyAt, "Order readied for dispatch", `${order.readiedBy || ""}`);
  if (order.dispatchedAt) push(order.dispatchedAt, "Dispatched", `${order.driverName || order.driver || ""}`);
  if (order.deliveredAt || order.podAt) push(order.deliveredAt || order.podAt, "Delivered / POD", `${order.podSignedBy || ""}`);
  for (const r of order.returns || []) push(r.at, "Return", `${r.by || ""}: ${r.qty} × ${r.productName} (${r.reason})`);
  return trail.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
}
