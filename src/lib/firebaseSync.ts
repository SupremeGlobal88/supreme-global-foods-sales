/**
 * Firebase Realtime Database Sync
 * =============================================================================
 * Setup: Go to Settings > Cloud Sync in the app and paste your Firebase config.
 * Or: Set the config in localStorage key "sgf_firebase_config" as JSON.
 *
 * To get a Firebase config:
 * 1. Go to https://console.firebase.google.com/
 * 2. Create a project
 * 3. Go to Project Settings > General
 * 4. Scroll down to "Your apps" and copy the config object
 * 5. Paste it into the app's Settings > Cloud Sync page
 * =============================================================================
 */

import { reloadFromStorage } from "./dataService";
import { getStorageItem, setStorageItem, removeStorageItem } from "./compressedStorage";
import { initializeApp, getApps } from "firebase/app";
import {
  getDatabase,
  ref,
  set,
  onValue,
  update,
  get,
  onDisconnect,
  remove,
} from "firebase/database";
import { getStorage, ref as storageRef, uploadString, getDownloadURL } from "firebase/storage";
import { getAuth, signInAnonymously } from "firebase/auth";

const CONFIG_KEY = "sgf_firebase_config";

/** Firebase RTDB keys cannot contain ".", "#", "$", "[", or "]".
 *  This function sanitizes any ID to be a valid Firebase key. */
function safeFbKey(id: any): string {
  // Firebase RTDB path separator is / — MUST escape it or keys become nested paths
  return String(id).replace(/[.#$[\]\/]/g, '_');
}

// Supreme Global Foods Firebase — auto-connects
const DEFAULT_CONFIG = {
  apiKey: "AIzaSyAj68G-CmO9ImmBB5MgPwlas389gHWqPu8",
  authDomain: "supreme-global-foods-835b0.firebaseapp.com",
  databaseURL: "https://supreme-global-foods-835b0-default-rtdb.firebaseio.com",
  projectId: "supreme-global-foods-835b0",
  storageBucket: "supreme-global-foods-835b0.firebasestorage.app",
  messagingSenderId: "570220829537",
  appId: "1:570220829537:web:3c8d3c870887e9cc7a4320",
};

export function getConfigFromStorage(): any {
  try {
    const stored = getStorageItem(CONFIG_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      if (parsed && parsed.apiKey && !parsed.apiKey.includes("PLACEHOLDER")) {
        return parsed;
      }
    }
  } catch { /* ignore */ }
  // Return the built-in real config — no setup needed
  return DEFAULT_CONFIG;
}

let db: any = null;
let config: any = null;
let listeners: Array<() => void> = [];

/** Upload guard: when >0, onValue should NOT overwrite localStorage.
 *  Prevents partial Firebase snapshots during bulk upload from reverting localStorage.
 *  Deletions are NOT uploads — this is 0 during delete, so onValue saves normally. */
let uploadInProgress = 0;

/** Session-level guard: pullFromCloud should only run once per session.
 *  Real-time subscriptions handle ongoing sync after initial pull. */
let pullFromCloudDone = false;

/** Connection state monitoring */
let connectionListener: (() => void) | null = null;
let isFirebaseConnected = false;
let connectionCallbacks: Array<(connected: boolean) => void> = [];

export function onConnectionChange(cb: (connected: boolean) => void) {
  connectionCallbacks.push(cb);
  cb(isFirebaseConnected);
  return () => { connectionCallbacks = connectionCallbacks.filter((c) => c !== cb); };
}

export function getConnectionState() { return isFirebaseConnected; }

function setConnectionState(connected: boolean) {
  if (isFirebaseConnected === connected) return;
  isFirebaseConnected = connected;
  connectionCallbacks.forEach((cb) => cb(connected));
}

/** v2.13.4 — Anonymous Auth hardening.
 *  The app silently signs each device in with Firebase Anonymous Auth so the
 *  Realtime Database and Storage rules can later require an authenticated
 *  request (closing the "anyone with the URL" hole). Fire-and-forget: sync
 *  keeps working either way; the SDK attaches the token to every call
 *  automatically once signed in. Rules stay open until the console rules are
 *  tightened, so nothing breaks in the meantime. */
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
        // Anonymous provider not enabled yet, or transient failure — retry next init.
        anonAuthPromise = null;
        console.warn("[firebaseSync] anonymous auth deferred:", e?.code || "unknown");
        return null;
      }
    })();
  }
  return anonAuthPromise;
}

