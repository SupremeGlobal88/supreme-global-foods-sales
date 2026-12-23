import { CheckCircle, AlertTriangle, Pencil } from "lucide-react";

/** v2.13.0 SCENARIO 1 & 3 queues (extracted from ReadyDispatchPanel). */
export default function AmendmentQueues({ pendingAmendments, openShortReports, getCustomer, onConfirm, onReviewShort, amendBusyId, shortBusyId }: any) {
  return (
    <>
      {/* v2.13.0 SCENARIO 1 — amendments awaiting office confirmation */}
      {pendingAmendments.length > 0 && (
        <div className="card-surface overflow-hidden" style={{ borderLeft: "4px solid #D4A843" }}>
          <div className="p-4" style={{ backgroundColor: "rgba(212,168,67,0.07)", borderBottom: "1px solid #18191A" }}>
            <div className="flex items-center gap-2 font-body font-semibold text-sm" style={{ color: "#D4A843" }}>
              <Pencil className="w-4 h-4" /> AMENDMENTS AWAITING OFFICE CONFIRMATION ({pendingAmendments.length})
            </div>
            <div className="text-[10px] font-body mt-1" style={{ color: "#8A8B8C" }}>
              Quantities were changed at the factory after picking started. Stock, totals and the invoice were rebalanced — confirm the details below.
            </div>
          </div>
          {pendingAmendments.map((order: any) => {
            const a = order.amendment;
            const cust = getCustomer(order.customerId);
            return (
              <div key={order.id} className="px-4 py-3" style={{ borderBottom: "1px solid #18191A" }}>
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{order.orderNumber}</div>
                    <div className="font-body font-semibold text-white text-sm">{cust?.name || order.customerName || "N/A"}</div>
                    <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5">
                      amended {a.at ? new Date(a.at).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : "—"} by {a.by}
                      {a.invoiceNumber ? ` · invoice ${a.invoiceNumber} rebalanced` : " · invoice not yet issued"}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={amendBusyId !== null}
                    onClick={() => onConfirm(order)}
                    className="btn-primary text-xs flex-shrink-0"
                    style={{ opacity: amendBusyId === order.id ? 0.6 : 1 }}
                  >
                    <CheckCircle className="w-3 h-3" />
                    {amendBusyId === order.id ? "Saving..." : "Confirm Amendment"}
                  </button>
                </div>
                <div className="mt-2 space-y-1">
                  {(a.changes || []).map((c: any, ci: number) => (
                    <div key={ci} className="flex items-center justify-between text-xs py-1 font-body" style={{ borderBottom: "1px solid #18191A" }}>
                      <span className="text-[#E8E8E9] truncate">{c.productName}</span>
                      <span className="font-mono-data flex-shrink-0 ml-3" style={{ color: "#D4A843" }}>
                        {c.oldQty} → {c.newQty} · R {Number(c.oldLineTotal).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} → R {Number(c.newLineTotal).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}
                      </span>
                    </div>
                  ))}
                </div>
                <div className="mt-2 text-[11px] font-body" style={{ color: "#8A8B8C" }}>Reason: {a.reason}</div>
              </div>
            );
          })}
        </div>
      )}

      {/* v2.13.0 SCENARIO 3 — short-stock reports open at the office */}
      {openShortReports.length > 0 && (
        <div className="card-surface overflow-hidden" style={{ borderLeft: "4px solid #F59E0B" }}>
          <div className="p-4" style={{ backgroundColor: "rgba(245,158,11,0.07)", borderBottom: "1px solid #18191A" }}>
            <div className="flex items-center gap-2 font-body font-semibold text-sm" style={{ color: "#F59E0B" }}>
              <AlertTriangle className="w-4 h-4" /> SHORT STOCK REPORTED AT PICKING — CORRECT STOCK MANUALLY
            </div>
            <div className="text-[10px] font-body mt-1" style={{ color: "#8A8B8C" }}>
              The factory could not fill these items. Update the stock counts (SOH) on the Stock page, decide the shortfall with the customer, then mark each report reviewed.
            </div>
          </div>
          {openShortReports.map(({ order, reports }: any) => (
            <div key={order.id} className="px-4 py-3" style={{ borderBottom: "1px solid #18191A" }}>
              <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{order.orderNumber}</div>
              <div className="text-[10px] text-[#8A8B8C] font-body">{getCustomer(order.customerId)?.name || order.customerName || "N/A"}</div>
              {reports.map((r: any) => (
                <div key={r.id} className="mt-2 flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0 flex-1 space-y-1">
                    {(r.items || []).map((it: any, i: number) => (
                      <div key={i} className="text-xs font-body flex items-center justify-between gap-3 py-1" style={{ borderBottom: "1px solid #18191A" }}>
                        <span className="text-[#E8E8E9] truncate">{it.productName}</span>
                        <span className="font-mono-data flex-shrink-0" style={{ color: "#F59E0B" }}>
                          ordered {it.orderedQty}{it.unitLabel ? ` ${it.unitLabel}` : ""} · have {it.availableQty} · SHORT {it.shortQty}
                        </span>
                      </div>
                    ))}
                    <div className="text-[10px] text-[#8A8B8C] font-body">reported {r.at ? new Date(r.at).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : "—"} by {r.by}</div>
                  </div>
                  <button
                    type="button"
                    disabled={shortBusyId !== null}
                    onClick={() => onReviewShort(order, r.id)}
                    className="btn-secondary text-xs flex-shrink-0"
                    style={{ opacity: shortBusyId === r.id ? 0.6 : 1 }}
                  >
                    <CheckCircle className="w-3 h-3" />
                    {shortBusyId === r.id ? "Saving..." : "SOH corrected — mark reviewed"}
                  </button>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
