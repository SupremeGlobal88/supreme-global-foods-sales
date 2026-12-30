import { useState, useRef, useEffect } from "react";
import { trpc } from "@/providers/trpc";
import { reloadFromStorage } from "@/lib/dataService";
import { pushOrder } from "@/lib/firebaseSync";
import { useAuth } from "@/hooks/useAuth";
import { Camera, CheckCircle, Pencil, Warehouse, X } from "lucide-react";
import SendInvoiceBox from "@/components/SendInvoiceBox";
import { openPhotoViewer } from "@/lib/photoViewer";

/**
 * COLLECT AT FACTORY (v2.14.7) — ready orders the customer collects at the
 * factory themselves. These orders never appear on the driver's trip sheet.
 * The office (or factory) records the collection here: the customer signs
 * (required) with an optional photo, and the order closes as delivered.
 */
export default function CollectAtFactorySection({ orders, getCustomer, invoiceFor }: any) {
  const utils = trpc.useUtils();
  const updateOrder = trpc.order.update.useMutation();
  const { user } = useAuth();
  const recordPay = trpc.invoice.recordPayment.useMutation();
  const [collectingFor, setCollectingFor] = useState<any | null>(null);
  const [justCollected, setJustCollected] = useState<any | null>(null);
  const [collectSigData, setCollectSigData] = useState<string | null>(null);
  const [collectPhoto, setCollectPhoto] = useState<string | null>(null);
  const [collectBusy, setCollectBusy] = useState(false);
  // v2.14.7 — COD collections: the office marks Cash or EFT. For Cash the
  // office confirms the amount received AND signs for the cash; the amount is
  // allocated to the customer's invoice immediately. For EFT the office
  // records the EFT reference (allocation happens later via bank import).
  const [payMethod, setPayMethod] = useState<"cash" | "eft">("cash");
  const [cashAmount, setCashAmount] = useState("");
  const [officeSigData, setOfficeSigData] = useState<string | null>(null);
  const [eftRef, setEftRef] = useState("");
  const collectSigRef = useRef<HTMLCanvasElement | null>(null);
  const officeSigRef = useRef<HTMLCanvasElement | null>(null);
  const collectPhotoRef = useRef<HTMLInputElement | null>(null);
  const collectSigDrawing = useRef(false);
  const collectSigDirty = useRef(false);
  const collectSigLast = useRef<{ x: number; y: number } | null>(null);
  const officeSigDrawing = useRef(false);
  const officeSigDirty = useRef(false);
  const officeSigLast = useRef<{ x: number; y: number } | null>(null);

  // Size the signature canvases when the modal opens
  useEffect(() => {
    if (!collectingFor) return;
    const canvas = collectSigRef.current;
    if (canvas) {
      canvas.width = Math.max(320, canvas.parentElement?.clientWidth || 600);
      canvas.height = 140;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.strokeStyle = "#111111";
        ctx.lineWidth = 2.5;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
      }
    }
    setCollectSigData(null);
    setCollectPhoto(null);
    collectSigDirty.current = false;
    collectSigDrawing.current = false;
    collectSigLast.current = null;
    setPayMethod("cash");
    setCashAmount(collectingFor && collectingFor.total ? String(Number(collectingFor.total).toFixed(2)) : "");
    setOfficeSigData(null);
    setEftRef("");
    officeSigDirty.current = false;
    officeSigDrawing.current = false;
    officeSigLast.current = null;
    const off = officeSigRef.current;
    if (off) {
      setTimeout(() => {
        const c = officeSigRef.current;
        if (!c) return;
        c.width = Math.max(320, c.parentElement?.clientWidth || 600);
        c.height = 120;
        const ctx = c.getContext("2d");
        if (ctx) {
          ctx.fillStyle = "#FFFFFF";
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.strokeStyle = "#111111";
          ctx.lineWidth = 2.5;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
        }
      }, 50);
    }
  }, [collectingFor]);

  function collectSigPos(e: any) {
    const canvas = collectSigRef.current!;
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  function collectSigStart(e: any) {
    collectSigDrawing.current = true;
    collectSigDirty.current = true;
    collectSigLast.current = collectSigPos(e);
    (e.target as Element).setPointerCapture?.(e.pointerId);
  }
  function collectSigMove(e: any) {
    if (!collectSigDrawing.current || !collectSigLast.current) return;
    const canvas = collectSigRef.current!;
    const ctx = canvas.getContext("2d")!;
    const pos = collectSigPos(e);
    ctx.beginPath();
    ctx.moveTo(collectSigLast.current.x, collectSigLast.current.y);
    ctx.lineTo(pos.x, pos.y);
    ctx.stroke();
    collectSigLast.current = pos;
  }
  function collectSigEnd() {
    collectSigDrawing.current = false;
    collectSigLast.current = null;
    const canvas = collectSigRef.current;
    if (canvas && collectSigDirty.current) setCollectSigData(canvas.toDataURL("image/png"));
  }
  function collectSigClear() {
    const canvas = collectSigRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    collectSigDirty.current = false;
    setCollectSigData(null);
  }
  function officeSigPos(e: any) {
    const canvas = officeSigRef.current!;
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  function officeSigStart(e: any) {
    officeSigDrawing.current = true;
    officeSigDirty.current = true;
    officeSigLast.current = officeSigPos(e);
    try { (e.target as Element).setPointerCapture?.(e.pointerId); } catch {}
  }
  function officeSigMove(e: any) {
    if (!officeSigDrawing.current || !officeSigLast.current) return;
    const canvas = officeSigRef.current!;
    const ctx = canvas.getContext("2d")!;
    const pos = officeSigPos(e);
    ctx.beginPath();
    ctx.moveTo(officeSigLast.current.x, officeSigLast.current.y);
    ctx.lineTo(pos.x, pos.y);
    ctx.stroke();
    officeSigLast.current = pos;
  }
  function officeSigEnd() {
    officeSigDrawing.current = false;
    officeSigLast.current = null;
    const canvas = officeSigRef.current;
    if (canvas && officeSigDirty.current) setOfficeSigData(canvas.toDataURL("image/png"));
  }
  function officeSigClear() {
    const canvas = officeSigRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    officeSigDirty.current = false;
    setOfficeSigData(null);
  }
  const isCod = !!collectingFor && (collectingFor.paymentTerms === "cod" || collectingFor.paymentTerms === "COD");
  const cashOk = Number(cashAmount) > 0 && !!officeSigData;
  const eftOk = eftRef.trim().length > 0;
  const paymentReady = !isCod || (payMethod === "cash" ? cashOk : eftOk);
  async function handleCollectPhoto(file: File | undefined) {
    if (!file || !collectingFor) return;
    setCollectBusy(true);
    try {
      const reader = new FileReader();
      const dataUrl = await new Promise<string>((res, rej) => {
        reader.onload = () => res(reader.result as string);
        reader.onerror = rej;
        reader.readAsDataURL(file);
      });
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = dataUrl; });
      const canvas = document.createElement("canvas");
      const maxDim = 800;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
      setCollectPhoto(canvas.toDataURL("image/jpeg", 0.75));
    } catch (e: any) {
      console.warn("[collect] photo:", e?.message);
      alert("Could not read that photo — try again.");
    } finally {
      setCollectBusy(false);
      if (collectPhotoRef.current) collectPhotoRef.current.value = "";
    }
  }
  async function confirmCollectAtFactory() {
    if (!collectingFor || !collectSigData) return;
    const isCodOrder = collectingFor.paymentTerms === "cod" || collectingFor.paymentTerms === "COD";
    if (isCodOrder && payMethod === "cash" && !cashOk) {
      alert("Please enter the cash amount received and have the office sign for the cash.");
      return;
    }
    if (isCodOrder && payMethod === "eft" && !eftOk) {
      alert("Please enter the EFT reference before confirming.");
      return;
    }
    setCollectBusy(true);
    let allocResult: any = null;
    let allocError: string | null = null;
    try {
      const now = new Date().toISOString();
      const payload: any = {
        collectionSignature: collectSigData,
        status: "delivered",
        deliveredAt: now,
        collectedAt: now,
        collectionNotes: "Customer collected at factory",
        // v2.14.6 — same items-wipe guard as the collect flag: without
        // items, order.update rebuilt the order with zero lines (R0.00).
        updatedAt: now,
      };
      if (Array.isArray(collectingFor.items) && collectingFor.items.length > 0) payload.items = collectingFor.items;
      if (collectPhoto) payload.collectionPhoto = collectPhoto;
      // v2.14.7 — COD payment marking on the order
      if (isCodOrder) {
        payload.codPaymentMethod = payMethod;
        if (payMethod === "cash") {
          payload.cashReceived = {
            amount: Number(cashAmount),
            receivedBy: user?.name || "office",
            receivedAt: now,
            officeSignature: officeSigData,
          };
        } else {
          payload.eftReference = eftRef.trim();
          payload.eftConfirmedBy = user?.name || "office";
          payload.eftConfirmedAt = now;
        }
      }
      await updateOrder.mutateAsync({ id: collectingFor.id, data: payload });
      // v2.14.7 — cash received at the factory is allocated to the customer's
      // invoice immediately (EFT is allocated later via the bank import).
      if (isCodOrder && payMethod === "cash") {
        const inv = invoiceFor(collectingFor.id);
        if (inv) {
          try {
            allocResult = await recordPay.mutateAsync({
              invoiceId: inv.id,
              amount: Number(cashAmount),
              paymentMethod: "cash",
              paymentDate: now,
              referenceNumber: `COLLECT ${collectingFor.orderNumber}`,
              notes: `Cash received at factory collection, confirmed and signed by ${user?.name || "office"}.`,
            });
            try { await utils.invoice.list.invalidate(); } catch {}
            try { await utils.collections.getDailyReport.invalidate(); } catch {}
            try { await utils.collections.getStats.invalidate(); } catch {}
          } catch (e: any) {
            allocError = e?.message || "allocation failed";
            console.warn("[collect] cash allocation:", allocError);
          }
        } else {
          allocError = "no-invoice";
        }
      }
      try { await pushOrder({ ...collectingFor, ...payload }); } catch (e: any) { console.warn("[collect] push:", e?.message); }
      try { await utils.order.list.invalidate(); } catch {}
      try { reloadFromStorage(["sgf_orders"]); } catch {}
      setJustCollected({ ...collectingFor, ...payload });
      setCollectingFor(null);
      setCollectSigData(null);
      setCollectPhoto(null);
      let msg = `Collection recorded for ${collectingFor.orderNumber || "order"}. The order is now marked collected.`;
      if (isCodOrder && payMethod === "cash") {
        msg = allocResult
          ? `Collection recorded for ${collectingFor.orderNumber}. Cash of R ${Number(cashAmount).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} received and allocated to invoice ${allocResult?.invoice?.invoiceNumber || ""} (marked paid/partial). Order is now collected.`
          : allocError === "no-invoice"
          ? `Collection recorded for ${collectingFor.orderNumber}. Cash of R ${Number(cashAmount).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} recorded on the order — no invoice found to allocate to yet. Order is now collected.`
          : `Collection recorded for ${collectingFor.orderNumber}. Cash received, but invoice allocation failed (${allocError}) — please allocate manually on the invoice. Order is now collected.`;
      } else if (isCodOrder && payMethod === "eft") {
        msg = `Collection recorded for ${collectingFor.orderNumber}. Marked as EFT (ref ${eftRef.trim()}). The order is now marked collected.`;
      }
      alert(msg);
    } catch (e: any) {
      console.warn("[collect] confirm:", e?.message);
      alert("Could not record the collection — please try again.");
    } finally {
      setCollectBusy(false);
    }
  }

  if ((!orders || orders.length === 0) && !justCollected) return null;
  return (
    <div style={{ borderTop: "1px solid #18191A" }}>
      {orders && orders.length > 0 && (
      <div className="px-4 py-3 flex items-center gap-2" style={{ backgroundColor: "rgba(99,102,241,0.05)" }}>
        <Warehouse className="w-4 h-4" style={{ color: "#A5B4FC" }} />
        <span className="text-xs font-body font-semibold" style={{ color: "#A5B4FC" }}>Collect at factory ({orders.length})</span>
        <span className="text-[10px] font-body ml-auto" style={{ color: "#5A5B5C" }}>Customer signs on collection</span>
      </div>
      )}
      {orders && orders.length > 0 && orders.map((o: any) => {
        const cust = getCustomer(o.customerId);
        const inv = invoiceFor(o.id);
        return (
          <div key={o.id} className="flex items-center gap-3 px-4 py-3 flex-wrap" style={{ borderBottom: "1px solid #18191A" }}>
            <Warehouse className="w-4 h-4 flex-shrink-0" style={{ color: "#A5B4FC" }} />
            <div className="min-w-0 flex-1">
              <div className="font-mono-data text-xs" style={{ color: "#A5B4FC" }}>{o.orderNumber}</div>
              <div className="text-xs text-[#E8E8E9] font-body">{cust?.name || o.customerName || "N/A"}</div>
              <div className="text-[10px] text-[#8A8B8C] font-body">
                {o.deliveryDate ? new Date(o.deliveryDate + "T00:00:00").toLocaleDateString("en-ZA") : "no date"} · R {Number(o.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} · {o.paymentTerms === "cod" ? "COD" : o.paymentTerms === "7days" ? "7 days" : "30 days"}
                {inv && <> · <span style={{ color: "#4ADE80" }}>{inv.invoiceNumber}</span></>}
                {!inv && <span className="ml-1" style={{ color: "#EF4444" }}>no invoice</span>}
              </div>
            </div>
            {o.collectionSignature ? (
              <span className="text-[10px] font-body flex-shrink-0" style={{ color: "#4ADE80" }}>
                <CheckCircle className="w-3 h-3 inline mr-1" />collected
                {o.codPaymentMethod === "cash" && o.cashReceived && <> · Cash R {Number(o.cashReceived.amount || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}</>}
                {o.codPaymentMethod === "eft" && <> · EFT</>}
                {o.collectedAt && <> {new Date(o.collectedAt).toLocaleDateString("en-ZA", { dateStyle: "short", timeStyle: "short" })}</>}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setCollectingFor(o)}
                className="text-[10px] font-body px-2 py-1 rounded-md flex-shrink-0 cursor-pointer"
                style={{ border: "1px solid rgba(99,102,241,0.4)", color: "#A5B4FC", backgroundColor: "rgba(99,102,241,0.08)" }}
                title="Record customer collecting this order — signature + optional photo"
              >
                <Pencil className="w-3 h-3 inline mr-1" />Record collection
              </button>
            )}
          </div>
        );
      })}

      {/* v2.14.1 — after the customer signs, offer to send their invoice for
          payment (WhatsApp / email / PDF). Shows even after the order leaves
          the collect list (it is now delivered). */}
      {justCollected && (
        <div className="mx-4 my-3 p-3 rounded-md" style={{ backgroundColor: "rgba(99,102,241,0.07)", border: "1px solid rgba(99,102,241,0.35)" }}>
          <div className="flex items-center justify-between mb-1">
            <span className="text-xs font-body font-semibold" style={{ color: "#A5B4FC" }}>
              Collected — {justCollected.orderNumber} · {getCustomer(justCollected.customerId)?.name || justCollected.customerName || "customer"}
            </span>
            <button type="button" onClick={() => setJustCollected(null)} className="cursor-pointer" style={{ color: "#5A5B5C" }} title="Dismiss">
              <X className="w-4 h-4" />
            </button>
          </div>
          <SendInvoiceBox order={justCollected} customer={getCustomer(justCollected.customerId)} />
        </div>
      )}

      {/* Signature pad for customer collect-at-factory confirmation */}
      {collectingFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="rounded-xl w-full max-w-md p-4" style={{ backgroundColor: "#101112", border: "1px solid #2A2B2C" }}>
            <div className="flex items-center justify-between mb-3">
              <div>
                <div className="font-mono-data text-xs" style={{ color: "#A5B4FC" }}>{collectingFor.orderNumber}</div>
                <div className="text-xs font-body" style={{ color: "#8A8B8C" }}>{getCustomer(collectingFor.customerId)?.name || collectingFor.customerName || ""} — collecting at factory</div>
              </div>
              <button type="button" onClick={() => setCollectingFor(null)} className="text-[#8A8B8C] cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="rounded-lg overflow-hidden" style={{ border: "2px solid #2A2B2C", touchAction: "none" }}>
              <canvas
                ref={collectSigRef}
                onPointerDown={collectSigStart}
                onPointerMove={collectSigMove}
                onPointerUp={collectSigEnd}
                onPointerLeave={collectSigEnd}
                style={{ display: "block", width: "100%", height: 140, cursor: "crosshair", touchAction: "none", backgroundColor: "#fff" }}
              />
            </div>
            <div className="flex items-center justify-between mt-1">
              <span className="text-[10px] font-body" style={{ color: "#8A8B8C" }}>Customer signs here</span>
              <button type="button" onClick={collectSigClear} className="text-[10px] font-body cursor-pointer" style={{ color: "#8A8B8C" }}>Clear</button>
            </div>
            {collectSigData && (
              <div className="mt-2 text-[10px] font-body" style={{ color: "#4ADE80" }}><CheckCircle className="w-3 h-3 inline mr-1" />Signature captured</div>
            )}
            <input ref={collectPhotoRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => handleCollectPhoto(e.target.files?.[0])} />
            {collectPhoto && (
              <div className="mt-3">
                <img src={collectPhoto} alt="Collection" onClick={() => openPhotoViewer(collectPhoto, "Collection photo")} className="rounded-md object-cover w-full cursor-pointer" style={{ maxHeight: 160, border: "1px solid #2A2B2C" }} title="Click to open full size" />
              </div>
            )}
            {/* v2.14.7 — COD payment marking: Cash (office confirms amount +
                signs, allocated to invoice immediately) or EFT (reference) */}
            {isCod && (
              <div className="mt-4 p-3 rounded-lg" style={{ border: "1px solid #2A2B2C", backgroundColor: "rgba(212,168,67,0.05)" }}>
                <div className="text-[10px] font-body font-semibold mb-2" style={{ color: "#D4A843" }}>COD — how did the customer pay?</div>
                <div className="flex gap-2 mb-3">
                  <button
                    type="button"
                    onClick={() => setPayMethod("cash")}
                    className="flex-1 text-xs font-body py-1.5 rounded-md cursor-pointer"
                    style={{ border: "1px solid", backgroundColor: payMethod === "cash" ? "#D4A843" : "transparent", color: payMethod === "cash" ? "#000" : "#8A8B8C", borderColor: payMethod === "cash" ? "#D4A843" : "#2A2B2C" }}
                  >
                    Cash
                  </button>
                  <button
                    type="button"
                    onClick={() => setPayMethod("eft")}
                    className="flex-1 text-xs font-body py-1.5 rounded-md cursor-pointer"
                    style={{ border: "1px solid", backgroundColor: payMethod === "eft" ? "#D4A843" : "transparent", color: payMethod === "eft" ? "#000" : "#8A8B8C", borderColor: payMethod === "eft" ? "#D4A843" : "#2A2B2C" }}
                  >
                    Customer pays EFT
                  </button>
                </div>
                {payMethod === "cash" ? (
                  <>
                    <label className="text-[10px] font-body block mb-1" style={{ color: "#8A8B8C" }}>Cash amount received (R)</label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={cashAmount}
                      onChange={(e) => setCashAmount(e.target.value)}
                      className="w-full text-sm font-mono-data rounded-md px-2 py-1.5 mb-3"
                      style={{ backgroundColor: "#0A0A0B", border: "1px solid #2A2B2C", color: "#E8E8E9" }}
                    />
                    <div className="text-[10px] font-body mb-1" style={{ color: "#8A8B8C" }}>Office signs here to confirm the cash was received</div>
                    <div className="rounded-lg overflow-hidden" style={{ border: "2px solid #2A2B2C", touchAction: "none" }}>
                      <canvas
                        ref={officeSigRef}
                        onPointerDown={officeSigStart}
                        onPointerMove={officeSigMove}
                        onPointerUp={officeSigEnd}
                        onPointerLeave={officeSigEnd}
                        style={{ display: "block", width: "100%", height: 120, cursor: "crosshair", touchAction: "none", backgroundColor: "#fff" }}
                      />
                    </div>
                    <div className="flex items-center justify-between mt-1">
                      <span className="text-[10px] font-body" style={{ color: officeSigData ? "#4ADE80" : "#8A8B8C" }}>{officeSigData ? "Office signature captured" : "Office signature required"}</span>
                      <button type="button" onClick={officeSigClear} className="text-[10px] font-body cursor-pointer" style={{ color: "#8A8B8C" }}>Clear</button>
                    </div>
                    <div className="mt-2 text-[10px] font-body" style={{ color: "#5A5B5C" }}>On confirm, this cash is allocated to the customer's invoice immediately.</div>
                  </>
                ) : (
                  <>
                    <label className="text-[10px] font-body block mb-1" style={{ color: "#8A8B8C" }}>EFT reference / proof</label>
                    <input
                      type="text"
                      value={eftRef}
                      onChange={(e) => setEftRef(e.target.value)}
                      placeholder="e.g. EFT-12345 or bank reference"
                      className="w-full text-sm font-mono-data rounded-md px-2 py-1.5"
                      style={{ backgroundColor: "#0A0A0B", border: "1px solid #2A2B2C", color: "#E8E8E9" }}
                    />
                    <div className="mt-2 text-[10px] font-body" style={{ color: "#5A5B5C" }}>Marked as EFT — allocated to the invoice later via the bank import.</div>
                  </>
                )}
              </div>
            )}
            <div className="flex gap-2 mt-4">
              <button
                type="button"
                disabled={collectBusy}
                onClick={() => collectPhotoRef.current?.click()}
                className="flex-1 text-xs font-body py-2 rounded-md cursor-pointer"
                style={{ border: "1px solid #2A2B2C", color: "#8A8B8C" }}
              >
                <Camera className="w-3 h-3 inline mr-1" />{collectPhoto ? "Change photo" : "Add photo (optional)"}
              </button>
              <button
                type="button"
                disabled={collectBusy || !collectSigData || !paymentReady}
                onClick={confirmCollectAtFactory}
                className="flex-1 text-xs font-body font-semibold py-2 rounded-md cursor-pointer"
                style={{ backgroundColor: collectSigData && paymentReady ? "#D4A843" : "#2A2B2C", color: collectSigData && paymentReady ? "#000" : "#5A5B5C" }}
              >
                {collectBusy ? "Saving…" : "Confirm collection"}
              </button>
            </div>
            {(!collectSigData || !paymentReady) && (
              <div className="mt-2 text-[10px] font-body text-center" style={{ color: "#8A8B8C" }}>
                {!collectSigData
                  ? "The customer must sign before collection can be confirmed."
                  : payMethod === "cash"
                  ? "Enter the cash amount and have the office sign to confirm."
                  : "Enter the EFT reference to confirm."}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
