import { pushOrder, pushProducts } from "./firebaseSync";
import { dataService, reloadFromStorage } from "./dataService";
import { getStorageItem, setStorageItem } from "./compressedStorage";

/**
 * SCENARIO 2 — CANCELLATION AFTER PICKING HAS STARTED (script)
 * The office cancels an order from the queue; stock + invoice are restored by
 * the existing updateStatus path (unchanged). This helper adds the FACTORY
 * side of the script: the picker must physically confirm the picked items went
 * BACK to the barrels. Until the picker confirms, the order carries a
 * `factoryCancel` block and shows as a RED banner at the top of the factory
 * view. Confirmation stamps pickerConfirmedAt/By and re-syncs stock so every
 * device sees the restocked SOH.
 */

const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // only surface recent cancellations

export interface FactoryCancelBlock {
  at: string;
  by: string;
  items: Array<{ stockItemId: any; productName: string; quantity: number; unitLabel: string | null; conversion: number }>;
  pickerConfirmedAt: string | null;
  pickerConfirmedBy: string | null;
}

function snapshotItems(order: any): FactoryCancelBlock["items"] {
  return (order.items || []).map((it: any) => ({
    stockItemId: it.stockItemId,
    productName: it.productName || "Unknown product",
    quantity: Number(it.quantity) || 0,
    unitLabel: it.unitLabel || null,
    conversion: Number(it.conversion) || 1,
  }));
}

/** True when this cancelled order still needs the picker's return confirmation. */
export function needsPickerConfirm(order: any): boolean {
  if (!order || order.status !== "cancelled" || order.orderType === "quote") return false;
  const upd = new Date(order.updatedAt || 0).getTime();
  if (!Number.isFinite(upd) || Date.now() - upd > RECENT_WINDOW_MS) return false;
  const fc = order.factoryCancel as FactoryCancelBlock | undefined;
  if (fc && fc.pickerConfirmedAt) return false;
  return true;
}

/**
 * Lazily attach the factoryCancel block (item snapshot) the first time the
 * factory view sees a cancelled order that needs confirmation. Idempotent —
 * safe to call on every render; returns true if a confirmation is pending.
 */
export async function ensureFactoryCancelFlag(order: any): Promise<boolean> {
  if (!needsPickerConfirm(order)) return false;
  if (order.factoryCancel) return true;
  try {
    // v2.13.5 — read through the compressed-storage wrapper (sgf_orders is
    // LZ-compressed; raw localStorage reads throw on JSON.parse).
    const raw = getStorageItem("sgf_orders");
    const all: any[] = raw ? JSON.parse(raw) : [];
    const idx = all.findIndex((o: any) => o.id == order.id);
    if (idx < 0) return false;
    all[idx] = {
      ...all[idx],
      factoryCancel: {
        at: new Date().toISOString(),
        by: "office",
        items: snapshotItems(all[idx]),
        pickerConfirmedAt: null,
        pickerConfirmedBy: null,
      } satisfies FactoryCancelBlock,
      updatedAt: all[idx].updatedAt, // keep original cancel timestamp
    };
    setStorageItem("sgf_orders", JSON.stringify(all));
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryCancel] push flag:", e?.message); }
    return true;
  } catch (e: any) {
    console.warn("[factoryCancel] flag:", e?.message);
    return false;
  }
}

/** Picker confirms the picked items were physically returned to the barrels. */
export async function confirmFactoryReturn(orderId: any, pickerName: string): Promise<boolean> {
  try {
    const raw = getStorageItem("sgf_orders");
    const all: any[] = raw ? JSON.parse(raw) : [];
    const idx = all.findIndex((o: any) => o.id == orderId);
    if (idx < 0) return false;
    const fc = all[idx].factoryCancel as FactoryCancelBlock | undefined;
    if (!fc || fc.pickerConfirmedAt) return false; // already confirmed or not flagged
    all[idx] = {
      ...all[idx],
      factoryCancel: { ...fc, pickerConfirmedAt: new Date().toISOString(), pickerConfirmedBy: pickerName },
      updatedAt: new Date().toISOString(),
    };
    setStorageItem("sgf_orders", JSON.stringify(all));
    reloadFromStorage(["sgf_orders"]);
    try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[factoryCancel] push order:", e?.message); }
    // Re-sync stock so the restocked SOH is visible everywhere immediately.
    try { await pushProducts(dataService.stock.list()); } catch (e: any) { console.warn("[factoryCancel] push stock:", e?.message); }
    try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } })); } catch {}
    return true;
  } catch (e: any) {
    console.warn("[factoryCancel] confirm:", e?.message);
    return false;
  }
}
