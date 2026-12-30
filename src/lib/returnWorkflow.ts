import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";
import { reloadFromStorage, dataService } from "@/lib/dataService";
import { pushOrder, pushProducts } from "@/lib/firebaseSync";

/**
 * v2.16.0 — CUSTOMER RETURNS WORKFLOW
 * Full lifecycle, built on the existing machinery (credit notes, holding
 * area, trip sheet, geo check-ins, photos/signatures):
 *
 *  1. Office: pick an INVOICE (not just an order), choose the person who
 *     will collect the return — sales rep, driver, or both. The return
 *     appears on that person's run like an order.
 *  2. At the customer: geo check-in, select invoice → item → quantity,
 *     choose REPLACEMENT or CREDIT NOTE, both parties sign, rep photographs
 *     the returned stock. Goods move to the holding area on submit.
 *  3. Factory: "Stock returned" button → office gets a notification; goods
 *     stay in holding until reviewed.
 *  4. Office allocates the outcome:
 *       - CREDIT NOTE  → creditNote.allocateCredit (standard credit-note
 *         accounting against that invoice).
 *       - REPLACEMENT  → office either picks the SAME items (auto-creates a
 *         new normal order in pending, following the standard order process)
 *         or different items (manual order — the credit note issued at
 *         collection is applied to the original invoice as per normal
 *         invoicing, then the new order's invoice stands on its own).
 *
 * All state lives on `order.stockReturn` so every device sees the same
 * lifecycle through the existing orders subscription. Requests are also
 * mirrored to `sgf_returnRequests` for a standalone audit view.
 */

export type ReturnPerson = "rep" | "driver" | "both";

export interface ReturnItem {
  itemIndex: number;
  productId?: number | string;
  productName?: string;
  qty: number;
  unitLabel?: string;
  reason?: string;
  resolution?: "replacement" | "credit";
  replacedBy?: { productId: number | string; productName: string; qty: number; unitPrice?: number };
}

export interface StockReturn {
  id: string;
  orderId: number | string;
  orderNumber: string;
  invoiceNumber: string;
  customerId: number | string;
  customerName?: string;
  assignedTo: ReturnPerson;
  assignedToName?: string;
  assignedBy: string;
  createdAt: string;
  status:
    | "awaiting_collection"   // office activated, waiting for the rep/driver
    | "checked_in"            // geo check-in done at the customer
    | "collected"             // goods taken, signatures + photo captured
    | "returned_to_factory"   // factory confirmed physical return
    | "completed";            // office resolved (credit allocated / replacement order)
  items: ReturnItem[];
  resolution: "replacement" | "credit" | "mixed";
  collectedAt?: string;
  collectedBy?: string;
  customerSignature?: string;
  repSignature?: string;
  photos?: string[];
  geo?: { lat: number; lng: number; at: string };
  factoryReceivedAt?: string;
  factoryReceivedBy?: string;
  completedAt?: string;
  completedBy?: string;
  outcome?: {
    kind: "credit" | "replacement" | "mixed";
    creditNoteNumber?: string;
    replacementOrderId?: number | string;
    replacementOrderNumber?: string;
    notes?: string;
  };
  creditNoteNumber?: string; // auto-issued at collection (standard pattern)
  notes?: string;
}

function readOrders(): any[] {
  const raw = getStorageItem("sgf_orders");
  return raw ? JSON.parse(raw) : [];
}

function writeOrders(all: any[]): void {
  setStorageItem("sgf_orders", JSON.stringify(all));
  reloadFromStorage(["sgf_orders"]);
}

function notify(title: string, message: string, forRole: string): void {
  try {
    const raw = getStorageItem("sgf_notifications");
    const all: any[] = raw ? JSON.parse(raw) : [];
    all.unshift({
      id: Date.now() + Math.random(),
      title, message, forRole, createdAt: new Date().toISOString(), read: false,
    });
    setStorageItem("sgf_notifications", JSON.stringify(all));
    reloadFromStorage(["sgf_notifications"]);
  } catch {}
  try {
    window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "notifications", count: 1 } }));
  } catch {}
}

