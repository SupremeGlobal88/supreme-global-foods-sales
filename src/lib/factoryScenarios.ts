import { reloadFromStorage, generateInvoiceForOrder } from "./dataService";
import { pushOrder, pushProducts, pushInvoice, pushAudit } from "./firebaseSync";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";

/**
 * FACTORY SCENARIOS + RETURNS — additive business flows (script v5 / 2027)
 *
 * SCENARIO 1 — ORDER AMENDMENT AFTER PICKING HAS STARTED
 *   The picker amends item quantities with a reason. Stock is adjusted by the
 *   delta (both directions), the order totals are recalculated, and if an
 *   invoice already exists it is updated with the new totals and the balance
 *   is recalculated (generateInvoiceForOrder is the script's "change
 *   function" — customer statements rebalance from the invoice balance).
 *   The amendment lands as `amendment.status = "pending"` and the OFFICE
 *   confirms it (confirmAmendment) — per the script the office must confirm
 *   with all details visible.
 *
 * SCENARIO 3 — SHORT STOCK AT PICKING
 *   The picker reports ordered vs available qty per item. No automatic stock
 *   change — the office corrects SOH manually (per the script). Reports are
 *   stored on the order (`shortStockReports`) and reviewed office-side.
 *
 * Q6 — RETURNS & EXCHANGES
 *   Returned goods go to a HOLDING AREA (product.holdingQty) — never straight
 *   back into sellable stock. The office reviews holding and either returns
 *   goods to sellable or discards them. A credit note (RC invoice, balanceDue
 *   0) is issued automatically and linked to the order.
 *
 * ITEM 7 — AT-THE-DOOR DELIVERY EXCEPTIONS
 *   Driver/rep raises an exception (refused / damaged / short / partial) with
 *   photos + reason; the order moves to status "delivery_exception" so the
 *   office can see it. The office resolves: re-deliver, mark delivered, or
 *   cancel (write-off). Exceptions NEVER auto-create returns.
 *
 * SCRIPT g.iv–vii — AT-THE-DOOR RETURNS / EXCHANGES
 *   Driver/rep selects the invoice, items + quantities, reason, photo of the
 *   returned stock and collects BOTH signatures (customer + rep). The entry
 *   lands pending manager approval — approve: goods to holding, credit note
 *   issued, exchanges handled (same-item swap = no money moves; different
 *   item = replacement lines on the order + invoice rebalanced, difference
 *   outstanding). The factory restocks from holding via reviewHolding().
 *
 * Q7 — buildOrderTrail() renders the full lifecycle (captured → picking →
 *   ready → delivered/collected → invoiced → paid) for the traceability view.
 *
 * Everything here is additive: new fields on existing records, no migrations,
 * no changes to existing handlers.
 */

// ---------- low-level store helpers (same direct-write pattern as the app) ----------

// v2.16.4 — route through the compressed-storage wrapper. Raw
// localStorage.getItem on sgf_orders/sgf_products/sgf_invoices returns the
// LZ-compressed blob (these keys are ALWAYS stored compressed), JSON.parse
// threw, and every readStore-based flow (recordReturn, reviewHolding,
// recordDeliveryException, amendments) silently saw an empty store and
// failed with "Order not found — try again in a moment."
function readStore(key: string): any[] {
  try {
    return JSON.parse(getStorageItem(key) || "[]");
  } catch {
    return [];
  }
}
function writeStore(key: string, value: any[]) {
  setStorageItem(key, JSON.stringify(value));
}

function notifyOrdersChanged() {
  try {
    window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } }));
  } catch {}
}

async function audit(action: string, entityType: string, entityId: any, details: string, userName: string) {
  try {
    const entry = {
      id: Date.now() + Math.random(),
      action,
      entityType,
      entityId: String(entityId),
      details,
      userName,
      createdAt: new Date().toISOString(),
    };
    const log = readStore("sgf_auditLog");
    log.unshift(entry);
    writeStore("sgf_auditLog", log);
    await pushAudit(entry);
  } catch (e: any) {
    console.warn("[factoryScenarios] audit:", e?.message);
  }
}

