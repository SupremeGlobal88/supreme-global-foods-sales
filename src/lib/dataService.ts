import { STATIC_CUSTOMERS, STATIC_PRODUCTS } from "@/data/staticData";
import { getStorageItem, setStorageItem, removeStorageItem } from "./compressedStorage";
import { pushAudit, pushSystemLog } from "./firebaseSync";

// ═══════════════════════════════════════════════════════════════
//  SALES REP DATA MODEL — Object-based with full metadata
// ═══════════════════════════════════════════════════════════════

type SalesRep = {
  id?: number;
  name: string;
  email?: string;
  phone?: string;
  region?: string;
  vehicleReg?: string;
  isActive?: boolean;
};

// Default sales reps as objects (not strings) — backward-compatible migration
let SALES_REPS: SalesRep[] = [
  { name: "Adeli", isActive: true },
  { name: "Inhouse", isActive: true },
  { name: "Michael", isActive: true },
  { name: "Nkosana", isActive: true },
  { name: "Tebogo Bila", isActive: true },
];

// Load from localStorage with backward compat for old string arrays
function loadSalesRepsFromStorage(): SalesRep[] {
  try {
    const stored = getStorageItem("sgf_salesReps");
    if (stored) {
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((r: any): SalesRep => {
          // Legacy: stored as plain string
          if (typeof r === "string") return { name: r, isActive: true };
          // Current: stored as object
          return {
            id: typeof r?.id === "number" ? r.id : undefined,
            name: r?.name || String(r || ""),
            email: r?.email || "",
            phone: r?.phone || "",
            region: r?.region || "",
            vehicleReg: r?.vehicleReg || "",
            isActive: r?.isActive !== false,
          };
        }).filter((r: SalesRep) => r.name);
      }
    }
  } catch { /* ignore */ }
  return [...SALES_REPS];
}

// Initialize from storage on module load
try {
  const loaded = loadSalesRepsFromStorage();
  if (loaded.length > 0) {
    SALES_REPS = loaded;
  }
} catch { /* keep defaults */ }

function saveSalesReps() {
  try { setStorageItem("sgf_salesReps", JSON.stringify(SALES_REPS)); } catch { /* ignore */ }
}

/** Read current sales reps from localStorage (includes Firebase-synced reps).
 *  Returns full SalesRep objects. Backward-compatible with legacy string arrays. */
function getCurrentSalesReps(): SalesRep[] {
  try {
    const raw = getStorageItem("sgf_salesReps");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        let mapped = parsed.map((r: any): SalesRep => {
          if (typeof r === "string") return { name: r, isActive: true };
          return {
            id: typeof r?.id === "number" ? r.id : undefined,
            name: r?.name || String(r || ""),
            email: r?.email || "",
            phone: r?.phone || "",
            region: r?.region || "",
            vehicleReg: r?.vehicleReg || "",
            isActive: r?.isActive !== false,
          };
        }).filter((r: SalesRep) => r.name);
        // Assign stable IDs to legacy reps that don't have one
        let needsSave = false;
        let nextId = 1;
        for (const r of mapped) {
          if (r.id == null) {
            r.id = nextId;
            needsSave = true;
          }
          nextId = Math.max(nextId, (r.id || 0) + 1);
        }
        // Deduplicate by name (case-insensitive), keep entry with ID if present
        const repMap = new Map<string, SalesRep>();
        for (const r of mapped) {
          const key = r.name.toLowerCase().trim();
          const existing = repMap.get(key);
          if (!existing || (r.id && !existing.id)) {
            repMap.set(key, r);
          }
        }
        const result = Array.from(repMap.values());
        if (needsSave) {
          try { setStorageItem("sgf_salesReps", JSON.stringify(result)); } catch { /* ignore */ }
        }
        return result;
      }
    }
  } catch { /* ignore */ }
  // Fallback: return in-memory copy
  return SALES_REPS.map((r) => ({ ...r }));
}

/** Get fresh static customer data */
function getStaticCustomers() {
  return [...STATIC_CUSTOMERS.map((c: any) => ({
    ...c,
    salesRepName: c.salesRepName || "",
  }))];
}

/** Get fresh static product data */
function getStaticProducts() {
  return [...STATIC_PRODUCTS.map((p: any) => ({ ...p }))];
}

// In-memory storage
let customers = getStaticCustomers();
let products = getStaticProducts();
let orders = [] as any[];
let invoices = [] as any[];
let appointments = [] as any[];
let checkins = [] as any[];
let specialPrices = [] as any[];
let auditLog = [] as any[];
let systemLogs = [] as any[];
let followUps = [] as any[];
let followUpActions = [] as any[];
let collectionNotes = [] as any[];
let collectionPromises = [] as any[];
let accountHolds = [] as any[];
let receipts = [] as any[];
let creditNotes = [] as any[];
let users = [] as any[];
// ─── CORPORATE MODULE DATA ───
let corporateCustomers = [] as any[];
let purchaseOrders = [] as any[];
let barrels = [] as any[];
let certificatesOfCompliance = [] as any[];
let packingListLines = [] as any[];

/** Global lock to prevent concurrent invoice generation.
 *  When two "Generate Invoice" buttons are clicked rapidly,
 *  both reads happen before either push — causing duplicate numbers.
 *  This lock ensures only one invoice is generated at a time. */
let invoiceGenerationLock = false;

/** Validate array: must be non-empty array with items that have expected shape */
function isValidArray(data: any, minLength: number, requiredKey?: string): boolean {
  if (!Array.isArray(data)) return false;
  if (data.length < minLength) return false;
  if (requiredKey && !data[0][requiredKey]) return false;
  return true;
}

/** Repair product prices by matching against STATIC_PRODUCTS seed data.
 *  Matches by productCode (exact), then id (exact), then productName (normalized).
 *  Returns { count: number of products repaired, repaired: array of repaired products }. */
function repairProductPrices(productList: any[]): { count: number; repaired: any[] } {
  let pricesRestored = 0;
  const repairedProducts: any[] = [];
  for (const prod of productList) {
    const hasAnyPrice = Number(prod.wholesalePrice) > 0 || Number(prod.corporatePrice) > 0 || Number(prod.bulkPrice) > 0 || Number(prod.retailPrice) > 0;
    if (hasAnyPrice) continue;

    let match: any = null;
    // 1. Match by productCode (most reliable)
    if (prod.productCode) {
      match = STATIC_PRODUCTS.find((s: any) => s.productCode === prod.productCode);
    }
    // 1b. Renamed-format match: bulk uploads may store the size+name in productCode
    // (e.g. productCode "20 MEGA LONG VALUE") and append color to productName
    // (e.g. "MEGA LONG VALUE Brown"). In that case productCode equals the static
    // productName and color identifies the variant.
    if (!match && prod.productCode) {
      const codeNorm = String(prod.productCode).toLowerCase().trim().replace(/\s+/g, " ");
      const colorNorm = String(prod.color || "").toLowerCase().trim();
      match = STATIC_PRODUCTS.find((s: any) =>
        String(s.productName || "").toLowerCase().trim().replace(/\s+/g, " ") === codeNorm &&
        (!colorNorm || String(s.color || "").toLowerCase().trim() === colorNorm)
      );
    }
    // 2. Match by id
    if (!match && prod.id != null) {
      match = STATIC_PRODUCTS.find((s: any) => s.id == prod.id);
    }
    // 3. Match by normalized productName
    if (!match && prod.productName) {
      const normalizedName = String(prod.productName).toLowerCase().trim().replace(/\s+/g, " ");
      match = STATIC_PRODUCTS.find((s: any) => {
        const seedName = String(s.productName || "").toLowerCase().trim().replace(/\s+/g, " ");
        return seedName === normalizedName;
      });
    }

    if (match) {
      prod.wholesalePrice = match.wholesalePrice;
      prod.corporatePrice = match.corporatePrice;
      prod.bulkPrice = match.bulkPrice;
      prod.retailPrice = match.retailPrice;
      prod.costPrice = match.costPrice;
      // CRITICAL: Update timestamp so mergeWithCloudData() treats repaired
      // product as NEWER than Firebase's stale 0-price version. Without this,
      // Firebase overwrites the repaired prices back to 0.
      prod.updatedAt = new Date().toISOString();
      pricesRestored++;
      repairedProducts.push(prod);
    }
  }
  return { count: pricesRestored, repaired: repairedProducts };
}

/** Auto-repair quotes that were incorrectly changed to orders via Edit.
 *  A broken quote has: QTE- prefix, orderType !== "quote", status !== "converted".
 *  Resets them back to proper quotes so the Convert to Order flow works.
 *  Returns count of repaired quotes. */
function repairBrokenQuotes(): number {
  let repaired = 0;
  for (const order of orders) {
    const orderNum = String(order.orderNumber || "");
    const isQuotePrefix = orderNum.toUpperCase().startsWith("QTE-");
    const isQuoteType = order.orderType === "quote";
    const isConverted = order.status === "converted";

    // Broken: QTE- prefix but NOT a quote type AND not already converted
    if (isQuotePrefix && !isQuoteType && !isConverted) {
      order.orderType = "quote";
      order.status = "draft";
      // Restore stock that was incorrectly deducted when changed to "regular"
      // (quotes never deduct stock, so if it was treated as an order, stock was deducted)
      if (order.items && Array.isArray(order.items)) {
        for (const item of order.items) {
          if (item.stockItemId != null && item.quantity != null) {
            const product = products.find((p) => p.id == item.stockItemId);
            if (product) {
              product.quantity = (product.quantity || 0) + item.quantity;
            }
          }
        }
      }
      repaired++;

    }
  }
  if (repaired > 0) {
    saveItem("sgf_products", products);
  }
  return repaired;
}

function load() {
  // Helper: safely load a data array from storage
  function safeLoadArray(key: string): any[] | null {
    try {
      const raw = getStorageItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch (e) {
      logSystemEvent("ERROR", "load", `Failed to parse ${key}`, { error: String(e) });
      return null;
    }
  }

  try {
    // CUSTOMERS: load from localStorage if it's a valid array.
    // NEVER discard synced data due to length checks or missing keys.
    // Only fall back to static if localStorage is empty or corrupted.
    const c = safeLoadArray("sgf_customers");
    if (c && c.length > 0) customers = c;
    else customers = getStaticCustomers();

    // PRODUCTS: same approach — trust localStorage if it's a valid array
    const p = safeLoadArray("sgf_products");
    if (p && p.length > 0) {
      products = p;
      // PRICE REPAIR: If loaded products have 0 prices, restore from STATIC_PRODUCTS seed
      const priceRepair = repairProductPrices(products);
      if (priceRepair.count > 0) {
        saveItem("sgf_products", products);

        // Notify Firebase sync to push repaired products to cloud
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("sgf:productsRepaired", { detail: { products: priceRepair.repaired, count: priceRepair.count } }));
        }
      }
    } else products = getStaticProducts();

    // TRANSACTION DATA: always load if present (user-generated, never replace with static)
    const o = safeLoadArray("sgf_orders");
    if (o) orders = o;

    // AUTO-REPAIR: Fix quotes that were incorrectly changed to orders via Edit.
    // When someone edits a quote and changes orderType from "quote" to "regular",
    // the record keeps the QTE- prefix and "Draft" status but behaves like an order.
    // This repair resets them back to proper quotes so they can be converted correctly.
    const repairedQuotes = repairBrokenQuotes();
    if (repairedQuotes > 0) {

      saveItem("sgf_orders", orders);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("sgf:quotesRepaired", { detail: { count: repairedQuotes } }));
      }
    }

    const i = safeLoadArray("sgf_invoices");
    if (i) invoices = i;
    // Auto-fix corrupted Sage invoice dates on every startup
    fixSageInvoiceDates();
    // Auto-fix order statuses reverted by stale Firebase data
    repairRevertedOrderStatuses();
    const a = safeLoadArray("sgf_appointments");
    if (a) appointments = a;
    const ci = safeLoadArray("sgf_checkins");
    if (ci) checkins = ci;
    const s = safeLoadArray("sgf_specialPrices");
    if (s) specialPrices = s;
    const log = safeLoadArray("sgf_auditLog");
    auditLog = log || [];
    const sysLog = safeLoadArray("sgf_systemLogs");
    systemLogs = sysLog || [];
    const fu = safeLoadArray("sgf_followUps");
    followUps = fu || [];
    const fa = safeLoadArray("sgf_followUpActions");
    followUpActions = fa || [];
    const cn = safeLoadArray("sgf_collectionNotes");
    collectionNotes = cn || [];
    const cp = safeLoadArray("sgf_collectionPromises");
    collectionPromises = cp || [];
    const ah = safeLoadArray("sgf_accountHolds");
    accountHolds = ah || [];
    const rc = safeLoadArray("sgf_receipts");
    receipts = rc || [];
    const crn = safeLoadArray("sgf_creditNotes");
    creditNotes = crn || [];

    // AUTO-REPAIR: Clean up phantom credit allocations and recalculate balances
    repairCreditAllocations();

    // USERS: always load and merge with defaults
    const u = safeLoadArray("sgf_users");
    if (u) users = u;
    const DEFAULT_USERS = [
      { id: 1, name: "Collin", email: "", role: "super_admin", pin: "2580", isActive: true, createdAt: new Date().toISOString() },
      { id: 2, name: "Adeli", email: "", role: "sales_rep", pin: "1111", isActive: true, createdAt: new Date().toISOString() },
      { id: 3, name: "Inhouse", email: "", role: "sales_rep", pin: "2222", isActive: true, createdAt: new Date().toISOString() },
      { id: 4, name: "Michael", email: "", role: "sales_rep", pin: "3333", isActive: true, createdAt: new Date().toISOString() },
      { id: 5, name: "Nkosana", email: "", role: "sales_rep", pin: "4444", isActive: true, createdAt: new Date().toISOString() },
      { id: 6, name: "Tebogo Bila", email: "", role: "sales_rep", pin: "6666", isActive: true, createdAt: new Date().toISOString() },
      { id: 7, name: "Aggie", email: "", role: "admin", pin: "1018", isActive: true, createdAt: new Date().toISOString() },
      { id: 8, name: "Ronald", email: "", role: "super_admin", pin: "2581", isActive: true, createdAt: new Date().toISOString() },
      { id: 9, name: "Jolene", email: "", role: "admin", pin: "7777", isActive: true, createdAt: new Date().toISOString() },
      { id: 10, name: "David", email: "", role: "super_admin", pin: "8888", isActive: true, createdAt: new Date().toISOString() },
    ];
    if (!users || users.length === 0) {
      users = [...DEFAULT_USERS];
      saveItem("sgf_users", users);
    }
    // NOTE: Do NOT re-add default users here. If an admin deleted a user,
    // they must stay deleted. Re-adding causes "jumping back" bug.
    // Defaults are only injected on first load when users array is empty.
  } catch { /* ignore */ }

  // ─── CORPORATE MODULE DATA LOADING ───
  const cc = getStorageItem("sgf_corporateCustomers");
  if (cc) { const d = JSON.parse(cc); if (Array.isArray(d)) corporateCustomers = d; }
  else corporateCustomers = [];
  const po = getStorageItem("sgf_purchaseOrders");
  if (po) { const d = JSON.parse(po); if (Array.isArray(d)) purchaseOrders = d; }
  else purchaseOrders = [];
  const br = getStorageItem("sgf_barrels");
  if (br) { const d = JSON.parse(br); if (Array.isArray(d)) barrels = d; }
  else barrels = [];
  const coc = getStorageItem("sgf_certificatesOfCompliance");
  if (coc) { const d = JSON.parse(coc); if (Array.isArray(d)) certificatesOfCompliance = d; }
  else certificatesOfCompliance = [];
  const pll = getStorageItem("sgf_packingListLines");
  if (pll) { const d = JSON.parse(pll); if (Array.isArray(d)) packingListLines = d; }
  else packingListLines = [];

  // DEDUPLICATE: Remove duplicate orders, invoices, and customers.
  // This is safe and fast (O(n) using Maps) — prevents duplicates from Firebase sync.
  deduplicateAll();

  // REPAIR: Fix corporate customers created with mismatched IDs (linkedCustomerId != id).
  // This prevents duplication on the customer page and ensures invoice/order linking.
  repairCorporateCustomerLinks();
}

/** Fix customers with missing/invalid codes. Also converts remaining CUST codes to numeric.
 *  Preserves intentionally assigned custom alphanumeric codes (RHB001, etc.)
 *  Runs on every app startup to clean up legacy data. */
function fixMissingCustomerCodes(): void {
  let changed = false;
  // Get current max numeric code (from both plain numbers and CUST codes)
  const numericCodes = customers
    .map((c) => c.customerCode)
    .filter((code): code is string => !!code && code !== "AUTO")
    .map((code) => {
      if (/^\d+$/.test(code)) return parseInt(code);
      const match = code.match(/^CUST(\d+)$/i);
      if (match) return parseInt(match[1]);
      return 0;
    })
    .filter((n) => n > 0);
  let nextCode = (numericCodes.length > 0 ? Math.max(...numericCodes) : 10000) + 1;

  for (const c of customers) {
    const code = (c.customerCode || "").toString().trim();
    // 1. Fix blank, AUTO, null, undefined
    if (!code || code === "AUTO" || code === "undefined" || code === "null") {
      c.customerCode = String(nextCode);
      nextCode++;
      changed = true;

      continue;
    }
    // 2. Convert remaining CUST codes (CUST0384 → 10384)
    const custMatch = code.match(/^CUST(\d+)$/i);
    if (custMatch) {
      const oldNum = parseInt(custMatch[1]);
      // Only convert if the number doesn't conflict with an existing numeric code
      const wouldConflict = customers.some((other) =>
        other !== c && String(other.customerCode) === String(oldNum)
      );
      if (wouldConflict) {
        // Use next available to avoid conflict
        c.customerCode = String(nextCode);
        nextCode++;
      } else {
        c.customerCode = String(oldNum);
      }
      changed = true;

      continue;
    }
    // 3. Custom alphanumeric codes (RHB001, etc.) — leave as-is, they're intentional
  }
  if (changed) {
    saveItem("sgf_customers", customers);

  }
}

/** Fix Sage invoice dates corrupted by the old date parser.
 *  The old code did `20${parts[2]}` on 4-digit years, producing "202026-07-06".
 *  This fixes existing invoices on every startup AND returns changed invoices
 *  so callers can push to Firebase (cloud-first). */
export function fixSageInvoiceDates(): { changed: number; invoices: any[] } {
  let changed = 0;
  const changedInvs: any[] = [];
  for (const inv of invoices) {
    if (inv.source !== "sage") continue;
    const date = inv.invoiceDate;
    if (!date || typeof date !== "string") continue;
    // Match corrupted dates like "202026-07-06" or "202026/07/06" (year has 6 digits)
    // Handles both dash and slash separators from different Sage export formats
    const match = date.match(/^(\d{6,})[-/](\d{2})[-/](\d{2})/);
    if (match) {
      const badYear = match[1];
      const month = match[2];
      const day = match[3];
      // Extract the correct 4-digit year from the corrupted year
      // "202026" → "2026" (take last 4 digits if length > 4)
      const correctYear = badYear.length > 4 ? badYear.slice(-4) : badYear;
      inv.invoiceDate = `${correctYear}-${month}-${day}`;
      inv.updatedAt = new Date().toISOString();
      changed++;
      changedInvs.push(inv);
    }
  }
  if (changed > 0) {
    saveItem("sgf_invoices", invoices);
    // Dispatch event so App.tsx can push fixed invoices to Firebase (cloud-first)
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("sgf:sageDatesFixed", { detail: { count: changed, invoices: changedInvs } }));
    }
  }
  return { changed, invoices: changedInvs };
}

/** Return a shallow copy of the full in-memory invoices array.
 *  Useful for bulk-push to Firebase after fixing corrupted data. */
export function getAllInvoices(): any[] {
  return [...invoices];
}

/** Return a shallow copy of the full in-memory orders array.
 *  Useful for bulk-push to Firebase after fixing corrupted data. */
export function getAllOrders(): any[] {
  return [...orders];
}

/** Deep diagnostic search for missing orders.
 *  Searches orders, invoices, audit log, and follow-ups by:
 *    - exact orderNumber
 *    - partial orderNumber (prefix/suffix)
 *    - date range
 *    - invoice linked to orderNumber
 *  Returns comprehensive findings for data recovery. */
export function diagnoseMissingOrders(orderNumbers: string[]): {
  orderNumbers: string[];
  findings: Array<{
    orderNumber: string;
    inOrders: boolean;
    inInvoices: boolean;
    inAuditLog: boolean;
    inFollowUps: boolean;
    similarOrders: any[];
    similarInvoices: any[];
    auditEntries: any[];
  }>;
} {
  load(); // ensure freshest data
  const findings = orderNumbers.map((num) => {
    const norm = String(num).trim().toLowerCase();
    const prefix = norm.split("-")[0];
    const datePart = norm.split("-")[1];

    // Exact match in orders
    const exactOrder = orders.find((o) => String(o.orderNumber || "").toLowerCase() === norm);

    // Exact match in invoices (by orderNumber field)
    const exactInvoice = invoices.find((i) => String(i.orderNumber || "").toLowerCase() === norm);

    // Partial matches: same prefix + date part
    const similarOrders = orders.filter((o) => {
      const on = String(o.orderNumber || "").toLowerCase();
      return on.includes(datePart) || (on.startsWith(prefix) && on.includes(datePart));
    });

    const similarInvoices = invoices.filter((i) => {
      const invNum = String(i.invoiceNumber || "").toLowerCase();
      const ordNum = String(i.orderNumber || "").toLowerCase();
      return ordNum.includes(datePart) || invNum.includes(datePart);
    });

    // Audit log search
    const auditEntries = auditLog.filter((entry) => {
      const detail = String(entry.details || "").toLowerCase();
      const entityId = String(entry.entityId || "");
      return detail.includes(norm) || detail.includes(datePart);
    });

    // Follow-up search
    const inFollowUps = followUps.some((f) => String(f.orderNumber || "").toLowerCase() === norm);

    return {
      orderNumber: num,
      inOrders: !!exactOrder,
      inInvoices: !!exactInvoice,
      inAuditLog: auditEntries.length > 0,
      inFollowUps,
      similarOrders,
      similarInvoices,
      auditEntries,
    };
  });

  return { orderNumbers, findings };
}

/** Repair orders whose status was reverted by stale Firebase data.
 *  Two corruption patterns are detected:
 *    1. Order status is "picking" or "pending" but its invoice is "sent"
 *       (invoice only goes sent when order reaches ready/delivered).
 *    2. Audit log shows the order was changed TO "delivered" but current
 *       status is no longer "delivered".
 *  Returns changed orders so caller can push to Firebase (cloud-first). */
export function repairRevertedOrderStatuses(): { changed: number; orders: any[] } {
  let changed = 0;
  const changedOrders: any[] = [];

  // Build a set of order IDs that were ever marked delivered according to audit log
  const everDelivered = new Set<string>();
  for (const entry of auditLog) {
    if (entry.entityType === "order" && entry.action === "UPDATE" && entry.details?.includes("to delivered")) {
      everDelivered.add(String(entry.entityId));
    }
  }

  for (const order of orders) {
    if (!order || order.orderType === "quote") continue;

    const orderId = String(order.id);
    const inv = invoices.find((i) => i.orderId == order.id);
    const invIsSent = inv && inv.status === "sent";
    const invIsPaid = inv && (inv.status === "paid" || inv.status === "partial");

    // Pattern 1: order is picking/pending but invoice is sent/paid → was at least ready
    if ((order.status === "picking" || order.status === "pending") && (invIsSent || invIsPaid)) {
      const oldStatus = order.status;
      order.status = "ready";
      order.updatedAt = new Date().toISOString();
      changed++;
      changedOrders.push(order);
      logAudit("UPDATE", "order", order.id, `Auto-repair: status reverted from ${oldStatus} → ready (invoice ${inv?.invoiceNumber || inv?.id} is ${inv?.status})`);
      continue;
    }

    // Pattern 2: audit log says it was delivered, but now it's not
    if (everDelivered.has(orderId) && order.status !== "delivered" && order.status !== "cancelled") {
      const oldStatus = order.status;
      order.status = "delivered";
      order.updatedAt = new Date().toISOString();
      changed++;
      changedOrders.push(order);
      logAudit("UPDATE", "order", order.id, `Auto-repair: status reverted from ${oldStatus} → delivered (audit log shows previous delivery)`);
    }
  }

  if (changed > 0) {
    saveItem("sgf_orders", orders);
  }
  return { changed, orders: changedOrders };
}

/**
 * Fix orders that have a matching invoice but lost their invoiceNumber.
 * This happens when:
 * 1. Invoice was generated and pushed to Firebase
 * 2. Order was NOT pushed (old bug in OrdersPage.tsx)
 * 3. Another device loads → gets invoice but order has no invoiceNumber
 * Result: order shows "No Invoice Generated" even though invoice exists.
 */
export function fixOrphanedInvoiceLinks(): { changed: number } {
  let changed = 0;
  const invoiceMap = new Map<string | number, string>();
  // Build map: orderId → invoiceNumber
  for (const inv of invoices) {
    if (inv.orderId && inv.invoiceNumber) {
      invoiceMap.set(inv.orderId, inv.invoiceNumber);
    }
  }
  // Scan orders and fix missing invoiceNumber
  for (const ord of orders) {
    if (ord.source === "sage") continue; // Sage orders don't link to generated invoices
    if (!ord.invoiceNumber && invoiceMap.has(ord.id)) {
      ord.invoiceNumber = invoiceMap.get(ord.id)!;
      ord.updatedAt = new Date().toISOString();
      changed++;

    }
  }
  if (changed > 0) {
    saveItem("sgf_orders", orders);

  }
  return { changed };
}

/** Read banking details from settings. Used by invoice print, statements, emails. */
export function getBankingDetails(): { bankName: string; accountName: string; accountNumber: string; branchCode: string; swiftCode: string } {
  const defaults = { bankName: "First National Bank (FNB)", accountName: "Supreme Global Foods", accountNumber: "63176141182", branchCode: "250655", swiftCode: "FIRNZAJJ" };
  try {
    const raw = getStorageItem("sgf_settings_banking");
    if (raw) {
      const saved = JSON.parse(raw);
      // Auto-fix old incorrect account number that was deployed in earlier versions
      if (saved.accountNumber === "62001234567") {
        saved.accountNumber = "63176141182";
        setStorageItem("sgf_settings_banking", JSON.stringify(saved));
      }
      return { ...defaults, ...saved };
    }
  } catch { /* ignore */ }
  return defaults;
}

/* ─── BANK STATEMENT IMPORT & PAYMENT ALLOCATION ─── */

export interface BankStatementRow {
  rowIndex: number;
  invoiceDate: string;
  customerName: string;
  invoiceNumber: string;
  amountDue: number;
  amountPaid: number;
  paidDate: string | null;
}

export interface PaymentMatchResult {
  row: BankStatementRow;
  matchStatus: "ready_full" | "partial" | "overpayment" | "name_mismatch" | "invoice_not_found" | "fuzzy_name";
  invoice: any | null;
  appCustomer: any | null;
  nameSimilarity: number;
  message: string;
}

/** Parse raw Excel rows (header + data) into structured bank statement rows.
 *  Only extracts rows with SGF invoice numbers. */
export function parseBankStatement(rawRows: any[][]): BankStatementRow[] {
  if (!rawRows || rawRows.length < 2) return [];
  const headers = rawRows[0];
  // Find column indices by header name (case-insensitive)
  const findIdx = (names: string[]) => {
    for (const n of names) {
      const idx = headers.findIndex((h: any) => String(h).toLowerCase().trim() === n.toLowerCase());
      if (idx >= 0) return idx;
    }
    return -1;
  };
  const colInvoiceDate = findIdx(["invoice date"]);
  // CR Invoice No header can be "cr invoice no" or variants
  const colInvoiceNo = findIdx(["invoice no", "invoice no.", "invoice number", "cr invoice no"]);
  // Customer column: some files have no header (blank column between Invoice Date and CR Invoice No)
  let colCustomer = findIdx(["customer"]);
  if (colCustomer < 0) {
    // Fallback: column 1 is typically the customer when header is blank
    colCustomer = 1;
  }
  // Amount due: can be "amount due", "cs", "op" (outstanding payment), or "amount"
  const colAmountDue = findIdx(["amount due", "cs", "op", "amount"]);
  // Amount paid: can be "amount paid", "over payment", "ap"
  const colAmountPaid = findIdx(["amount paid", "over payment", "ap"]);
  // Paid date: can be "paid date" or "pd"
  const colPaidDate = findIdx(["paid date", "pd"]);

  const parsed: BankStatementRow[] = [];
  for (let i = 1; i < rawRows.length; i++) {
    const r = rawRows[i];
    if (!r || r.length === 0) continue;
    const invoiceNumber = colInvoiceNo >= 0 ? String(r[colInvoiceNo] || "").trim() : "";
    // Only process SGF invoices
    if (!invoiceNumber || !/^SGF\d+$/i.test(invoiceNumber)) continue;
    const amountPaidRaw = colAmountPaid >= 0 ? r[colAmountPaid] : 0;
    const amountPaid = typeof amountPaidRaw === "number" ? amountPaidRaw : parseFloat(String(amountPaidRaw || "0").replace(/,/g, "")) || 0;
    // Skip rows with zero amount paid (nothing to allocate)
    if (amountPaid <= 0) continue;
    parsed.push({
      rowIndex: i,
      invoiceDate: colInvoiceDate >= 0 ? String(r[colInvoiceDate] || "").trim() : "",
      customerName: colCustomer >= 0 ? String(r[colCustomer] || "").trim() : "",
      invoiceNumber,
      amountDue: colAmountDue >= 0
        ? (typeof r[colAmountDue] === "number" ? r[colAmountDue] : parseFloat(String(r[colAmountDue] || "0").replace(/,/g, "")) || 0)
        : 0,
      amountPaid,
      paidDate: colPaidDate >= 0 && r[colPaidDate] ? String(r[colPaidDate]).trim() : null,
    });
  }

  return parsed;
}

/** Simple string similarity (0-100). 100 = exact match. */
function stringSimilarity(a: string, b: string): number {
  const s1 = a.toLowerCase().trim();
  const s2 = b.toLowerCase().trim();
  if (s1 === s2) return 100;
  // Levenshtein distance
  const len = Math.max(s1.length, s2.length);
  if (len === 0) return 100;
  const matrix: number[][] = [];
  for (let i = 0; i <= s1.length; i++) matrix[i] = [i];
  for (let j = 0; j <= s2.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= s1.length; i++) {
    for (let j = 1; j <= s2.length; j++) {
      matrix[i][j] = s1[i - 1] === s2[j - 1]
        ? matrix[i - 1][j - 1]
        : Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1);
    }
  }
  const dist = matrix[s1.length][s2.length];
  return Math.round(((len - dist) / len) * 100);
}

/** ═══════════════════════════════════════════════════════════════
 *  SALES REP REPORTING HELPERS
 *  ═══════════════════════════════════════════════════════════════ */

/** SGF Office coordinates — 28 Nagington Rd, Wadeville, Germiston
 *  All daily routes start and end here. */
const OFFICE_LAT = -26.2596294;
const OFFICE_LNG = 28.1858534;
const OFFICE_NAME = "SGF Office — 28 Nagington Rd, Wadeville";

/** South African AA travel rate per km (configurable, default R5.50/km) */
let AA_RATE_PER_KM = 5.50;
try {
  const stored = getStorageItem("sgf_aaRatePerKm");
  if (stored) { const v = parseFloat(stored); if (!isNaN(v) && v > 0) AA_RATE_PER_KM = v; }
} catch { /* keep default */ }

export function getAARate(): number { return AA_RATE_PER_KM; }
export function setAARate(rate: number): void {
  AA_RATE_PER_KM = rate;
  try { setStorageItem("sgf_aaRatePerKm", String(rate)); } catch { /* ignore */ }
}

/** ISO week number */
function getWeekNumber(d: Date): number {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.ceil((((+date - +yearStart) / 86400000) + 1) / 7);
}