function mirrorReturnRequest(sr: StockReturn): void {
  try {
    const raw = getStorageItem("sgf_returnRequests");
    const all: any[] = raw ? JSON.parse(raw) : [];
    const idx = all.findIndex((r: any) => r.id === sr.id);
    if (idx >= 0) all[idx] = sr; else all.unshift(sr);
    setStorageItem("sgf_returnRequests", JSON.stringify(all));
    reloadFromStorage(["sgf_returnRequests"]);
  } catch {}
}

function saveReturnOnOrder(sr: StockReturn): any | null {
  const all = readOrders();
  const idx = all.findIndex((o: any) => o.id == sr.orderId);
  if (idx < 0) return null;
  all[idx] = { ...all[idx], stockReturn: sr, updatedAt: new Date().toISOString() };
  writeOrders(all);
  return all[idx];
}

/** Invoice-driven: office activates a return on a specific invoice. */
export async function activateStockReturn(input: {
  orderId: number | string;
  invoiceNumber: string;
  assignedTo: ReturnPerson;
  assignedToName?: string;
  by: string;
}): Promise<{ ok: boolean; message: string; stockReturn?: StockReturn }> {
  const all = readOrders();
  const order = all.find((o: any) => o.id == input.orderId);
  if (!order) return { ok: false, message: "Order not found." };
  if (order.stockReturn && !["completed"].includes(order.stockReturn.status)) {
    return { ok: false, message: `This order already has an active return (${order.stockReturn.status.replace(/_/g, " ")}).` };
  }
  const sr: StockReturn = {
    id: `RET-${order.orderNumber}-${Date.now()}`,
    orderId: order.id,
    orderNumber: order.orderNumber,
    invoiceNumber: input.invoiceNumber,
    customerId: order.customerId,
    customerName: order.customerName,
    assignedTo: input.assignedTo,
    assignedToName: input.assignedToName || input.assignedTo,
    assignedBy: input.by,
    createdAt: new Date().toISOString(),
    status: "awaiting_collection",
    items: [],
    resolution: "credit",
  };
  const updated = saveReturnOnOrder(sr);
  if (!updated) return { ok: false, message: "Order not found." };
  mirrorReturnRequest(sr);
  try { await pushOrder(updated); } catch (e: any) { console.warn("[returns] push:", e?.message); }
  notify(
    "Stock return activated",
    `${sr.orderNumber} (${input.invoiceNumber}) — collect from ${sr.customerName || "customer"}. Assigned to: ${sr.assignedToName}.`,
    "office",
  );
  return { ok: true, message: "Return activated — it now appears on the assigned person's run.", stockReturn: sr };
}

/** At the customer: geo check-in. */
export async function returnGeoCheckIn(sr: StockReturn, geo: { lat: number; lng: number }): Promise<{ ok: boolean; message: string }> {
  const next: StockReturn = { ...sr, geo: { ...geo, at: new Date().toISOString() }, status: "checked_in" };
  const updated = saveReturnOnOrder(next);
  if (!updated) return { ok: false, message: "Order not found." };
  mirrorReturnRequest(next);
  try { await pushOrder(updated); } catch {}
  return { ok: true, message: "Checked in at customer." };
}

/**
 * At the customer: capture items + quantities + resolution, both
 * signatures, photo. Goods go to the HOLDING AREA immediately (never
 * straight to sellable) and a credit note is issued in the background so
 * the office can allocate it per normal accounting.
 */