/** Set up Firebase connection state monitoring */
function monitorConnection() {
  if (!db) return;
  const connectedRef = ref(db, ".info/connected");
  if (connectionListener) connectionListener();
  connectionListener = onValue(connectedRef, (snap: any) => {
    setConnectionState(snap.val() === true);
  });
}
export function initFirebase(userConfig?: any): boolean {
  // If user provides config, save it
  if (userConfig && userConfig.apiKey && !userConfig.apiKey.includes("PLACEHOLDER")) {
    config = userConfig;
    try { setStorageItem(CONFIG_KEY, JSON.stringify(userConfig)); } catch { /* ignore */ }
  }

  // Try to get config from storage if not already set
  if (!config) {
    config = getConfigFromStorage();
  }

  // No valid config? Can't initialize
  if (!config || !config.apiKey || config.apiKey.includes("PLACEHOLDER")) {
    return false;
  }

  // Already initialized with same config?
  const existingApps = getApps();
  if (existingApps.length > 0) {
    db = getDatabase(existingApps[0]);
    ensureAnonymousAuth(existingApps[0]).catch(() => {});
    monitorConnection();
    return true;
  }

  try {
    const app = initializeApp(config);
    db = getDatabase(app);
    ensureAnonymousAuth(app).catch(() => {});
    monitorConnection();

    return true;
  } catch (e: any) {

    return false;
  }
}

/** Returns true if Firebase is ready to use */
export function isFirebaseReady(): boolean {
  if (db) return true;
  return initFirebase();
}

/** Get current config status */
export function getFirebaseConfig(): { configured: boolean; projectId?: string } {
  const cfg = getConfigFromStorage();
  return {
    configured: !!(cfg && cfg.apiKey && !cfg.apiKey.includes("PLACEHOLDER")),
    projectId: cfg?.projectId,
  };
}

/** Save config from user input */
export function saveFirebaseConfig(userConfig: any): boolean {
  try {
    setStorageItem(CONFIG_KEY, JSON.stringify(userConfig));
    config = userConfig;
    return initFirebase(userConfig);
  } catch {
    return false;
  }
}

/** Clear config */
export function clearFirebaseConfig(): void {
  removeStorageItem(CONFIG_KEY);
  config = null;
  db = null;
}

// =============================================================================
// PENDING PUSH QUEUE: Store items that couldn't be pushed because Firebase was
// offline. When Firebase comes back online, we flush the queue automatically.
// =============================================================================

/** v2.15.4 — STATUS MONOTONICITY GUARD.
 *  A device replaying a stale copy of an order (offline pending-queue flush,
 *  pick tick racing the office's status change, edit on a not-yet-synced
 *  device) stamps a FRESH updatedAt, so the stale-write guard below passes it
 *  — and the cloud order regresses from ready back to picking on every device
 *  ("order jumps back to picking", "can't mark ready" — reported 30 Dec 2026).
 *  The lifecycle only ever moves forward, so a merge is forbidden from moving
 *  status backward; cancelled/delivered are terminal and can never be
 *  resurrected by a stale replay. Unranked states (quotes, delivery_exception)
 *  keep the previous behaviour. */
const STATUS_FORWARD_RANK: Record<string, number> = {
  draft: -1, pending: 0, picking: 1, ready: 2, delivered: 3,
};

function isStatusRegression(cloudStatus: any, localStatus: any): boolean {
  if (cloudStatus === "cancelled" && localStatus !== "cancelled") return true;
  if (cloudStatus === "delivered" && localStatus !== "delivered") return true;
  const c = STATUS_FORWARD_RANK[String(cloudStatus)];
  const l = STATUS_FORWARD_RANK[String(localStatus)];
  if (c === undefined || l === undefined) return false;
  return l < c;
}

const PENDING_QUEUE_KEY = "sgf_pendingPushQueue";

type PendingPush = { type: string; item: any; timestamp: number };

function getPendingQueue(): PendingPush[] {
  try {
    const raw = getStorageItem(PENDING_QUEUE_KEY);
    if (raw) return JSON.parse(raw);
  } catch { /* ignore */ }
  return [];
}

function savePendingQueue(queue: PendingPush[]): void {
  try {
    setStorageItem(PENDING_QUEUE_KEY, JSON.stringify(queue));
  } catch { /* ignore */ }
}

function addToPendingQueue(type: string, item: any): void {
  const queue = getPendingQueue();
  // Don't add duplicates for the same item (by id)
  const existingIdx = queue.findIndex(
    (p) => p.item?.id != null && p.item.id == item?.id && p.type === type
  );
  if (existingIdx >= 0) {
    queue[existingIdx] = { type, item, timestamp: Date.now() };
  } else {
    queue.push({ type, item, timestamp: Date.now() });
  }
  savePendingQueue(queue);

}

