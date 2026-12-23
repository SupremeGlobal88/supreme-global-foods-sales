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

/**
 * Firebase RTDB sync layer.
 *
 * CLOUD-FIRST RULES (in effect):
 *  - Firebase RTDB is the source of truth.
 *  - Local storage is a local cache.
 *  - On every signed-in device a change is written to Firebase immediately
 *    through this module and then loaded into local memory.
 *  - The UI talks to the TRPC "server" (local DB over localStorage); these
 *    helpers push the same records to Firebase so every device converges.
 *  - realtimeSync subscribes to the whole database and mirrors writes into
 *    localStorage + a reload event so the app stays live on all devices.
 *  - All sync is best-effort: failures are logged and never thrown to the UI.
 *
 * Security: Firebase config here is deliberately the public client config
 * (same as Firebase Hosting would expose). Protect data with RTDB rules.
 */

const firebaseConfig = {
  apiKey: "AIzaSyBO30V0AQS4vADrnetuOhDPIJbEgGRtmg",
  authDomain: "supreme-global-foods-835b0.firebaseapp.com",
  databaseURL: "https://supreme-global-foods-835b0-default-rtdb.firebaseio.com",
  projectId: "supreme-global-foods-835b0",
  storageBucket: "supreme-global-foods-835b0.firebasestorage.app",
  messagingSenderId: "592777245798",
  appId: "1:592777245798:web:8a02b1b5a0c45cb43a1a31",
};

let app: any = null;
let db: any = null;
let listeners: (() => void)[] = [];
let syncStarted = false;

/** Lazily initialise Firebase (browser only). */
function ensureApp() {
  if (typeof window === "undefined") return false;
  if (app) return true;
  try {
    const existing = getApps();
    app = existing.length > 0 ? existing[0] : initializeApp(firebaseConfig);
    db = getDatabase(app);
    return true;
  } catch (e) {
    console.warn("[firebase] init failed:", e);
    return false;
  }
}

export function isFirebaseReady() {
  return ensureApp();
}

