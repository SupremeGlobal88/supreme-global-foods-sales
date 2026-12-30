import { useState, useRef, useEffect } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { reloadFromStorage } from "@/lib/dataService";
import { pushOrder } from "@/lib/firebaseSync";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";
import {
  FlaskConical, Camera, CheckCircle, PenLine, X, MapPin,
  LocateFixed, Package, UserCheck, AlertTriangle, Store, Handshake, Undo2,
} from "lucide-react";
import { recordReturn, reviewHolding } from "@/lib/factoryScenarios";

/**
 * SAMPLES — SEPARATE PROCESS (per Collin, 23 Dec 2026)
 * Samples do NOT go on the driver's trip sheet. The sales rep collects the
 * sample from the factory and drops it at the customer:
 *  - FACTORY COLLECTION: the rep SIGNS for the sample and takes a PHOTO of it
 *    at the factory — custody moves factory → rep. No customer signature.
 *  - No planned route, no trip sheet for samples.
 *  - CUSTOMER CHECK-IN (optional): the rep taps check-in at the customer's
 *    shop — GPS point + optional note are stored on the order as the trail.
 * Everything writes through the same cloud path (localStorage sgf_orders ->
 * pushOrder -> reloadFromStorage -> event -> invalidate).
 */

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

/** Touch/mouse signature pad (same pattern as the delivery view). */
function SignaturePad({ onChange, label }: { onChange: (dataUrl: string | null) => void; label: string }) {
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
        <span className="text-xs text-[#8A8B8C]">{label}</span>
        <button type="button" onClick={clear} className="text-xs text-[#8A8B8C] hover:text-white cursor-pointer">Clear</button>
      </div>
    </div>
  );
}