export async function collectStockReturn(input: {
  sr: StockReturn;
  items: ReturnItem[];
  resolution: "replacement" | "credit" | "mixed";
  customerSignature: string;
  repSignature: string;
  photos: string[];
  by: string;
}): Promise<{ ok: boolean; message: string }> {
  const { sr } = input;
  if (!input.items.length) return { ok: false, message: "Select at least one item to return." };
  if (!input.customerSignature) return { ok: false, message: "Customer signature is required." };
  if (!input.repSignature) return { ok: false, message: "Rep/driver signature is required." };
  if (!input.photos.length) return { ok: false, message: "Photograph the returned stock before confirming." };

  const all = readOrders();
  const oIdx = all.findIndex((o: any) => o.id == sr.orderId);
  if (oIdx < 0) return { ok: false, message: "Order not found." };

  // 1) Issue the credit note NOW (standard pattern) so the office can
  //    allocate it to the invoice whenever they process the outcome.
  let creditNoteNumber: string | undefined;
  try {
    const order = all[oIdx];
    const returnsForInvoice = input.items.map((it) => ({
      itemIndex: it.itemIndex,
      qty: it.qty,
      reason: it.reason || "stock return",
      unitLabel: it.unitLabel,
    }));
    // unitPrice is EXCL VAT — the customer PAID incl VAT, so the credit note
    // must refund the full invoiced value. create() derives subtotal/VAT from
    // the total when no line items are passed, so gross up by 15% here.
    const amountExclVat = returnsForInvoice.reduce((sum: number, r: any) => {
      const line = (order.items || [])[r.itemIndex];
      return sum + (Number(line?.unitPrice || line?.price || 0) * Number(r.qty));
    }, 0);
    const amount = Number((amountExclVat * 1.15).toFixed(2));
    const rawInv = getStorageItem("sgf_invoices");
    const invoicesArr: any[] = rawInv ? JSON.parse(rawInv) : [];
    const inv = invoicesArr.find((i: any) => i.invoiceNumber === sr.invoiceNumber);
    const res = dataService.creditNote.create({
      customerId: order.customerId,
      invoiceId: inv?.id ?? null,
      invoiceNumber: sr.invoiceNumber,
      amount: Number(amount.toFixed(2)),
      reason: `Stock return on ${sr.orderNumber}`,
    });
    if (res?.creditNote) creditNoteNumber = res.creditNote.creditNoteNumber;
  } catch (e: any) { console.warn("[returns] credit note:", e?.message); }

  // 2) Goods to holding area + restore nothing to sellable.
  try {
    const rawP = getStorageItem("sgf_products");
    const products: any[] = rawP ? JSON.parse(rawP) : [];
    for (const it of input.items) {
      const pIdx = products.findIndex((p: any) => p.id == it.productId);
      if (pIdx < 0) continue;
      const p = products[pIdx];
      products[pIdx] = {
        ...p,
        holdingQty: (Number(p.holdingQty) || 0) + Number(it.qty),
        holdingReason: `Return ${sr.orderNumber}`,
      };
      try { await pushProducts([products[pIdx]]); } catch {}
    }
    setStorageItem("sgf_products", JSON.stringify(products));
    reloadFromStorage(["sgf_products"]);
  } catch (e: any) { console.warn("[returns] holding:", e?.message); }

  // 3) Update the return record.
  const next: StockReturn = {
    ...sr,
    items: input.items,
    resolution: input.resolution,
    customerSignature: input.customerSignature,
    repSignature: input.repSignature,
    photos: input.photos,
    collectedAt: new Date().toISOString(),
    collectedBy: input.by,
    status: "collected",
    creditNoteNumber,
  };
  const updated = saveReturnOnOrder(next);
  if (!updated) return { ok: false, message: "Order not found." };
  mirrorReturnRequest(next);
  try { await pushOrder(updated); } catch {}

  // 4) Append to the order's standard returns trail (keeps existing
  //    returns/credit-note views consistent).
  try {
    const returns = Array.isArray(all[oIdx].returns) ? all[oIdx].returns : [];
    all[oIdx] = {
      ...all[oIdx],
      returns: [...returns, {
        at: next.collectedAt,
        by: input.by,
        items: input.items.map((it) => ({ itemIndex: it.itemIndex, qty: it.qty, reason: it.reason || "stock return", unitLabel: it.unitLabel, productName: it.productName })),
        creditNoteNumber,
        resolution: input.resolution,
        photos: input.photos.length,
        geo: next.geo || null,
      }],
    };
    writeOrders(all);
    try { await pushOrder(all[oIdx]); } catch {}
  } catch {}

  notify(
    "Stock return collected",
    `${sr.orderNumber}: ${input.items.reduce((s, i) => s + Number(i.qty), 0)} unit(s) collected by ${input.by}. Credit note ${creditNoteNumber || "—"} issued. Goods in holding area.`,
    "office",
  );
  return { ok: true, message: `Return collected. Credit note ${creditNoteNumber || ""} issued — office will allocate it.` };
}