function findOrder(orderId: any) {
  const all = readStore("sgf_orders");
  const idx = all.findIndex((o: any) => o.id == orderId);
  return { all, idx, order: idx >= 0 ? all[idx] : null };
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

// ---------- SCENARIO 1 — amendment after picking started ----------

export interface AmendChange {
  itemIndex: number;
  newQty: number;
}

/**
 * Amend item quantities on an order whose picking has started.
 * - stock adjusted by the unit delta (both directions)
 * - item line totals + order subtotal/VAT/total recalculated
 * - if an invoice exists it is updated and its balance recalculated
 *   (customer statement rebalance flows from the invoice balance)
 * - amendment stored as pending for office confirmation
 */
export async function amendOrderAfterPicking(
  orderId: any,
  changes: AmendChange[],
  reason: string,
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return { ok: false, message: "Order not found — try again in a moment." };
    const items = [...(order.items || [])];
    const applied: any[] = [];
    let subtotal = 0;

    for (const ch of changes) {
      const it = items[ch.itemIndex];
      if (!it) continue;
      const oldQty = Number(it.quantity) || 0;
      const newQty = Number(ch.newQty);
      if (!Number.isFinite(newQty) || newQty < 0) return { ok: false, message: "Quantities must be zero or more." };
      if (newQty === oldQty) continue;
      const conversion = Number(it.conversion) || 1;
      const unitPrice = Number(it.unitPrice) || 0;
      const oldLineTotal = Number(it.lineTotal) || round2(unitPrice * oldQty);
      const newLineTotal = round2(unitPrice * newQty);
      items[ch.itemIndex] = { ...it, quantity: newQty, lineTotal: newLineTotal };
      applied.push({
        productName: it.productName || "Unknown product",
        oldQty,
        newQty,
        oldLineTotal,
        newLineTotal,
        deltaUnits: round2((newQty - oldQty) * conversion),
      });
    }
    if (applied.length === 0) return { ok: false, message: "Nothing changed — enter at least one different quantity." };

    // Recalculate order totals with the same VAT rate the order already carries.
    for (const it of items) subtotal = round2(subtotal + (Number(it.lineTotal) || 0));
    const oldSubtotal = Number(order.subtotal) || 0;
    const vatRate = oldSubtotal > 0 && Number(order.vatAmount) ? (Number(order.vatAmount) / oldSubtotal) : 0.15;
    const vatAmount = round2(subtotal * vatRate);
    const total = round2(subtotal + vatAmount);

    // Stock adjustment by the unit delta (negative delta restores stock),
    // matched back to the ORIGINAL item snapshot (items[] is already mutated).
    const products = readStore("sgf_products");
    const productsById: Record<any, any> = {};
    for (const p of products) productsById[p.id] = p;
    const originalItems = order.items || [];
    for (const a of applied) {
      const orig = originalItems.find((o: any) => o.productName === a.productName && Number(o.quantity) === a.oldQty);
      const prod = orig ? productsById[orig.stockItemId] : null;
      if (!prod) continue;
      const deltaUnits = round2((a.newQty - a.oldQty) * (Number(orig.conversion) || 1));
      prod.quantity = round2((Number(prod.quantity) || 0) - deltaUnits);
    }
    writeStore("sgf_products", products);

    const nowIso = new Date().toISOString();
    all[idx] = {
      ...order,
      items,
      subtotal,
      vatAmount,
      total,
      amendment: {
        at: nowIso,
        by: byUser,
        reason: reason || "No reason given",
        status: "pending",
        changes: applied,
        invoiceNumber: null as string | null,
      },
      updatedAt: nowIso,
    };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders", "sgf_products"]);

    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push order:", e?.message); }
    try { await pushProducts(products); } catch (e: any) { console.warn("[factoryScenarios] push stock:", e?.message); }

    // Invoice + statement rebalance — only when an invoice already exists;
    // otherwise the office generates the invoice later as normal.
    const invoices = readStore("sgf_invoices");
    const existing = invoices.find((inv: any) => inv.orderId == orderId && inv.status !== "cancelled");
    if (existing) {
      try {
        const invNo = generateInvoiceForOrder(Number(orderId));
        all[idx] = { ...all[idx], amendment: { ...all[idx].amendment, invoiceNumber: invNo } };
        writeStore("sgf_orders", all);
        reloadFromStorage(["sgf_orders"]);
      } catch (e: any) {
        console.warn("[factoryScenarios] invoice rebalance:", e?.message);
      }
    }

    notifyOrdersChanged();
    const delta = round2(total - (Number(order.total) || 0));
    await audit("AMEND", "order", orderId,
      `Order ${order.orderNumber || orderId} amended after picking started by ${byUser}: ${applied.map((a: any) => `${a.productName} ${a.oldQty}→${a.newQty}`).join("; ")}. New total R ${total.toFixed(2)} (${delta >= 0 ? "+" : ""}R ${delta.toFixed(2)}). Invoice${existing ? " rebalanced" : " not yet issued"}. Awaiting office confirmation.`,
      byUser);
    return { ok: true, message: `Amendment recorded. New total R ${total.toFixed(2)} (${delta >= 0 ? "+" : ""}R ${delta.toFixed(2)}). The office must confirm this amendment.` };
  } catch (e: any) {
    console.warn("[factoryScenarios] amend:", e?.message);
    return { ok: false, message: "The amendment could not be saved — please try again." };
  }
}

/** Office confirmation of a pending amendment (script: office confirms with details). */
export async function confirmAmendment(orderId: any, byUser: string): Promise<boolean> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order || !order.amendment || order.amendment.status !== "pending") return false;
    all[idx] = { ...order, amendment: { ...order.amendment, status: "confirmed", confirmedAt: new Date().toISOString(), confirmedBy: byUser }, updatedAt: new Date().toISOString() };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push:", e?.message); }
    notifyOrdersChanged();
    await audit("AMEND_CONFIRM", "order", orderId, `Office confirmed the amendment on order ${order.orderNumber || orderId}.`, byUser);
    return true;
  } catch (e: any) {
    console.warn("[factoryScenarios] confirm amendment:", e?.message);
    return false;
  }
}

// ---------- SCENARIO 3 — short stock report at picking ----------

export interface ShortStockItem {
  itemIndex: number;
  availableQty: number;
}

