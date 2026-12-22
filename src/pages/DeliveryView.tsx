import { useState, useRef, useEffect } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { reloadFromStorage, generateInvoiceForOrder, dataService } from "@/lib/dataService";
import { pushOrder } from "@/lib/firebaseSync";
import {
  Truck, CheckCircle, MapPin, Phone, Camera, X, PenLine,
  Calendar, Banknote, Package, FlaskConical, FileText, Printer,
} from "lucide-react";

/**
 * PHASE 3 — DRIVER DELIVERY VIEW
 * Shown to driver-role users INSTEAD of the orders page:
 *  - lists only orders in "ready" status, soonest delivery date first
 *  - customer signs on screen (signature pad) as proof of delivery
 *  - driver can attach up to 3 delivery photos (compressed before storing)
 *  - confirm writes deliveredAt/deliveredBy/signature/photos onto the order and
 *    flips status to "delivered" through the SAME cloud path the tRPC mutations
 *    use (localStorage sgf_orders -> pushOrder -> reloadFromStorage -> event)
 * Pricing is hidden EXCEPT the COD collection amount when paymentTerms === "cod",
 * because the driver physically needs to collect that cash.
 * CLUSTER 3: trip sheet printout (all ready orders, grouped by delivery date)
 * and driver-tap invoice generation on delivery day.
 */

const MAX_PHOTOS = 3;

/** Compress an image file to a JPEG dataURL (max 1024px on the long edge). */
function compressImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      try {
        const maxDim = 1024;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = maxDim / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) { URL.revokeObjectURL(url); reject(new Error("no canvas")); return; }
        ctx.drawImage(img, 0, 0, width, height);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL("image/jpeg", 0.72));
      } catch (e) { URL.revokeObjectURL(url); reject(e); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("image load failed")); };
    img.src = url;
  });
}

/** Touch/mouse signature pad. */
function SignaturePad({ onChange }: { onChange: (dataUrl: string | null) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const dirtyRef = useRef(false);
  const lastRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const parent = canvas.parentElement;
    const w = parent ? parent.clientWidth : 600;
    canvas.width = Math.max(320, w - 2);
    canvas.height = 180;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = "#111111";
      ctx.lineWidth = 2.5;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
    }
  }, []);

  function getPos(e: React.PointerEvent): { x: number; y: number } {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function start(e: React.PointerEvent) {
    drawingRef.current = true;
    dirtyRef.current = true;
    lastRef.current = getPos(e);
    (e.target as Element).setPointerCapture?.(e.pointerId);
  }

  function move(e: React.PointerEvent) {
    if (!drawingRef.current || !lastRef.current) return;
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    const pos = getPos(e);
    ctx.beginPath();
    ctx.moveTo(lastRef.current.x, lastRef.current.y);
    ctx.lineTo(pos.x, pos.y);
    ctx.stroke();
    lastRef.current = pos;
  }

  function end() {
    drawingRef.current = false;
    lastRef.current = null;
    const canvas = canvasRef.current;
    if (canvas && dirtyRef.current) onChange(canvas.toDataURL("image/png"));
  }

  function clear() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    dirtyRef.current = false;
    onChange(null);
  }

  return (
    <div>
      <div className="rounded-lg overflow-hidden" style={{ border: "2px solid #2A2B2C", touchAction: "none" }}>
        <canvas
          ref={canvasRef}
          onPointerDown={start}
          onPointerMove={move}
          onPointerUp={end}
          onPointerLeave={end}
          style={{ display: "block", width: "100%", cursor: "crosshair", touchAction: "none" }}
        />
      </div>
      <div className="flex items-center justify-between mt-1">
        <span className="text-xs text-[#8A8B8C]">Customer signs here</span>
        <button type="button" onClick={clear} className="text-xs text-[#8A8B8C] hover:text-white cursor-pointer">Clear</button>
      </div>
    </div>
  );
}