/** Flush all pending pushes to Firebase. Called when Firebase becomes ready. */
export async function flushPendingPushes(): Promise<void> {
  if (!isFirebaseReady()) {

    return;
  }
  const queue = getPendingQueue();
  if (queue.length === 0) return;

  const remaining: PendingPush[] = [];

  for (const { type, item } of queue) {
    try {
      switch (type) {
        case "customer": await pushOneCustomer(item); break;
        case "order": await pushOrder(item); break;
        case "invoice": await pushInvoice(item); break;
        case "appointment": await pushAppointment(item); break;
        case "checkin": await pushCheckin(item); break;
        case "user": await pushUser(item); break;
        case "salesRep": await pushSalesRep(item); break;
        case "stock": await pushOneStockItem(item); break;
        case "corporateCustomer": await pushCorporateCustomer(item); break;
        case "purchaseOrder": await pushPurchaseOrder(item); break;
        case "barrel": await pushBarrel(item); break;
        case "coc": await pushCOC(item); break;
        case "followUp": await pushFollowUp(item); break;
        case "followUpAction": await pushFollowUpAction(item); break;
        case "receipt": await pushOneReceipt(item); break;
        default: /* ignore */
      }
    } catch (e: any) {

      remaining.push({ type, item, timestamp: Date.now() });
    }
  }

  savePendingQueue(remaining);

}

// =============================================================================
// PUSH: Save a single item to Firebase
// =============================================================================

export async function pushOrder(order: any): Promise<boolean> {
  if (!isFirebaseReady()) { addToPendingQueue("order", order); return false; }
  try {
    const r = ref(db, `orders/${safeFbKey(order.id)}`);
    // v2.13.7 — stale-write guard. A device replaying its stored copy of an
    // order (sync-all, pending-queue flush, force push) can hold a version
    // OLDER than what's in the cloud — e.g. an order that just received a
    // dispatch photo from another device. Writing that old copy wholesale
    // would wipe the newer fields (the photo disappears). Every real mutation
    // stamps a fresh `updatedAt`, so if the cloud copy is NEWER, this push is
    // a stale replay: skip it and keep the newer cloud truth.
    // v2.13.8 — cloud-only fields (photos/signatures saved from another
    // device) are preserved on every accepted write: {...cloud, ...local}
    // keeps keys the local copy doesn't have, while the local copy still wins
    // for every key it carries (explicit nulls included).
    try {
      const cloudSnap = await get(r);
      if (cloudSnap.exists()) {
        const cloudOrder = cloudSnap.val();
        const cloudT = Date.parse(cloudOrder?.updatedAt || "") || 0;
        const localT = Date.parse(order?.updatedAt || "") || 0;
        if (cloudT > localT) {
          console.warn("[firebaseSync] pushOrder skipped for order", order?.id, "— cloud copy is newer (stale local replay)");
          return true;
        }
        await set(r, {
          ...cloudOrder,
          ...cleanForFirebase(order),
          ...(isStatusRegression(cloudOrder?.status, order?.status) ? { status: cloudOrder.status } : null),
          _syncedAt: Date.now(),
        });
        return true;
      }
    } catch { /* fall through and write normally */ }
    await set(r, { ...order, _syncedAt: Date.now() });
    return true;
  } catch (e: any) { return false; }
}

