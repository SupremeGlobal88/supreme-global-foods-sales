import { CheckCircle, AlertTriangle, RotateCcw, Ban } from "lucide-react";

/** ITEM 7 + SCRIPT g.iv–vii queues (extracted from ReadyDispatchPanel). */
export default function ExceptionQueues({ deliveryExceptions, pendingDoorReturns, canApproveReturns, getCustomer, onResolve, onReviewReturn, exceptionBusyId }: any) {
  return (
    <>
      {/* ITEM 7 — at-the-door delivery exceptions awaiting office resolution */}
      {deliveryExceptions.length > 0 && (
        <div className="card-surface overflow-hidden" style={{ borderLeft: "4px solid #EF4444" }}>
          <div className="p-4" style={{ backgroundColor: "rgba(239,68,68,0.07)", borderBottom: "1px solid #18191A" }}>
            <div className="flex items-center gap-2 font-body font-semibold text-sm" style={{ color: "#EF4444" }}>
              <AlertTriangle className="w-4 h-4" /> DELIVERY EXCEPTIONS — DRIVER COULD NOT DELIVER ({deliveryExceptions.length})
            </div>
            <div className="text-[10px] font-body mt-1" style={{ color: "#8A8B8C" }}>
              These orders left the trip sheet at the door. Nothing is auto-returned or restocked — resolve each one below and handle any goods physically.
            </div>
          </div>
          {deliveryExceptions.map((order: any) => {
            const ex = order.deliveryException || {};
            const cust = getCustomer(order.customerId);
            const typeLabel = ({ short: "Short delivery", damaged: "Damaged goods", refused: "Delivery refused", partial: "Partial delivery", other: "Other issue" } as any)[ex?.type] || "Issue";
            const busy = exceptionBusyId === order.id;
            return (
              <div key={order.id} className="px-4 py-3" style={{ borderBottom: "1px solid #18191A" }}>
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{order.orderNumber}</div>
                    <div className="font-body font-semibold text-white text-sm">{cust?.name || order.customerName || "N/A"}</div>
                    <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5">
                      <span style={{ color: "#EF4444" }}>{typeLabel}</span>
                      {" "}· reported {ex.at ? new Date(ex.at).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : "—"} by {ex.by || "—"}
                      {ex.checkIn?.lat ? ` · GPS ${Number(ex.checkIn.lat).toFixed(4)}, ${Number(ex.checkIn.lng).toFixed(4)}` : ""}
                    </div>
                  </div>
                </div>
                {ex.note && <div className="mt-2 text-[11px] font-body" style={{ color: "#E8E8E9" }}>Driver note: {ex.note}</div>}
                {(ex.photos || []).length > 0 && (
                  <div className="mt-2 flex gap-2 flex-wrap">
                    {ex.photos.map((p: string, i: number) => (
                      <img key={i} src={p} alt="Exception" className="rounded-md object-cover" style={{ width: 56, height: 56, border: "1px solid #2A2B2C" }} />
                    ))}
                  </div>
                )}
                <div className="flex gap-2 mt-3 flex-wrap">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onResolve(order, "re_deliver")}
                    className="btn-primary text-xs flex-shrink-0"
                    style={{ opacity: busy ? 0.6 : 1 }}
                  >
                    <RotateCcw className="w-3 h-3" />
                    {busy ? "Saving..." : "Re-deliver"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onResolve(order, "delivered")}
                    className="btn-secondary text-xs flex-shrink-0"
                    style={{ opacity: busy ? 0.6 : 1 }}
                  >
                    <CheckCircle className="w-3 h-3" />
                    Mark Delivered
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onResolve(order, "cancel")}
                    className="btn-secondary text-xs flex-shrink-0"
                    style={{ borderColor: "rgba(239,68,68,0.35)", color: "#EF4444", opacity: busy ? 0.6 : 1 }}
                  >
                    <Ban className="w-3 h-3" />
                    Cancel (write-off)
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* SCRIPT g.iv–vii — door returns/exchanges awaiting manager approval */}
      {pendingDoorReturns.length > 0 && (
        <div className="card-surface overflow-hidden" style={{ borderLeft: "4px solid #D4A843" }}>
          <div className="p-4" style={{ backgroundColor: "rgba(212,168,67,0.07)", borderBottom: "1px solid #18191A" }}>
            <div className="flex items-center gap-2 font-body font-semibold text-sm" style={{ color: "#D4A843" }}>
              <RotateCcw className="w-4 h-4" /> DOOR RETURNS / EXCHANGES AWAITING MANAGER APPROVAL ({pendingDoorReturns.reduce((n: number, x: any) => n + x.entries.length, 0)})
            </div>
            <div className="text-[10px] font-body mt-1" style={{ color: "#8A8B8C" }}>
              Recorded at the customer with both signatures. Approve to move goods to the holding area and issue credit notes; the factory restocks from holding later.
            </div>
          </div>
          {pendingDoorReturns.map(({ order, entries }: any) => {
            const cust = getCustomer(order.customerId);
            return entries.map((d: any) => {
              const busy = exceptionBusyId === order.id + ":" + d.id;
              const ex = d.exchange?.type;
              return (
                <div key={d.id} className="px-4 py-3" style={{ borderBottom: "1px solid #18191A" }}>
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div className="min-w-0">
                      <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{order.orderNumber}</div>
                      <div className="font-body font-semibold text-white text-sm">{cust?.name || order.customerName || "N/A"}</div>
                      <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5">
                        vs {d.invoiceNumber} · recorded {d.at ? new Date(d.at).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : "—"} by {d.by || "—"}
                        {ex && ex !== "none" ? ` · EXCHANGE (${ex === "same" ? "same-item swap" : "different item"})` : " · return only"}
                      </div>
                    </div>
                    {d.photo && <img src={d.photo} alt="Returned stock" className="rounded-md object-cover flex-shrink-0" style={{ width: 56, height: 56, border: "1px solid #2A2B2C" }} />}
                  </div>
                  <div className="mt-2 space-y-1">
                    {(d.items || []).map((i: any, ii: number) => (
                      <div key={ii} className="flex items-center justify-between text-xs py-1 font-body" style={{ borderBottom: "1px solid #18191A" }}>
                        <span className="text-[#E8E8E9] truncate">{i.qty}{i.unitLabel ? ` ${i.unitLabel}` : ""} {i.productName}</span>
                        <span className="font-mono-data flex-shrink-0 ml-3" style={{ color: "#8A8B8C" }}>R {Number(i.unitPrice || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} · {i.reason || "—"}</span>
                      </div>
                    ))}
                  </div>
                  {(d.exchange?.items || []).length > 0 && (
                    <div className="mt-1 space-y-1">
                      {(d.exchange.items || []).map((i: any, ii: number) => (
                        <div key={ii} className="flex items-center justify-between text-xs py-1 font-body" style={{ borderBottom: "1px solid #18191A" }}>
                          <span className="text-[#E8E8E9] truncate">→ replacement: {i.qty} {i.productName}</span>
                          <span className="font-mono-data flex-shrink-0 ml-3" style={{ color: "#D4A843" }}>R {Number(i.unitPrice || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="mt-2 flex items-center gap-2 flex-wrap">
                    {d.customerSignature && <img src={d.customerSignature} alt="Customer signature" className="rounded-md bg-white" style={{ width: 96, height: 40, objectFit: "contain" }} title="Customer signature" />}
                    {d.repSignature && <img src={d.repSignature} alt="Rep signature" className="rounded-md bg-white" style={{ width: 96, height: 40, objectFit: "contain" }} title="Rep signature" />}
                    <span className="text-[9px] font-body" style={{ color: "#5A5B5C" }}>customer / rep</span>
                  </div>
                  {canApproveReturns ? (
                    <div className="flex gap-2 mt-3 flex-wrap">
                      <button type="button" disabled={busy} onClick={() => onReviewReturn(order, d, "approve")} className="btn-primary text-xs flex-shrink-0" style={{ opacity: busy ? 0.6 : 1 }}>
                        <CheckCircle className="w-3 h-3" />
                        {busy ? "Saving..." : "Approve"}
                      </button>
                      <button type="button" disabled={busy} onClick={() => onReviewReturn(order, d, "reject")} className="btn-secondary text-xs flex-shrink-0" style={{ borderColor: "rgba(239,68,68,0.35)", color: "#EF4444", opacity: busy ? 0.6 : 1 }}>
                        <Ban className="w-3 h-3" />
                        Reject
                      </button>
                    </div>
                  ) : (
                    <div className="mt-3 text-[10px] font-body" style={{ color: "#8A8B8C" }}>Awaiting approval from a manager or super admin.</div>
                  )}
                </div>
              );
            });
          })}
        </div>
      )}
    </>
  );
}