/** Haversine distance between two lat/lng points in kilometers */
function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth radius in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/** Build a report grouped by sales rep from an array of check-ins */
function buildRepReport(
  checkinList: any[],
  periodType: "daily" | "weekly" | "monthly",
  referenceDate: Date,
  year?: number,
  weekOrMonth?: number
): any {
  // Group check-ins by sales rep
  const byRep = new Map<string, any[]>();
  for (const ci of checkinList) {
    const repName = ci.salesRepName || "Unknown";
    if (!byRep.has(repName)) byRep.set(repName, []);
    byRep.get(repName)!.push(ci);
  }

  const repReports: any[] = [];
  let grandTotalKm = 0;
  let grandTotalCost = 0;
  let grandTotalVisits = 0;
  let grandTotalCustomers = 0;

  for (const [repName, repCheckins] of byRep) {
    // Sort by time for distance calculation
    repCheckins.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    // Calculate distance: Office → Customer 1 → Customer 2 → ... → Last Customer → Office
    let totalKm = 0;
    const routeSegments: any[] = [];

    // Helper to add a segment
    const addSegment = (from: any, to: any) => {
      if (from.lat && from.lng && to.lat && to.lng) {
        const km = haversineKm(from.lat, from.lng, to.lat, to.lng);
        totalKm += km;
        routeSegments.push({
          from: { location: from.location, lat: from.lat, lng: from.lng, time: from.time },
          to: { location: to.location, lat: to.lat, lng: to.lng, time: to.time },
          km: Math.round(km * 100) / 100,
        });
      }
    };

    // 1. Office → First check-in (start of day)
    const first = repCheckins[0];
    if (first) {
      addSegment(
        { location: OFFICE_NAME, lat: OFFICE_LAT, lng: OFFICE_LNG, time: null },
        { location: first.location || "First Visit", lat: first.latitude, lng: first.longitude, time: first.createdAt }
      );
    }

    // 2. Between consecutive check-ins
    for (let i = 1; i < repCheckins.length; i++) {
      const prev = repCheckins[i - 1];
      const curr = repCheckins[i];
      addSegment(
        { location: prev.location || "Unknown", lat: prev.latitude, lng: prev.longitude, time: prev.createdAt },
        { location: curr.location || "Unknown", lat: curr.latitude, lng: curr.longitude, time: curr.createdAt }
      );
    }

    // 3. Last check-in → Office (end of day)
    const last = repCheckins[repCheckins.length - 1];
    if (last) {
      addSegment(
        { location: last.location || "Last Visit", lat: last.latitude, lng: last.longitude, time: last.createdAt },
        { location: OFFICE_NAME, lat: OFFICE_LAT, lng: OFFICE_LNG, time: null }
      );
    }

    // Count unique customers visited
    const uniqueCustomers = new Set(repCheckins.map((ci) => ci.customerId).filter(Boolean));
    const totalVisits = repCheckins.length;
    const totalCost = totalKm * AA_RATE_PER_KM;

    // Build per-visit details
    const visits = repCheckins.map((ci) => ({
      time: ci.createdAt,
      customerName: ci.customer?.name || ci.location || "Unknown",
      customerId: ci.customerId,
      location: ci.location || "",
      latitude: ci.latitude,
      longitude: ci.longitude,
      outcome: ci.outcome || "visit",
      notes: ci.notes || "",
      durationMinutes: ci.durationMinutes || 0,
      status: ci.status,
    }));

    repReports.push({
      salesRep: repName,
      totalVisits,
      uniqueCustomersVisited: uniqueCustomers.size,
      totalKm: Math.round(totalKm * 100) / 100,
      totalCost: Math.round(totalCost * 100) / 100,
      aaRatePerKm: AA_RATE_PER_KM,
      routeSegments,
      visits,
    });

    grandTotalKm += totalKm;
    grandTotalCost += totalCost;
    grandTotalVisits += totalVisits;
    grandTotalCustomers += uniqueCustomers.size;
  }

  // Sort by most visits first
  repReports.sort((a, b) => b.totalVisits - a.totalVisits);

  // Build period label
  let periodLabel = "";
  if (periodType === "daily") {
    periodLabel = referenceDate.toLocaleDateString("en-ZA", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  } else if (periodType === "weekly") {
    periodLabel = `Week ${weekOrMonth}, ${year}`;
  } else {
    periodLabel = referenceDate.toLocaleDateString("en-ZA", { year: "numeric", month: "long" });
  }

  return {
    periodType,
    periodLabel,
    generatedAt: new Date().toISOString(),
    aaRatePerKm: AA_RATE_PER_KM,
    summary: {
      totalReps: repReports.length,
      totalVisits: grandTotalVisits,
      totalCustomersVisited: grandTotalCustomers,
      totalKm: Math.round(grandTotalKm * 100) / 100,
      totalCost: Math.round(grandTotalCost * 100) / 100,
    },
    repReports,
  };
}

/** Match bank payment rows to app invoices. Returns categorized results. */
export function matchBankPayments(rows: BankStatementRow[]): PaymentMatchResult[] {
  const results: PaymentMatchResult[] = [];
  for (const row of rows) {
    // Find invoice by number
    const inv = invoices.find((i) => i.invoiceNumber?.toLowerCase() === row.invoiceNumber.toLowerCase());
    if (!inv) {
      results.push({
        row,
        matchStatus: "invoice_not_found",
        invoice: null,
        appCustomer: null,
        nameSimilarity: 0,
        message: `Invoice ${row.invoiceNumber} not found in app`,
      });
      continue;
    }
    // Get customer from invoice
    const cust = inv.customer;
    const appCustName = cust?.name || "";
    const similarity = stringSimilarity(row.customerName, appCustName);
    // Determine name match level
    if (similarity >= 90) {
      // Name matches well — check amount
      const invTotal = Number(inv.total || inv.totalAmount || 0);
      const alreadyPaid = Number(inv.amountPaid || 0);
      const remaining = Math.max(0, invTotal - alreadyPaid);
      if (row.amountPaid >= remaining * 0.995 && row.amountPaid <= remaining * 1.005) {
        results.push({ row, matchStatus: "ready_full", invoice: inv, appCustomer: cust, nameSimilarity: similarity, message: `Full payment match: R ${row.amountPaid.toFixed(2)} = balance R ${remaining.toFixed(2)}` });
      } else if (row.amountPaid < remaining) {
        results.push({ row, matchStatus: "partial", invoice: inv, appCustomer: cust, nameSimilarity: similarity, message: `Partial payment: R ${row.amountPaid.toFixed(2)} of R ${remaining.toFixed(2)} balance` });
      } else {
        const over = row.amountPaid - remaining;
        results.push({ row, matchStatus: "overpayment", invoice: inv, appCustomer: cust, nameSimilarity: similarity, message: `Overpayment by R ${over.toFixed(2)}. Can allocate as credit.` });
      }
    } else if (similarity >= 60) {
      results.push({ row, matchStatus: "fuzzy_name", invoice: inv, appCustomer: cust, nameSimilarity: similarity, message: `Fuzzy name match (${similarity}%): "${row.customerName}" vs "${appCustName}". Please verify.` });
    } else {
      results.push({ row, matchStatus: "name_mismatch", invoice: inv, appCustomer: cust, nameSimilarity: similarity, message: `Name mismatch: "${row.customerName}" does not match app customer "${appCustName}"` });
    }
  }
  return results;
}

/** Process approved payment allocations using existing recordPayment logic.
 *  Each allocation pushes to Firebase via the standard mutation path. */
export function allocateBankPayments(allocations: any[]): { success: boolean; processed: number; errors: string[]; updatedInvoices: any[] } {
  const errors: string[] = [];
  let processed = 0;
  const updatedInvoices: any[] = [];
  for (const alloc of allocations) {
    try {
      const { invoiceId, amount, paidDate, customerName, invoiceNumber } = alloc;
      const idx = invoices.findIndex((i) => i.id == invoiceId);
      if (idx < 0) { errors.push(`Invoice ${invoiceNumber} not found`); continue; }
      const inv = invoices[idx];
      // Auto-activate draft invoices
      if (inv.status === "draft") { inv.status = "sent"; }
      const currentPaid = Number(inv.amountPaid || 0);
      const newPaid = currentPaid + amount;
      const total = Number(inv.total || inv.totalAmount || 0);
      inv.amountPaid = newPaid;
      const allocCredits0 = (inv.creditAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
      const lineCredits0 = (inv.creditedLines || []).reduce((sum: number, cl: any) => sum + (cl.creditAmount || 0), 0);
      const creditsApplied1 = allocCredits0 + lineCredits0;
      inv.balanceDue = total - newPaid - creditsApplied1; // Allow negative = customer credit
      if (inv.balanceDue <= 0.01) inv.status = "paid";
      else if (newPaid > 0) inv.status = "partially_paid";
      if (!inv.payments) inv.payments = [];
      inv.payments.push({
        id: Date.now() + Math.random(),
        amount,
        paymentMethod: "bank_transfer",
        paymentDate: paidDate || new Date().toISOString().slice(0, 10),
        referenceNumber: `BANK-IMPORT-${invoiceNumber}`,
        notes: `Bank statement import — ${customerName}`,
        createdAt: new Date().toISOString(),
      });
      // CRITICAL: update timestamp so deduplication keeps THIS copy and Firebase sync treats it as newer
      inv.updatedAt = new Date().toISOString();
      updatedInvoices.push(inv);
      processed++;
    } catch (e: any) {
      errors.push(`Failed to process ${alloc.invoiceNumber}: ${e.message}`);
    }
  }
  if (processed > 0) {
    saveItem("sgf_invoices", invoices);
    saveItem("sgf_receipts", receipts);
    saveItem("sgf_collectionNotes", collectionNotes);
  }
  return { success: processed > 0, processed, errors, updatedInvoices };
}

/** Auto-link Sage invoices to customers on every app startup.
 *  Silent version — no Firebase push, just local fix.
 *  This ensures ALL devices have matched Sage invoices.
 *  Handles both old CUST0001 format and new 10001 format. */
function autoLinkSageInvoices(): void {
  let changed = false;
  for (const inv of invoices) {
    // Only process Sage invoices with no customerId
    if (inv.source !== "sage" || (inv.customerId && inv.customerId !== 0)) continue;

    // Try exact match by customerCode
    const sageCode = (inv as any).customerCode || (inv as any).sageCustomerCode;
    if (sageCode) {
      const matched = customers.find((c) =>
        c.customerCode && String(c.customerCode).trim().toLowerCase() === String(sageCode).trim().toLowerCase()
      );
      if (matched) {
        inv.customerId = matched.id;
        inv.customer = matched;
        inv.customerCode = matched.customerCode;
        changed = true;
        continue;
      }
      // BACKWARD COMPAT: Sage invoices may have old CUST0001 format while
      // customers now have 10001 format. Try matching by converting.
      const sageCodeStr = String(sageCode).trim().toLowerCase();
      const legacyMatch = customers.find((c) => {
        if (!c.customerCode) return false;
        const custCode = String(c.customerCode).trim();
        // Match "10001" to "CUST0001" (strip CUST, compare number)
        const sageNum = sageCodeStr.replace(/^cust0*/, "");
        const custNum = custCode.replace(/^cust0*/, "");
        return sageNum === custNum && sageNum.length > 0;
      });
      if (legacyMatch) {
        inv.customerId = legacyMatch.id;
        inv.customer = legacyMatch;
        inv.customerCode = legacyMatch.customerCode;
        changed = true;
        continue;
      }
    }

    // Fallback: match by customer name in notes or items
    const customerName = (inv as any).customerName || (inv.notes || "").replace(/Historical import from Sage/g, "").trim();
    if (customerName) {
      const fuzzyMatch = customers.find((c) =>
        c.name && c.name.toLowerCase().includes(customerName.toLowerCase().slice(0, 8))
      );
      if (fuzzyMatch) {
        inv.customerId = fuzzyMatch.id;
        inv.customer = fuzzyMatch;
        inv.customerCode = fuzzyMatch.customerCode;
        changed = true;
      }
    }
  }
  if (changed) saveItem("sgf_invoices", invoices);
}

/** Deduplicate orders by orderNumber and invoices by invoiceNumber.
 *  Keeps the most recent record (by updatedAt > createdAt > id).
 *  This fixes duplicates created when Firebase sync treated number/string IDs as different keys. */
function deduplicateAll(): { ordersRemoved: number; invoicesRemoved: number; customersRemoved: number } {
  const beforeOrders = orders.length;
  const beforeInvoices = invoices.length;
  const beforeCustomers = customers.length;

  // Deduplicate orders: group by normalized orderNumber, keep most recent
  const orderMap = new Map<string, any>();
  for (const o of orders) {
    if (!o) continue; // null-guard
    const key = String(o.orderNumber || o.id || "").trim().toLowerCase();
    if (!key || key === "undefined" || key === "null") continue;
    const existing = orderMap.get(key);
    if (!existing || isMoreRecent(o, existing)) {
      orderMap.set(key, o);
    }
  }
  orders = Array.from(orderMap.values());

  // Deduplicate invoices: group by normalized invoiceNumber, keep most recent
  const invMap = new Map<string, any>();
  for (const inv of invoices) {
    if (!inv) continue; // null-guard
    const key = String(inv.invoiceNumber || inv.id || "").trim().toLowerCase();
    if (!key || key === "undefined" || key === "null") continue;
    const existing = invMap.get(key);
    if (!existing || isMoreRecent(inv, existing)) {
      invMap.set(key, inv);
    }
  }
  invoices = Array.from(invMap.values());

  // Deduplicate customers: group by customerCode (primary) or name+phone (fallback), keep most recent
  const custMap = new Map<string, any>();
  for (const c of customers) {
    // Use customerCode as primary key; fallback to name+phone for customers without a code
    const code = (c.customerCode || "").toString().trim().toLowerCase();
    const key = code || ((c.name || "") + "|" + (c.phone || "")).toString().trim().replace(/\s+/g, " ").toLowerCase();
    if (!key) continue; // skip customers with no name/code
    const existing = custMap.get(key);
    if (!existing || isMoreRecent(c, existing)) {
      custMap.set(key, c);
    }
  }
  customers = Array.from(custMap.values());

  // Deduplicate sales reps: group by normalized name, keep first occurrence
  const beforeReps = (() => {
    try {
      const raw = getStorageItem("sgf_salesReps");
      return raw ? JSON.parse(raw).length : 0;
    } catch { return 0; }
  })();
  try {
    const raw = getStorageItem("sgf_salesReps");
    if (raw) {
      const reps = JSON.parse(raw);
      if (Array.isArray(reps) && reps.length > 0) {
        const repMap = new Map<string, any>();
        for (const r of reps) {
          const name = (typeof r === "string" ? r : r?.name || "").toString().trim().toLowerCase();
          if (!name) continue;
          if (!repMap.has(name)) repMap.set(name, r);
        }
        const dedupedReps = Array.from(repMap.values());
        if (dedupedReps.length < reps.length) {
          setStorageItem("sgf_salesReps", JSON.stringify(dedupedReps));
        }
      }
    }
  } catch { /* ignore */ }
  const afterReps = (() => {
    try {
      const raw = getStorageItem("sgf_salesReps");
      return raw ? JSON.parse(raw).length : 0;
    } catch { return 0; }
  })();

  const result = {
    ordersRemoved: beforeOrders - orders.length,
    invoicesRemoved: beforeInvoices - invoices.length,
    customersRemoved: beforeCustomers - customers.length,
    salesRepsRemoved: beforeReps - afterReps,
  };

  if (result.ordersRemoved > 0 || result.invoicesRemoved > 0 || result.customersRemoved > 0 || result.salesRepsRemoved > 0) {
    logSystemEvent("WARN", "deduplicateAll", `Removed ${result.ordersRemoved} duplicate orders, ${result.invoicesRemoved} duplicate invoices, ${result.customersRemoved} duplicate customers, ${result.salesRepsRemoved} duplicate salesReps`, { ordersRemoved: result.ordersRemoved, invoicesRemoved: result.invoicesRemoved, customersRemoved: result.customersRemoved, salesRepsRemoved: result.salesRepsRemoved, ordersRemaining: orders.length, invoicesRemaining: invoices.length, customersRemaining: customers.length });
    if (result.ordersRemoved > 0) logAudit("DELETE", "order", 0, `deduplicateAll removed ${result.ordersRemoved} duplicate orders. Remaining: ${orders.length}`);
    if (result.invoicesRemoved > 0) logAudit("DELETE", "invoice", 0, `deduplicateAll removed ${result.invoicesRemoved} duplicate invoices. Remaining: ${invoices.length}`);
    if (result.customersRemoved > 0) logAudit("DELETE", "customer", 0, `deduplicateAll removed ${result.customersRemoved} duplicate customers. Remaining: ${customers.length}`);
    saveItem("sgf_orders", orders);
    saveItem("sgf_invoices", invoices);
    saveItem("sgf_customers", customers);
  }

  return result;
}

/** Check if item a is more recent than item b */
function isMoreRecent(a: any, b: any): boolean {
  const aTime = a.updatedAt || a.createdAt || a.id || 0;
  const bTime = b.updatedAt || b.createdAt || b.id || 0;
  return String(aTime) > String(bTime);
}

/** Repair corporate customers whose id does not match their linkedCustomerId.
 *  When a corporate customer was created from a normal customer, it used to get a NEW id
 *  (Date.now()) instead of reusing the normal customer's id. This caused:
 *  1. Duplicate entries on the normal customer page (original + synced copy)
 *  2. Invoice/order mismatches because POs referenced the new corporate id while
 *     old invoices referenced the original customer id.
 *  This function fixes existing data by unifying the ids.
 *  Safe to run multiple times — idempotent. */
function repairCorporateCustomerLinks(): void {
  let changed = false;

  for (const cc of corporateCustomers) {
    const linkedId = cc.linkedCustomerId ? Number(cc.linkedCustomerId) : null;
    if (!linkedId || cc.id == linkedId) continue;

    const oldId = cc.id;

    // 1. Update corporate customer to reuse the linked customer id
    cc.id = linkedId;
    cc.updatedAt = new Date().toISOString();
    changed = true;
    logAudit("UPDATE", "corporateCustomer", linkedId, `Repaired corporate customer ID: ${oldId} → ${linkedId} (${cc.name})`);

    // 2. Update purchase orders
    for (const po of purchaseOrders) {
      if (po.corporateCustomerId == oldId) {
        po.corporateCustomerId = linkedId;
        po.updatedAt = new Date().toISOString();
      }
    }

    // 3. Update normal orders that may have referenced the old corporate id
    for (const order of orders) {
      if (order.customerId == oldId) {
        order.customerId = linkedId;
        order.customerName = cc.name || order.customerName;
        if (order.customer) {
          order.customer = { ...order.customer, id: linkedId, name: cc.name || order.customer.name };
        }
        order.updatedAt = new Date().toISOString();
      }
    }

    // 4. Update invoices
    for (const inv of invoices) {
      if (inv.customerId == oldId) {
        inv.customerId = linkedId;
        inv.customerName = cc.name || inv.customerName;
        if (inv.customer) {
          inv.customer = { ...inv.customer, id: linkedId, name: cc.name || inv.customer.name };
        }
        inv.updatedAt = new Date().toISOString();
      }
    }

    // 5. Merge the synced copy back into the original normal customer
    const originalIdx = customers.findIndex((c) => c.id == linkedId);
    const syncedIdx = customers.findIndex((c) => c.id == oldId && c.isCorporate);

    if (originalIdx >= 0) {
      const orig = customers[originalIdx];
      customers[originalIdx] = {
        ...orig,
        name: cc.name || orig.name,
        customerCode: cc.code || orig.customerCode || orig.code || "",
        contactPerson: cc.contactPerson || orig.contactPerson || "",
        email: cc.email || orig.email || "",
        phone: cc.phone || orig.phone || "",
        physicalAddress: cc.deliveryAddress || orig.physicalAddress || "",
        city: cc.city || orig.city || "",
        province: cc.province || orig.province || "",
        postalCode: cc.postalCode || orig.postalCode || "",
        vatNumber: cc.vatNumber || orig.vatNumber || "",
        paymentTerms: cc.paymentTerms || orig.paymentTerms || "30_days",
        priceTier: "corporate",
        isCorporate: true,
        company: cc.company || orig.company || "sgf",
        notes: cc.notes || orig.notes || "",
        salesRepName: cc.salesRepName || orig.salesRepName || "",
        isActive: cc.isActive !== undefined ? cc.isActive : orig.isActive,
        creditLimit: cc.creditLimit !== undefined ? cc.creditLimit : orig.creditLimit,
        updatedAt: new Date().toISOString(),
      };
    }

    // Remove the old synced copy (id=oldId, isCorporate=true)
    if (syncedIdx >= 0) {
      customers.splice(syncedIdx, 1);
    }
  }

  if (changed) {
    saveItem("sgf_corporateCustomers", corporateCustomers);
    saveItem("sgf_purchaseOrders", purchaseOrders);
    saveItem("sgf_orders", orders);
    saveItem("sgf_invoices", invoices);
    saveItem("sgf_customers", customers);
    logSystemEvent("INFO", "repairCorporateCustomerLinks", "Repaired corporate customer ID mismatches and merged synced copies");
  }
}

function saveItem(key: string, value: any) {
  try {
    setStorageItem(key, JSON.stringify(value));
  } catch (e: any) {
    // Quota exceeded - clear non-essential data and retry
    if (e.name === 'QuotaExceededError' || e.code === 22) {
      const itemsToClear = ["sgf_audit_log", "sgf_activity_log", "sgf_receipts", "sgf_creditNotes", "fix-invoice-backup", "sgf_invoice_backups"];
      for (const itemKey of itemsToClear) {
        try { removeStorageItem(itemKey); } catch { /* ignore */ }
      }
      try { setStorageItem(key, JSON.stringify(value)); } catch { /* ignore */ }
    }
  }
}

function getCurrentUserName(): string {
  try {
    const raw = localStorage.getItem("demo_user");
    if (!raw) return "Unknown";
    const user = JSON.parse(raw);
    return user?.name || user?.email || "Unknown";
  } catch { return "Unknown"; }
}

function logAudit(action: string, entityType: string, entityId: number | string, details: string, userName?: string) {
  const entry = {
    id: Date.now() + Math.random(),
    action,
    entityType,
    entityId: String(entityId),
    details,
    userName: userName || getCurrentUserName(),
    createdAt: new Date().toISOString(),
  };
  auditLog.unshift(entry);
  saveItem("sgf_auditLog", auditLog);
  pushAudit(entry).catch(() => {});
}

/** System event logger — writes to Firebase so logs are visible across all devices */
function logSystemEvent(level: "INFO" | "WARN" | "ERROR", category: string, message: string, meta?: Record<string, any>) {
  const entry = {
    id: Date.now() + Math.random(),
    level,
    category,
    message,
    meta: meta || {},
    userName: getCurrentUserName(),
    createdAt: new Date().toISOString(),
  };
  systemLogs.unshift(entry);
  // Keep only last 500 system logs to prevent bloat
  if (systemLogs.length > 500) systemLogs = systemLogs.slice(0, 500);
  saveItem("sgf_systemLogs", systemLogs);
  pushSystemLog(entry).catch(() => {});
}

// getAvailableStock: returns the live product.quantity which is already
// deducted when orders are created and restored when delivered/cancelled
function getAvailableStock(productId: number): number {
  const product = products.find((p) => p.id == productId);
  return product ? Math.max(0, product.quantity || 0) : 0;
}

// getCommittedStock: kept for reference, counts items from active non-sample/non-quote orders
function getCommittedStock(productId: number): number {
  return orders
    .filter((o) => o.orderType !== "quote" && o.status !== "delivered" && o.status !== "cancelled" && o.status !== "sample_delivered")
    .flatMap((o) => o.items || [])
    .filter((item: any) => item.stockItemId == productId)
    .reduce((sum: number, item: any) => sum + (item.quantity || 0), 0);
}

// Check if customer already has a sample of this product
function hasExistingSample(customerId: number, stockItemId: number): boolean {
  return orders.some((o) =>
    o.customerId == customerId &&
    o.orderType === "sample" &&
    o.items?.some((item: any) => item.stockItemId == stockItemId)
  );
}

function generateNextCustomerCode(): string {
  // Collect all numeric customer codes (both new format "10001" and old "CUST0001")
  const numericCodes = customers
    .map((c) => c.customerCode)
    .filter((code): code is string => !!code && code !== "AUTO")
    .map((code) => {
      // Try new format: plain number like "10001"
      if (/^\d+$/.test(code)) return parseInt(code);
      // Try old format: "CUST0001"
      const match = code.match(/^CUST(\d+)$/);
      if (match) return parseInt(match[1]);
      return 0;
    })
    .filter((n) => n > 0);
  const max = numericCodes.length > 0 ? Math.max(...numericCodes) : 10000;
  return String(max + 1);
}

load();

/** Re-read all data from localStorage — call after cloud sync writes new data */
/** Reload ALL data from localStorage into memory — NO validation.
 *  Called after Firebase sync to ensure synced data is loaded.
 *  The isValidArray checks in load() can discard legitimately deduplicated data,
 *  so this function bypasses them and loads directly. */
/** Repair stale credit allocations on invoices.
 *  Removes allocations for voided/non-existent credit notes and recalculates balances.
 *  Returns the number of invoices that were fixed. */
function repairCreditAllocations(): number {
  let fixed = 0;
  const fixedIds: number[] = [];
  if (!invoices || invoices.length === 0) return 0;
  for (let i = 0; i < invoices.length; i++) {
    const inv = invoices[i];
    // Skip cancelled invoices — their balance should remain 0
    if (inv.status === "cancelled") continue;
    const existingCredits = inv.creditAllocations || [];

    // Reconstruct expected creditAllocations from credit note data
    // Check BOTH cn.allocations (newer format) AND cn.invoiceId (older format
    // where the credit note was created directly against an invoice)
    const expectedCredits: any[] = [];
    for (const cn of creditNotes) {
      if (cn.voided) continue; // skip voided credit notes
      // Newer format: credit note has allocations array
      for (const alloc of (cn.allocations || [])) {
        if (alloc.invoiceId == inv.id) {
          expectedCredits.push({
            creditNoteId: cn.id,
            amount: alloc.amount,
            allocatedAt: alloc.allocatedAt,
          });
        }
      }
      // Older format: credit note has direct invoiceId link (no allocations array)
      // Only count it if NOT already added via allocations above
      if (cn.invoiceId != null && String(cn.invoiceId) === String(inv.id)) {
        const alreadyAdded = expectedCredits.some((ec) => ec.creditNoteId == cn.id);
        if (!alreadyAdded) {
          expectedCredits.push({
            creditNoteId: cn.id,
            amount: cn.amount,
            allocatedAt: cn.updatedAt || cn.createdAt,
          });
        }
      }
    }

    // Clean up existing: remove voided credits and deduplicate
    const validExisting = existingCredits.filter((ca: any) => {
      const cn = creditNotes.find((c) => c.id == ca.creditNoteId);
      return cn && !cn.voided;
    });
    const seen = new Set();
    const dedupedExisting = validExisting.filter((ca: any) => {
      if (seen.has(ca.creditNoteId)) return false;
      seen.add(ca.creditNoteId);
      return true;
    });

    // ALWAYS recalculate the correct balance from current data
    const totalAlloc = expectedCredits.reduce((sum: number, ca: any) => sum + (ca.amount || 0), 0);
    const totalOverpaymentAlloc = (inv.overpaymentAllocations || []).reduce((sum: number, oa: any) => sum + (oa.amount || 0), 0);
    // Also account for overpayments allocated FROM this invoice TO others
    const outgoingOverpaymentAlloc = invoices.reduce((sum: number, otherInv: any) => {
      return sum + (otherInv.overpaymentAllocations || [])
        .filter((oa: any) => oa.fromInvoiceId == inv.id)
        .reduce((s: number, oa: any) => s + (oa.amount || 0), 0);
    }, 0);
    const invTotal = typeof inv.total === "number" ? inv.total : (inv.totalAmount || 0);
    const amountPaid = typeof inv.amountPaid === "number" ? inv.amountPaid : 0;
    let correctBalance = invTotal - amountPaid - totalAlloc - totalOverpaymentAlloc + outgoingOverpaymentAlloc;
    correctBalance = Math.round(correctBalance * 100) / 100;

    // Check if invoice needs fixing:
    // 1. Allocations don't match expected (missing or extra)
    // 2. Balance is mathematically wrong
    // 3. PHANTOM allocations exist (credit notes deleted but still in invoice array)
    const allocationsMismatch =
      dedupedExisting.length !== expectedCredits.length ||
      !expectedCredits.every((ec: any) =>
        dedupedExisting.some((ic: any) =>
          ic.creditNoteId == ec.creditNoteId && Math.abs((ic.amount || 0) - (ec.amount || 0)) < 0.01
        )
      );

    const balanceMismatch = Math.abs((inv.balanceDue || 0) - correctBalance) > 0.01;

    // PHANTOM: original array has items that validExisting filtered out (deleted credit notes)
    const phantomAllocations = existingCredits.length !== validExisting.length;

    // Deduplicate overpayment allocations — keep most recent per source invoice
    const seenOp = new Map();
    for (const oa of (inv.overpaymentAllocations || [])) {
      const existing = seenOp.get(oa.fromInvoiceId);
      if (!existing || new Date(oa.allocatedAt) > new Date(existing.allocatedAt)) {
        seenOp.set(oa.fromInvoiceId, oa);
      }
    }
    const dedupedOverpaymentAllocs = Array.from(seenOp.values());
    const overpaymentMismatch = (inv.overpaymentAllocations || []).length !== dedupedOverpaymentAllocs.length;

    if (allocationsMismatch || balanceMismatch || phantomAllocations || overpaymentMismatch) {
      // Also clean up creditedLines — remove entries for deleted/voided credit notes
      const validCreditedLines = (inv.creditedLines || []).filter((cl: any) => {
        const cn = creditNotes.find((c) => c.id == cl.creditNoteId);
        return cn && !cn.voided;
      });

      invoices[i] = {
        ...inv,
        balanceDue: correctBalance,
        creditAllocations: expectedCredits,
        creditedLines: validCreditedLines,
        overpaymentAllocations: dedupedOverpaymentAllocs,
        status: correctBalance <= 0.01
          ? "paid"
          : amountPaid > 0.01
            ? "partially_paid"
            : inv.status === "paid"
              ? "sent"
              : inv.status,
        updatedAt: new Date().toISOString(),
      };
      fixed++;
      fixedIds.push(inv.id);
    }
  }
  if (fixed > 0) {
    saveItem("sgf_invoices", invoices);
    // Notify firebaseSync to push repaired invoices back to Firebase
    // so the source of truth stays clean and phantom credits don't return
    if (typeof window !== "undefined") {
      const fixedInvoices = fixedIds.map((id) => invoices.find((inv: any) => inv.id == id)).filter(Boolean);
      window.dispatchEvent(new CustomEvent("sgf:invoicesRepaired", {
        detail: { count: fixed, invoices: fixedInvoices }
      }));
    }
  }
  return fixed;
}

// Debounce reloadFromStorage to prevent UI freeze when multiple Firebase
// subscriptions fire simultaneously at startup. Each subscription's onValue
// callback calls reloadFromStorage(), which reads ALL data keys from
// localStorage and JSON.parses them. With 15+ subscriptions and 4276 invoices,
// calling this 15+ times in a row blocks the main thread for seconds.
let reloadDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingReload = false;

/** Reload specific in-memory arrays from localStorage.
 *  If `keys` is provided, ONLY those keys are reloaded (much faster when
 *  a single subscription updates one data type). If omitted, ALL keys are
 *  reloaded (legacy behavior, used on initial load). */
export function reloadFromStorage(keys?: string[]): void {
  // If a reload is already scheduled, just mark it as pending
  if (reloadDebounceTimer) {
    pendingReload = true;
    return;
  }

  // Run immediately the first time, then debounce subsequent calls
  _doReloadFromStorage(keys);

  // Set a cooldown period: any calls within 150ms are coalesced into one
  reloadDebounceTimer = setTimeout(() => {
    reloadDebounceTimer = null;
    if (pendingReload) {
      pendingReload = false;
      _doReloadFromStorage(keys);
    }
  }, 150);
}

/** The actual reload logic — separated so debounce wrapper can call it. */
function _doReloadFromStorage(keys?: string[]): void {
  const reloadAll = !keys || keys.length === 0;

  if (reloadAll || keys?.includes("sgf_customers")) {
    try {
      const c = getStorageItem("sgf_customers");
      if (c) { const d = JSON.parse(c); if (Array.isArray(d) && d.length > 0) customers = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_products")) {
    try {
      const p = getStorageItem("sgf_products");
      if (p) { const d = JSON.parse(p); if (Array.isArray(d) && d.length > 0) products = d; }
      // PRICE REPAIR after every cloud sync: Firebase may have 0-price products
      const priceRepair = repairProductPrices(products);
      if (priceRepair.count > 0) {
        saveItem("sgf_products", products);
        logSystemEvent("WARN", "priceRepair", `Reload repaired ${priceRepair.count} products after cloud sync`, { repaired: priceRepair.repaired.map((p: any) => p.productCode) });
        // Notify app that products were repaired so Firebase can be updated
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("sgf:productsRepaired", { detail: { products: priceRepair.repaired, count: priceRepair.count } }));
        }
      }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_orders")) {
    try {
      const o = getStorageItem("sgf_orders");
      if (o) { const d = JSON.parse(o); if (Array.isArray(d)) orders = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_invoices")) {
    try {
      const i = getStorageItem("sgf_invoices");
      if (i) {
        const d = JSON.parse(i);
        if (Array.isArray(d)) {
          // Ensure all invoices have updatedAt for timestamp-based merge
          const now = new Date().toISOString();
          for (const inv of d) {
            if (!inv.updatedAt) inv.updatedAt = inv.createdAt || inv.invoiceDate || now;
          }
          invoices = d;
          // AUTO-CLEANUP: Remove invoices linked to quotes after every cloud sync
          const beforeCleanup = invoices.length;
          const toRemove: number[] = [];
          for (let idx = 0; idx < invoices.length; idx++) {
            const inv = invoices[idx];
            const linkedOrderNum = String(inv.orderNumber || "");
            if (linkedOrderNum.toUpperCase().startsWith("QTE-")) {
              toRemove.push(idx);
              logSystemEvent("INFO", "invoiceCleanup", `Removing invoice ${inv.invoiceNumber} linked to quote ${linkedOrderNum}`, { invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, quoteNumber: linkedOrderNum });
            }
          }
          for (let i = toRemove.length - 1; i >= 0; i--) {
            invoices.splice(toRemove[i], 1);
          }
          if (toRemove.length > 0) {
            saveItem("sgf_invoices", invoices);
            logSystemEvent("WARN", "invoiceCleanup", `Reload removed ${toRemove.length} invoice(s) linked to quotes`, { removedCount: toRemove.length });
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("sgf:invoicesCleaned", { detail: { removed: toRemove.length } }));
            }
          }
        }
      }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_appointments")) {
    try {
      const a = getStorageItem("sgf_appointments");
      if (a) { const d = JSON.parse(a); if (Array.isArray(d)) appointments = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_checkins")) {
    try {
      const ci = getStorageItem("sgf_checkins");
      if (ci) { const d = JSON.parse(ci); if (Array.isArray(d)) checkins = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_specialPrices")) {
    try {
      const s = getStorageItem("sgf_specialPrices");
      if (s) { const d = JSON.parse(s); if (Array.isArray(d)) specialPrices = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_auditLog")) {
    try {
      const log = getStorageItem("sgf_auditLog");
      if (log) { const d = JSON.parse(log); if (Array.isArray(d)) auditLog = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_systemLogs")) {
    try {
      const sysLog = getStorageItem("sgf_systemLogs");
      if (sysLog) { const d = JSON.parse(sysLog); if (Array.isArray(d)) systemLogs = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_followUps")) {
    try {
      const fu = getStorageItem("sgf_followUps");
      if (fu) { const d = JSON.parse(fu); if (Array.isArray(d)) followUps = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_followUpActions")) {
    try {
      const fa = getStorageItem("sgf_followUpActions");
      if (fa) { const d = JSON.parse(fa); if (Array.isArray(d)) followUpActions = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_collectionNotes")) {
    try {
      const cn = getStorageItem("sgf_collectionNotes");
      if (cn) { const d = JSON.parse(cn); if (Array.isArray(d)) collectionNotes = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_collectionPromises")) {
    try {
      const cp = getStorageItem("sgf_collectionPromises");
      if (cp) { const d = JSON.parse(cp); if (Array.isArray(d)) collectionPromises = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_accountHolds")) {
    try {
      const ah = getStorageItem("sgf_accountHolds");
      if (ah) { const d = JSON.parse(ah); if (Array.isArray(d)) accountHolds = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_receipts")) {
    try {
      const rc = getStorageItem("sgf_receipts");
      if (rc) { const d = JSON.parse(rc); if (Array.isArray(d)) receipts = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_creditNotes")) {
    try {
      const crn = getStorageItem("sgf_creditNotes");
      if (crn) { const d = JSON.parse(crn); if (Array.isArray(d)) creditNotes = d; }
    } catch { /* keep current */ }
  }
  // AUTO-REPAIR: Clean up phantom credit allocations after every cloud sync
  if (reloadAll || keys?.includes("sgf_invoices") || keys?.includes("sgf_creditNotes")) {
    repairCreditAllocations();
  }
  if (reloadAll || keys?.includes("sgf_users")) {
    try {
      const u = getStorageItem("sgf_users");
      if (u) { const d = JSON.parse(u); if (Array.isArray(d) && d.length > 0) users = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_salesReps")) {
    try {
      const sr = getStorageItem("sgf_salesReps");
      if (sr) {
        const d = JSON.parse(sr);
        if (Array.isArray(d) && d.length > 0) {
          // Backward compat: migrate legacy string arrays to objects
          SALES_REPS.length = 0;
          SALES_REPS.push(...d.map((r: any): SalesRep => {
            if (typeof r === "string") return { name: r, isActive: true };
            return {
              id: typeof r?.id === "number" ? r.id : undefined,
              name: r?.name || String(r || ""),
              email: r?.email || "",
              phone: r?.phone || "",
              region: r?.region || "",
              vehicleReg: r?.vehicleReg || "",
              isActive: r?.isActive !== false,
            };
          }).filter((r: SalesRep) => r.name));
        }
      }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_corporateCustomers")) {
    try {
      const cc = getStorageItem("sgf_corporateCustomers");
      if (cc) { const d = JSON.parse(cc); if (Array.isArray(d)) corporateCustomers = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_purchaseOrders")) {
    try {
      const po = getStorageItem("sgf_purchaseOrders");
      if (po) { const d = JSON.parse(po); if (Array.isArray(d)) purchaseOrders = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_barrels")) {
    try {
      const br = getStorageItem("sgf_barrels");
      if (br) { const d = JSON.parse(br); if (Array.isArray(d)) barrels = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_certificatesOfCompliance") || keys?.includes("sgf_cocs")) {
    try {
      // Support both keys: sgf_cocs (used by subscriptions) and sgf_certificatesOfCompliance
      const coc = getStorageItem("sgf_cocs") || getStorageItem("sgf_certificatesOfCompliance");
      if (coc) { const d = JSON.parse(coc); if (Array.isArray(d)) certificatesOfCompliance = d; }
    } catch { /* keep current */ }
  }
  if (reloadAll || keys?.includes("sgf_packingListLines")) {
    try {
      const pll = getStorageItem("sgf_packingListLines");
      if (pll) { const d = JSON.parse(pll); if (Array.isArray(d)) packingListLines = d; }
    } catch { /* keep current */ }
  }

  // After every reload from storage (especially Firebase sync), run deduplication
  // to ensure sync events from other devices never reintroduce duplicates.
  deduplicateAll();
}

/** Fix duplicate SGF invoice numbers. Renames duplicates to next available number.
 *  Returns list of changes made for audit trail.
 */
export function fixDuplicateInvoiceNumbers(): { changes: Array<{ old: string; new: string; id: number; customer: string }> } {
  load(); // Ensure fresh data
  const changes: Array<{ old: string; new: string; id: number; customer: string }> = [];
  const seenNumbers = new Map<string, number>(); // invoiceNumber -> first invoice index

  // Sort by createdAt ascending so the oldest keeps the original number
  const sorted = [...invoices].sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());

  for (const inv of sorted) {
    const num = inv.invoiceNumber;
    if (!num || !num.startsWith("SGF")) continue;
    if (seenNumbers.has(num)) {
      // Duplicate found — assign next available SGF number
      const nextNum = getNextInvoiceNumber();
      const oldNum = inv.invoiceNumber;
      inv.invoiceNumber = nextNum;
      inv.updatedAt = new Date().toISOString();
      changes.push({ old: oldNum, new: nextNum, id: inv.id, customer: inv.customer?.name || "Unknown" });
      logAudit("UPDATE", "invoice", inv.id, `Auto-renumbered duplicate invoice: ${oldNum} → ${nextNum} (${inv.customer?.name || "Unknown"})`);
    } else {
      seenNumbers.set(num, inv.id);
    }
  }

  if (changes.length > 0) {
    logSystemEvent("WARN", "fixDuplicateInvoiceNumbers", `Renumbered ${changes.length} duplicate invoices`, { changes: changes.map((c) => ({ oldNumber: c.old, newNumber: c.new, invoiceId: c.id, customer: c.customer })) });
    saveItem("sgf_invoices", invoices);
  }
  return { changes };
}

/** Migrate old sample orders to use normal status flow and SGF invoice numbers.
 *  PRESERVES real invoice totals — sample invoices show actual values with balanceDue=0.
 *  The invoice document shows what was sampled; the balanceDue=0 means no charge. */
export function migrateSampleOrders(): { migrated: number; invoicesCreated: number; followUpsCreated: number; details: string[] } {
  load();
  const details: string[] = [];
  let migrated = 0;
  let invoicesCreated = 0;
  let followUpsCreated = 0;

  for (const order of orders) {
    if (order.orderType !== "sample") continue;

    // Fix 1: Change sample_delivered status to delivered
    if (order.status === "sample_delivered") {
      order.status = "delivered";
      migrated++;
      details.push(`Order ${order.orderNumber}: status changed from sample_delivered → delivered`);
    }

    // Calculate REAL totals from order items (never zero these out)
    const items = order.items || [];
    const subtotal = items.reduce((sum: number, item: any) => sum + (item.lineTotal || 0), 0);
    // Check if customer is VAT exempt
    const customer = customers.find((c) => c.id == order.customerId);
    const vatRate = customer?.vatExempt ? 0 : 0.15;
    const vatAmount = subtotal * vatRate;
    const total = subtotal + vatAmount;

    // Fix 2: Ensure a proper SGF invoice exists
    const existingInvoice = invoices.find((i) => i.orderId == order.id);
    if (!existingInvoice) {
      // Create a new SGF invoice for this sample order WITH REAL TOTALS
      const invoiceNumber = getNextInvoiceNumber();
      const nextInvId = invoices.length > 0 ? Math.max(...invoices.map((i) => Number(i.id) || 0)) + 1 : 1;
      const now = new Date();

      invoices.push({
        id: nextInvId,
        orderId: order.id,
        orderNumber: order.orderNumber,
        invoiceNumber,
        deliveryNoteNumber: `DN-${order.orderNumber}`,
        customerId: order.customerId,
        customerName: order.customerName || (customers.find((c) => c.id == order.customerId)?.name) || "",
        customer: customers.find((c) => c.id == order.customerId) || null,
        subtotal,
        vatAmount,
        total,
        totalAmount: total,
        balanceDue: 0, // Sample = no charge, but totals show real values
        amountPaid: 0,
        status: "paid",
        paymentTerms: order.paymentTerms || "cod",
        invoiceDate: order.createdAt || now.toISOString(),
        dueDate: now.toISOString(),
        notes: `Sample order - ${order.orderNumber} (No Charge) | Subtotal: R ${subtotal.toFixed(2)} + VAT: R ${vatAmount.toFixed(2)} = Total: R ${total.toFixed(2)}`,
        items: (order.items || []).map((item: any) => ({
          description: buildInvoiceItemDescription(item),
          quantity: item.quantity,
          unitPrice: item.unitPrice || 0,
          lineTotal: item.lineTotal || 0,
          stockItemId: item.stockItemId || null,
          productCode: item.productCode || "",
          productName: item.productName || "",
        })),
        createdAt: order.createdAt || now.toISOString(),
        updatedAt: now.toISOString(),
      });
      invoicesCreated++;
      details.push(`Order ${order.orderNumber}: created invoice ${invoiceNumber} with REAL totals R ${total.toFixed(2)}`);
    } else if (existingInvoice && !existingInvoice.invoiceNumber?.startsWith("SGF")) {
      // Fix existing non-SGF invoice number — PRESERVE real totals
      const oldNum = existingInvoice.invoiceNumber;
      existingInvoice.invoiceNumber = getNextInvoiceNumber();
      existingInvoice.subtotal = subtotal;
      existingInvoice.vatAmount = vatAmount;
      existingInvoice.total = total;
      existingInvoice.totalAmount = total;
      existingInvoice.balanceDue = 0;
      existingInvoice.status = "paid";
      existingInvoice.notes = `Sample order - ${order.orderNumber} (No Charge) | Subtotal: R ${subtotal.toFixed(2)} + VAT: R ${vatAmount.toFixed(2)} = Total: R ${total.toFixed(2)}`;
      existingInvoice.items = (order.items || []).map((item: any) => ({
        description: buildInvoiceItemDescription(item),
        quantity: item.quantity,
        unitPrice: item.unitPrice || 0,
        lineTotal: item.lineTotal || 0,
        stockItemId: item.stockItemId || null,
        productCode: item.productCode || "",
        productName: item.productName || "",
      }));
      details.push(`Order ${order.orderNumber}: invoice renumbered ${oldNum} → ${existingInvoice.invoiceNumber} with REAL totals R ${total.toFixed(2)}`);
    }

    // Fix 3: Ensure a follow-up exists for this sample order
    const existingFollowUp = followUps.find((fu) => fu.orderId == order.id);
    if (!existingFollowUp) {
      const followUpDate = new Date(order.createdAt || Date.now());
      followUpDate.setDate(followUpDate.getDate() + 4);
      const followUp = {
        id: Date.now() + Math.random(),
        orderId: order.id,
        customerId: order.customerId,
        orderNumber: order.orderNumber,
        followUpDate: followUpDate.toISOString(),
        status: "pending",
        reason: null,
        expectedOrderDate: null,
        salesRepName: order.salesRepName || "",
        actionType: null,
        title: null,
        scheduledAppointmentId: null,
        createdAt: new Date().toISOString(),
      };
      followUps.push(followUp);
      followUpsCreated++;
      details.push(`Order ${order.orderNumber}: created follow-up for ${followUpDate.toLocaleDateString("en-ZA")}`);
    }
  }

  if (migrated > 0 || invoicesCreated > 0 || followUpsCreated > 0) {
    saveItem("sgf_orders", orders);
    saveItem("sgf_invoices", invoices);
    saveItem("sgf_followUps", followUps);
  }

  return { migrated, invoicesCreated, followUpsCreated, details };
}

// Helper: create an invoice from an order
/** Build a clean invoice item description.
 *  Looks up the current product by stockItemId to get the latest productName.
 *  Falls back to item.productName. Does NOT concatenate productCode because
 *  productCode often contains old long descriptive names (e.g. "34/36 MEDIUM LONG LUX")
 *  which creates ugly duplicate descriptions like "34/36 MEDIUM LONG LUX - MEDIUM LONG LUX White".
 */
function buildInvoiceItemDescription(item: any): string {
  const currentProduct = products.find((p) => p.id == item.stockItemId);
  return currentProduct?.productName || item.productName || "";
}

/** Get next SGF invoice number. Starts at SGF1801 (last was SGF1800).
 *  Loops to ensure the number is truly unique — prevents duplicates
 *  when rapid clicks or save failures occur. */
function getNextInvoiceNumber(): string {
  // Find the highest existing SGF number
  let maxNum = 1800; // Last known invoice
  for (const inv of invoices) {
    const match = (inv.invoiceNumber || "").match(/SGF(\d+)/);
    if (match) {
      const n = parseInt(match[1]);
      if (n > maxNum) maxNum = n;
    }
  }
  // Safety loop: ensure the number doesn't already exist
  let candidate = maxNum + 1;
  const existingNumbers = new Set(invoices.map((i) => i.invoiceNumber));
  while (existingNumbers.has(`SGF${candidate}`)) {
    candidate++;
  }
  return `SGF${String(candidate)}`;
}

/** Get next Recircle SA invoice number. Starts at RC0412.
 *  Separate series from SGF invoices — RC prefix for Recircle SA. */
function getNextRecircleInvoiceNumber(): string {
  let maxNum = 411; // Last known Recircle invoice (RC0411)
  for (const inv of invoices) {
    const match = (inv.invoiceNumber || "").match(/RC(\d+)/);
    if (match) {
      const n = parseInt(match[1]);
      if (n > maxNum) maxNum = n;
    }
  }
  let candidate = maxNum + 1;
  const existingNumbers = new Set(invoices.map((i) => i.invoiceNumber));
  while (existingNumbers.has(`RC${String(candidate).padStart(4, "0")}`)) {
    candidate++;
  }
  return `RC${String(candidate).padStart(4, "0")}`;
}

/** Get the correct next invoice number based on company */
function getNextInvoiceNumberForCompany(company?: string): string {
  if (company === "recircle") return getNextRecircleInvoiceNumber();
  return getNextInvoiceNumber();
}

/** Get next sample invoice number */
function getNextSampleInvoiceNumber(): string {
  const smpCount = invoices.filter((i) => (i.invoiceNumber || "").startsWith("SGF-SMP")).length;
  return `SGF-SMP-${String(smpCount + 1).padStart(3, "0")}`;
}

/** Get next receipt number: REC-001, REC-002 etc */
function getNextReceiptNumber(): string {
  const nums = receipts
    .map((r) => (r.receiptNumber || "").match(/REC-(\d+)/))
    .filter(Boolean)
    .map((m) => parseInt(m[1]));
  const max = nums.length > 0 ? Math.max(...nums) : 0;
  return `REC-${String(max + 1).padStart(3, "0")}`;
}

function createInvoiceFromOrder(order: any, subtotal: number, vatAmount: number, total: number, isSample: boolean, company?: string, vatRate?: number): string | null {
  // ACQUIRE LOCK: prevent concurrent generation that causes duplicate numbers
  if (invoiceGenerationLock) {

    return null;
  }
  invoiceGenerationLock = true;

  try {
    reloadFromStorage(["sgf_invoices", "sgf_orders"]);
    logSystemEvent("INFO", "invoiceGeneration", `createInvoiceFromOrder START orderId=${order.id}, orderNumber=${order.orderNumber}, invoiceCount=${invoices.length}`);
    const now = new Date();
    // Look up customer from BOTH arrays — corporate customers have the full record
    const customer = customers.find((c) => c.id == order.customerId) || corporateCustomers.find((c) => c.id == order.customerId);

    // Calculate due date from payment terms
    const paymentTerms = order.paymentTerms || "cod";
    const days = paymentTerms === "30_days" ? 30 : paymentTerms === "14_days" ? 14 : paymentTerms === "7_days" ? 7 : 0;
    const dueDate = new Date(now);
    dueDate.setDate(dueDate.getDate() + days);

    // Invoice numbering: SGF or RC prefix based on company
    const invCompany = company || order.company || "sgf";
    let invoiceNumber = getNextInvoiceNumberForCompany(invCompany);
    const deliveryNoteNumber = `DN-${order.orderNumber}`;

    // FINAL SAFETY CHECK: re-read the array right before pushing.
    // If another invoice was created between getNextInvoiceNumber() and now,
    // this loop finds a truly unique number.
    const existingNumbers = new Set(invoices.map((i) => i.invoiceNumber));
    let safetyCounter = 0;
    while (existingNumbers.has(invoiceNumber) && safetyCounter < 100) {
      const match = invoiceNumber.match(/SGF(\d+)/);
      const n = match ? parseInt(match[1]) + 1 : 1853;
      invoiceNumber = `SGF${n}`;
      safetyCounter++;
    }

    // Status: draft until order is ready for delivery, then sent. Cancelled orders = cancelled invoice.
    const status = order.status === "cancelled" ? "cancelled" : (order.status === "ready" || order.status === "delivered") ? "sent" : "draft";

    // Use sequential integer ID to avoid decimal/float issues
    const nextInvId = invoices.length > 0 ? Math.max(...invoices.map((i) => Number(i.id) || 0)) + 1 : 1;

    const isCancelledOrder = order.status === "cancelled";
    invoices.push({
      id: nextInvId,
      orderId: order.id,
      orderNumber: order.orderNumber,
      invoiceNumber,
      deliveryNoteNumber,
      company: invCompany,
      customerId: order.customerId,
      customerName: customer?.name || order.customerName || "",
      customer: customer || null,
      subtotal: isSample ? subtotal : subtotal,
      vatAmount: isSample ? vatAmount : vatAmount,
      vatRate: vatRate !== undefined ? vatRate : 0.15,
      total: isSample ? total : total,
      totalAmount: isSample ? total : total,
      balanceDue: isSample || isCancelledOrder ? 0 : total,
      amountPaid: isSample ? 0 : 0,
      status: isSample ? "paid" : status,
      paymentTerms: order.paymentTerms || "cod",
      invoiceDate: now.toISOString(),
      dueDate: dueDate.toISOString(),
      cancelledAt: isCancelledOrder ? now.toISOString() : undefined,
      cancellationReason: isCancelledOrder ? "Order cancelled" : undefined,
      notes: isSample ? `Sample order - ${order.orderNumber} (No Charge) | Subtotal: R ${subtotal.toFixed(2)} + VAT: R ${vatAmount.toFixed(2)} = Total: R ${total.toFixed(2)}` : isCancelledOrder ? `Invoice cancelled — order ${order.orderNumber} was cancelled` : `Invoice for ${order.orderNumber}`,
      items: (order.items || []).map((item: any) => ({
        description: buildInvoiceItemDescription(item),
        quantity: item.quantity,
        unitPrice: item.unitPrice || 0,
        lineTotal: item.lineTotal || 0,
        stockItemId: item.stockItemId || null,
        productCode: item.productCode || "",
        productName: item.productName || "",
      })),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    saveItem("sgf_invoices", invoices);

    // CRITICAL: Link the order to the newly created invoice so the Orders page shows "Invoice Generated"
    order.invoiceNumber = invoiceNumber;
    const orderIdx = orders.findIndex((o) => o.id == order.id);
    if (orderIdx >= 0) {
      orders[orderIdx].invoiceNumber = invoiceNumber;
      orders[orderIdx].updatedAt = now.toISOString();
      saveItem("sgf_orders", orders);
    }

    logSystemEvent("INFO", "invoiceGeneration", `createInvoiceFromOrder END invoiceNumber=${invoiceNumber}, orderNumber=${order.orderNumber}, newInvoiceCount=${invoices.length}`);
    return invoiceNumber;
  } finally {
    // RELEASE LOCK: always release even if an error occurred
    invoiceGenerationLock = false;
  }
}

/** Force-correct invoice company based on invoice number prefix.
 *  SGF* -> "sgf", RC* -> "recircle". Prevents badge/number mismatches. */
function repairInvoiceCompany(inv: any): any {
  if (!inv || !inv.invoiceNumber) return inv;
  const num = inv.invoiceNumber;
  if (num.startsWith("SGF")) return { ...inv, company: "sgf" };
  if (num.startsWith("RC")) return { ...inv, company: "recircle" };
  return inv;
}

/** Repair ALL invoices on startup — fixes historical data mismatches
 *  where company field doesn't match invoice number prefix. */
export function repairInvoiceCompanies(): { repaired: number } {
  let repaired = 0;
  for (let i = 0; i < invoices.length; i++) {
    const fixed = repairInvoiceCompany(invoices[i]);
    if (fixed.company !== invoices[i].company) {
      invoices[i] = fixed;
      repaired++;
    }
  }
  if (repaired > 0) {
    saveItem("sgf_invoices", invoices);

  }
  return { repaired };
}

/** Repair purchase order company based on linked corporate customer.
 *  Corporate customers have company="recircle"; others default to "sgf".
 *  ALWAYS derives from corporate customer — the customer is source of truth. */
function repairPurchaseOrderCompany(po: any): any {
  if (!po) return po;
  // Derive from linked corporate customer (source of truth)
  if (po.corporateCustomerId) {
    const cust = corporateCustomers.find((c) => c.id == po.corporateCustomerId);
    if (cust?.company) {
      return po.company === cust.company ? po : { ...po, company: cust.company };
    }
  }
  // No corporate customer linked — ensure fallback is "sgf"
  return po.company === "sgf" ? po : { ...po, company: "sgf" };
}

/** Repair ALL purchase orders on startup. */
export function repairPurchaseOrderCompanies(): { repaired: number } {
  let repaired = 0;
  for (let i = 0; i < purchaseOrders.length; i++) {
    const fixed = repairPurchaseOrderCompany(purchaseOrders[i]);
    if (fixed.company !== purchaseOrders[i].company) {
      purchaseOrders[i] = fixed;
      repaired++;
    }
  }
  if (repaired > 0) {
    saveItem("sgf_purchaseOrders", purchaseOrders);

  }
  return { repaired };
}

/** Generate an invoice for an existing order that doesn't have one.
 *  Caller MUST call reloadFromStorage() before this to ensure fresh data. */
export function generateInvoiceForOrder(orderId: number): string | null {
  reloadFromStorage(["sgf_invoices", "sgf_orders"]);
  logSystemEvent("INFO", "invoiceGeneration", `generateInvoiceForOrder START orderId=${orderId}, invoiceCount=${invoices.length}`);
  // Use loose equality (==) because Firebase may convert number IDs to strings
  const order = orders.find((o) => o.id == orderId);
  if (!order) return null;
  // Detect sample orders
  const isSample = order.orderType === "sample" || (order.orderNumber || "").startsWith("SMP-");
  // Check if customer is VAT exempt (look up from BOTH arrays)
  const customer = customers.find((c) => c.id == order.customerId) || corporateCustomers.find((c) => c.id == order.customerId);
  const vatRate = customer?.vatExempt ? 0 : 0.15;
  // Calculate totals
  const items = order.items || [];
  const subtotal = items.reduce((sum: number, item: any) => sum + (item.lineTotal || 0), 0);
  const vatAmount = subtotal * vatRate;
  const total = subtotal + vatAmount;
  // Check if invoice already exists — UPDATE it with new order data
  const existingIdx = invoices.findIndex((i) => i.orderId == orderId);
  if (existingIdx >= 0) {
    const existing = invoices[existingIdx];
    // PRESERVE payments and credit notes when updating invoice from order.
    // Only recalculate balance if total changed — subtract existing payments.
    const oldTotal = Number(existing.total || existing.totalAmount || 0);
    const newTotal = total;
    const amountPaid = Number(existing.amountPaid || 0);
    let newBalanceDue = Math.abs(newTotal - oldTotal) > 0.01
      ? newTotal - amountPaid
      : (existing.balanceDue !== undefined ? existing.balanceDue : newTotal - amountPaid);
    // Sample orders always have R 0 balance due (no charge)
    if (isSample) newBalanceDue = 0;
    // CANCELLED orders: invoice must also be cancelled with zero balance
    const isCancelledOrder = order.status === "cancelled";
    if (isCancelledOrder) {
      newBalanceDue = 0;
    }
    invoices[existingIdx] = {
      ...existing,
      customerId: order.customerId,
      customer: customer || existing.customer || null,
      items: items.map((item: any) => ({
        stockItemId: item.stockItemId,
        productName: item.productName,
        description: buildInvoiceItemDescription(item),
        quantity: item.quantity,
        unitPrice: item.unitPrice || 0,
        lineTotal: item.lineTotal || 0,
      })),
      subtotal,
      vatAmount,
      vatRate,
      total: newTotal,
      totalAmount: newTotal,
      balanceDue: newBalanceDue,
      status: isCancelledOrder ? "cancelled" : existing.status,
      cancelledAt: isCancelledOrder ? (existing.cancelledAt || new Date().toISOString()) : existing.cancelledAt,
      cancellationReason: isCancelledOrder ? (existing.cancellationReason || "Order cancelled") : existing.cancellationReason,
      paymentTerms: order.paymentTerms || "cod",
      updatedAt: new Date().toISOString(),
      notes: isSample ? `Sample order ${order.orderNumber || ""}` : isCancelledOrder ? `Invoice cancelled — order ${order.orderNumber || ""} was cancelled` : `Invoice for ${order.orderNumber || ""}`,
    };
    saveItem("sgf_invoices", invoices);
    // Ensure order has invoiceNumber link (critical for OrdersPage display)
    const orderIdx = orders.findIndex((o) => o.id == orderId);
    if (orderIdx >= 0) {
      orders[orderIdx].invoiceNumber = existing.invoiceNumber;
      orders[orderIdx].updatedAt = new Date().toISOString();
      saveItem("sgf_orders", orders);
    }
    logSystemEvent("INFO", "invoiceGeneration", `generateInvoiceForOrder UPDATED existing invoice ${existing.invoiceNumber} for order ${order.orderNumber || orderId}, newBalance=${newBalanceDue.toFixed(2)}`);
    logAudit("UPDATE", "invoice", existing.id, `Updated invoice ${existing.invoiceNumber} for order ${order.orderNumber || orderId} balance=${newBalanceDue.toFixed(2)}`, order.salesRepName);
    return existing.invoiceNumber;
  }
  // SAMPLE ORDERS ARE ALWAYS SGF — force company to "sgf" regardless of order.company
  const invoiceCompany = isSample ? "sgf" : (order.company || "sgf");
  const newInvNum = createInvoiceFromOrder(order, subtotal, vatAmount, total, isSample, invoiceCompany, vatRate);
  return newInvNum;
}

/** Generate invoices for all orders that don't have one. Returns count created. */
export function generateMissingInvoices(): { created: number; details: string[] } {
  load();
  let created = 0;
  const details: string[] = [];

  for (const order of orders) {
    // Use loose equality (==) because Firebase may convert number IDs to strings
    const existing = invoices.find((i) => i.orderId == order.id && i.invoiceNumber && i.invoiceNumber.startsWith("SGF"));
    if (!existing) {
      const customer = customers.find((c) => c.id == order.customerId);
      const vatRate = customer?.vatExempt ? 0 : 0.15;
      const items = order.items || [];
      const subtotal = items.reduce((sum: number, item: any) => sum + (item.lineTotal || 0), 0);
      const vatAmount = subtotal * vatRate;
      const total = subtotal + vatAmount;
      const isSample = order.orderType === "sample" || (order.orderNumber || "").startsWith("SMP-");
      // Sample orders are always SGF
      const invoiceCompany = isSample ? "sgf" : (order.company || "sgf");
      const invNum = createInvoiceFromOrder(order, subtotal, vatAmount, total, isSample, invoiceCompany, vatRate);
      if (invNum) {
        created++;
        details.push(`${order.orderNumber} -> ${invNum}`);
      }
    }
  }

  if (created > 0) {
    saveItem("sgf_invoices", invoices);
  }

  return { created, details };
}

/** Generate an invoice from a Purchase Order (corporate customer).
 *  Creates an invoice with PO items as line items.
 *  Uses SGFXXXX for SGF or RC0412+ for Recircle SA based on PO company.
 *  Returns the invoice number or null. */
/** Remove duplicate orders, invoices, and customers. Call after Firebase sync or on demand. */
export function deduplicateData(): { ordersRemoved: number; invoicesRemoved: number; customersRemoved: number } {
  // Do NOT call load() here — it has isValidArray() checks that can discard
  // legitimately deduplicated data and load static defaults instead.
  // The arrays are already in memory from reloadFromStorage().
  const result = deduplicateAll();
  return result;
}

/** Update an existing invoice when its order is edited */
function updateInvoiceFromOrder(order: any) {
  const idx = invoices.findIndex((i) => i.orderId == order.id);
  if (idx < 0) return; // No invoice exists for this order

  const inv = invoices[idx];
  const customer = customers.find((c) => c.id == order.customerId);

  // Recalculate totals
  const subtotal = Number(order.subtotal || 0);
  const vatAmount = Number(order.vatAmount || 0);
  const total = Number(order.total || 0);

  // If order is cancelled, invoice must also be cancelled
  const isCancelledOrder = order.status === "cancelled";
  const allocC3 = (inv.creditAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
  const lineC3 = (inv.creditedLines || []).reduce((sum: number, cl: any) => sum + (cl.creditAmount || 0), 0);
  const newBalanceDue = isCancelledOrder ? 0 : total - (inv.amountPaid || 0) - allocC3 - lineC3;
  const newStatus = isCancelledOrder ? "cancelled" : inv.status;

  invoices[idx] = {
    ...inv,
    customerId: order.customerId,
    customer: customer || inv.customer,
    subtotal,
    vatAmount,
    total,
    totalAmount: total,
    balanceDue: newBalanceDue,
    status: newStatus,
    cancelledAt: isCancelledOrder ? (inv.cancelledAt || new Date().toISOString()) : inv.cancelledAt,
    cancellationReason: isCancelledOrder ? (inv.cancellationReason || "Order cancelled") : inv.cancellationReason,
    paymentTerms: order.paymentTerms || inv.paymentTerms,
    items: (order.items || []).map((item: any) => ({
      description: buildInvoiceItemDescription(item),
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      lineTotal: item.lineTotal,
      stockItemId: item.stockItemId || null,
      productCode: item.productCode || "",
      productName: item.productName || "",
    })),
    updatedAt: new Date().toISOString(),
  };
  saveItem("sgf_invoices", invoices);
  return invoices[idx];
}

/** When order status changes to ready/delivered, upgrade invoice from draft to sent */
function activateInvoiceFromOrder(orderId: number) {
  // Use loose equality (==) because Firebase may convert number IDs to strings
  const idx = invoices.findIndex((i) => i.orderId == orderId);
  if (idx >= 0 && invoices[idx].status === "draft") {
    invoices[idx].status = "sent";
    invoices[idx].updatedAt = new Date().toISOString();
    saveItem("sgf_invoices", invoices);

  }
}

/** When purchase order status changes to fulfilled, upgrade invoice from draft to sent */
function activateInvoiceFromPO(poId: number) {
  // Use loose equality (==) because Firebase may convert number IDs to strings
  const idx = invoices.findIndex((i) => i.purchaseOrderId == poId);
  if (idx >= 0 && invoices[idx].status === "draft") {
    invoices[idx].status = "sent";
    invoices[idx].updatedAt = new Date().toISOString();
    saveItem("sgf_invoices", invoices);

  }
}

/** When order is cancelled, also cancel its linked invoice (if any).
 *  Returns the cancelled invoice so caller can push to Firebase (cloud-first). */
function cancelInvoiceFromOrder(orderId: number): any | null {
  // Use loose equality (==) because Firebase may convert number IDs to strings
  const idx = invoices.findIndex((i) => i.orderId == orderId);
  if (idx >= 0) {
    const oldInvStatus = invoices[idx].status;
    const hadBalance = invoices[idx].balanceDue;
    invoices[idx].status = "cancelled";
    invoices[idx].balanceDue = 0;
    invoices[idx].updatedAt = new Date().toISOString();
    invoices[idx].cancelledAt = invoices[idx].cancelledAt || new Date().toISOString();
    invoices[idx].cancellationReason = invoices[idx].cancellationReason || "Order cancelled";
    saveItem("sgf_invoices", invoices);

    return invoices[idx];
  }
  return null;
}

/** Fix invoices stuck in "draft" whose orders are already delivered/ready or whose
 *  purchase orders are already fulfilled.
 *  This repairs data corrupted by the old === bug in activateInvoiceFromOrder.
 *  Returns changed invoices so caller can push to Firebase (cloud-first). */
export function fixDraftInvoicesForDeliveredOrders(): { changed: number; invoices: any[] } {
  let changed = 0;
  const changedInvs: any[] = [];
  for (const inv of invoices) {
    if (inv.status !== "draft") continue;
    // Use loose equality (==) because Firebase may convert number IDs to strings
    const order = orders.find((o) => o.id == inv.orderId);
    if (order && (order.status === "delivered" || order.status === "ready")) {
      inv.status = "sent";
      inv.updatedAt = new Date().toISOString();
      changed++;
      changedInvs.push(inv);
      continue;
    }
    // Also check purchase orders (corporate orders)
    const po = purchaseOrders.find((p) => p.id == inv.purchaseOrderId);
    if (po && po.status === "fulfilled") {
      inv.status = "sent";
      inv.updatedAt = new Date().toISOString();
      changed++;
      changedInvs.push(inv);
    }
  }
  if (changed > 0) {
    saveItem("sgf_invoices", invoices);

  }
  return { changed, invoices: changedInvs };
}

/** Repair cancelled invoices that still have a non-zero balanceDue.
 *  This fixes data corrupted before the balanceDue=0 fix was added to cancelInvoiceFromOrder.
 *  Returns changed invoices so caller can push to Firebase (cloud-first). */
export function repairCancelledInvoiceBalances(): { changed: number; invoices: any[] } {
  let changed = 0;
  const changedInvs: any[] = [];

  // Fix 1: Invoices marked as cancelled but still have a non-zero balance
  for (const inv of invoices) {
    const isCancelled = String(inv.status || "").toLowerCase().trim() === "cancelled";
    const balanceDue = typeof inv.balanceDue === "number" ? inv.balanceDue : (inv.total || 0) - (inv.amountPaid || 0);
    if (isCancelled && balanceDue !== 0) {
      inv.balanceDue = 0;
      inv.cancelledAt = inv.cancelledAt || new Date().toISOString();
      inv.cancellationReason = inv.cancellationReason || "Order cancelled";
      inv.updatedAt = new Date().toISOString();
      changed++;
      changedInvs.push(inv);
    }
  }

  // Fix 2: Invoices linked to cancelled orders but still marked as sent/partially_paid
  const cancelledOrderIds = new Set(orders.filter((o) => o.status === "cancelled").map((o) => o.id));
  for (const inv of invoices) {
    if (inv.status === "cancelled") continue;
    if (inv.orderId && cancelledOrderIds.has(inv.orderId)) {
      inv.status = "cancelled";
      inv.balanceDue = 0;
      inv.cancelledAt = inv.cancelledAt || new Date().toISOString();
      inv.cancellationReason = inv.cancellationReason || "Order cancelled";
      inv.updatedAt = new Date().toISOString();
      changed++;
      changedInvs.push(inv);
    }
  }

  if (changed > 0) {
    saveItem("sgf_invoices", invoices);
  }
  return { changed, invoices: changedInvs };
}

function searchItems(items: any[], query: string) {
  if (!query || query.trim() === "") return items;
  const q = query.toLowerCase().trim();
  return items.filter((item) => {
    if (!item || typeof item !== "object") return false;
    const name = String(item.name || "").toLowerCase();
    const code = String(item.productCode || "").toLowerCase();
    const cat = String(item.category || "").toLowerCase();
    const custCode = String(item.customerCode || "").toLowerCase();
    const city = String(item.city || "").toLowerCase();
    return name.includes(q) || code.includes(q) || cat.includes(q) || custCode.includes(q) || city.includes(q);
  });
}

export { SALES_REPS, getCommittedStock, getAvailableStock };

/* ─── CUSTOMER CREDIT & ACTIVITY HELPERS ─── */

/** Sum outstanding balanceDue for all non-cancelled invoices linked to a regular customer */
function getCustomerOutstandingBalance(customerId: number): number {
  return invoices
    .filter((inv) => inv.customerId == customerId && inv.status !== "cancelled" && (inv.balanceDue || 0) > 0.01)
    .reduce((sum, inv) => sum + (inv.balanceDue || 0), 0);
}

/** Sum outstanding balanceDue for all non-cancelled invoices linked to a corporate customer via purchaseOrderId */
function getCorporateCustomerOutstandingBalance(corporateCustomerId: number): number {
  const poIds = purchaseOrders
    .filter((po) => po.corporateCustomerId == corporateCustomerId)
    .map((po) => po.id);
  return invoices
    .filter((inv) => inv.purchaseOrderId != null && poIds.includes(inv.purchaseOrderId) && inv.status !== "cancelled" && (inv.balanceDue || 0) > 0.01)
    .reduce((sum, inv) => sum + (inv.balanceDue || 0), 0);
}

/** Check if a regular customer is allowed to place an order.
 *  Returns { blocked: false } if OK, or { blocked: true, reason: string } if blocked.
 *  overrideBySuperAdmin bypasses all checks. */
function checkCustomerCanOrder(
  customerId: number,
  paymentTerms: string,
  overrideBySuperAdmin = false
): { blocked: boolean; reason?: string } {
  if (overrideBySuperAdmin) return { blocked: false };

  const customer = customers.find((c) => c.id == customerId);
  if (!customer) return { blocked: true, reason: "Customer not found." };

  // 1. Customer deactivated
  if (customer.isActive === false) {
    return { blocked: true, reason: `Customer account is inactive. Contact admin to reactivate.` };
  }

  // 2. Credit limit exceeded (only for 7/14/30 day terms)
  const creditLimit = Number(customer.creditLimit || 0);
  if (creditLimit > 0 && paymentTerms !== "cod") {
    const outstanding = getCustomerOutstandingBalance(customerId);
    if (outstanding >= creditLimit) {
      return { blocked: true, reason: `Credit limit exceeded. Limit: R ${creditLimit.toFixed(2)}, Outstanding: R ${outstanding.toFixed(2)}. Super admin PIN required.` };
    }
  }

  // 3. COD: unpaid delivered orders older than 2 days
  if (paymentTerms === "cod") {
    const twoDaysAgo = new Date(Date.now() - 2 * 86400000);
    const unpaidCODInvoices = invoices.filter((inv) => {
      if (inv.customerId != customerId) return false;
      if (inv.status === "cancelled") return false;
      if ((inv.balanceDue || 0) <= 0.01) return false;
      const invDate = new Date(inv.invoiceDate || inv.createdAt);
      return invDate < twoDaysAgo;
    });
    if (unpaidCODInvoices.length > 0) {
      const totalUnpaid = unpaidCODInvoices.reduce((s, inv) => s + (inv.balanceDue || 0), 0);
      return { blocked: true, reason: `COD account has unpaid invoices older than 2 days (R ${totalUnpaid.toFixed(2)}). Settle in full before placing new orders. Super admin PIN required.` };
    }
  }

  return { blocked: false };
}

/** Check if a corporate customer is allowed to place a purchase order.
 *  Same logic as regular customers but uses corporate customer data. */
function checkCorporateCustomerCanOrder(
  corporateCustomerId: number,
  overrideBySuperAdmin = false
): { blocked: boolean; reason?: string } {
  if (overrideBySuperAdmin) return { blocked: false };

  const corpCustomer = corporateCustomers.find((c) => c.id == corporateCustomerId);
  if (!corpCustomer) return { blocked: true, reason: "Corporate customer not found." };

  // 1. Customer deactivated
  if (corpCustomer.isActive === false) {
    return { blocked: true, reason: `Corporate customer account is inactive. Contact admin to reactivate.` };
  }

  // 2. Credit limit exceeded
  const creditLimit = Number(corpCustomer.creditLimit || 0);
  if (creditLimit > 0) {
    const outstanding = getCorporateCustomerOutstandingBalance(corporateCustomerId);
    if (outstanding >= creditLimit) {
      return { blocked: true, reason: `Credit limit exceeded. Limit: R ${creditLimit.toFixed(2)}, Outstanding: R ${outstanding.toFixed(2)}. Super admin PIN required.` };
    }
  }

  // 3. COD: unpaid invoices older than 2 days
  const paymentTerms = corpCustomer.paymentTerms || "30_days";
  if (paymentTerms === "cod") {
    const twoDaysAgo = new Date(Date.now() - 2 * 86400000);
    const poIds = purchaseOrders
      .filter((po) => po.corporateCustomerId == corporateCustomerId)
      .map((po) => po.id);
    const unpaidCODInvoices = invoices.filter((inv) => {
      if (inv.purchaseOrderId == null || !poIds.includes(inv.purchaseOrderId)) return false;
      if (inv.status === "cancelled") return false;
      if ((inv.balanceDue || 0) <= 0.01) return false;
      const invDate = new Date(inv.invoiceDate || inv.createdAt);
      return invDate < twoDaysAgo;
    });
    if (unpaidCODInvoices.length > 0) {
      const totalUnpaid = unpaidCODInvoices.reduce((s, inv) => s + (inv.balanceDue || 0), 0);
      return { blocked: true, reason: `COD account has unpaid invoices older than 2 days (R ${totalUnpaid.toFixed(2)}). Settle in full before placing new orders. Super admin PIN required.` };
    }
  }

  return { blocked: false };
}

function repairOrders() {
  // Stub: generate invoices for orders that don't have one yet
  const generated: string[] = [];
  for (const order of orders) {
    if (!order.invoiceNumber) {
      const inv = generateInvoiceForOrder(order.id);
      if (inv) generated.push(inv.invoiceNumber);
    }
  }
  return generated;
}

/** Return customers deduplicated by customerCode (primary) or id (fallback).
 *  Call this from list/search so the UI never shows duplicates even after
 *  Firebase sync injects duplicates between page reloads. */
function getDedupedCustomers(): any[] {
  const map = new Map<string, any>();
  for (const c of customers) {
    if (!c) continue;
    const key = (c.customerCode || "").toString().trim().toLowerCase() || String(c.id);
    if (!key || key === "undefined" || key === "null") continue;
    const existing = map.get(key);
    if (!existing || isMoreRecent(c, existing)) {
      map.set(key, c);
    }
  }
  return Array.from(map.values());
}

/** Return invoices deduplicated by normalized invoiceNumber, keep most recent.
 *  Mirrors the logic in deduplicateAll() for read-time safety. */
function getDedupedInvoices(): any[] {
  const map = new Map<string, any>();
  for (const inv of invoices) {
    if (!inv) continue;
    const key = String(inv.invoiceNumber || inv.id || "").trim().toLowerCase();
    if (!key || key === "undefined" || key === "null") continue;
    const existing = map.get(key);
    if (!existing || isMoreRecent(inv, existing)) {
      map.set(key, inv);
    }
  }
  return Array.from(map.values());
}

/** Return orders deduplicated by normalized orderNumber, keep most recent.
 *  Mirrors the logic in deduplicateAll() for read-time safety. */
function getDedupedOrders(): any[] {
  const map = new Map<string, any>();
  for (const o of orders) {
    if (!o) continue;
    const key = String(o.orderNumber || o.id || "").trim().toLowerCase();
    if (!key || key === "undefined" || key === "null") continue;
    const existing = map.get(key);
    if (!existing || isMoreRecent(o, existing)) {
      map.set(key, o);
    }
  }
  return Array.from(map.values());
}

const dataService = {
  auth: {
    me: () => {
      const demoStr = localStorage.getItem("demo_user");
      return demoStr ? JSON.parse(demoStr) : null;
    },
  },

  stock: {
    list: () => products,
    search: ({ query }: { query: string }) => searchItems(products, query),
    getById: (id: number) => products.find((p) => p && p.id == id) || null,
    getCategories: () => [...new Set(products.filter((p) => p && typeof p === "object").map((p) => p.category).filter(Boolean))].sort(),
    getStats: () => ({
      totalProducts: products.filter((p) => p && typeof p === "object").length,
      totalRetailValue: products.filter((p) => p && typeof p === "object").reduce((sum, p) => sum + Number(p.retailPrice || 0) * (p.quantity || 0), 0),
      lowStock: products.filter((p) => p && typeof p === "object" && p.status === "low_stock").length,
      outOfStock: products.filter((p) => p && typeof p === "object" && p.status === "out_of_stock").length,
    }),
    create: (data: any) => {
      const newItem = { ...data, id: Date.now(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      products.push(newItem);
      saveItem("sgf_products", products);
      logAudit("CREATE", "stock", newItem.id, `Stock item created: ${newItem.productName || newItem.productCode || "Unnamed"}`);
      return newItem;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = products.findIndex((p) => p && p.id == id);
      if (idx >= 0) { 
        const oldProd = products[idx];
        products[idx] = { ...products[idx], ...data, updatedAt: new Date().toISOString() }; 
        saveItem("sgf_products", products); 
        logAudit("UPDATE", "stock", id, `Stock item updated: ${oldProd.productName || oldProd.productCode || "Unnamed"}`);
        return products[idx]; 
      }
      return null;
    },
    delete: (id: number) => {
      const prod = products.find((p) => p && p.id == id);
      products = products.filter((p) => p && p.id != id);
      saveItem("sgf_products", products);
      logAudit("DELETE", "stock", id, `Stock item deleted: ${prod?.productName || prod?.productCode || "Unnamed"}`);
      return { success: true };
    },
    bulkCreate: (input: any[] | { items: any[]; uploadBatch?: string }) => {
      const items = Array.isArray(input) ? input : input.items;
      const uploadBatch = Array.isArray(input) ? undefined : input.uploadBatch;
      const created = [];
      const updated = [];
      const incomingNames = new Set(
        items.map((inc: any) => (inc.productName || "").toLowerCase().trim())
      );

      for (let i = 0; i < items.length; i++) {
        const incoming = items[i];
        // Check if product already exists by productName (case-insensitive)
        // productCode can differ between uploads, but productName is the reliable identifier
        // NO fallback attribute matching — this was causing different products to merge together
        const existingIdx = products.findIndex(
          (p) => p && (p.productName || "").toLowerCase().trim() === (incoming.productName || "").toLowerCase().trim()
        );
        if (existingIdx >= 0) {
          // Update existing product: new SOH, update prices if provided, keep id
          const existing = products[existingIdx];
          // PRICE PROTECTION: never overwrite an existing price with 0/empty from a bulk upload.
          // Uploads that lack price columns parse prices as 0 — treat those as "not provided".
          const safePrice = (incomingVal: any, existingVal: any) =>
            Number(incomingVal) > 0 ? incomingVal : existingVal;
          products[existingIdx] = {
            ...existing,
            quantity: incoming.quantity !== undefined ? incoming.quantity : existing.quantity,
            corporatePrice: safePrice(incoming.corporatePrice, existing.corporatePrice),
            bulkPrice: safePrice(incoming.bulkPrice, existing.bulkPrice),
            wholesalePrice: safePrice(incoming.wholesalePrice, existing.wholesalePrice),
            retailPrice: safePrice(incoming.retailPrice, existing.retailPrice),
            // Update optional fields if provided
            ...(incoming.strands !== undefined && { strands: incoming.strands }),
            ...(incoming.size !== undefined && { size: incoming.size }),
            ...(incoming.grade !== undefined && { grade: incoming.grade }),
            ...(incoming.color !== undefined && { color: incoming.color }),
            ...(incoming.species !== undefined && { species: incoming.species }),
            ...(incoming.category !== undefined && { category: incoming.category }),
            ...(incoming.productName !== undefined && { productName: incoming.productName }),
            updatedAt: new Date().toISOString(),
            // Tag with upload batch so we can identify orphans later
            ...(uploadBatch && { _uploadBatch: uploadBatch }),
            // Recalculate status based on new quantity
            // Use ?? (nullish coalescing) so quantity 0 is treated as 0, not as falsy
            status: (incoming.quantity ?? existing.quantity) === 0
              ? "out_of_stock"
              : (incoming.quantity ?? existing.quantity) < 20
                ? "low_stock"
                : "in_stock",
          };
          updated.push(products[existingIdx]);
        } else {
          // New product - create with new id
          const newItem: any = {
            ...incoming,
            id: Date.now() + i,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            status: (incoming.quantity ?? 0) === 0
              ? "out_of_stock"
              : (incoming.quantity ?? 0) < 20
                ? "low_stock"
                : "in_stock",
          };
          if (uploadBatch) newItem._uploadBatch = uploadBatch;
          products.push(newItem);
          created.push(newItem);
        }
      }

      // Identify orphans: products that were in a PREVIOUS upload but are NOT in this Excel.
      // Manually-added products have NO _uploadBatch — they are never orphans.
      const orphans = products.filter(
        (p) =>
          p._uploadBatch &&
          p._uploadBatch !== uploadBatch &&
          !incomingNames.has((p.productName || "").toLowerCase().trim())
      );

      saveItem("sgf_products", products);
      logAudit("BULK_UPLOAD", "stock", 0, `Bulk stock upload: ${created.length} created, ${updated.length} updated`);
      return { created: created.length, updated: updated.length, orphans };
    },

    getOrphans: ({ uploadBatch, names }: { uploadBatch?: string; names?: string[] }) => {
      const nameSet = names
        ? new Set(names.map((n) => (n || "").toLowerCase().trim()))
        : new Set();
      const orphans = products.filter(
        (p) =>
          p._uploadBatch &&
          p._uploadBatch !== uploadBatch &&
          !nameSet.has((p.productName || "").toLowerCase().trim())
      );
      return { orphans, count: orphans.length };
    },

    deleteOrphans: ({ ids }: { ids: number[] }) => {
      let removed = 0;
      for (const id of ids) {
        const idx = products.findIndex((p) => p.id === id);
        if (idx >= 0) {
          products.splice(idx, 1);
          removed++;
        }
      }
      if (removed > 0) {
        saveItem("sgf_products", products);
        logAudit("DELETE_ORPHANS", "stock", 0, `Deleted ${removed} orphaned products`);
      }
      return { success: true, removed };
    },

    /** Daily Invoiced Stock Report — shows what stock was invoiced on a given date */
    getDailyInvoicedStock: ({ from, to }: { from?: string; to?: string }) => {
      const fromDate = from || new Date().toISOString().slice(0, 10);
      const toDate = to || fromDate;
      const fromTs = new Date(fromDate + "T00:00:00").getTime();
      const toTs = new Date(toDate + "T23:59:59").getTime();

      const results: any[] = [];

      for (const inv of invoices) {
        const invTs = new Date(inv.createdAt || inv.invoiceDate).getTime();
        if (invTs < fromTs || invTs > toTs) continue;

        const order = orders.find((o) => o.id == inv.orderId);
        if (!order) continue;

        const customer = customers.find((c) => c.id == inv.customerId || c.id == order.customerId);
        if (!customer) continue;

        const repName = customer.salesRepName || customer.salesRep || "";
        const priceTier = customer.priceTier || "retail";

        for (const item of inv.items || order.items || []) {
          const product = products.find((p) => p.id == item.stockItemId);
          const specialPrice = specialPrices.find(
            (sp: any) => sp.customerId == customer.id && sp.stockItemId == item.stockItemId
          );

          const unitPrice = Number(item.unitPrice || 0);
          const quantity = Number(item.quantity || 0);
          const lineTotal = Number(item.lineTotal || unitPrice * quantity);

          // Determine if special price was used
          let isSpecialPrice = false;
          let tierPrice = 0;
          if (product) {
            tierPrice = Number((product as any)[`${priceTier}Price`] || 0);
            if (specialPrice && Math.abs(specialPrice.specialPrice - unitPrice) < 0.01) {
              isSpecialPrice = true;
            }
          }

          results.push({
            invoiceNumber: inv.invoiceNumber,
            orderNumber: inv.orderNumber || order.orderNumber,
            invoiceDate: inv.invoiceDate || inv.createdAt,
            productName: item.description || item.productName || product?.name || "Unknown",
            productCode: product?.productCode || "",
            quantity,
            unitPrice,
            lineTotal,
            priceTier,
            isSpecialPrice,
            specialPriceAmount: specialPrice?.specialPrice || null,
            tierPrice: tierPrice || null,
            salesRep: repName,
            customerName: customer.name || "",
          });
        }
      }

      return {
        from: fromDate,
        to: toDate,
        generatedAt: new Date().toISOString(),
        totalLines: results.length,
        totalValue: Math.round(results.reduce((s, r) => s + r.lineTotal, 0) * 100) / 100,
        items: results.sort((a, b) => new Date(b.invoiceDate).getTime() - new Date(a.invoiceDate).getTime()),
      };
    },

    /** Stock Reconciliation — shows current SOH vs total ordered vs starting SOH.
     *  Helps verify that uploaded stock minus orders equals current stock. */
    reconcileStock: ({ from, to }: { from?: string; to?: string } = {}) => {
      const fromDate = from || new Date().toISOString().slice(0, 10);
      const toDate = to || fromDate;
      const fromTs = new Date(fromDate + "T00:00:00").getTime();
      const toTs = new Date(toDate + "T23:59:59").getTime();

      const results: any[] = [];

      for (const product of products) {
        // Count total quantity ordered for this product in the date range
        let totalOrdered = 0;
        const orderDetails: any[] = [];

        for (const order of orders) {
          const orderTs = new Date(order.createdAt || order.orderDate).getTime();
          if (orderTs < fromTs || orderTs > toTs) continue;
          if (order.status === "cancelled") continue;

          for (const item of (order.items || [])) {
            if (item.stockItemId == product.id) {
              totalOrdered += Number(item.quantity || 0);
              orderDetails.push({
                orderNumber: order.orderNumber,
                customer: order.customerName || (order.customer?.name) || "Unknown",
                quantity: item.quantity,
                orderDate: order.createdAt,
              });
            }
          }
        }

        // Only include products that had orders OR have current stock
        if (totalOrdered > 0 || (product.quantity || 0) > 0) {
          results.push({
            productId: product.id,
            productCode: product.productCode || "",
            productName: product.productName || "",
            category: product.category || "",
            currentStock: product.quantity || 0,
            totalOrdered,
            startingStock: (product.quantity || 0) + totalOrdered,
            unit: product.unit || "",
            status: product.status || "unknown",
            orderDetails: orderDetails.sort((a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime()),
          });
        }
      }

      return {
        from: fromDate,
        to: toDate,
        generatedAt: new Date().toISOString(),
        totalProducts: results.length,
        totalCurrentStock: results.reduce((s, r) => s + r.currentStock, 0),
        totalOrdered: results.reduce((s, r) => s + r.totalOrdered, 0),
        items: results.sort((a, b) => b.totalOrdered - a.totalOrdered),
      };
    },
  },

  customer: {
    list: () => getDedupedCustomers(),
    search: ({ query }: { query: string }) => searchItems(getDedupedCustomers(), query),
    getById: (id: number) => customers.find((c) => c.id == id) || null,
    create: (data: any) => {
      const normName = (data.name || "").toString().trim().replace(/\s+/g, " ").toLowerCase();
      const incomingCode = (data.customerCode || "").toString().trim().toLowerCase();
      // Prevent duplicate: only update if BOTH name AND customerCode match (or both codes empty)
      const existingIdx = customers.findIndex((c) => {
        const nameMatch = (c.name || "").toString().trim().replace(/\s+/g, " ").toLowerCase() === normName;
        const existingCode = (c.customerCode || "").toString().trim().toLowerCase();
        const codeMatch = incomingCode && existingCode ? incomingCode === existingCode : true;
        return nameMatch && codeMatch;
      });
      if (existingIdx >= 0) {
        // Update existing customer instead of creating duplicate
        const existing = customers[existingIdx];
        customers[existingIdx] = {
          ...existing,
          ...data,
          id: existing.id, // keep original id
          customerCode: data.customerCode || existing.customerCode,
          updatedAt: new Date().toISOString(),
        };
        saveItem("sgf_customers", customers);
        logAudit("UPDATE", "customer", existing.id, `Updated existing customer (duplicate prevented): ${existing.name}`, data.salesRepName);
        return customers[existingIdx];
      }
      const newItem = {
        ...data,
        id: Date.now(),
        customerCode: (data.customerCode && data.customerCode !== "AUTO") ? data.customerCode : generateNextCustomerCode(),
        isActive: data.isActive !== undefined ? data.isActive : true,
        creditLimit: data.creditLimit !== undefined ? Number(data.creditLimit) : 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      customers.push(newItem);
      saveItem("sgf_customers", customers);
      logAudit("CREATE", "customer", newItem.id, `Created customer: ${newItem.name} (${newItem.customerCode})`, data.salesRepName);
      return newItem;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = customers.findIndex((c) => c.id == id);
      if (idx >= 0) {
        const oldCust = { ...customers[idx] };
        customers[idx] = { ...customers[idx], ...data, updatedAt: new Date().toISOString() };
        saveItem("sgf_customers", customers);
        if (data.physicalAddress && data.physicalAddress !== oldCust.physicalAddress) {
          logAudit("UPDATE_ADDRESS", "customer", id, `Address changed from "${oldCust.physicalAddress}" to "${data.physicalAddress}"`, data.salesRepName || oldCust.salesRepName);
        }
        return customers[idx];
      }
      return null;
    },
    delete: ({ id }: { id: number }) => {
      const cust = customers.find((c) => c.id == id);
      if (cust) {
        logAudit("DELETE", "customer", id, `Deleted customer: ${cust.name} (${cust.customerCode}) \u2014 Sales Rep: ${cust.salesRepName || "Unassigned"}`);
      }
      customers = customers.filter((c) => c.id != id);
      saveItem("sgf_customers", customers);
      return { success: true };
    },
    getStats: () => {
      const now = new Date();
      const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
      return {
        total: customers.length,
        active: customers.filter((c) => c.isActive !== false).length,
        inactive: customers.filter((c) => c.isActive === false).length,
        thisMonth: customers.filter((c) => new Date(c.createdAt || 0).getTime() >= thisMonthStart).length,
      };
    },
    getSalesReps: () => {
      // Use ONLY the sales reps list (single source of truth).
      // Previously this merged users + legacy + customer names, which caused
      // stale deleted rep names to persist in the dropdown from customer records.
      const reps = getCurrentSalesReps();
      const allReps = reps
        .filter((r: any) => r.isActive !== false)
        .map((r: any) => r.name)
        .sort((a: string, b: string) => a.localeCompare(b));
      return Array.from(new Set(allReps));
    },
    bulkUpload: (items: any[]) => {
      // Normalize name: trim, collapse multiple spaces, lowercase
      const normalize = (s: string) => (s || "").toString().trim().replace(/\s+/g, " ").toLowerCase();
      let created = 0;
      let updated = 0;
      for (const item of items) {
        const code = (item.customerCode || "").toString().trim();
        const name = (item.name || "").toString().trim();
        if (!name) continue;
        const normName = normalize(name);
        const incomingCode = code.toLowerCase();
        // Match ONLY if BOTH name AND customerCode match (prevents overwriting different customers with same name)
        const existingIdx = customers.findIndex((c) => {
          const nameMatch = normalize(c.name) === normName;
          const existingCode = (c.customerCode || "").toString().trim().toLowerCase();
          const codeMatch = incomingCode && existingCode ? incomingCode === existingCode : true;
          return nameMatch && codeMatch;
        });
        if (existingIdx >= 0) {
          // Update existing — same id, orders/invoices unaffected
          const existing = customers[existingIdx];
          customers[existingIdx] = {
            ...existing,
            name: name || existing.name,
            customerCode: code || existing.customerCode,
            businessName: item.businessName !== undefined ? item.businessName : existing.businessName,
            contactPerson: item.contactPerson !== undefined ? item.contactPerson : existing.contactPerson,
            phone: item.phone !== undefined ? item.phone : existing.phone,
            email: item.email !== undefined ? item.email : existing.email,
            physicalAddress: item.physicalAddress !== undefined ? item.physicalAddress : existing.physicalAddress,
            city: item.city !== undefined ? item.city : existing.city,
            province: item.province !== undefined ? item.province : existing.province,
            postalCode: item.postalCode !== undefined ? item.postalCode : existing.postalCode,
            paymentTerms: item.paymentTerms || existing.paymentTerms || "cod",
            priceTier: item.priceTier || existing.priceTier || "wholesale",
            salesRepName: item.salesRepName !== undefined ? item.salesRepName : existing.salesRepName,
            vatNumber: item.vatNumber !== undefined ? item.vatNumber : existing.vatNumber,
            notes: item.notes !== undefined ? item.notes : existing.notes,
            isActive: "active",
            updatedAt: new Date().toISOString(),
          };
          updated++;
        } else {
          // New customer
          customers.push({
            ...item,
            id: Date.now() + Math.random(),
            customerCode: code || generateNextCustomerCode(),
            isActive: "active",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
          created++;
        }
      }
      saveItem("sgf_customers", customers);
      return { success: true, created, updated, total: customers.length };
    },
    // Find customers who haven't placed an order in the last X days (default 10)
    getCustomersNeedingFollowUp: (days: number = 10) => {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - days);
      const cutoffMs = cutoff.getTime();
      return customers
        .filter((c) => c.isActive !== false)
        .map((c) => {
          // Find most recent order for this customer
          const custOrders = orders
            .filter((o) => o.customerId == c.id)
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
          const lastOrder = custOrders[0] || null;
          const lastOrderDate = lastOrder ? new Date(lastOrder.createdAt).getTime() : 0;
          const daysSinceLastOrder = lastOrderDate
            ? Math.floor((Date.now() - lastOrderDate) / 86400000)
            : 999;
          // Also count total orders
          const totalOrders = custOrders.length;
          return {
            ...c,
            lastOrder,
            lastOrderDate: lastOrder?.createdAt || null,
            daysSinceLastOrder,
            totalOrders,
            needsFollowUp: !lastOrder || lastOrderDate < cutoffMs,
          };
        })
        .filter((c) => c.needsFollowUp)
        .sort((a, b) => b.daysSinceLastOrder - a.daysSinceLastOrder);
    },
  },

  order: {
    list: () => getDedupedOrders()
      .map((o) => {
        const customer = customers.find((c) => c.id == o.customerId);
        return { ...o, customer: customer || null };
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    getById: (id: number) => {
      const order = orders.find((o) => o.id == id);
      if (!order) return null;
      const customer = customers.find((c) => c.id == order.customerId);
      return { ...order, customer: customer || null };
    },
    create: (data: any) => {
      const isSample = data.orderType === "sample";
      const isQuote = data.orderType === "quote";
      
      // STOCK VALIDATION: Check availability before creating order (skip for quotes)
      const requestedItems = data.items || [];
      if (!isQuote) {
        for (const item of requestedItems) {
          const product = products.find((p) => p.id == item.stockItemId);
          if (!product) continue;
          // product.quantity already has all non-cancelled orders deducted at creation time.
          // It IS the live available stock — do NOT subtract committed again.
          const available = Math.max(0, product.quantity || 0);
          const conversion = item.conversion || 1;
          const requestedQty = (isSample ? 1 : (item.quantity || 0)) * conversion;
          if (requestedQty > available) {
            throw new Error(`Insufficient stock for ${product.productName}. Available: ${available}, Requested: ${requestedQty}`);
          }
        }
      }

      // CUSTOMER CHECK: validate active status, credit limit, and COD overdue rules
      if (!isQuote) {
        const check = checkCustomerCanOrder(
          data.customerId,
          data.paymentTerms || "cod",
          data.superAdminOverride === true
        );
        if (check.blocked) {
          throw new Error(check.reason);
        }
      }
      
      // Generate unique order number: date + HHMM + ms-based 4-digit suffix
      const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const now = new Date();
      const hhmm = String(now.getHours()).padStart(2, "0") + String(now.getMinutes()).padStart(2, "0");
      const msCounter = String(Date.now() % 10000).padStart(4, "0");
      const prefix = isSample ? "SMP" : isQuote ? "QTE" : "ORD";
      const orderNumber = `${prefix}-${dateStr}-${hhmm}${msCounter}`;
      
      const items = (data.items || []).map((item: any) => {
        const product = products.find((p) => p.id == item.stockItemId);
        const conversion = item.conversion || 1;
        const basePrice = getEffectivePrice(item.stockItemId, isSample ? "corporate" : data.priceTier, data.customerId, isSample);
        const unitPrice = isSample ? basePrice : (item.unitPrice && item.unitPrice > 0 ? item.unitPrice : basePrice * conversion);
        return {
          ...item,
          productCode: product?.productCode || "",
          productName: product?.productName || "Unknown",
          lineTotal: unitPrice * item.quantity,
          unitPrice,
          unit: item.unit || "each",
          conversion,
          unitLabel: item.unitLabel || (conversion === 1 ? "Each" : `${conversion} units`),
        };
      });
      
      const subtotal = isSample ? 0 : items.reduce((sum: number, item: any) => sum + item.lineTotal, 0);
      const customerForVat = customers.find((c) => c.id == data.customerId);
      const vatRate = isSample ? 0 : (customerForVat?.vatExempt ? 0 : 0.15);
      const vatAmount = isSample ? 0 : subtotal * vatRate;
      const total = isSample ? 0 : subtotal + vatAmount;
      
      // ZERO AMOUNT VALIDATION: Reject orders with R0 total (skip for samples/quotes)
      if (!isSample && !isQuote && total <= 0) {
        throw new Error("Order total is R0.00. Please enter a valid unit price for each item before placing the order.");
      }

      // BELOW-CORPORATE PRICE VALIDATION: Reject if any custom unit price is below corporate floor
      // Skip for samples and quotes. Admin can override with data.adminApproved === true.
      if (!isSample && !isQuote) {
        const belowCorporateItems: string[] = [];
        for (const item of items) {
          const product = products.find((p) => p.id == item.stockItemId);
          if (!product) continue;
          // Only check items where a custom price was explicitly entered
          const customPrice = (data.items || []).find((it: any) => it.stockItemId == item.stockItemId)?.unitPrice;
          if (customPrice && customPrice > 0) {
            const conversion = item.conversion || 1;
            const corporateFloor = Number(product.corporatePrice || 0) * conversion;
            // Allow 1% tolerance for rounding
            if (customPrice < corporateFloor * 0.99) {
              belowCorporateItems.push(`${product.productName} (R${customPrice.toFixed(2)} < floor R${corporateFloor.toFixed(2)})`);
            }
          }
        }
        if (belowCorporateItems.length > 0 && data.adminApproved !== true) {
          throw new Error(
            `BELOW CORPORATE PRICE: The following items are priced below the corporate floor:\n${belowCorporateItems.join("\n")}\n\nSuper admin approval required to place this order.`
          );
        }
      }
      
      const customerRecord = customers.find((c) => c.id == data.customerId);
      const newOrder = {
        ...data,
        id: Date.now(),
        orderNumber,
        customerName: customerRecord?.name || "",
        status: isQuote ? "draft" : "pending",
        items,
        subtotal,
        vatAmount,
        total,
        totalAmount: total,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      orders.push(newOrder);

      logAudit("CREATE", "order", newOrder.id, `${isQuote ? "Quote" : isSample ? "Sample" : "Order"} ${orderNumber} created for customer #${data.customerId}, ${items.length} items, total R${total.toFixed(2)}`);

      // DEDUCT STOCK for each item (skip for quotes — stock is only committed when converted to order)
      if (!isQuote) {
        for (const item of items) {
          const prodIdx = products.findIndex((p) => p.id == item.stockItemId);
          if (prodIdx >= 0) {
            const conversion = item.conversion || 1;
            const deductQty = item.quantity * conversion;
            const newQty = Math.max(0, (products[prodIdx].quantity || 0) - deductQty);
            products[prodIdx].quantity = newQty;
            products[prodIdx].status = newQty === 0 ? "out_of_stock" : newQty < 20 ? "low_stock" : "in_stock";
          }
        }
        saveItem("sgf_products", products);
      }
      saveItem("sgf_orders", orders);

      if (isSample) {
        // Sample: create follow-up and zero-value invoice
        const followUpDate = new Date();
        followUpDate.setDate(followUpDate.getDate() + 4);
        const followUp = {
          id: Date.now() + Math.random(),
          orderId: newOrder.id,
          customerId: data.customerId,
          orderNumber,
          followUpDate: followUpDate.toISOString(),
          status: "pending",
          reason: null,
          expectedOrderDate: null,
          salesRepName: data.salesRepName || "",
          actionType: null,
          title: null,
          scheduledAppointmentId: null,
          createdAt: new Date().toISOString(),
        };
        followUps.push(followUp);
        saveItem("sgf_followUps", followUps);
      }

      // NOTE: Invoices are NO LONGER auto-generated on order creation.

      return newOrder;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = orders.findIndex((o) => o.id == id);
      if (idx >= 0) {
        const oldOrder = orders[idx];
        const isQuote = oldOrder.orderType === "quote";
        const isSample = data.orderType === "sample" || oldOrder.orderType === "sample";
        
        // GUARD: Prevent changing a quote's orderType via edit — must use convertQuoteToOrder
        if (isQuote && data.orderType && data.orderType !== "quote") {
          throw new Error("Quotes cannot be changed to orders by editing. Please use the 'Convert to Order' button instead.");
        }
        
        // RESTORE old stock first (skip for quotes — they never deducted stock)
        if (!isQuote) {
          for (const item of (oldOrder.items || [])) {
            const prodIdx = products.findIndex((p) => p.id == item.stockItemId);
            if (prodIdx >= 0) {
              const conversion = item.conversion || 1;
              const restoreQty = item.quantity * conversion;
              const newQty = (products[prodIdx].quantity || 0) + restoreQty;
              products[prodIdx].quantity = newQty;
              products[prodIdx].status = newQty === 0 ? "out_of_stock" : newQty < 20 ? "low_stock" : "in_stock";
            }
          }
        }
        
        // Apply new items with fresh calculations
        const items = (data.items || []).map((item: any) => {
          const product = products.find((p) => p.id == item.stockItemId);
          const conversion = item.conversion || 1;
          const basePrice = getEffectivePrice(item.stockItemId, isSample ? "corporate" : data.priceTier, data.customerId, isSample);
          const unitPrice = isSample ? basePrice : (item.unitPrice && item.unitPrice > 0 ? item.unitPrice : basePrice * conversion);
          return { ...item, productCode: product?.productCode || "", productName: product?.productName || "Unknown", lineTotal: unitPrice * item.quantity, unitPrice, unit: item.unit || "each", conversion, unitLabel: item.unitLabel || "Each" };
        });
        const subtotal = isSample ? 0 : items.reduce((sum: number, item: any) => sum + item.lineTotal, 0);
        const customerForVat = customers.find((c) => c.id == data.customerId) || customers.find((c) => c.id == oldOrder.customerId);
        const vatRate = isSample ? 0 : (customerForVat?.vatExempt ? 0 : 0.15);
        const vatAmount = isSample ? 0 : subtotal * vatRate;
        const total = isSample ? 0 : subtotal + vatAmount;
        
        // DEDUCT new stock (skip for quotes)
        if (!isQuote) {
          for (const item of items) {
            const prodIdx = products.findIndex((p) => p.id == item.stockItemId);
            if (prodIdx >= 0) {
              const conversion = item.conversion || 1;
              const deductQty = item.quantity * conversion;
              const newQty = Math.max(0, (products[prodIdx].quantity || 0) - deductQty);
              products[prodIdx].quantity = newQty;
              products[prodIdx].status = newQty === 0 ? "out_of_stock" : newQty < 20 ? "low_stock" : "in_stock";
            }
          }
          saveItem("sgf_products", products);
        }
        
        orders[idx] = { ...oldOrder, ...data, items, subtotal, vatAmount, total, totalAmount: total, updatedAt: new Date().toISOString() };
        saveItem("sgf_orders", orders);
        logAudit("UPDATE", "order", id, `Order ${oldOrder.orderNumber} edited. New total: R${total.toFixed(2)}`);
        
        // Auto-update linked invoice with new order details (skip for quotes — they have no invoices)
        if (!isQuote) {
          updateInvoiceFromOrder(orders[idx]);
        }
        return orders[idx];
      }
      return null;
    },
    updateStatus: ({ id, status }: { id: number; status: string }) => {
      const idx = orders.findIndex((o) => o.id == id);
      if (idx >= 0) {
        const oldStatus = orders[idx].status;
        const order = orders[idx];
        const isQuote = order.orderType === "quote";
        
        // Quote status flow: draft → sent → accepted/rejected → converted
        order.status = status;
        order.updatedAt = new Date().toISOString();
        let cancelledInvoice: any | null = null;
        
        // RESTORE STOCK only when order is CANCELLED (not delivered).
        // Stock is deducted at order creation and stays deducted through the
        // entire lifecycle (pending → ready → delivered). Only cancelled orders
        // return stock to inventory. Skip for quotes — they never deducted stock.
        if (status === "cancelled" && oldStatus !== "cancelled" && oldStatus !== "delivered" && !isQuote) {
          for (const item of (order.items || [])) {
            const prodIdx = products.findIndex((p) => p.id == item.stockItemId);
            if (prodIdx >= 0) {
              const conversion = item.conversion || 1;
              const restoreQty = item.quantity * conversion;
              const newQty = (products[prodIdx].quantity || 0) + restoreQty;
              products[prodIdx].quantity = newQty;
              products[prodIdx].status = newQty === 0 ? "out_of_stock" : newQty < 20 ? "low_stock" : "in_stock";
            }
          }
          saveItem("sgf_products", products);
          // Also cancel the linked invoice if one exists
          cancelledInvoice = cancelInvoiceFromOrder(order.id);
        }
        // ACTIVATE INVOICE from draft to sent when order becomes ready or delivered
        // (only if invoice already exists — admin must generate it manually)
        if ((status === "ready" || status === "delivered") && !isQuote) {
          activateInvoiceFromOrder(order.id);
        }
        saveItem("sgf_orders", orders);
        logAudit("UPDATE", "order", id, `Order ${order.orderNumber} status changed from ${oldStatus} to ${status}`);
        return { order, cancelledInvoice };
      }
      return null;
    },
    getStats: () => ({
      total: orders.length,
      pending: orders.filter((o) => o.status === "pending").length,
      picking: orders.filter((o) => o.status === "picking").length,
      ready: orders.filter((o) => o.status === "ready").length,
      delivered: orders.filter((o) => o.status === "delivered").length,
      samples: orders.filter((o) => o.orderType === "sample").length,
      quotes: orders.filter((o) => o.orderType === "quote" && o.status !== "converted").length,
      totalValue: Math.round(orders.filter((o) => o.orderType !== "sample" && o.orderType !== "quote").reduce((sum, o) => sum + Number(o.total || 0), 0) * 100) / 100,
    }),
    /** Search for an order by exact orderNumber (case-insensitive).
     *  Returns full order with customer, or null if not found. */
    findByNumber: (orderNumber: string) => {
      const target = String(orderNumber || "").trim().toLowerCase();
      if (!target) return null;
      const order = orders.find((o) => String(o.orderNumber || "").toLowerCase() === target);
      if (!order) return null;
      const customer = customers.find((c) => c.id == order.customerId);
      return { ...order, customer: customer || null };
    },
    checkExistingSample: ({ customerId, stockItemId }: { customerId: number; stockItemId: number }) => {
      return { exists: hasExistingSample(customerId, stockItemId) };
    },
    /** Convert a quote to a real order. Deducts stock, creates follow-ups if needed,
     *  and marks the original quote as "converted". Returns the new order. */
    convertQuoteToOrder: (quoteId: number) => {
      const quote = orders.find((o) => o.id == quoteId && o.orderType === "quote");
      if (!quote) return { error: "Quote not found", order: null };
      if (quote.status === "converted") return { error: "Quote already converted", order: null };

      // Generate new order number with ORD- prefix
      const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const now = new Date();
      const hhmm = String(now.getHours()).padStart(2, "0") + String(now.getMinutes()).padStart(2, "0");
      const msCounter = String(Date.now() % 10000).padStart(4, "0");
      const orderNumber = `ORD-${dateStr}-${hhmm}${msCounter}`;

      const newOrder = {
        ...quote,
        id: Date.now(),
        orderNumber,
        orderType: "normal",
        status: "pending",
        quoteId: quote.id,
        quoteNumber: quote.orderNumber,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      orders.push(newOrder);

      // VALIDATE stock availability before converting (quotes never deducted stock)
      for (const item of (newOrder.items || [])) {
        const product = products.find((p) => p.id == item.stockItemId);
        if (!product) continue;
        const available = Math.max(0, product.quantity || 0);
        const conversion = item.conversion || 1;
        const requestedQty = (item.quantity || 0) * conversion;
        if (requestedQty > available) {
          // Rollback: remove the new order we just pushed
          orders.pop();
          throw new Error(`Insufficient stock for ${product.productName}. Available: ${available}, Requested: ${requestedQty}`);
        }
      }

      // DEDUCT STOCK for each item
      for (const item of (newOrder.items || [])) {
        const prodIdx = products.findIndex((p) => p.id == item.stockItemId);
        if (prodIdx >= 0) {
          const conversion = item.conversion || 1;
          const deductQty = item.quantity * conversion;
          const newQty = Math.max(0, (products[prodIdx].quantity || 0) - deductQty);
          products[prodIdx].quantity = newQty;
          products[prodIdx].status = newQty === 0 ? "out_of_stock" : newQty < 20 ? "low_stock" : "in_stock";
        }
      }
      saveItem("sgf_products", products);

      // Mark original quote as converted
      quote.status = "converted";
      quote.convertedOrderId = newOrder.id;
      quote.convertedOrderNumber = newOrder.orderNumber;
      quote.updatedAt = new Date().toISOString();
      saveItem("sgf_orders", orders);

      // GENERATE INVOICE for the new order (normal order process)
      const invoiceNumber = generateInvoiceForOrder(newOrder.id);
      if (invoiceNumber) {
        // Link invoice to the new order
        const inv = invoices.find((i) => i.orderId == newOrder.id);
        if (inv) {
          newOrder.invoiceId = inv.id;
          newOrder.invoiceNumber = inv.invoiceNumber;
          saveItem("sgf_orders", orders);
        }
    logAudit("CREATE", "invoice", newOrder.id, `Invoice ${invoiceNumber} generated for converted order ${orderNumber}`);
      }

      logAudit("CONVERT", "quote", quote.id, `Quote ${quote.orderNumber} converted to order ${orderNumber}`);

      return { error: null, order: newOrder };
    },
    /** Create a new order from an existing invoice that has no linked order.
     *  This fixes the case where an invoice exists but its order was lost. */
    createFromInvoice: (invoiceId: number) => {
      const inv = invoices.find((i) => i.id == invoiceId);
      if (!inv) return null;
      // Check if order already exists
      const existingOrder = orders.find((o) => o.id == inv.orderId);
      if (existingOrder) return { error: "Order already exists", order: existingOrder };

      // If invoice has a PO number, try to use it as the order number (with uniqueness check)
      let orderNumber: string;
      const poNumber = (inv as any).poNumber;
      if (poNumber) {
        const duplicate = orders.find((o) => o.orderNumber === poNumber);
        if (!duplicate) {
          orderNumber = poNumber;
        } else {
          // PO number already used as an order number — fall back to ORD-xxx
          const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
          const now = new Date();
          const hhmm = String(now.getHours()).padStart(2, "0") + String(now.getMinutes()).padStart(2, "0");
          const msCounter = String(Date.now() % 10000).padStart(4, "0");
          orderNumber = `ORD-${dateStr}-${hhmm}${msCounter}`;
        }
      } else {
        const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
        const now = new Date();
        const hhmm = String(now.getHours()).padStart(2, "0") + String(now.getMinutes()).padStart(2, "0");
        const msCounter = String(Date.now() % 10000).padStart(4, "0");
        orderNumber = `ORD-${dateStr}-${hhmm}${msCounter}`;
      }

      const newOrder = {
        id: Date.now(),
        orderNumber,
        customerId: inv.customerId,
        customerName: inv.customer?.name || "",
        customer: inv.customer || null,
        items: (inv.items || []).map((it: any) => ({
          stockItemId: it.stockItemId || 0,
          productCode: it.productCode || "",
          productName: it.productName || it.description || "",
          quantity: it.quantity || 1,
          unitPrice: it.unitPrice || 0,
          lineTotal: it.lineTotal || (it.unitPrice || 0) * (it.quantity || 1),
        })),
        subtotal: inv.subtotal || 0,
        vatAmount: inv.vatAmount || 0,
        total: inv.total || inv.totalAmount || 0,
        status: "delivered",
        orderType: "normal",
        paymentTerms: inv.paymentTerms || "cod",
        priceTier: "corporate",
        deliveryDate: inv.invoiceDate || new Date().toISOString(),
        deliveryAddress: inv.customer?.physicalAddress || "",
        notes: poNumber
          ? `Recreated from invoice ${inv.invoiceNumber} (linked to PO ${poNumber})`
          : `Recreated from invoice ${inv.invoiceNumber}`,
        salesRepName: inv.customer?.salesRepName || "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      orders.push(newOrder);
      saveItem("sgf_orders", orders);

      // Link the invoice to the new order
      inv.orderId = newOrder.id;
      inv.orderNumber = newOrder.orderNumber;
      inv.updatedAt = new Date().toISOString();
      saveItem("sgf_invoices", invoices);

      logAudit("CREATE", "order", newOrder.id, `Order ${orderNumber} recreated from invoice ${inv.invoiceNumber}`);
      return newOrder;
    },
    repairOrders: () => {
      let repaired = 0;
      for (const order of orders) {
        let needsSave = false;
        const isSample = order.orderType === "sample";
        const isQuote = order.orderType === "quote";

        // Repair items: ensure each item has lineTotal, productName, unitPrice
        if (Array.isArray(order.items)) {
          for (const item of order.items) {
            const qty = Number(item.quantity) || 0;
            const price = Number(item.unitPrice) || 0;
            const expectedLineTotal = price * qty;

            if (!item.lineTotal || Number.isNaN(item.lineTotal) || item.lineTotal === 0 && expectedLineTotal > 0) {
              item.lineTotal = expectedLineTotal;
              needsSave = true;
            }
            if (!item.productName || item.productName === "Unknown") {
              const product = products.find((p) => p.id == item.stockItemId);
              if (product?.productName) {
                item.productName = product.productName;
                item.productCode = product.productCode || "";
                needsSave = true;
              }
            }
            if (!item.unitPrice || Number.isNaN(item.unitPrice)) {
              const product = products.find((p) => p.id == item.stockItemId);
              if (product) {
                const tier = isSample ? "corporate" : (order.priceTier || "corporate");
                const conv = Number(item.conversion) || 1;
                const base = getEffectivePrice(item.stockItemId, tier, order.customerId || 0, isSample);
                item.unitPrice = base * conv;
                needsSave = true;
              }
            }
          }
        }

        // Recalculate order-level totals
        const items = order.items || [];
        const subtotal = isSample ? 0 : items.reduce((sum: number, item: any) => sum + (Number(item.lineTotal) || 0), 0);
        const orderCustomer = customers.find((c) => c.id == order.customerId);
        const vatRate = isSample ? 0 : (orderCustomer?.vatExempt ? 0 : 0.15);
        const vatAmount = isSample ? 0 : subtotal * vatRate;
        const total = isSample ? 0 : subtotal + vatAmount;

        if (Number.isNaN(order.subtotal) || order.subtotal === undefined || order.subtotal === null || order.subtotal !== subtotal) {
          order.subtotal = subtotal;
          needsSave = true;
        }
        if (Number.isNaN(order.vatAmount) || order.vatAmount === undefined || order.vatAmount === null || order.vatAmount !== vatAmount) {
          order.vatAmount = vatAmount;
          needsSave = true;
        }
        if (Number.isNaN(order.total) || order.total === undefined || order.total === null || order.total !== total) {
          order.total = total;
          order.totalAmount = total;
          needsSave = true;
        }

        if (needsSave) {
          repaired++;
          order.updatedAt = new Date().toISOString();
        }
      }
      if (repaired > 0) {
        saveItem("sgf_orders", orders);
      }
      return { repaired, total: orders.length };
    },
    delete: ({ id }: { id: number }) => {
      const ord = orders.find((o) => o.id == id);
      if (ord) {
        orders = orders.map((o) => o.id == id ? { ...o, status: "cancelled", updatedAt: new Date().toISOString() } : o);
        saveItem("sgf_orders", orders);
        logAudit("DELETE", "order", id, `Order cancelled: ${ord.invoiceNumber || ord.id}`);
      }
      return { success: true };
    },
    generateInvoice: (orderId: number) => generateInvoiceForOrder(orderId),
    generateMissingInvoices: () => repairOrders(),
  },

  invoice: {
    list: () => getDedupedInvoices()
      .map((inv) => {
        const customer = customers.find((c) => c.id == inv.customerId);
        // FALLBACK: if no customer found in loaded customer list, preserve
        // the invoice's own customer/customerName so PO-generated invoices
        // (which may reference a customerId not in the loaded customers array)
        // still show correctly in the UI.
        const fallbackCustomer = customer || inv.customer || { name: inv.customerName || "" };
        return {
          ...inv,
          customer: fallbackCustomer,
          subtotal: inv.subtotal ?? inv.totalAmount ?? 0,
          vatAmount: inv.vatAmount ?? (inv.totalAmount ?? 0) * 0.15 / 1.15,
          total: inv.total ?? inv.totalAmount ?? 0,
          balanceDue: inv.balanceDue ?? (inv.total ?? inv.totalAmount ?? 0) - (inv.amountPaid ?? 0),
          invoiceDate: inv.invoiceDate || inv.createdAt,
          dueDate: inv.dueDate || inv.createdAt,
          paymentTerms: inv.paymentTerms || "cod",
          deliveryNoteNumber: inv.deliveryNoteNumber || `DN-${inv.orderId}`,
        };
      })
      .sort((a, b) => new Date(b.invoiceDate || b.createdAt).getTime() - new Date(a.invoiceDate || a.createdAt).getTime()),
    getById: (id: number) => {
      const inv = invoices.find((i) => i.id == id);
      if (!inv) return null;
      const customer = customers.find((c) => c.id == inv.customerId);
      const fallbackCustomer = customer || inv.customer || { name: inv.customerName || "" };
      return { ...inv, customer: fallbackCustomer };
    },
    create: (data: any) => {
      const invoiceNumber = `INV-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${String(invoices.length + 1).padStart(4, "0")}`;
      const customer = customers.find((c) => c.id == data.customerId);
      const now = new Date().toISOString();
      const newInvoice = {
        ...data,
        id: Date.now(),
        invoiceNumber,
        status: "sent",
        invoiceDate: now,
        dueDate: now,
        customerName: customer?.name || "",
        customer: customer || null,
        subtotal: data.subtotal || 0,
        vatAmount: data.vatAmount || 0,
        total: data.total || data.subtotal || 0,
        totalAmount: data.total || data.subtotal || 0,
        balanceDue: data.total || data.subtotal || 0,
        amountPaid: 0,
        deliveryNoteNumber: `DN-MANUAL-${String(invoices.length + 1).padStart(4, "0")}`,
        createdAt: now,
        updatedAt: now,
      };
      invoices.push(newInvoice);
      saveItem("sgf_invoices", invoices);
      return newInvoice;
    },
    updateStatus: ({ id, status, amountPaid }: { id: number; status: string; amountPaid?: number }) => {
      const idx = invoices.findIndex((i) => i.id == id);
      if (idx >= 0) {
        invoices[idx].status = status;
        if (status === "cancelled") {
          invoices[idx].balanceDue = 0;
          invoices[idx].cancelledAt = invoices[idx].cancelledAt || new Date().toISOString();
          invoices[idx].cancellationReason = invoices[idx].cancellationReason || "Invoice cancelled";
        }
        invoices[idx].amountPaid = amountPaid || 0;
        saveItem("sgf_invoices", invoices);
        return invoices[idx];
      }
      return null;
    },
    cancelInvoiceFromOrder: (orderId: number) => {
      const idx = invoices.findIndex((inv) => inv.orderId == orderId);
      if (idx < 0) return null;
      const inv = invoices[idx];
      if (inv.status === "cancelled") return null;
      inv.status = "cancelled";
      inv.balanceDue = 0;
      inv.cancelledAt = new Date().toISOString();
      inv.cancellationReason = "Order cancelled";
      inv.updatedAt = new Date().toISOString();
      saveItem("sgf_invoices", invoices);
      return inv;
    },
    delete: (id: number) => {
      const idx = invoices.findIndex((i) => i.id == id);
      if (idx < 0) return null;
      const deleted = invoices[idx];
      // If this invoice is linked to an order, clear the order's invoice reference
      if (deleted.orderId) {
        const orderIdx = orders.findIndex((o) => o.id == deleted.orderId);
        if (orderIdx >= 0) {
          orders[orderIdx].invoiceId = undefined;
          orders[orderIdx].invoiceNumber = undefined;
          saveItem("sgf_orders", orders);
        }
      }
      invoices.splice(idx, 1);
      saveItem("sgf_invoices", invoices);
      logAudit("DELETE", "invoice", id, `Deleted invoice ${deleted.invoiceNumber}`);
      return deleted;
    },
    recordPayment: ({ invoiceId, amount, paymentMethod, paymentDate, referenceNumber, notes }: any) => {
      const idx = invoices.findIndex((i) => i.id == invoiceId);
      if (idx < 0) return null;
      const inv = invoices[idx];
      // Auto-activate draft invoices when payment is recorded
      if (inv.status === "draft") {
        inv.status = "sent";
      }
      const currentPaid = Number(inv.amountPaid || 0);
      const newPaid = currentPaid + amount;
      const total = Number(inv.total || inv.totalAmount || 0);
      inv.amountPaid = newPaid;
      const allocCredits = (inv.creditAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
      const lineCredits = (inv.creditedLines || []).reduce((sum: number, cl: any) => sum + (cl.creditAmount || 0), 0);
      const creditsApplied2 = allocCredits + lineCredits;
      inv.balanceDue = total - newPaid - creditsApplied2; // Allow negative = customer credit
      if (inv.balanceDue <= 0.01) {
        inv.status = "paid";
      } else if (newPaid > 0) {
        inv.status = "partially_paid";
      }
      // Store payment record
      if (!inv.payments) inv.payments = [];
      inv.payments.push({
        id: Date.now() + Math.random(),
        amount,
        paymentMethod: paymentMethod || "cash",
        paymentDate: paymentDate || new Date().toISOString(),
        referenceNumber: referenceNumber || "",
        notes: notes || "",
        createdAt: new Date().toISOString(),
      });
      // Add payment as a collection note
      collectionNotes.push({
        id: Date.now() + Math.random(),
        invoiceId,
        customerId: inv.customerId,
        type: "payment_received",
        notes: `Payment of R ${amount.toFixed(2)} via ${paymentMethod || "cash"}. Ref: ${referenceNumber || "N/A"}. ${notes || ""}`,
        contactMethod: paymentMethod || "cash",
        contactPerson: "",
        followUpDate: null,
        createdAt: paymentDate || new Date().toISOString(),
      });
      // Generate receipt for this payment
      const receiptNumber = getNextReceiptNumber();
      const receipt = {
        id: Date.now() + Math.random(),
        receiptNumber,
        invoiceId,
        invoiceNumber: inv.invoiceNumber,
        orderNumber: inv.orderNumber,
        customerId: inv.customerId,
        customerName: (customers.find((c) => c.id == inv.customerId) || {}).name || "",
        amount,
        paymentMethod: paymentMethod || "cash",
        paymentDate: paymentDate || new Date().toISOString(),
        referenceNumber: referenceNumber || "",
        notes: notes || "",
        totalInvoiceAmount: total,
        amountPaidBefore: currentPaid,
        balanceAfter: Math.max(0, total - newPaid - creditsApplied2),
        createdAt: new Date().toISOString(),
      };
      receipts.push(receipt);
      inv.updatedAt = new Date().toISOString();
      saveItem("sgf_receipts", receipts);
      saveItem("sgf_collectionNotes", collectionNotes);
      saveItem("sgf_invoices", invoices);
      logAudit("PAYMENT", "invoice", invoiceId, `Payment of R${amount.toFixed(2)} recorded on invoice ${inv.invoiceNumber}. Balance now R${inv.balanceDue.toFixed(2)}`);
      return { invoice: inv, receipt };
    },
    editPayment: ({ invoiceId, paymentId, amount, paymentMethod, paymentDate, referenceNumber, notes }: any) => {
      const invIdx = invoices.findIndex((i) => i.id == invoiceId);
      if (invIdx < 0) return null;
      const inv = invoices[invIdx];
      if (!inv.payments) return null;
      const payIdx = inv.payments.findIndex((p: any) => p.id == paymentId);
      if (payIdx < 0) return null;
      // Update the payment
      inv.payments[payIdx] = {
        ...inv.payments[payIdx],
        amount,
        paymentMethod: paymentMethod || inv.payments[payIdx].paymentMethod,
        paymentDate: paymentDate || inv.payments[payIdx].paymentDate,
        referenceNumber: referenceNumber ?? inv.payments[payIdx].referenceNumber,
        notes: notes ?? inv.payments[payIdx].notes,
      };
      // Recalculate totals
      const totalPaid = inv.payments.reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);
      const total = Number(inv.total || inv.totalAmount || 0);
      inv.amountPaid = totalPaid;
      const allocCredits2 = (inv.creditAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
      const lineCredits2 = (inv.creditedLines || []).reduce((sum: number, cl: any) => sum + (cl.creditAmount || 0), 0);
      const creditsApplied3 = allocCredits2 + lineCredits2;
      inv.balanceDue = total - totalPaid - creditsApplied3; // Allow negative = customer credit
      if (inv.balanceDue <= 0.01) {
        inv.status = "paid";
      } else if (totalPaid > 0) {
        inv.status = "partially_paid";
      } else {
        inv.status = inv.status === "draft" ? "draft" : "sent";
      }
      inv.updatedAt = new Date().toISOString();
      saveItem("sgf_invoices", invoices);
      logAudit("PAYMENT", "invoice", invoiceId, `Payment edited on invoice ${inv.invoiceNumber}. New balance: R${inv.balanceDue.toFixed(2)}`);
      return inv;
    },
    deletePayment: ({ invoiceId, paymentId }: { invoiceId: number; paymentId: number }) => {
      const invIdx = invoices.findIndex((i) => i.id == invoiceId);
      if (invIdx < 0) return null;
      const inv = invoices[invIdx];
      if (!inv.payments) return null;
      inv.payments = inv.payments.filter((p: any) => p.id !== paymentId);
      // Recalculate totals
      const totalPaid = inv.payments.reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);
      const total = Number(inv.total || inv.totalAmount || 0);
      inv.amountPaid = totalPaid;
      const allocCredits3 = (inv.creditAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
      const lineCredits3 = (inv.creditedLines || []).reduce((sum: number, cl: any) => sum + (cl.creditAmount || 0), 0);
      const creditsApplied4 = allocCredits3 + lineCredits3;
      inv.balanceDue = total - totalPaid - creditsApplied4; // Allow negative = customer credit
      if (inv.balanceDue <= 0.01) {
        inv.status = "paid";
      } else if (totalPaid > 0) {
        inv.status = "partially_paid";
      } else {
        inv.status = inv.status === "draft" ? "draft" : "sent";
      }
      inv.updatedAt = new Date().toISOString();
      saveItem("sgf_invoices", invoices);
      logAudit("PAYMENT", "invoice", invoiceId, `Payment deleted from invoice ${inv.invoiceNumber}. Balance now R${inv.balanceDue.toFixed(2)}`);
      return inv;
    },
    getReceipts: () => receipts.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    getReceiptsByInvoice: (invoiceId: number) => receipts.filter((r) => r.invoiceId == invoiceId).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    getReceiptsByCustomer: (customerId: number) => receipts.filter((r) => r.customerId == customerId).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    getReceiptById: (id: number) => receipts.find((r) => r.id == id) || null,
    deleteReceipt: (id: number) => {
      const idx = receipts.findIndex((r) => r.id == id);
      if (idx < 0) return { success: false };
      const deleted = receipts[idx];
      receipts.splice(idx, 1);
      saveItem("sgf_receipts", receipts);
      logAudit("DELETE", "receipt", id, `Deleted receipt ${deleted.receiptNumber}`);
      return { success: true, receipt: deleted };
    },

    // Credit note methods
    getCreditNotes: () => creditNotes.filter((cn) => !cn.voided).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    // Use loose equality (==) — Firebase may convert number IDs to strings
    getCreditNotesByInvoice: (invoiceId: number) => creditNotes.filter((cn) => cn.invoiceId == invoiceId && !cn.voided).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    getCreditNotesByCustomer: (customerId: number) => creditNotes.filter((cn) => cn.customerId == customerId && !cn.voided).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    getCustomerCreditBalance: (customerId: number) => {
      return creditNotes
        .filter((cn) => cn.customerId == customerId && !cn.voided)
        .reduce((sum: number, cn: any) => {
          const remaining = cn.remainingAmount !== undefined ? cn.remainingAmount : 0;
          return sum + remaining;
        }, 0);
    },
    createCreditNote: (data: any) => {
      // Calculate total credit from line items if provided
      let lineItems = data.lineItems || [];
      let creditTotal = data.amount || 0;

      // Calculate subtotal (excl VAT) and vatAmount from line items or amount
      let subtotal = 0;
      let vatAmount = 0;
      if (lineItems.length > 0) {
        subtotal = lineItems.reduce((sum: number, li: any) => sum + (li.creditAmount || 0), 0);
        vatAmount = Number((subtotal * 0.15).toFixed(2));
        // If UI didn't send amount, use subtotal + vat
        if (data.amount === undefined || data.amount === 0) {
          creditTotal = Number((subtotal + vatAmount).toFixed(2));
        } else {
          creditTotal = data.amount; // UI already calculated incl VAT
        }
      } else {
        // No line items — derive subtotal from total amount
        subtotal = Number((creditTotal / 1.15).toFixed(2));
        vatAmount = Number((creditTotal - subtotal).toFixed(2));
      }

      // Use max existing number + 1 (NOT count-based) — voided notes must NOT reuse numbers
      const existingNumbers = creditNotes
        .map((cn) => { const m = (cn.creditNoteNumber || "").match(/CN-(\d+)/); return m ? parseInt(m[1], 10) : 0; })
        .filter((n) => !isNaN(n) && n > 0);
      const nextNumber = existingNumbers.length > 0 ? Math.max(...existingNumbers) + 1 : 1;

      const creditNote = {
        id: Date.now() + Math.random(),
        creditNoteNumber: `CN-${String(nextNumber).padStart(3, "0")}`,
        customerId: data.customerId || 0,
        invoiceId: data.invoiceId || null,
        invoiceNumber: data.invoiceNumber || null,
        amount: creditTotal,
        subtotal,
        vatAmount,
        remainingAmount: creditTotal,
        allocations: [],
        lineItems,
        reason: data.reason || "",
        company: data.company || "",
        voided: false,
        createdAt: new Date().toISOString(),
      };
      // Prevent duplicate: check if an unvoided credit note already exists for this invoice with same amount
      const existingCN = creditNotes.find((cn) =>
        cn.invoiceId == data.invoiceId &&
        !cn.voided &&
        Math.abs((cn.amount || 0) - creditTotal) < 0.01
      );
      if (existingCN) {
        // Return existing credit note instead of creating a duplicate
        return { creditNote: existingCN, updatedInvoice: null, error: `Credit note ${existingCN.creditNoteNumber} already exists for this invoice` };
      }

      creditNotes.push(creditNote);
      saveItem("sgf_creditNotes", creditNotes);
      let updatedInvoice = null;

      // Helper: find and update invoice — credit note is created but NOT auto-applied
      // The credit sits as "available" for the customer to allocate later
      const findAndUpdateInvoice = (): any | null => {
        if (!data.invoiceId) return null;

        // Search 1: Current in-memory array (loose equality)
        let idx = invoices.findIndex((i) => i.id == data.invoiceId);

        // Search 2: By invoiceNumber
        if (idx < 0 && data.invoiceNumber) {
          idx = invoices.findIndex((i) => i.invoiceNumber === data.invoiceNumber);
        }

        // Search 3: By customerId + total
        if (idx < 0 && data.customerId) {
          idx = invoices.findIndex((i) =>
            i.customerId == data.customerId &&
            Math.abs((i.total || 0) - (data.invoiceTotal || i.total || 0)) < 0.01
          );
        }

        // Search 4: localStorage direct (in case array was replaced)
        if (idx < 0) {
          try {
            const raw = getStorageItem("sgf_invoices");
            if (raw) {
              const stored = JSON.parse(raw);
              if (Array.isArray(stored)) {
                const storedIdx = stored.findIndex((i: any) =>
                  i.id == data.invoiceId ||
                  (data.invoiceNumber && i.invoiceNumber === data.invoiceNumber)
                );
                if (storedIdx >= 0) {
                  invoices = stored;
                  idx = invoices.findIndex((i) => i.id == data.invoiceId);
                  if (idx < 0 && data.invoiceNumber) {
                    idx = invoices.findIndex((i) => i.invoiceNumber === data.invoiceNumber);
                  }
                }
              }
            }
          } catch { /* ignore */ }
        }

        if (idx < 0) return null;

        const inv = invoices[idx];
        // Credit note is linked to original invoice for REFERENCE only
        // Balance is NOT reduced here — user allocates credit manually
        if (!inv.creditNotes) inv.creditNotes = [];
        inv.creditNotes.push(creditNote.id);

        // Store credited line items on the invoice for display
        if (!inv.creditedLines) inv.creditedLines = [];
        for (const li of lineItems) {
          const alreadyExists = inv.creditedLines.some((cl: any) =>
            cl.creditNoteId == creditNote.id &&
            cl.productDescription === li.productDescription
          );
          if (!alreadyExists) {
            inv.creditedLines.push({
              creditNoteId: creditNote.id,
              creditNoteNumber: creditNote.creditNoteNumber,
              productDescription: li.productDescription,
              originalQty: li.originalQty,
              returnedQty: li.returnedQty,
              unitPrice: li.unitPrice,
              creditAmount: li.creditAmount,
              reason: data.reason,
              createdAt: creditNote.createdAt,
            });
          }
        }

        inv.updatedAt = new Date().toISOString();
        saveItem("sgf_invoices", invoices);
        return inv;
      };

      updatedInvoice = findAndUpdateInvoice();

      // REDUCE ORIGINAL INVOICE BALANCE: when a credit note is created from an
      // invoice, reduce that invoice's balance by the credit amount so the
      // customer owes less. The credit note keeps its FULL remainingAmount so
      // it can be allocated to OTHER invoices later.
      if (updatedInvoice && creditTotal > 0.01 && data.invoiceId) {
        const invIdx = invoices.findIndex((i) => i.id == data.invoiceId);
        if (invIdx >= 0) {
          const inv = invoices[invIdx];
          const currentBalance = typeof inv.balanceDue === "number" ? inv.balanceDue : (inv.total || 0);
          // Reduce invoice balance by full credit amount (allow negative = overpayment)
          const newBalance = currentBalance - creditTotal;
          // Record the credit allocation on the invoice so the load-time
          // repair (which recalculates balance from creditAllocations) sees it
          // and does not reset the balance back to the pre-credit amount.
          const existingAlloc = Array.isArray(inv.creditAllocations) ? inv.creditAllocations : [];
          invoices[invIdx] = {
            ...inv,
            balanceDue: newBalance,
            creditAllocations: [
              ...existingAlloc,
              {
                creditNoteId: creditNote.id,
                creditNoteNumber: creditNote.creditNoteNumber,
                amount: creditTotal,
                allocatedAt: new Date().toISOString(),
              },
            ],
            status: newBalance <= 0.01 ? "paid" : (inv.amountPaid > 0.01 ? "partially_paid" : "sent"),
            updatedAt: new Date().toISOString(),
          };
          updatedInvoice = invoices[invIdx];
          saveItem("sgf_invoices", invoices);
        }

        // ACCOUNTING PRINCIPLE: when the credit note is auto-applied to its
        // source invoice on creation, consume the credit — set remainingAmount
        // to 0 so it cannot be allocated again (prevents double-counting).
        const cnIdx2 = creditNotes.findIndex((cn) => cn.id === creditNote.id);
        if (cnIdx2 >= 0) {
          creditNotes[cnIdx2] = {
            ...creditNotes[cnIdx2],
            remainingAmount: 0,
            updatedAt: new Date().toISOString(),
          };
          saveItem("sgf_creditNotes", creditNotes);
        }
      }

      // Return stock to inventory for each credited line item
      if (lineItems.length > 0) {
        for (const li of lineItems) {
          if (li.stockItemId && li.returnedQty > 0) {
            const prodIdx = products.findIndex((p) => p.id == li.stockItemId);
            if (prodIdx >= 0) {
              const newQty = (products[prodIdx].quantity || 0) + li.returnedQty;
              products[prodIdx].quantity = newQty;
              products[prodIdx].status = newQty === 0 ? "out_of_stock" : newQty < 20 ? "low_stock" : "in_stock";
            }
          }
        }
        saveItem("sgf_products", products);
      }

      logAudit("CREATE", "creditNote", creditNote.id, `Credit note ${creditNote.creditNoteNumber} for R${creditTotal} invoice=${data.invoiceId} lines=${lineItems.length} found=${!!updatedInvoice}`);
      // Return the updated credit note from the array (with allocations), not the original local variable
      const finalCreditNote = creditNotes.find((cn) => cn.id == creditNote.id) || creditNote;
      return { creditNote: finalCreditNote, updatedInvoice };
    },
    allocateCredit: ({ creditNoteId, invoiceId, amount }: { creditNoteId: number; invoiceId: number; amount: number }) => {
      const cnIdx = creditNotes.findIndex((cn) => cn.id == creditNoteId);
      if (cnIdx < 0) return { success: false, error: "Credit note not found" };
      const cn = creditNotes[cnIdx];
      if (cn.voided) return { success: false, error: "Credit note is voided" };

      const remaining = cn.remainingAmount !== undefined ? cn.remainingAmount : 0;
      if (amount > remaining + 0.01) return { success: false, error: "Amount exceeds remaining credit" };

      const invIdx = invoices.findIndex((i) => i.id == invoiceId);
      if (invIdx < 0) return { success: false, error: "Invoice not found" };
      const inv = invoices[invIdx];

      const currentBalance = typeof inv.balanceDue === "number" ? inv.balanceDue : (inv.total || 0);
      // ALLOW overpayment: credit notes can be allocated to paid invoices,
      // creating negative balance (customer credit) that can be used on future invoices.

      // Deduct from credit note
      creditNotes[cnIdx] = {
        ...cn,
        remainingAmount: Math.max(0, remaining - amount),
        allocations: [...(cn.allocations || []), { invoiceId, amount, allocatedAt: new Date().toISOString() }],
        updatedAt: new Date().toISOString(),
      };

      // Add to invoice (allow negative balance = overpayment credit)
      const newBalance = currentBalance - amount;
      invoices[invIdx] = {
        ...inv,
        balanceDue: newBalance,
        creditAllocations: [...(inv.creditAllocations || []), { creditNoteId, amount, allocatedAt: new Date().toISOString() }],
        status: newBalance <= 0.01 ? "paid" : (inv.amountPaid > 0.01 ? "partially_paid" : "sent"),
        updatedAt: new Date().toISOString(),
      };

      saveItem("sgf_creditNotes", creditNotes);
      saveItem("sgf_invoices", invoices);
      logAudit("UPDATE", "creditNote", creditNoteId, `Allocated R${amount.toFixed(2)} to invoice ${invoiceId}. Remaining: R${(remaining - amount).toFixed(2)}`);
      return { success: true, creditNote: creditNotes[cnIdx], invoice: invoices[invIdx] };
    },
    voidCreditNoteAllocation: ({ creditNoteId, invoiceId }: { creditNoteId: number; invoiceId: number }) => {
      const cnIdx = creditNotes.findIndex((cn) => cn.id == creditNoteId);
      if (cnIdx < 0) return { success: false, error: "Credit note not found" };
      const cn = creditNotes[cnIdx];

      const alloc = (cn.allocations || []).find((a: any) => a.invoiceId == invoiceId);
      if (!alloc) return { success: false, error: "Allocation not found" };
      const amount = alloc.amount;

      // Restore credit note
      const currentRemaining = cn.remainingAmount !== undefined ? cn.remainingAmount : 0;
      creditNotes[cnIdx] = {
        ...cn,
        remainingAmount: currentRemaining + amount,
        allocations: (cn.allocations || []).filter((a: any) => a.invoiceId != invoiceId),
        updatedAt: new Date().toISOString(),
      };

      // Restore invoice
      const invIdx = invoices.findIndex((i) => i.id == invoiceId);
      if (invIdx >= 0) {
        const inv = invoices[invIdx];
        const newBal = (typeof inv.balanceDue === "number" ? inv.balanceDue : (inv.total || 0)) + amount;
        invoices[invIdx] = {
          ...inv,
          balanceDue: newBal,
          creditAllocations: (inv.creditAllocations || []).filter((a: any) => a.creditNoteId != creditNoteId),
          status: newBal <= 0.01 ? "paid" : (inv.amountPaid > 0.01 ? "partially_paid" : "sent"),
          updatedAt: new Date().toISOString(),
        };
        saveItem("sgf_invoices", invoices);
      }

      saveItem("sgf_creditNotes", creditNotes);
      logAudit("UPDATE", "creditNote", creditNoteId, `Voided allocation of R${amount.toFixed(2)} from invoice ${invoiceId}`);
      return { success: true, creditNote: creditNotes[cnIdx] };
    },
    voidCreditNote: (id: number) => {
      // Use loose equality (==) because Firebase may convert number IDs to strings
      const idx = creditNotes.findIndex((cn) => cn.id == id);
      if (idx >= 0) {
        const cn = creditNotes[idx];

        // NEW: if credit note has allocations, void them first
        const hasAllocations = cn.allocations && cn.allocations.length > 0;
        if (hasAllocations) {
          for (const alloc of cn.allocations) {
            const invIdx = invoices.findIndex((i) => i.id == alloc.invoiceId);
            if (invIdx >= 0) {
              const inv = invoices[invIdx];
              const currentBal = typeof inv.balanceDue === "number" ? inv.balanceDue : (inv.total || 0);
              const newBal = currentBal + alloc.amount;
              invoices[invIdx] = {
                ...inv,
                balanceDue: newBal,
                creditAllocations: (inv.creditAllocations || []).filter((a: any) => a.creditNoteId != cn.id),
                status: newBal <= 0.01 ? "paid" : (inv.amountPaid > 0.01 ? "partially_paid" : "sent"),
                updatedAt: new Date().toISOString(),
              };
            }
          }
          saveItem("sgf_invoices", invoices);
        }

        cn.voided = true;
        cn.voidedAt = new Date().toISOString();
        cn.updatedAt = new Date().toISOString();

        if (cn.invoiceId) {
          // Use loose equality (==) because Firebase may convert number IDs to strings
          const invIdx = invoices.findIndex((i) => i.id == cn.invoiceId);
          if (invIdx >= 0) {
            const inv = invoices[invIdx];
            // ALWAYS restore balance to original invoice when credit note is voided
            const isSampleInvoice = inv.orderType === "sample" || (inv.notes || "").includes("Sample");
            if (!isSampleInvoice) {
              const currentBal = typeof inv.balanceDue === "number" ? inv.balanceDue : 0;
              const newBal = currentBal + (cn.amount || 0);
              invoices[invIdx] = {
                ...inv,
                balanceDue: newBal,
                status: newBal <= 0.01 ? "paid" : (inv.amountPaid > 0.01 ? "partially_paid" : "sent"),
                updatedAt: new Date().toISOString(),
              };
            }
            // Remove credit note ID from invoice tracking
            if (invoices[invIdx].creditNotes) {
              invoices[invIdx].creditNotes = invoices[invIdx].creditNotes.filter((cnId: any) => cnId != cn.id);
            }
            // Remove credited lines for this credit note
            if (inv.creditedLines) {
              inv.creditedLines = inv.creditedLines.filter((cl: any) => cl.creditNoteId != cn.id);
            }
            saveItem("sgf_invoices", invoices);
          }
        }
        // Reverse stock return: deduct the returned quantities back from inventory
        if (cn.lineItems && cn.lineItems.length > 0) {
          for (const li of cn.lineItems) {
            if (li.stockItemId && li.returnedQty > 0) {
              const prodIdx = products.findIndex((p) => p.id == li.stockItemId);
              if (prodIdx >= 0) {
                const newQty = Math.max(0, (products[prodIdx].quantity || 0) - li.returnedQty);
                products[prodIdx].quantity = newQty;
                products[prodIdx].status = newQty === 0 ? "out_of_stock" : newQty < 20 ? "low_stock" : "in_stock";
              }
            }
          }
          saveItem("sgf_products", products);
        }
        saveItem("sgf_creditNotes", creditNotes);
        return cn;
      }
      return null;
    },

    refundCreditNote: ({ creditNoteId, amount, method }: { creditNoteId: number; amount: number; method: string }) => {
      const idx = creditNotes.findIndex((cn) => cn.id == creditNoteId);
      if (idx < 0) return { success: false, error: "Credit note not found" };
      const cn = creditNotes[idx];
      if (cn.voided) return { success: false, error: "Credit note is voided" };
      if (cn.refunded && cn.remainingAmount <= 0.01) return { success: false, error: "Credit note is already fully refunded" };

      const remaining = cn.remainingAmount !== undefined ? cn.remainingAmount : 0;
      if (amount > remaining + 0.01) return { success: false, error: "Refund amount exceeds remaining credit" };
      if (amount <= 0) return { success: false, error: "Refund amount must be greater than zero" };

      const newRemaining = Math.max(0, remaining - amount);
      const refundEntry = {
        amount,
        method: method || "eft",
        refundedAt: new Date().toISOString(),
      };

      creditNotes[idx] = {
        ...cn,
        remainingAmount: newRemaining,
        refunded: true,
        refundedAt: new Date().toISOString(),
        refundAmount: (cn.refundAmount || 0) + amount,
        refundMethod: method || "eft",
        refundHistory: [...(cn.refundHistory || []), refundEntry],
        updatedAt: new Date().toISOString(),
      };

      saveItem("sgf_creditNotes", creditNotes);
      logAudit("UPDATE", "creditNote", creditNoteId, `Refunded R${amount.toFixed(2)} (${method || "eft"}) on ${cn.creditNoteNumber}. Remaining: R${newRemaining.toFixed(2)}`);
      return { success: true, creditNote: creditNotes[idx] };
    },

    /** Update invoice fields (admin only) — for correcting historical data */
    updateInvoice: ({ id, data }: { id: number; data: any }) => {
      const idx = invoices.findIndex((i) => i.id == id);
      if (idx < 0) return null;
      const inv = invoices[idx];
      // Audit log: invoice number change
      if (data.invoiceNumber !== undefined && data.invoiceNumber !== inv.invoiceNumber) {
        logAudit("UPDATE", "invoice", id, `Invoice number changed from ${inv.invoiceNumber} to ${data.invoiceNumber}`);
        inv.invoiceNumber = data.invoiceNumber;
      }
      // Update allowed fields
      if (data.customerId !== undefined) {
        inv.customerId = data.customerId;
        // Corporate customers live in a separate array — check both
        inv.customer = customers.find((c) => c.id == data.customerId)
          || corporateCustomers.find((c) => c.id == data.customerId)
          || null;
      }
      if (data.invoiceDate !== undefined) inv.invoiceDate = data.invoiceDate;
      if (data.total !== undefined) {
        const oldTotal = inv.total || 0;
        inv.total = data.total;
        // Recalculate balance if total changed and not a payment edit
        if (data.amountPaid === undefined) {
          const allocC = (inv.creditAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
          const lineC = (inv.creditedLines || []).reduce((sum: number, cl: any) => sum + (cl.creditAmount || 0), 0);
          inv.balanceDue = data.total - (inv.amountPaid || 0) - allocC - lineC;
          if (inv.balanceDue <= 0) inv.status = "paid";
          else if ((inv.amountPaid || 0) > 0) inv.status = "partially_paid";
          else inv.status = "sent";
        }
      }
      if (data.amountPaid !== undefined) inv.amountPaid = data.amountPaid;
      if (data.balanceDue !== undefined) inv.balanceDue = data.balanceDue;
      if (data.status !== undefined) inv.status = data.status;
      if (data.notes !== undefined) inv.notes = data.notes;
      if (data.items !== undefined) inv.items = data.items;
      if (data.subtotal !== undefined) inv.subtotal = data.subtotal;
      if (data.vatRate !== undefined) {
        inv.vatRate = data.vatRate;
        // Recalculate vatAmount based on current subtotal when VAT rate changes
        const subtotal = inv.subtotal || (inv.items || []).reduce((sum: number, item: any) => sum + (item.lineTotal || 0), 0);
        inv.vatAmount = subtotal * data.vatRate;
        // If total was not explicitly provided, recalculate it from subtotal + new vatAmount
        if (data.total === undefined) {
          inv.total = subtotal + inv.vatAmount;
          const allocC2 = (inv.creditAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
          const lineC2 = (inv.creditedLines || []).reduce((sum: number, cl: any) => sum + (cl.creditAmount || 0), 0);
          inv.balanceDue = inv.total - (inv.amountPaid || 0) - allocC2 - lineC2;
          if (inv.balanceDue <= 0) inv.status = "paid";
          else if ((inv.amountPaid || 0) > 0) inv.status = "partially_paid";
        }
      }
      if (data.vatAmount !== undefined) inv.vatAmount = data.vatAmount;
      if (data.paymentTerms !== undefined) inv.paymentTerms = data.paymentTerms;
      inv.updatedAt = new Date().toISOString();
      saveItem("sgf_invoices", invoices);
      logAudit("UPDATE", "invoice", id, `Invoice ${inv.invoiceNumber} updated. Total: R${inv.total.toFixed(2)}, Status: ${inv.status}`);
      return inv;
    },

    /** Find customer by fuzzy name matching */
    findCustomerByFuzzyName: (searchName: string) => {
      if (!searchName) return null;
      const search = searchName.toLowerCase().trim();
      // Exact match first
      let match = customers.find((c) => c.name?.toLowerCase().trim() === search);
      if (match) return match;
      // Contains match (name is substring of customer name or vice versa)
      match = customers.find((c) => {
        const cn = c.name?.toLowerCase() || "";
        return cn.includes(search) || search.includes(cn);
      });
      if (match) return match;
      // Token match (match individual words)
      const tokens = search.split(/\s+/).filter((t) => t.length > 2);
      if (tokens.length > 0) {
        let bestMatch = null;
        let bestScore = 0;
        for (const c of customers) {
          const cn = c.name?.toLowerCase() || "";
          let score = 0;
          for (const token of tokens) {
            if (cn.includes(token)) score++;
          }
          if (score > bestScore) {
            bestScore = score;
            bestMatch = c;
          }
        }
        // Require at least one significant word to match
        if (bestMatch && bestScore > 0) return bestMatch;
      }
      return null;
    },

    /** Bulk import historical invoices from Sage — preserves original invoice numbers and dates.
     *  UPDATES existing invoices with line items if they already exist (no more skipping). */
    bulkHistoricalImport: (historicalInvoices: any[]) => {
      let created = 0;
      let updated = 0;
      let skipped = 0;
      const unmatched: string[] = [];
      // Pre-clean: remove any existing duplicate Sage invoices (keep best one)
      const sageInvoices = invoices.filter(i => i.source === 'sage' || !i.orderId);
      const nonSageInvoices = invoices.filter(i => i.source !== 'sage' && i.orderId);
      const uniqueSage = new Map<string, any>();
      for (const inv of sageInvoices) {
        const key = (inv.invoiceNumber || '').toString().trim().toLowerCase();
        if (!key) continue;
        const existing = uniqueSage.get(key);
        if (!existing || (inv.items?.length || 0) > (existing.items?.length || 0)) {
          uniqueSage.set(key, inv);
        }
      }
      invoices = [...nonSageInvoices, ...uniqueSage.values()];
      saveItem("sgf_invoices", invoices);

      for (const hist of historicalInvoices) {
        // Check if invoice number already exists (case-insensitive, trimmed)
        const histNum = (hist.invoiceNumber || '').toString().trim().toLowerCase();
        const existing = invoices.find((i) => (i.invoiceNumber || '').toString().trim().toLowerCase() === histNum);

        if (existing) {
          // UPDATE existing invoice with line items from order report
          const hasRealItems = hist.items && hist.items.length > 0 &&
            !(hist.items.length === 1 && (hist.items[0].description || "").toLowerCase().includes("historical"));

          if (hasRealItems) {
            // Replace the generic fallback items with real line items
            existing.items = hist.items;
            // Also ensure source is marked as sage
            existing.source = "sage";
            // Ensure other fields are populated
            if (!existing.salesRep && hist.salesRep) existing.salesRep = hist.salesRep;
            if (!existing.subtotal && hist.subtotal) existing.subtotal = hist.subtotal;
            if (!existing.vatAmount && hist.vatAmount) existing.vatAmount = hist.vatAmount;
            updated++;
          } else {
            skipped++;
          }
          continue;
        }

        // Find customer: first by customerCode (Sage data already has app customerCode),
        // then fall back to fuzzy name matching
        let customerId = hist.customerId;
        let matchedCustomer = null;

        if (!customerId && hist.customerCode) {
          // Try exact match by customerCode — Sage export was already updated to match app codes
          matchedCustomer = customers.find((c) => c.customerCode && c.customerCode.toLowerCase() === String(hist.customerCode).toLowerCase());
          if (matchedCustomer) {
            customerId = matchedCustomer.id;
          }
        }

        if (!customerId && hist.customerName) {
          // Fall back to fuzzy name matching if customerCode lookup failed
          matchedCustomer = dataService.invoice.findCustomerByFuzzyName(hist.customerName);
          if (matchedCustomer) {
            customerId = matchedCustomer.id;
          } else {
            unmatched.push(hist.customerName);
          }
        }

        // Parse historical date
        let invoiceDate = hist.invoiceDate;
        if (!invoiceDate && hist.date) {
          // Try DD/MM/YYYY or DD/MM/YY format
          const parts = hist.date.split("/");
          if (parts.length === 3) {
            // Handle both 2-digit year (26 → 2026) and 4-digit year (2026 → 2026)
            const year = parts[2].length === 2 ? `20${parts[2]}` : parts[2];
            invoiceDate = `${year}-${parts[1]}-${parts[0]}`;
          }
        }

        const subtotal = hist.subtotal || hist.total || 0;
        const vatAmount = hist.vatAmount || subtotal * 0.15;
        const total = hist.total || subtotal + vatAmount;

        const newInvoice = {
          id: Date.now() + Math.random(),
          invoiceNumber: hist.invoiceNumber,
          orderNumber: hist.orderNumber || hist.invoiceNumber,
          orderId: null,
          customerId: customerId || 0,
          customerName: customerId ? (customers.find((c) => c.id == customerId)?.name || "") : "",
          customer: customerId ? customers.find((c) => c.id == customerId) : null,
          customerCode: hist.customerCode || null, // PRESERVE Sage customerCode for statement matching
          items: hist.items || [],
          subtotal,
          vatAmount,
          total,
          amountPaid: hist.amountPaid || 0,
          balanceDue: total - (hist.amountPaid || 0),
          status: hist.status || "sent",
          paymentTerms: hist.paymentTerms || "cod",
          invoiceDate: invoiceDate || new Date().toISOString(),
          notes: hist.notes || "Historical import from Sage",
          payments: hist.payments || [],
          deliveryNoteNumber: hist.deliveryNoteNumber || null,
          source: "sage",
          createdAt: invoiceDate || new Date().toISOString(),
        };
        invoices.push(newInvoice);
        created++;
      }
      saveItem("sgf_invoices", invoices);
      // Deduplicate unmatched list
      const uniqueUnmatched = [...new Set(unmatched)];
      return { created, updated, skipped, total: invoices.length, unmatched: uniqueUnmatched, unmatchedCount: uniqueUnmatched.length };
    },

    /** Re-link existing Sage invoices to customers by customerCode.
     *  Call this after updating Sage data to match app customerCodes.
     *  Returns count of re-linked invoices. */
    relinkSageInvoices: () => {
      load();
      let relinked = 0;
      const details: string[] = [];
      const changedInvoices: any[] = [];

      for (const inv of invoices) {
        // Only process Sage invoices with no customerId (or customerId === 0)
        if (inv.source !== "sage" || (inv.customerId && inv.customerId !== 0)) continue;

        // Try to find customer by customerCode on the Sage invoice data
        const sageCode = (inv as any).customerCode || (inv as any).sageCustomerCode;
        if (sageCode) {
          const matched = customers.find((c) => c.customerCode && c.customerCode.toLowerCase() === String(sageCode).toLowerCase());
          if (matched) {
            inv.customerId = matched.id;
            inv.customer = matched;
            inv.customerCode = matched.customerCode; // Store code on invoice for statement matching
            relinked++;
            changedInvoices.push(inv);
            details.push(`${inv.invoiceNumber} → ${matched.name} (${matched.customerCode})`);
            continue;
          }
        }

        // Fallback: try matching by customer name in the notes or invoice data
        const customerName = (inv as any).customerName || (inv.customer && (inv.customer as any).name);
        if (customerName) {
          const fuzzyMatch = dataService.invoice.findCustomerByFuzzyName(customerName);
          if (fuzzyMatch) {
            inv.customerId = fuzzyMatch.id;
            inv.customer = fuzzyMatch;
            relinked++;
            changedInvoices.push(inv);
            details.push(`${inv.invoiceNumber} → ${fuzzyMatch.name} (fuzzy match)`);
          }
        }
      }

      if (relinked > 0) {
        saveItem("sgf_invoices", invoices);
      }

      return { relinked, details, changedInvoices };
    },

    getCustomerStatement: ({ customerId, fromDate, toDate }: any) => {
      const customer = customers.find((c) => c.id == customerId);
      const custCode = customer?.customerCode;
      // Match by customerId (app + linked Sage) OR by customerCode (unlinked Sage)
      // Uses trimmed lowercase comparison for robust matching
      const custCodeLower = custCode ? String(custCode).trim().toLowerCase() : null;
      const custInvoices = invoices
        .filter((i) => {
          if (i.customerId == customerId) return true;
          const invCode = (i as any).customerCode;
          if (i.source === "sage" && custCodeLower && invCode && String(invCode).trim().toLowerCase() === custCodeLower) return true;
          const nestedCode = i.customer && (i.customer as any).customerCode;
          if (i.source === "sage" && custCodeLower && nestedCode && String(nestedCode).trim().toLowerCase() === custCodeLower) return true;
          return false;
        })
        .filter((i) => i.status !== "cancelled")
        .filter((i) => !fromDate || new Date(i.invoiceDate || i.createdAt) >= new Date(fromDate))
        .filter((i) => !toDate || new Date(i.invoiceDate || i.createdAt) <= new Date(toDate + "T23:59:59"));
      let runningBal = 0;
      const lines = custInvoices.map((inv) => {
        const debit = Number(inv.total || inv.totalAmount || 0);
        const paid = Number(inv.amountPaid || 0);
        const allocC = (inv.creditAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
        const lineC = (inv.creditedLines || []).reduce((sum: number, cl: any) => sum + (cl.creditAmount || 0), 0);
        const credit = paid + allocC + lineC;
        runningBal += debit - credit;
        return {
          date: inv.invoiceDate || inv.createdAt,
          invoiceNumber: inv.invoiceNumber,
          orderNumber: inv.orderNumber || "",
          description: inv.notes || "Invoice",
          paymentTerms: inv.paymentTerms || "cod",
          debit,
          credit,
          balance: runningBal,
        };
      });
      const totalInvoiced = custInvoices.reduce((s, i) => s + Number(i.total || i.totalAmount || 0), 0);
      const totalPaid = custInvoices.reduce((s, i) => {
        const paid = Number(i.amountPaid || 0);
        const allocC = (i.creditAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
        const lineC = (i.creditedLines || []).reduce((sum: number, cl: any) => sum + (cl.creditAmount || 0), 0);
        return s + paid + allocC + lineC;
      }, 0);
      return {
        customer: customer || null,
        fromDate: fromDate || new Date(0).toISOString(),
        toDate: toDate || new Date().toISOString(),
        openingBalance: 0,
        closingBalance: totalInvoiced - totalPaid,
        totalInvoiced,
        totalPaid,
        lines,
      };
    },
    /** Transfer overpayment credit from one invoice (negative balance) to another invoice */
    applyOverpaymentCredit: ({ fromInvoiceId, toInvoiceId, amount }: { fromInvoiceId: number; toInvoiceId: number; amount: number }) => {
      const fromIdx = invoices.findIndex((i) => i.id == fromInvoiceId);
      const toIdx = invoices.findIndex((i) => i.id == toInvoiceId);
      if (fromIdx < 0) return { success: false, error: "Source invoice not found" };
      if (toIdx < 0) return { success: false, error: "Target invoice not found" };

      const fromInv = invoices[fromIdx];
      const toInv = invoices[toIdx];

      // Source invoice must have negative balance (overpayment)
      const fromBalance = typeof fromInv.balanceDue === "number" ? fromInv.balanceDue : (fromInv.total || 0) - (fromInv.amountPaid || 0);
      const overpaymentAmount = Math.abs(Math.min(0, fromBalance));
      if (overpaymentAmount < 0.01) return { success: false, error: "Source invoice has no overpayment credit" };

      // Target invoice must have positive balance
      const toBalance = typeof toInv.balanceDue === "number" ? toInv.balanceDue : (toInv.total || 0) - (toInv.amountPaid || 0);
      if (toBalance < 0.01) return { success: false, error: "Target invoice has no balance due" };

      // Cap amount at available overpayment and target balance
      const allocAmount = Math.min(amount, overpaymentAmount, toBalance);
      if (allocAmount < 0.01) return { success: false, error: "Nothing to allocate" };

      // Reduce overpayment on source invoice (increase its balance toward zero)
      const newFromBalance = fromBalance + allocAmount;
      invoices[fromIdx] = {
        ...fromInv,
        balanceDue: newFromBalance,
        status: newFromBalance <= 0.01 ? "paid" : (newFromBalance > 0.01 ? (fromInv.amountPaid > 0.01 ? "partially_paid" : "sent") : fromInv.status),
        updatedAt: new Date().toISOString(),
      };

      // Reduce balance on target invoice
      const newToBalance = Math.max(0, toBalance - allocAmount);
      // Replace existing allocation from same source invoice (prevent duplicates)
      const existingAllocs = (toInv.overpaymentAllocations || []).filter((a: any) => a.fromInvoiceId != fromInvoiceId);
      invoices[toIdx] = {
        ...toInv,
        balanceDue: newToBalance,
        status: newToBalance <= 0.01 ? "paid" : (toInv.amountPaid > 0.01 ? "partially_paid" : "sent"),
        overpaymentAllocations: [...existingAllocs, { fromInvoiceId, amount: allocAmount, allocatedAt: new Date().toISOString() }],
        updatedAt: new Date().toISOString(),
      };

      saveItem("sgf_invoices", invoices);
      logAudit("UPDATE", "invoice", toInvoiceId, `Applied R${allocAmount.toFixed(2)} overpayment credit from invoice ${fromInv.invoiceNumber} to invoice ${toInv.invoiceNumber}`);
      return { success: true, fromInvoice: invoices[fromIdx], toInvoice: invoices[toIdx], amount: allocAmount };
    },
    /** Remove an overpayment allocation from a target invoice and restore balances */
    removeOverpaymentAllocation: ({ invoiceId, fromInvoiceId }: { invoiceId: number; fromInvoiceId: number }) => {
      const toIdx = invoices.findIndex((i) => i.id == invoiceId);
      const fromIdx = invoices.findIndex((i) => i.id == fromInvoiceId);
      if (toIdx < 0) return { success: false, error: "Target invoice not found" };
      if (fromIdx < 0) return { success: false, error: "Source invoice not found" };

      const toInv = invoices[toIdx];
      const fromInv = invoices[fromIdx];

      // Find the allocation to remove
      const alloc = (toInv.overpaymentAllocations || []).find((a: any) => a.fromInvoiceId == fromInvoiceId);
      if (!alloc) return { success: false, error: "Overpayment allocation not found" };
      const amount = alloc.amount || 0;

      // Remove allocation from target invoice and restore its balance
      const toBalance = typeof toInv.balanceDue === "number" ? toInv.balanceDue : (toInv.total || 0) - (toInv.amountPaid || 0);
      const newToBalance = toBalance + amount;
      invoices[toIdx] = {
        ...toInv,
        balanceDue: newToBalance,
        overpaymentAllocations: (toInv.overpaymentAllocations || []).filter((a: any) => a.fromInvoiceId != fromInvoiceId),
        status: newToBalance <= 0.01 ? "paid" : (toInv.amountPaid > 0.01 ? "partially_paid" : "sent"),
        updatedAt: new Date().toISOString(),
      };

      // Restore source invoice balance (make it more negative = more overpayment credit)
      const fromBalance = typeof fromInv.balanceDue === "number" ? fromInv.balanceDue : (fromInv.total || 0) - (fromInv.amountPaid || 0);
      const newFromBalance = fromBalance - amount;
      invoices[fromIdx] = {
        ...fromInv,
        balanceDue: newFromBalance,
        status: newFromBalance <= 0.01 ? "paid" : (newFromBalance > 0.01 ? (fromInv.amountPaid > 0.01 ? "partially_paid" : "sent") : fromInv.status),
        updatedAt: new Date().toISOString(),
      };

      saveItem("sgf_invoices", invoices);
      logAudit("UPDATE", "invoice", invoiceId, `Removed overpayment allocation of R${amount.toFixed(2)} from ${fromInv.invoiceNumber} to ${toInv.invoiceNumber}`);
      return { success: true, toInvoice: invoices[toIdx], fromInvoice: invoices[fromIdx], amount };
    },
    getStats: () => {
      const totalValue = Math.round(invoices.reduce((sum, i) => sum + Number(i.total || i.totalAmount || 0), 0) * 100) / 100;
      const totalPaid = Math.round(invoices.reduce((sum, i) => sum + Number(i.amountPaid || 0), 0) * 100) / 100;
      const deduped = getDedupedInvoices();
      const outstanding = Math.round(deduped
        .filter((i) => {
          const isSample = i.orderType === "sample" || (i.notes || "").includes("Sample");
          return !isSample && i.status !== "draft" && i.status !== "paid" && i.status !== "cancelled";
        })
        .reduce((sum, i) => sum + (typeof i.balanceDue === "number" ? i.balanceDue : (Number(i.total || i.totalAmount || 0) - Number(i.amountPaid || 0))), 0) * 100) / 100;
      const sageCount = invoices.filter((i) => i.source === "sage").length;
      const sageOutstanding = Math.round(deduped
        .filter((i) => {
          const isSample = i.orderType === "sample" || (i.notes || "").includes("Sample");
          return i.source === "sage" && !isSample && i.status !== "draft" && i.status !== "paid" && i.status !== "cancelled";
        })
        .reduce((sum, i) => sum + (typeof i.balanceDue === "number" ? i.balanceDue : (Number(i.total || i.totalAmount || 0) - Number(i.amountPaid || 0))), 0) * 100) / 100;
      return {
        total: invoices.length,
        draft: invoices.filter((i) => i.status === "draft").length,
        sent: invoices.filter((i) => i.status === "sent").length,
        partiallyPaid: invoices.filter((i) => i.status === "partially_paid").length,
        paid: invoices.filter((i) => i.status === "paid").length,
        overdue: invoices.filter((i) => i.status === "overdue").length,
        cancelled: invoices.filter((i) => i.status === "cancelled").length,
        totalValue,
        totalPaid,
        outstanding,
        sageCount,
        sageOutstanding,
      };
    },
  
    generateInvoiceForOrder,
    matchBankPayments,
    parseBankStatement,
    allocateBankPayments,
    fixDraftInvoices: fixDraftInvoicesForDeliveredOrders,
    fixSageDates: fixSageInvoiceDates,
    repairCancelled: repairCancelledInvoiceBalances,
    generateForPO: activateInvoiceFromPO,
  },

  creditNote: {
    list: () => creditNotes.filter((cn) => !cn.voided).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    getById: (id: number) => creditNotes.find((cn) => cn.id == id),
    getByInvoice: (invoiceId: number) => creditNotes.filter((cn) => cn.invoiceId == invoiceId && !cn.voided).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    create: (data: any) => {
      const result = dataService.invoice.createCreditNote(data);
      return result;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = creditNotes.findIndex((cn) => cn.id == id);
      if (idx >= 0) {
        creditNotes[idx] = { ...creditNotes[idx], ...data, updatedAt: new Date().toISOString() };
        saveItem("sgf_creditNotes", creditNotes);
        return creditNotes[idx];
      }
      return null;
    },
    delete: (id: number) => {
      const idx = creditNotes.findIndex((cn) => cn.id == id);
      if (idx >= 0) {
        const deleted = creditNotes[idx];
        creditNotes.splice(idx, 1);
        saveItem("sgf_creditNotes", creditNotes);
        logAudit("DELETE", "creditNote", id, `Deleted credit note ${deleted.creditNoteNumber || id}`);
        return { success: true, creditNote: deleted };
      }
      return { success: false, error: "Credit note not found" };
    },
  },

  appointment: {
    list: () => appointments.map((a) => ({
      ...a,
      customer: customers.find((c) => c.id == a.customerId) || null,
    })),
    create: (data: any) => {
      const newItem = {
        ...data,
        id: Date.now(),
        status: "scheduled",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        reminderSent: false,
      };
      // Auto-populate salesRepName from customer if not provided
      if (!newItem.salesRepName && newItem.customerId) {
        const cust = customers.find((c) => c.id == newItem.customerId);
        if (cust?.salesRepName) newItem.salesRepName = cust.salesRepName;
      }
      appointments.push(newItem);
      saveItem("sgf_appointments", appointments);
      return newItem;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = appointments.findIndex((a) => a.id == id);
      if (idx >= 0) { appointments[idx] = { ...appointments[idx], ...data, updatedAt: new Date().toISOString() }; saveItem("sgf_appointments", appointments); return appointments[idx]; }
      return null;
    },
    delete: (id: number) => {
      const idx = appointments.findIndex((a) => a.id == id);
      if (idx >= 0) { const deleted = appointments[idx]; appointments.splice(idx, 1); saveItem("sgf_appointments", appointments); return deleted; }
      return null;
    },
    updateStatus: ({ id, status }: { id: number; status: string }) => {
      const idx = appointments.findIndex((a) => a.id == id);
      if (idx >= 0) {
        appointments[idx].status = status;
        if (status === "rescheduled") {
          appointments[idx].reminderSent = false; // reset reminder on reschedule
        }
        saveItem("sgf_appointments", appointments);
        return appointments[idx];
      }
      return null;
    },
    getStats: () => ({
      total: appointments.length,
      today: appointments.filter((a) => new Date(a.appointmentDate).toDateString() === new Date().toDateString()).length,
      completed: appointments.filter((a) => a.status === "completed").length,
      inProgress: appointments.filter((a) => a.status === "in_progress").length,
    }),
  },

  checkin: {
    list: () => checkins.map((ci) => ({
      ...ci,
      customer: customers.find((c) => c.id == ci.customerId) || null,
    })),
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = checkins.findIndex((c) => c.id == id);
      if (idx >= 0) { checkins[idx] = { ...checkins[idx], ...data, updatedAt: new Date().toISOString() }; saveItem("sgf_checkins", checkins); return checkins[idx]; }
      return null;
    },
    delete: (id: number) => {
      const idx = checkins.findIndex((c) => c.id == id);
      if (idx >= 0) { const deleted = checkins[idx]; checkins.splice(idx, 1); saveItem("sgf_checkins", checkins); return deleted; }
      return null;
    },
    create: (data: any) => {
      const newItem = { ...data, id: Date.now(), status: "checked_in", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      // Auto-populate salesRepName from customer if not provided
      if (!newItem.salesRepName && newItem.customerId) {
        const cust = customers.find((c) => c.id == newItem.customerId);
        if (cust?.salesRepName) newItem.salesRepName = cust.salesRepName;
      }
      // If notes contains location info, also store it as location
      if (newItem.notes && !newItem.location) {
        newItem.location = newItem.notes;
      }
      checkins.push(newItem);
      saveItem("sgf_checkins", checkins);

      // If this check-in is linked to an appointment, update the appointment status to in_progress
      if (newItem.appointmentId) {
        const apptIdx = appointments.findIndex((a) => a.id == newItem.appointmentId);
        if (apptIdx >= 0) {
          appointments[apptIdx].status = "in_progress";
          appointments[apptIdx].checkedInAt = newItem.createdAt;
          appointments[apptIdx].updatedAt = new Date().toISOString();
          saveItem("sgf_appointments", appointments);
        }
      }

      return newItem;
    },
    checkout: ({ id, notes, outcome, outcomeNotes }: { id: number; notes?: string; outcome?: string; outcomeNotes?: string }) => {
      const idx = checkins.findIndex((ci) => ci.id == id);
      if (idx >= 0) {
        checkins[idx].status = "checked_out";
        checkins[idx].checkedOutAt = new Date().toISOString();
        if (notes) checkins[idx].checkoutNotes = notes;
        if (outcome) checkins[idx].outcome = outcome;
        if (outcomeNotes) checkins[idx].outcomeNotes = outcomeNotes;
        checkins[idx].updatedAt = new Date().toISOString();
        // Calculate duration in minutes
        const checkInTime = new Date(checkins[idx].createdAt).getTime();
        const checkOutTime = new Date(checkins[idx].checkedOutAt).getTime();
        checkins[idx].durationMinutes = Math.round((checkOutTime - checkInTime) / 60000);
        saveItem("sgf_checkins", checkins);

        // If linked to an appointment, update appointment to completed with outcome
        if (checkins[idx].appointmentId) {
          const apptIdx = appointments.findIndex((a) => a.id == checkins[idx].appointmentId);
          if (apptIdx >= 0) {
            appointments[apptIdx].status = "completed";
            appointments[apptIdx].checkedOutAt = checkins[idx].checkedOutAt;
            appointments[apptIdx].durationMinutes = checkins[idx].durationMinutes;
            if (outcome) appointments[apptIdx].outcome = outcome;
            if (outcomeNotes) appointments[apptIdx].outcomeNotes = outcomeNotes;
            appointments[apptIdx].updatedAt = new Date().toISOString();
            saveItem("sgf_appointments", appointments);
          }
        }

        return checkins[idx];
      }
      return null;
    },
    getStats: () => ({
      total: checkins.length,
      today: checkins.filter((ci) => new Date(ci.createdAt).toDateString() === new Date().toDateString()).length,
      checkedIn: checkins.filter((ci) => ci.status === "checked_in").length,
      checkedOut: checkins.filter((ci) => ci.status === "checked_out").length,
    }),

    /** ═══════════════════════════════════════════════════════════════
     *  SALES REP VISIT REPORTS — Daily, Weekly, Monthly
     *  Uses GPS coordinates from check-ins to calculate distance
     *  and applies South African AA rates for cost estimation.
     *  ═══════════════════════════════════════════════════════════════ */
    getDailyReport: (dateStr?: string) => {
      const targetDate = dateStr ? new Date(dateStr) : new Date();
      const dateKey = targetDate.toDateString();
      // Include ALL check-ins for the day — even those without GPS coordinates.
      // buildRepReport handles missing coords gracefully (counts visit, skips distance).
      const dayCheckins = checkins.filter((ci) =>
        new Date(ci.createdAt).toDateString() === dateKey
      );
      return buildRepReport(dayCheckins, "daily", targetDate);
    },

    getWeeklyReport: (year?: number, week?: number) => {
      const now = new Date();
      const targetYear = year || now.getFullYear();
      const targetWeek = week || getWeekNumber(now);
      const weekCheckins = checkins.filter((ci) => {
        const d = new Date(ci.createdAt);
        return d.getFullYear() === targetYear && getWeekNumber(d) === targetWeek;
      });
      return buildRepReport(weekCheckins, "weekly", now, targetYear, targetWeek);
    },

    getMonthlyReport: (year?: number, month?: number) => {
      const now = new Date();
      const targetYear = year || now.getFullYear();
      const targetMonth = month !== undefined ? month : now.getMonth();
      const monthCheckins = checkins.filter((ci) => {
        const d = new Date(ci.createdAt);
        return d.getFullYear() === targetYear && d.getMonth() === targetMonth;
      });
      return buildRepReport(monthCheckins, "monthly", now, targetYear, targetMonth);
    },
  
    getAARate,
    setAARate,},

  followUpAction: {
    list: () => followUpActions.map((fa) => ({
      ...fa,
      customer: customers.find((c) => c.id == fa.customerId) || null,
    })).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    listByCustomer: ({ customerId }: { customerId: number }) =>
      followUpActions
        .filter((fa) => fa.customerId == customerId)
        .map((fa) => ({
          ...fa,
          customer: customers.find((c) => c.id == fa.customerId) || null,
        }))
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    create: (data: any) => {
      const newItem = {
        ...data,
        id: Date.now() + Math.random(),
        createdAt: new Date().toISOString(),
      };
      followUpActions.push(newItem);
      saveItem("sgf_followUpActions", followUpActions);
      return newItem;
    },
    getStats: () => ({
      total: followUpActions.length,
      today: followUpActions.filter((fa) => new Date(fa.createdAt).toDateString() === new Date().toDateString()).length,
      byType: followUpActions.reduce((acc: Record<string, number>, fa) => {
        const type = fa.actionType || "other";
        acc[type] = (acc[type] || 0) + 1;
        return acc;
      }, {}),
    }),
  },

  specialPrice: {
    listByCustomer: ({ customerId }: { customerId: number }) =>
      specialPrices
        .filter((sp) => sp.customerId == customerId)
        .map((sp) => ({
          ...sp,
          stockItem: products.find((p) => p.id == sp.stockItemId) || null,
        })),
    set: ({ customerId, stockItemId, specialPrice: price }: { customerId: number; stockItemId: number; specialPrice: number }) => {
      const existing = specialPrices.find((sp) => sp.customerId == customerId && sp.stockItemId == stockItemId);
      const cust = customers.find((c) => c.id == customerId);
      const prod = products.find((p) => p.id == stockItemId);
      if (existing) {
        existing.specialPrice = String(price);
        existing.updatedAt = new Date().toISOString();
        logAudit("UPDATE", "specialPrice", existing.id, `Special price updated for ${cust?.name || "Customer"} on ${prod?.productName || "product"}: R${Number(price).toFixed(2)}`);
      } else {
        const newSp = { id: Date.now(), customerId, stockItemId, specialPrice: String(price), createdAt: new Date().toISOString() };
        specialPrices.push(newSp);
        logAudit("CREATE", "specialPrice", newSp.id, `Special price set for ${cust?.name || "Customer"} on ${prod?.productName || "product"}: R${Number(price).toFixed(2)}`);
      }
      saveItem("sgf_specialPrices", specialPrices);
      return { id: Date.now(), updated: !!existing };
    },
    delete: ({ id }: { id: number }) => {
      const sp = specialPrices.find((s) => s.id === id);
      specialPrices = specialPrices.filter((sp) => sp.id !== id);
      saveItem("sgf_specialPrices", specialPrices);
      logAudit("DELETE", "specialPrice", id, `Special price deleted for ${customers.find((c) => c.id == sp?.customerId)?.name || "Customer"}`);
      return { success: true };
    },
  },

  salesRep: {
    list: () => {
      // Always read fresh from localStorage so Firebase-synced reps appear
      const reps = getCurrentSalesReps();
      return reps.map((rep, i) => ({
        id: rep.id ?? i + 1,
        name: rep.name,
        email: rep.email || "",
        phone: rep.phone || "",
        region: rep.region || "",
        vehicleReg: rep.vehicleReg || "",
        role: "USER",
        isActive: rep.isActive !== false,
      }));
    },
    getStats: () => {
      const reps = getCurrentSalesReps();
      const repStats = reps.map((rep) => {
        const name = rep.name;
        const repCustomers = customers.filter((c) => c.salesRepName === name);
        const isCancelled = (o: any) => {
          const s = String(o.status || "").toLowerCase().trim();
          return s === "cancelled" || s === "canceled" || s === "cancel";
        };
        const repOrders = orders.filter((o) => {
          const cust = customers.find((c) => c.id == o.customerId);
          return cust?.salesRepName === name && o.orderType !== "sample" && o.orderType !== "quote" && !isCancelled(o);
        });
        const repSamples = orders.filter((o) => {
          const cust = customers.find((c) => c.id == o.customerId);
          return cust?.salesRepName === name && o.orderType === "sample" && !isCancelled(o);
        });
        // Include purchase orders (corporate) for this rep
        // Use po.salesRepName if stored directly (new pattern), fallback to corporateCustomer lookup (existing POs)
        const repPOs = purchaseOrders.filter((po) => {
          const poRepName = po.salesRepName || corporateCustomers.find((c) => c.id == po.corporateCustomerId)?.salesRepName;
          return poRepName === name && !isCancelled(po);
        });
        const poTotal = Math.round(repPOs.reduce((sum, po) => {
          if (po.total) return sum + Number(po.total);
          const items = po.lineItems || [];
          const subtotal = items.reduce((s: number, item: any) => s + (Number(item.quantity || 0) * Number(item.unitPrice || 0)), 0);
          const corpCustomer = corporateCustomers.find((c) => c.id == po.corporateCustomerId);
          const vatRate = corpCustomer?.vatExempt ? 0 : 0.15;
          return sum + Math.round(subtotal * (1 + vatRate) * 100) / 100;
        }, 0) * 100) / 100;

        const totalSales = Math.round((repOrders.reduce((sum, o) => sum + Number(o.total || 0), 0) + poTotal) * 100) / 100;
        const sampleCost = Math.round(repSamples.reduce((sum, o) => {
          const cost = o.items?.reduce((s: number, item: any) => {
            const prod = products.find((p) => p.id == item.stockItemId);
            return s + (Number(prod?.wholesalePrice || 0) * item.quantity);
          }, 0) || 0;
          return sum + cost;
        }, 0) * 100) / 100;
        return { name, customerCount: repCustomers.length, orderCount: repOrders.length + repPOs.length, sampleCount: repSamples.length, totalSales, sampleCost };
      });
      const activeCount = reps.filter((r) => r.isActive !== false).length;
      return { total: reps.length, active: activeCount, inactive: reps.length - activeCount, repStats };
    },

    /** Sales breakdown per rep: today, this week, this month */
    getSalesBreakdown: () => {
      const now = new Date();
      // Use local date (not UTC) for today — fixes timezone issues for SAST (UTC+2)
      const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

      // Week: Monday to Sunday
      const dayOfWeek = now.getDay(); // 0=Sun, 1=Mon, ... 6=Sat
      const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
      const weekStart = new Date(now); weekStart.setDate(now.getDate() + mondayOffset);
      weekStart.setHours(0, 0, 0, 0);
      const weekEnd = new Date(weekStart); weekEnd.setDate(weekStart.getDate() + 6);
      weekEnd.setHours(23, 59, 59, 999);

      // Month
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

      const repSales = getCurrentSalesReps().map((rep) => {
        const name = rep.name;
        const isCancelled = (o: any) => {
          const s = String(o.status || "").toLowerCase().trim();
          return s === "cancelled" || s === "canceled" || s === "cancel";
        };
        const repOrders = orders.filter((o) => {
          const cust = customers.find((c) => c.id == o.customerId);
          return cust?.salesRepName === name && o.orderType !== "sample" && o.orderType !== "quote" && !isCancelled(o);
        });

        // Include purchase orders (corporate) for this rep
        // Use po.salesRepName if stored directly (new pattern), fallback to corporateCustomer lookup (existing POs)
        const getPORepName = (po: any) => po.salesRepName || corporateCustomers.find((c) => c.id == po.corporateCustomerId)?.salesRepName;
        const getPOTotal = (po: any) => {
          if (po.total) return Number(po.total);
          const items = po.lineItems || [];
          const subtotal = items.reduce((s: number, item: any) => s + (Number(item.quantity || 0) * Number(item.unitPrice || 0)), 0);
          const corpCustomer = corporateCustomers.find((c) => c.id == po.corporateCustomerId);
          const vatRate = corpCustomer?.vatExempt ? 0 : 0.15;
          return Math.round(subtotal * (1 + vatRate) * 100) / 100;
        };
        const repPOs = purchaseOrders.filter((po) => getPORepName(po) === name && !isCancelled(po));

        const todaySales = Math.round((repOrders
          .filter((o) => (o.createdAt || "").startsWith(todayStr))
          .reduce((sum, o) => sum + Number(o.total || 0), 0) +
          repPOs.filter((po) => (po.createdAt || "").startsWith(todayStr))
            .reduce((sum, po) => sum + getPOTotal(po), 0)) * 100) / 100;

        const weekSales = Math.round((repOrders
          .filter((o) => {
            const ts = new Date(o.createdAt).getTime();
            return ts >= weekStart.getTime() && ts <= weekEnd.getTime();
          })
          .reduce((sum, o) => sum + Number(o.total || 0), 0) +
          repPOs.filter((po) => {
            const ts = new Date(po.createdAt).getTime();
            return ts >= weekStart.getTime() && ts <= weekEnd.getTime();
          }).reduce((sum, po) => sum + getPOTotal(po), 0)) * 100) / 100;

        const monthSales = Math.round((repOrders
          .filter((o) => {
            const ts = new Date(o.createdAt).getTime();
            return ts >= monthStart.getTime() && ts <= monthEnd.getTime();
          })
          .reduce((sum, o) => sum + Number(o.total || 0), 0) +
          repPOs.filter((po) => {
            const ts = new Date(po.createdAt).getTime();
            return ts >= monthStart.getTime() && ts <= monthEnd.getTime();
          }).reduce((sum, po) => sum + getPOTotal(po), 0)) * 100) / 100;

        return { name, todaySales, weekSales, monthSales };
      });

      return {
        today: todayStr,
        weekRange: `${weekStart.toISOString().slice(0, 10)} to ${weekEnd.toISOString().slice(0, 10)}`,
        month: now.toLocaleString("en-ZA", { month: "long", year: "numeric" }),
        repSales,
        totals: {
          today: repSales.reduce((s, r) => s + r.todaySales, 0),
          week: repSales.reduce((s, r) => s + r.weekSales, 0),
          month: repSales.reduce((s, r) => s + r.monthSales, 0),
        },
      };
    },

    // CRUD for sales reps
    create: (data: any) => {
      const reps = [...getCurrentSalesReps()]; // COPY
      const name = (data.name || "").trim();
      if (!name) return null;
      // Prevent duplicate names (case-insensitive)
      if (reps.some((r) => r.name.toLowerCase() === name.toLowerCase())) return null;
      // Assign stable ID: max existing id + 1 (or 1 if none)
      const maxId = reps.reduce((m, r) => Math.max(m, r.id || 0), 0);
      const newId = maxId + 1;
      const newRep: SalesRep = {
        id: newId,
        name,
        email: data.email || "",
        phone: data.phone || "",
        region: data.region || "",
        vehicleReg: data.vehicleReg || "",
        isActive: true,
      };
      reps.push(newRep);
      // Update both localStorage and in-memory
      SALES_REPS.length = 0;
      SALES_REPS.push(...reps);
      saveSalesReps();
      return { id: newId, ...newRep };
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const reps = [...getCurrentSalesReps()]; // COPY
      const idx = reps.findIndex((r) => r.id === id);
      if (idx < 0) return null;
      const oldName = reps[idx].name;
      const newName = (data.name || reps[idx].name).trim();
      if (!newName) return null;
      // If renaming, ensure no duplicate
      if (newName.toLowerCase() !== oldName.toLowerCase()) {
        if (reps.some((r, i) => i !== idx && r.name.toLowerCase() === newName.toLowerCase())) {
          return null; // would create duplicate
        }
      }
      reps[idx] = {
        ...reps[idx],
        name: newName,
        email: data.email !== undefined ? data.email : reps[idx].email,
        phone: data.phone !== undefined ? data.phone : reps[idx].phone,
        region: data.region !== undefined ? data.region : reps[idx].region,
        vehicleReg: data.vehicleReg !== undefined ? data.vehicleReg : reps[idx].vehicleReg,
      };
      // Update customers who had the old rep name
      if (oldName !== newName) {
        customers.filter((c) => c.salesRepName === oldName).forEach((c) => (c.salesRepName = newName));
        saveItem("sgf_customers", customers);
      }
      SALES_REPS.length = 0;
      SALES_REPS.push(...reps);
      saveSalesReps();
      return { id, ...reps[idx], oldName };
    },
    toggleActive: ({ id }: { id: number }) => {
      const reps = [...getCurrentSalesReps()]; // COPY
      const idx = reps.findIndex((r) => r.id === id);
      if (idx < 0) return null;
      reps[idx].isActive = !reps[idx].isActive;
      SALES_REPS.length = 0;
      SALES_REPS.push(...reps);
      saveSalesReps();
      return { id, ...reps[idx] };
    },
    delete: ({ id }: { id: number }) => {
      const reps = [...getCurrentSalesReps()]; // COPY
      const idx = reps.findIndex((r) => r.id === id);
      if (idx < 0) return null;
      const deletedName = reps[idx].name;
      reps.splice(idx, 1);
      SALES_REPS.length = 0;
      SALES_REPS.push(...reps);
      saveSalesReps();
      return { success: true, deletedName };
    },
  },

  followUp: {
    list: () => {
      // Show ALL pending follow-ups (sales rep needs to action them)
      return followUps
        .filter((fu) => fu.status === "pending")
        .map((fu) => {
          const order = orders.find((o) => o.id == fu.orderId);
          const customer = customers.find((c) => c.id == fu.customerId);
          return {
            ...fu,
            customer: customer || null,
            order: order ? { ...order, customer: customer || null } : null,
          };
        });
    },
    listAll: (days: number = 10) => {
      // Unified list: sample follow-ups + 10-day no-order follow-ups
      const now = new Date();
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - days);
      const cutoffMs = cutoff.getTime();

      // Sample follow-ups
      const sampleFollowUps = followUps
        .filter((fu) => fu.status === "pending")
        .map((fu) => {
          const order = orders.find((o) => o.id == fu.orderId);
          const customer = customers.find((c) => c.id == fu.customerId);
          return {
            ...fu,
            followUpKind: "sample",
            customer: customer || null,
            order: order ? { ...order, customer: customer || null } : null,
            daysSince: fu.followUpDate
              ? Math.floor((now.getTime() - new Date(fu.followUpDate).getTime()) / 86400000)
              : 0,
          };
        });

      // 10-day no-order follow-ups (computed, not stored)
      const noOrderFollowUps = customers
        .filter((c) => c.isActive === "active")
        .map((c) => {
          const custOrders = orders
            .filter((o) => o.customerId == c.id)
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
          const lastOrder = custOrders[0] || null;
          const lastOrderDate = lastOrder ? new Date(lastOrder.createdAt).getTime() : 0;
          const daysSinceLastOrder = lastOrderDate
            ? Math.floor((Date.now() - lastOrderDate) / 86400000)
            : 999;
          return {
            ...c,
            lastOrder,
            lastOrderDate: lastOrder?.createdAt || null,
            daysSinceLastOrder,
            totalOrders: custOrders.length,
            needsFollowUp: !lastOrder || lastOrderDate < cutoffMs,
          };
        })
        .filter((c) => c.needsFollowUp)
        .map((c) => ({
          id: `noorder-${c.id}`,
          orderId: null,
          customerId: c.id,
          orderNumber: null,
          followUpDate: cutoff.toISOString(),
          status: "pending",
          reason: null,
          expectedOrderDate: null,
          salesRepName: c.salesRepName || "",
          actionType: null,
          title: null,
          scheduledAppointmentId: null,
          createdAt: c.createdAt,
          followUpKind: "no_order",
          customer: c,
          order: null,
          daysSince: c.daysSinceLastOrder,
        }));

      // Combine and sort by days since (most overdue first)
      return [...sampleFollowUps, ...noOrderFollowUps].sort(
        (a, b) => (b.daysSince || 0) - (a.daysSince || 0)
      );
    },
    update: ({ id, status, reason, expectedOrderDate, actionType, title, scheduledAppointmentId }: { id: number; status: string; reason?: string; expectedOrderDate?: string; actionType?: string; title?: string; scheduledAppointmentId?: number }) => {
      const idx = followUps.findIndex((fu) => fu.id == id);
      if (idx >= 0) {
        const oldStatus = followUps[idx].status;
        followUps[idx] = {
          ...followUps[idx],
          status,
          reason: reason !== undefined ? reason : followUps[idx].reason,
          expectedOrderDate: expectedOrderDate !== undefined ? expectedOrderDate : followUps[idx].expectedOrderDate,
          actionType: actionType !== undefined ? actionType : followUps[idx].actionType,
          title: title !== undefined ? title : followUps[idx].title,
          scheduledAppointmentId: scheduledAppointmentId !== undefined ? scheduledAppointmentId : followUps[idx].scheduledAppointmentId,
          updatedAt: new Date().toISOString(),
        };
        saveItem("sgf_followUps", followUps);
        logAudit("UPDATE", "followUp", id, `Follow-up updated: status ${oldStatus} → ${status}${reason ? `, reason: ${reason}` : ""}`);
        return followUps[idx];
      }
      return null;
    },
    getStats: () => ({
      pending: followUps.filter((fu) => fu.status === "pending").length,
      completed: followUps.filter((fu) => fu.status === "completed").length,
      overdue: followUps.filter((fu) => fu.followUpDate < new Date().toISOString() && fu.status === "pending").length,
    }),
  },
  customerFollowUp: {
    getAllFollowUps: () => followUps,
  },

  collections: {
    getOverdueInvoices: () => {
      const now = new Date();
      return getDedupedInvoices()
        .filter((inv) => {
          const isSample = inv.orderType === "sample" || (inv.notes || "").includes("Sample");
          return !isSample && inv.status !== "paid" && inv.status !== "cancelled" && inv.status !== "draft";
        })
        .map((inv) => {
          // Match invoice-page resolution: corporateCustomers first, then customers,
          // then fall back to the embedded customer object on the invoice.
          const customer = corporateCustomers.find((c) => c.id == inv.customerId)
            || customers.find((c) => c.id == inv.customerId);
          // FALLBACK: if customer not found in loaded array, preserve the invoice's
          // own customer object (or customerName) so Sage/PO invoices display correctly.
          const effectiveCustomer = customer || inv.customer || { name: inv.customerName || "" };
          // Use invoiceDate (actual invoice date) not createdAt (import date)
          const invoiceDate = new Date(inv.invoiceDate || inv.createdAt);
          // Calculate due date from payment terms
          const terms = inv.paymentTerms || "30_days";
          const termDays = terms === "30_days" ? 30 : terms === "14_days" ? 14 : terms === "7_days" ? 7 : terms === "cod" ? 0 : 30;
          const dueDate = new Date(invoiceDate);
          dueDate.setDate(dueDate.getDate() + termDays);
          const daysOverdue = Math.max(0, Math.floor((now.getTime() - dueDate.getTime()) / 86400000));
          let bucket = "pre_due";
          if (daysOverdue >= 21) bucket = "days_21_plus";
          else if (daysOverdue >= 11) bucket = "days_11_20";
          else if (daysOverdue >= 6) bucket = "days_6_10";
          else if (daysOverdue >= 3) bucket = "days_3_5";
          else if (daysOverdue >= 1) bucket = "days_1_2";
          else if (daysOverdue === 0) bucket = "due_today";
          const notes = collectionNotes.filter((n) => n.invoiceId == inv.id);
          const latestPromise = collectionPromises
            .filter((p) => p.invoiceId == inv.id)
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0] || null;
          const accountHold = accountHolds.find((h) => h.customerId == inv.customerId && h.status === "active") || null;
          return {
            ...inv,
            customer: effectiveCustomer,
            daysOverdue,
            bucket,
            balanceDue: typeof inv.balanceDue === "number" ? inv.balanceDue : (Number(inv.total || inv.totalAmount || 0) - Number(inv.amountPaid || 0)),
            collectionNotes: notes,
            latestPromise,
            accountHold,
            salesRepName: effectiveCustomer?.salesRepName || inv.customer?.salesRepName || "",
          };
        })
        .filter((inv) => inv.balanceDue > 0)
        .sort((a, b) => b.daysOverdue - a.daysOverdue);
    },
    getDailyReport: () => {
      const today = new Date().toISOString().slice(0, 10);
      const todayActivities = collectionNotes
        .filter((n) => n.createdAt?.startsWith(today))
        .map((n) => ({ ...n, type: n.type || "note" }));
      const byBucket: Record<string, any[]> = {};
      const overdueInvoices = dataService.collections.getOverdueInvoices();
      for (const inv of overdueInvoices) {
        if (!byBucket[inv.bucket]) byBucket[inv.bucket] = [];
        byBucket[inv.bucket].push(inv);
      }
      return { today, generatedAt: new Date().toISOString(), byBucket, todayActivities, summary: { totalOverdue: overdueInvoices.length, totalOutstanding: overdueInvoices.reduce((s, i) => s + i.balanceDue, 0), todayActivities: todayActivities.length } };
    },
    getStats: () => {
      const overdueInvoices = dataService.collections.getOverdueInvoices();
      const totalOutstanding = overdueInvoices.reduce((s, i) => s + i.balanceDue, 0);
      return { totalOutstanding, totalOverdueInvoices: overdueInvoices.length, onHold: accountHolds.filter((h) => h.status === "active").length, pendingPromises: collectionPromises.filter((p) => p.status === "pending").length, totalCollectedToday: 0 };
    },
    getCustomerPaymentHistory: (customerId: number) => {
      return getDedupedInvoices()
        .filter((inv) => inv.customerId == customerId)
        .map((inv) => ({
          ...inv,
          notes: collectionNotes.filter((n) => n.invoiceId == inv.id),
        }))
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    },
    addNote: ({ invoiceId, customerId, type, notes, contactMethod, contactPerson, followUpDate }: any) => {
      // Auto-set follow-up date to 3 days from now if not provided (for call, email, sms, whatsapp, note)
      const autoFollowUpTypes = ["call", "email", "sms", "whatsapp", "note"];
      let finalFollowUpDate = followUpDate || null;
      if (!finalFollowUpDate && autoFollowUpTypes.includes(type)) {
        const d = new Date();
        d.setDate(d.getDate() + 3);
        finalFollowUpDate = d.toISOString().slice(0, 10);
      }
      const note = { id: Date.now() + Math.random(), invoiceId, customerId, type: type || "note", notes, contactMethod: contactMethod || "manual", contactPerson: contactPerson || "", followUpDate: finalFollowUpDate, createdAt: new Date().toISOString() };
      collectionNotes.push(note);
      saveItem("sgf_collectionNotes", collectionNotes);
      logAudit("CREATE", "collectionNote", note.id, `Collection note added for customer #${customerId}${invoiceId ? ` (invoice #${invoiceId})` : ""}: ${notes?.slice(0, 50) || ""}`);
      return note;
    },
    recordPromise: ({ invoiceId, customerId, promiseDate, promisedAmount, notes }: any) => {
      const promise = { id: Date.now() + Math.random(), invoiceId, customerId, promiseDate, promisedAmount: promisedAmount || 0, notes: notes || "", status: "pending", createdAt: new Date().toISOString() };
      collectionPromises.push(promise);
      saveItem("sgf_collectionPromises", collectionPromises);
      logAudit("CREATE", "collectionPromise", promise.id, `Payment promise recorded for customer #${customerId}: R${Number(promisedAmount || 0).toFixed(2)} by ${promiseDate}`);
      return promise;
    },
    placeHold: ({ customerId, reason, notes }: any) => {
      // Remove any existing active hold first
      accountHolds = accountHolds.map((h) => h.customerId == customerId && h.status === "active" ? { ...h, status: "released", releasedAt: new Date().toISOString() } : h);
      const hold = { id: Date.now() + Math.random(), customerId, reason: reason || "Non-payment", notes: notes || "", status: "active", createdAt: new Date().toISOString() };
      accountHolds.push(hold);
      // Also add a collection note
      collectionNotes.push({ id: Date.now() + Math.random(), invoiceId: null, customerId, type: "hold", notes: `Account hold placed: ${reason || "Non-payment"}`, contactMethod: "manual", contactPerson: "", followUpDate: null, createdAt: new Date().toISOString() });
      saveItem("sgf_accountHolds", accountHolds);
      saveItem("sgf_collectionNotes", collectionNotes);
      logAudit("CREATE", "accountHold", hold.id, `Account hold placed for customer #${customerId}: ${reason || "Non-payment"}`);
      return hold;
    },
    releaseHold: ({ holdId }: { holdId: number }) => {
      const idx = accountHolds.findIndex((h) => h.id == holdId);
      if (idx >= 0) {
        accountHolds[idx] = { ...accountHolds[idx], status: "released", releasedAt: new Date().toISOString() };
        collectionNotes.push({ id: Date.now() + Math.random(), invoiceId: null, customerId: accountHolds[idx].customerId, type: "hold", notes: "Account hold released", contactMethod: "manual", contactPerson: "", followUpDate: null, createdAt: new Date().toISOString() });
        saveItem("sgf_accountHolds", accountHolds);
        saveItem("sgf_collectionNotes", collectionNotes);
        logAudit("UPDATE", "accountHold", holdId, `Account hold released for customer #${accountHolds[idx].customerId}`);
      }
      return { success: true };
    },
    getFollowUpsDue: () => {
      const today = new Date().toISOString().slice(0, 10);
      const overdueInvoices = dataService.collections.getOverdueInvoices();
      // Get the latest collection note per customer and check if followUpDate <= today
      const customerFollowUps = [] as any[];
      const custIds = new Set<number>();
      // Get all customers with outstanding balance
      for (const inv of overdueInvoices) {
        if (custIds.has(inv.customerId)) continue;
        custIds.add(inv.customerId);
        const custNotes = collectionNotes
          .filter((n) => n.customerId == inv.customerId)
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        const latestNote = custNotes[0] || null;
        const daysSinceFollowUp = latestNote && latestNote.followUpDate
          ? Math.ceil((new Date(today).getTime() - new Date(latestNote.followUpDate).getTime()) / 86400000)
          : null;
        const needsFollowUp = latestNote && latestNote.followUpDate && latestNote.followUpDate <= today;
        if (needsFollowUp || !latestNote) {
          customerFollowUps.push({
            customer: inv.customer,
            customerId: inv.customerId,
            latestNote,
            daysSinceFollowUp,
            outstandingBalance: inv.customerOutstanding || inv.balanceDue || 0,
            invoices: overdueInvoices.filter((i) => i.customerId == inv.customerId),
            bucket: inv.bucket,
          });
        }
      }
      // Sort: most overdue follow-up first, then no follow-up at all
      return customerFollowUps.sort((a, b) => {
        if (!a.latestNote?.followUpDate) return -1;
        if (!b.latestNote?.followUpDate) return 1;
        return a.latestNote.followUpDate.localeCompare(b.latestNote.followUpDate);
      });
    },
  },

  sampleReport: {
    getByCustomer: ({ customerId }: { customerId: number }) => {
      const customerOrders = orders.filter((o) => o.customerId == customerId && o.orderType === "sample");
      const report = customerOrders.flatMap((o) =>
        (o.items || []).map((item: any) => {
          const product = products.find((p) => p.id == item.stockItemId);
          const invoice = invoices.find((i) => i.orderId == o.id);
          const unitCost = Number(item.unitPrice || product?.corporatePrice || 0);
          const lineSubtotal = unitCost * item.quantity;
          const lineVat = lineSubtotal * 0.15;
          const lineTotal = lineSubtotal + lineVat;
          return {
            productCode: product?.productCode || "",
            productName: product?.productName || "Unknown",
            dateTaken: o.createdAt,
            orderNumber: o.orderNumber,
            invoiceNumber: invoice?.invoiceNumber || "N/A",
            quantity: item.quantity,
            unitCost,
            subtotal: lineSubtotal,
            vatAmount: lineVat,
            totalCost: lineTotal,
          };
        })
      );
      const grandSubtotal = report.reduce((sum, r) => sum + r.subtotal, 0);
      const grandVat = report.reduce((sum, r) => sum + r.vatAmount, 0);
      const grandTotal = report.reduce((sum, r) => sum + r.totalCost, 0);
      return { items: report, grandSubtotal, grandVat, grandTotal };
    },
    getAll: () => {
      const sampleOrders = orders.filter((o) => o.orderType === "sample");
      const report = [] as any[];
      for (const customer of [...customers].sort((a, b) => (a.name || "").localeCompare(b.name || ""))) {
        const custSamples = sampleOrders.filter((o) => o.customerId == customer.id);
        if (custSamples.length === 0) continue;
        const items = custSamples.flatMap((o) =>
          (o.items || []).map((item: any) => {
            const product = products.find((p) => p.id == item.stockItemId);
            const invoice = invoices.find((i) => i.orderId == o.id);
            const unitCost = Number(item.unitPrice || product?.corporatePrice || 0);
            const lineSubtotal = unitCost * item.quantity;
            const lineVat = lineSubtotal * 0.15;
            const lineTotal = lineSubtotal + lineVat;
            return {
              productCode: product?.productCode || "",
              productName: product?.productName || "Unknown",
              dateTaken: o.createdAt,
              orderNumber: o.orderNumber,
              invoiceNumber: invoice?.invoiceNumber || "N/A",
              quantity: item.quantity,
              unitCost,
              subtotal: lineSubtotal,
              vatAmount: lineVat,
              totalCost: lineTotal,
            };
          })
        );
        const totalSubtotal = items.reduce((sum, item) => sum + item.subtotal, 0);
        const totalVat = items.reduce((sum, item) => sum + item.vatAmount, 0);
        const totalCost = items.reduce((sum, item) => sum + item.totalCost, 0);
        report.push({
          customerId: customer.id,
          customerName: customer.name,
          customerCode: customer.customerCode,
          salesRepName: customer.salesRepName || "Unassigned",
          items,
          totalSubtotal,
          totalVat,
          totalCost,
          sampleCount: custSamples.length,
        });
      }
      const grandSubtotal = report.reduce((sum, r) => sum + r.totalSubtotal, 0);
      const grandVat = report.reduce((sum, r) => sum + r.totalVat, 0);
      const grandTotal = report.reduce((sum, r) => sum + r.totalCost, 0);
      return { customers: report, grandSubtotal, grandVat, grandTotal };
    },
  },

  dashboard: {
    stats: () => ({
      totalRevenue: invoices.filter((i) => !i.notes?.includes("Sample")).reduce((s, i) => s + Number(i.total || i.totalAmount || 0), 0),
      totalOrders: orders.filter((o) => o.orderType !== "sample").length,
      totalCustomers: customers.length,
      lowStockItems: products.filter((p) => p.status === "low_stock" || p.status === "out_of_stock").length,
      pendingOrders: orders.filter((o) => o.status === "pending").length,
      readyForDelivery: orders.filter((o) => o.status === "ready").length,
      overdueInvoices: invoices.filter((i) => i.status === "overdue").length,
      recentOrders: orders.filter((o) => o.orderType !== "sample").slice(-5).reverse(),
    }),
  },

  audit: {
    list: () => auditLog,
    getCustomerDeletions: () => auditLog.filter((entry) => entry.entityType === "customer" && entry.action === "DELETE"),
    getAddressChanges: () => auditLog.filter((entry) => entry.action === "UPDATE_ADDRESS"),
    getStats: () => ({
      totalEntries: auditLog.length,
      byAction: auditLog.reduce((acc: Record<string, number>, entry: any) => {
        acc[entry.action] = (acc[entry.action] || 0) + 1;
        return acc;
      }, {}),
      byEntityType: auditLog.reduce((acc: Record<string, number>, entry: any) => {
        acc[entry.entityType] = (acc[entry.entityType] || 0) + 1;
        return acc;
      }, {}),
      last7Days: auditLog.filter((e: any) => e.timestamp && new Date(e.timestamp) > new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)).length,
    }),
    getFullTrail: () => auditLog,
    getMissedAppointments: () => {
      const now = new Date();
      return appointments.filter((a: any) => {
        const apptDate = a.date ? new Date(a.date) : null;
        const isPast = apptDate && apptDate < now;
        const status = a.status?.toLowerCase() || "";
        return isPast && (status === "no_show" || status === "cancelled" || status === "missed" || status === "pending");
      });
    },
    getCheckInReport: () => {
      const today = new Date().toISOString().split("T")[0];
      return {
        today: checkins.filter((c: any) => c.date?.startsWith(today)).length,
        total: checkins.length,
        byUser: checkins.reduce((acc: Record<string, number>, c: any) => {
          const user = c.userName || c.userId || "Unknown";
          acc[user] = (acc[user] || 0) + 1;
          return acc;
        }, {}),
      };
    },
  },
  systemLogs: {
    list: () => systemLogs,
    getByCategory: (cat: string) => systemLogs.filter((e) => e.category === cat),
    getByLevel: (level: string) => systemLogs.filter((e) => e.level === level),
    getSummary: () => ({
      total: systemLogs.length,
      byLevel: systemLogs.reduce((acc: Record<string, number>, e: any) => {
        acc[e.level] = (acc[e.level] || 0) + 1;
        return acc;
      }, {}),
      byCategory: systemLogs.reduce((acc: Record<string, number>, e: any) => {
        acc[e.category] = (acc[e.category] || 0) + 1;
        return acc;
      }, {}),
    }),
  },

  /* ─── User Management with Roles ─── */
  user: {
    list: () => users,
    getById: (id: number) => users.find((u) => u.id == id) || null,
    getByName: (name: string) => users.find((u) => u.name?.toLowerCase() === name.toLowerCase() && u.isActive !== false) || null,
    authenticate: ({ name, pin }: { name: string; pin: string }) => {
      const DEFAULT_USERS = [
        { id: 1, name: "Collin", email: "", role: "super_admin", pin: "2580", isActive: true },
        { id: 2, name: "Adeli", email: "", role: "sales_rep", pin: "1111", isActive: true },
        { id: 3, name: "Inhouse", email: "", role: "sales_rep", pin: "2222", isActive: true },
        { id: 4, name: "Michael", email: "", role: "sales_rep", pin: "3333", isActive: true },
        { id: 5, name: "Nkosana", email: "", role: "sales_rep", pin: "4444", isActive: true },
        { id: 6, name: "Tebogo Bila", email: "", role: "sales_rep", pin: "6666", isActive: true },
        { id: 7, name: "Aggie", email: "", role: "admin", pin: "1018", isActive: true },
        { id: 8, name: "Ronald", email: "", role: "super_admin", pin: "2581", isActive: true },
        { id: 9, name: "Jolene", email: "", role: "admin", pin: "7777", isActive: true },
        { id: 10, name: "David", email: "", role: "super_admin", pin: "8888", isActive: true },
      ];

      // Firebase RTDB auto-converts numeric strings to numbers (e.g. "2580" → 2580).
      // After sync/merge the PIN may be a number, but the login form sends a string.
      // Use String() on both sides so 2580 (number) matches "2580" (string).
      const typedPin = String(pin);

      // Try 1: in-memory users array
      let found = users.find((x: any) => x.name?.toLowerCase() === name.toLowerCase() && String(x.pin) === typedPin && x.isActive !== false);

      // Try 2: localStorage direct read (this now includes users synced from Firebase via syncFromCloud)
      if (!found) {
        try {
          const raw = getStorageItem("sgf_users");
          if (raw) {
            const stored = JSON.parse(raw);
            found = stored.find((x: any) => x.name?.toLowerCase() === name.toLowerCase() && String(x.pin) === typedPin && x.isActive !== false);
          }
        } catch { /* ignore */ }
      }

      // Try 3: hardcoded defaults — BUT only if the user does NOT exist in stored
      // data with a different PIN. This prevents old hardcoded PINs from working
      // after a PIN has been changed via User Management.
      if (!found) {
        // Check if this user exists in stored data with a DIFFERENT PIN.
        // If so, the old hardcoded PIN must NOT be allowed.
        let storedUserWithDifferentPin: any = null;
        try {
          const raw = getStorageItem("sgf_users");
          if (raw) {
            const stored = JSON.parse(raw);
            storedUserWithDifferentPin = stored.find(
              (x: any) => x.name?.toLowerCase() === name.toLowerCase() && String(x.pin) !== typedPin && x.isActive !== false
            );
          }
        } catch { /* ignore */ }

        // Also check in-memory users for same-name-different-PIN
        const memUserWithDifferentPin = users.find(
          (x: any) => x.name?.toLowerCase() === name.toLowerCase() && String(x.pin) !== typedPin && x.isActive !== false
        );

        if (!storedUserWithDifferentPin && !memUserWithDifferentPin) {
          found = DEFAULT_USERS.find((x: any) => x.name?.toLowerCase() === name.toLowerCase() && String(x.pin) === typedPin && x.isActive !== false);
          // Do NOT re-add missing default users here — if an admin deleted a user,
          // they must stay deleted. Re-adding causes "jumping back" bug.
          // Defaults are only injected on first app load when users array is empty.
        }
      }

      if (!found) return null;
      const hardcoded = DEFAULT_USERS.find((u) => u.id == found.id || u.name.toLowerCase() === found.name?.toLowerCase());
      const resolvedPin = found.pin != null ? found.pin : hardcoded?.pin;
      return { id: found.id, name: found.name, email: found.email, role: found.role, pin: resolvedPin };
    },
    create: (data: any) => {
      const newUser = { ...data, id: Date.now(), isActive: true, createdAt: new Date().toISOString() };
      users.push(newUser);
      saveItem("sgf_users", users);
      logAudit("CREATE", "user", newUser.id, `Created user: ${newUser.name} (${newUser.role})`);
      return newUser;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = users.findIndex((u) => u.id == id);
      if (idx >= 0) {
        const oldUser = users[idx];
        // Never allow changing a super_admin's role away from super_admin via update
        if (users[idx].role === "super_admin" && data.role && data.role !== "super_admin") {
          const superAdminCount = users.filter((u) => u.role === "super_admin").length;
          if (superAdminCount <= 1) {
            delete data.role;
          }
        }
        users[idx] = { ...users[idx], ...data, updatedAt: new Date().toISOString() };
        saveItem("sgf_users", users);
        logAudit("UPDATE", "user", id, `User updated: ${oldUser.name}${data.role && data.role !== oldUser.role ? ` (role: ${oldUser.role} → ${data.role})` : ""}`);
        return users[idx];
      }
      return null;
    },
    delete: ({ id }: { id: number }) => {
      const target = users.find((u) => u.id == id);
      if (target?.role === "super_admin") {
        const superAdminCount = users.filter((u) => u.role === "super_admin").length;
        if (superAdminCount <= 1) return { success: false, error: "Cannot delete the last super admin" };
      }
      users = users.filter((u) => u.id != id);
      saveItem("sgf_users", users);
      logAudit("DELETE", "user", id, `User deleted: ${target?.name || "Unknown"}`);
      return { success: true };
    },
    toggleActive: ({ id }: { id: number }) => {
      const idx = users.findIndex((u) => u.id == id);
      if (idx >= 0) {
        if (users[idx].role === "super_admin" && users[idx].isActive !== false) {
          const activeSuperAdminCount = users.filter((u) => u.role === "super_admin" && u.isActive !== false).length;
          if (activeSuperAdminCount <= 1) return { success: false, error: "Cannot deactivate the last active super admin" };
        }
        const userName = users[idx].name;
        const wasActive = users[idx].isActive !== false;
        users[idx].isActive = users[idx].isActive === false ? true : false;
        saveItem("sgf_users", users);
        logAudit("TOGGLE_ACTIVE", "user", id, `User ${userName} ${wasActive ? "deactivated" : "activated"}`);
        return { success: true, isActive: users[idx].isActive };
      }
      return { success: false };
    },
    resetPin: ({ id, pin }: { id: number; pin: string }) => {
      const idx = users.findIndex((u) => u.id == id);
      if (idx >= 0) {
        users[idx].pin = pin;
        users[idx].updatedAt = new Date().toISOString();
        saveItem("sgf_users", users);
        logAudit("RESET_PIN", "user", id, `PIN reset for user: ${users[idx].name}`);
        return { success: true };
      }
      return { success: false };
    },
  },

  // ═══════════════════════════════════════════════════════════════
  //  CORPORATE MODULE
  // ═══════════════════════════════════════════════════════════════
  corporateCustomer: {
    list: () => corporateCustomers,
    listByCompany: (company: string) => corporateCustomers.filter((c) => c.company === company || (!c.company && company === "sgf")),
    getById: (id: number) => corporateCustomers.find((c) => c.id == id) || null,
    create: (data: any) => {
      const linkedId = data.linkedCustomerId ? Number(data.linkedCustomerId) : null;
      const useId = linkedId || Date.now();

      const newItem = {
        ...data,
        company: data.company || "sgf",
        id: useId,
        isActive: data.isActive !== undefined ? data.isActive : true,
        creditLimit: data.creditLimit !== undefined ? Number(data.creditLimit) : 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      corporateCustomers.push(newItem);
      saveItem("sgf_corporateCustomers", corporateCustomers);
      logAudit("CREATE", "corporateCustomer", newItem.id, `Corporate customer created: ${newItem.name}`);

      if (linkedId) {
        // Reuse the existing normal customer id — update it in place instead of creating a duplicate
        const existingIdx = customers.findIndex((c) => c.id == linkedId);
        if (existingIdx >= 0) {
          const orig = customers[existingIdx];
          customers[existingIdx] = {
            ...orig,
            name: newItem.name || orig.name,
            customerCode: newItem.code || orig.customerCode || orig.code || "",
            contactPerson: newItem.contactPerson || orig.contactPerson || "",
            email: newItem.email || orig.email || "",
            phone: newItem.phone || orig.phone || "",
            physicalAddress: newItem.deliveryAddress || orig.physicalAddress || "",
            city: newItem.city || orig.city || "",
            province: newItem.province || orig.province || "",
            postalCode: newItem.postalCode || orig.postalCode || "",
            vatNumber: newItem.vatNumber || orig.vatNumber || "",
            paymentTerms: newItem.paymentTerms || orig.paymentTerms || "30_days",
            priceTier: "corporate",
            isCorporate: true,
            company: newItem.company || orig.company || "sgf",
            notes: newItem.notes || orig.notes || "",
            salesRepName: newItem.salesRepName || orig.salesRepName || "",
            isActive: newItem.isActive,
            creditLimit: newItem.creditLimit,
            updatedAt: newItem.updatedAt,
          };
        } else {
          // Fallback: linked customer not found, create new synced copy
          customers.push({
            id: newItem.id,
            name: newItem.name,
            customerCode: newItem.code || `CORP-${newItem.id.toString().slice(-4)}`,
            contactPerson: newItem.contactPerson || "",
            email: newItem.email || "",
            phone: newItem.phone || "",
            physicalAddress: newItem.deliveryAddress || "",
            city: newItem.city || "",
            province: newItem.province || "",
            postalCode: newItem.postalCode || "",
            vatNumber: newItem.vatNumber || "",
            paymentTerms: newItem.paymentTerms || "30_days",
            priceTier: "corporate",
            isCorporate: true,
            company: newItem.company || "sgf",
            notes: newItem.notes || "",
            salesRepName: newItem.salesRepName || "",
            isActive: newItem.isActive,
            creditLimit: newItem.creditLimit,
            createdAt: newItem.createdAt,
            updatedAt: newItem.updatedAt,
          });
        }
      } else {
        // No linked customer — create synced copy as before
        customers.push({
          id: newItem.id,
          name: newItem.name,
          customerCode: newItem.code || `CORP-${newItem.id.toString().slice(-4)}`,
          contactPerson: newItem.contactPerson || "",
          email: newItem.email || "",
          phone: newItem.phone || "",
          physicalAddress: newItem.deliveryAddress || "",
          city: newItem.city || "",
          province: newItem.province || "",
          postalCode: newItem.postalCode || "",
          vatNumber: newItem.vatNumber || "",
          paymentTerms: newItem.paymentTerms || "30_days",
          priceTier: "corporate",
          isCorporate: true,
          company: newItem.company || "sgf",
          notes: newItem.notes || "",
          salesRepName: newItem.salesRepName || "",
          isActive: newItem.isActive,
          creditLimit: newItem.creditLimit,
          createdAt: newItem.createdAt,
          updatedAt: newItem.updatedAt,
        });
      }
      saveItem("sgf_customers", customers);
      return newItem;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = corporateCustomers.findIndex((c) => c.id == id);
      if (idx >= 0) {
        corporateCustomers[idx] = { ...corporateCustomers[idx], ...data, updatedAt: new Date().toISOString() };
        saveItem("sgf_corporateCustomers", corporateCustomers);
        // Sync updates to main customers list
        const cIdx = customers.findIndex((c) => c.id == id && c.isCorporate);
        if (cIdx >= 0) {
          customers[cIdx] = {
            ...customers[cIdx],
            name: data.name ?? customers[cIdx].name,
            customerCode: data.code ?? customers[cIdx].customerCode,
            contactPerson: data.contactPerson ?? customers[cIdx].contactPerson,
            email: data.email ?? customers[cIdx].email,
            phone: data.phone ?? customers[cIdx].phone,
            physicalAddress: data.deliveryAddress ?? customers[cIdx].physicalAddress,
            city: data.city ?? customers[cIdx].city,
            province: data.province ?? customers[cIdx].province,
            postalCode: data.postalCode ?? customers[cIdx].postalCode,
            vatNumber: data.vatNumber ?? customers[cIdx].vatNumber,
            paymentTerms: data.paymentTerms ?? customers[cIdx].paymentTerms,
            company: data.company ?? customers[cIdx].company,
            notes: data.notes ?? customers[cIdx].notes,
            salesRepName: data.salesRepName ?? customers[cIdx].salesRepName,
            isActive: data.isActive !== undefined ? data.isActive : customers[cIdx].isActive,
            creditLimit: data.creditLimit !== undefined ? Number(data.creditLimit) : customers[cIdx].creditLimit,
            updatedAt: new Date().toISOString(),
          };
          saveItem("sgf_customers", customers);
        }
        logAudit("UPDATE", "corporateCustomer", id, `Corporate customer updated: ${corporateCustomers[idx].name}`);
        return corporateCustomers[idx];
      }
      return null;
    },
    delete: (id: number) => {
      corporateCustomers = corporateCustomers.filter((c) => c.id !== id);
      saveItem("sgf_corporateCustomers", corporateCustomers);
      // Also remove from main customers list
      customers = customers.filter((c) => !(c.id == id && c.isCorporate));
      saveItem("sgf_customers", customers);
      logAudit("DELETE", "corporateCustomer", id, `Corporate customer deleted`);
      return { success: true };
    },
  },

  purchaseOrder: {
    list: () => purchaseOrders,
    listByCompany: (company: string) => purchaseOrders.filter((po) => po.company === company || (!po.company && company === "sgf")),
    getById: (id: number) => purchaseOrders.find((po) => po.id == id) || null,
    create: (data: any) => {
      // CUSTOMER CHECK: validate corporate customer status, credit limit, and COD overdue rules
      const check = checkCorporateCustomerCanOrder(
        data.corporateCustomerId,
        data.superAdminOverride === true
      );
      if (check.blocked) {
        throw new Error(check.reason);
      }

      // Auto-inherit company from linked corporate customer if not explicitly set
      let company = data.company;
      const corpCustomer = corporateCustomers.find((c) => c.id == data.corporateCustomerId);
      if (!company && corpCustomer?.company) company = corpCustomer.company;
      // Calculate total from lineItems (same pattern as order total + invoice generation)
      const items = data.lineItems || [];
      const subtotal = items.reduce((sum: number, item: any) => sum + ((item.quantity || 0) * (item.unitPrice || 0)), 0);
      const vatRate = corpCustomer?.vatExempt ? 0 : 0.15;
      const total = subtotal * (1 + vatRate);
      const newItem = {
        ...data,
        company: company || "sgf",
        id: Date.now(),
        status: data.status || "received",
        salesRepName: corpCustomer?.salesRepName || "",
        total: Math.round(total * 100) / 100,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      purchaseOrders.push(newItem);
      saveItem("sgf_purchaseOrders", purchaseOrders);
      logAudit("CREATE", "purchaseOrder", newItem.id, `Purchase order created: ${newItem.poNumber || "PO"}`);
      return newItem;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = purchaseOrders.findIndex((po) => po.id == id);
      if (idx >= 0) {
        const merged = { ...purchaseOrders[idx], ...data, updatedAt: new Date().toISOString() };
        // Recalculate total if lineItems changed (same pattern as order update)
        if (data.lineItems) {
          const corpCustomer = corporateCustomers.find((c) => c.id == merged.corporateCustomerId);
          const items = merged.lineItems || [];
          const subtotal = items.reduce((sum: number, item: any) => sum + ((item.quantity || 0) * (item.unitPrice || 0)), 0);
          const vatRate = corpCustomer?.vatExempt ? 0 : 0.15;
          merged.total = Math.round(subtotal * (1 + vatRate) * 100) / 100;
        }
        // Update salesRepName if corporateCustomerId changed
        if (data.corporateCustomerId) {
          const corpCustomer = corporateCustomers.find((c) => c.id == data.corporateCustomerId);
          merged.salesRepName = corpCustomer?.salesRepName || "";
        }
        purchaseOrders[idx] = merged;
        saveItem("sgf_purchaseOrders", purchaseOrders);
        logAudit("UPDATE", "purchaseOrder", id, `Purchase order updated: ${purchaseOrders[idx].poNumber || "PO"}`);
        return purchaseOrders[idx];
      }
      return null;
    },
    updateStatus: ({ id, status }: { id: number; status: string }) => {
      const idx = purchaseOrders.findIndex((po) => po.id == id);
      if (idx >= 0) {
        const oldStatus = purchaseOrders[idx].status;
        purchaseOrders[idx].status = status;
        purchaseOrders[idx].updatedAt = new Date().toISOString();
        saveItem("sgf_purchaseOrders", purchaseOrders);
        // Activate linked invoice when PO is fulfilled
        if (status === "fulfilled") {
          activateInvoiceFromPO(id);
        }
        logAudit("UPDATE", "purchaseOrder", id, `Purchase order status changed: ${purchaseOrders[idx].poNumber || "PO"} ${oldStatus} → ${status}`);
        return purchaseOrders[idx];
      }
      return null;
    },
    delete: (id: number) => {
      const po = purchaseOrders.find((p) => p.id == id);
      purchaseOrders = purchaseOrders.filter((po) => po.id !== id);
      saveItem("sgf_purchaseOrders", purchaseOrders);
      logAudit("DELETE", "purchaseOrder", id, `Purchase order deleted: ${po?.poNumber || "PO"}`);
      return { success: true };
    },
  },

  barrel: {
    list: () => barrels,
    listByPurchaseOrder: (poId: number) => barrels.filter((b) => b.purchaseOrderId === poId),
    getById: (id: number) => barrels.find((b) => b.id == id) || null,
    create: (data: any) => {
      // Auto-inherit company from linked PO if not explicitly set
      let company = data.company;
      if (!company && data.purchaseOrderId) {
        const po = purchaseOrders.find((p) => p.id == data.purchaseOrderId);
        if (po?.company) company = po.company;
      }
      const newItem = {
        ...data,
        company: company || "sgf",
        id: Date.now(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      barrels.push(newItem);
      saveItem("sgf_barrels", barrels);
      return newItem;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = barrels.findIndex((b) => b.id == id);
      if (idx >= 0) {
        barrels[idx] = { ...barrels[idx], ...data, updatedAt: new Date().toISOString() };
        saveItem("sgf_barrels", barrels);
        return barrels[idx];
      }
      return null;
    },
    delete: (id: number) => {
      barrels = barrels.filter((b) => b.id !== id);
      saveItem("sgf_barrels", barrels);
      return { success: true };
    },
  },

  coc: {
    list: () => certificatesOfCompliance,
    listByBarrel: (barrelId: number) => certificatesOfCompliance.filter((c) => c.barrelId == barrelId),
    listByPurchaseOrder: (poId: number) => certificatesOfCompliance.filter((c) => c.purchaseOrderId == poId),
    listByInvoice: (invoiceId: number) => certificatesOfCompliance.filter((c) => c.invoiceId == invoiceId || c.invoiceNumber == invoiceId),
    getById: (id: number) => certificatesOfCompliance.find((c) => c.id == id) || null,
    generateForInvoice: (invoiceId: number) => {
      const inv = invoices.find((i) => i.id == invoiceId);
      if (!inv) return [];
      // Remove any existing COCs for this invoice
      certificatesOfCompliance = certificatesOfCompliance.filter((c) => c.invoiceId != invoiceId);
      const customerRecord = customers.find((c) => c.id == inv.customerId);
      const now = new Date();
      const mfgDateStr = now.toLocaleDateString("en-GB");
      const useByDate = new Date(now.getFullYear() + 2, now.getMonth(), now.getDate());
      const useByStr = useByDate.toLocaleDateString("en-GB");
      const batchPrefix = `${String(now.getDate()).padStart(2, "0")}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getFullYear()).slice(-2)}`;
      const lotPrefix = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;

      // Helper: extract meaningful keywords from a string
      function getKeywords(text: string): string[] {
        return String(text).toLowerCase()
          .replace(/[^a-z0-9\/\s]/g, " ") // keep slashes for sizes like 26/28
          .split(/\s+/)
          .filter((w) => w.length >= 2 && !["of","the","a","an","to","in","for","with","and","or","per","kg","m","mm"].includes(w));
      }

      // Helper: extract color hint from description (last word if it's a color)
      function extractColorFromDesc(desc: string): string | null {
        const colorWords = ["white", "red", "brown", "black", "beige", "green", "blue", "yellow", "pink", "grey", "gray", "natural", "mixed", "calico"];
        const words = String(desc).toLowerCase().trim().split(/\s+/);
        const lastWord = words[words.length - 1];
        if (colorWords.includes(lastWord)) return lastWord.charAt(0).toUpperCase() + lastWord.slice(1);
        // Also check any word in the description
        for (const w of words) {
          if (colorWords.includes(w)) return w.charAt(0).toUpperCase() + w.slice(1);
        }
        return null;
      }

      // Helper: find product by stockItemId, productCode, or fuzzy description match
      function findProductForItem(it: any) {
        // 1. Exact match by stockItemId
        if (it.stockItemId != null) {
          const byId = products.find((p) => p.id == it.stockItemId);
          if (byId) return byId;
        }
        // 2. Exact match by productCode
        if (it.productCode) {
          const byCode = products.find((p) => p.productCode === it.productCode);
          if (byCode) return byCode;
        }
        // 3. Exact match by productName
        if (it.productName) {
          const nameNorm = String(it.productName).toLowerCase().trim();
          const byName = products.find((p) => {
            const pNameNorm = String(p.productName || "").toLowerCase().trim();
            return pNameNorm === nameNorm;
          });
          if (byName) return byName;
        }
        // 4. Substring match in both directions
        if (it.description) {
          const descNorm = String(it.description).toLowerCase().trim();
          // Find product whose name is contained in the description
          const byDescContainsName = products.find((p) => {
            const nameNorm = String(p.productName || "").toLowerCase().trim();
            return nameNorm.length > 3 && descNorm.includes(nameNorm);
          });
          if (byDescContainsName) return byDescContainsName;
          // Find product whose name contains the description
          const byNameContainsDesc = products.find((p) => {
            const nameNorm = String(p.productName || "").toLowerCase().trim();
            return descNorm.length > 3 && nameNorm.includes(descNorm);
          });
          if (byNameContainsDesc) return byNameContainsDesc;
        }
        // 5. Fuzzy word matching - score products by keyword overlap
        const searchText = it.description || it.productName || "";
        const searchWords = getKeywords(searchText);
        if (searchWords.length > 0) {
          let bestProduct: any = null;
          let bestScore = 0;
          for (const p of products) {
            const prodWords = getKeywords(p.productName || "");
            const matches = searchWords.filter((sw) => prodWords.some((pw) => pw.includes(sw) || sw.includes(pw)));
            const score = matches.length / Math.max(searchWords.length, prodWords.length, 1);
            if (score > bestScore) {
              bestScore = score;
              bestProduct = p;
            }
          }
          if (bestScore >= 0.4 && bestProduct) return bestProduct; // at least 40% word overlap
        }
        return null;
      }

      const newCOCs = (inv.items || []).map((it: any, idx: number) => {
        const product = findProductForItem(it);
        const qtyBundles = it.quantity || 0;
        const isSheep = (product?.species || product?.category || "").toLowerCase().includes("sheep");
        const animalName = isSheep ? "sheep" : "hog";
        const casingType = (product?.category || "").toLowerCase().includes("long") ? "LONG" :
                           (product?.category || "").toLowerCase().includes("short") ? "SHORT" : "LONG";
        const size = product?.size || "";
        const calibration = size || "-";
        const strands = product?.strands || "";
        const qtyStrands = strands ? `${strands} strands / bundle` : "13 strands / bundle";
        const length = strands && strands.includes("90") ? "Minimum 90 to 91m/bundle" :
                       strands && strands.includes("30") ? "Minimum 30m/bundle" : "Minimum 90 to 91m/bundle";
        const stuffingCapacity = qtyBundles <= 150 ? "44kg average / bundle" : "58kg average / bundle";
        const sgfProductCode = product?.productCode || it.productCode || "";
        const productDesc = it.description || product?.productName || it.productName || "";
        // Extract color from invoice description if product color doesn't match
        const descColor = extractColorFromDesc(it.description || "");
        const cocColour = descColor || product?.color || "White / Beige color";

        return {
          id: Date.now() + idx,
          invoiceId,
          invoiceNumber: inv.invoiceNumber || "",
          orderNumber: inv.orderNumber || "",
          poNumber: inv.poNumber || "",
          customerId: inv.customerId,
          customerName: customerRecord?.name || inv.customer?.name || "",
          company: inv.company || "sgf",
          // Corporate-style COC fields
          recircleProductCode: sgfProductCode,
          customerProductCode: sgfProductCode, // regular customers use same SGF code
          productDescription: productDesc,
          batchNumber: `${batchPrefix}-${String(idx + 1).padStart(3, "0")}`,
          lotSealNumber: `${lotPrefix}-${String(idx + 1).padStart(3, "0")}`,
          manufacturingDate: mfgDateStr,
          useByDate: useByStr,
          barrelNumber: `Total: ${qtyBundles} Bundles`,
          quantityBundles: qtyBundles,
          calibration,
          length,
          qtyStrands,
          stuffingCapacity,
          odour: "No off odors to be present",
          colour: cocColour,
          packing: "Bundles packed in barrels of 150 or 200",
          countryOfOrigin: "South Africa",
          status: "Non HALAAL",
          casingType,
          animalType: animalName,
          cleaningProcess: "Collect small intestines from Abattoir. Manure stripped by hand. Mucosa is removed, through a series of soaking and feeding through a combination of rollers. Final: Quality control, calibration and measuring processed. Product salted and stored in plastic drums ready for delivery.",
          handlingStorage: "Casings to be handled, transported, packed, selected and dispatched in conformance with Good Manufacturing Practice. Casing supplier to store casings in salt, and at ambient/cool temperature. End user to store casings under refrigerated conditions and use within 10-12 months (Opened/Unopened) of receiving it.",
          cocDate: now.toISOString(),
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        };
      });

      certificatesOfCompliance.push(...newCOCs);
      saveItem("sgf_certificatesOfCompliance", certificatesOfCompliance);
      saveItem("sgf_cocs", certificatesOfCompliance);
      return newCOCs;
    },
    create: (data: any) => {
      let company = data.company;
      if (!company && data.barrelId) {
        const b = barrels.find((br) => br.id == data.barrelId);
        if (b?.company) company = b.company;
      }
      if (!company && data.purchaseOrderId) {
        const po = purchaseOrders.find((p) => p.id == data.purchaseOrderId);
        if (po?.company) company = po.company;
      }
      const newItem = {
        ...data,
        company: company || "sgf",
        id: Date.now(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      certificatesOfCompliance.push(newItem);
      saveItem("sgf_certificatesOfCompliance", certificatesOfCompliance);
      saveItem("sgf_cocs", certificatesOfCompliance);
      return newItem;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = certificatesOfCompliance.findIndex((c) => c.id == id);
      if (idx >= 0) {
        certificatesOfCompliance[idx] = { ...certificatesOfCompliance[idx], ...data, updatedAt: new Date().toISOString() };
        saveItem("sgf_certificatesOfCompliance", certificatesOfCompliance);
        saveItem("sgf_cocs", certificatesOfCompliance);
        return certificatesOfCompliance[idx];
      }
      return null;
    },
    delete: (id: number) => {
      certificatesOfCompliance = certificatesOfCompliance.filter((c) => c.id != id);
      saveItem("sgf_certificatesOfCompliance", certificatesOfCompliance);
      saveItem("sgf_cocs", certificatesOfCompliance);
      return { success: true };
    },
    /** Atomically delete all existing COCs for a PO and create new ones.
     *  Prevents race conditions from rapid-fire individual creates/deletes.
     *  Preserves batch numbers and product codes for existing COCs.
     *  All COCs created in a single batch with unique sequential IDs. */
    bulkGenerateForPO: (poId: number, cocDataList: any[], deleteOrphanIds: number[] = []) => {
      // 1. Remove orphaned COCs (packing list lines that no longer exist)
      // Use string comparison because Firebase converts number IDs to strings
      const orphanIdSet = new Set(deleteOrphanIds.map((id) => String(id)));
      if (deleteOrphanIds.length > 0) {
        certificatesOfCompliance = certificatesOfCompliance.filter((c) => !orphanIdSet.has(String(c.id)));
      }

      // 2. Remove all existing COCs for this PO — the new list is complete
      // Use loose equality (==) because Firebase may convert number IDs to strings
      certificatesOfCompliance = certificatesOfCompliance.filter((c) => c.purchaseOrderId != poId);

      // 3. Create all new COCs with guaranteed unique sequential IDs
      const created: any[] = [];
      const baseTime = Date.now();
      for (let i = 0; i < cocDataList.length; i++) {
        const data = cocDataList[i];
        const company = data.company || (() => {
          const po = purchaseOrders.find((p) => p.id == poId);
          return po?.company || "sgf";
        })();
        const newCOC = {
          ...data,
          company,
          id: baseTime + i, // sequential IDs, guaranteed unique
          createdAt: data.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        certificatesOfCompliance.push(newCOC);
        created.push(newCOC);
      }

      // 4. Save ONCE to localStorage — atomic write (both keys)
      saveItem("sgf_certificatesOfCompliance", certificatesOfCompliance);
      saveItem("sgf_cocs", certificatesOfCompliance);
      return created;
    },
  },

  // ═══════════════════════════════════════════════════════════════
  //  PACKING LIST LINES (factory-filled barrel packing lines)
  // ═══════════════════════════════════════════════════════════════
  packingList: {
    list: () => packingListLines,
    listByPurchaseOrder: (poId: number) => packingListLines.filter((pl) => pl.purchaseOrderId === poId),
    getById: (id: number) => packingListLines.find((pl) => pl.id == id) || null,
    create: (data: any) => {
      const newItem = {
        ...data,
        id: Date.now(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      packingListLines.push(newItem);
      saveItem("sgf_packingListLines", packingListLines);
      return newItem;
    },
    update: ({ id, data }: { id: number; data: any }) => {
      const idx = packingListLines.findIndex((pl) => pl.id == id);
      if (idx >= 0) {
        packingListLines[idx] = { ...packingListLines[idx], ...data, updatedAt: new Date().toISOString() };
        saveItem("sgf_packingListLines", packingListLines);
        return packingListLines[idx];
      }
      return null;
    },
    delete: (id: number) => {
      packingListLines = packingListLines.filter((pl) => pl.id !== id);
      saveItem("sgf_packingListLines", packingListLines);
      return { success: true };
    },
  },

  /** Generate an invoice from a Purchase Order (corporate customer).
   *  Exposed on dataService so localLink can call it via dataService.generateInvoiceForPO */
  generateInvoiceForPO: (poId: number) => {
    // ACQUIRE LOCK: prevent concurrent generation
    if (invoiceGenerationLock) {

      return null;
    }
    invoiceGenerationLock = true;

    try {
      reloadFromStorage(["sgf_invoices", "sgf_orders", "sgf_purchaseOrders"]);
      logSystemEvent("INFO", "invoiceGeneration", `generateInvoiceForPO START poId=${poId}, invoiceCount=${invoices.length}, lock=${invoiceGenerationLock}`);
      const po = purchaseOrders.find((p) => p.id == poId);
      if (!po) return null;

      // Calculate totals from PO line items
      const items = po.lineItems || [];
      const subtotal = items.reduce((sum: number, item: any) => sum + (item.quantity * item.unitPrice || 0), 0);
      // Check if corporate customer is VAT exempt
      const corpCustomer = corporateCustomers.find((c) => c.id == po.corporateCustomerId);
      const vatRate = corpCustomer?.vatExempt ? 0 : 0.15;
      const vatAmount = subtotal * vatRate;
      const total = subtotal + vatAmount;

      // Resolve the main customer ID from the linked corporate customer
      const mainCustomerId = corpCustomer?.linkedCustomerId || po.corporateCustomerId;
      const mainCustomer = customers.find((c) => c.id == mainCustomerId);

      // Build a rich customer object — prefer linked main customer, fallback to corp customer fields
      const richCustomer = mainCustomer || {
        name: po.corporateCustomerName || corpCustomer?.name || "Corporate Customer",
        contactPerson: corpCustomer?.contactPerson || "",
        phone: corpCustomer?.phone || "",
        email: corpCustomer?.email || "",
        physicalAddress: corpCustomer?.deliveryAddress || corpCustomer?.physicalAddress || "",
        city: corpCustomer?.city || "",
        province: corpCustomer?.province || "",
        postalCode: corpCustomer?.postalCode || "",
        vatNumber: corpCustomer?.vatNumber || "",
        salesRepName: corpCustomer?.salesRepName || "",
      };

      // Check if invoice already exists for this PO
      const existingIdx = invoices.findIndex((i) => i.purchaseOrderId == poId);

      // Get corporate customer for payment terms
      const paymentTerms = corpCustomer?.paymentTerms || po.paymentTerms || "30_days";
      const days = paymentTerms === "30_days" ? 30 : paymentTerms === "14_days" ? 14 : paymentTerms === "7_days" ? 7 : 0;
      const poRef = po.poNumber || `PO-${po.id}`;

      if (existingIdx >= 0) {
        const existing = invoices[existingIdx];
        const amountPaid = Number(existing.amountPaid || 0);
        const newBalanceDue = total - amountPaid;
        invoices[existingIdx] = {
          ...existing,
          poNumber: po.poNumber,
          orderNumber: poRef,
          subtotal,
          vatAmount,
          vatRate,
          total,
          totalAmount: total,
          balanceDue: newBalanceDue,
          paymentTerms,
          customerId: mainCustomerId,
          customer: richCustomer,
          deliveryNoteNumber: `DN-${poRef}`,
          items: items.map((item: any) => ({
            description: `${item.customerStockCode || ""} - ${item.customerDescription || ""}`,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            lineTotal: item.quantity * item.unitPrice,
          })),
          updatedAt: new Date().toISOString(),
          notes: `Invoice for PO ${po.poNumber} | Customer: ${po.corporateCustomerName || ""}`,
        };
        saveItem("sgf_invoices", invoices);
        return existing.invoiceNumber;
      }

      // Create new invoice
      const now = new Date();
      const dueDate = new Date(now);
      dueDate.setDate(dueDate.getDate() + days);

      const invCompany = po.company || "sgf";
      let invoiceNumber = getNextInvoiceNumberForCompany(invCompany);
      const existingNumbers = new Set(invoices.map((i) => i.invoiceNumber));
      let safetyCounter = 0;
      while (existingNumbers.has(invoiceNumber) && safetyCounter < 100) {
        const match = invoiceNumber.match(/(SGF|RC)(\d+)/);
        if (match) {
          const prefix = match[1];
          const n = parseInt(match[2]) + 1;
          invoiceNumber = prefix === "RC" ? `RC${String(n).padStart(4, "0")}` : `SGF${n}`;
        }
        safetyCounter++;
      }

      const nextInvId = invoices.length > 0 ? Math.max(...invoices.map((i) => Number(i.id) || 0)) + 1 : 1;

      const invoice = {
        id: nextInvId,
        purchaseOrderId: po.id,
        poNumber: po.poNumber,
        orderNumber: poRef,
        invoiceNumber,
        deliveryNoteNumber: `DN-${poRef}`,
        company: invCompany,
        customerId: mainCustomerId,
        customerName: richCustomer?.name || po.corporateCustomerName || "",
        customer: richCustomer,
        subtotal,
        vatAmount,
        vatRate,
        total,
        totalAmount: total,
        balanceDue: total,
        amountPaid: 0,
        status: "draft",
        paymentTerms,
        invoiceDate: now.toISOString(),
        dueDate: dueDate.toISOString(),
        notes: `Invoice for PO ${po.poNumber} | Customer: ${po.corporateCustomerName || ""}`,
        items: items.map((item: any) => ({
          description: `${item.customerStockCode || ""} - ${item.customerDescription || ""}`,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          lineTotal: item.quantity * item.unitPrice,
        })),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      invoices.push(invoice);
      saveItem("sgf_invoices", invoices);
      logSystemEvent("INFO", "invoiceGeneration", `generateInvoiceForPO END invoiceNumber=${invoice.invoiceNumber}, poNumber=${po.poNumber}, newInvoiceCount=${invoices.length}`);
      return invoice;
    } finally {
      invoiceGenerationLock = false;
    }
  },
};

/** Reset all transaction data (orders, invoices, receipts, etc.) but keep users, customers, products, settings */
export function resetTransactionData(): void {
  orders = [];
  invoices = [];
  receipts = [];
  creditNotes = [];
  appointments = [];
  checkins = [];
  followUps = [];
  followUpActions = [];
  specialPrices = [];
  collectionNotes = [];
  collectionPromises = [];
  accountHolds = [];
  auditLog = [];
  systemLogs = [];

  const keysToRemove = [
    "sgf_orders", "sgf_invoices", "sgf_receipts", "sgf_creditNotes", "sgf_appointments",
    "sgf_checkins", "sgf_specialPrices", "sgf_auditLog", "sgf_followUps",
    "sgf_followUpActions", "sgf_collectionNotes", "sgf_collectionPromises",
    "sgf_accountHolds",
  ];
  keysToRemove.forEach(k => localStorage.removeItem(k));
}

/** Clear only appointments and check-ins */
export function clearAppointmentsAndCheckins(): void {
  appointments = [];
  checkins = [];
  removeStorageItem("sgf_appointments");
  removeStorageItem("sgf_checkins");
}

/** Full factory reset — clears EVERYTHING and reloads defaults */
export function factoryReset(): void {
  // Step 1: Disconnect Firebase to prevent re-download
  try {
    const { disconnectFirebase } = require("./firebaseSync");
    if (disconnectFirebase) disconnectFirebase();
  } catch { /* ignore if firebaseSync not loaded */ }
  localStorage.setItem("sgf_firebase_disconnected", "true");
  // Step 2: Clear all localStorage
  const allKeys = Object.keys(localStorage).filter(k => k.startsWith("sgf_"));
  allKeys.forEach(k => localStorage.removeItem(k));
  // Step 3: Keep disconnect flag set (re-add after clearing)
  localStorage.setItem("sgf_firebase_disconnected", "true");
  // Step 4: Reset ALL in-memory arrays including users
  orders = []; invoices = []; receipts = []; creditNotes = []; appointments = []; checkins = [];
  followUps = []; followUpActions = []; specialPrices = [];
  collectionNotes = []; collectionPromises = []; accountHolds = []; auditLog = []; systemLogs = []; users = [];
  // Step 5: Reset customers and products back to original static defaults
  customers = getStaticCustomers();
  products = getStaticProducts();
  // Step 6: Re-create default users
  load();
}

/**
 * DIRECT LOGIN — bypasses tRPC/localLink entirely.
 * Called directly from Login.tsx. Checks hardcoded defaults first.
 */
export function directAuthenticate(name: string, pin: string): { id: number; name: string; email: string; role: string; pin?: string } | null {
  const DEFAULT_USERS = [
    { id: 1, name: "Collin", email: "", role: "super_admin", pin: "2580" },
    { id: 2, name: "Adeli", email: "", role: "sales_rep", pin: "1111" },
    { id: 3, name: "Inhouse", email: "", role: "sales_rep", pin: "2222" },
    { id: 4, name: "Michael", email: "", role: "sales_rep", pin: "3333" },
    { id: 5, name: "Nkosana", email: "", role: "sales_rep", pin: "4444" },
    { id: 6, name: "Tebogo Bila", email: "", role: "sales_rep", pin: "6666" },
    { id: 7, name: "Aggie", email: "", role: "admin", pin: "1018" },
    { id: 8, name: "Ronald", email: "", role: "super_admin", pin: "2581" },
    { id: 9, name: "Jolene", email: "", role: "admin", pin: "7777" },
    { id: 10, name: "David", email: "", role: "super_admin", pin: "8888" },
  ];

  const ADMIN_ALIASES = ["admin", "administrator", "superadmin"];
  const typedName = name.toLowerCase().trim();
  const typedPin = String(pin); // Normalize: Firebase may store PIN as number

  // 1. Check stored users FIRST (so User Management additions work without code changes)
  try {
    const raw = getStorageItem("sgf_users");
    if (raw) {
      const stored = JSON.parse(raw);
      // Exact name match
      const found = stored.find(
        (x: any) => x.name?.toLowerCase() === typedName && String(x.pin) === typedPin && x.isActive !== false
      );
      if (found) {
        const hardcoded = DEFAULT_USERS.find((u) => u.id == found.id || u.name.toLowerCase() === found.name?.toLowerCase());
        const resolvedPin = found.pin != null ? found.pin : hardcoded?.pin;
        return { id: found.id, name: found.name, email: found.email, role: found.role, pin: resolvedPin };
      }
      // Admin alias match — check if any stored user has this PIN and is admin
      if (ADMIN_ALIASES.includes(typedName)) {
        const adminFound = stored.find(
          (x: any) => (x.role === "admin" || x.role === "super_admin") && String(x.pin) === typedPin && x.isActive !== false
        );
        if (adminFound) {
          const hardcoded = DEFAULT_USERS.find((u) => u.id == adminFound.id || u.name.toLowerCase() === adminFound.name?.toLowerCase());
          const resolvedPin = adminFound.pin != null ? adminFound.pin : hardcoded?.pin;
          return { id: adminFound.id, name: adminFound.name, email: adminFound.email, role: adminFound.role, pin: resolvedPin };
        }
      }
    }
  } catch { /* ignore */ }

  // 2. Allow "admin" as a generic alias — match against ANY hardcoded admin/super_admin PIN
  if (ADMIN_ALIASES.includes(typedName)) {
    // First check stored users for admin alias (new PIN may have been changed)
    let storedAdminFound: any = null;
    try {
      const raw = getStorageItem("sgf_users");
      if (raw) {
        const stored = JSON.parse(raw);
        storedAdminFound = stored.find(
          (x: any) => (x.role === "admin" || x.role === "super_admin") && String(x.pin) === typedPin && x.isActive !== false
        );
      }
    } catch { /* ignore */ }
    if (storedAdminFound) {
      return { id: storedAdminFound.id, name: storedAdminFound.name, email: storedAdminFound.email, role: storedAdminFound.role, pin: storedAdminFound.pin };
    }

    // Only fall back to hardcoded if no stored admin with different PIN exists
    let storedAdminWithDifferentPin = false;
    try {
      const raw = getStorageItem("sgf_users");
      if (raw) {
        const stored = JSON.parse(raw);
        storedAdminWithDifferentPin = stored.some(
          (x: any) => (x.role === "admin" || x.role === "super_admin") && String(x.pin) !== typedPin && x.isActive !== false
        );
      }
    } catch { /* ignore */ }

    if (!storedAdminWithDifferentPin) {
      const adminMatch = DEFAULT_USERS.find(
        (u) => (u.role === "admin" || u.role === "super_admin") && String(u.pin) === typedPin
      );
      if (adminMatch) {
        return { id: adminMatch.id, name: adminMatch.name, email: adminMatch.email, role: adminMatch.role, pin: adminMatch.pin };
      }
    }
  }

  // 3. Check hardcoded defaults (fallback — survives data clears)
  // BUT only if the user does NOT exist in stored data with a different PIN.
  // This prevents old hardcoded PINs from working after a PIN change.
  let storedUserWithDifferentPin: any = null;
  try {
    const raw = getStorageItem("sgf_users");
    if (raw) {
      const stored = JSON.parse(raw);
      storedUserWithDifferentPin = stored.find(
        (x: any) => x.name?.toLowerCase() === typedName && String(x.pin) !== typedPin && x.isActive !== false
      );
    }
  } catch { /* ignore */ }

  if (!storedUserWithDifferentPin) {
    const fromDefaults = DEFAULT_USERS.find(
      (u) => u.name.toLowerCase() === typedName && String(u.pin) === typedPin
    );
    if (fromDefaults) {
      // Do NOT re-add missing default users here — if an admin deleted a user,
      // they must stay deleted. Re-adding causes "jumping back" bug.
      // Defaults are only injected on first app load when users array is empty.
      return { id: fromDefaults.id, name: fromDefaults.name, email: fromDefaults.email, role: fromDefaults.role, pin: fromDefaults.pin };
    }
  }

  return null;
}

// NOTE: load() is already called at line 143 after all module-level variables are declared.
// Do NOT call load() again here — it would overwrite in-memory data with stale localStorage.

function getEffectivePrice(stockItemId: number, priceTier: string, customerId: number, _isSample: boolean = false): number {
  // CRITICAL: Sample orders must ALWAYS use corporate price.
  // Do NOT apply special/customer prices to sample orders, even if a
  // special price exists for this customer+product combination.
  if (!_isSample) {
    const sp = specialPrices.find((p) => p.customerId == customerId && p.stockItemId == stockItemId);
    if (sp) return Number(sp.specialPrice);
  }
  const stock = products.find((p) => p.id == stockItemId);
  if (!stock) return 0;
  let rawPrice: number;
  switch (priceTier) {
    case "corporate": rawPrice = Number(stock.corporatePrice); break;
    case "bulk": rawPrice = Number(stock.bulkPrice); break;
    case "retail": rawPrice = Number(stock.retailPrice); break;
    default: rawPrice = Number(stock.wholesalePrice); break;
  }
  // Fallback to STATIC_PRODUCTS if loaded price is 0
  if (rawPrice <= 0) {
    const staticProd = STATIC_PRODUCTS.find((p: any) =>
      p.id == stockItemId ||
      (stock.productCode && p.productCode === stock.productCode) ||
      (stock.productName && p.productName && String(p.productName).toLowerCase().trim() === String(stock.productName).toLowerCase().trim())
    );
    if (staticProd) {
      switch (priceTier) {
        case "corporate": rawPrice = Number(staticProd.corporatePrice); break;
        case "bulk": rawPrice = Number(staticProd.bulkPrice); break;
        case "retail": rawPrice = Number(staticProd.retailPrice); break;
        default: rawPrice = Number(staticProd.wholesalePrice); break;
      }
    }
  }
  return rawPrice;
}

export { dataService };
