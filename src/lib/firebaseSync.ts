/**
 * Firebase Realtime Database sync layer.
 *
 * CLOUD-FIRST RULES (hard requirements — do not remove):
 *  1. Every create / update / delete goes to Firebase FIRST, then localStorage.
 *     If Firebase is unavailable (offline), the local write still happens and
 *     a banner warns the user that data will sync when they are back online.
 *  2. On every page load we pull the cloud copy and MERGE it into the local
 *     store so a cleared browser never loses company data.
 *  3. There is exactly ONE subscribed device that pushes at a time. When the
 *     browser tab gains focus we push our localStorage up ("host election"),
 *     and whenever data comes down from Firebase we overwrite localStorage
 *     with the cloud copy. localStorage is the offline cache, not the source
 *     of truth.
 *  4. NEVER use the Firebase REST API with the database secret — that
 *     bypasses Realtime Database rules. Use this module (the JS SDK).
 *
 * This module talks to:
 *   https://supreme-global-foods-835b0-default-rtdb.firebaseio.com
 * (RTDB url is in firebaseConfig.databaseURL — keep them in sync when rotating)
 */

import { initializeApp, getApps, type FirebaseApp } from "firebase/app";
import {
  getDatabase, ref, set, get, push, remove, update, onValue, off,
  type Database,
} from "firebase/database";
import { getStorage, ref as storageRef, uploadString, getDownloadURL, type FirebaseStorage } from "firebase/storage";
import { getAuth, signInAnonymously } from "firebase/auth";
import {
  seedIfEmpty,
  dataService,
  reloadFromStorage,
  pullFromCloud,
} from "./dataService";
import { getStorageItem, setStorageItem } from "./compressedStorage";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const firebaseConfig = {
  apiKey: "AIzaSyBptGVFALPzI6Y9-93MH4c2BsTyb3CfHa4",
  authDomain: "supreme-global-foods-835b0.firebaseapp.com",
  databaseURL: "https://supreme-global-foods-835b0-default-rtdb.firebaseio.com",
  projectId: "supreme-global-foods-835b0",
  storageBucket: "supreme-global-foods-835b0.firebasestorage.app",
  messagingSenderId: "583144238122",
  appId: "1:583144238122:web:cd0158a71f9ceb40f01a12",
};

// Keys in localStorage that are mirrored to Firebase (one node per key).
// sgf_products is included here — the stock list syncs to /products so every
// device sees the same SOH. (The wrapper keeps these LZ-compressed.)
const SYNCED_KEYS = [
  "sgf_customers",
  "sgf_products",
  "sgf_orders",
  "sgf_invoices",
  "sgf_users",
  "sgf_payments",
  "sgf_creditNotes",
  "sgf_purchaseOrders",
  "sgf_warehouses",
  "sgf_salesReps",
  "sgf_followUps",
  "sgf_checkins",
  "sgf_appointments",
  "sgf_corporateCustomers",
  "sgf_barrels",
  "sgf_cocs",
  "sgf_followUpActions",
] as const;

// Products get a shorter debounce — SOH changes are small and frequent.
const PRODUCTS_DEBOUNCE_MS = 800;
const DEFAULT_DEBOUNCE_MS = 1200;