export default function SampleTrackingView() {
  const { user } = useAuth();
  const utils = trpc.useUtils();

  const [collectId, setCollectId] = useState<number | string | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [checkinId, setCheckinId] = useState<number | string | null>(null);
  const [checkinNote, setCheckinNote] = useState("");
  const [checkinBusy, setCheckinBusy] = useState(false);
  const [geoBusy, setGeoBusy] = useState(false);
  const [geoPoint, setGeoPoint] = useState<{ lat: number; lng: number; at: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // Q6 — returns & exchanges: returned goods go to the HOLDING AREA (never
  // straight back to sellable) until the office reviews them.
  const [retFor, setRetFor] = useState<any | null>(null);
  const [retQtys, setRetQtys] = useState<Record<number, string>>({});
  const [retReasons, setRetReasons] = useState<Record<number, string>>({});
  const [retBusy, setRetBusy] = useState(false);
  const [holdBusyId, setHoldBusyId] = useState<string | null>(null);

  const { data: orders } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });
  const { data: products } = trpc.stock.list.useQuery();

  const all = (orders || []) as any[];
  // Awaiting collection at the factory: sample orders the office has moved to Ready.
  const awaiting = all
    .filter((o: any) => o.orderType === "sample" && o.status === "ready")
    .sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  // With the rep: collected from the factory, not yet checked in at the customer.
  const withRep = all
    .filter((o: any) => o.orderType === "sample" && o.status === "sample_delivered" && !o.sampleCheckedInAt)
    .sort((a: any, b: any) => new Date(a.sampleCollectedAt || a.updatedAt).getTime() - new Date(b.sampleCollectedAt || b.updatedAt).getTime());
  // Recent trail: last 20 completed samples.
  const recent = all
    .filter((o: any) => o.orderType === "sample" && (o.status === "sample_delivered" || o.sampleCollectedAt))
    .sort((a: any, b: any) => new Date(b.sampleCollectedAt || b.updatedAt).getTime() - new Date(a.sampleCollectedAt || a.updatedAt).getTime())
    .slice(0, 20);
  // CUSTOMER COLLECTIONS — regular orders (not samples, not quotes) the
  // customer will collect at the factory themselves.
  // Ready orders can still be flagged; flagged ones show with the full
  // signature/photo collection flow. Collected ones show in the trail.
  const custReady = all
    .filter((o: any) => o.orderType !== "sample" && o.orderType !== "quote" && o.status === "ready" && o.collectionMethod !== "customer_collect")
    .sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const custFlagReady = all
    .filter((o: any) => o.orderType !== "sample" && o.orderType !== "quote" && o.status === "ready" && o.collectionMethod === "customer_collect")
    .sort((a: any, b: any) => new Date(a.collectionFlaggedAt || a.updatedAt).getTime() - new Date(b.collectionFlaggedAt || b.updatedAt).getTime());
  const recentCollections = all
    .filter((o: any) => o.collectionMethod === "customer_collect" && o.customerCollectionAt)
    .sort((a: any, b: any) => new Date(b.customerCollectionAt).getTime() - new Date(a.customerCollectionAt).getTime())
    .slice(0, 20);

  // Q6 — RETURNS & EXCHANGES: recently delivered/collected regular orders a
  // customer can bring goods back against, and the holding area for review.
  const RETURN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
  const returnableOrders = all
    .filter((o: any) => o.orderType !== "sample" && o.orderType !== "quote" && o.status === "delivered"
      && o.deliveredAt && (Date.now() - new Date(o.deliveredAt).getTime()) < RETURN_WINDOW_MS)
    .sort((a: any, b: any) => new Date(b.deliveredAt).getTime() - new Date(a.deliveredAt).getTime())
    .slice(0, 15);
  const recentReturns = all
    .filter((o: any) => (o.returns || []).length > 0)
    .sort((a: any, b: any) => {
      const ra = (a.returns || []).slice(-1)[0];
      const rb = (b.returns || []).slice(-1)[0];
      return new Date(rb?.at || 0).getTime() - new Date(ra?.at || 0).getTime();
    })
    .slice(0, 10);
  const holdingProducts = ((products || []) as any[]).filter((p: any) => Number(p.holdingQty) > 0);

  function getCustomer(order: any) {
    return (customers || []).find((c: any) => c.id == order.customerId);
  }

  function openReturn(order: any) {
    const q: Record<number, string> = {};
    const r: Record<number, string> = {};
    (order.items || []).forEach((it: any, i: number) => { q[i] = ""; r[i] = ""; });
    setRetQtys(q);
    setRetReasons(r);
    setRetFor(retFor === order.id ? null : order.id);
  }

  async function handleReturnSave(order: any) {
    const items = Object.entries(retQtys)
      .filter(([, v]) => v !== "" && Number(v) > 0)
      .map(([i, v]) => ({ itemIndex: Number(i), qty: Number(v), reason: (retReasons[Number(i)] || "").trim() }));
    if (items.length === 0) { alert("Enter a return quantity for at least one item."); return; }
    const summary = items.map((it) => {
      const src = (order.items || [])[it.itemIndex];
      return `• ${it.qty}${src?.unitLabel ? " " + src.unitLabel : ""} ${src?.productName || "item"}`;
    }).join("\n");
    if (!confirm(`Record this return on ${order.orderNumber}?\n\n${summary}\n\nGoods go to the HOLDING AREA (not sellable yet) and a credit note is issued automatically.`)) return;
    setRetBusy(true);
    const res = await recordReturn(order.id, items, user?.name || "office");
    setRetBusy(false);
    if (res.ok) {
      setRetFor(null);
      try { await utils.order.list.invalidate(); } catch {}
      try { await utils.stock.list.invalidate(); } catch {}
      try { await utils.invoice.list.invalidate(); } catch {}
    }
    alert(res.message);
  }

  async function handleHoldingReview(prod: any, action: "to_sellable" | "discard") {
    const units = Number(prod.holdingQty) || 0;
    if (units <= 0) return;
    const msg = action === "to_sellable"
      ? `Return ALL ${units} unit(s) of ${prod.name} to sellable stock?`
      : `Discard ALL ${units} unit(s) of ${prod.name} from holding? This cannot be undone.`;
    if (!confirm(msg)) return;
    setHoldBusyId(`${prod.id}:${action}`);
    const ok = await reviewHolding(prod.id, units, action, user?.name || "office");
    setHoldBusyId(null);
    if (ok) {
      try { await utils.stock.list.invalidate(); } catch {}
      try { await utils.stock.search.invalidate(); } catch {}
    } else {
      alert("Could not update the holding area — please try again.");
    }
  }

  function resetCollect() {
    setCollectId(null);
    setSignature(null);
    setPhoto(null);
  }

  async function handlePhoto(file: File | undefined) {
    if (!file) return;
    setPhotoBusy(true);
    try {
      setPhoto(await compressImage(file));
    } catch (e: any) {
      alert("Could not read that photo: " + (e?.message || "unknown error"));
    } finally {
      setPhotoBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  /** Rep signs + photographs the sample at the factory — custody factory → rep. */
  async function confirmCollection(order: any) {
    if (!signature) { alert("Please sign for the sample first — the rep takes custody at the factory."); return; }
    if (!photo) { alert("Please take a photo of the sample at the factory before confirming."); return; }
    if (!confirm(`Confirm ${order.orderNumber} collected from the factory?`)) return;
    setBusy(true);
    try {
      const raw = getStorageItem("sgf_orders"); // v2.15.5 — compressed storage wrapper (raw localStorage holds an LZ blob; JSON.parse threw and the collect button silently died)
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == order.id);
      if (idx < 0) { alert("Order not found — try again in a moment."); return; }
      const nowIso = new Date().toISOString();
      allOrders[idx] = {
        ...allOrders[idx],
        status: "sample_delivered",
        sampleCollectedAt: nowIso,
        sampleCollectedBy: user?.name || "",
        sampleCollectionSignature: signature,
        sampleCollectionPhoto: photo,
        updatedAt: nowIso,
      };
      setStorageItem("sgf_orders", JSON.stringify(allOrders));
      reloadFromStorage(["sgf_orders"]);
      try { await pushOrder(allOrders[idx]); } catch (e: any) { console.warn("[Samples] Firebase push:", e?.message); }
      try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } })); } catch {}
      try {
        await utils.order.list.invalidate();
        await utils.order.getStats.invalidate();
        await utils.salesRep.sampleReport.invalidate();
      } catch {}
      resetCollect();
    } finally {
      setBusy(false);
    }
  }

  /** Optional GPS check-in at the customer's shop (the sample trail). */
  function captureGeo() {
    if (!navigator.geolocation) { alert("GPS is not available on this device."); return; }
    setGeoBusy(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setGeoPoint({ lat: pos.coords.latitude, lng: pos.coords.longitude, at: new Date().toISOString() });
        setGeoBusy(false);
      },
      (err) => { setGeoBusy(false); alert("Could not get GPS: " + (err?.message || "unknown error")); },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  }

  async function confirmCheckIn(order: any) {
    setCheckinBusy(true);
    try {
      const raw = getStorageItem("sgf_orders"); // v2.15.5 — compressed storage wrapper (raw localStorage holds an LZ blob; JSON.parse threw and the collect button silently died)
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == order.id);
      if (idx < 0) { alert("Order not found — try again in a moment."); return; }
      const nowIso = new Date().toISOString();
      allOrders[idx] = {
        ...allOrders[idx],
        sampleCheckedInAt: nowIso,
        sampleCheckedInBy: user?.name || "",
        sampleCheckInGeo: geoPoint ? { lat: geoPoint.lat, lng: geoPoint.lng } : null,
        sampleCheckInNote: checkinNote || null,
        updatedAt: nowIso,
      };
      setStorageItem("sgf_orders", JSON.stringify(allOrders));
      reloadFromStorage(["sgf_orders"]);
      try { await pushOrder(allOrders[idx]); } catch (e: any) { console.warn("[Samples] Firebase push:", e?.message); }
      try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } })); } catch {}
      try { await utils.order.list.invalidate(); } catch {}
      setCheckinId(null);
      setCheckinNote("");
      setGeoPoint(null);
    } finally {
      setCheckinBusy(false);
    }
  }

  function itemsSummary(order: any) {
    return (order.items || [])
      .map((it: any) => `${it.quantity}${it.unitLabel ? ` ${it.unitLabel}` : ""} × ${it.productName || "?"}`)
      .join(", ");
  }

  // =====================================================================
  // CUSTOMER COLLECTIONS — orders the customer collects at the factory.
  // The office flags an order "Customer collects" once it is Ready. It then
  // appears here (never on the driver trip sheet): the customer signs, an
  // optional photo is taken, and the order is marked delivered with the
  // collection details recorded on the order.
  // =====================================================================
  const [collectReadyId, setCollectReadyId] = useState<any | null>(null);
  const [markingId, setMarkingId] = useState<any | null>(null);
  const custRef = useRef<HTMLInputElement>(null);
  const [custSig, setCustSig] = useState<string | null>(null);
  const [custPhoto, setCustPhoto] = useState<string | null>(null);
  const [custPhotoBusy, setCustPhotoBusy] = useState(false);
  const [custBusy, setCustBusy] = useState(false);
  const [custName, setCustName] = useState("");
  const [custVehicle, setCustVehicle] = useState("");
  const [custNote, setCustNote] = useState("");

  function resetCustCollect() {
    setCollectReadyId(null); setCustSig(null); setCustPhoto(null); setCustName(""); setCustVehicle(""); setCustNote("");
  }

  async function handleCustPhoto(file?: File | null) {
    if (!file) return;
    setCustPhotoBusy(true);
    try { setCustPhoto(await compressImage(file)); } catch { setCustPhoto(null); }
    finally { setCustPhotoBusy(false); if (custRef.current) custRef.current.value = ""; }
  }

  async function confirmCustomerCollection(order: any) {
    if (!custSig) { alert("Please ask the customer to sign for the order first."); return; }
    if (!confirm(`Confirm ${order.orderNumber} was collected by the customer? The order will be marked delivered.`)) return;
    setCustBusy(true);
    try {
      const raw = getStorageItem("sgf_orders"); // v2.15.5 — compressed storage wrapper (raw localStorage holds an LZ blob; JSON.parse threw and the collect button silently died)
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == order.id);
      if (idx < 0) { alert("Order not found — try again in a moment."); return; }
      const nowIso = new Date().toISOString();
      allOrders[idx] = {
        ...allOrders[idx],
        status: "delivered",
        deliveredAt: nowIso,
        deliveredBy: user?.name || "",
        collectionMethod: "customer_collect",
        collectedByName: custName.trim(),
        collectedByVehicle: custVehicle.trim(),
        collectionNote: custNote.trim(),
        customerCollectionSignature: custSig,
        customerCollectionPhoto: custPhoto,
        customerCollectionAt: nowIso,
        updatedAt: nowIso,
      };
      setStorageItem("sgf_orders", JSON.stringify(allOrders));
      reloadFromStorage(["sgf_orders"]);
      try { await pushOrder(allOrders[idx]); } catch (e: any) { console.warn("[Collections] Firebase push:", e?.message); }
      try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } })); } catch {}
      try { await utils.order.list.invalidate(); await utils.order.getStats.invalidate(); } catch {}
      resetCustCollect();
      alert("Collection recorded — the order is now marked delivered.");
    } finally {
      setCustBusy(false);
    }
  }

  async function markForCustomerCollection(order: any) {
    if (markingId) return;
    if (!confirm(`Mark ${order.orderNumber} for customer collection? It will appear under "Customer collections" here and stay off the driver's trip sheet.`)) return;
    setMarkingId(order.id);
    try {
      const raw = getStorageItem("sgf_orders"); // v2.15.5 — compressed storage wrapper (raw localStorage holds an LZ blob; JSON.parse threw and the collect button silently died)
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == order.id);
      if (idx < 0) { alert("Order not found — try again in a moment."); return; }
      allOrders[idx] = {
        ...allOrders[idx],
        collectionMethod: "customer_collect",
        collectionFlaggedAt: new Date().toISOString(),
        collectionFlaggedBy: user?.name || "",
        updatedAt: new Date().toISOString(),
      };
      setStorageItem("sgf_orders", JSON.stringify(allOrders));
      reloadFromStorage(["sgf_orders"]);
      try { await pushOrder(allOrders[idx]); } catch (e: any) { console.warn("[Collections] Firebase push:", e?.message); }
      try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } })); } catch {}
      try { await utils.order.list.invalidate(); } catch {}
    } finally {
      setMarkingId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display font-semibold text-white flex items-center gap-2" style={{ fontSize: "clamp(1.8rem, 3vw, 2.5rem)", letterSpacing: "-0.03em" }}>
          <FlaskConical className="w-7 h-7" style={{ color: "#D4A843" }} /> Samples
        </h1>
        <p className="text-[#8A8B8C] font-body text-sm mt-1">
          Samples are collected from the factory by the sales rep — no driver trip, no customer signature.
          {awaiting.length} awaiting collection · {withRep.length} with rep
        </p>
      </div>

      <div className="p-3 rounded-lg text-xs" style={{ backgroundColor: "rgba(212,168,67,0.06)", border: "1px solid rgba(212,168,67,0.25)", color: "#D4A843" }}>
        <AlertTriangle className="w-3 h-3 inline mr-1" />
        At the factory: the rep <strong>signs</strong> for the sample and <strong>takes a photo</strong> of it. The rep then drops it at the customer and can check in there (optional GPS). The office moves the sample through the normal queue first — it appears here once it is <strong>Ready</strong>.
      </div>

      {/* SECTION 1 — awaiting collection at the factory */}
      <div className="card-surface overflow-hidden">
        <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
          <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
            <Package className="w-4 h-4" style={{ color: "#D4A843" }} /> Awaiting collection at factory ({awaiting.length})
          </div>
        </div>
        {awaiting.length === 0 && (
          <div className="p-8 text-center">
            <CheckCircle className="w-8 h-8 mx-auto mb-2" style={{ color: "#4ADE80" }} />
            <div className="text-[#8A8B8C] font-body text-sm">No samples waiting at the factory right now.</div>
          </div>
        )}
        {awaiting.map((order: any) => {
          const customer = getCustomer(order);
          const isActive = collectId === order.id;
          return (
            <div key={order.id} className="px-4 py-3" style={{ borderBottom: "1px solid #18191A" }}>
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{order.orderNumber}</div>
                  <div className="font-body font-semibold text-white">{customer?.name || order.customerName || "N/A"}</div>
                  <div className="text-xs text-[#8A8B8C] font-body mt-0.5">{itemsSummary(order)}</div>
                  {order.deliveryDate && (
                    <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5">planned drop: {new Date(order.deliveryDate + "T00:00:00").toLocaleDateString("en-ZA")}</div>
                  )}
                </div>
                {!isActive ? (
                  <button type="button" onClick={() => { resetCollect(); setCollectId(order.id); }} className="btn-primary text-xs flex-shrink-0">
                    <PenLine className="w-3 h-3" /> Collect at Factory
                  </button>
                ) : (
                  <button type="button" onClick={resetCollect} className="btn-secondary text-xs flex-shrink-0"><X className="w-3 h-3" /> Close</button>
                )}
              </div>

              {isActive && (
                <div className="mt-4 space-y-4 p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B", border: "1px solid #222324" }}>
                  <div className="text-xs font-body" style={{ color: "#D4A843" }}>
                    Sign below to take custody of the sample, then photograph it at the factory. The customer never signs — this signature is the rep's factory collection record.
                  </div>
                  <div>
                    <label className="label-text block mb-1.5 flex items-center gap-1"><PenLine className="w-3 h-3" /> Rep Signature *</label>
                    <SignaturePad onChange={setSignature} label={`${user?.name || "Rep"} signs here (factory collection)`} />
                  </div>
                  <div>
                    <label className="label-text block mb-1.5 flex items-center gap-1"><Camera className="w-3 h-3" /> Photo of the sample at the factory *</label>
                    <div className="flex items-center gap-3 flex-wrap">
                      {photo ? (
                        <div className="relative">
                          <img src={photo} alt="Sample at factory" className="rounded-md object-cover" style={{ width: 96, height: 96, border: "1px solid #2A2B2C" }} />
                          <button
                            type="button"
                            onClick={() => setPhoto(null)}
                            className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer"
                            style={{ backgroundColor: "#EF4444", color: "#fff" }}
                            title="Retake"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={photoBusy}
                          onClick={() => fileRef.current?.click()}
                          className="rounded-md flex flex-col items-center justify-center cursor-pointer"
                          style={{ width: 96, height: 96, border: "2px dashed #2A2B2C", color: "#8A8B8C", opacity: photoBusy ? 0.5 : 1 }}
                        >
                          <Camera className="w-5 h-5" />
                          <span className="text-[10px] mt-1">{photoBusy ? "..." : "Take photo"}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => confirmCollection(order)}
                      className="btn-primary flex-1 justify-center"
                      style={(!signature || !photo || busy) ? { opacity: 0.5, cursor: "not-allowed" } : {}}
                    >
                      <CheckCircle className="w-4 h-4" />
                      {busy ? "Saving..." : "Confirm Collection — Sample Leaves Factory"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* SECTION 2 — customer collections */}
      <div className="card-surface overflow-hidden">
        <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
          <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
            <Store className="w-4 h-4" style={{ color: "#D4A843" }} /> Customer collections — they collect at the factory ({custReady.length + custFlagReady.length})
          </div>
          <div className="text-[10px] font-body mt-1 text-[#8A8B8C]">
            Orders the customer will collect themselves — never on the driver's trip sheet. Flag a Ready order below, then when the customer arrives they sign, you can take a photo, and the order is delivered.
          </div>
        </div>

        {custReady.length === 0 && custFlagReady.length === 0 && (
          <div className="p-8 text-center">
            <Store className="w-8 h-8 mx-auto mb-2" style={{ color: "#4ADE80" }} />
            <div className="text-[#8A8B8C] font-body text-sm">No customer collections right now.</div>
          </div>
        )}

        {custFlagReady.map((order: any) => {
          const customer = getCustomer(order);
          const isActive = collectReadyId === order.id;
          const busyThis = custBusy && isActive;
          return (
            <div key={order.id} className="px-4 py-3" style={{ borderBottom: "1px solid #18191A", borderLeft: "3px solid #D4A843", backgroundColor: "rgba(212,168,67,0.03)" }}>
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{order.orderNumber}</div>
                  <div className="font-body font-semibold text-white">{customer?.name || order.customerName || "N/A"}</div>
                  <div className="text-xs text-[#8A8B8C] font-body mt-0.5">{itemsSummary(order)}</div>
                  {order.collectionFlaggedAt && (
                    <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5">flagged {new Date(order.collectionFlaggedAt).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" })} by {order.collectionFlaggedBy || "—"}</div>
                  )}
                </div>
                {!isActive ? (
                  <button type="button" onClick={() => { resetCustCollect(); setCollectReadyId(order.id); }} className="btn-primary text-xs flex-shrink-0">
                    <Handshake className="w-3 h-3" /> Customer Collecting
                  </button>
                ) : (
                  <button type="button" onClick={resetCustCollect} className="btn-secondary text-xs flex-shrink-0"><X className="w-3 h-3" /> Close</button>
                )}
              </div>

              {isActive && (
                <div className="mt-4 space-y-4 p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B", border: "1px solid #222324" }}>
                  <div className="text-xs font-body" style={{ color: "#D4A843" }}>
                    The customer is collecting in person. Ask them to <strong>sign below</strong>, optionally take a photo, then confirm — the order is marked delivered and the collection is recorded.
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <div>
                      <label className="label-text block mb-1.5">Collected by (name, optional)</label>
                      <input value={custName} onChange={(e) => setCustName(e.target.value)} className="input-field" placeholder="e.g. Sipho from Roots" />
                    </div>
                    <div>
                      <label className="label-text block mb-1.5">Vehicle reg (optional)</label>
                      <input value={custVehicle} onChange={(e) => setCustVehicle(e.target.value)} className="input-field" placeholder="e.g. JHB 123 GP" />
                    </div>
                  </div>
                  <div>
                    <label className="label-text block mb-1.5 flex items-center gap-1"><PenLine className="w-3 h-3" /> Customer Signature *</label>
                    <SignaturePad onChange={setCustSig} label="Customer signs here (collection at factory)" />
                  </div>
                  <div>
                    <label className="label-text block mb-1.5 flex items-center gap-1"><Camera className="w-3 h-3" /> Photo at collection (optional)</label>
                    <div className="flex items-center gap-3 flex-wrap">
                      {custPhoto ? (
                        <div className="relative">
                          <img src={custPhoto} alt="Collection" className="rounded-md object-cover" style={{ width: 96, height: 96, border: "1px solid #2A2B2C" }} />
                          <button
                            type="button"
                            onClick={() => setCustPhoto(null)}
                            className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer"
                            style={{ backgroundColor: "#EF4444", color: "#fff" }}
                            title="Retake"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={custPhotoBusy}
                          onClick={() => custRef.current?.click()}
                          className="rounded-md flex flex-col items-center justify-center cursor-pointer"
                          style={{ width: 96, height: 96, border: "2px dashed #2A2B2C", color: "#8A8B8C", opacity: custPhotoBusy ? 0.5 : 1 }}
                        >
                          <Camera className="w-5 h-5" />
                          <span className="text-[10px] mt-1">{custPhotoBusy ? "..." : "Take photo"}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div>
                    <label className="label-text block mb-1.5">Note (optional)</label>
                    <textarea value={custNote} onChange={(e) => setCustNote(e.target.value)} className="input-field" rows={2} placeholder="e.g. Paid cash on collection / partial return..." />
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busyThis || !custSig}
                      onClick={() => confirmCustomerCollection(order)}
                      className="btn-primary flex-1 justify-center"
                      style={(!custSig || busyThis) ? { opacity: 0.5, cursor: "not-allowed" } : {}}
                    >
                      <CheckCircle className="w-4 h-4" />
                      {busyThis ? "Saving..." : "Confirm Collection — Order Delivered"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {custReady.map((order: any) => {
          const customer = getCustomer(order);
          const busyThis = markingId === order.id;
          return (
            <div key={order.id} className="flex items-center justify-between gap-3 px-4 py-3 flex-wrap" style={{ borderBottom: "1px solid #18191A" }}>
              <div className="min-w-0">
                <div className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{order.orderNumber}</div>
                <div className="text-[#E8E8E9] font-body text-xs mt-0.5">{customer?.name || order.customerName || "N/A"}</div>
                <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5">{itemsSummary(order)}</div>
              </div>
              <button
                type="button"
                disabled={busyThis}
                onClick={() => markForCustomerCollection(order)}
                className="btn-secondary text-xs flex-shrink-0"
                style={{ borderColor: "rgba(212,168,67,0.35)", color: "#D4A843", opacity: busyThis ? 0.6 : 1 }}
              >
                <Store className="w-3 h-3" />
                {busyThis ? "..." : "Customer collects"}
              </button>
            </div>
          );
        })}
      </div>

      {/* SECTION 3 — recent collections trail */}
      {recentCollections.length > 0 && (
        <div className="card-surface overflow-hidden">
          <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
            <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
              <Store className="w-4 h-4" style={{ color: "#4ADE80" }} /> Recent collections at factory
            </div>
          </div>
          {recentCollections.map((order: any) => {
            const customer = getCustomer(order);
            return (
              <div key={order.id} className="flex items-start justify-between gap-3 px-4 py-2.5 flex-wrap" style={{ borderBottom: "1px solid #18191A" }}>
                <div className="min-w-0">
                  <span className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{order.orderNumber}</span>
                  <span className="text-[#8A8B8C] font-body text-xs ml-2">{customer?.name || order.customerName || "N/A"}</span>
                  {(order.collectedByName || order.collectedByVehicle) && (
                    <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5">
                      {[order.collectedByName, order.collectedByVehicle].filter(Boolean).join(" · ")}
                    </div>
                  )}
                </div>
                <span className="text-[10px] text-[#8A8B8C] font-body flex-shrink-0 ml-2 text-right">
                  collected {order.customerCollectionAt ? new Date(order.customerCollectionAt).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : "—"}
                  <br />by {user?.name || "—"}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* Q6 — HOLDING AREA: returned goods awaiting office review */}
      {holdingProducts.length > 0 && (
        <div className="card-surface overflow-hidden" style={{ borderLeft: "4px solid #EF4444" }}>
          <div className="p-4" style={{ backgroundColor: "rgba(239,68,68,0.06)", borderBottom: "1px solid #18191A" }}>
            <div className="font-body font-semibold text-sm flex items-center gap-2" style={{ color: "#EF4444" }}>
              <AlertTriangle className="w-4 h-4" /> Holding area — returned goods NOT back in stock ({holdingProducts.length})
            </div>
            <div className="text-[10px] font-body mt-1" style={{ color: "#8A8B8C" }}>
              These units came back from a customer. Inspect them, then return to sellable stock or discard. They do not count as available stock until you do.
            </div>
          </div>
          {holdingProducts.map((prod: any) => (
            <div key={prod.id} className="px-4 py-3 flex items-center gap-3 flex-wrap" style={{ borderBottom: "1px solid #18191A" }}>
              <div className="min-w-0 flex-1">
                <div className="font-body font-semibold text-white text-sm truncate">{prod.name || "Unknown product"}</div>
                <div className="text-[10px] text-[#8A8B8C] font-mono-data">{Number(prod.holdingQty).toLocaleString("en-ZA")} unit(s) in holding · sellable: {Number(prod.quantity || 0).toLocaleString("en-ZA")}</div>
              </div>
              <button
                type="button"
                disabled={holdBusyId !== null}
                onClick={() => handleHoldingReview(prod, "to_sellable")}
                className="btn-primary text-xs flex-shrink-0"
                style={{ opacity: holdBusyId === `${prod.id}:to_sellable` ? 0.6 : 1 }}
              >
                <CheckCircle className="w-3 h-3" />
                {holdBusyId === `${prod.id}:to_sellable` ? "Saving..." : "Back to sellable"}
              </button>
              <button
                type="button"
                disabled={holdBusyId !== null}
                onClick={() => handleHoldingReview(prod, "discard")}
                className="btn-secondary text-xs flex-shrink-0"
                style={{ borderColor: "rgba(239,68,68,0.35)", color: "#EF4444", opacity: holdBusyId === `${prod.id}:discard` ? 0.6 : 1 }}
              >
                <X className="w-3 h-3" />
                {holdBusyId === `${prod.id}:discard` ? "Saving..." : "Discard"}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Q6 — RETURNS & EXCHANGES: record a return against a recent order */}
      {returnableOrders.length > 0 && (
        <div className="card-surface overflow-hidden">
          <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
            <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
              <Undo2 className="w-4 h-4" style={{ color: "#4ADE80" }} /> Returns &amp; exchanges — recent delivered orders ({returnableOrders.length})
            </div>
            <div className="text-[10px] font-body mt-1" style={{ color: "#8A8B8C" }}>
              Customer brought goods back? Record it against the order — goods go to the holding area and a credit note is issued automatically.
            </div>
          </div>
          {returnableOrders.map((order: any) => {
            const customer = getCustomer(order);
            const isActive = retFor === order.id;
            const lastReturn = (order.returns || []).slice(-1)[0];
            return (
              <div key={order.id} className="px-4 py-3" style={{ borderBottom: "1px solid #18191A" }}>
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{order.orderNumber}</div>
                    <div className="font-body font-semibold text-white">{customer?.name || order.customerName || "N/A"}</div>
                    <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5">
                      delivered {order.deliveredAt ? new Date(order.deliveredAt).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : "—"}
                      {lastReturn ? ` · last return ${new Date(lastReturn.at).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" })} (${lastReturn.creditNoteNumber || "no credit note"})` : ""}
                    </div>
                  </div>
                  {!isActive ? (
                    <button type="button" onClick={() => openReturn(order)} className="btn-secondary text-xs flex-shrink-0" style={{ borderColor: "rgba(74,222,128,0.3)", color: "#4ADE80" }}>
                      <Undo2 className="w-3 h-3" /> Record return
                    </button>
                  ) : (
                    <button type="button" onClick={() => setRetFor(null)} className="btn-secondary text-xs flex-shrink-0"><X className="w-3 h-3" /> Close</button>
                  )}
                </div>
                {isActive && (
                  <div className="mt-3 space-y-2 p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B", border: "1px solid #222324" }}>
                    {(order.items || []).map((it: any, i: number) => (
                      <div key={i} className="flex items-center gap-3 flex-wrap">
                        <span className="flex-1 min-w-0 text-xs font-body truncate" style={{ color: "#E8E8E9" }}>{it.productName || "Unknown"}</span>
                        <span className="text-[10px] font-mono-data text-[#8A8B8C] flex-shrink-0">delivered {it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""}</span>
                        <input
                          type="number"
                          min={0}
                          max={it.quantity}
                          value={retQtys[i] ?? ""}
                          onChange={(e) => setRetQtys((p) => ({ ...p, [i]: e.target.value }))}
                          placeholder="return qty"
                          className="input-field w-24 flex-shrink-0 text-right"
                          style={{ fontSize: "0.8rem", padding: "5px 8px" }}
                        />
                        <input
                          type="text"
                          value={retReasons[i] ?? ""}
                          onChange={(e) => setRetReasons((p) => ({ ...p, [i]: e.target.value }))}
                          placeholder="reason (e.g. damaged / wrong item)"
                          className="input-field flex-1 min-w-40"
                          style={{ fontSize: "0.8rem", padding: "5px 8px" }}
                        />
                      </div>
                    ))}
                    <div className="flex gap-2 pt-1">
                      <button type="button" disabled={retBusy} onClick={() => handleReturnSave(order)} className="btn-primary text-xs" style={{ opacity: retBusy ? 0.6 : 1 }}>
                        <CheckCircle className="w-3 h-3" />
                        {retBusy ? "Saving..." : "Record Return — goods to holding + credit note"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Q6 — recent returns trail */}
      {recentReturns.length > 0 && (
        <div className="card-surface overflow-hidden">
          <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
            <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
              <Undo2 className="w-4 h-4" style={{ color: "#8A8B8C" }} /> Recent returns
            </div>
          </div>
          {recentReturns.map((order: any) => {
            const customer = getCustomer(order);
            const lastReturn = (order.returns || []).slice(-1)[0];
            return (
              <div key={order.id} className="px-4 py-2.5" style={{ borderBottom: "1px solid #18191A" }}>
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <span className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{order.orderNumber}</span>
                    <span className="text-[#8A8B8C] font-body text-xs ml-2">{customer?.name || order.customerName || "N/A"}</span>
                    {(lastReturn?.items || []).map((rit: any, ri: number) => (
                      <div key={ri} className="text-[10px] text-[#8A8B8C] font-body mt-0.5">
                        ↩ {rit.qty}{rit.unitLabel ? ` ${rit.unitLabel}` : ""} {rit.productName} — {rit.reason}
                      </div>
                    ))}
                  </div>
                  <span className="text-[10px] text-[#8A8B8C] font-body flex-shrink-0 ml-2 text-right">
                    {lastReturn?.at ? new Date(lastReturn.at).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : "—"}
                    <br />credit note {lastReturn?.creditNoteNumber || "—"} by {lastReturn?.by || "—"}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {withRep.length > 0 && (
        <div className="card-surface overflow-hidden">
          <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
            <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
              <MapPin className="w-4 h-4" style={{ color: "#6366F1" }} /> With the rep — check in at customer ({withRep.length})
            </div>
          </div>
          {withRep.map((order: any) => {
            const customer = getCustomer(order);
            const isActive = checkinId === order.id;
            return (
              <div key={order.id} className="px-4 py-3" style={{ borderBottom: "1px solid #18191A" }}>
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{order.orderNumber}</div>
                    <div className="font-body font-semibold text-white">{customer?.name || order.customerName || "N/A"}</div>
                    <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5">
                      collected {order.sampleCollectedAt ? new Date(order.sampleCollectedAt).toLocaleString("en-ZA", { dateStyle: "medium", timeStyle: "short" }) : "—"} by {order.sampleCollectedBy || "—"}
                    </div>
                  </div>
                  {!isActive ? (
                    <button type="button" onClick={() => { setCheckinId(order.id); setCheckinNote(""); setGeoPoint(null); }} className="btn-secondary text-xs flex-shrink-0" style={{ borderColor: "rgba(99,102,241,0.3)", color: "#6366F1" }}>
                      <LocateFixed className="w-3 h-3" /> Check In at Customer
                    </button>
                  ) : (
                    <button type="button" onClick={() => setCheckinId(null)} className="btn-secondary text-xs flex-shrink-0"><X className="w-3 h-3" /> Close</button>
                  )}
                </div>

                {isActive && (
                  <div className="mt-4 space-y-3 p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B", border: "1px solid #222324" }}>
                    {!geoPoint ? (
                      <button
                        type="button"
                        disabled={geoBusy}
                        onClick={captureGeo}
                        className="btn-primary w-full justify-center text-sm"
                        style={{ backgroundColor: "#6366F1", opacity: geoBusy ? 0.6 : 1 }}
                      >
                        <LocateFixed className="w-4 h-4" />
                        {geoBusy ? "Getting GPS..." : "Capture GPS at Customer (optional)"}
                      </button>
                    ) : (
                      <div className="p-3 rounded-lg" style={{ backgroundColor: "rgba(99,102,241,0.06)", border: "1px solid rgba(99,102,241,0.3)" }}>
                        <div className="flex items-center gap-2 text-xs font-body" style={{ color: "#6366F1" }}>
                          <UserCheck className="w-4 h-4" /> GPS captured
                        </div>
                        <div className="text-[10px] text-[#8A8B8C] font-body mt-1">
                          {geoPoint.lat.toFixed(5)}, {geoPoint.lng.toFixed(5)} · {new Date(geoPoint.at).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}
                        </div>
                      </div>
                    )}
                    <div>
                      <label className="label-text block mb-1.5">Note (optional)</label>
                      <textarea value={checkinNote} onChange={(e) => setCheckinNote(e.target.value)} className="input-field" rows={2} placeholder="e.g. Left sample with Mary at the counter..." />
                    </div>
                    <div className="flex gap-2">
                      <button type="button" disabled={checkinBusy} onClick={() => confirmCheckIn(order)} className="btn-primary flex-1 justify-center">
                        <CheckCircle className="w-4 h-4" />
                        {checkinBusy ? "Saving..." : "Save Customer Check-In"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* SECTION 3 — recent trail */}
      {recent.length > 0 && (
        <div className="card-surface overflow-hidden">
          <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
            <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
              <FlaskConical className="w-4 h-4" style={{ color: "#D4A843" }} /> Recent sample trail
            </div>
          </div>
          {recent.map((order: any) => {
            const customer = getCustomer(order);
            return (
              <div key={order.id} className="flex items-center justify-between gap-3 px-4 py-2.5 flex-wrap" style={{ borderBottom: "1px solid #18191A" }}>
                <div className="min-w-0">
                  <span className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{order.orderNumber}</span>
                  <span className="text-[#8A8B8C] font-body text-xs ml-2">{customer?.name || order.customerName || "N/A"}</span>
                </div>
                <span className="text-[10px] text-[#8A8B8C] font-body flex-shrink-0 ml-2">
                  collected {order.sampleCollectedAt ? new Date(order.sampleCollectedAt).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : "—"} by {order.sampleCollectedBy || "—"}
                  {order.sampleCheckedInAt ? ` · checked in ${new Date(order.sampleCheckedInAt).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" })}` : " · not checked in yet"}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => handlePhoto(e.target.files?.[0])} />
      <input ref={custRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => handleCustPhoto(e.target.files?.[0])} />
    </div>
  );
}
