import { useState, useRef } from "react";
import { trpc } from "@/providers/trpc";
import { reloadFromStorage, generateInvoiceForOrder, dataService } from "@/lib/dataService";
import { pushOrder } from "@/lib/firebaseSync";
import {
  Camera, CheckCircle, FileText, FlaskConical, MessageCircle, Mail,
  Navigation, X, AlertTriangle, Truck,
} from "lucide-react";

/**
 * CLUSTER 3 (TAB3) — READY FOR DELIVERY: INVOICING & DISPATCH
 * The script flow for orders in Ready:
 *  1. ADMIN selects the orders going out today (checkboxes).
 *  2. ADMIN takes a picture of each customer order — the photo is linked to
 *     the SGF/RC invoice generated for that order (dispatchPhoto on order +
 *     stamped onto the invoice record).
 *  3. Generate Invoices — creates SGF/RC invoices through the app's normal
 *     invoice engine (unchanged accounting rules) and pushes to Firebase.
 *  4. Notify customers — "on route" WhatsApp/Email walkthrough, one stop at a
 *     time (Q9 walkthrough), so every customer knows their delivery is coming.
 */

/** Same image compression as the driver view. */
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

export default function ReadyDispatchPanel() {
  const utils = trpc.useUtils();
  const [checkedIds, setCheckedIds] = useState<Set<number | string>>(new Set());
  const [invBusy, setInvBusy] = useState(false);
  const [photoBusyId, setPhotoBusyId] = useState<number | string | null>(null);
  const [notifyIdx, setNotifyIdx] = useState<number | null>(null);
  const photoFileRef = useRef<HTMLInputElement>(null);
  const photoTargetRef = useRef<any | null>(null);

  const { data: orders } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: invoices } = trpc.invoice.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });

  const invoiceFor = (orderId: any) =>
    (invoices || []).find((i: any) => i.orderId == orderId && (i.invoiceNumber?.startsWith("SGF") || i.invoiceNumber?.startsWith("RC")));
  const getCustomer = (id: any) => (customers || []).find((c: any) => c.id == id);

  const all = (orders || []) as any[];
  // Samples are collected by the sales rep at the factory (Samples tab) — no
  // planned route, no trip sheet, no on-route notification for samples.
  const readyOrders = all
    .filter((o: any) => o.orderType !== "quote" && o.orderType !== "sample" && o.status === "ready")
    .sort((a: any, b: any) => {
      const da = a.deliveryDate ? new Date(a.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      const db = b.deliveryDate ? new Date(b.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

  function toggleChecked(id: number | string) {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  /** Link the order photo to the order (cloud path: localStorage -> pushOrder). */
  async function saveDispatchPhoto(order: any, dataUrl: string) {
    try {
      const raw = localStorage.getItem("sgf_orders");
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == order.id);
      if (idx < 0) {
        alert("Could not find this order in the local store to attach the photo. Refresh the page and try again.");
        return;
      }
      const nowIso = new Date().toISOString();
      allOrders[idx] = { ...allOrders[idx], dispatchPhoto: dataUrl, dispatchPhotoAt: nowIso, updatedAt: nowIso };
      localStorage.setItem("sgf_orders", JSON.stringify(allOrders));
      reloadFromStorage(["sgf_orders"]);
      await pushOrder(allOrders[idx]);
      try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } })); } catch {}
      await utils.order.list.invalidate();
    } catch (e: any) {
      alert("Could not save the photo: " + (e?.message || "unknown error"));
    }
  }

  async function handlePhoto(file: File | undefined) {
    const target = photoTargetRef.current;
    if (!file || !target) return;
    setPhotoBusyId(target.id);
    try {
      const dataUrl = await compressImage(file);
      await saveDispatchPhoto(target, dataUrl);
    } catch (e: any) {
      alert("Could not read that photo: " + (e?.message || "unknown error"));
    } finally {
      setPhotoBusyId(null);
      if (photoFileRef.current) photoFileRef.current.value = "";
      photoTargetRef.current = null;
    }
  }

  /** Generate SGF/RC invoices for selected orders; photo is REQUIRED per the script. */
  async function generateInvoices() {
    const targets = readyOrders.filter((o: any) => checkedIds.has(o.id) && !invoiceFor(o.id));
    if (targets.length === 0) { alert("Select at least one order that does not have an invoice yet."); return; }
    const missingPhoto = targets.filter((o: any) => !o.dispatchPhoto);
    if (missingPhoto.length > 0) {
      alert("Take the customer order photo first for:\n\n" + missingPhoto.map((o: any) => `• ${o.orderNumber} — ${getCustomer(o.customerId)?.name || o.customerName || "N/A"}`).join("\n"));
      return;
    }
    if (!confirm(`Generate SGF/RC invoices for ${targets.length} order(s)? Each order photo will be linked to its invoice.`)) return;
    setInvBusy(true);
    let created = 0;
    const { pushInvoice } = await import("@/lib/firebaseSync");
    for (const o of targets) {
      try {
        reloadFromStorage();
        const invNum = generateInvoiceForOrder(o.id);
        if (invNum) {
          const allInv = dataService.invoice.list();
          const newInv = allInv.find((i: any) => i.orderId == o.id && i.invoiceNumber === invNum);
          if (newInv) {
            // Script: picture of the customer order linked to the invoice
            (newInv as any).dispatchPhoto = o.dispatchPhoto;
            (newInv as any).dispatchPhotoAt = new Date().toISOString();
            await pushInvoice(newInv);
          }
          const allOrd = dataService.order.list();
          const updatedOrd = allOrd.find((ord: any) => ord.id == o.id);
          if (updatedOrd) await pushOrder(updatedOrd);
          created++;
        }
      } catch (e: any) {
        console.warn("[ReadyDispatch] invoice:", e?.message);
      }
    }
    await utils.invoice.list.refetch();
    reloadFromStorage();
    setInvBusy(false);
    alert(created > 0 ? `${created} invoice(s) generated, photos linked and synced.` : "No invoices could be generated — they may already exist.");
  }

  // ---- "on route" notification walkthrough (one stop at a time) ----
  const notifyList = readyOrders.filter((o: any) => invoiceFor(o.id));
  const currentStop = notifyIdx !== null ? notifyList[notifyIdx] : null;

  function notifyText(order: any) {
    const cust = getCustomer(order.customerId);
    const inv = invoiceFor(order.id);
    const firstName = (cust?.name || order.customerName || "there").split(" ")[0];
    const lines = [
      `Hi ${firstName},`,
      ``,
      `Your Supreme Global Foods order ${order.orderNumber} (invoice ${inv?.invoiceNumber}) is ON ROUTE for delivery today.`,
    ];
    // COD line only for real COD orders: samples / zero-value orders must
    // never ask the customer for cash (was sending "R 0,00" for samples).
    const isCodOrder =
      order.paymentTerms === "cod" &&
      order.orderType !== "sample" &&
      Number(order.total || 0) > 0;
    if (isCodOrder) {
      lines.push(`Please have R ${Number(order.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} ready for the driver.`);
    }
    lines.push(``, `— Supreme Global Foods`);
    return lines.join("\n");
  }
  function notifyWhatsApp(order: any) {
    const cust = getCustomer(order.customerId);
    const phone = String(cust?.cellPhone || cust?.phone || "").replace(/\D/g, "");
    if (!phone) { alert("No cell number on the customer record — add one on the Customer page first."); return; }
    const intl = phone.startsWith("0") ? "27" + phone.slice(1) : phone;
    window.open(`https://wa.me/${intl}?text=${encodeURIComponent(notifyText(order))}`, "_blank");
  }
  function notifyEmail(order: any) {
    const cust = getCustomer(order.customerId);
    if (!cust?.email) { alert("No email address on the customer record."); return; }
    const inv = invoiceFor(order.id);
    window.open(`mailto:${cust.email}?subject=${encodeURIComponent(`Your order is on route — ${order.orderNumber} (${inv?.invoiceNumber || ""})`)}&body=${encodeURIComponent(notifyText(order))}`, "_self");
  }

  return (
    <div className="space-y-4">
      <div className="p-3 rounded-lg text-xs" style={{ backgroundColor: "rgba(212,168,67,0.06)", border: "1px solid rgba(212,168,67,0.25)", color: "#D4A843" }}>
        <Truck className="w-3 h-3 inline mr-1" />
        Cluster 3 — select the orders going out today, take a photo of each customer order (linked to its invoice), generate the SGF/RC invoices, then notify customers they are on route.
      </div>

      <div className="flex items-center justify-between flex-wrap gap-2">
        <span className="text-sm text-[#8A8B8C] font-body">{readyOrders.length} order{readyOrders.length === 1 ? "" : "s"} in Ready &middot; {checkedIds.size} selected</span>
        <div className="flex gap-2 flex-wrap">
          {notifyList.length > 0 && (
            <button type="button" onClick={() => setNotifyIdx(0)} className="btn-secondary text-xs"><Navigation className="w-3 h-3" /> Notify Customers — On Route ({notifyList.length})</button>
          )}
          <button type="button" disabled={invBusy} onClick={generateInvoices} className="btn-primary text-xs" style={{ opacity: invBusy ? 0.6 : 1 }}>
            <FileText className="w-3 h-3" /> {invBusy ? "Generating..." : `Generate Invoices (${checkedIds.size || 0})`}
          </button>
        </div>
      </div>

      {/* On-route walkthrough */}
      {currentStop && (
        <div className="card-surface p-4 space-y-3" style={{ borderLeft: "4px solid #6366F1" }}>
          <div className="flex items-center justify-between">
            <span className="text-xs text-[#8A8B8C] font-body">On-route notification &middot; stop {(notifyIdx || 0) + 1} of {notifyList.length}</span>
            <button type="button" onClick={() => setNotifyIdx(null)} className="text-[#8A8B8C] hover:text-white cursor-pointer"><X className="w-4 h-4" /></button>
          </div>
          <div>
            <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{currentStop.orderNumber}</div>
            <div className="font-body font-semibold text-white text-sm">{getCustomer(currentStop.customerId)?.name || currentStop.customerName || "N/A"}</div>
            <div className="text-[10px] text-[#8A8B8C] font-body">Invoice {invoiceFor(currentStop.id)?.invoiceNumber} &middot; {currentStop.paymentTerms === "cod" && currentStop.orderType !== "sample" && Number(currentStop.total || 0) > 0 ? `COD R ${Number(currentStop.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}` : currentStop.orderType === "sample" ? "sample — no charge" : "account"}</div>
          </div>
          <div className="flex gap-2 flex-wrap">
            <button type="button" onClick={() => notifyWhatsApp(currentStop)} className="btn-secondary text-xs" style={{ borderColor: "rgba(37,211,102,0.3)", color: "#25D366" }}><MessageCircle className="w-3 h-3" /> Send WhatsApp</button>
            <button type="button" onClick={() => notifyEmail(currentStop)} className="btn-secondary text-xs" style={{ borderColor: "rgba(59,130,246,0.3)", color: "#3B82F6" }}><Mail className="w-3 h-3" /> Send Email</button>
            {(notifyIdx || 0) < notifyList.length - 1 ? (
              <button type="button" onClick={() => setNotifyIdx((notifyIdx || 0) + 1)} className="btn-primary text-xs">Next Stop &rarr;</button>
            ) : (
              <button type="button" onClick={() => setNotifyIdx(null)} className="btn-primary text-xs"><CheckCircle className="w-3 h-3" /> Done</button>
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
            <div key={o.id} className="flex items-center gap-3 px-4 py-3 flex-wrap" style={{ borderBottom: "1px solid #18191A" }}>
              <input
                type="checkbox"
                checked={!!inv ? false : checkedIds.has(o.id)}
                disabled={!!inv}
                onChange={() => toggleChecked(o.id)}
                className="w-4 h-4 accent-[#D4A843]"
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
                  <img src={o.dispatchPhoto} alt="Order" className="rounded-md object-cover" style={{ width: 44, height: 44, border: "1px solid #2A2B2C" }} title="Order photo linked to invoice" />
                ) : (
                  <button
                    type="button"
                    disabled={photoBusyId !== null}
                    onClick={() => {
                      photoTargetRef.current = o;
                      // Small delay ensures the ref click registers on all devices
                      setTimeout(() => photoFileRef.current?.click(), 50);
                    }}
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
            </div>
          );
        })}
      </div>

      <input ref={photoFileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => handlePhoto(e.target.files?.[0])} />
    </div>
  );
}