/** Factory: mark the physical stock as returned to the factory. */
export async function markStockReturnedAtFactory(sr: StockReturn, by: string): Promise<{ ok: boolean; message: string }> {
  const next: StockReturn = { ...sr, factoryReceivedAt: new Date().toISOString(), factoryReceivedBy: by, status: "returned_to_factory" };
  const updated = saveReturnOnOrder(next);
  if (!updated) return { ok: false, message: "Order not found." };
  mirrorReturnRequest(next);
  try { await pushOrder(updated); } catch {}
  notify(
    "Returned stock arrived at factory",
    `${sr.orderNumber}: ${sr.items.reduce((s, i) => s + Number(i.qty), 0)} unit(s) marked returned by ${by}. Review the holding area and allocate the outcome.`,
    "office",
  );
  return { ok: true, message: "Stock marked returned — the office has been notified." };
}

/**
 * Office: allocate the outcome.
 *  - credit   → creditNote.allocateCredit (standard allocation to the invoice).
 *  - replacement → same items: auto-create a new normal order in `pending`
 *    (goes through the standard order process). Different items: the office
 *    creates the order manually; the credit note is applied to the original
 *    invoice per normal accounting.
 */
export async function allocateReturnOutcome(input: {
  sr: StockReturn;
  outcome: "credit" | "replacement" | "mixed";
  replacementItems?: { productId: number | string; productName: string; qty: number; unitPrice?: number }[];
  notes?: string;
  by: string;
}): Promise<{ ok: boolean; message: string; replacementOrderId?: number | string }> {
  const { sr } = input;
  if (!sr.creditNoteNumber && input.outcome !== "replacement") {
    return { ok: false, message: "No credit note on this return — collect it first." };
  }

  let replacementOrderId: number | string | undefined;
  let replacementOrderNumber: string | undefined;

  // Replacement: same items → auto-create a new normal order (standard
  // order process). Different items → office creates it manually; the
  // credit note covers the returned value on the original invoice.
  if (input.outcome === "replacement" || input.outcome === "mixed") {
    if (input.replacementItems && input.replacementItems.length) {
      const all = readOrders();
      const src = all.find((o: any) => o.id == sr.orderId);
      if (!src) return { ok: false, message: "Original order not found." };
      const newId = Date.now();
      const nowIso = new Date().toISOString();
      const items = input.replacementItems.map((it) => ({
        productId: it.productId,
        productName: it.productName,
        quantity: it.qty,
        unitPrice: it.unitPrice || 0,
        unitLabel: "",
        picked: false,
      }));
      const total = items.reduce((s, it) => s + Number(it.unitPrice || 0) * Number(it.quantity), 0);
      const newOrder = {
        ...src,
        id: newId,
        orderNumber: `ORD-REPL-${Date.now()}`,
        parentOrderId: src.id,
        returnId: sr.id,
        items,
        total: Number(total.toFixed(2)),
        status: "pending",
        createdAt: nowIso,
        updatedAt: nowIso,
        createdBy: input.by,
        orderType: src.orderType === "sample" ? "sample" : "normal",
        deliveryDate: src.deliveryDate || null,
        paymentTerms: src.paymentTerms || null,
        stockReturn: undefined,
        returns: [],
        invoices: [],
        deliveryPhotos: [],
        deliverySignature: null,
        deliveredAt: null,
        deliveredBy: null,
        collectionMethod: null,
        customerCollectionAt: null,
        customerCollectionSignature: null,
        customerCollectionPhoto: null,
      };
      all.push(newOrder);
      writeOrders(all);
      try { await pushOrder(newOrder); } catch {}
      replacementOrderId = newId;
      replacementOrderNumber = newOrder.orderNumber;
    }
  }

  // Credit: the credit note was created against this invoice at collection,
  // which already reduced the invoice balance per normal accounting
  // (creditNote.create -> createCreditNote). Here we just record the formal
  // allocation on the credit note (newer format) so the load-time repair and
  // the Invoices page see a consistent trail, and stamp who applied it.
  let creditApplied = false;
  if ((input.outcome === "credit" || input.outcome === "mixed") && sr.creditNoteNumber) {
    try {
      const rawCN = getStorageItem("sgf_creditNotes");
      const creditNotes: any[] = rawCN ? JSON.parse(rawCN) : [];
      const cn = creditNotes.find((c: any) => c.creditNoteNumber === sr.creditNoteNumber);
      if (cn) {
        const already = (cn.allocations || []).some((a: any) => a.invoiceId == (cn.invoiceId ?? null));
        if (!already) {
          dataService.creditNote.update({
            id: cn.id,
            data: {
              allocations: [...(cn.allocations || []), {
                invoiceId: cn.invoiceId ?? null,
                invoiceNumber: sr.invoiceNumber,
                amount: cn.amount,
                allocatedAt: new Date().toISOString(),
                allocatedBy: input.by,
              }],
              appliedAt: new Date().toISOString(),
              appliedBy: input.by,
            },
          });
        }
        creditApplied = true;
      }
    } catch (e: any) { console.warn("[returns] apply credit:", e?.message); }
  }

  const next: StockReturn = {
    ...sr,
    status: "completed",
    completedAt: new Date().toISOString(),
    completedBy: input.by,
    outcome: {
      kind: input.outcome,
      creditNoteNumber: sr.creditNoteNumber,
      replacementOrderId,
      replacementOrderNumber,
      notes: input.notes,
    },
  };
  const updated = saveReturnOnOrder(next);
  if (updated) { try { await pushOrder(updated); } catch {} }
  mirrorReturnRequest(next);

  notify(
    "Return resolved",
    `${sr.orderNumber}: ${input.outcome}${replacementOrderNumber ? ` — replacement order ${replacementOrderNumber} created (pending)` : ""}${sr.creditNoteNumber ? ` — credit note ${sr.creditNoteNumber} ${creditApplied ? "applied to the invoice" : "open for allocation"}` : ""}.`,
    "office",
  );

  const msg = [
    input.outcome === "credit" ? `Credit note ${sr.creditNoteNumber || ""} ${creditApplied ? "applied to the invoice" : "is open — apply it to the invoice when ready"}` : "",
    replacementOrderNumber ? `Replacement order ${replacementOrderNumber} created — it follows the normal order process` : "",
    input.outcome === "replacement" && !replacementOrderNumber ? "Create the replacement order manually (different items) — the credit note covers the returned value on the original invoice" : "",
  ].filter(Boolean).join(". ");
  return { ok: true, message: msg || "Return completed.", replacementOrderId };
}

/** All active returns for a given role's run (driver/rep/mobile view). */
export function activeReturnsForRole(role: "driver" | "rep" | "office"): StockReturn[] {
  const all = readOrders();
  const out: StockReturn[] = [];
  for (const o of all) {
    const sr = o.stockReturn as StockReturn | undefined;
    if (!sr) continue;
    if (sr.status !== "awaiting_collection" && sr.status !== "checked_in") continue;
    if (role === "office") { out.push(sr); continue; }
    if (sr.assignedTo === "both" || sr.assignedTo === role) out.push(sr);
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Office view: returns grouped by status. */
export function returnsByStatus(): Record<string, StockReturn[]> {
  const all = readOrders();
  const groups: Record<string, StockReturn[]> = {};
  for (const o of all) {
    const sr = o.stockReturn as StockReturn | undefined;
    if (!sr) continue;
    (groups[sr.status] ||= []).push(sr);
  }
  return groups;
}

export { notify as notifyReturn };