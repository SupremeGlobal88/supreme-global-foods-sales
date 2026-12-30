import { useState, useRef, useEffect } from "react";
import { trpc } from "@/providers/trpc";
import { reloadFromStorage } from "@/lib/dataService";
import { pushOrder } from "@/lib/firebaseSync";
import { Camera, CheckCircle, Pencil, Warehouse, X } from "lucide-react";
import SendInvoiceBox from "@/components/SendInvoiceBox";
import { openPhotoViewer } from "@/lib/photoViewer";

/**
 * COLLECT AT FACTORY (v2.14.0) — ready orders the customer collects at the
 * factory themselves. These orders never appear on the driver's trip sheet.
 * The office (or factory) records the collection here: the customer signs
 * (required) with an optional photo, and the order closes as delivered.
 */
export default function CollectAtFactorySection({ orders, getCustomer, invoiceFor }: any) {
  const utils = trpc.useUtils();
  const updateOrder = trpc.order.update.useMutation();
  const [collectingFor, setCollectingFor] = useState<any | null>(null);
  const [justCollected, setJustCollected] = useState<any | null>(null);
  const [collectSigData, setCollectSigData] = useState<string | null>(null);
  const [collectPhoto, setCollectPhoto] = useState<string | null>(null);
  const [collectBusy, setCollectBusy] = useState(false);
  const collectSigRef = useRef<HTMLCanvasElement | null>(null);
  const collectPhotoRef = useRef<HTMLInputElement | null>(null);
  const collectSigDrawing = useRef(false);
  const collectSigDirty = useRef(false);
  const collectSigLast = useRef<{ x: number; y: number } | null>(null);

  // Size the signature canvas when the modal opens
  useEffect(() => {
    if (!collectingFor) return;
    const canvas = collectSigRef.current;
    if (!canvas) return;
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
    setCollectSigData(null);
    setCollectPhoto(null);
    collectSigDirty.current = false;
    collectSigDrawing.current = false;
    collectSigLast.current = null;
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
    setCollectBusy(true);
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
      await updateOrder.mutateAsync({ id: collectingFor.id, data: payload });
      try { await pushOrder({ ...collectingFor, ...payload }); } catch (e: any) { console.warn("[collect] push:", e?.message); }
      try { await utils.order.list.invalidate(); } catch {}
      try { reloadFromStorage(["sgf_orders"]); } catch {}
      setJustCollected({ ...collectingFor, ...payload });
      setCollectingFor(null);
      setCollectSigData(null);
      setCollectPhoto(null);
      alert(`Collection recorded for ${collectingFor.orderNumber || "order"}. The order is now marked delivered.`);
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
                disabled={collectBusy || !collectSigData}
                onClick={confirmCollectAtFactory}
                className="flex-1 text-xs font-body font-semibold py-2 rounded-md cursor-pointer"
                style={{ backgroundColor: collectSigData ? "#D4A843" : "#2A2B2C", color: collectSigData ? "#000" : "#5A5B5C" }}
              >
                {collectBusy ? "Saving…" : "Confirm collection"}
              </button>
            </div>
            {!collectSigData && (
              <div className="mt-2 text-[10px] font-body text-center" style={{ color: "#8A8B8C" }}>The customer must sign before collection can be confirmed.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