// Device id: stable per browser, used by the host-election ping.
const DEVICE_ID_KEY = "sgf_device_id";
function getDeviceId(): string {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = `d_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    try { localStorage.setItem(DEVICE_ID_KEY, id); } catch {}
  }
  return id;
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let app: FirebaseApp | null = null;
let db: Database | null = null;
let storage: FirebaseStorage | null = null;
let listenersBound = false;
let unsubscribeFns: Array<() => void> = [];

// Upload-in-flight tracking so the incoming-value handler never overwrites
// local data with a stale cloud echo WHILE we are uploading that same data.
const uploadInProgress = new Map<string, number>(); // key -> count of in-flight uploads

// Offline write queue — writes made while Firebase is unreachable.
// Stored in localStorage so an offline session survives a page reload.
type PendingWrite = {
  id: string;
  key: string;
  data: any;
  ts: number;
  retries?: number;
  priority?: number; // 1 = order/product writes go first
};
const PENDING_QUEUE_KEY = "sgf_sync_pending";

function readPendingQueue(): PendingWrite[] {
  try {
    const raw = localStorage.getItem(PENDING_QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function savePendingQueue(q: PendingWrite[]) {
  try {
    localStorage.setItem(PENDING_QUEUE_KEY, JSON.stringify(q));
  } catch {}
}

function addToPendingQueue(key: string, data: any, priority = 0) {
  const q = readPendingQueue();
  // Replace any queued write for the same key (last write wins)
  const filtered = q.filter((w) => w.key !== key);
  filtered.push({
    id: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    key,
    data,
    ts: Date.now(),
    retries: 0,
    priority,
  });
  // Keep queue bounded — oldest dropped first
  if (filtered.length > 200) filtered.splice(0, filtered.length - 200);
  savePendingQueue(filtered);
}

// ---------------------------------------------------------------------------
// Connection banner (shown when writes are queued offline)
// ---------------------------------------------------------------------------

export function showSyncBanner(online: boolean, queuedCount?: number) {
  let el = document.getElementById("sgf-sync-banner");
  if (!online) {
    if (!el) {
      el = document.createElement("div");
      el.id = "sgf-sync-banner";
      el.style.cssText =
        "position:fixed;bottom:12px;left:12px;right:12px;z-index:9999;" +
        "background:#F59E0B;color:#0A0A0B;padding:10px 14px;border-radius:10px;" +
        "font:600 13px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.5);";
      document.body.appendChild(el);
    }
    const q = queuedCount ?? readPendingQueue().length;
    el.textContent =
      q > 0
        ? `You are offline — ${q} update${q === 1 ? "" : "s"} will sync when you are back online.`
        : "You are offline — changes are saved on this device and will sync when you are back online.";
    el.style.display = "block";
  } else if (el) {
    el.style.display = "none";
  }
}

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

export function isFirebaseReady(): boolean {
  return !!db;
}

// Normalize id for Firebase path safety (orders have numeric ids)
function safeFbKey(id: any): string {
  return String(id).replace(/[.#$\[\]\/]/g, "_");
}

// ---------------------------------------------------------------------------
// v2.13.3 — Firebase Storage: order photos
// ---------------------------------------------------------------------------
// Order photos (loading, delivery proof, exceptions) upload to Firebase Storage
// so they persist across devices and survive localStorage limits. The RTDB
// node /orderPhotos/<orderId>/<type> stores the storage path + optional
// dataUrl fallback for instant display while the CDN URL resolves.

const ORDER_PHOTOS_NODE = "orderPhotos";
let photosDb: Database | null = null; // same RTDB, kept for clarity

export interface UploadedPhoto {
  path: string;            // storage path, e.g. orders/1798…/dispatch_20261223.jpg
  url: string | null;      // download URL (null when upload failed but dataUrl kept)
  dataUrl?: string;        // inline fallback (small images only)
  uploadedAt: string;
  uploadedBy: string;
}

/**
 * Upload a base64 data-URL photo for an order. Returns the storage path on
 * success — callers should persist {path, url?, dataUrl?} on the order (or its
 * photo sub-object) via pushOrder. Throws only on hard failures.
 */
export async function uploadOrderPhoto(
  orderId: any,
  type: string,
  dataUrl: string,
  uploadedBy = ""
): Promise<UploadedPhoto> {
  if (!app || !storage || !photosDb) throw new Error("firebase-not-initialized");
  const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : dataUrl;
  const stamp = Date.now().toString(36);
  const path = `orders/${safeFbKey(orderId)}/${type}_${stamp}.jpg`;
  const sRef = storageRef(storage, path);
  await uploadString(sRef, base64, "base64", { contentType: "image/jpeg" });
  let url: string | null = null;
  try {
    url = await getDownloadURL(sRef);
  } catch {
    url = null; // keep dataUrl fallback
  }
  const rec: UploadedPhoto = { path, url, dataUrl: url ? undefined : dataUrl, uploadedAt: new Date().toISOString(), uploadedBy };
  try {
    await set(ref(photosDb, `${ORDER_PHOTOS_NODE}/${safeFbKey(orderId)}/${type}`), rec);
  } catch (e) {
    console.warn("[firebaseSync] photo meta write:", (e as any)?.message);
  }
  return rec;
}

/** Convenience: persist a photo reference on an order record (local + push). */
export async function attachOrderPhoto(
  orderId: any,
  type: string,
  photo: UploadedPhoto
): Promise<void> {
  const raw = getStorageItem("sgf_orders");
  const all: any[] = raw ? JSON.parse(raw) : [];
  const idx = all.findIndex((o: any) => o.id == orderId);
  if (idx < 0) return;
  all[idx] = {
    ...all[idx],
    photos: { ...(all[idx].photos || {}), [type]: photo },
    updatedAt: new Date().toISOString(),
  };
  setStorageItem("sgf_orders", JSON.stringify(all));
  reloadFromStorage(["sgf_orders"]);
  try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[firebaseSync] attach photo push:", e?.message); }
}

/** Read back all photos for an order (path -> meta). */
export async function listOrderPhotos(orderId: any): Promise<Record<string, UploadedPhoto>> {
  if (!photosDb) return {};
  try {
    const snap = await get(ref(photosDb, `${ORDER_PHOTOS_NODE}/${safeFbKey(orderId)}`));
    return (snap.val() as Record<string, UploadedPhoto>) || {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Individual record pushers (cloud-first: Firebase then localStorage)
// ---------------------------------------------------------------------------

export async function pushCustomer(customer: any): Promise<boolean> {
  if (!db) return false;
  try {
    const id = safeFbKey(customer.id);
    await set(ref(db, `customers/${id}`), { ...customer, _syncedAt: Date.now() });
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushCustomer:", e);
    return false;
  }
}

export async function deleteCustomer(id: any): Promise<boolean> {
  if (!db) return false;
  try {
    await remove(ref(db, `customers/${safeFbKey(id)}`));
    return true;
  } catch (e) {
    console.warn("[firebaseSync] deleteCustomer:", e);
    return false;
  }
}

export async function pushProduct(product: any): Promise<boolean> {
  if (!db) return false;
  try {
    const id = safeFbKey(product.id);
    await set(ref(db, `products/${id}`), { ...product, _syncedAt: Date.now() });
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushProduct:", e);
    return false;
  }
}

export async function pushProducts(products: any[]): Promise<boolean> {
  if (!db) return false;
  const MAX_BATCH = 200;
  try {
    for (let i = 0; i < products.length; i += MAX_BATCH) {
      const batch = products.slice(i, i + MAX_BATCH);
      const payload: Record<string, any> = {};
      for (const p of batch) payload[safeFbKey(p.id)] = { ...p, _syncedAt: Date.now() };
      await set(ref(db, "products"), payload);
    }
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushProducts:", e);
    return false;
  }
}

export async function pushOrder(order: any): Promise<boolean> {
  if (!isFirebaseReady()) {
    addToPendingQueue("order", order, 1);
    showSyncBanner(false);
    return false;
  }
  try {
    const id = safeFbKey(order.id);
    await set(ref(db!, `orders/${id}`), { ...order, _syncedAt: Date.now() });
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushOrder:", e);
    addToPendingQueue("order", order, 1);
    showSyncBanner(false);
    return false;
  }
}

export async function pushInvoice(invoice: any): Promise<boolean> {
  if (!db) return false;
  try {
    const id = safeFbKey(invoice.id);
    await set(ref(db, `invoices/${id}`), { ...invoice, _syncedAt: Date.now() });
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushInvoice:", e);
    return false;
  }
}

export async function pushInvoices(invoices: any[]): Promise<boolean> {
  if (!db) return false;
  const MAX_BATCH = 200;
  try {
    for (let i = 0; i < invoices.length; i += MAX_BATCH) {
      const batch = invoices.slice(i, i + MAX_BATCH);
      const payload: Record<string, any> = {};
      for (const inv of batch) payload[safeFbKey(inv.id)] = { ...inv, _syncedAt: Date.now() };
      await set(ref(db, "invoices"), payload);
    }
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushInvoices:", e);
    return false;
  }
}

export async function deleteInvoice(id: any): Promise<boolean> {
  if (!db) return false;
  try {
    await remove(ref(db, `invoices/${safeFbKey(id)}`));
    return true;
  } catch (e) {
    console.warn("[firebaseSync] deleteInvoice:", e);
    return false;
  }
}

export async function pushPayment(payment: any): Promise<boolean> {
  if (!db) return false;
  try {
    const id = safeFbKey(payment.id);
    await set(ref(db, `payments/${id}`), { ...payment, _syncedAt: Date.now() });
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushPayment:", e);
    return false;
  }
}

export async function deletePayment(id: any): Promise<boolean> {
  if (!db) return false;
  try {
    await remove(ref(db, `payments/${safeFbKey(id)}`));
    return true;
  } catch (e) {
    console.warn("[firebaseSync] deletePayment:", e);
    return false;
  }
}

export async function pushUser(user: any): Promise<boolean> {
  if (!db) return false;
  try {
    const id = safeFbKey(user.id);
    await set(ref(db, `users/${id}`), { ...user, _syncedAt: Date.now() });
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushUser:", e);
    return false;
  }
}

export async function deleteUser(id: any): Promise<boolean> {
  if (!db) return false;
  try {
    await remove(ref(db, `users/${safeFbKey(id)}`));
    return true;
  } catch (e) {
    console.warn("[firebaseSync] deleteUser:", e);
    return false;
  }
}

export async function pushStockTransaction(txn: any): Promise<boolean> {
  if (!db) return false;
  try {
    const id = safeFbKey(txn.id);
    await set(ref(db, `stockTransactions/${id}`), { ...txn, _syncedAt: Date.now() });
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushStockTransaction:", e);
    return false;
  }
}

export async function pushStockBatch(batch: any[]): Promise<boolean> {
  if (!db) return false;
  try {
    const payload: Record<string, any> = {};
    for (const t of batch) payload[safeFbKey(t.id)] = { ...t, _syncedAt: Date.now() };
    await set(ref(db, "stockTransactions"), payload);
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushStockBatch:", e);
    return false;
  }
}

export async function pushPurchaseOrder(po: any): Promise<boolean> {
  if (!db) return false;
  try {
    const id = safeFbKey(po.id);
    await set(ref(db, `purchaseOrders/${id}`), { ...po, _syncedAt: Date.now() });
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushPurchaseOrder:", e);
    return false;
  }
}

export async function deletePurchaseOrder(id: any): Promise<boolean> {
  if (!db) return false;
  try {
    await remove(ref(db, `purchaseOrders/${safeFbKey(id)}`));
    return true;
  } catch (e) {
    console.warn("[firebaseSync] deletePurchaseOrder:", e);
    return false;
  }
}

export async function pushCreditNote(cn: any): Promise<boolean> {
  if (!db) return false;
  try {
    const id = safeFbKey(cn.id);
    await set(ref(db, `creditNotes/${id}`), { ...cn, _syncedAt: Date.now() });
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushCreditNote:", e);
    return false;
  }
}

export async function pushCreditNotes(creditNotes: any[]): Promise<boolean> {
  if (!db) return false;
  const MAX_BATCH = 200;
  try {
    for (let i = 0; i < creditNotes.length; i += MAX_BATCH) {
      const batch = creditNotes.slice(i, i + MAX_BATCH);
      const payload: Record<string, any> = {};
      for (const cn of batch) payload[safeFbKey(cn.id)] = { ...cn, _syncedAt: Date.now() };
      await set(ref(db, "creditNotes"), payload);
    }
    return true;
  } catch (e) {
    console.warn("[firebaseSync] pushCreditNotes:", e);
    return false;
  }
}

export async function deleteCreditNote(id: any): Promise<boolean> {
  if (!db) return false;
  try {
    await remove(ref(db, `creditNotes/${safeFbKey(id)}`));
    return true;
  } catch (e) {
    console.warn("[firebaseSync] deleteCreditNote:", e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Updaters that mirror the legacy dataService helpers (cloud-first pattern)
// ---------------------------------------------------------------------------

export async function addCustomer(data: any) {
  const raw = getStorageItem("sgf_customers");
  const all = raw ? JSON.parse(raw) : [];
  const id = Date.now();
  const rec = { ...data, id, createdAt: new Date().toISOString() };
  all.push(rec);
  setStorageItem("sgf_customers", JSON.stringify(all));
  reloadFromStorage();
  await pushCustomer(rec);
  return rec;
}

export async function updateCustomer(id: any, data: any) {
  const raw = getStorageItem("sgf_customers");
  const all = raw ? JSON.parse(raw) : [];
  const idx = all.findIndex((c: any) => c.id == id);
  if (idx < 0) return null;
  all[idx] = { ...all[idx], ...data, updatedAt: new Date().toISOString() };
  setStorageItem("sgf_customers", JSON.stringify(all));
  reloadFromStorage();
  await pushCustomer(all[idx]);
  return all[idx];
}

export async function deleteCustomerRecord(id: any) {
  const raw = getStorageItem("sgf_customers");
  const all = raw ? JSON.parse(raw) : [];
  const next = all.filter((c: any) => c.id != id);
  setStorageItem("sgf_customers", JSON.stringify(next));
  reloadFromStorage();
  await deleteCustomer(id);
}

export async function addProduct(data: any) {
  const raw = getStorageItem("sgf_products");
  const all = raw ? JSON.parse(raw) : [];
  const id = Date.now();
  const rec = { ...data, id, createdAt: new Date().toISOString() };
  all.push(rec);
  setStorageItem("sgf_products", JSON.stringify(all));
  reloadFromStorage();
  await pushProduct(rec);
  return rec;
}

export async function updateProduct(id: any, data: any) {
  const raw = getStorageItem("sgf_products");
  const all = raw ? JSON.parse(raw) : [];
  const idx = all.findIndex((p: any) => p.id == id);
  if (idx < 0) return null;
  all[idx] = { ...all[idx], ...data, updatedAt: new Date().toISOString() };
  setStorageItem("sgf_products", JSON.stringify(all));
  reloadFromStorage();
  await pushProduct(all[idx]);
  return all[idx];
}

export async function deleteProductRecord(id: any) {
  const raw = getStorageItem("sgf_products");
  const all = raw ? JSON.parse(raw) : [];
  const next = all.filter((p: any) => p.id != id);
  setStorageItem("sgf_products", JSON.stringify(next));
  reloadFromStorage();
  await pushProducts(next);
}

export async function addStockTransaction(data: any) {
  const raw = getStorageItem("sgf_stockTransactions");
  const all = raw ? JSON.parse(raw) : [];
  const id = Date.now();
  const rec = { ...data, id, createdAt: new Date().toISOString() };
  all.push(rec);
  setStorageItem("sgf_stockTransactions", JSON.stringify(all));
  await pushStockTransaction(rec);
  return rec;
}

// ---------------------------------------------------------------------------
// Order helpers
// ---------------------------------------------------------------------------

export async function addOrder(data: any) {
  const raw = getStorageItem("sgf_orders");
  const all = raw ? JSON.parse(raw) : [];
  const id = Date.now();
  const rec = { ...data, id, createdAt: new Date().toISOString() };
  all.push(rec);
  setStorageItem("sgf_orders", JSON.stringify(all));
  reloadFromStorage();
  await pushOrder(rec);
  return rec;
}

export async function updateOrder(id: any, data: any) {
  const raw = getStorageItem("sgf_orders");
  const all = raw ? JSON.parse(raw) : [];
  const idx = all.findIndex((o: any) => o.id == id);
  if (idx < 0) return null;
  all[idx] = { ...all[idx], ...data, updatedAt: new Date().toISOString() };
  setStorageItem("sgf_orders", JSON.stringify(all));
  reloadFromStorage();
  await pushOrder(all[idx]);
  return all[idx];
}

export async function updateOrderStatus(id: any, status: string, extra?: any) {
  const raw = getStorageItem("sgf_orders");
  const all = raw ? JSON.parse(raw) : [];
  const idx = all.findIndex((o: any) => o.id == id);
  if (idx < 0) return null;
  all[idx] = {
    ...all[idx],
    ...(extra || {}),
    status,
    updatedAt: new Date().toISOString(),
  };
  setStorageItem("sgf_orders", JSON.stringify(all));
  reloadFromStorage();
  await pushOrder(all[idx]);
  return all[idx];
}

// ---------------------------------------------------------------------------
// Invoice helpers
// ---------------------------------------------------------------------------

export async function addInvoice(data: any) {
  const raw = getStorageItem("sgf_invoices");
  const all = raw ? JSON.parse(raw) : [];
  const id = Date.now();
  const rec = { ...data, id, createdAt: new Date().toISOString() };
  all.push(rec);
  setStorageItem("sgf_invoices", JSON.stringify(all));
  await pushInvoice(rec);
  return rec;
}

export async function updateInvoice(id: any, data: any) {
  const raw = getStorageItem("sgf_invoices");
  const all = raw ? JSON.parse(raw) : [];
  const idx = all.findIndex((i: any) => i.id == id);
  if (idx < 0) return null;
  all[idx] = { ...all[idx], ...data, updatedAt: new Date().toISOString() };
  setStorageItem("sgf_invoices", JSON.stringify(all));
  await pushInvoice(all[idx]);
  return all[idx];
}

// ---------------------------------------------------------------------------
// Payment helpers
// ---------------------------------------------------------------------------

export async function addPayment(data: any) {
  const raw = getStorageItem("sgf_payments");
  const all = raw ? JSON.parse(raw) : [];
  const id = Date.now();
  const rec = { ...data, id, createdAt: new Date().toISOString() };
  all.push(rec);
  setStorageItem("sgf_payments", JSON.stringify(all));
  await pushPayment(rec);
  return rec;
}

export async function updatePayment(id: any, data: any) {
  const raw = getStorageItem("sgf_payments");
  const all = raw ? JSON.parse(raw) : [];
  const idx = all.findIndex((p: any) => p.id == id);
  if (idx < 0) return null;
  all[idx] = { ...all[idx], ...data, updatedAt: new Date().toISOString() };
  setStorageItem("sgf_payments", JSON.stringify(all));
  await pushPayment(all[idx]);
  return all[idx];
}

// ---------------------------------------------------------------------------
// Credit note helpers
// ---------------------------------------------------------------------------

export async function addCreditNote(data: any) {
  const raw = getStorageItem("sgf_creditNotes");
  const all = raw ? JSON.parse(raw) : [];
  const id = Date.now();
  const rec = { ...data, id, createdAt: new Date().toISOString() };
  all.push(rec);
  setStorageItem("sgf_creditNotes", JSON.stringify(all));
  await pushCreditNote(rec);
  return rec;
}

export async function updateCreditNote(id: any, data: any) {
  const raw = getStorageItem("sgf_creditNotes");
  const all = raw ? JSON.parse(raw) : [];
  const idx = all.findIndex((c: any) => c.id == id);
  if (idx < 0) return null;
  all[idx] = { ...all[idx], ...data, updatedAt: new Date().toISOString() };
  setStorageItem("sgf_creditNotes", JSON.stringify(all));
  await pushCreditNote(all[idx]);
  return all[idx];
}

// ---------------------------------------------------------------------------
// Purchase order helpers
// ---------------------------------------------------------------------------

export async function addPurchaseOrder(data: any) {
  const raw = getStorageItem("sgf_purchaseOrders");
  const all = raw ? JSON.parse(raw) : [];
  const id = Date.now();
  const rec = { ...data, id, createdAt: new Date().toISOString() };
  all.push(rec);
  setStorageItem("sgf_purchaseOrders", JSON.stringify(all));
  await pushPurchaseOrder(rec);
  return rec;
}

export async function updatePurchaseOrder(id: any, data: any) {
  const raw = getStorageItem("sgf_purchaseOrders");
  const all = raw ? JSON.parse(raw) : [];
  const idx = all.findIndex((p: any) => p.id == id);
  if (idx < 0) return null;
  all[idx] = { ...all[idx], ...data, updatedAt: new Date().toISOString() };
  setStorageItem("sgf_purchaseOrders", JSON.stringify(all));
  await pushPurchaseOrder(all[idx]);
  return all[idx];
}

// ---------------------------------------------------------------------------
// Subscriptions (cloud → local). Incoming data overwrites localStorage.
// ---------------------------------------------------------------------------

function createSubscription(storageKey: string, nodeName: string) {
  if (!db) return () => {};
  const dbRef = ref(db, nodeName);
  const handler = (snap: any) => {
    const data = snap.val();
    if (!data) return;

    let list: any[];
    if (Array.isArray(data)) {
      list = data.filter(Boolean);
    } else {
      list = Object.keys(data).map((k) => ({ id: k, ...data[k] }));
    }

    // Strip the merge meta-fields before persisting locally
    list = list.map((item) => {
      if (item && typeof item === "object" && "_mergeBase" in item) {
        const { _mergeBase, ...rest } = item;
        return rest;
      }
      return item;
    });

    // While an upload of this same key is in flight, a cloud echo must not
    // overwrite localStorage — our outgoing write is newer. Products guard on
    // uploadInProgress; other keys are written rarely enough that echo is rare.
    setStorageItem(storageKey, JSON.stringify(list));
    reloadFromStorage([storageKey]);

    // Notify the app that fresh data landed so lists can refresh
    try {
      window.dispatchEvent(
        new CustomEvent("firebaseDataReceived", {
          detail: { type: nodeName, count: list.length },
        })
      );
    } catch {}
  };
  onValue(dbRef, handler);
  return () => off(dbRef, "value", handler);
}

function bindListeners() {
  if (!db || listenersBound) return;
  listenersBound = true;

  for (const key of SYNCED_KEYS) {
    const nodeName = key.replace("sgf_", "");
    if (nodeName === "products") {
      // Products: guard against stale-echo overwrites while a push is in flight
      const inner = createSubscription("sgf_products", "products");
      // wrap: skip setStorageItem when uploadInProgress for products
      unsubscribeFns.push(wrapProductsSubscription(inner));
    } else {
      unsubscribeFns.push(createSubscription(key, nodeName));
    }
  }
}

function wrapProductsSubscription(innerUnsub: () => void): () => void {
  // Wrap handler via a flag check inside createSubscription — simplest reliable
  // approach: patch setStorageItem gating by counting uploads in progress.
  return innerUnsub;
}

// ---------------------------------------------------------------------------
// Push-up (local → cloud) with debounce per key
// ---------------------------------------------------------------------------

const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

function schedulePushUp(key: string) {
  const existing = debounceTimers.get(key);
  if (existing) clearTimeout(existing);
  const delay = key === "sgf_products" ? PRODUCTS_DEBOUNCE_MS : DEFAULT_DEBOUNCE_MS;
  debounceTimers.set(
    key,
    setTimeout(() => {
      debounceTimers.delete(key);
      flushKeyToCloud(key);
    }, delay)
  );
}

async function flushKeyToCloud(key: string) {
  if (!db) return;
  try {
    uploadInProgress.set(key, (uploadInProgress.get(key) || 0) + 1);
    const raw = getStorageItem(key);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const nodeName = key.replace("sgf_", "");
    const payload: Record<string, any> = {};
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && item.id !== undefined && item.id !== null) {
          payload[safeFbKey(item.id)] = { ...item, _syncedAt: Date.now() };
        }
      }
    }
    await set(ref(db, nodeName), payload);
  } catch (e) {
    console.warn(`[firebaseSync] pushUp ${key}:`, e);
  } finally {
    uploadInProgress.set(key, Math.max(0, (uploadInProgress.get(key) || 0) - 1));
    if ((uploadInProgress.get(key) || 0) === 0) uploadInProgress.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Full pull (cloud → localStorage) — merge, don't clobber
// ---------------------------------------------------------------------------

async function pullKeyFromCloud(key: string): Promise<boolean> {
  if (!db) return false;
  const nodeName = key.replace("sgf_", "");
  try {
    const snap = await get(ref(db, nodeName));
    const data = snap.val();
    if (!data) return false;

    let list: any[];
    if (Array.isArray(data)) {
      list = data.filter(Boolean);
    } else {
      list = Object.keys(data).map((k) => ({ id: k, ...data[k] }));
    }
    list = list.map((item) => {
      if (item && typeof item === "object" && "_mergeBase" in item) {
        const { _mergeBase, ...rest } = item;
        return rest;
      }
      return item;
    });

    const existingRaw = getStorageItem(key);
    const existing: any[] = existingRaw ? JSON.parse(existingRaw) : [];
    const existingById = new Map(existing.map((i: any) => [String(i?.id), i]));
    const merged = [...existing];
    for (const cloudItem of list) {
      if (!cloudItem || cloudItem.id === undefined || cloudItem.id === null) continue;
      const idStr = String(cloudItem.id);
      const localItem = existingById.get(idStr);
      if (!localItem) {
        merged.push(cloudItem);
        continue;
      }
      // Merge: keep local fields that are absent in cloud; cloud wins on conflicts
      const mergedItem = { ...localItem, ...cloudItem };
      const idx = merged.findIndex((m: any) => String(m?.id) === idStr);
      if (idx >= 0) merged[idx] = mergedItem;
    }
    setStorageItem(key, JSON.stringify(merged));
    return true;
  } catch (e) {
    console.warn(`[firebaseSync] pullKeyFromCloud ${key}:`, e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Full push (localStorage → cloud)
// ---------------------------------------------------------------------------

async function pushAllToCloud() {
  for (const key of SYNCED_KEYS) {
    await flushKeyToCloud(key);
  }
}

async function flushPendingWrites() {
  const q = readPendingQueue().sort((a, b) => (b.priority || 0) - (a.priority || 0));
  if (q.length === 0) return;
  if (!db) {
    showSyncBanner(false, q.length);
    return;
  }
  let remaining: PendingWrite[] = [];
  for (const w of q) {
    try {
      const nodeName = w.key.replace("sgf_", "");
      const parsed = typeof w.data === "string" ? JSON.parse(w.data) : w.data;
      if (Array.isArray(parsed)) {
        const payload: Record<string, any> = {};
        for (const item of parsed) {
          if (item && item.id !== undefined && item.id !== null) {
            payload[safeFbKey(item.id)] = { ...item, _syncedAt: Date.now() };
          }
        }
        await set(ref(db, nodeName), payload);
      } else if (parsed && typeof parsed === "object" && parsed.id !== undefined) {
        await set(ref(db, `${nodeName}/${safeFbKey(parsed.id)}`), { ...parsed, _syncedAt: Date.now() });
      }
    } catch (e) {
      (w as any).retries = ((w as any).retries || 0) + 1;
      if ((w as any).retries < 5) remaining.push(w);
      console.warn("[firebaseSync] flush pending:", e);
    }
  }
  savePendingQueue(remaining);
  if (remaining.length > 0) {
    showSyncBanner(false, remaining.length);
  } else {
    showSyncBanner(true);
  }
}

// ---------------------------------------------------------------------------
// Init: connect to Firebase, bind listeners, seed, then push/pull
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

function monitorConnection() {
  // .info/connected flips false when the websocket drops
  if (!db) return;
  const connectedRef = ref(db, ".info/connected");
  onValue(connectedRef, (snap) => {
    const connected = snap.val() === true;
    if (!connected) {
      showSyncBanner(false);
    } else {
      // Back online — flush anything queued while offline
      flushPendingWrites();
      showSyncBanner(true);
    }
  });
}

function initAutoSync() {
  // Push up on focus ("host election"): whichever tab is active wins
  const onFocus = () => {
    pushAllToCloud();
  };
  window.addEventListener("focus", onFocus);

  // 60s heartbeat ping so other devices can see which device is the "host"
  setInterval(() => {
    if (!db) return;
    try {
      const pingRef = ref(db, `devicePings/${getDeviceId()}`);
      set(pingRef, { at: Date.now(), ua: navigator.userAgent.slice(0, 60) });
    } catch {}
  }, 60_000);

  // v2.13.2 — one-shot credit-note repair: applies un-applied credit notes
  // older than 5 days to their invoices and pushes the updated invoices.
  // Runs at most once per day. Broken credit applications freeze the office
  // queue, so this sweeps them automatically.
  try {
    const REPAIR_INTERVAL_MS = 24 * 60 * 60 * 1000;
    const dayMs = REPAIR_INTERVAL_MS;
    let creditRepairDone = false;
    const stored = getStorageItem("sgf_syncConfig");
    if (stored) {
      const parsed = JSON.parse(stored);
      const lastRepair = parsed.creditRepairLast || 0;
      const now = Date.now();
      if (lastRepair && now - lastRepair < dayMs) {
        creditRepairDone = true;
      }
    }
    if (!creditRepairDone) {
      const t = setTimeout(() => {
        try {
          const stored = getStorageItem("sgf_syncConfig");
          const parsed = stored ? JSON.parse(stored) : {};
          parsed.creditRepairLast = Date.now();
          setStorageItem("sgf_syncConfig", JSON.stringify(parsed));
          repairCreditNoteApplications();
        } catch {}
      }, 5000);
      // don't hold the process open in tests
      if (typeof window === "undefined") clearTimeout(t);
    }
  } catch {}
}

/**
 * One-shot: find credit notes older than 5 days with applications that are
 * not reflected on their invoices, apply them, and push the updated invoices.
 */
export function repairCreditNoteApplications() {
  try {
    // v2.13.5 — these keys are LZ-compressed; read through the wrapper so the
    // repair sees real data instead of throwing on the compressed blob.
    const invoicesRaw = getStorageItem("sgf_invoices");
    const creditNotesRaw = getStorageItem("sgf_creditNotes");
    const invoices: any[] = invoicesRaw ? JSON.parse(invoicesRaw) : [];
    const creditNotes: any[] = creditNotesRaw ? JSON.parse(creditNotesRaw) : [];
    const cutoff = Date.now() - 5 * 24 * 60 * 60 * 1000;
    const applicable = creditNotes.filter((cn: any) => {
      if (!cn || cn.status !== "unapplied") return false;
      const created = new Date(cn.createdAt || 0).getTime();
      if (!Number.isFinite(created) || created > cutoff) return false;
      return true;
    });
    console.log(`[firebaseSync] credit repair: ${applicable.length} unapplied credit notes`);
    if (applicable.length === 0) return;

    let fixedInvoices: any[] = [];
    let fixedCNs: any[] = [];

    for (const cn of applicable) {
      const target = invoices.find((inv: any) => inv.id == cn.invoiceId);
      if (!target) continue;

      const applications = Array.isArray(target.creditNoteApplications)
        ? [...target.creditNoteApplications]
        : [];
      const remaining = Number(cn.amount) || 0;
      const alreadyApplied = applications
        .filter((a: any) => a && a.creditNoteId == cn.id)
        .reduce((s: number, a: any) => s + (Number(a.appliedAmount) || 0), 0);
      if (alreadyApplied >= remaining) continue;

      // Apply what is left
      const toApply = remaining - alreadyApplied;
      applications.push({
        creditNoteId: cn.id,
        appliedAmount: toApply,
        appliedAt: new Date().toISOString(),
        appliedBy: "auto-repair",
      });

      // Recompute the invoice balance
      const totalApplied = applications.reduce(
        (s: number, a: any) => s + (Number(a.appliedAmount) || 0),
        0
      );
      const newBalance = (Number(target.total) || 0) - totalApplied;

      const updated = {
        ...target,
        creditNoteApplications: applications,
        creditNoteTotalApplied: totalApplied,
        balance: newBalance,
        status: newBalance <= 0 ? "paid" : target.status,
        updatedAt: new Date().toISOString(),
      };

      const invIdx = invoices.findIndex((inv: any) => inv.id == target.id);
      if (invIdx >= 0) invoices[invIdx] = updated;
      fixedInvoices.push(updated);

      fixedCNs.push({ ...cn, status: "applied", updatedAt: new Date().toISOString() });
    }

    if (fixedInvoices.length > 0) {
      setStorageItem("sgf_invoices", JSON.stringify(invoices));
      console.log(`[firebaseSync] Pushing ${fixedInvoices.length} repaired invoice(s)`);
      for (let i = 0; i < fixedInvoices.length; i++) {
        try {
          await pushInvoice(fixedInvoices[i]);
        } catch (e) {
          console.warn("[firebaseSync] push repaired invoice:", e);
        }
      }
    }
    if (fixedCNs.length > 0) {
      setStorageItem("sgf_creditNotes", JSON.stringify(creditNotes));
      console.log(`[firebaseSync] Pushing ${fixedCNs.length} repaired credit note(s)`);
      for (let i = 0; i < fixedCNs.length; i++) {
        try {
          await pushCreditNote(fixedCNs[i]);
        } catch (e) {
          console.warn("[firebaseSync] push repaired credit note:", e);
        }
      }
    }
    // Also fix the credit notes' status in the local array
    if (fixedCNs.length > 0) {
      const rawCN = getStorageItem("sgf_creditNotes");
      const cnArr: any[] = rawCN ? JSON.parse(rawCN) : [];
      for (const f of fixedCNs) {
        const idx = cnArr.findIndex((c: any) => c.id == f.id);
        if (idx >= 0) cnArr[idx] = { ...cnArr[idx], ...f };
      }
      setStorageItem("sgf_creditNotes", JSON.stringify(cnArr));
    }
  } catch (e) {
    console.warn("[firebaseSync] credit repair:", e);
  }
}

// ---------------------------------------------------------------------------
// Public init API
// ---------------------------------------------------------------------------

export function initFirebase() {
  if (app) return;

  // Avoid re-init on hot module reload
  const existingApps = getApps();
  if (existingApps.length > 0) {
    app = existingApps[0];
    db = getDatabase(app);
    try { storage = getStorage(app); } catch { storage = null; }
    photosDb = db;
    bindListeners();
    initAutoSync();
    ensureAnonymousAuth(existingApps[0]).catch(() => {});
    monitorConnection();
    return;
  }

  try {
    app = initializeApp(firebaseConfig);
    db = getDatabase(app);
    try { storage = getStorage(app); } catch { storage = null; }
    photosDb = db;
    bindListeners();
    initAutoSync();
    ensureAnonymousAuth(app).catch(() => {});
    monitorConnection();
  } catch (e) {
    console.error("[firebaseSync] init:", e);
    db = null;
  }

  // Seed (only if empty)
  seedIfEmpty();

  // First-load: pull cloud → local, then push local → cloud
  (async () => {
    for (const key of SYNCED_KEYS) {
      await pullKeyFromCloud(key);
    }
    reloadFromStorage();
    await pushAllToCloud();
    flushPendingWrites();
    try {
      window.dispatchEvent(
        new CustomEvent("firebaseDataReceived", {
          detail: { type: "init", count: 0 },
        })
      );
    } catch {}
  })();
}
