import { useState, useRef } from "react";
import { trpc } from "@/providers/trpc";
import { reloadFromStorage, generateInvoiceForOrder, dataService } from "@/lib/dataService";
import { pushOrder, uploadOrderPhoto } from "@/lib/firebaseSync";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";
import { useAuth } from "@/hooks/useAuth";
import { confirmAmendment, reviewShortStockReport, buildOrderTrail, resolveDeliveryException, reviewDoorReturn } from "@/lib/factoryScenarios";
import {
  Camera, CheckCircle, FileText, FlaskConical, MessageCircle, Mail,
  Navigation, X, AlertTriangle, Truck, Pencil, History, RotateCcw, Ban,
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
 * Cluster 4 (COD seals): COD stops show the sealed-bag instruction in the
 * notify text and the trip sheet notes.
 */

export default function ReadyDispatchPanel() {
  const utils = trpc.useUtils();
  const { user } = useAuth();
  const [checkedIds, setCheckedIds] = useState<Set<any>>(new Set());
  const [notifyIdx, setNotifyIdx] = useState<number | null>(null);
  const [invBusy, setInvBusy] = useState(false);
  const [photoBusyId, setPhotoBusyId] = useState<any | null>(null);
  const [amendBusyId, setAmendBusyId] = useState<any | null>(null);
  const [shortBusyId, setShortBusyId] = useState<any | null>(null);
  const [trailFor, setTrailFor] = useState<any | null>(null);
  const [exceptionBusyId, setExceptionBusyId] = useState<any | null>(null);
  const photoFileRef = useRef<HTMLInputElement>(null);
  const photoTargetRef = useRef<any>(null);

  const { data: orders } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });
  const { data: invoices } = trpc.invoice.list.useQuery();

  const all = (orders || []) as any[];
  // Samples are collected by the sales rep at the factory (Samples tab) —
  // never dispatched. Customer-collect orders are handed over at the factory
  // too — they stay off the dispatch board and the driver's trip sheet.
  const readyOrders = all
    .filter((o: any) => o.orderType !== "quote" && o.orderType !== "sample" && o.collectionMethod !== "customer_collect" && o.status === "ready")
    .sort((a: any, b: any) => {
      const da = a.deliveryDate ? new Date(a.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      const db = b.deliveryDate ? new Date(b.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

  function getCustomer(id: any) {
    return (customers || []).find((c: any) => c.id == id);
  }
  function invoiceFor(orderId: any) {
    return (invoices || []).find((inv: any) => inv.orderId == orderId && inv.status !== "cancelled");
  }
  function toggleChecked(id: any) {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  /** Generate SGF invoices for every selected ready order (samples excluded —
   *  the zero-total guard at the bottom is a hard backstop too). */
  async function generateInvoices() {
    if (checkedIds.size === 0) { alert("Select at least one order first."); return; }
    const targets = readyOrders.filter((o: any) => checkedIds.has(o.id) && !invoiceFor(o.id));
    if (targets.length === 0) { alert("Every selected order already has an invoice."); return; }
    setInvBusy(true);
    try {
      for (const order of targets) {
        await generateInvoiceForOrder(order.id, { issueOnGenerate: true });
        try { await utils.invoice.list.invalidate(); } catch {}
        try { await utils.order.list.invalidate(); } catch {}
      }
      setCheckedIds(new Set());
    } catch (e: any) {
      console.warn("[Dispatch] invoice generation:", e?.message);
      alert("One or more invoices failed — check the Invoices page for what was created.");
    } finally {
      setInvBusy(false);
    }
  }

  const notifyList = readyOrders.filter((o: any) => invoiceFor(o.id));
  const currentStop = notifyIdx !== null ? notifyList[notifyIdx] : null;

  // v2.13.0 — factory scenario confirmations (script Scenarios 1 & 3):
  // amendments the picker made that the office must confirm, and short-stock
  // reports waiting for the office to correct SOH manually.
  const pendingAmendments = all.filter((o: any) => o?.amendment?.status === "pending");
  const openShortReports = all
    .map((o: any) => ({ order: o, reports: (o.shortStockReports || []).filter((r: any) => r.status === "open") }))
    .filter((x: any) => x.reports.length > 0);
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
    const typeLabel = { short: "Short delivery", damaged: "Damaged goods", refused: "Delivery refused", partial: "Partial delivery", other: "Other issue" }[ex.type] || "Issue";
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

  function notifyWhatsApp(order: any) {
    const cust = getCustomer(order.customerId);
    const inv = invoiceFor(order.id);
    const firstName = (cust?.name || order.customerName || "there").split(" ")[0];
    const isSample = order.orderType === "sample";
    const amount = isSample ? 0 : Number(order.total || 0);
    // HARD GUARD: a sample or zero-total order must never say "have R0,00 ready".
    if (isSample || amount <= 0) {
      const text = `Hi ${firstName}, your Supreme Global Foods order ${order.orderNumber} (invoice ${inv?.invoiceNumber || ""}) is ON ROUTE for delivery today. ${isSample ? "This is a SAMPLE — there is nothing to pay." : "Payment details follow from the office."} — Supreme Global Foods`;
      window.open(`https://wa.me/${(cust?.phone || "").replace(/\D/g, "")}?text=${encodeURIComponent(text)}`, "_blank");
      return;
    }
    const text = `Hi ${firstName}, Your Supreme Global Foods order ${order.orderNumber} (invoice ${inv?.invoiceNumber}) is ON ROUTE for delivery today. Please have R ${amount.toLocaleString("en-ZA", { minimumFractionDigits: 2 })} ready for the driver. — Supreme Global Foods`;
    window.open(`https://wa.me/${(cust?.phone || "").replace(/\D/g, "")}?text=${encodeURIComponent(text)}`, "_blank");
  }

  function notifyText(order: any) {
    const cust = getCustomer(order.customerId);
    const inv = invoiceFor(order.id);
    const firstName = (cust?.name || order.customerName || "there").split(" ")[0];
    const isSample = order.orderType === "sample";
    const amount = isSample ? 0 : Number(order.total || 0);
    return [
      `Hi ${firstName},`,
      ``,
      `Your Supreme Global Foods order ${order.orderNumber} (invoice ${inv?.invoiceNumber || "—"}) is ON ROUTE for delivery today.`,
      isSample || amount <= 0 ? `This is a SAMPLE — there is nothing to pay.` : `Please have R ${amount.toLocaleString("en-ZA", { minimumFractionDigits: 2 })} ready for the driver.`,
      ``,
      `— Supreme Global Foods`,
    ].join("\n");
  }

  function notifyEmail(order: any) {
    const cust = getCustomer(order.customerId);
    window.open(`mailto:${cust.email}?subject=${encodeURIComponent(`Your order is on route — ${order.orderNumber} (${invoiceFor(order.id)?.invoiceNumber || ""})`)}&body=${encodeURIComponent(notifyText(order))}`, "_self");
  }

  /** Print the driver's trip sheet (paperless-by-default app, printable on demand). */
  function printTripSheet() {
    if (readyOrders.length === 0) { alert("Nothing is ready to deliver right now."); return; }
    const win = window.open("", "_blank");
    if (!win) { alert("Pop-up blocked — allow pop-ups to print the trip sheet."); return; }
    const rows = readyOrders.map((o: any, i: number) => {
      const cust = getCustomer(o.customerId);
      const inv = invoiceFor(o.id);
      return `<tr>
        <td>${i + 1}</td>
        <td>${o.orderNumber}</td>
        <td>${cust?.name || o.customerName || "N/A"}</td>
        <td>${o.deliveryAddress || cust?.physicalAddress || "—"}</td>
        <td style="text-align:right">${o.orderType === "sample" ? "SAMPLE" : `R ${Number(o.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}`}</td>
        <td>${o.paymentTerms === "cod" && o.orderType !== "sample" ? `COD R ${Number(o.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} — driver collects a sealed money bag; seal number recorded on the order.` : ""}</td>
      </tr>`;
    }).join("");
    win.document.write(`<!doctype html><html><head><title>Supreme Global Foods — Trip Sheet</title>
      <style>
        body { font-family: Arial, sans-serif; margin: 24px; color: #111; }
        h1 { font-size: 18px; margin-bottom: 4px; }
        .meta { font-size: 12px; color: #555; margin-bottom: 16px; }
        table { width: 100%; border-collapse: collapse; font-size: 12px; }
        th, td { border: 1px solid #ccc; padding: 6px 8px; text-align: left; vertical-align: top; }
        th { background: #f3f3f3; }
        .sign { margin-top: 24px; font-size: 12px; }
        .sign span { display: inline-block; width: 220px; border-bottom: 1px solid #111; margin-right: 24px; }
      </style></head><body>
      <h1>Supreme Global Foods — Driver Trip Sheet</h1>
      <div class="meta">Generated ${new Date().toLocaleString("en-ZA")} &middot; ${readyOrders.length} stop(s)</div>
      <table><thead><tr><th>#</th><th>Order</th><th>Customer</th><th>Address</th><th>Total</th><th>Notes</th></tr></thead>
      <tbody>${rows}</tbody></table>
      <div class="sign"><span></span>Driver signature &nbsp;&nbsp; <span></span>Time out</div>
      </body></html>`);
    win.document.close();
    win.focus();
    setTimeout(() => { try { win.print(); } catch {} }, 300);
  }

  /** Compress an image file to a JPEG dataURL (max 1024px on the long edge),
   *  attach it to the order and push the whole order to Firebase — the same
   *  cloud path the tRPC mutations use. */
  async function handlePhoto(file?: File | null) {
    const target = photoTargetRef.current;
    photoTargetRef.current = null;
    if (!file || !target) return;
    setPhotoBusyId(target.id);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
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
      // Upload to Firebase Storage when available; keep the dataUrl fallback.
      const photoUrl = await uploadOrderPhoto(target.id, "dispatch", dataUrl);
      // v2.13.6 — sgf_orders is LZ-compressed; raw localStorage reads throw on
      // the compressed blob, which killed every photo save with a generic error.
      const raw = getStorageItem("sgf_orders");
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == target.id);
      if (idx < 0) { alert("Could not find this order in the local store — try again in a moment."); return; }
      allOrders[idx] = { ...allOrders[idx], dispatchPhoto: photoUrl || dataUrl, updatedAt: new Date().toISOString() };
      setStorageItem("sgf_orders", JSON.stringify(allOrders));
      reloadFromStorage(["sgf_orders"]);
      try { await pushOrder(allOrders[idx]); } catch (e: any) { console.warn("[Dispatch] Firebase push:", e?.message); }
      try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } })); } catch {}
      try { await utils.order.list.invalidate(); } catch {}
    } catch (e: any) {
      console.warn("[Dispatch] photo upload:", e?.message);
      alert("Photo could not be saved — please try again.");
    } finally {
      setPhotoBusyId(null);
      if (photoFileRef.current) photoFileRef.current.value = "";
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem, 3vw, 2.5rem)", letterSpacing: "-0.03em" }}>Ready &amp; Dispatch</h1>
          <p className="text-[#8A8B8C] font-body text-sm mt-1">Generate invoices, notify customers and print the trip sheet</p>
        </div>
        <div className="flex gap-2 flex-wrap">
          <button type="button" onClick={printTripSheet} className="btn-secondary text-xs"><Truck className="w-3 h-3" /> Print Trip Sheet</button>
        </div>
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
            const typeLabel = { short: "Short delivery", damaged: "Damaged goods", refused: "Delivery refused", partial: "Partial delivery", other: "Other issue" }[ex.type] || "Issue";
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
                    onClick={() => handleResolveException(order, "re_deliver")}
                    className="btn-primary text-xs flex-shrink-0"
                    style={{ opacity: busy ? 0.6 : 1 }}
                  >
                    <RotateCcw className="w-3 h-3" />
                    {busy ? "Saving..." : "Re-deliver"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleResolveException(order, "delivered")}
                    className="btn-secondary text-xs flex-shrink-0"
                    style={{ opacity: busy ? 0.6 : 1 }}
                  >
                    <CheckCircle className="w-3 h-3" />
                    Mark Delivered
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleResolveException(order, "cancel")}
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
                      <button type="button" disabled={busy} onClick={() => handleReviewDoorReturn(order, d, "approve")} className="btn-primary text-xs flex-shrink-0" style={{ opacity: busy ? 0.6 : 1 }}>
                        <CheckCircle className="w-3 h-3" />
                        {busy ? "Saving..." : "Approve"}
                      </button>
                      <button type="button" disabled={busy} onClick={() => handleReviewDoorReturn(order, d, "reject")} className="btn-secondary text-xs flex-shrink-0" style={{ borderColor: "rgba(239,68,68,0.35)", color: "#EF4444", opacity: busy ? 0.6 : 1 }}>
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
                    onClick={() => handleConfirmAmendment(order)}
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
                    onClick={() => handleReviewShort(order, r.id)}
                    className="btn-secondary text-xs flex-shrink-0"
                    style={{ opacity: shortBusyId === order.id ? 0.6 : 1 }}
                  >
                    <CheckCircle className="w-3 h-3" />
                    {shortBusyId === order.id ? "Saving..." : "SOH corrected — mark reviewed"}
                  </button>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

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
            <div key={o.id}>
            <div className="flex items-center gap-3 px-4 py-3 flex-wrap" style={{ borderBottom: trailFor === o.id ? "none" : "1px solid #18191A" }}>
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
              <button
                type="button"
                onClick={() => setTrailFor(trailFor === o.id ? null : o.id)}
                className="text-[10px] font-body px-2 py-1 rounded-md flex-shrink-0"
                style={{ border: "1px solid #2A2B2C", color: "#8A8B8C" }}
                title="Order trail — full lifecycle"
              >
                <History className="w-3 h-3 inline mr-1" />{trailFor === o.id ? "Close" : "Trail"}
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
              </div>
            )}
            </div>
          );
        })}
      </div>

      <input ref={photoFileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => handlePhoto(e.target.files?.[0])} />
    </div>
  );
}
