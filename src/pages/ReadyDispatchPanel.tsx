import { useState, useRef } from "react";
import { trpc } from "@/providers/trpc";
import { reloadFromStorage } from "@/lib/dataService";
import { pushOrder } from "@/lib/firebaseSync";
import { useAuth } from "@/hooks/useAuth";
import { Truck, FileText, Navigation } from "lucide-react";
import { printTripSheet, notifyWhatsApp, notifyEmail } from "@/lib/dispatchNotify";
import { useQueueHandlers } from "@/components/dispatch/useQueueHandlers";
import { useInvoiceActions } from "@/components/dispatch/useInvoiceActions";
import ExceptionQueues from "@/components/dispatch/ExceptionQueues";
import AmendmentQueues from "@/components/dispatch/AmendmentQueues";
import ReadyOrderRows from "@/components/dispatch/ReadyOrderRows";
import CollectAtFactorySection from "@/components/CollectAtFactory";
import RecentlyDeliveredSection from "@/components/dispatch/RecentlyDeliveredSection";
import StockReturnsPanel from "@/components/dispatch/StockReturnsPanel";

/**
 * CLUSTER 3 (TAB3) — READY FOR DELIVERY: INVOICING & DISPATCH
 * Sections live in src/components/dispatch/* (kept small enough to maintain);
 * this file wires state, data and the invoice/photo/queue actions together.
 * v2.14.0 — collect-at-factory: orders flagged collectionMethod
 * "customer_collect" stay off the trip sheet; the customer collects at the
 * factory and signs on collection (CollectAtFactorySection below the rows).
 * v2.16.0 — Stock Returns panel sits between collect-at-factory and recently
 * delivered: office activates a return on an invoice and allocates the outcome.
 */

