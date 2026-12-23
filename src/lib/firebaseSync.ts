/**
 * Firebase Realtime Database Sync
 * =============================================================================
 * Setup: Go to Settings > Cloud Sync in the app and paste your Firebase config.
 * Or: Set the config in localStorage key "sgf_firebase_config" as JSON.
 */

import { initializeApp, getApps } from "firebase/app";
import { getDatabase, ref, set, get, update, remove, onValue, off, onDisconnect } from "firebase/database";
import { getStorage, ref as storageRef, uploadString, getDownloadURL } from "firebase/storage";
import { getAuth, signInAnonymously } from "firebase/auth";
import { reloadFromStorage, pullFromCloud, getCurrentUserRole } from "./dataService";
import { getStorageItem, setStorageItem, removeStorageItem } from "./compressedStorage";
import { pushCheckin, pushAppointment, pushFollowUp, pushCollectionNote, pushCollectionPromise, pushFollowUpAction, pushInvoice, pushOrder } from "./dataServiceExtras";

let config: any = null;
let db: any = null;
let listeners: Array<() => void> = [];
let connectionListener: (() => void) | null = null;
let uploadInProgress = 0;

const DEVICE_ID_KEY = "sgf_device_id";
const HEARTBEAT_KEY = "sgf_device_heartbeat";
const HOST_LEASE_KEY = "sgf_sync_host";
const HEARTBEAT_INTERVAL = 5000;
const HOST_TIMEOUT = 15000;

export function isFirebaseReady(): boolean {
  return !!db;
}