/** Picker reports ordered vs available. SOH is corrected manually office-side. */
export async function reportShortStock(
  orderId: any,
  items: ShortStockItem[],
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return { ok: false, message: "Order not found — try again in a moment." };
    const reported: any[] = [];
    for (const s of items) {
      const it = (order.items || [])[s.itemIndex];
      if (!it) continue;
      const orderedQty = Number(it.quantity) || 0;
      const availableQty = Number(s.availableQty);
      if (!Number.isFinite(availableQty) || availableQty < 0 || availableQty > orderedQty) {
        return { ok: false, message: `Available qty for ${it.productName || "an item"} must be between 0 and the ordered qty (${orderedQty}).` };
      }
      if (availableQty === orderedQty) continue;
      reported.push({
        stockItemId: it.stockItemId,
        productName: it.productName || "Unknown product",
        orderedQty,
        availableQty,
        shortQty: round2(orderedQty - availableQty),
        unitLabel: it.unitLabel || null,
      });
    }
    if (reported.length === 0) return { ok: false, message: "Report at least one item that is short." };
    const report = {
      id: Date.now() + Math.random(),
      at: new Date().toISOString(),
      by: byUser,
      items: reported,
      status: "open" as "open" | "reviewed",
    };
    all[idx] = { ...order, shortStockReports: [...(order.shortStockReports || []), report], updatedAt: new Date().toISOString() };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push:", e?.message); }
    notifyOrdersChanged();
    await audit("SHORT_STOCK", "order", orderId,
      `Short stock reported on ${order.orderNumber || orderId} by ${byUser}: ${reported.map((r: any) => `${r.productName} short ${r.shortQty}${r.unitLabel ? " " + r.unitLabel : ""} (have ${r.availableQty}/${r.orderedQty})`).join("; ")}. Office to correct SOH manually.`,
      byUser);
    return { ok: true, message: "Short stock reported. The office will correct the stock manually." };
  } catch (e: any) {
    console.warn("[factoryScenarios] short stock:", e?.message);
    return { ok: false, message: "The report could not be saved — please try again." };
  }
}

/** Office marks a short-stock report as reviewed. */
export async function reviewShortStockReport(orderId: any, reportId: number, byUser: string): Promise<boolean> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return false;
    const reports = (order.shortStockReports || []).map((r: any) =>
      r.id === reportId ? { ...r, status: "reviewed", reviewedAt: new Date().toISOString(), reviewedBy: byUser } : r
    );
    all[idx] = { ...order, shortStockReports: reports, updatedAt: new Date().toISOString() };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push:", e?.message); }
    notifyOrdersChanged();
    return true;
  } catch (e: any) {
    console.warn("[factoryScenarios] review short stock:", e?.message);
    return false;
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

export interface ReturnItem {
  itemIndex: number;
  qty: number;
  reason: string;
}

/**
 * Record a return on a delivered/collected order:
 * - goods go to the product HOLDING AREA (holdingQty) — not sellable yet
 * - a credit note (RC invoice, nothing owed) is issued and linked
 */
export async function recordReturn(
  orderId: any,
  items: ReturnItem[],
  byUser: string
): Promise<{ ok: boolean; message: string; creditNoteNumber?: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return { ok: false, message: "Order not found — try again in a moment." };
    const returned: any[] = [];
    let creditTotal = 0;
    for (const r of items) {
      const it = (order.items || [])[r.itemIndex];
      if (!it) continue;
      const qty = Number(r.qty);
      if (!Number.isFinite(qty) || qty <= 0) return { ok: false, message: "Return quantities must be more than zero." };
      const unitPrice = Number(it.unitPrice) || 0;
      returned.push({
        stockItemId: it.stockItemId,
        productName: it.productName || "Unknown product",
        qty,
        unitLabel: it.unitLabel || null,
        unitPrice,
        reason: r.reason || "No reason given",
      });
      creditTotal = round2(creditTotal + qty * unitPrice);
    }
    if (returned.length === 0) return { ok: false, message: "Select at least one item to return." };

    // Move units into holding (never straight back to sellable).
    const products = readStore("sgf_products");
    const nowIso = new Date().toISOString();
    for (const r of returned) {
      const prod = products.find((p: any) => p.id == r.stockItemId);
      if (!prod) continue;
      const units = r.qty * (Number((order.items || []).find((it: any) => it.stockItemId == r.stockItemId)?.conversion) || 1);
      prod.holdingQty = round2((Number(prod.holdingQty) || 0) + units);
      prod.holdingHistory = [
        ...(prod.holdingHistory || []),
        { at: nowIso, by: byUser, qty: units, action: "to_holding", orderId, note: `Return on ${order.orderNumber || orderId}` },
      ];
    }
    writeStore("sgf_products", products);
    try { await pushProducts(products); } catch (e: any) { console.warn("[factoryScenarios] push stock:", e?.message); }

    // Credit note — RC invoice, nothing owed, linked to the order.
    const invoices = readStore("sgf_invoices");
    const nextId = invoices.reduce((m: number, i: any) => Math.max(m, Number(i.id) || 0), 0) + 1;
    const oldSub = Number(order.subtotal) || 0;
    const vatRate = oldSub > 0 && Number(order.vatAmount) ? (Number(order.vatAmount) / oldSub) : 0.15;
    const cnVat = round2(creditTotal * vatRate);
    const creditNoteNumber = `RC-${nowIso.slice(0, 10).replace(/-/g, "")}-${String(nextId).padStart(4, "0")}`;
    const creditNote = {
      id: nextId,
      invoiceNumber: creditNoteNumber,
      orderId,
      customerId: order.customerId,
      customer: order.customerName || null,
      status: "sent",
      issueDate: nowIso.slice(0, 10),
      dueDate: nowIso.slice(0, 10),
      items: returned.map((r: any) => ({ productName: r.productName, quantity: r.qty, unitPrice: r.unitPrice, lineTotal: round2(r.qty * r.unitPrice) })),
      subtotal: creditTotal,
      vatAmount: cnVat,
      total: round2(creditTotal + cnVat),
      amountPaid: round2(creditTotal + cnVat),
      balanceDue: 0,
      amountOutstanding: 0,
      creditNote: true,
      notes: `Credit note for goods returned on order ${order.orderNumber || orderId}. Items held for office review — see Holding Area.`,
      createdAt: nowIso,
      createdBy: byUser,
      updatedAt: nowIso,
    };
    invoices.unshift(creditNote);
    writeStore("sgf_invoices", invoices);
    try { await pushInvoice(creditNote); } catch (e: any) { console.warn("[factoryScenarios] push credit note:", e?.message); }

    all[idx] = {
      ...order,
      returns: [...(order.returns || []), { id: Date.now() + Math.random(), at: nowIso, by: byUser, items: returned, creditNoteNumber }],
      updatedAt: nowIso,
    };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders", "sgf_invoices", "sgf_products"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push order:", e?.message); }
    notifyOrdersChanged();
    try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "invoices", count: 1 } })); } catch {}
    await audit("RETURN", "order", orderId,
      `Return recorded on ${order.orderNumber || orderId} by ${byUser}: ${returned.map((r: any) => `${r.qty}${r.unitLabel ? " " + r.unitLabel : ""} ${r.productName}`).join("; ")}. Goods to HOLDING AREA. Credit note ${creditNoteNumber} (R ${creditNote.total.toFixed(2)}).`,
      byUser);
    return { ok: true, message: `Return recorded — goods are in the holding area. Credit note ${creditNoteNumber} issued.`, creditNoteNumber };
  } catch (e: any) {
    console.warn("[factoryScenarios] return:", e?.message);
    return { ok: false, message: "The return could not be saved — please try again." };
  }
}