export default function ReadyDispatchPanel() {
  const utils = trpc.useUtils();
  const { user } = useAuth();
  const [checkedIds, setCheckedIds] = useState<Set<any>>(new Set());
  const [notifyIdx, setNotifyIdx] = useState<number | null>(null);
  const [trailFor, setTrailFor] = useState<any | null>(null);
  const photoFileRef = useRef<HTMLInputElement>(null);
  const photoTargetRef = useRef<any>(null);

  const { data: orders } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });
  const { data: invoices } = trpc.invoice.list.useQuery();

  const all = (orders || []) as any[];
  // Samples are collected at the factory — never dispatched. Collect-at-factory
  // orders are handed over at the factory too — off the board and trip sheet.
  const readyOrders = all
    .filter((o: any) => o.orderType !== "quote" && o.orderType !== "sample" && o.collectionMethod !== "customer_collect" && o.status === "ready")
    .sort((a: any, b: any) => {
      const da = a.deliveryDate ? new Date(a.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      const db = b.deliveryDate ? new Date(b.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });
  const collectOrders = all
    .filter((o: any) => o.orderType !== "quote" && o.orderType !== "sample" && o.collectionMethod === "customer_collect" && (o.status === "ready" || o.status === "delivering"))
    .sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  // v2.14.1 — orders signed for recently (driver delivery or factory collect):
  // they land in the "Recently delivered" section with their proof photos /
  // signatures and a send-invoice box for the customer.
  const deliveredOrders = all
    .filter((o: any) => o.status === "delivered" && (o.deliverySignature || o.collectionSignature || o.deliveryPhotos?.length || o.collectionPhoto || o.dispatchPhoto))
    .sort((a: any, b: any) => new Date(b.deliveredAt || b.updatedAt || 0).getTime() - new Date(a.deliveredAt || a.updatedAt || 0).getTime())
    .slice(0, 8);

  const updateOrder = trpc.order.update.useMutation();
  const [flagBusyId, setFlagBusyId] = useState<any | null>(null);

  /** Flag (or unflag) an order as collect-at-factory. Flagged orders leave the
   * dispatch board and the trip sheet — the customer collects at the factory
   * and signs on collection. */
  async function toggleCollectAtFactory(o: any) {
    const turningOn = o.collectionMethod !== "customer_collect";
    if (!turningOn && !window.confirm("Remove the collect-at-factory flag? The order goes back on the trip sheet.")) return;
    setFlagBusyId(o.id);
    try {
      const now = new Date().toISOString();
      const payload: any = {
        collectionMethod: turningOn ? "customer_collect" : "delivery",
        // v2.14.6 — without items, order.update rebuilt the order with an
        // empty items array (total R0.00, picking dead). Without an explicit
        // status, the edit-after-ready rule bounced a READY order back to
        // picking (30 Dec 2026 incident, ORD-20261230-07313167).
        status: o.status,
        updatedAt: now,
      };
      if (Array.isArray(o.items) && o.items.length > 0) payload.items = o.items;
      await updateOrder.mutateAsync({ id: o.id, data: payload });
      try { await pushOrder({ ...o, ...payload }); } catch (e: any) { console.warn("[collect-flag] push:", e?.message); }
      try { await utils.order.list.invalidate(); } catch {}
      try { reloadFromStorage(["sgf_orders"]); } catch {}
      setCheckedIds((prev) => { const n = new Set(prev); n.delete(o.id); return n; });
    } catch (e: any) {
      console.warn("[collect-flag]:", e?.message);
      alert("Could not update the collection method — please try again.");
    } finally {
      setFlagBusyId(null);
    }
  }


  function getCustomer(id: any) {
    return (customers || []).find((c: any) => c.id == id);
  }
  function invoiceFor(orderId: any) {
    return (invoices || []).find((inv: any) => inv.orderId == orderId && inv.status !== "cancelled");
  }
  // Draft invoices still block "Generate Invoices" (they exist) but the office may
  // still want to select the order — so only lock the checkbox once an invoice
  // has actually been sent/finalized.
  function isInvoiceFinal(inv: any) {
    return !!inv && ["sent", "paid", "partial"].includes(inv.status);
  }
  function toggleChecked(id: any) {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  const notifyList = readyOrders.filter((o: any) => invoiceFor(o.id));
  const currentStop = notifyIdx !== null ? notifyList[notifyIdx] : null;

  const inv = useInvoiceActions({ readyOrders, checkedIds, setCheckedIds, invoiceFor, isInvoiceFinal, photoTargetRef, photoFileRef });
  const q = useQueueHandlers(all, user);

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem, 3vw, 2.5rem)", letterSpacing: "-0.03em" }}>Ready &amp; Dispatch</h1>
          <p className="text-[#8A8B8C] font-body text-sm mt-1">Generate invoices, notify customers and print the trip sheet</p>
        </div>
        <div className="flex gap-2 flex-wrap">
          <button type="button" onClick={() => printTripSheet(readyOrders, getCustomer, invoiceFor)} className="btn-secondary text-xs"><Truck className="w-3 h-3" /> Print Trip Sheet</button>
        </div>
      </div>

      <div className="flex items-center justify-between flex-wrap gap-2">
        <span className="text-sm text-[#8A8B8C] font-body">{readyOrders.length} order{readyOrders.length === 1 ? "" : "s"} in Ready &middot; {checkedIds.size} selected</span>
        <div className="flex gap-2 flex-wrap">
          {notifyList.length > 0 && (
            <button type="button" onClick={() => setNotifyIdx(0)} className="btn-secondary text-xs"><Navigation className="w-3 h-3" /> Notify Customers — On Route ({notifyList.length})</button>
          )}
          <button type="button" disabled={inv.invBusy} onClick={inv.generateInvoices} className="btn-primary text-xs" style={{ opacity: inv.invBusy ? 0.6 : 1 }}>
            <FileText className="w-3 h-3" /> {inv.invBusy ? "Generating..." : `Generate Invoices (${checkedIds.size || 0})`}
          </button>
        </div>
      </div>
      <ExceptionQueues deliveryExceptions={q.deliveryExceptions} pendingDoorReturns={q.pendingDoorReturns} canApproveReturns={q.canApproveReturns} getCustomer={getCustomer} onResolve={q.handleResolveException} onReviewReturn={q.handleReviewDoorReturn} exceptionBusyId={q.exceptionBusyId} />
      <AmendmentQueues pendingAmendments={q.pendingAmendments} openShortReports={q.openShortReports} substitutions={q.substitutionOrders} getCustomer={getCustomer} onConfirm={q.handleConfirmAmendment} onReviewShort={q.handleReviewShort} amendBusyId={q.amendBusyId} shortBusyId={q.shortBusyId} />
      <ReadyOrderRows readyOrders={readyOrders} checkedIds={checkedIds} onToggle={toggleChecked} invoiceFor={invoiceFor} getCustomer={getCustomer} onPhoto={(o) => { photoTargetRef.current = o; setTimeout(() => photoFileRef.current?.click(), 50); }} photoBusyId={inv.photoBusyId} trailFor={trailFor} onTrail={setTrailFor} flagBusyId={flagBusyId} onCollectFlag={toggleCollectAtFactory} notifyList={notifyList} notifyIdx={notifyIdx} onNotifyIdx={setNotifyIdx} onWhatsApp={(o) => notifyWhatsApp(o, getCustomer, invoiceFor)} onEmail={(o) => notifyEmail(o, getCustomer, user, invoiceFor)} currentStop={currentStop} />
      <CollectAtFactorySection orders={collectOrders} getCustomer={getCustomer} invoiceFor={invoiceFor} />
      <StockReturnsPanel />
      <RecentlyDeliveredSection orders={deliveredOrders} getCustomer={getCustomer} />
      <input ref={photoFileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => inv.handlePhoto(e.target.files?.[0])} />
    </div>
  );
}