function safeFbKey(id: any): string {
  return String(id).replace(/[.#$\[\]\/]/g, "_");
}

export function setFirebaseConfig(cfg: any): void {
  config = cfg;
}

function getFirebaseConfig(): any {
  if (config) return config;
  try {
    const raw = localStorage.getItem("sgf_firebase_config");
    if (raw) { config = JSON.parse(raw); return config; }
  } catch { /* ignore */ }
  // Hardcoded fallback so the app works even without setup
  config = {
    apiKey: "AIzaSyBptGVFALPzI6Y9-93MH4c2BsTyb3CfHa4",
    authDomain: "supreme-global-foods-835b0.firebaseapp.com",
    databaseURL: "https://supreme-global-foods-835b0-default-rtdb.firebaseio.com",
    projectId: "supreme-global-foods-835b0",
    storageBucket: "supreme-global-foods-835b0.firebasestorage.app",
    messagingSenderId: "583144238122",
    appId: "1:583144238122:web:cd0158a71f9ceb40f01a12",
  };
  return config;
}

function getDeviceId(): string {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = "dev-" + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Connection status + offline queue
// ---------------------------------------------------------------------------

export function getConnectionStatus(): { connected: boolean; lastHeartbeat: number | null } {
  const raw = localStorage.getItem(HEARTBEAT_KEY);
  const last = raw ? Number(raw) : null;
  const connected = last !== null && Date.now() - last < HOST_TIMEOUT;
  return { connected, lastHeartbeat: last };
}

const PENDING_QUEUE_KEY = "sgf_pending_writes";

function addToPendingQueue(type: string, data: any): void {
  try {
    const raw = localStorage.getItem(PENDING_QUEUE_KEY);
    const queue = raw ? JSON.parse(raw) : [];
    queue.push({ type, data, queuedAt: new Date().toISOString() });
    // Keep the queue bounded so offline bursts don't blow up storage
    if (queue.length > 500) queue.splice(0, queue.length - 500);
    localStorage.setItem(PENDING_QUEUE_KEY, JSON.stringify(queue));
  } catch { /* storage full — drop the write */ }
}

function readPendingQueue(): Array<{ type: string; data: any; queuedAt: string }> {
  try {
    const raw = localStorage.getItem(PENDING_QUEUE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}

function clearPendingQueue(): void {
  try { localStorage.removeItem(PENDING_QUEUE_KEY); } catch { /* ignore */ }
}

export async function flushPendingPushes(): Promise<number> {
  if (!db) return 0;
  const queue = readPendingQueue();
  if (queue.length === 0) return 0;
  const failures: typeof queue = [];
  for (const item of queue) {
    try {
      await pushByType(item.type, item.data);
    } catch {
      failures.push(item);
    }
  }
  if (failures.length > 0) {
    try { localStorage.setItem(PENDING_QUEUE_KEY, JSON.stringify(failures)); } catch { /* ignore */ }
  } else {
    clearPendingQueue();
  }
  return queue.length - failures.length;
}

async function pushByType(type: string, data: any): Promise<void> {
  switch (type) {
    case "order": await pushOrder(data); break;
    case "invoice": await pushInvoice(data); break;
    case "customer": await pushCustomer(data); break;
    case "stock": await pushStock(data); break;
    case "user": await pushUser(data); break;
    case "salesRep": await pushSalesRep(data); break;
    case "corporateCustomer": await pushCorporateCustomer(data); break;
    case "purchaseOrder": await pushPurchaseOrder(data); break;
    case "barrel": await pushBarrel(data); break;
    case "coc": await pushCOC(data); break;
    case "creditNote": await pushCreditNote(data); break;
    case "checkin": await pushCheckin(data); break;
    case "appointment": await pushAppointment(data); break;
    case "followUp": await pushFollowUp(data); break;
    case "collectionNote": await pushCollectionNote(data); break;
    case "collectionPromise": await pushCollectionPromise(data); break;
    case "followUpAction": await pushFollowUpAction(data); break;
  }
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

let anonAuthPromise: Promise<any> | null = null;
function ensureAnonymousAuth(app: any): Promise<any> {
  if (!anonAuthPromise) {
    anonAuthPromise = (async () => {
      try {
        const auth = getAuth(app);
        if (auth.currentUser) return auth.currentUser;
        const cred = await signInAnonymously(auth);
        return cred.user;
      } catch (e: any) {
        anonAuthPromise = null;
        console.warn("[firebaseSync] anonymous auth deferred:", e?.code || "unknown");
        return null;
      }
    })();
  }
  return anonAuthPromise;
}

export async function initFirebase(): Promise<boolean> {
  if (db) return true;
  const cfg = getFirebaseConfig();
  if (!cfg || !cfg.databaseURL) return false;

  try {
    const existing = getApps();
    const app = existing.length > 0 ? existing[0] : initializeApp(cfg);
    db = getDatabase(app);
    // v2.13.4 — silent anonymous sign-in so DB/Storage rules can later require
    // auth without breaking existing devices. Fire-and-forget: if it fails
    // (provider not enabled yet) the app still works while rules are open.
    ensureAnonymousAuth(app).catch(() => {});

    // Connection monitoring
    const connectedRef = ref(db, ".info/connected");
    connectionListener = onValue(connectedRef, (snap: any) => {
      const connected = snap.val() === true;
      try {
        localStorage.setItem(HEARTBEAT_KEY, String(Date.now()));
      } catch { /* ignore */ }
      if (connected) {
        // flush any writes queued while offline
        flushPendingPushes();
        try { window.dispatchEvent(new CustomEvent("sgf:firebaseConnected")); } catch { /* ignore */ }
      } else {
        try { window.dispatchEvent(new CustomEvent("sgf:firebaseDisconnected")); } catch { /* ignore */ }
      }
    });

    return true;
  } catch (err) {
    console.error("[firebaseSync] init failed:", err);
    db = null;
    return false;
  }
}

// ---------------------------------------------------------------------------
// Host election — whichever tab holds the lease pushes; others listen
// ---------------------------------------------------------------------------

export function getSyncHostInfo(): { hostId: string | null; isMe: boolean; heartbeat: number | null } {
  const raw = localStorage.getItem(HOST_LEASE_KEY);
  const lease = raw ? JSON.parse(raw) : null;
  return {
    hostId: lease?.id ?? null,
    isMe: lease?.id === getDeviceId(),
    heartbeat: lease?.at ?? null,
  };
}

// ---------------------------------------------------------------------------
// Subscriptions (cloud → local)
// ---------------------------------------------------------------------------

function createSubscription(nodeName: string, storageKey: string, handler: (items: any[]) => void) {
  if (!db) return () => {};
  const nodeRef = ref(db, nodeName);
  const listener = onValue(nodeRef, (snap: any) => {
    const val = snap.val();
    if (val === null || val === undefined) return;
    let items: any[] = [];
    if (Array.isArray(val)) {
      items = val.filter(Boolean);
    } else if (typeof val === "object") {
      items = Object.entries(val).map(([id, data]) => ({ id, ...(data as any) }));
    }
    // While we are uploading a batch for this key, ignore the resulting echo
    // for a short window so we never overwrite fresher local data with stale.
    if (uploadInProgress > 0) {
      return;
    }
    handler(items);
  });
  listeners.push(() => off(nodeRef, "value", listener));
  return () => off(nodeRef, "value", listener);
}

function handleReceived(nodeName: string, storageKey: string) {
  return (items: any[]) => {
    // Strip _syncedAt so local data stays clean
    const cleaned = items.map((it: any) => {
      if (it && typeof it === "object") {
        const { _syncedAt, ...rest } = it;
        return rest;
      }
      return it;
    });
    setStorageItem(storageKey, JSON.stringify(cleaned));
    try {
      window.dispatchEvent(
        new CustomEvent("firebaseDataReceived", { detail: { type: nodeName, count: cleaned.length } })
      );
    } catch { /* ignore */ }
  };
}

export function showSyncBanner(online: boolean): void {
  const bannerId = "sgf-sync-banner";
  let el = document.getElementById(bannerId);
  if (online) {
    if (el) { el.remove(); }
    return;
  }
  if (!el) {
    el = document.createElement("div");
    el.id = bannerId;
    el.style.cssText =
      "position:fixed;top:0;left:0;right:0;z-index:9999;background:#F59E0B;color:#000;" +
      "padding:8px 16px;font:600 13px/1.4 system-ui;text-align:center;";
    document.body.appendChild(el);
  }
  el.textContent = "Offline — changes are saved on this device and will sync when you are back online.";
}

function getLastEventSource(): string {
  try { return localStorage.getItem("sgf_last_event_source") || ""; } catch { return ""; }
}

export function initAutoSync(): () => void {
  if (!isFirebaseReady()) return () => {};

  const unsubs: Array<() => void> = [];

  unsubs.push(subscribeToCustomers(handleReceived("customers", "sgf_customers")));
  unsubs.push(subscribeToProducts(handleReceived("products", "sgf_products")));
  unsubs.push(subscribeToOrders(handleReceived("orders", "sgf_orders")));
  unsubs.push(subscribeToInvoices(handleReceived("invoices", "sgf_invoices")));
  unsubs.push(subscribeToAppointments(handleReceived("appointments", "sgf_appointments")));
  unsubs.push(subscribeToCheckins(handleReceived("checkIns", "sgf_checkins")));
  unsubs.push(subscribeToSpecialPrices(handleReceived("specialPrices", "sgf_specialPrices")));
  unsubs.push(subscribeToFollowUps(handleReceived("followUps", "sgf_followUps")));
  unsubs.push(subscribeToFollowUpActions(handleReceived("followUpActions", "sgf_followUpActions")));
  unsubs.push(subscribeToCollectionNotes(handleReceived("collectionNotes", "sgf_collectionNotes")));
  unsubs.push(subscribeToCollectionPromises(handleReceived("collectionPromises", "sgf_collectionPromises")));
  unsubs.push(subscribeToAccountHolds(handleReceived("accountHolds", "sgf_accountHolds")));
  unsubs.push(subscribeToReceipts(handleReceived("receipts", "sgf_receipts")));
  unsubs.push(subscribeToCreditNotes(handleReceived("creditNotes", "sgf_creditNotes")));
  unsubs.push(subscribeToUsers(handleReceived("users", "sgf_users")));
  unsubs.push(subscribeToSalesReps(handleReceived("salesReps", "sgf_salesReps")));
  unsubs.push(subscribeToCorporateCustomers(handleReceived("corporateCustomers", "sgf_corporateCustomers")));
  unsubs.push(subscribeToPurchaseOrders(handleReceived("purchaseOrders", "sgf_purchaseOrders")));
  unsubs.push(subscribeToBarrels(handleReceived("barrels", "sgf_barrels")));
  unsubs.push(subscribeToCOC(handleReceived("certificatesOfCompliance", "sgf_certificatesOfCompliance")));
  unsubs.push(subscribeToPackingListLines(handleReceived("packingListLines", "sgf_packingListLines")));

  if (getCurrentUserRole() === "admin" || getCurrentUserRole() === "super_admin") {
    unsubs.push(subscribeToSystemLogs(handleReceived("systemLogs", "sgf_systemLogs")));
  }

  // Flush any pending pushes that were queued before Firebase was ready
  flushPendingPushes();

  // After initial Firebase snapshots have populated localStorage, repair any
  // credit notes that were never applied to their source invoices (pre-fix
  // data). Throttled to once per day per device to avoid slowing every load.
  try {
    const lastRepair = Number(localStorage.getItem("sgf_creditRepairLast") || 0);
    const dayMs = 24 * 60 * 60 * 1000;
    if (Date.now() - lastRepair > dayMs) {
      localStorage.setItem("sgf_creditRepairLast", String(Date.now()));
      setTimeout(() => { repairCreditNoteApplications(); }, 5000);
    }
  } catch { /* non-fatal */ }

  return () => { unsubs.forEach((u) => u()); };
}

// ------------------------------------------------------------------
// Subscription helpers
// ------------------------------------------------------------------

function subscribeToCustomers(handler: (items: any[]) => void) {
  return createSubscription("customers", "sgf_customers", handler);
}
function subscribeToProducts(handler: (items: any[]) => void) {
  return createSubscription("products", "sgf_products", handler);
}
function subscribeToOrders(handler: (items: any[]) => void) {
  return createSubscription("orders", "sgf_orders", handler);
}
function subscribeToInvoices(handler: (items: any[]) => void) {
  return createSubscription("invoices", "sgf_invoices", handler);
}
function subscribeToAppointments(handler: (items: any[]) => void) {
  return createSubscription("appointments", "sgf_appointments", handler);
}
function subscribeToCheckins(handler: (items: any[]) => void) {
  return createSubscription("checkins", "sgf_checkins", handler);
}
function subscribeToSpecialPrices(handler: (items: any[]) => void) {
  return createSubscription("specialPrices", "sgf_specialPrices", handler);
}
function subscribeToFollowUps(handler: (items: any[]) => void) {
  return createSubscription("followUps", "sgf_followUps", handler);
}
function subscribeToFollowUpActions(handler: (items: any[]) => void) {
  return createSubscription("followUpActions", "sgf_followUpActions", handler);
}
function subscribeToCollectionNotes(handler: (items: any[]) => void) {
  return createSubscription("collectionNotes", "sgf_collectionNotes", handler);
}
function subscribeToCollectionPromises(handler: (items: any[]) => void) {
  return createSubscription("collectionPromises", "sgf_collectionPromises", handler);
}
function subscribeToAccountHolds(handler: (items: any[]) => void) {
  return createSubscription("accountHolds", "sgf_accountHolds", handler);
}
function subscribeToReceipts(handler: (items: any[]) => void) {
  return createSubscription("receipts", "sgf_receipts", handler);
}
function subscribeToCreditNotes(handler: (items: any[]) => void) {
  return createSubscription("creditNotes", "sgf_creditNotes", handler);
}
function subscribeToUsers(handler: (items: any[]) => void) {
  return createSubscription("users", "sgf_users", handler);
}
function subscribeToSalesReps(handler: (items: any[]) => void) {
  return createSubscription("salesReps", "sgf_salesReps", handler);
}
function subscribeToCorporateCustomers(handler: (items: any[]) => void) {
  return createSubscription("corporateCustomers", "sgf_corporateCustomers", handler);
}
function subscribeToPurchaseOrders(handler: (items: any[]) => void) {
  return createSubscription("purchaseOrders", "sgf_purchaseOrders", handler);
}
function subscribeToBarrels(handler: (items: any[]) => void) {
  return createSubscription("barrels", "sgf_barrels", handler);
}
function subscribeToCOC(handler: (items: any[]) => void) {
  return createSubscription("certificatesOfCompliance", "sgf_certificatesOfCompliance", handler);
}
function subscribeToPackingListLines(handler: (items: any[]) => void) {
  return createSubscription("packingListLines", "sgf_packingListLines", handler);
}
function subscribeToSystemLogs(handler: (items: any[]) => void) {
  return createSubscription("systemLogs", "sgf_systemLogs", handler);
}

// =============================================================================
// CREDIT NOTE REPAIR
// Ensures credit notes created from invoices are actually applied:
// invoice balance reduced AND credit consumed (remainingAmount reduced).
// Fixes historical data from before the accounting fix. Runs once per session
// after the initial Firebase snapshot has populated localStorage.
// =============================================================================

let creditRepairDone = false;

export async function repairCreditNoteApplications(): Promise<void> {
  if (creditRepairDone) return;
  creditRepairDone = true;
  if (!isFirebaseReady()) return;
  try {
    // v2.13.5 — these keys are LZ-compressed; read through the wrapper so the
    // repair sees real data instead of throwing on the compressed blob.
    const invoicesRaw = getStorageItem("sgf_invoices");
    const creditNotesRaw = getStorageItem("sgf_creditNotes");
    if (!invoicesRaw || !creditNotesRaw) return;
    const invoices = JSON.parse(invoicesRaw);
    const creditNotes = JSON.parse(creditNotesRaw);
    if (!Array.isArray(invoices) || !Array.isArray(creditNotes)) return;

    // Group active (non-voided) credit notes by their source invoice
    const cnByInvoice: Record<string, any[]> = {};
    for (const cn of creditNotes) {
      if (!cn || cn.voided || cn.invoiceId == null) continue;
      const k = String(cn.invoiceId);
      (cnByInvoice[k] = cnByInvoice[k] || []).push(cn);
    }

    const fixedInvoices: any[] = [];
    const fixedCNs: any[] = [];

    for (const inv of invoices) {
      if (!inv || inv.id == null) continue;
      const linked = cnByInvoice[String(inv.id)];
      if (!linked || linked.length === 0) continue;

      const total = Number(inv.total) || 0;
      const paid = Number(inv.amountPaid) || 0;
      const outstanding = total - paid;
      const cnTotal = linked.reduce((s, cn) => s + (Number(cn.amount) || 0), 0);
      const correctBalance = Math.max(0, outstanding - cnTotal);

      let invChanged = false;
      if (Math.abs((Number(inv.balanceDue) || 0) - correctBalance) > 0.005) {
        inv.balanceDue = correctBalance;
        inv.status = correctBalance <= 0.005 ? "paid" : inv.status;
        inv.updatedAt = new Date().toISOString();
        invChanged = true;
      } else if ((Number(inv.balanceDue) || 0) <= 0.005 && inv.status !== "paid" && inv.status !== "cancelled") {
        inv.status = "paid";
        inv.updatedAt = new Date().toISOString();
        invChanged = true;
      }

      // Consume credit notes against the invoice, but PRESERVE genuine
      // customer credit: a fully-paid invoice that later gets a return must
      // keep the credit note as customer credit (customer is owed money).
      let absorbLeft = Math.max(0, outstanding);
      for (const cn of linked) {
        const cnAmount = Number(cn.amount) || 0;
        const absorbed = Math.min(absorbLeft, cnAmount);
        const correctRemaining = cnAmount - absorbed;
        absorbLeft -= absorbed;
        if (Math.abs((Number(cn.remainingAmount) || 0) - correctRemaining) > 0.005) {
          cn.remainingAmount = correctRemaining;
          cn.updatedAt = new Date().toISOString();
          fixedCNs.push(cn);
        }
      }

      if (invChanged) fixedInvoices.push(inv);
    }

    if (fixedInvoices.length > 0) {
      setStorageItem("sgf_invoices", JSON.stringify(invoices));
      for (const inv of fixedInvoices) await pushInvoice(inv);
      window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "invoices", count: invoices.length } }));
      console.log(`[repairCreditNoteApplications] fixed ${fixedInvoices.length} invoice(s)`);
    }
    if (fixedCNs.length > 0) {
      setStorageItem("sgf_creditNotes", JSON.stringify(creditNotes));
      for (const cn of fixedCNs) await pushCreditNote(cn);
      window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "creditNotes", count: creditNotes.length } }));
      console.log(`[repairCreditNoteApplications] fixed ${fixedCNs.length} credit note(s)`);
    }
  } catch (err) {
    console.error("[repairCreditNoteApplications] failed:", err);
  }
}