/** Office reviews holding: return goods to sellable stock or discard them. */
export async function reviewHolding(
  stockItemId: any,
  qty: number,
  action: "to_sellable" | "discard",
  byUser: string,
  note?: string
): Promise<boolean> {
  try {
    const products = readStore("sgf_products");
    const idx = products.findIndex((p: any) => p.id == stockItemId);
    if (idx < 0) return false;
    const prod = products[idx];
    const holding = Number(prod.holdingQty) || 0;
    const units = Number(qty);
    if (!Number.isFinite(units) || units <= 0 || units > holding) return false;
    const nowIso = new Date().toISOString();
    const updated: any = {
      ...prod,
      holdingQty: round2(holding - units),
      holdingHistory: [
        ...(prod.holdingHistory || []),
        { at: nowIso, by: byUser, qty: units, action, note: note || "" },
      ],
    };
    if (action === "to_sellable") {
      updated.quantity = round2((Number(prod.quantity) || 0) + units);
    }
    products[idx] = updated;
    writeStore("sgf_products", products);
    reloadFromStorage(["sgf_products"]);
    try { await pushProducts(products); } catch (e: any) { console.warn("[factoryScenarios] push stock:", e?.message); }
    await audit(action === "to_sellable" ? "HOLDING_TO_SELLABLE" : "HOLDING_DISCARD", "product", stockItemId,
      `${units} units of ${prod.name || stockItemId} ${action === "to_sellable" ? "returned to sellable stock" : "discarded from holding"}. Remaining holding: ${updated.holdingQty}.`,
      byUser);
    return true;
  } catch (e: any) {
    console.warn("[factoryScenarios] review holding:", e?.message);
    return false;
  }
}

// ---------- ITEM 7 — at-the-door delivery exceptions ----------

export interface DeliveryExceptionInput {
  type: string; // short | damaged | refused | partial | other
  note: string;
  photos: string[];
  checkIn: { lat: number; lng: number; at: string; distanceKm?: number | null } | null;
}

/**
 * DRIVER AT THE DOOR — exception instead of delivery (script item 7).
 * Refused / damaged / short / partial: the order moves into an exception
 * state (status "delivery_exception") so the office can see it and decide.
 * Nothing is auto-returned or restocked — the office resolves it explicitly.
 */
export async function recordDeliveryException(
  orderId: any,
  input: DeliveryExceptionInput,
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return { ok: false, message: "Order not found — try again in a moment." };
    if (order.status !== "ready") return { ok: false, message: "This order is no longer on the trip sheet." };
    if (!input.type) return { ok: false, message: "Select the issue type first." };
    const nowIso = new Date().toISOString();
    all[idx] = {
      ...order,
      status: "delivery_exception",
      deliveryException: {
        type: input.type,
        note: input.note || null,
        photos: input.photos || [],
        checkIn: input.checkIn || null,
        at: nowIso,
        by: byUser,
        resolution: null,
      },
      updatedAt: nowIso,
    };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push:", e?.message); }
    notifyOrdersChanged();
    const typeLabel = { short: "Short delivery", damaged: "Damaged goods", refused: "Delivery refused", partial: "Partial delivery", other: "Other issue" }[input.type] || input.type;
    await audit("DELIVERY_EXCEPTION", "order", orderId,
      `Delivery exception on ${order.orderNumber || orderId} by ${byUser}: ${typeLabel}${input.note ? ` — ${input.note}` : ""}${input.photos?.length ? ` (${input.photos.length} photo(s))` : ""}. Order moved to exception state — awaiting office resolution.`,
      byUser);
    return { ok: true, message: `${typeLabel} recorded. The office will resolve this — continue to your next stop.` };
  } catch (e: any) {
    console.warn("[factoryScenarios] delivery exception:", e?.message);
    return { ok: false, message: "The exception could not be saved — please try again." };
  }
}

/**
 * OFFICE RESOLUTION of a delivery exception (script item 7).
 *  re_deliver — order goes back to Ready and re-joins the trip sheet
 *  delivered — the office confirms delivery after sorting it out with the customer
 *  cancel    — write-off; order cancelled (stock/invoicing handled via the
 *              normal office flows — exceptions never auto-create returns)
 */