/** Stable path segment: RTDB forbids . # $ [ ] in keys. */
function safeFbKey(id: any) {
  return String(id).replace(/[.#$\[\]]/g, "_");
}

/** Ordered child keys (RTDB arrays behave best with push-style keys). */
function fbPushKey(path: string) {
  try {
    const r = ref(db, path);
    const k: any = (r as any).push?.();
    return k?.key as string;
  } catch {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
}

function logWarn(scope: string, e: any) {
  console.warn(`[firebaseSync:${scope}]`, e?.code || e?.message || e);
}

/** Read a collection from Firebase (once). Returns [] when offline. */
export async function fbList(path: string): Promise<any[]> {
  if (!ensureApp()) return [];
  try {
    const snap = await get(ref(db, path));
    const val = snap.val();
    if (!val) return [];
    return Object.values(val);
  } catch (e) {
    logWarn(`list ${path}`, e);
    return [];
  }
}

/** Push a full record to Firebase (preserving the numeric id field). */
export async function fbPush(path: string, record: any, idField = "id") {
  if (!ensureApp()) return;
  try {
    const id = record?.[idField];
    const key = safeFbKey(id ?? fbPushKey(path));
    await set(ref(db, `${path}/${key}`), record);
  } catch (e) {
    logWarn(`push ${path}`, e);
  }
}

/** Remove a record from Firebase. */
export async function fbRemove(path: string, id: any) {
  if (!ensureApp()) return;
  try {
    await remove(ref(db, `${path}/${safeFbKey(id)}`));
  } catch (e) {
    logWarn(`remove ${path}`, e);
  }
}

/** Patch a few fields on a Firebase record (existing fields stay untouched). */
export async function fbPatch(path: string, id: any, patch: Record<string, any>) {
  if (!ensureApp()) return;
  try {
    await update(ref(db, `${path}/${safeFbKey(id)}`), patch);
  } catch (e) {
    logWarn(`patch ${path}`, e);
  }
}

// ---------------------------------------------------------------------------
// CONVENIENCE HELPERS — entity pushers used across the app
// ---------------------------------------------------------------------------

export async function pushOrder(order: any) {
  return fbPush("orders", order);
}

export async function pushCustomer(customer: any) {
  return fbPush("customers", customer);
}

export async function pushInvoice(invoice: any) {
  return fbPush("invoices", invoice);
}

export async function pushProducts(products: any[] | any) {
  if (Array.isArray(products)) {
    for (const p of products) await fbPush("products", p);
    return;
  }
  return fbPush("products", products);
}

export async function pushAudit(entry: any) {
  return fbPush("auditLog", entry);
}

// ---------------------------------------------------------------------------
// REALTIME SYNC — subscribe to Firebase and mirror everything into
// localStorage so the TRPC layer reads fresh data. Every cloud write triggers
// a "firebaseDataReceived" event with { type, count } so pages can refresh.
//
// LISTEN PATHS: the whole DB is small enough (order-of-thousands of small
// JSON records) that a single root subscription stays cheap. If the data
// grows, split this into per-collection subscriptions on the paths below.
// ---------------------------------------------------------------------------

const LS_MAP: Record<string, string> = {
  orders: "sgf_orders",
  products: "sgf_products",
  customers: "sgf_customers",
  invoices: "sgf_invoices",
  appointments: "sgf_appointments",
  checkins: "sgf_checkins",
  followUps: "sgf_followUps",
  receipts: "sgf_receipts",
  creditNotes: "sgf_creditNotes",
  collectionNotes: "sgf_collectionNotes",
  collectionPromises: "sgf_collectionPromises",
  accountHolds: "sgf_accountHolds",
  specialPrices: "sgf_specialPrices",
  corporateCustomers: "sgf_corporateCustomers",
  purchaseOrders: "sgf_purchaseOrders",
  barrels: "sgf_barrels",
  certificatesOfCompliance: "sgf_certificatesOfCompliance",
  packingListLines: "sgf_packingListLines",
  followUpActions: "sgf_followUpActions",
  users: "sgf_users",
  auditLog: "sgf_auditLog",
};

export function startRealtimeSync() {
  if (!ensureApp() || syncStarted) return;
  syncStarted = true;

  const fire = (type: string, count: number) => {
    try {
      window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type, count } }));
    } catch {}
  };

  for (const [fbPath, lsKey] of Object.entries(LS_MAP)) {
    const pathRef = ref(db, fbPath);
    const unsub = onValue(pathRef, (snap) => {
      try {
        const val = snap.val();
        const arr = val ? Object.values(val) : [];
        localStorage.setItem(lsKey, JSON.stringify(arr));
        fire(fbPath, arr.length);
      } catch (e) {
        logWarn(`sync ${fbPath}`, e);
      }
    });
    listeners.push(unsub);
  }

  // Presence: heartbeat so the office can see which devices are connected.
  try {
    const presenceRef = ref(db, `presence/${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
    onDisconnect(presenceRef).remove();
    set(presenceRef, { at: new Date().toISOString(), ua: navigator.userAgent });
  } catch {}
}

export function stopRealtimeSync() {
  for (const unsub of listeners) {
    try {
      unsub();
    } catch {}
  }
  listeners = [];
  syncStarted = false;
}

// ---------------------------------------------------------------------------
// SEED — first run on a new device: pull every collection from Firebase into
// localStorage so the app is usable immediately (cloud first).
// ---------------------------------------------------------------------------

export async function seedFromCloud(): Promise<boolean> {
  if (!ensureApp()) return false;
  try {
    for (const [fbPath, lsKey] of Object.entries(LS_MAP)) {
      const arr = await fbList(fbPath);
      if (arr.length > 0) {
        localStorage.setItem(lsKey, JSON.stringify(arr));
      }
    }
    return true;
  } catch (e) {
    logWarn("seed", e);
    return false;
  }
}

/** Count how many localStorage collections are empty (used to decide seeding). */
export function localStoreIsEmpty(): boolean {
  for (const lsKey of Object.values(LS_MAP)) {
    try {
      if ((localStorage.getItem(lsKey) || "").length > 2) return false;
    } catch {}
  }
  return true;
}

// ---------------------------------------------------------------------------
// ACCOUNT CLOUD OPS — used by the Users page.
// Device keys under users/<deviceId>/ allow per-device account management
// (rename, PIN change) without scanning every account in the table.
// ---------------------------------------------------------------------------

export function deviceKeyFor(email: string, deviceId: string) {
  return `${safeFbKey(email)}__${safeFbKey(deviceId)}`;
}

export async function pushUserAccountCloud(user: any) {
  if (!ensureApp()) return;
  const deviceId = user?.deviceId || "unknown";
  const key = deviceKeyFor(user?.email || user?.id || "unknown", deviceId);
  try {
    await set(ref(db, `users/${key}`), { ...user, deviceId, deviceKey: key });
  } catch (e) {
    logWarn("pushUserAccountCloud", e);
  }
}

export async function patchUserAccountCloud(user: any, patch: Record<string, any>) {
  if (!ensureApp()) return;
  const deviceId = user?.deviceId || "unknown";
  const key = deviceKeyFor(user?.email || user?.id || "unknown", deviceId);
  try {
    await update(ref(db, `users/${key}`), patch);
  } catch (e) {
    logWarn("patchUserAccountCloud", e);
  }
}

// ---------------------------------------------------------------------------
// BULK SYNC — merge local collections into Firebase on demand ("Sync now").
// Strategy: pull remote first, then write local records that are newer or
// missing. Conflicts are resolved by updatedAt (last write wins).
// ---------------------------------------------------------------------------

function latest(a: any, b: any) {
  const ta = a?.updatedAt ? new Date(a.updatedAt).getTime() : 0;
  const tb = b?.updatedAt ? new Date(b.updatedAt).getTime() : 0;
  return tb > ta ? b : a;
}

export async function bulkSyncAll(progress?: (msg: string) => void): Promise<boolean> {
  if (!ensureApp()) return false;
  try {
    for (const [fbPath, lsKey] of Object.entries(LS_MAP)) {
      if (progress) progress(`Syncing ${fbPath}…`);
      const remote = await fbList(fbPath);
      const byId: Record<string, any> = {};
      for (const r of remote) if (r?.id !== undefined) byId[String(r.id)] = r;
      let local: any[] = [];
      try {
        const raw = localStorage.getItem(lsKey);
        if (raw) local = JSON.parse(raw);
      } catch {}
      for (const item of local) {
        if (item?.id === undefined) continue;
        const rid = String(item.id);
        if (!byId[rid]) {
          await fbPush(fbPath, item);
        } else {
          const merged = latest(byId[rid], item);
          if (merged !== byId[rid]) {
            await fbPush(fbPath, merged);
          }
        }
      }
    }
    if (progress) progress("Done.");
    return true;
  } catch (e) {
    logWarn("bulkSync", e);
    if (progress) progress("Sync failed — see console.");
    return false;
  }
}

export async function clearCloudData(): Promise<boolean> {
  if (!ensureApp()) return false;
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