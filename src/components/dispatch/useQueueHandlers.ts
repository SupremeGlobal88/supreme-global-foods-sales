import { useState } from "react";
import { trpc } from "@/providers/trpc";
import { confirmAmendment, reviewShortStockReport, resolveDeliveryException, reviewDoorReturn } from "@/lib/factoryScenarios";

/** Factory-scenario queues + handlers for Ready & Dispatch (extracted). */
export function useQueueHandlers(all: any[], user: any) {
  const utils = trpc.useUtils();
  const [amendBusyId, setAmendBusyId] = useState<any | null>(null);
  const [shortBusyId, setShortBusyId] = useState<any | null>(null);
  const [exceptionBusyId, setExceptionBusyId] = useState<any | null>(null);

  const pendingAmendments = all.filter((o: any) => o?.amendment?.status === "pending");
  const openShortReports = all
    .map((o: any) => ({ order: o, reports: (o.shortStockReports || []).filter((r: any) => r.status === "open") }))
    .filter((x: any) => x.reports.length > 0);

  // v2.15.0 — orders with picking substitutions, newest substitution first
  // (informational queue: stock already moved, no office action required).
  const substitutionOrders = all
    .filter((o: any) => (o?.substitutions || []).length > 0)
    .sort((a: any, b: any) => {
      const la = Math.max(...(a.substitutions || []).map((s: any) => new Date(s.at).getTime()));
      const lb = Math.max(...(b.substitutions || []).map((s: any) => new Date(s.at).getTime()));
      return lb - la;
    })
    .slice(0, 15);
  // ITEM 7 — at-the-door delivery exceptions waiting for office resolution.
  const deliveryExceptions = all.filter((o: any) => o.status === "delivery_exception");
  // SCRIPT g.iv–vii — door returns/exchanges awaiting manager approval.
  const pendingDoorReturns = all
    .map((o: any) => ({ order: o, entries: (o.doorReturns || []).filter((d: any) => d.status === "pending_approval") }))
    .filter((x: any) => x.entries.length > 0);
  // Only a manager / super admin may approve returns (script g.vi).
  const canApproveReturns = ["admin", "super_admin", "sales_manager"].includes(user?.role || "");

  async function handleReviewDoorReturn(order: any, entry: any, action: "approve" | "reject") {
    const lines = (entry.items || []).map((i: any) => `• ${i.qty}${i.unitLabel ? " " + i.unitLabel : ""} ${i.productName}`).join("\n");
    const ex = entry.exchange?.type;
    const msg = action === "approve"
      ? `Approve this door return on ${order.orderNumber}?\n\n${lines}\n\n${ex === "same" ? "Same-item swap — replacement already left with the customer; returned goods go to holding (no credit note)." : ex === "different" ? "Different-item exchange — returned goods go to holding, a credit note is issued, and the invoice is rebalanced (difference outstanding)." : "Return only — goods go to holding and a credit note is issued."}\n\nSigned by customer + ${entry.by}.`
      : `Reject this door return on ${order.orderNumber}?\n\n${lines}\n\nNothing will move or be credited.`;
    if (!confirm(msg)) return;
    setExceptionBusyId(order.id + ":" + entry.id);
    const res = await reviewDoorReturn(order.id, entry.id, action, user?.name || "office");
    setExceptionBusyId(null);
    if (res.ok) {
      try { await utils.order.list.invalidate(); } catch {}
      try { await utils.invoice.list.invalidate(); } catch {}
      try { await utils.stock.list.invalidate(); } catch {}
    }
    alert(res.message);
  }

  async function handleResolveException(order: any, action: "re_deliver" | "delivered" | "cancel") {
    const ex = order.deliveryException || {};
    const typeLabel = ({ short: "Short delivery", damaged: "Damaged goods", refused: "Delivery refused", partial: "Partial delivery", other: "Other issue" } as any)[ex?.type] || "Issue";
    const actionLabel = action === "re_deliver" ? "re-queue it for delivery (tomorrow's run)" : action === "delivered" ? "mark it delivered after sorting it out with the customer" : "cancel the order (write-off)";
    if (!confirm(`Resolve ${typeLabel} on ${order.orderNumber}?\n\nDriver: ${ex.by || "—"}${ex.note ? `\nNote: ${ex.note}` : ""}\n\nAction: ${actionLabel}\n\nExceptions never auto-create returns — handle any goods manually after this.`)) return;
    setExceptionBusyId(order.id);
    const res = await resolveDeliveryException(order.id, action, user?.name || "office");
    setExceptionBusyId(null);
    if (res.ok) {
      try { await utils.order.list.invalidate(); } catch {}
      try { await utils.order.getStats.invalidate(); } catch {}
      alert(res.message);
    } else {
      alert(res.message);
    }
  }

  async function handleConfirmAmendment(order: any) {
    const a = order.amendment;
    const lines = (a.changes || [])
      .map((c: any) => `• ${c.productName}: ${c.oldQty} → ${c.newQty} (was R ${Number(c.oldLineTotal).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}, now R ${Number(c.newLineTotal).toLocaleString("en-ZA", { minimumFractionDigits: 2 })})`)
      .join("\n");
    if (!confirm(`Confirm this amendment on ${order.orderNumber}?\n\n${lines}\n\nReason: ${a.reason}\nAmended by: ${a.by}\n${a.invoiceNumber ? `Invoice ${a.invoiceNumber} rebalanced automatically.` : "Invoice will be generated with the new totals."}`)) return;
    setAmendBusyId(order.id);
    const ok = await confirmAmendment(order.id, user?.name || "office");
    setAmendBusyId(null);
    if (ok) {
      try { await utils.order.list.invalidate(); } catch {}
      alert("Amendment confirmed.");
    } else {
      alert("Could not confirm the amendment — please try again.");
    }
  }

  async function handleReviewShort(order: any, reportId: number) {
    if (!confirm(`Mark this short-stock report on ${order.orderNumber} as reviewed?\nOnly do this after you have corrected the stock (SOH) manually.`)) return;
    setShortBusyId(reportId);
    const ok = await reviewShortStockReport(order.id, reportId, user?.name || "office");
    setShortBusyId(null);
    if (ok) {
      try { await utils.order.list.invalidate(); } catch {}
    } else {
      alert("Could not mark the report as reviewed — please try again.");
    }
  }

  return {
    pendingAmendments, openShortReports, substitutionOrders, deliveryExceptions, pendingDoorReturns,
    canApproveReturns, amendBusyId, shortBusyId, exceptionBusyId,
    handleConfirmAmendment, handleReviewShort, handleResolveException, handleReviewDoorReturn,
  };
}