export async function resolveDeliveryException(
  orderId: any,
  action: "re_deliver" | "delivered" | "cancel",
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order || order.status !== "delivery_exception") return { ok: false, message: "This exception has already been resolved." };
    const nowIso = new Date().toISOString();
    let next: any = { ...order, updatedAt: nowIso };
    let label = "";
    if (action === "re_deliver") {
      next.status = "ready";
      label = "re-queued for delivery";
    } else if (action === "delivered") {
      next.status = "delivered";
      next.deliveredAt = nowIso;
      next.deliveredBy = byUser;
      next.deliveryIssue = order.deliveryException?.note || order.deliveryException?.type || null;
      label = "marked delivered by the office";
    } else {
      next.status = "cancelled";
      label = "cancelled (write-off)";
    }
    next.deliveryException = { ...order.deliveryException, resolution: { action, at: nowIso, by: byUser } };
    all[idx] = next;
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push:", e?.message); }
    notifyOrdersChanged();
    try { await utilsLikeInvalidate(); } catch {}
    await audit("DELIVERY_EXCEPTION_RESOLVED", "order", orderId,
      `Delivery exception on ${order.orderNumber || orderId} resolved by ${byUser}: ${label}.`,
      byUser);
    return { ok: true, message: `Order ${label}.` };
  } catch (e: any) {
    console.warn("[factoryScenarios] resolve exception:", e?.message);
    return { ok: false, message: "Could not resolve the exception — please try again." };
  }
}

async function utilsLikeInvalidate() {
  // No direct tRPC access from the lib layer; the views invalidate themselves.
  return;
}

// ---------- SCRIPT g.iv–vii — AT-THE-DOOR RETURNS / EXCHANGES ----------

export interface DoorReturnItem {
  itemIndex: number; // index into the ORDER's items array
  qty: number;
  reason: string;
}

export interface DoorExchangeItem {
  stockItemId: any;
  productName: string;
  qty: number;
  unitPrice: number;
  unitLabel?: string | null;
  conversion?: number;
}

export interface DoorReturnInput {
  invoiceId: any;
  items: DoorReturnItem[];
  exchangeType: "none" | "same" | "different";
  exchangeItems: DoorExchangeItem[] | null; // for "different"
  photo: string | null;
  customerSignature: string | null;
  repSignature: string | null;
}

/**
 * DRIVER / REP AT THE CUSTOMER (script g.iv–vii):
 * selects the invoice, the items + quantities coming back, the reason, a
 * photo of the returned stock, and collects BOTH signatures (customer + rep).
 * The entry lands as `doorReturns[].status = "pending_approval"` — a manager
 * or super admin must approve before any goods move or any credit note is
 * issued. NOTHING happens automatically.
 */
export async function recordDoorReturn(
  input: DoorReturnInput,
  byUser: string
): Promise<{ ok: boolean; message: string; pendingId?: number }> {
  try {
    const invoices = readStore("sgf_invoices");
    const invoice = invoices.find((i: any) => i.id == input.invoiceId && i.status !== "cancelled" && !i.creditNote);
    if (!invoice) return { ok: false, message: "Select a valid invoice first." };
    const { all, idx, order } = findOrder(invoice.orderId);
    if (!order) return { ok: false, message: "The order for that invoice was not found." };
    if (!input.customerSignature) return { ok: false, message: "The customer must sign for the return/exchange." };
    if (!input.repSignature) return { ok: false, message: "You (the rep/driver) must sign too." };
    if (!input.photo) return { ok: false, message: "Take a photo of the returned stock." };

    const returned: any[] = [];
    for (const r of input.items || []) {
      const it = (order.items || [])[r.itemIndex];
      if (!it) continue;
      const qty = Number(r.qty);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      if (qty > (Number(it.quantity) || 0)) {
        return { ok: false, message: `Cannot return ${qty} of ${it.productName} — only ${it.quantity} on the invoice.` };
      }
      returned.push({
        stockItemId: it.stockItemId,
        productName: it.productName || "Unknown product",
        qty,
        unitLabel: it.unitLabel || null,
        unitPrice: Number(it.unitPrice) || 0,
        reason: r.reason || "No reason given",
      });
    }
    if (returned.length === 0) return { ok: false, message: "Enter a quantity for at least one returned item." };

    if (input.exchangeType === "different" && !(input.exchangeItems || []).length) {
      return { ok: false, message: "Select the replacement item(s) for the exchange." };
    }
    if (input.exchangeType === "same") {
      const first = returned[0];
      if (returned.length !== 1) return { ok: false, message: "A same-item swap must return exactly one line — record multiple lines as separate returns." };
      if (!first.stockItemId) return { ok: false, message: "Same-item swap needs a stocked product line." };
    }

    const nowIso = new Date().toISOString();
    const pendingId = Date.now() + Math.random();
    all[idx] = {
      ...order,
      doorReturns: [
        ...(order.doorReturns || []),
        {
          id: pendingId,
          at: nowIso,
          by: byUser,
          invoiceNumber: invoice.invoiceNumber,
          items: returned,
          exchange: {
            type: input.exchangeType,
            items: input.exchangeType === "different" ? (input.exchangeItems || []) : [],
          },
          photo: input.photo,
          customerSignature: input.customerSignature,
          repSignature: input.repSignature,
          status: "pending_approval" as "pending_approval" | "approved" | "rejected",
        },
      ],
      updatedAt: nowIso,
    };
    writeStore("sgf_orders", all);
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push:", e?.message); }
    notifyOrdersChanged();
    await audit("DOOR_RETURN", "order", order.id,
      `Door return/exchange on ${order.orderNumber || order.id} by ${byUser} against invoice ${invoice.invoiceNumber}: ${returned.map((r: any) => `${r.qty}${r.unitLabel ? " " + r.unitLabel : ""} ${r.productName}`).join("; ")}${input.exchangeType !== "none" ? ` — EXCHANGE (${input.exchangeType === "same" ? "same-item swap" : "different item"})` : ""}. Signed by customer + rep. AWAITING MANAGER APPROVAL.`,
      byUser);
    return { ok: true, message: "Return/exchange recorded — it awaits manager approval before goods move or a credit note is issued.", pendingId };
  } catch (e: any) {
    console.warn("[factoryScenarios] door return:", e?.message);
    return { ok: false, message: "Could not save the return/exchange — please try again." };
  }
}

