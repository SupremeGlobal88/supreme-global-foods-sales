import { Camera, CheckCircle, FlaskConical, MessageCircle, Mail, X, AlertTriangle, History, Warehouse } from "lucide-react";
import { buildOrderTrail } from "@/lib/factoryScenarios";
import OrderProofGallery from "@/components/OrderProofGallery";
import { openPhotoViewer } from "@/lib/photoViewer";

/** On-route walkthrough + ready order rows (extracted from ReadyDispatchPanel). */
export default function ReadyOrderRows({ readyOrders, checkedIds, onToggle, invoiceFor, getCustomer, onPhoto, photoBusyId, trailFor, onTrail, flagBusyId, onCollectFlag, notifyList, notifyIdx, onNotifyIdx, onWhatsApp, onEmail, currentStop }: any) {
  return (
    <>
      {/* On-route walkthrough */}
      {currentStop && (
        <div className="card-surface p-4 space-y-3" style={{ borderLeft: "4px solid #6366F1" }}>
          <div className="flex items-center justify-between">
            <span className="text-xs text-[#8A8B8C] font-body">On-route notification &middot; stop {(notifyIdx || 0) + 1} of {notifyList.length}</span>
            <button type="button" onClick={() => onNotifyIdx(null)} className="text-[#8A8B8C] hover:text-white cursor-pointer"><X className="w-4 h-4" /></button>
          </div>
          <div>
            <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{currentStop.orderNumber}</div>
            <div className="font-body font-semibold text-white text-sm">{getCustomer(currentStop.customerId)?.name || currentStop.customerName || "N/A"}</div>
            <div className="text-[10px] text-[#8A8B8C] font-body">Invoice {invoiceFor(currentStop.id)?.invoiceNumber} &middot; {currentStop.paymentTerms === "cod" && currentStop.orderType !== "sample" && Number(currentStop.total || 0) > 0 ? `COD R ${Number(currentStop.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}` : currentStop.orderType === "sample" ? "sample — no charge" : "account"}</div>
          </div>
          <div className="flex gap-2 flex-wrap">
            <button type="button" onClick={() => onWhatsApp(currentStop)} className="btn-secondary text-xs" style={{ borderColor: "rgba(37,211,102,0.3)", color: "#25D366" }}><MessageCircle className="w-3 h-3" /> Send WhatsApp</button>
            <button type="button" onClick={() => onEmail(currentStop)} className="btn-secondary text-xs" style={{ borderColor: "rgba(59,130,246,0.3)", color: "#3B82F6" }}><Mail className="w-3 h-3" /> Send Email</button>
            {(notifyIdx || 0) < notifyList.length - 1 ? (
              <button type="button" onClick={() => onNotifyIdx((notifyIdx || 0) + 1)} className="btn-primary text-xs">Next Stop &rarr;</button>
            ) : (
              <button type="button" onClick={() => onNotifyIdx(null)} className="btn-primary text-xs"><CheckCircle className="w-3 h-3" /> Done</button>
            )}
          </div>
        </div>
      )}

      {/* Ready orders table */}
      <div className="card-surface overflow-hidden">
        {readyOrders.length === 0 && (
          <div className="p-10 text-center">
            <CheckCircle className="w-10 h-10 mx-auto mb-3" style={{ color: "#4ADE80" }} />
            <div className="font-display font-semibold text-white text-lg">Nothing in Ready</div>
            <div className="text-[#8A8B8C] font-body text-sm mt-1">Orders confirmed by the office and completed by the factory will appear here.</div>
          </div>
        )}
        {readyOrders.map((o: any) => {
          const inv = invoiceFor(o.id);
          const cust = getCustomer(o.customerId);
          const isSample = o.orderType === "sample";
          return (
            <div key={o.id}>
            <div className="flex items-center gap-3 px-4 py-3 flex-wrap" style={{ borderBottom: trailFor === o.id ? "none" : "1px solid #18191A" }}>
              <input
                type="checkbox"
                checked={checkedIds.has(o.id)}
                onChange={() => onToggle(o.id)}
                className="w-4 h-4 accent-[#D4A843]"
                title="Select this order for invoice generation"
              />
              <div className="min-w-0 flex-1">
                <div className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{o.orderNumber}{isSample && <span className="ml-2 status-badge text-[10px]" style={{ backgroundColor: "rgba(212,168,67,0.15)", color: "#D4A843" }}><FlaskConical className="w-3 h-3 inline" /> SAMPLE</span>}</div>
                <div className="text-xs text-[#E8E8E9] font-body">{cust?.name || o.customerName || "N/A"}</div>
                <div className="text-[10px] text-[#8A8B8C] font-body">
                  {o.deliveryDate ? new Date(o.deliveryDate + "T00:00:00").toLocaleDateString("en-ZA") : "no delivery date"}
                  {!isSample && ` · R ${Number(o.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}`}
                  {o.paymentTerms === "cod" && !isSample ? " · COD" : ""}
                </div>
              </div>
              {/* Order photo (linked to invoice) */}
              <div className="flex-shrink-0">
                {o.dispatchPhoto ? (
                  <img
                    src={o.dispatchPhoto}
                    alt="Order"
                    onClick={() => openPhotoViewer(o.dispatchPhoto, "Order photo")}
                    className="rounded-md object-cover cursor-pointer"
                    style={{ width: 44, height: 44, border: "1px solid #2A2B2C" }}
                    title="Order photo — click to open full size (save / copy)"
                  />
                ) : (
                  <button
                    type="button"
                    disabled={photoBusyId !== null}
                    onClick={() => onPhoto(o)}
                    className="rounded-md flex flex-col items-center justify-center cursor-pointer"
                    style={{ width: 44, height: 44, border: "2px dashed #2A2B2C", color: photoBusyId === o.id ? "#D4A843" : "#8A8B8C", opacity: photoBusyId !== null && photoBusyId !== o.id ? 0.5 : 1 }}
                    title="Take photo of this order (linked to invoice)"
                  >
                    {photoBusyId === o.id ? <span className="text-[8px] font-body">Saving…</span> : <Camera className="w-4 h-4" />}
                  </button>
                )}
              </div>
              <span className="text-[10px] font-body flex-shrink-0" style={{ color: inv ? "#4ADE80" : "#EF4444" }}>
                {inv ? <><CheckCircle className="w-3 h-3 inline mr-1" />{inv.invoiceNumber}</> : <><AlertTriangle className="w-3 h-3 inline mr-1" />no invoice</>}
              </span>
              <button
                type="button"
                onClick={() => onTrail(trailFor === o.id ? null : o.id)}
                className="text-[10px] font-body px-2 py-1 rounded-md flex-shrink-0"
                style={{ border: "1px solid #2A2B2C", color: "#8A8B8C" }}
                title="Order trail — full lifecycle"
              >
                <History className="w-3 h-3 inline mr-1" />{trailFor === o.id ? "Close" : "Trail"}
              </button>
              <button
                type="button"
                disabled={flagBusyId === o.id}
                onClick={() => onCollectFlag(o)}
                className="text-[10px] font-body px-2 py-1 rounded-md flex-shrink-0 cursor-pointer"
                style={{ border: "1px solid rgba(99,102,241,0.4)", color: "#A5B4FC" }}
                title="Customer collects at the factory — off the trip sheet, signs on collection"
              >
                <Warehouse className="w-3 h-3 inline mr-1" />{flagBusyId === o.id ? "…" : "Collect at factory"}
              </button>
            </div>
            {/* Q7 — traceability trail for this order */}
            {trailFor === o.id && (
              <div className="px-4 py-3" style={{ borderBottom: "1px solid #18191A", backgroundColor: "rgba(255,255,255,0.015)" }}>
                <div className="space-y-0">
                  {buildOrderTrail(o, invoiceFor(o.id)).map((t, ti) => (
                    <div key={ti} className="pb-3" style={{ borderLeft: "2px solid #2A2B2C", paddingLeft: 12 }}>
                      <div className="text-xs font-body font-semibold" style={{ color: "#E8E8E9" }}>{t.label}</div>
                      {t.detail && <div className="text-[11px] font-body mt-0.5" style={{ color: "#8A8B8C" }}>{t.detail}</div>}
                      <div className="text-[10px] font-mono-data mt-0.5" style={{ color: "#5A5B5C" }}>{new Date(t.at).toLocaleString("en-ZA", { dateStyle: "medium", timeStyle: "short" })}</div>
                    </div>
                  ))}
                </div>
                <OrderProofGallery order={o} />
              </div>
            )}
            </div>
          );
        })}

      </div>
    </>
  );
}
