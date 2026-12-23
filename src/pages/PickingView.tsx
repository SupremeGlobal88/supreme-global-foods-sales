import { useState, useEffect } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { reloadFromStorage } from "@/lib/dataService";
import { pushOrder } from "@/lib/firebaseSync";
import { Package, CheckCircle, MapPin, Calendar, AlertTriangle, Ban, RotateCcw, Pencil, ChevronDown, ChevronUp } from "lucide-react";
import {
  needsPickerConfirm, ensureFactoryCancelFlag, confirmFactoryReturn,
} from "@/lib/factoryCancel";
import { amendOrderAfterPicking, reportShortStock, buildOrderTrail } from "@/lib/factoryScenarios";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";

/**
 * PHASE 2 — DIGITAL PICKING VIEW (factory floor)
 * Shown to picker-role users INSTEAD of the orders page:
 *  - lists only orders in "picking" status, soonest delivery date first
 *  - big tick-off per item as it is physically packed
 *  - NO pricing is shown anywhere in this view
 *  - when every item is ticked, the picker marks the order Ready for Delivery
 * The picked flags are stored on the order items (additive fields) and the
 * whole order is pushed to Firebase — the same cloud path the tRPC mutations use.
 */
export default function PickingView() {
  const { user } = useAuth();
  const utils = trpc.useUtils();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const { data: orders } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });
  const updateStatus = trpc.order.updateStatus.useMutation({
    onSuccess: async () => {
      reloadFromStorage();
      await utils.order.list.invalidate();
      await utils.order.getStats.invalidate();
    },
  });

  const pickingOrders = ((orders || []) as any[])
    .filter((o: any) => o.orderType !== "quote" && o.status === "picking")
    .sort((a: any, b: any) => {
      // Soonest delivery date first; undated orders last; then oldest first
      const da = a.deliveryDate ? new Date(a.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      const db = b.deliveryDate ? new Date(b.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

  function getCustomer(order: any) {
    return (customers || []).find((c: any) => c.id == order.customerId);
  }

  // SCENARIO 2 — orders cancelled after picking started: stock was restored
  // and the invoice cancelled by the office, but the script requires the
  // picker to PHYSICALLY confirm the picked items went back to the barrels.
  // The factoryCancel flag is attached lazily (first time seen here) so the
  // office-side cancel code stays untouched.
  const [cancelFlags, setCancelFlags] = useState<Record<string, boolean>>({});
  const [confirmedReturns, setConfirmedReturns] = useState<Set<any>>(new Set());
  const [returnBusyId, setReturnBusyId] = useState<any | null>(null);
  useEffect(() => {
    let live = true;
    (async () => {
      const flags: Record<string, boolean> = {};
      for (const o of (orders || []) as any[]) {
        if (needsPickerConfirm(o)) flags[String(o.id)] = await ensureFactoryCancelFlag(o);
      }
      if (live) setCancelFlags(flags);
    })();
    return () => { live = false; };
  }, [orders]);

  const cancelledPending = ((orders || []) as any[]).filter(
    (o: any) =>
      cancelFlags[String(o.id)] === true &&
      !confirmedReturns.has(o.id) &&
      !(o.factoryCancel && o.factoryCancel.pickerConfirmedAt)
  );

  async function handleReturnConfirm(order: any) {
    if (!confirm(`Confirm all picked items for ${order.orderNumber} are physically back in the barrels?`)) return;
    setReturnBusyId(order.id);
    const ok = await confirmFactoryReturn(order.id, user?.name || "");
    setReturnBusyId(null);
    if (ok) {
      setConfirmedReturns((prev) => new Set(prev).add(order.id));
      try { await utils.stock.search.invalidate(); } catch {}
      try { await utils.stock.list.invalidate(); } catch {}
      try { await utils.order.list.invalidate(); } catch {}
      alert("Return confirmed. The stock is back in the barrels.");
    } else {
      alert("Could not confirm the return — please try again.");
    }
  }

  // SCENARIO 1 — amend quantities after picking has started. The totals are
  // recalculated, stock is adjusted by the delta and any existing invoice is
  // rebalanced; the office then CONFIRMS the amendment (ReadyDispatchPanel).
  const [amendFor, setAmendFor] = useState<any | null>(null);
  const [amendQtys, setAmendQtys] = useState<Record<number, string>>({});
  const [amendReason, setAmendReason] = useState("");
  const [amendBusy, setAmendBusy] = useState(false);

  // SCENARIO 3 — short stock at picking. Picker reports ordered vs available;
  // the office corrects SOH manually and reviews the report.
  const [shortFor, setShortFor] = useState<any | null>(null);
  const [shortAvail, setShortAvail] = useState<Record<number, string>>({});
  const [shortBusy, setShortBusy] = useState(false);

  // Q7 — traceability trail toggle
  const [trailFor, setTrailFor] = useState<any | null>(null);

  function openAmend(order: any) {
    const q: Record<number, string> = {};
    (order.items || []).forEach((it: any, i: number) => { q[i] = String(it.quantity ?? ""); });
    setAmendQtys(q);
    setAmendReason("");
    setAmendFor(amendFor === order.id ? null : order.id);
    setShortFor(null);
    setTrailFor(null);
  }

  function openShort(order: any) {
    const a: Record<number, string> = {};
    (order.items || []).forEach((it: any, i: number) => { a[i] = ""; });
    setShortAvail(a);
    setShortFor(shortFor === order.id ? null : order.id);
    setAmendFor(null);
    setTrailFor(null);
  }

  function toggleTrail(order: any) {
    setTrailFor(trailFor === order.id ? null : order.id);
    setAmendFor(null);
    setShortFor(null);
  }

  async function handleAmendSave(order: any) {
    const changes = Object.entries(amendQtys)
      .map(([i, v]) => ({ itemIndex: Number(i), newQty: Number(v) }))
      .filter((c) => Number.isFinite(c.newQty));
    if (changes.length === 0) { alert("Enter the new quantities first."); return; }
    if (!confirm(`Amend ${order.orderNumber}? Totals will be recalculated, stock adjusted, and the office must confirm the amendment.`)) return;
    setAmendBusy(true);
    const res = await amendOrderAfterPicking(order.id, changes, amendReason.trim(), user?.name || "factory");
    setAmendBusy(false);
    if (res.ok) {
      setAmendFor(null);
      try { await utils.order.list.invalidate(); } catch {}
      try { await utils.order.getStats.invalidate(); } catch {}
      try { await utils.stock.list.invalidate(); } catch {}
      try { await utils.invoice.list.invalidate(); } catch {}
    }
    alert(res.message);
  }

  async function handleShortSave(order: any) {
    const items = Object.entries(shortAvail)
      .filter(([, v]) => v !== "" && v !== null && v !== undefined)
      .map(([i, v]) => ({ itemIndex: Number(i), availableQty: Number(v) }));
    if (items.length === 0) { alert("Enter the available quantity for at least one item that is short."); return; }
    if (!confirm(`Report short stock on ${order.orderNumber}? The office will correct the stock manually and decide the shortfall.`)) return;
    setShortBusy(true);
    const res = await reportShortStock(order.id, items, user?.name || "factory");
    setShortBusy(false);
    if (res.ok) {
      setShortFor(null);
      try { await utils.order.list.invalidate(); } catch {}
    }
    alert(res.message);
  }

  /** Toggle one item's picked flag. Writes to the orders store and pushes the
   *  whole order to Firebase — same cloud-sync path as the tRPC mutations. */
  async function togglePicked(order: any, itemIndex: number, picked: boolean) {
    const key = `${order.id}:${itemIndex}`;
    setBusyKey(key);
    try {
      // v2.13.5 — sgf_orders is LZ-compressed by the storage wrapper; raw
      // localStorage reads return the compressed blob and JSON.parse throws,
      // which silently killed every pick tap. Use the wrapper (reads both the
      // legacy compressed format and plain JSON).
      const raw = getStorageItem("sgf_orders");
      const all: any[] = raw ? JSON.parse(raw) : [];
      const idx = all.findIndex((o: any) => o.id == order.id);
      if (idx < 0 || !all[idx].items || !all[idx].items[itemIndex]) return;
      const items = [...all[idx].items];
      items[itemIndex] = {
        ...items[itemIndex],
        picked,
        pickedAt: picked ? new Date().toISOString() : null,
        pickedBy: picked ? (user?.name || "") : null,
      };
      // Script (Cluster 2): the office queue shows when picking started.
      const pickStart = all[idx].pickingStartedAt ? {} : { pickingStartedAt: new Date().toISOString(), pickingStartedBy: user?.name || "" };
      all[idx] = { ...all[idx], ...pickStart, items, updatedAt: new Date().toISOString() };
      setStorageItem("sgf_orders", JSON.stringify(all));
      reloadFromStorage(["sgf_orders"]);
      try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[PickingView] Firebase push:", e?.message); }
      window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } }));
      await utils.order.list.invalidate();
    } catch (e: any) {
      // Never leave the picker with a dead button — say something.
      console.warn("[PickingView] pick toggle:", e?.message);
      alert("Could not update this item — please try again.");
    } finally {
      setBusyKey(null);
    }
  }

  /** Ready is only available once every item is ticked — enforced here and by
   *  disabling the button, so a half-picked order can never go to the truck.
   *  Also stamps pickingCompletedAt so the office queue shows when picking
   *  finished (script Cluster 2). */
  async function markReady(order: any) {
    const items = order.items || [];
    if (items.length === 0 || items.some((it: any) => !it.picked)) return;
    try {
      const raw = getStorageItem("sgf_orders");
      const all: any[] = raw ? JSON.parse(raw) : [];
      const idx = all.findIndex((o: any) => o.id == order.id);
      if (idx >= 0) {
        all[idx] = { ...all[idx], status: "ready", pickingCompletedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        setStorageItem("sgf_orders", JSON.stringify(all));
        reloadFromStorage(["sgf_orders"]);
        try { await pushOrder(all[idx]); } catch (e: any) { console.warn("[PickingView] Firebase push:", e?.message); }
        window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } }));
        await utils.order.list.invalidate();
        await utils.order.getStats.invalidate();
        return;
      }
    } catch (e: any) { console.warn("[PickingView] markReady:", e?.message); }
    updateStatus.mutate({ id: order.id, status: "ready" });
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem, 3vw, 2.5rem)", letterSpacing: "-0.03em" }}>Picking</h1>
        <p className="text-[#8A8B8C] font-body text-sm mt-1">
          {pickingOrders.length} order{pickingOrders.length === 1 ? "" : "s"} waiting to be picked &middot; tick each item as you pack it
        </p>
      </div>

      {pickingOrders.length === 0 && cancelledPending.length === 0 && (
        <div className="card-surface p-10 text-center">
          <CheckCircle className="w-10 h-10 mx-auto mb-3" style={{ color: "#4ADE80" }} />
          <div className="font-display font-semibold text-white text-lg">All clear</div>
          <div className="text-[#8A8B8C] font-body text-sm mt-1">Nothing is waiting to be picked right now.</div>
        </div>
      )}

      {/* SCENARIO 2 — RED banner: cancelled orders, return picked stock to barrels */}
      {cancelledPending.length > 0 && (
        <div className="card-surface overflow-hidden" style={{ border: "2px solid #EF4444" }}>
          <div className="p-4" style={{ backgroundColor: "rgba(239,68,68,0.08)", borderBottom: "1px solid rgba(239,68,68,0.35)" }}>
            <div className="flex items-center gap-2 font-body font-semibold text-sm" style={{ color: "#EF4444" }}>
              <Ban className="w-4 h-4" /> ORDER CANCELLED BY THE OFFICE — RETURN STOCK TO BARRELS ({cancelledPending.length})
            </div>
            <div className="text-[10px] font-body mt-1" style={{ color: "#EF4444", opacity: 0.85 }}>
              These orders were cancelled while they were being picked. Physically return every item below to the barrels, then tap confirm. Stock and the invoice were already handled by the office — this confirms the goods came back.
            </div>
          </div>
          {cancelledPending.map((order: any) => {
            const fc = order.factoryCancel;
            const customer = getCustomer(order);
            const items = (fc && fc.items && fc.items.length > 0 ? fc.items : order.items) || [];
            const busy = returnBusyId === order.id;
            return (
              <div key={order.id} className="px-4 py-3" style={{ borderBottom: "1px solid #18191A", backgroundColor: "rgba(239,68,68,0.03)" }}>
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="font-mono-data text-sm" style={{ color: "#EF4444" }}>{order.orderNumber}</div>
                    <div className="font-body font-semibold text-white">{customer?.name || order.customerName || "N/A"}</div>
                    <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5">
                      cancelled {order.updatedAt ? new Date(order.updatedAt).toLocaleString("en-ZA", { dateStyle: "medium", timeStyle: "short" }) : "—"}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleReturnConfirm(order)}
                    className="btn-primary text-xs flex-shrink-0"
                    style={{ backgroundColor: "#EF4444", opacity: busy ? 0.6 : 1 }}
                  >
                    <RotateCcw className="w-3 h-3" />
                    {busy ? "Saving..." : "Confirm Returned to Barrels"}
                  </button>
                </div>
                <div className="mt-2 space-y-1">
                  {items.map((it: any, i: number) => (
                    <div key={i} className="flex items-center justify-between text-sm py-1" style={{ borderBottom: "1px solid #18191A" }}>
                      <span className="text-[#E8E8E9] font-body truncate">{it.productName || "Unknown"}</span>
                      <span className="font-display font-semibold flex-shrink-0 ml-3" style={{ color: "#EF4444" }}>
                        {it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""}
                      </span>
                    </div>
                  ))}
                </div>
                <div className="mt-2 flex items-center gap-1.5 text-[10px] font-body" style={{ color: "#8A8B8C" }}>
                  <AlertTriangle className="w-3 h-3" /> Return every item above to the barrels before confirming.
                </div>
              </div>
            );
          })}
        </div>
      )}

      {pickingOrders.map((order: any) => {
        const items = order.items || [];
        const pickedCount = items.filter((it: any) => it.picked).length;
        const allPicked = items.length > 0 && pickedCount === items.length;
        const customer = getCustomer(order);
        return (
          <div key={order.id} className="card-surface overflow-hidden" style={{ borderLeft: `4px solid ${allPicked ? "#4ADE80" : "#6366F1"}` }}>
            {/* Order header */}
            <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{order.orderNumber}</div>
                  <div className="font-body font-semibold text-white mt-0.5">{customer?.name || order.customerName || "N/A"}</div>
                </div>
                <span className="status-badge flex-shrink-0" style={{ backgroundColor: `${allPicked ? "#4ADE80" : "#6366F1"}20`, color: allPicked ? "#4ADE80" : "#6366F1" }}>
                  {allPicked ? <CheckCircle className="w-3 h-3 inline mr-1" /> : <Package className="w-3 h-3 inline mr-1" />}
                  {pickedCount}/{items.length} picked
                </span>
              </div>
              <div className="flex items-center gap-4 mt-2 text-xs text-[#8A8B8C] font-body flex-wrap">
                {order.deliveryDate && (
                  <span className="flex items-center gap-1"><Calendar className="w-3 h-3" /> Deliver {new Date(order.deliveryDate + "T00:00:00").toLocaleDateString("en-ZA")}</span>
                )}
                {(order.deliveryAddress || customer?.physicalAddress) && (
                  <span className="flex items-center gap-1 min-w-0"><MapPin className="w-3 h-3 flex-shrink-0" /><span className="truncate">{order.deliveryAddress || customer?.physicalAddress}</span></span>
                )}
              </div>
              {order.notes && (
                <div className="mt-2 text-xs font-body" style={{ color: "#8A8B8C" }}>Note: {order.notes}</div>
              )}
              {/* Progress bar */}
              <div className="mt-3 h-1.5 rounded-full" style={{ backgroundColor: "#222324" }}>
                <div
                  className="h-1.5 rounded-full transition-all"
                  style={{ width: `${items.length ? (pickedCount / items.length) * 100 : 0}%`, backgroundColor: allPicked ? "#4ADE80" : "#D4A843" }}
                />
              </div>
              {/* v2.13.0 — factory scenario actions */}
              <div className="flex items-center gap-2 mt-3 flex-wrap">
                <button type="button" onClick={() => openAmend(order)} className="text-[11px] font-body px-2.5 py-1.5 rounded-md" style={{ border: "1px solid #2A2B2C", color: "#D4A843" }}>
                  <Pencil className="w-3 h-3 inline mr-1" />{amendFor === order.id ? "Close amend" : "Amend quantities"}
                </button>
                <button type="button" onClick={() => openShort(order)} className="text-[11px] font-body px-2.5 py-1.5 rounded-md" style={{ border: "1px solid #2A2B2C", color: "#F59E0B" }}>
                  <AlertTriangle className="w-3 h-3 inline mr-1" />{shortFor === order.id ? "Close short stock" : "Short stock"}
                </button>
                <button type="button" onClick={() => toggleTrail(order)} className="text-[11px] font-body px-2.5 py-1.5 rounded-md" style={{ border: "1px solid #2A2B2C", color: "#8A8B8C" }}>
                  {trailFor === order.id ? <ChevronUp className="w-3 h-3 inline mr-1" /> : <ChevronDown className="w-3 h-3 inline mr-1" />}Trail
                </button>
                {order.amendment && order.amendment.status === "pending" && (
                  <span className="text-[11px] font-body px-2 py-1 rounded-md" style={{ backgroundColor: "rgba(212,168,67,0.12)", color: "#D4A843", border: "1px solid rgba(212,168,67,0.4)" }}>
                    Amended {order.amendment.at ? new Date(order.amendment.at).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : ""} — awaiting office confirmation
                  </span>
                )}
                {(order.shortStockReports || []).some((r: any) => r.status === "open") && (
                  <span className="text-[11px] font-body px-2 py-1 rounded-md" style={{ backgroundColor: "rgba(245,158,11,0.12)", color: "#F59E0B", border: "1px solid rgba(245,158,11,0.4)" }}>
                    Short stock reported — office notified
                  </span>
                )}
              </div>
            </div>

            {/* Items — big touch targets for gloved hands */}
            <div>
              {items.map((it: any, i: number) => {
                const busy = busyKey === `${order.id}:${i}`;
                return (
                  <button
                    key={i}
                    type="button"
                    disabled={busy}
                    onClick={() => togglePicked(order, i, !it.picked)}
                    className="w-full flex items-center gap-3 p-4 text-left transition-colors"
                    style={{
                      borderBottom: "1px solid #18191A",
                      backgroundColor: it.picked ? "rgba(74, 222, 128, 0.05)" : "transparent",
                      opacity: busy ? 0.6 : 1,
                      cursor: busy ? "wait" : "pointer",
                      touchAction: "manipulation",
                      minHeight: 64,
                    }}
                  >
                    <span
                      className="flex items-center justify-center rounded-md flex-shrink-0"
                      style={{
                        width: 34,
                        height: 34,
                        border: `2px solid ${it.picked ? "#4ADE80" : "#2A2B2C"}`,
                        backgroundColor: it.picked ? "#4ADE80" : "transparent",
                        color: "#0A0A0B",
                      }}
                    >
                      {it.picked && <CheckCircle className="w-5 h-5" />}
                    </span>
                    <span className="flex-1 min-w-0">
                      <span
                        className="block text-sm font-body font-medium truncate"
                        style={{ color: it.picked ? "#4ADE80" : "#E8E8E9", textDecoration: it.picked ? "line-through" : "none" }}
                      >
                        {it.productName || "Unknown"}
                      </span>
                      <span className="block text-xs font-mono-data text-[#8A8B8C]">{it.productCode}</span>
                    </span>
                    <span className="font-display font-semibold text-white text-lg flex-shrink-0">
                      {it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* SCENARIO 1 — amendment panel */}
            {amendFor === order.id && (
              <div className="p-4" style={{ borderBottom: "1px solid #18191A", backgroundColor: "rgba(212,168,67,0.04)" }}>
                <div className="text-xs font-body font-semibold mb-2" style={{ color: "#D4A843" }}>AMEND QUANTITIES</div>
                <div className="text-[10px] font-body mb-3" style={{ color: "#8A8B8C" }}>
                  Change any quantity below. Stock is adjusted, totals are recalculated and any invoice is rebalanced — the office must confirm the amendment.
                </div>
                <div className="space-y-2">
                  {items.map((it: any, i: number) => (
                    <div key={i} className="flex items-center gap-3">
                      <span className="flex-1 min-w-0 text-sm font-body truncate" style={{ color: "#E8E8E9" }}>{it.productName || "Unknown"}</span>
                      <span className="text-[11px] font-mono-data text-[#8A8B8C] flex-shrink-0">ordered {it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""}</span>
                      <input
                        type="number"
                        min={0}
                        value={amendQtys[i] ?? String(it.quantity ?? "")}
                        onChange={(e) => setAmendQtys((p) => ({ ...p, [i]: e.target.value }))}
                        className="input-field w-20 flex-shrink-0 text-right"
                        style={{ fontSize: "0.85rem", padding: "6px 8px" }}
                      />
                    </div>
                  ))}
                </div>
                <input
                  type="text"
                  value={amendReason}
                  onChange={(e) => setAmendReason(e.target.value)}
                  placeholder="Reason (e.g. customer phoned to change the order)"
                  className="input-field w-full mt-3"
                  style={{ fontSize: "0.8rem" }}
                />
                <div className="flex gap-2 mt-3">
                  <button type="button" disabled={amendBusy} onClick={() => handleAmendSave(order)} className="btn-primary text-xs" style={{ opacity: amendBusy ? 0.6 : 1 }}>
                    {amendBusy ? "Saving..." : "Save Amendment"}
                  </button>
                  <button type="button" onClick={() => setAmendFor(null)} className="text-xs font-body px-3 py-2 rounded-md" style={{ border: "1px solid #2A2B2C", color: "#8A8B8C" }}>
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* SCENARIO 3 — short stock panel */}
            {shortFor === order.id && (
              <div className="p-4" style={{ borderBottom: "1px solid #18191A", backgroundColor: "rgba(245,158,11,0.04)" }}>
                <div className="text-xs font-body font-semibold mb-1" style={{ color: "#F59E0B" }}>SHORT STOCK — how much do you actually have?</div>
                <div className="text-[10px] font-body mb-3" style={{ color: "#8A8B8C" }}>
                  Leave blank for items you can fill completely. The office is notified and will correct the stock manually.
                </div>
                <div className="space-y-2">
                  {items.map((it: any, i: number) => (
                    <div key={i} className="flex items-center gap-3">
                      <span className="flex-1 min-w-0 text-sm font-body truncate" style={{ color: "#E8E8E9" }}>{it.productName || "Unknown"}</span>
                      <span className="text-[11px] font-mono-data text-[#8A8B8C] flex-shrink-0">ordered {it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""}</span>
                      <input
                        type="number"
                        min={0}
                        max={it.quantity}
                        value={shortAvail[i] ?? ""}
                        onChange={(e) => setShortAvail((p) => ({ ...p, [i]: e.target.value }))}
                        placeholder="have"
                        className="input-field w-20 flex-shrink-0 text-right"
                        style={{ fontSize: "0.85rem", padding: "6px 8px" }}
                      />
                    </div>
                  ))}
                </div>
                <div className="flex gap-2 mt-3">
                  <button type="button" disabled={shortBusy} onClick={() => handleShortSave(order)} className="btn-primary text-xs" style={{ opacity: shortBusy ? 0.6 : 1 }}>
                    {shortBusy ? "Saving..." : "Report Short Stock"}
                  </button>
                  <button type="button" onClick={() => setShortFor(null)} className="text-xs font-body px-3 py-2 rounded-md" style={{ border: "1px solid #2A2B2C", color: "#8A8B8C" }}>
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* Q7 — traceability trail */}
            {trailFor === order.id && (
              <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
                <div className="text-xs font-body font-semibold mb-3" style={{ color: "#8A8B8C" }}>ORDER TRAIL</div>
                <div className="space-y-0">
                  {buildOrderTrail(order).map((t, ti) => (
                    <div key={ti} className="pb-3" style={{ borderLeft: "2px solid #2A2B2C", paddingLeft: 12 }}>
                      <div className="text-xs font-body font-semibold" style={{ color: "#E8E8E9" }}>{t.label}</div>
                      {t.detail && <div className="text-[11px] font-body mt-0.5" style={{ color: "#8A8B8C" }}>{t.detail}</div>}
                      <div className="text-[10px] font-mono-data mt-0.5" style={{ color: "#5A5B5C" }}>{new Date(t.at).toLocaleString("en-ZA", { dateStyle: "medium", timeStyle: "short" })}</div>
                    </div>
                  ))}
                  {buildOrderTrail(order).length === 0 && (
                    <div className="text-xs font-body" style={{ color: "#8A8B8C" }}>No events recorded yet.</div>
                  )}
                </div>
              </div>
            )}

            {/* Mark Ready — only when fully picked */}
            <div className="p-4">
              <button
                type="button"
                disabled={!allPicked || updateStatus.isPending}
                onClick={() => markReady(order)}
                className="w-full justify-center btn-primary"
                style={!allPicked || updateStatus.isPending ? { opacity: 0.45, cursor: "not-allowed" } : {}}
              >
                <CheckCircle className="w-4 h-4" />
                {updateStatus.isPending
                  ? "Updating..."
                  : allPicked
                  ? "Mark Ready for Delivery"
                  : `Pick all items first (${pickedCount}/${items.length})`}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