/**
 * MANAGER / SUPER ADMIN approval of a door return (script g.iv–vii).
 * approve:
 *  - returned goods -> HOLDING AREA (factory restocks from holding via the
 *    existing holding review — never straight back to sellable)
 *  - same-item swap: replacement deducted from sellable stock now (net zero
 *    money movement — no credit note)
 *  - different item: replacement lines added to the order and the invoice
 *    regenerated — customer owes the difference (outstanding on the invoice);
 *    a credit note is issued for the returned goods (cheaper → net credit)
 * reject: entry marked rejected, nothing moves.
 */
export async function reviewDoorReturn(
  orderId: any,
  pendingId: number,
  action: "approve" | "reject",
  byUser: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const { all, idx, order } = findOrder(orderId);
    if (!order) return { ok: false, message: "Order not found." };
    const entries = order.doorReturns || [];
    const entry = entries.find((e: any) => e.id === pendingId);
    if (!entry || entry.status !== "pending_approval") return { ok: false, message: "This return has already been reviewed." };

    const nowIso = new Date().toISOString();

    if (action === "reject") {
      const updated = entries.map((e: any) => e.id === pendingId ? { ...e, status: "rejected", reviewedAt: nowIso, reviewedBy: byUser } : e);
      all[idx] = { ...order, doorReturns: updated, updatedAt: nowIso };
      writeStore("sgf_orders", all);
      reloadFromStorage(["sgf_orders"]);
      try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryScenarios] push:", e?.message); }
      notifyOrdersChanged();
      await audit("DOOR_RETURN_REJECTED", "order", orderId, `Door return on ${order.orderNumber || orderId} REJECTED by ${byUser}.`, byUser);
      return { ok: true, message: "Return rejected — nothing was moved or credited." };
    }

    // ---------- APPROVE ----------
    const products = readStore("sgf_products");
    const findProd = (id: any) => products.find((p: any) => p.id == id);
    const pushProd = async () => {
      writeStore("sgf_products", products);
      reloadFromStorage(["sgf_products"]);
      try { await pushProducts(products); } catch (e: any) { console.warn("[factoryScenarios] push stock:", e?.message); }
    };

    // 1) returned goods -> holding area
    for (const r of entry.items || []) {
      const prod = findProd(r.stockItemId);
      if (!prod) continue;
      const origLine = (order.items || []).find((it: any) => it.stockItemId == r.stockItemId);
      const units = r.qty * (Number(origLine?.conversion) || 1);
      prod.holdingQty = round2((Number(prod.holdingQty) || 0) + units);
      prod.holdingHistory = [
        ...(prod.holdingHistory || []),
        { at: nowIso, by: byUser, qty: units, action: "to_holding", orderId, note: `Door return on ${order.orderNumber || orderId} (invoice ${entry.invoiceNumber})` },
      ];
    }
    await pushProd();

    let creditNoteNumber: string | null = null;
    let invoiceNumber: string | null = null;

    if (entry.exchange?.type === "same") {
      // 2a) same-item swap: replacement leaves sellable stock now; the
      // returned unit sits in holding for the factory to restock or discard.
      const r = entry.items[0];
      const prod = findProd(r.stockItemId);
      if (prod) {
        const origLine = (order.items || []).find((it: any) => it.stockItemId == r.stockItemId);
        const units = r.qty * (Number(origLine?.conversion) || 1);
        prod.quantity = round2((Number(prod.quantity) || 0) - units);
        prod.holdingHistory = [
          ...(prod.holdingHistory || []),
          { at: nowIso, by: byUser, qty: units, action: "swap_out", orderId, note: `Same-item swap out on ${order.orderNumber || orderId}` },
        ];
      }
      await pushProd();
    } else if (entry.exchange?.type === "different") {
      // 2b) different item: add replacement lines to the order, deduct stock,
      // regenerate the invoice so the price difference becomes outstanding
      // (or nets against the credit note below if cheaper overall).
      const items = [...(order.items || [])];
      let subtotal = 0;
      for (const ex of entry.exchange.items || []) {
        const prod = findProd(ex.stockItemId);
        if (!prod) return { ok: false, message: `Replacement product not found (id ${ex.stockItemId}).` };
        const conversion = Number(ex.conversion) || 1;
        const qty = Number(ex.qty) || 0;
        if (qty <= 0) return { ok: false, message: "Replacement quantities must be more than zero." };
        const units = qty * conversion;
        if ((Number(prod.quantity) || 0) < units) {
          return { ok: false, message: `Not enough stock of ${ex.productName} for the exchange (need ${units}, have ${Number(prod.quantity) || 0}).` };
        }
        prod.quantity = round2((Number(prod.quantity) || 0) - units);
        items.push({
          stockItemId: ex.stockItemId,
          productCode: prod.productCode || null,
          productName: ex.productName || prod.name || prod.productName || "Replacement",
          quantity: qty,
          unit: ex.unitLabel || null,
          unitLabel: ex.unitLabel || null,
          conversion,
          unitPrice: Number(ex.unitPrice) || 0,
          lineTotal: round2((Number(ex.unitPrice) || 0) * qty),
          exchanged: true,
        });
      }
      for (const it of items) subtotal = round2(subtotal + (Number(it.lineTotal) || 0));
      const oldSub = Number(order.subtotal) || 0;
      const vatRate = oldSub > 0 && Number(order.vatAmount) ? (Number(order.vatAmount) / oldSub) : 0.15;
      const vatAmount = round2(subtotal * vatRate);
      const total = round2(subtotal + vatAmount);
      all[idx] = { ...order, items, subtotal, vatAmount, total, updatedAt: nowIso };
      await pushProd();
      const invoices = readStore("sgf_invoices");
      const existing = invoices.find((inv: any) => inv.orderId == order.id && inv.status !== "cancelled" && !inv.creditNote);
      if (existing) {
        try {
          invoiceNumber = generateInvoiceForOrder(Number(order.id));
          try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "invoices", count: 1 } })); } catch {}
        } catch (e: any) {
          console.warn("[factoryScenarios] exchange invoice rebalance:", e?.message);
        }
      }
    }

    // 3) credit note for returned goods (not for same-item swaps — no money moves)
    if (entry.exchange?.type !== "same") {
      const creditTotal = round2((entry.items || []).reduce((s: number, r: any) => s + r.qty * (Number(r.unitPrice) || 0), 0));
      const oldSub = Number(order.subtotal) || 0;
      const vatRate = oldSub > 0 && Number(order.vatAmount) ? (Number(order.vatAmount) / oldSub) : 0.15;
      const cnVat = round2(creditTotal * vatRate);
      const invoices = readStore("sgf_invoices");
      const nextId = invoices.reduce((m: number, i: any) => Math.max(m, Number(i.id) || 0), 0) + 1;
      creditNoteNumber = `RC-${nowIso.slice(0, 10).replace(/-/g, "")}-${String(nextId).padStart(4, "0")}`;
      const creditNote = {
        id: nextId,
        invoiceNumber: creditNoteNumber,
        orderId: order.id,
        customerId: order.customerId,
        customer: order.customerName || null,
        status: "sent",
        issueDate: nowIso.slice(0, 10),
        dueDate: nowIso.slice(0, 10),
        items: (entry.items || []).map((r: any) => ({ productName: r.productName, quantity: r.qty, unitPrice: r.unitPrice, lineTotal: round2(r.qty * r.unitPrice) })),
        subtotal: creditTotal,
        vatAmount: cnVat,
        total: round2(creditTotal + cnVat),
        amountPaid: round2(creditTotal + cnVat),
        balanceDue: 0,
        amountOutstanding: 0,
        creditNote: true,
        notes: `Credit note for door return on ${order.orderNumber || order.id} (invoice ${entry.invoiceNumber}). Goods in holding area pending factory restock.`,
        createdAt: nowIso,
        createdBy: byUser,
        updatedAt: nowIso,
      };
      invoices.unshift(creditNote);
      writeStore("sgf_invoices", invoices);
      try { await pushInvoice(creditNote); } catch (e: any) { console.warn("[factoryScenarios] push credit note:", e?.message); }
      reloadFromStorage(["sgf_invoices"]);
      try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "invoices", count: 1 } })); } catch {}
    }

    // 4) mark the entry approved
    const { all: all2, idx: idx2, order: order2 } = findOrder(orderId);
    const updated2 = (order2.doorReturns || []).map((e: any) => e.id === pendingId
      ? { ...e, status: "approved", reviewedAt: nowIso, reviewedBy: byUser, creditNoteNumber, invoiceNumber }
      : e);
    all2[idx2] = { ...order2, doorReturns: updated2, updatedAt: nowIso };
    writeStore("sgf_orders", all2);
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all2[idx2]); } catch (e: any) { console.warn("[factoryScenarios] push:", e?.message); }
    notifyOrdersChanged();
    await audit("DOOR_RETURN_APPROVED", "order", orderId,
      `Door return on ${order2.orderNumber || orderId} APPROVED by ${byUser}: ${(entry.items || []).map((r: any) => `${r.qty} ${r.productName}`).join("; ")} → holding area${creditNoteNumber ? ` · credit note ${creditNoteNumber}` : " (same-item swap — no credit note)"}${invoiceNumber ? ` · invoice ${invoiceNumber} rebalanced for the exchange` : ""}.`,
      byUser);
    return { ok: true, message: `Approved — goods are in the holding area${creditNoteNumber ? ` and credit note ${creditNoteNumber} was issued` : ""}${invoiceNumber ? `; invoice ${invoiceNumber} rebalanced (difference outstanding)` : ""}.` };
  } catch (e: any) {
    console.warn("[factoryScenarios] review door return:", e?.message);
    return { ok: false, message: "Could not review the return — please try again." };
  }
}