export async function pushCheckin(checkin: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("checkin", checkin); return; }
  try {
    await set(ref(db, `checkins/${safeFbKey(checkin.id)}`), { ...checkin, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function pushAppointment(appointment: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("appointment", appointment); return; }
  try {
    await set(ref(db, `appointments/${safeFbKey(appointment.id)}`), { ...appointment, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function pushInvoice(invoice: any): Promise<{ success: boolean; error?: string }> {
  if (!isFirebaseReady()) { addToPendingQueue("invoice", invoice); return { success: false, error: "Firebase not ready — queued for sync" }; }
  if (!invoice || !invoice.id) return { success: false, error: "Invalid invoice (no id)" };
  try {
    await setByIdField("invoices", cleanForFirebase(invoice));
    return { success: true };
  } catch (e: any) {

    return { success: false, error: e.message };
  }
}

/** Push all invoices to Firebase (used after bulk historical import) */
export async function pushInvoices(invoices: any[]): Promise<{ success: boolean; error?: string }> {
  if (!isFirebaseReady()) return { success: false, error: "Firebase not ready" };
  try {
    await set(ref(db, "invoices"), invoices);
    return { success: true };
  } catch (e: any) {

    return { success: false, error: e.message };
  }
}

export async function pushOrders(orders: any[]): Promise<{ success: boolean; error?: string }> {
  if (!isFirebaseReady()) return { success: false, error: "Firebase not ready" };
  try {
    await set(ref(db, "orders"), orders);
    return { success: true };
  } catch (e: any) {
    return { success: false, error: e.message };
  }
}

/**
 * Remove an item from Firebase by searching for it by its `id` field and
 * deleting using the actual Firebase key. This handles both:
 *   - items stored with numeric array indices (from bulk import)
 *   - items stored with id-based keys (from individual push)
 */
async function removeByIdField(path: string, id: number): Promise<void> {
  const snap = await get(ref(db, path));
  if (!snap.exists()) return;
  const val = snap.val();
  const entries = Object.entries(val);
  const isNumericKey = (k: string) => /^\d+$/.test(k);
  // First pass: prefer numeric keys (originals) over non-numeric (duplicates)
  for (const [key, item] of entries) {
    if (isNumericKey(key) && item && (item as any).id == id) {
      await set(ref(db, `${path}/${key}`), null);
      return;
    }
  }
  // Second pass: any matching key
  for (const [key, item] of entries) {
    if (item && (item as any).id == id) {
      await set(ref(db, `${path}/${key}`), null);
      return;
    }
  }
}

export async function removeOrder(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await removeByIdField("orders", id); } catch { /* ignore */ }
}

export async function removeInvoice(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await removeByIdField("invoices", id); } catch { /* ignore */ }
}

export async function removeReceipt(id: number): Promise<void> {
  if (!isFirebaseReady()) return;
  try { await removeByIdField("receipts", id); } catch { /* ignore */ }
}

/**
 * Write an item to Firebase by searching for it by its `id` field and
 * updating at the existing key. Prefers numeric keys (original bulk-import
 * entries) over non-numeric keys (duplicate entries from old pushInvoice).
 * If not found, creates at path/safeFbKey(id).
 */
async function setByIdField(path: string, item: any): Promise<void> {
  if (!item || !item.id) return;
  const snap = await get(ref(db, path));
  if (snap.exists()) {
    const val = snap.val();
    const entries = Object.entries(val);
    const isNumericKey = (k: string) => /^\d+$/.test(k);
    // First pass: prefer numeric keys (originals) over non-numeric (duplicates)
    for (const [key, entry] of entries) {
      if (isNumericKey(key) && entry && (entry as any).id == item.id) {
        await set(ref(db, `${path}/${key}`), item);
        return;
      }
    }
    // Second pass: any matching key
    for (const [key, entry] of entries) {
      if (entry && (entry as any).id == item.id) {
        await set(ref(db, `${path}/${key}`), item);
        return;
      }
    }
  }
  await set(ref(db, `${path}/${safeFbKey(item.id)}`), item);
}

export async function pushFollowUpAction(action: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("followUpAction", action); return; }
  try {
    await set(ref(db, `followUpActions/${safeFbKey(action.id)}`), { ...action, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function pushFollowUp(followUp: any): Promise<void> {
  if (!isFirebaseReady()) { addToPendingQueue("followUp", followUp); return; }
  try {
    await set(ref(db, `followUps/${safeFbKey(followUp.id)}`), { ...followUp, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function pushCollectionNote(note: any): Promise<void> {
  if (!isFirebaseReady()) return;
  try {
    await set(ref(db, `collectionNotes/${safeFbKey(note.id)}`), { ...note, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function pushCollectionPromise(promise: any): Promise<void> {
  if (!isFirebaseReady()) return;
  try {
    await set(ref(db, `collectionPromises/${safeFbKey(promise.id)}`), { ...promise, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function pushAudit(audit: any): Promise<void> {
  if (!isFirebaseReady()) return;
  try {
    await set(ref(db, `auditLog/${safeFbKey(audit.id)}`), { ...audit, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

export async function pushSystemLog(entry: any): Promise<void> {
  if (!isFirebaseReady()) return;
  try {
    const safeId = String(entry.id || Date.now() + Math.random()).replace(/[.#$[\]]/g, '_');
    await set(ref(db, `systemLogs/${safeId}`), { ...entry, _syncedAt: Date.now() });
  } catch { /* ignore */ }
}

// =============================================================================
// PULL: Load ALL data from Firebase into localStorage
// =============================================================================

export async function pullFromCloud(): Promise<Record<string, number>> {
  if (pullFromCloudDone) return {};
  if (!isFirebaseReady()) return {};

  const counts: Record<string, number> = {};

  async function pullList(path: string, storageKey: string): Promise<void> {
    try {
      const snap = await get(ref(db, path));
      if (snap.exists()) {
        const val = snap.val();
        const list = Object.values(val);
        setStorageItem(storageKey, JSON.stringify(list));
        counts[path] = list.length;
      }
    } catch { /* ignore */ }
  }

  // v2.15.1 — USERS FIRST: the login screen lists users from memory, and a
  // new user's very first impression is the login list. This node is tiny, so
  // pulling it before the heavy orders/invoices payloads puts newly created
  // users on a fresh device's login screen within ~1-2s instead of ~25s
  // (new-user "not added" bug reported 30 Dec 2026).
  await pullList("users", "sgf_users");
  try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "users", count: counts.users ?? 0 } })); } catch { /* ignore */ }
  await pullList("customers", "sgf_customers");
  await pullList("products", "sgf_products");
  await pullList("orders", "sgf_orders");
  await pullList("invoices", "sgf_invoices");
  await pullList("appointments", "sgf_appointments");
  await pullList("checkins", "sgf_checkins");
  await pullList("specialPrices", "sgf_specialPrices");
  await pullList("auditLog", "sgf_auditLog");
  await pullList("followUps", "sgf_followUps");
  await pullList("followUpActions", "sgf_followUpActions");
  await pullList("collectionNotes", "sgf_collectionNotes");
  await pullList("collectionPromises", "sgf_collectionPromises");
  await pullList("accountHolds", "sgf_accountHolds");
  await pullList("receipts", "sgf_receipts");
  await pullList("creditNotes", "sgf_creditNotes");
  await pullList("salesReps", "sgf_salesReps");
  await pullList("corporateCustomers", "sgf_corporateCustomers");
  await pullList("purchaseOrders", "sgf_purchaseOrders");
  await pullList("barrels", "sgf_barrels");
  await pullList("certificatesOfCompliance", "sgf_certificatesOfCompliance");
  await pullList("packingListLines", "sgf_packingListLines");
  await pullList("systemLogs", "sgf_systemLogs");

  pullFromCloudDone = true;
  return counts;
}

// =============================================================================
// SUBSCRIPTIONS: Real-time sync FROM Firebase
// =============================================================================

function createSubscription<T>(
  path: string,
  storageKey: string,
  handler: (items: T[]) => void
): () => void {
  if (!db) return () => {};
  const r = ref(db, path);
  const unsub = onValue(r, (snap: any) => {
    if (!snap.exists()) {
      setStorageItem(storageKey, "[]");
      handler([]);
      return;
    }
    const val = snap.val();
    const list: T[] = Object.values(val);
    // PROTECTION: during bulk upload, onValue fires after each individual write with a
    // partial snapshot. Don't overwrite localStorage until the upload finishes.
    // uploadInProgress is 0 during normal operation AND during deletions —
    // so deletions propagate correctly to localStorage.
    if (storageKey === "sgf_products" && uploadInProgress > 0) {
      // Still notify handler so UI refreshes, but don't save partial data to localStorage
      handler(list);
      return;
    }
    setStorageItem(storageKey, JSON.stringify(list));
    handler(list);
  });
  return unsub;
}

function handleReceived(type: string, storageKey: string) {
  return (items: any[]) => {
    window.dispatchEvent(
      new CustomEvent("firebaseDataReceived", {
        detail: { type, count: items.length },
      })
    );
  };
}

function getCurrentUserRole(): string {
  try {
    const user = JSON.parse(localStorage.getItem("sgf_user") || "{}");
    return user.role || "";
  } catch { return ""; }
}

export function initAutoSync(): () => void {
  if (!isFirebaseReady()) return () => {};

  const unsubs: Array<() => void> = [];

  // v2.15.3 — SUBSCRIBE TO USERS FIRST. On a fresh device the login screen
  // lists users from memory while the cloud streams in; Firebase delivers
  // initial values in subscription-request order, and users was 15th of 21 —
  // stuck behind the ~1MB orders payload. A newly created user (e.g. Eric)
  // could take ~20s to appear on the new user's login screen. Subscribing to
  // users first makes the login list converge in ~1-2s instead.
  unsubs.push(subscribeToUsers(handleReceived("users", "sgf_users")));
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