export default function DeliveryView() {
  const { user } = useAuth();
  const utils = trpc.useUtils();

  const [activeId, setActiveId] = useState<number | string | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [photos, setPhotos] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [photoBusy, setPhotoBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [invBusy, setInvBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // CLUSTER 3 — invoice state per order: refresh invoices on mount + poll,
  // so the Generate Invoice / invoice number chips always reflect the cloud.
  const { data: invoices } = trpc.invoice.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const invoiceFor = (orderId: any) =>
    (invoices || []).find((i: any) => i.orderId == orderId && (i.invoiceNumber?.startsWith("SGF") || i.invoiceNumber?.startsWith("RC")));

  // CLUSTER 3 — driver taps to generate the invoice ON delivery day.
  // Mirrors GenerateInvoiceButton in OrdersPage: generate -> push invoice AND
  // order to Firebase -> refetch so the chip updates on all devices.
  async function generateInvoice(order: any) {
    if (invBusy) return;
    setInvBusy(true);
    try {
      reloadFromStorage();
      const invNum = generateInvoiceForOrder(order.id);
      if (invNum) {
        try {
          const allInv = dataService.invoice.list();
          const newInv = allInv.find((i: any) => i.orderId == order.id && i.invoiceNumber === invNum);
          const allOrd = dataService.order.list();
          const updatedOrd = allOrd.find((o: any) => o.id == order.id);
          const { pushInvoice } = await import("@/lib/firebaseSync");
          if (newInv) await pushInvoice(newInv);
          if (updatedOrd) await pushOrder(updatedOrd);
        } catch (e: any) {
          console.warn("[DeliveryView] Firebase push:", e?.message);
        }
        await utils.invoice.list.refetch();
        reloadFromStorage();
        alert("Invoice " + invNum + " created and synced!");
      } else {
        alert("Invoice generation is busy. Please wait and try again.");
      }
    } finally {
      setInvBusy(false);
    }
  }

  const { data: orders } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });

  const all = (orders || []) as any[];
  const readyOrders = all
    .filter((o: any) => o.orderType !== "quote" && o.status === "ready")
    .sort((a: any, b: any) => {
      const da = a.deliveryDate ? new Date(a.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      const db = b.deliveryDate ? new Date(b.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

  // Deliveries completed today (by this driver or anyone) — confirmation list
  const todayStr = new Date().toDateString();
  const deliveredToday = all
    .filter((o: any) => {
      if (o.status !== "delivered") return false;
      const t = o.deliveredAt || o.updatedAt;
      if (!t) return false;
      return new Date(t).toDateString() === todayStr;
    })
    .sort((a: any, b: any) => new Date(b.deliveredAt || b.updatedAt).getTime() - new Date(a.deliveredAt || a.updatedAt).getTime());

  function getCustomer(order: any) {
    return (customers || []).find((c: any) => c.id == order.customerId);
  }

  /** CLUSTER 3 — print the trip sheet: ALL ready orders, grouped by delivery
   *  date, each with the COD amount to collect. Driver signs at the bottom. */
  function printTripSheet() {
    if (readyOrders.length === 0) { alert("No orders are Ready for Delivery right now."); return; }
    const groups: Record<string, any[]> = {};
    for (const o of readyOrders) {
      const key = o.deliveryDate || "9999-12-31";
      (groups[key] = groups[key] || []).push(o);
    }
    const dates = Object.keys(groups).sort();
    const printDate = new Date().toLocaleString("en-ZA", { dateStyle: "medium", timeStyle: "short" });
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(`
<html><head><title>Trip Sheet - ${printDate}</title>
<style>
  @page { size: A4; margin: 10mm; }
  @media print { body { padding: 0; } }
  body { font-family: Arial, sans-serif; padding: 20px; max-width: 800px; margin: 0 auto; color: #333; }
  .doc-title { text-align: center; color: #B8860B; font-size: 22px; font-weight: bold; letter-spacing: 2px; margin: 10px 0 4px; }
  .doc-sub { text-align: center; font-size: 11px; color: #888; margin-bottom: 14px; }
  .date-head { font-size: 12px; font-weight: bold; color: #B8860B; text-transform: uppercase; letter-spacing: 1px; border-bottom: 2px solid #B8860B; padding-bottom: 3px; margin: 16px 0 6px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th { background: #B8860B; color: white; padding: 7px 8px; text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: 1px; }
  td { padding: 7px 8px; border-bottom: 1px solid #e0e0e0; font-size: 11px; vertical-align: top; }
  .cod { color: #B8860B; font-weight: bold; white-space: nowrap; }
  .sign { margin-top: 40px; display: grid; grid-template-columns: 1fr 1fr; gap: 40px; page-break-inside: avoid; }
  .sig-line { border-bottom: 1px solid #333; height: 40px; }
  .sig-label { font-size: 11px; color: #666; margin-top: 6px; }
  .tot { margin-top: 8px; text-align: right; font-size: 11px; color: #666; }
  .tot b { color: #B8860B; font-size: 13px; }
</style></head><body>
  <div class="doc-title">DELIVERY TRIP SHEET</div>
  <div class="doc-sub">Supreme Global Foods &middot; Printed: ${printDate} &middot; ${readyOrders.length} order(s) &middot; ${dates.length} delivery date(s)</div>
  ${dates.map((d) => {
    const orders = groups[d];
    const dateLabel = d === "9999-12-31" ? "No delivery date set" : new Date(d + "T00:00:00").toLocaleDateString("en-ZA", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const codTotal = orders.reduce((s: number, o: any) => s + (o.paymentTerms === "cod" && o.orderType !== "sample" ? Number(o.total || 0) : 0), 0);
    return `
    <div class="date-head">${dateLabel} (${orders.length} order${orders.length > 1 ? "s" : ""})</div>
    <table>
      <thead><tr><th>Order #</th><th>Customer</th><th>Address</th><th>Phone</th><th>Items</th><th style="text-align:right;">COD to Collect</th></tr></thead>
      <tbody>
        ${orders.map((o: any) => {
          const c = getCustomer(o);
          const isSample = o.orderType === "sample";
          const isCod = o.paymentTerms === "cod" && !isSample;
          return `<tr>
            <td style="font-family:monospace;">${o.orderNumber}${isSample ? "<br/><span style='color:#B8860B;font-size:9px;'>SAMPLE</span>" : ""}</td>
            <td><b>${c?.name || o.customerName || "N/A"}</b>${c?.customerCode ? `<br/><span style="color:#888;font-size:9px;">${c.customerCode}</span>` : ""}</td>
            <td>${o.deliveryAddress || c?.physicalAddress || "N/A"}${c?.city ? `, ${c.city}` : ""}</td>
            <td>${c?.phone || "-"}</td>
            <td>${(o.items || []).map((it: any) => `${it.quantity} ${it.unitLabel || ""} ${it.productName}`).join("<br/>")}</td>
            <td class="cod" style="text-align:right;">${isCod ? "R " + Number(o.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 }) : isSample ? "FREE" : "Account"}</td>
          </tr>`;
        }).join("")}
      </tbody>
    </table>
    ${codTotal > 0 ? `<div class="tot">COD to collect on ${dateLabel}: <b>R ${codTotal.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}</b></div>` : ""}
  `;
  }).join("")}
  <div class="sign">
    <div><div class="sig-line"></div><div class="sig-label">Driver Name &amp; Signature</div></div>
    <div><div class="sig-line"></div><div class="sig-label">Time Out / Time Back</div></div>
  </div>
  <script>
    (function(){ var done=false; function printIt(){ if(!done){ done=true; setTimeout(function(){ window.print(); }, 200); } } if(document.readyState==='complete') printIt(); else window.onload=printIt; setTimeout(printIt, 2000); })();
  </script>
</body></html>`);
    w.document.close();
  }

  async function handlePhoto(file: File | undefined) {
    if (!file) return;
    if (photos.length >= MAX_PHOTOS) return;
    setPhotoBusy(true);
    try {
      const dataUrl = await compressImage(file);
      setPhotos((prev) => [...prev, dataUrl]);
    } catch (e: any) {
      alert("Could not read that photo: " + (e?.message || "unknown error"));
    } finally {
      setPhotoBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  function resetForm() {
    setActiveId(null);
    setSignature(null);
    setPhotos([]);
    setNote("");
  }

  /** Confirm delivery: write proof fields + status onto the order and push to
   *  Firebase through the same cloud path as the tRPC mutations. */
  async function confirmDelivery(order: any) {
    if (!signature) { alert("Please get the customer's signature first."); return; }
    if (!confirm(`Mark ${order.orderNumber} as delivered?`)) return;
    setBusy(true);
    try {
      const raw = localStorage.getItem("sgf_orders");
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == order.id);
      if (idx < 0) { alert("Order not found — try again in a moment."); return; }
      const nowIso = new Date().toISOString();
      allOrders[idx] = {
        ...allOrders[idx],
        status: "delivered",
        deliveredAt: nowIso,
        deliveredBy: user?.name || "",
        deliverySignature: signature,
        deliveryPhotos: photos,
        deliveryNote: note || null,
        updatedAt: nowIso,
      };
      localStorage.setItem("sgf_orders", JSON.stringify(allOrders));
      reloadFromStorage(["sgf_orders"]);
      try { await pushOrder(allOrders[idx]); } catch (e: any) { console.warn("[DeliveryView] Firebase push:", e?.message); }
      window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } }));
      await utils.order.list.invalidate();
      await utils.order.getStats.invalidate();
      await utils.invoice.list.invalidate();
      await utils.invoice.getStats.invalidate();
      await utils.salesRep.getStats.invalidate();
      await utils.salesRep.getSalesBreakdown.invalidate();
      await utils.sampleReport.getAll.invalidate();
      resetForm();
    } finally {
      setBusy(false);
    }
  }

  const activeOrder = readyOrders.find((o: any) => o.id == activeId);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem, 3vw, 2.5rem)", letterSpacing: "-0.03em" }}>Deliveries</h1>
        <p className="text-[#8A8B8C] font-body text-sm mt-1">
          {readyOrders.length} order{readyOrders.length === 1 ? "" : "s"} ready for delivery{deliveredToday.length > 0 ? ` · ${deliveredToday.length} delivered today` : ""}
        </p>
        {readyOrders.length > 0 && (
          <button type="button" onClick={printTripSheet} className="btn-secondary text-xs mt-3">
            <Printer className="w-3 h-3" /> Print Trip Sheet ({readyOrders.length})
          </button>
        )}
      </div>

      {readyOrders.length === 0 && (
        <div className="card-surface p-10 text-center">
          <CheckCircle className="w-10 h-10 mx-auto mb-3" style={{ color: "#4ADE80" }} />
          <div className="font-display font-semibold text-white text-lg">All clear</div>
          <div className="text-[#8A8B8C] font-body text-sm mt-1">Nothing is waiting to go out right now.</div>
        </div>
      )}

      {readyOrders.map((order: any) => {
        const customer = getCustomer(order);
        const isSample = order.orderType === "sample";
        const isCod = order.paymentTerms === "cod";
        const isActive = activeId === order.id;
        return (
          <div key={order.id} className="card-surface overflow-hidden" style={{ borderLeft: `4px solid ${isActive ? "#D4A843" : "#4ADE80"}` }}>
            {/* Order header */}
            <div className="p-4">
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>
                    {order.orderNumber}
                    {isSample && <span className="ml-2 status-badge text-xs" style={{ backgroundColor: "rgba(212,168,67,0.15)", color: "#D4A843" }}><FlaskConical className="w-3 h-3 inline" /> SAMPLE</span>}
                  </div>
                  <div className="font-body font-semibold text-white mt-0.5">{customer?.name || order.customerName || "N/A"}</div>
                </div>
                <span className="status-badge flex-shrink-0" style={{ backgroundColor: "rgba(74,222,128,0.15)", color: "#4ADE80" }}>
                  <Truck className="w-3 h-3 inline mr-1" /> Ready
                </span>
              </div>
              <div className="flex items-center gap-4 mt-2 text-xs text-[#8A8B8C] font-body flex-wrap">
                {order.deliveryDate && (
                  <span className="flex items-center gap-1"><Calendar className="w-3 h-3" /> {new Date(order.deliveryDate + "T00:00:00").toLocaleDateString("en-ZA")}</span>
                )}
                {(order.deliveryAddress || customer?.physicalAddress) && (
                  <span className="flex items-center gap-1 min-w-0"><MapPin className="w-3 h-3 flex-shrink-0" /><span className="truncate">{order.deliveryAddress || customer?.physicalAddress}</span></span>
                )}
                {customer?.phone && (
                  <a href={`tel:${String(customer.phone).replace(/\s+/g, "")}`} className="flex items-center gap-1" style={{ color: "#4ADE80" }}>
                    <Phone className="w-3 h-3" /> {customer.phone}
                  </a>
                )}
              </div>

              {/* COD collection amount — the only pricing the driver ever sees */}
              {isCod && !isSample && (
                <div className="mt-3 p-3 rounded-lg flex items-center justify-between" style={{ backgroundColor: "rgba(212,168,67,0.08)", border: "1px solid rgba(212,168,67,0.3)" }}>
                  <span className="text-xs font-body" style={{ color: "#D4A843" }}><Banknote className="w-3 h-3 inline mr-1" /> COLLECT ON DELIVERY (COD)</span>
                  <span className="font-display font-semibold text-lg" style={{ color: "#D4A843" }}>
                    R {Number(order.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </span>
                </div>
              )}
              {isSample && (
                <div className="mt-3 p-3 rounded-lg text-xs font-body" style={{ backgroundColor: "rgba(212,168,67,0.06)", border: "1px solid rgba(212,168,67,0.2)", color: "#D4A843" }}>
                  <FlaskConical className="w-3 h-3 inline mr-1" /> SAMPLE — no charge
                </div>
              )}

              {/* CLUSTER 3 — invoice chip + driver-tap Generate Invoice */}
              {(() => {
                const inv = invoiceFor(order.id);
                if (inv) {
                  return (
                    <div className="mt-3 p-2.5 rounded-lg flex items-center justify-between" style={{ backgroundColor: "rgba(74,222,128,0.06)", border: "1px solid rgba(74,222,128,0.25)" }}>
                      <span className="text-xs font-body text-[#4ADE80] flex items-center gap-1.5">
                        <FileText className="w-3 h-3" /> Invoice {inv.invoiceNumber}
                      </span>
                      <span className="text-[10px] text-[#8A8B8C] font-body">{inv.status === "paid" ? "PAID" : inv.status === "sent" ? "Sent" : inv.status === "overdue" ? "Overdue" : inv.status}</span>
                    </div>
                  );
                }
                return (
                  <button
                    type="button"
                    disabled={invBusy}
                    onClick={() => generateInvoice(order)}
                    className="mt-3 w-full p-2.5 rounded-lg text-xs font-body flex items-center justify-center gap-1.5 cursor-pointer"
                    style={{ backgroundColor: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.4)", color: invBusy ? "#8A8B8C" : "#EF4444" }}
                  >
                    <FileText className="w-3 h-3" />
                    {invBusy ? "Generating..." : "Generate Invoice (tap when delivering)"}
                  </button>
                );
              })()}

              {/* Items (quantities only — no pricing) */}
              <div className="mt-3 space-y-1">
                {(order.items || []).map((it: any, i: number) => (
                  <div key={i} className="flex items-center justify-between text-sm py-1" style={{ borderBottom: "1px solid #18191A" }}>
                    <span className="text-[#E8E8E9] font-body truncate">{it.productName}</span>
                    <span className="text-white font-display font-semibold flex-shrink-0 ml-3">
                      {it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""}
                    </span>
                  </div>
                ))}
              </div>

              {/* Delivery proof form */}
              {isActive ? (
                <div className="mt-4 space-y-4">
                  <div>
                    <label className="label-text block mb-1.5 flex items-center gap-1"><PenLine className="w-3 h-3" /> Customer Signature *</label>
                    <SignaturePad onChange={setSignature} />
                  </div>

                  <div>
                    <label className="label-text block mb-1.5 flex items-center gap-1"><Camera className="w-3 h-3" /> Delivery Photos ({photos.length}/{MAX_PHOTOS})</label>
                    <div className="flex gap-2 flex-wrap">
                      {photos.map((p, i) => (
                        <div key={i} className="relative" style={{ width: 72, height: 72 }}>
                          <img src={p} alt={`Delivery ${i + 1}`} className="rounded-md object-cover" style={{ width: 72, height: 72, border: "1px solid #2A2B2C" }} />
                          <button
                            type="button"
                            onClick={() => setPhotos((prev) => prev.filter((_, j) => j !== i))}
                            className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer"
                            style={{ backgroundColor: "#EF4444", color: "#fff" }}
                            title="Remove photo"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                      {photos.length < MAX_PHOTOS && (
                        <button
                          type="button"
                          disabled={photoBusy}
                          onClick={() => fileRef.current?.click()}
                          className="rounded-md flex flex-col items-center justify-center cursor-pointer"
                          style={{ width: 72, height: 72, border: "2px dashed #2A2B2C", color: "#8A8B8C", opacity: photoBusy ? 0.5 : 1 }}
                        >
                          <Camera className="w-5 h-5" />
                          <span className="text-[10px] mt-1">{photoBusy ? "..." : "Add"}</span>
                        </button>
                      )}
                    </div>
                    <input
                      ref={fileRef}
                      type="file"
                      accept="image/*"
                      capture="environment"
                      className="hidden"
                      onChange={(e) => handlePhoto(e.target.files?.[0])}
                    />
                  </div>

                  <div>
                    <label className="label-text block mb-1.5">Delivery Note (optional)</label>
                    <textarea value={note} onChange={(e) => setNote(e.target.value)} className="input-field" rows={2} placeholder="e.g. Left with security guard, gate 3..." />
                  </div>

                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => confirmDelivery(order)}
                      className="btn-primary flex-1 justify-center"
                      style={(!signature || busy) ? { opacity: 0.5, cursor: "not-allowed" } : {}}
                    >
                      <CheckCircle className="w-4 h-4" />
                      {busy ? "Saving..." : "Confirm Delivery"}
                    </button>
                    <button type="button" disabled={busy} onClick={resetForm} className="btn-secondary">Cancel</button>
                  </div>
                </div>
              ) : (
                <button type="button" onClick={() => { resetForm(); setActiveId(order.id); }} className="btn-primary w-full justify-center mt-4">
                  <Truck className="w-4 h-4" /> Start Delivery
                </button>
              )}
            </div>
          </div>
        );
      })}

      {/* Today's completed deliveries */}
      {deliveredToday.length > 0 && (
        <div className="card-surface overflow-hidden">
          <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
            <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
              <Package className="w-4 h-4" style={{ color: "#4ADE80" }} /> Delivered today ({deliveredToday.length})
            </div>
          </div>
          {deliveredToday.map((o: any) => (
            <div key={o.id} className="flex items-center justify-between px-4 py-2.5 text-sm" style={{ borderBottom: "1px solid #18191A" }}>
              <div className="min-w-0">
                <span className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{o.orderNumber}</span>
                <span className="text-[#8A8B8C] font-body text-xs ml-2">{getCustomer(o)?.name || o.customerName || "N/A"}</span>
              </div>
              <span className="text-xs text-[#8A8B8C] font-body flex-shrink-0 ml-2">
                {o.deliveredBy ? `${o.deliveredBy} · ` : ""}
                {new Date(o.deliveredAt || o.updatedAt).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