// ---------- Q7 — traceability lifecycle ----------

export interface TrailEntry {
  at: string;
  label: string;
  detail: string;
}

/** Full lifecycle of an order — captured → picking → ready → delivered → invoiced → paid. */
export function buildOrderTrail(order: any, invoice?: any): TrailEntry[] {
  const entries: TrailEntry[] = [];
  const push = (at: any, label: string, detail: string) => {
    const t = at ? new Date(at) : null;
    if (t && !isNaN(t.getTime())) entries.push({ at: t.toISOString(), label, detail });
  };
  push(order.createdAt, "Order captured", `${order.orderNumber || ""} — ${order.customerName || "customer"}${order.orderType === "sample" ? " (SAMPLE)" : order.orderType === "quote" ? " (QUOTE)" : ""}`);
  if (order.confirmedAt) push(order.confirmedAt, "Confirmed by office", order.confirmedBy || "");
  push(order.pickingStartedAt, "Picking started", order.pickingStartedBy || "factory");
  if (order.amendment) push(order.amendment.at, "Amendment recorded", `${order.amendment.by || ""}: ${(order.amendment.changes || []).map((c: any) => `${c.productName} ${c.oldQty}→${c.newQty}`).join("; ")}${order.amendment.status === "pending" ? " — AWAITING OFFICE CONFIRMATION" : " — confirmed"}`);
  for (const r of order.shortStockReports || []) push(r.at, "Short stock reported", `${r.by || ""}: ${(r.items || []).map((i: any) => `${i.productName} short ${i.shortQty}`).join("; ")}${r.status === "open" ? " — open" : " — reviewed"}`);
  for (const s of order.substitutions || []) push(s.at, "Product substituted at picking", `${s.by || ""}: took ${s.takenQty}${s.unitLabel ? " " + s.unitLabel : ""} of ${s.substituteName} to complete ${s.mainProductName} — stock adjusted, invoice unchanged${s.note ? ` — ${s.note}` : ""}`);
  if (order.pickingCompletedAt) push(order.pickingCompletedAt, "Picking completed", "");
  if (order.status === "ready" && order.readyAt) push(order.readyAt, "Ready for delivery", "");
  if (order.factoryCancel) push(order.factoryCancel.at, "Cancelled — return to barrels", `${(order.factoryCancel.items || []).length} item(s) — ${order.factoryCancel.pickerConfirmedAt ? "picker confirmed return" : "awaiting picker confirmation"}`);
  if (order.deliveryException) {
    push(order.deliveryException.at, "Delivery exception raised", `${order.deliveryException.type || "issue"} — ${order.deliveryException.by || ""}${order.deliveryException.checkIn?.lat ? ` · GPS ${Number(order.deliveryException.checkIn.lat).toFixed(4)}, ${Number(order.deliveryException.checkIn.lng).toFixed(4)}` : ""}${order.deliveryException.resolution ? "" : " — AWAITING OFFICE RESOLUTION"}`);
    if (order.deliveryException.resolution) {
      push(order.deliveryException.resolution.at, "Exception resolved", `${order.deliveryException.resolution.action === "re_deliver" ? "Re-queued for delivery" : order.deliveryException.resolution.action === "delivered" ? "Marked delivered by office" : "Order cancelled (write-off)"} by ${order.deliveryException.resolution.by || ""}`);
    }
  }
  if (order.deliveredAt) {
    push(order.deliveredAt, order.collectionMethod === "customer_collect" ? "Collected by customer at factory" : "Delivered",
      `${order.deliveredBy || ""}${order.deliveryCheckIn?.lat ? ` · GPS ${Number(order.deliveryCheckIn.lat).toFixed(4)}, ${Number(order.deliveryCheckIn.lng).toFixed(4)}` : ""}${order.collectionMethod === "customer_collect" ? `${order.collectedByName ? ` · collected by ${order.collectedByName}` : ""}${order.collectedByVehicle ? ` (${order.collectedByVehicle})` : ""}` : ""}${order.deliveryIssue ? ` · issue: ${order.deliveryIssue}` : ""}`);
  }
  for (const r of order.returns || []) push(r.at, "Return recorded", `${r.by || ""}: ${(r.items || []).map((i: any) => `${i.qty} ${i.productName}`).join("; ")} → holding area · credit note ${r.creditNoteNumber || "—"}`);
  for (const d of order.doorReturns || []) {
    push(d.at, "Door return/exchange at customer", `${d.by || ""} vs ${d.invoiceNumber || "invoice"}: ${(d.items || []).map((i: any) => `${i.qty} ${i.productName}`).join("; ")}${d.exchange?.type && d.exchange.type !== "none" ? ` — EXCHANGE (${d.exchange.type === "same" ? "same-item swap" : "different item"})` : ""} · signed by customer + rep${d.status === "pending_approval" ? " — AWAITING MANAGER APPROVAL" : d.status === "approved" ? ` — approved${d.creditNoteNumber ? ` · credit note ${d.creditNoteNumber}` : ""}${d.invoiceNumber ? ` · invoice ${d.invoiceNumber} rebalanced` : ""}` : " — rejected"}`);
    if (d.reviewedAt) push(d.reviewedAt, d.status === "approved" ? "Door return approved" : "Door return rejected", `${d.reviewedBy || ""}`);
  }
  if (invoice) {
    push(invoice.issueDate || invoice.createdAt, `Invoice ${invoice.invoiceNumber}`, `R ${Number(invoice.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}${invoice.creditNote ? " (CREDIT NOTE)" : ""} — ${invoice.status}${invoice.status === "paid" ? ` · PAID R ${Number(invoice.amountPaid || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}` : Number(invoice.balanceDue) > 0 ? ` · balance R ${Number(invoice.balanceDue).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}` : ""}`);
  }
  if (order.sampleCollectedAt) push(order.sampleCollectedAt, "Sample collected at factory", `${order.sampleCollectedBy || ""} (rep)`);
  if (order.sampleCheckedInAt) push(order.sampleCheckedInAt, "Sample checked in at customer", `${order.sampleCheckedInBy || ""}${order.sampleCheckInGeo ? ` · GPS ${Number(order.sampleCheckInGeo.lat).toFixed(4)}, ${Number(order.sampleCheckInGeo.lng).toFixed(4)}` : ""}`);
  entries.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  return entries;
}