// =============================================================================
// CLEAN FOR FIREBASE: Remove undefined values and functions
// =============================================================================

function cleanForFirebase(obj: any): any {
  if (obj === null || obj === undefined) return null;
  if (typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(cleanForFirebase);
  const cleaned: any = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined && typeof value !== "function") {
      cleaned[key] = cleanForFirebase(value);
    }
  }
  return cleaned;
}

// =============================================================================
// DISCONNECT
// =============================================================================

export function disconnectFirebase(): void {
  listeners.forEach((l) => l());
  listeners = [];
  if (connectionListener) {
    connectionListener();
    connectionListener = null;
  }
  db = null;
  config = null;
}

// =============================================================================
// Individual push helpers
// =============================================================================

export async function pushCustomer(customer: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("customer", customer); return; }
  try {
    await set(ref(db, `customers/${safeFbKey(customer.id)}`), { ...customer, _syncedAt: Date.now() });
  } catch (err) {
    console.error("[pushCustomer] failed for id", customer.id, err);
  }
}

export async function pushOneCustomer(customer: any): Promise<void> {
  await pushCustomer(customer);
}

export async function removeOneCustomer(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `customers/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

export async function pushStock(stock: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("stock", stock); return; }
  try {
    await set(ref(db, `products/${safeFbKey(stock.id)}`), { ...stock, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function pushOneStockItem(stock: any): Promise<void> {
  await pushStock(stock);
}

export async function removeOneStockItem(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `products/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

export async function pushProducts(products: any[]): Promise<void> {
  if (!isFirebaseReady()) return;
  uploadInProgress++;
  try {
    for (const p of products) {
      if (p && p.id != null) {
        try {
          await set(ref(db, `products/${safeFbKey(p.id)}`), { ...p, _syncedAt: Date.now() });
        } catch (err) {
          console.error("[Firebase] pushProducts failed for id", p.id, err);
        }
      }
    }
  } finally {
    uploadInProgress--;
  }
}

/** Delete multiple products from Firebase in one batch. */
export async function deleteProducts(ids: any[]): Promise<void> {
  if (!isFirebaseReady()) return;
  for (const id of ids) {
    if (id != null) {
      try {
        await remove(ref(db, `products/${safeFbKey(id)}`));
      } catch (err) {
        console.error("[Firebase] deleteProducts failed for id", id, err);
      }
    }
  }
}

export async function pushUser(user: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("user", user); return; }
  try {
    await set(ref(db, `users/${safeFbKey(user.id)}`), { ...user, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function pushUserDelete(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `users/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

export async function pushSalesRep(rep: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("salesRep", rep); return; }
  try {
    // Always use stable id as Firebase key; fall back to name only for legacy reps without id
    const key = rep.id != null ? safeFbKey(rep.id) : safeFbKey(rep.name);
    await set(ref(db, `salesReps/${key}`), { ...rep, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function removeSalesRep(id: number | string, name?: string): Promise<void> {
  if (!isFirebaseReady()) return;
  // Remove by Firebase key (numeric id)
  try { await remove(ref(db, `salesReps/${safeFbKey(id)}`)); } catch { /* ignore */ }
  // Also search all salesReps objects and remove any where .id or .name matches
  try {
    const snap = await get(ref(db, "salesReps"));
    if (snap.exists()) {
      const val = snap.val();
      for (const [key, item] of Object.entries(val)) {
        const it = item as any;
        const matchId = it?.id != null && String(it.id) === String(id);
        const matchName = name && it?.name === name;
        if (matchId || matchName) {
          await remove(ref(db, `salesReps/${key}`));
        }
      }
    }
  } catch { /* ignore */ }
}

export async function pushSpecialPrice(sp: any): Promise<void> {
  if (!isFirebaseReady()) return;
  try {
    await set(ref(db, `specialPrices/${safeFbKey(sp.id)}`), { ...sp, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function removeSpecialPrice(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `specialPrices/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

export async function pushCorporateCustomer(cc: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("corporateCustomer", cc); return; }
  try {
    await set(ref(db, `corporateCustomers/${safeFbKey(cc.id)}`), { ...cc, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function removeCorporateCustomer(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `corporateCustomers/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

export async function pushPurchaseOrder(po: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("purchaseOrder", po); return; }
  try {
    await set(ref(db, `purchaseOrders/${safeFbKey(po.id)}`), { ...po, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function removePurchaseOrder(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `purchaseOrders/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

export async function pushBarrel(barrel: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("barrel", barrel); return; }
  try {
    await set(ref(db, `barrels/${safeFbKey(barrel.id)}`), { ...barrel, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function removeBarrel(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `barrels/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

export async function pushCOC(coc: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("coc", coc); return; }
  try {
    await set(ref(db, `certificatesOfCompliance/${safeFbKey(coc.id)}`), { ...coc, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function removeCOC(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `certificatesOfCompliance/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

export async function pushPackingList(line: any): Promise<void> {
  if (!isFirebaseReady()) return;
  try {
    await set(ref(db, `packingListLines/${safeFbKey(line.id)}`), { ...line, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function removePackingListLine(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `packingListLines/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

export async function pushOneReceipt(receipt: any): Promise<void> {
  if (!isFirebaseReady()) return;
  try {
    await setByIdField("receipts", { ...receipt, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function pushCreditNote(cn: any): Promise<void> {
  if (!isFirebaseReady()) return;
  try {
    await setByIdField("creditNotes", { ...cn, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function removeCreditNote(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await removeByIdField("creditNotes", id); } catch { /* ignore */ }
}

export async function pushAppointmentDelete(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `appointments/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

export async function pushCheckinDelete(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await remove(ref(db, `checkins/${safeFbKey(id)}`)); } catch { /* ignore */ }
}

// =============================================================================
// REGISTER DATA SERVICE REFRESH
// =============================================================================

export function registerDataServiceRefresh(refreshFn: () => void): void {
  window.addEventListener("firebaseDataReceived", (e: any) => {
    const type = e.detail?.type;
    if (type) refreshFn();
  });
}

// Listen for invoice repairs and push fixed invoices back to Firebase
// so phantom credits don't keep returning from the cloud
if (typeof window !== "undefined") {
  window.addEventListener("sgf:invoicesRepaired", async (e: any) => {
    const fixedInvoices = e.detail?.invoices || [];
    if (fixedInvoices.length === 0) return;
    console.log(`[firebaseSync] Pushing ${fixedInvoices.length} repaired invoice(s) to Firebase`);
    for (const inv of fixedInvoices) {
      try {
        await pushInvoice(inv);
      } catch (err) {
        console.error("[firebaseSync] Failed to push repaired invoice", inv.id, err);
      }
    }
  });
}

// =============================================================================
// BULK SYNC OPERATIONS (used by SettingsPage)
// =============================================================================

export async function pushCustomers(customers: any[]): Promise<void> {
  for (const c of customers) await pushCustomer(c);
}

export async function syncAllLocalData(data?: { orders?: any[]; checkins?: any[]; appointments?: any[]; invoices?: any[] }): Promise<{ orders: number; invoices: number }> {
  const result = { orders: 0, invoices: 0 };
  if (data?.orders) { for (const o of data.orders) { await pushOrder(o); result.orders++; } }
  if (data?.invoices) { for (const i of data.invoices) { await pushInvoice(i); result.invoices++; } }
  if (data?.checkins) { for (const c of data.checkins) await pushCheckin(c); }
  if (data?.appointments) { for (const a of data.appointments) await pushAppointment(a); }
  return result;
}

export async function forcePushAllLocalData(onProgress?: (done: number, total: number, type: string) => void): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  const types = ["orders", "invoices", "customers", "products", "appointments", "checkins", "followUps", "receipts", "creditNotes", "collectionNotes", "collectionPromises", "accountHolds", "specialPrices", "corporateCustomers", "purchaseOrders", "barrels", "certificatesOfCompliance", "packingListLines", "followUpActions", "users"];
  let done = 0;
  const allItems: { type: string; items: any[] }[] = [];
  for (const type of types) {
    try {
      const raw = getStorageItem(`sgf_${type}`);
      const items = raw ? JSON.parse(raw) : [];
      if (Array.isArray(items) && items.length > 0) allItems.push({ type, items });
    } catch { /* ignore */ }
  }
  const total = allItems.reduce((sum, t) => sum + t.items.length, 0);
  for (const { type, items } of allItems) {
    result[type] = 0;
    for (const item of items) {
      try {
        switch (type) {
          case "orders": await pushOrder(item); break;
          case "invoices": await pushInvoice(item); break;
          case "customers": await pushCustomer(item); break;
          case "products": await pushStock(item); break;
          case "appointments": await pushAppointment(item); break;
          case "checkins": await pushCheckin(item); break;
          case "followUps": await pushFollowUp(item); break;
          case "receipts": await pushOneReceipt(item); break;
          case "creditNotes": await pushCreditNote(item); break;
          case "collectionNotes": await pushCollectionNote(item); break;
          case "collectionPromises": await pushCollectionPromise(item); break;
          case "accountHolds": break; // no individual push
          case "specialPrices": await pushSpecialPrice(item); break;
          case "corporateCustomers": await pushCorporateCustomer(item); break;
          case "purchaseOrders": await pushPurchaseOrder(item); break;
          case "barrels": await pushBarrel(item); break;
          case "certificatesOfCompliance": await pushCOC(item); break;
          case "packingListLines": await pushPackingList(item); break;
          case "followUpActions": await pushFollowUpAction(item); break;
          case "users": await pushUser(item); break;
        }
        result[type]++;
      } catch { /* ignore */ }
      done++;
      if (onProgress) onProgress(done, total, type);
    }
  }
  return result;
}

export async function forcePullAllFromCloud(): Promise<{ orders: number; invoices: number; customers: number; stock: number; errors: string[] }> {
  const result = await pullFromCloud();
  return {
    orders: result.orders || 0,
    invoices: result.invoices || 0,
    customers: result.customers || 0,
    stock: result.stock || 0,
    errors: [],
  };
}

export async function diagnoseSync(): Promise<{ localStorage: Record<string, number>; firebase: Record<string, number>; ghosts: Record<string, number>; drafts: Record<string, number>; duplicates: Record<string, number>; idMismatches: Record<string, number> }> {
  const localStorage: Record<string, number> = {};
  const firebase: Record<string, number> = {};
  const ghosts: Record<string, number> = {};
  const drafts: Record<string, number> = {};
  const duplicates: Record<string, number> = {};
  const idMismatches: Record<string, number> = {};
  const keys = ["sgf_orders", "sgf_invoices", "sgf_customers", "sgf_products", "sgf_appointments", "sgf_checkins"];
  for (const key of keys) {
    try {
      const raw = getStorageItem(key);
      const items = raw ? JSON.parse(raw) : [];
      localStorage[key] = Array.isArray(items) ? items.length : 0;
    } catch { localStorage[key] = 0; }
  }
  return { localStorage, firebase, ghosts, drafts, duplicates, idMismatches };
}

export async function forceResetAndSync(): Promise<{ success: boolean; cleared: string[]; pulled: Record<string, number> }> {
  const cleared: string[] = [];
  const keys = Object.keys(localStorage).filter(k => k.startsWith("sgf_") && k !== "sgf_firebaseConfig");
  for (const key of keys) { localStorage.removeItem(key); cleared.push(key); }
  const pulled = await pullFromCloud();
  return { success: true, cleared, pulled };
}

export async function clearCloudData(): Promise<boolean> {
  if (!isFirebaseReady()) return false;
  const paths = ["orders", "invoices", "customers", "products", "appointments", "checkins", "followUps", "receipts", "creditNotes", "collectionNotes", "collectionPromises", "accountHolds", "specialPrices", "corporateCustomers", "purchaseOrders", "barrels", "certificatesOfCompliance", "packingListLines", "followUpActions", "users"];
  try {
    for (const p of paths) { await remove(ref(db, p)); }
    return true;
  } catch { return false; }
}

// =============================================================================
// FIREBASE STORAGE — ORDER PHOTOS
// Photos (compressed JPEG dataUrls) upload to Storage and only the download URL
// is stored on the order — keeps the RTDB payload small and the photos durable.
// If Storage is not enabled in the Firebase console yet, or an upload fails,
// uploadOrderPhoto returns null and callers keep the old dataUrl behaviour.
// =============================================================================

let storageInstance: any = null;

function getStorageInstance(): any {
  if (storageInstance) return storageInstance;
  if (!isFirebaseReady()) return null;
  try {
    const apps = getApps();
    if (apps.length === 0) return null;
    storageInstance = getStorage(apps[0]);
    return storageInstance;
  } catch {
    return null;
  }
}

/**
 * Upload a compressed photo (JPEG dataUrl) to Firebase Storage and return its
 * download URL. Stored under orderPhotos/<orderId>/<kind>_<timestamp>_<rand>.jpg
 * so retakes never collide. Returns null when Storage isn't ready or the upload
 * fails — the caller falls back to the dataUrl exactly as before.
 */
export async function uploadOrderPhoto(orderId: any, kind: string, dataUrl: string): Promise<string | null> {
  try {
    const s = getStorageInstance();
    if (!s || !dataUrl || !dataUrl.startsWith("data:")) return null;
    const name = `${kind}_${Date.now()}_${Math.floor(Math.random() * 1e6)}.jpg`;
    const r = storageRef(s, `orderPhotos/${safeFbKey(orderId)}/${name}`);
    await uploadString(r, dataUrl, "data_url");
    return await getDownloadURL(r);
  } catch (e: any) {
    // storage/unauthorized (rules), storage/bucket-not-found (not enabled), etc.
    console.warn("[firebaseSync] photo upload skipped:", e?.code || "unknown");
    return null;
  }
}
