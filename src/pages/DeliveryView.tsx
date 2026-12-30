import { useState, useRef, useEffect } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { reloadFromStorage } from "@/lib/dataService";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";
import { pushOrder, uploadOrderPhoto } from "@/lib/firebaseSync";
import { recordDeliveryException, recordDoorReturn } from "@/lib/factoryScenarios";
import { collectStockReturn, returnGeoCheckIn } from "@/lib/returnWorkflow";
import { useNavigate } from "react-router-dom";
import { ArrowLeft, Camera, CheckCircle, FileText, MapPin, Package, PenLine, Phone, Truck, X, MessageCircle, LocateFixed, UserCheck, ClipboardList, RotateCcw } from "lucide-react";

/**
 * DELIVERY RUN — the driver's (or rep's) phone view.
 * Shows all orders in "ready" (and "delivering") status. The driver opens
 * each stop, captures the delivery/collection proof (photo + signature + GPS)
 * and the order moves to delivered. Door returns and delivery exceptions are
 * recorded from here too.
 * v2.16.0 — STOCK RETURNS: returns activated by the office against an
 * invoice appear here as extra stops on the run for the assigned rep/driver
 * (GPS check-in → items & quantities → replacement/credit → both signatures →
 * photo → goods go to holding, credit note issued).
 */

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
        const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
        URL.revokeObjectURL(url);
        resolve(dataUrl);
      } catch (e) { URL.revokeObjectURL(url); reject(e); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("image load failed")); };
  });
}

function SignaturePad({ onChange }: { onChange: (dataUrl: string | null) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const hasInkRef = useRef(false);
  const [inked, setInked] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#101113";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#E8E8E9";
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
  }, []);

  function pos(e: any) {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const touch = e.touches?.[0] || e.changedTouches?.[0];
    const cx = touch ? touch.clientX : e.clientX;
    const cy = touch ? touch.clientY : e.clientY;
    return { x: cx - rect.left, y: cy - rect.top };
  }

  function start(e: any) {
    drawingRef.current = true;
    hasInkRef.current = true;
    setInked(true);
    const ctx = canvasRef.current!.getContext("2d")!;
    const p = pos(e);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    e.preventDefault();
  }
  function move(e: any) {
    if (!drawingRef.current) return;
    const ctx = canvasRef.current!.getContext("2d")!;
    const p = pos(e);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    e.preventDefault();
  }
  function end() {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    const canvas = canvasRef.current!;
    onChange(hasInkRef.current ? canvas.toDataURL("image/png") : null);
  }
  function clear() {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#101113";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    hasInkRef.current = false;
    setInked(false);
    onChange(null);
  }

  return (
    <div>
      <canvas
        ref={canvasRef}
        width={360}
        height={120}
        className="w-full rounded-lg"
        style={{ border: "1px solid #2A2B2C", touchAction: "none", cursor: "crosshair", maxWidth: 360 }}
        onMouseDown={start} onMouseMove={move} onMouseUp={end} onMouseLeave={end}
        onTouchStart={start} onTouchMove={move} onTouchEnd={end}
      />
      <div className="flex items-center justify-between mt-1">
        <span className="text-[10px] font-body" style={{ color: inked ? "#34D399" : "#8A8B8C" }}>
          {inked ? "Signature captured" : "Sign here"}
        </span>
        <button type="button" onClick={clear} className="text-[10px] font-body underline" style={{ color: "#8A8B8C" }}>Clear</button>
      </div>
    </div>
  );
}

export default function DeliveryView() {
  const navigate = useNavigate();
  const utils = trpc.useUtils();
  const { user } = useAuth();
  const { data: orders } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 8000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });
  const { data: invoices } = trpc.invoice.list.useQuery();
  const { data: stockItems } = trpc.stock.list.useQuery(undefined, { refetchInterval: 30000 });
  const { data: samples } = trpc.sample.list.useQuery(undefined, { refetchInterval: 30000 });
  const { data: assignments } = trpc.driverAssignment.listMine.useQuery(undefined, { refetchInterval: 15000 });

  const all = (orders || []) as any[];
  const [expandedId, setExpandedId] = useState<any | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const [doorReturnOpen, setDoorReturnOpen] = useState<any | null>(null);
  const [exceptionOpen, setExceptionOpen] = useState<any | null>(null);
  const [exceptionReason, setExceptionReason] = useState("");
  const [exceptionNotes, setExceptionNotes] = useState("");
  const [busyId, setBusyId] = useState<any | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const [deliveredFilter, setDeliveredFilter] = useState("");
  const [deliveredTodayOpen, setDeliveredTodayOpen] = useState(false);
  const [geoPoint, setGeoPoint] = useState<{ lat: number; lng: number } | null>(null);
  const [geoBusy, setGeoBusy] = useState(false);
  // v2.16.0 — returns activated by the office for this driver/rep appear as
  // stops on the run. (Names sr-prefixed to avoid clashing with the older
  // door-return state.)
  const [srWork, setSrWork] = useState<any | null>(null);
  const [srBusy, setSrBusy] = useState(false);
  const [srGeo, setSrGeo] = useState<{ lat: number; lng: number } | null>(null);
  const [srGeoBusy, setSrGeoBusy] = useState(false);
  const [srQtys, setSrQtys] = useState<Record<number, string>>({});
  const [srResolutions, setSrResolutions] = useState<Record<number, string>>({});
  const [srCustSig, setSrCustSig] = useState<string | null>(null);
  const [srRepSig, setSrRepSig] = useState<string | null>(null);
  const [srPhotos, setSrPhotos] = useState<string[]>([]);
  const srPhotoRef = useRef<HTMLInputElement>(null);

  // Driver sees only their assigned orders once assignments exist; reps and
  // everyone else see everything ready. If assignments exist but none match
  // this user, fall back to all ready orders so the run is never empty.
  const myAssignments = (assignments || []).filter((a: any) => a.driverId == user?.id);
  const hasAssignments = myAssignments.length > 0;
  const assignedOrderIds = new Set(myAssignments.map((a: any) => a.orderId));
  const baseQueue = all
    .filter((o: any) => o.orderType !== "quote" && o.orderType !== "sample" && o.collectionMethod !== "customer_collect" && (o.status === "ready" || o.status === "delivering"))
    .sort((a: any, b: any) => {
      const da = a.deliveryDate ? new Date(a.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      const db = b.deliveryDate ? new Date(b.deliveryDate + "T00:00:00").getTime() : Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });
  const readyOrders = user?.role === "driver" && hasAssignments
    ? baseQueue.filter((o: any) => assignedOrderIds.has(o.id))
    : baseQueue;
  const deliveredToday = all
    .filter((o: any) => o.status === "delivered" && isToday(o.deliveredAt || o.updatedAt))
    .sort((a: any, b: any) => new Date(b.deliveredAt || b.updatedAt).getTime() - new Date(a.deliveredAt || a.updatedAt).getTime());

  function isToday(iso: string) {
    if (!iso) return false;
    const d = new Date(iso);
    const now = new Date();
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  }

  function getCustomer(order: any) {
    return (customers || []).find((c: any) => c.id == order.customerId);
  }

  // v2.16.0 — returns activated by the office for this person's run.
  const myReturns = all
    .filter((o: any) => {
      const sr = o.stockReturn;
      if (!sr) return false;
      if (sr.status !== "awaiting_collection" && sr.status !== "checked_in") return false;
      return sr.assignedTo === "both" || sr.assignedTo === (user?.role === "driver" ? "driver" : "rep");
    })
    .map((o: any) => o.stockReturn);

  function openReturn(sr: any) {
    const q: Record<number, string> = {};
    const r: Record<number, string> = {};
    const src = all.find((o: any) => o.id == sr.orderId);
    (src?.items || []).forEach((_: any, i: number) => { q[i] = ""; r[i] = "credit"; });
    setSrQtys(q); setSrResolutions(r);
    setSrCustSig(null); setSrRepSig(null); setSrPhotos([]); setSrGeo(null);
    setSrWork(sr);
  }

  async function handleSrPhoto(file?: File | null) {
    if (!file) return;
    try {
      const dataUrl = await compressImage(file);
      setSrPhotos((p) => [...p, dataUrl]);
    } catch {
      alert("Could not read that photo.");
    } finally {
      if (srPhotoRef.current) srPhotoRef.current.value = "";
    }
  }

  function captureSrGeo() {
    if (!navigator.geolocation) { alert("GPS is not available on this device."); return; }
    setSrGeoBusy(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setSrGeo({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        setSrGeoBusy(false);
      },
      (err) => { setSrGeoBusy(false); alert("Could not get GPS: " + (err?.message || "unknown error")); },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  }

  async function submitReturn() {
    if (!srWork) return;
    const src = all.find((o: any) => o.id == srWork.orderId);
    if (!src) { alert("Order not found — sync and try again."); return; }
    const items = Object.entries(srQtys)
      .filter(([, v]) => v !== "" && Number(v) > 0)
      .map(([i, v]) => ({
        itemIndex: Number(i),
        productId: (src.items || [])[Number(i)]?.productId,
        productName: (src.items || [])[Number(i)]?.productName,
        qty: Number(v),
        unitLabel: (src.items || [])[Number(i)]?.unitLabel,
        reason: "stock return",
        resolution: (srResolutions[Number(i)] === "replacement" ? "replacement" : "credit") as "replacement" | "credit",
      }));
    if (!items.length) { alert("Enter a return quantity for at least one item."); return; }
    setSrBusy(true);
    try {
      if (srGeo) await returnGeoCheckIn(srWork, srGeo).catch(() => {});
      const resolutions = new Set(items.map((i) => i.resolution));
      const res = await collectStockReturn({
        sr: srWork, items,
        resolution: resolutions.size > 1 ? "mixed" : items[0].resolution,
        customerSignature: srCustSig || "", repSignature: srRepSig || "",
        photos: srPhotos, by: user?.name || "driver",
      });
      alert(res.message);
      if (res.ok) {
        setSrWork(null);
        try { await utils.order.list.invalidate(); } catch {}
        try { await utils.stock.list.invalidate(); } catch {}
      }
    } finally {
      setSrBusy(false);
    }
  }

  function captureGeo() {
    if (!navigator.geolocation) { alert("GPS is not available on this device."); return; }
    setGeoBusy(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => { setGeoPoint({ lat: pos.coords.latitude, lng: pos.coords.longitude }); setGeoBusy(false); },
      (err) => { setGeoBusy(false); alert("Could not get GPS: " + (err?.message || "unknown error")); },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  }

  async function handlePhoto(file?: File | null) {
    if (!file) return;
    try {
      const dataUrl = await compressImage(file);
      setPhoto(dataUrl);
    } catch {
      alert("Could not read that photo.");
    } finally {
      if (photoInputRef.current) photoInputRef.current.value = "";
    }
  }

  async function confirmDelivery(order: any) {
    if (!signature) { alert("Customer signature is required before confirming delivery."); return; }
    if (!photo) { alert("A delivery photo is required before confirming delivery."); return; }
    if (!geoPoint) { alert("Capture the delivery GPS location first (Check In button)."); return; }
    setBusyId(order.id);
    try {
      const inv = (invoices || []).find((i: any) => i.orderId == order.id && i.status !== "cancelled");
      const proofPhotos = [...(order.deliveryPhotos || []), photo];
      const payload: any = {
        status: "delivered",
        deliveryPhotos: proofPhotos,
        deliverySignature: signature,
        deliveryGeo: geoPoint,
        deliveredAt: new Date().toISOString(),
        deliveredBy: user?.name || "driver",
        updatedAt: new Date().toISOString(),
      };
      await trpc.order.update.mutate(payload as never);
      try { await pushOrder({ ...order, ...payload }); } catch (e: any) { console.warn("[delivery] push:", e?.message); }
      try { await uploadOrderPhoto(order.id, photo); } catch {}
      try { await utils.order.list.invalidate(); } catch {}
      try { await utils.invoice.list.invalidate(); } catch {}
      setExpandedId(null); setSignature(null); setPhoto(null); setGeoPoint(null);
      alert(`Delivered. ${inv ? "Invoice " + (inv.invoiceNumber || inv.id) + " is ready to send." : "No invoice on this order yet."}`);
    } catch (e: any) {
      console.warn("[delivery]:", e?.message);
      alert("Could not confirm delivery — please try again.");
    } finally {
      setBusyId(null);
    }
  }

  async function submitDoorReturn(order: any) {
    const items = Object.entries(retQtys)
      .filter(([, v]) => v !== "" && Number(v) > 0)
      .map(([i, v]) => ({ itemIndex: Number(i), qty: Number(v), reason: retReasons[Number(i)] || "door return" }));
    if (!items.length) { alert("Enter a return quantity for at least one item."); return; }
    setBusyId(order.id);
    try {
      const res = await recordDoorReturn({
        orderId: order.id,
        items,
        customerSignature: retCustSig || "",
        repSignature: retRepSig || "",
        photo: retPhoto,
        reason: "Customer refused at delivery — goods back to holding",
        by: user?.name || "driver",
      });
      alert(res.message);
      if (res.ok) {
        setDoorReturnOpen(null); setRetQtys({}); setRetReasons({}); setRetCustSig(null); setRetRepSig(null); setRetPhoto(null);
        try { await utils.order.list.invalidate(); } catch {}
        try { await utils.stock.list.invalidate(); } catch {}
      }
    } catch (e: any) {
      alert("Could not record the door return — please try again.");
    } finally {
      setBusyId(null);
    }
  }

  async function submitException(order: any) {
    if (!exceptionReason) { alert("Select a reason for the exception."); return; }
    setBusyId(order.id);
    try {
      const res = await recordDeliveryException({
        orderId: order.id,
        reason: exceptionReason,
        notes: exceptionNotes || undefined,
        by: user?.name || "driver",
      });
      alert(res.message);
      if (res.ok) {
        setExceptionOpen(null); setExceptionReason(""); setExceptionNotes("");
        try { await utils.order.list.invalidate(); } catch {}
      }
    } catch (e: any) {
      alert("Could not record the exception — please try again.");
    } finally {
      setBusyId(null);
    }
  }

  // Door-return form state (separate from delivery proof state)
  const [retQtys, setRetQtys] = useState<Record<number, string>>({});
  const [retReasons, setRetReasons] = useState<Record<number, string>>({});
  const [retCustSig, setRetCustSig] = useState<string | null>(null);
  const [retRepSig, setRetRepSig] = useState<string | null>(null);
  const [retPhoto, setRetPhoto] = useState<string | null>(null);

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => navigate(-1)} className="btn-secondary text-xs"><ArrowLeft className="w-3 h-3" /> Back</button>
        <div>
          <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.6rem, 3vw, 2.2rem)", letterSpacing: "-0.03em" }}>Delivery Run</h1>
          <p className="text-[#8A8B8C] font-body text-xs">{readyOrders.length} stop{readyOrders.length === 1 ? "" : "s"} on the run{myReturns.length > 0 ? ` · ${myReturns.length} return${myReturns.length === 1 ? "" : "s"} to collect` : ""}</p>
        </div>
      </div>

      {readyOrders.length === 0 && myReturns.length === 0 && (
        <div className="card-surface p-6 text-center">
          <Truck className="w-8 h-8 mx-auto mb-2" style={{ color: "#8A8B8C" }} />
          <div className="font-body text-sm text-[#E8E8E9]">No stops on the run right now.</div>
          <div className="text-[11px] font-body mt-1" style={{ color: "#8A8B8C" }}>Orders appear here once the office moves them to Ready.</div>
        </div>
      )}

      {readyOrders.map((order: any, stopIndex: number) => {
        const customer = getCustomer(order);
        const isSample = order.orderType === "sample";
        const isCod = order.paymentTerms === "cod";
        const expanded = expandedId === order.id;
        const inv = (invoices || []).find((i: any) => i.orderId == order.id && i.status !== "cancelled");
        return (
          <div key={order.id} className="card-surface overflow-hidden">
            <button type="button" onClick={() => setExpandedId(expanded ? null : order.id)} className="w-full text-left p-4">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[10px] font-mono-data px-2 py-0.5 rounded" style={{ backgroundColor: "#D4A84322", color: "#D4A843" }}>STOP {stopIndex + 1}</span>
                    <span className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{order.orderNumber}</span>
                    {isSample && <span className="text-[10px] font-mono-data px-2 py-0.5 rounded" style={{ backgroundColor: "#6366F122", color: "#A5B4FC" }}>SAMPLE</span>}
                    {isCod && <span className="text-[10px] font-mono-data px-2 py-0.5 rounded" style={{ backgroundColor: "#EF444422", color: "#FCA5A5" }}>COD</span>}
                    <span className="text-[10px] font-mono-data px-2 py-0.5 rounded" style={{ backgroundColor: "#1C1D1E", color: "#8A8B8C" }}>{order.status.toUpperCase()}</span>
                  </div>
                  <div className="text-sm text-white font-body mt-1">{customer?.name || order.customerName || "N/A"}</div>
                  <div className="text-[11px] text-[#8A8B8C] font-body">{customer?.address || order.deliveryAddress || ""}</div>
                  <div className="text-[11px] text-[#8A8B8C] font-body mt-1">
                    {order.items?.length || 0} item{order.items?.length === 1 ? "" : "s"} · {order.total ? `R ${Number(order.total).toFixed(2)}` : "—"}
                    {order.deliveryDate ? ` · ${order.deliveryDate}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  {customer?.phone && (
                    <a href={`tel:${customer.phone}`} className="btn-secondary text-xs"><Phone className="w-3 h-3" /> Call</a>
                  )}
                  {customer?.whatsapp && (
                    <a href={`https://wa.me/${String(customer.whatsapp).replace(/[^0-9]/g, "")}`} target="_blank" rel="noreferrer" className="btn-secondary text-xs"><MessageCircle className="w-3 h-3" /> WhatsApp</a>
                  )}
                  {expanded ? <X className="w-4 h-4" style={{ color: "#8A8B8C" }} /> : <Package className="w-4 h-4" style={{ color: "#8A8B8C" }} />}
                </div>
              </div>
            </button>

            {expanded && (
              <div className="px-4 pb-4 space-y-3" style={{ borderTop: "1px solid #18191A" }}>
                <div className="pt-3 space-y-2">
                  {(order.items || []).map((it: any, i: number) => (
                    <div key={i} className="flex items-center justify-between gap-2 text-xs font-body" style={{ color: "#E8E8E9" }}>
                      <span className="truncate">{it.productName}</span>
                      <span className="font-mono-data text-[#8A8B8C]">{it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""} · R {(Number(it.unitPrice || it.price || 0) * Number(it.quantity)).toFixed(2)}</span>
                    </div>
                  ))}
                </div>

                {!geoPoint ? (
                  <button type="button" disabled={geoBusy} onClick={captureGeo} className="btn-primary w-full justify-center text-xs" style={{ backgroundColor: "#6366F1", opacity: geoBusy ? 0.6 : 1 }}>
                    <LocateFixed className="w-3 h-3" /> {geoBusy ? "Getting GPS..." : "Check In (GPS)"}
                  </button>
                ) : (
                  <div className="p-2 rounded-lg flex items-center gap-2 text-[10px] font-body" style={{ backgroundColor: "rgba(99,102,241,0.08)", color: "#6366F1" }}>
                    <UserCheck className="w-3 h-3" /> Checked in at {geoPoint.lat.toFixed(5)}, {geoPoint.lng.toFixed(5)}
                  </div>
                )}

                <div>
                  <label className="label-text block mb-1 flex items-center gap-1"><Camera className="w-3 h-3" /> Delivery photo *</label>
                  <div className="flex items-center gap-3">
                    {photo && (
                      <div className="relative">
                        <img src={photo} alt="delivery" style={{ width: 88, height: 88, objectFit: "cover", borderRadius: 6, border: "1px solid #2A2B2C" }} />
                        <button type="button" onClick={() => setPhoto(null)}
                          className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer"
                          style={{ backgroundColor: "#EF4444", color: "#fff" }}>
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                    <button type="button" onClick={() => photoInputRef.current?.click()}
                      className="rounded-md flex flex-col items-center justify-center cursor-pointer"
                      style={{ width: 88, height: 88, border: "2px dashed #2A2B2C", color: "#8A8B8C" }}>
                      <Camera className="w-4 h-4" />
                      <span className="text-[9px] mt-1">Add photo</span>
                    </button>
                  </div>
                </div>

                <div>
                  <label className="label-text block mb-1 flex items-center gap-1"><PenLine className="w-3 h-3" /> Customer signature *</label>
                  <SignaturePad onChange={setSignature} />
                </div>

                <button type="button" disabled={busyId === order.id} onClick={() => confirmDelivery(order)} className="btn-primary w-full justify-center" style={busyId === order.id ? { opacity: 0.6 } : {}}>
                  <CheckCircle className="w-4 h-4" /> {busyId === order.id ? "Confirming..." : "Confirm Delivery"}
                </button>

                <div className="flex gap-2 flex-wrap pt-1" style={{ borderTop: "1px dashed #1C1D1E" }}>
                  <button type="button" className="btn-secondary text-xs" onClick={() => setDoorReturnOpen(doorReturnOpen?.id === order.id ? null : order)}>
                    <RotateCcw className="w-3 h-3" /> Door return
                  </button>
                  <button type="button" className="btn-secondary text-xs" onClick={() => setExceptionOpen(exceptionOpen?.id === order.id ? null : order)}>
                    <AlertTri className="w-3 h-3" /> Delivery exception
                  </button>
                  {inv && (
                    <span className="text-[10px] font-mono-data self-center" style={{ color: "#8A8B8C" }}>Invoice {inv.invoiceNumber || inv.id}</span>
                  )}
                </div>

                {doorReturnOpen?.id === order.id && (
                  <div className="p-3 rounded-lg space-y-3" style={{ backgroundColor: "#0A0A0B", border: "1px solid #1C1D1E" }}>
                    <div className="text-[11px] font-body font-semibold" style={{ color: "#D4A843" }}>Door return — goods come back, credit note issued, nothing delivered</div>
                    <div className="space-y-2">
                      {(order.items || []).map((it: any, i: number) => (
                        <div key={i} className="flex items-center gap-2 flex-wrap p-2 rounded" style={{ backgroundColor: "#101113", border: "1px solid #1C1D1E" }}>
                          <span className="flex-1 min-w-0 text-xs font-body truncate" style={{ color: "#E8E8E9" }}>{it.productName}</span>
                          <span className="text-[10px] font-mono-data text-[#8A8B8C]">{it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""}</span>
                          <input type="number" min={0} max={it.quantity} placeholder="return qty"
                            value={retQtys[i] ?? ""}
                            onChange={(e) => setRetQtys((p) => ({ ...p, [i]: e.target.value }))}
                            className="input-field w-24 text-right" style={{ fontSize: "0.8rem", padding: "5px 8px" }} />
                          <input type="text" placeholder="reason (optional)"
                            value={retReasons[i] ?? ""}
                            onChange={(e) => setRetReasons((p) => ({ ...p, [i]: e.target.value }))}
                            className="input-field flex-1 min-w-[120px]" style={{ fontSize: "0.75rem", padding: "5px 8px" }} />
                        </div>
                      ))}
                    </div>
                    <div className="grid gap-3 md:grid-cols-2">
                      <div>
                        <label className="label-text block mb-1 flex items-center gap-1"><PenLine className="w-3 h-3" /> Customer signature *</label>
                        <SignaturePad onChange={setRetCustSig} />
                      </div>
                      <div>
                        <label className="label-text block mb-1 flex items-center gap-1"><PenLine className="w-3 h-3" /> {user?.name || "Driver"} signature *</label>
                        <SignaturePad onChange={setRetRepSig} />
                      </div>
                    </div>
                    <div>
                      <label className="label-text block mb-1 flex items-center gap-1"><Camera className="w-3 h-3" /> Photo of goods *</label>
                      <div className="flex items-center gap-3">
                        {retPhoto && (
                          <div className="relative">
                            <img src={retPhoto} alt="return" style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 6, border: "1px solid #2A2B2C" }} />
                            <button type="button" onClick={() => setRetPhoto(null)}
                              className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer"
                              style={{ backgroundColor: "#EF4444", color: "#fff" }}>
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        )}
                        <button type="button" onClick={() => photoInputRef.current?.click()}
                          className="rounded-md flex flex-col items-center justify-center cursor-pointer"
                          style={{ width: 72, height: 72, border: "2px dashed #2A2B2C", color: "#8A8B8C" }}>
                          <Camera className="w-4 h-4" />
                          <span className="text-[9px] mt-1">Add photo</span>
                        </button>
                      </div>
                    </div>
                    <button type="button" disabled={busyId === order.id} onClick={() => submitDoorReturn(order)} className="btn-primary w-full justify-center" style={busyId === order.id ? { opacity: 0.6 } : {}}>
                      <RotateCcw className="w-4 h-4" /> {busyId === order.id ? "Saving..." : "Confirm door return"}
                    </button>
                  </div>
                )}

                {exceptionOpen?.id === order.id && (
                  <div className="p-3 rounded-lg space-y-3" style={{ backgroundColor: "#0A0A0B", border: "1px solid #1C1D1E" }}>
                    <div className="text-[11px] font-body font-semibold" style={{ color: "#D4A843" }}>Delivery exception</div>
                    <select value={exceptionReason} onChange={(e) => setExceptionReason(e.target.value)} className="input-field w-full" style={{ fontSize: "0.8rem" }}>
                      <option value="">Select reason...</option>
                      <option value="customer_not_available">Customer not available</option>
                      <option value="address_wrong">Wrong address</option>
                      <option value="payment_issue">Payment issue</option>
                      <option value="vehicle_breakdown">Vehicle breakdown</option>
                      <option value="other">Other</option>
                    </select>
                    <textarea value={exceptionNotes} onChange={(e) => setExceptionNotes(e.target.value)} placeholder="Notes (optional)" rows={2} className="input-field w-full" style={{ fontSize: "0.8rem" }} />
                    <button type="button" disabled={busyId === order.id} onClick={() => submitException(order)} className="btn-primary w-full justify-center" style={busyId === order.id ? { opacity: 0.6 } : {}}>
                      <FileText className="w-4 h-4" /> {busyId === order.id ? "Saving..." : "Record exception"}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}

      {/* v2.16.0 — RETURNS TO COLLECT: activated by the office, appear as
          stops on this run. */}
      {myReturns.length > 0 && (
        <div className="card-surface overflow-hidden" style={{ borderLeft: "4px solid #D4A843" }}>
          <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
            <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
              <RotateCcw className="w-4 h-4" style={{ color: "#D4A843" }} /> Returns to collect ({myReturns.length})
            </div>
            <div className="text-[10px] font-body mt-1" style={{ color: "#8A8B8C" }}>
              The office activated a stock return on these invoices. Collect the goods at the customer — GPS check-in, item quantities, replacement or credit, both signatures, photo.
            </div>
          </div>
          {myReturns.map((sr: any) => {
            const src = all.find((o: any) => o.id == sr.orderId);
            const customer = getCustomer(src || {});
            const open = srWork?.id === sr.id;
            return (
              <div key={sr.id} style={{ borderBottom: "1px solid #18191A" }}>
                <div className="flex items-center justify-between gap-3 px-4 py-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{sr.orderNumber} · {sr.invoiceNumber}</div>
                    <div className="text-xs text-[#E8E8E9] font-body">{customer?.name || sr.customerName || "N/A"}</div>
                    <div className="text-[10px] text-[#8A8B8C] font-body">assigned by {sr.assignedBy} · {sr.status === "checked_in" ? "checked in" : "awaiting collection"}</div>
                  </div>
                  {!open ? (
                    <button type="button" className="btn-primary text-xs flex-shrink-0" onClick={() => openReturn(sr)}>
                      <MapPin className="w-3 h-3" /> Collect return
                    </button>
                  ) : (
                    <button type="button" className="btn-secondary text-xs flex-shrink-0" onClick={() => setSrWork(null)}>
                      <X className="w-3 h-3" /> Close
                    </button>
                  )}
                </div>

                {open && src && (
                  <div className="px-4 pb-4 space-y-3">
                    {!srGeo ? (
                      <button type="button" disabled={srGeoBusy} onClick={captureSrGeo} className="btn-primary w-full justify-center text-xs" style={{ backgroundColor: "#6366F1", opacity: srGeoBusy ? 0.6 : 1 }}>
                        <LocateFixed className="w-3 h-3" /> {srGeoBusy ? "Getting GPS..." : "Check In at Customer (GPS)"}
                      </button>
                    ) : (
                      <div className="p-2 rounded-lg flex items-center gap-2 text-[10px] font-body" style={{ backgroundColor: "rgba(99,102,241,0.08)", color: "#6366F1" }}>
                        <UserCheck className="w-3 h-3" /> Checked in at {srGeo.lat.toFixed(5)}, {srGeo.lng.toFixed(5)}
                      </div>
                    )}

                    <div className="space-y-2">
                      {(src.items || []).map((it: any, i: number) => (
                        <div key={i} className="flex items-center gap-2 flex-wrap p-2 rounded" style={{ backgroundColor: "#0A0A0B", border: "1px solid #1C1D1E" }}>
                          <span className="flex-1 min-w-0 text-xs font-body truncate" style={{ color: "#E8E8E9" }}>{it.productName}</span>
                          <span className="text-[10px] font-mono-data text-[#8A8B8C]">delivered {it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""}</span>
                          <input type="number" min={0} max={it.quantity} placeholder="return qty"
                            value={srQtys[i] ?? ""}
                            onChange={(e) => setSrQtys((p) => ({ ...p, [i]: e.target.value }))}
                            className="input-field w-24 text-right" style={{ fontSize: "0.8rem", padding: "5px 8px" }} />
                          <select value={srResolutions[i] || "credit"}
                            onChange={(e) => setSrResolutions((p) => ({ ...p, [i]: e.target.value }))}
                            className="input-field w-36" style={{ fontSize: "0.8rem", padding: "5px 8px" }}>
                            <option value="credit">Credit note</option>
                            <option value="replacement">Replacement</option>
                          </select>
                        </div>
                      ))}
                    </div>

                    <div className="grid gap-3 md:grid-cols-2">
                      <div>
                        <label className="label-text block mb-1 flex items-center gap-1"><PenLine className="w-3 h-3" /> Customer signature *</label>
                        <SignaturePad onChange={setSrCustSig} />
                      </div>
                      <div>
                        <label className="label-text block mb-1 flex items-center gap-1"><PenLine className="w-3 h-3" /> {user?.name || "Rep"} signature *</label>
                        <SignaturePad onChange={setSrRepSig} />
                      </div>
                    </div>

                    <div>
                      <label className="label-text block mb-1 flex items-center gap-1"><Camera className="w-3 h-3" /> Photo of returned stock *</label>
                      <div className="flex items-center gap-2 flex-wrap">
                        {srPhotos.map((p, i) => (
                          <div key={i} className="relative">
                            <img src={p} alt="return" style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 6, border: "1px solid #2A2B2C" }} />
                            <button type="button" onClick={() => setSrPhotos((x) => x.filter((_, j) => j !== i))}
                              className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer"
                              style={{ backgroundColor: "#EF4444", color: "#fff" }}>
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        ))}
                        <button type="button" onClick={() => srPhotoRef.current?.click()}
                          className="rounded-md flex flex-col items-center justify-center cursor-pointer"
                          style={{ width: 72, height: 72, border: "2px dashed #2A2B2C", color: "#8A8B8C" }}>
                          <Camera className="w-4 h-4" />
                          <span className="text-[9px] mt-1">Add photo</span>
                        </button>
                      </div>
                    </div>

                    <button type="button" disabled={srBusy} onClick={submitReturn} className="btn-primary w-full justify-center" style={srBusy ? { opacity: 0.6 } : {}}>
                      <CheckCircle className="w-4 h-4" />
                      {srBusy ? "Saving..." : "Confirm return collection — goods to holding, credit note issued"}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
          <input ref={srPhotoRef} type="file" accept="image/*" className="hidden" onChange={(e) => handleSrPhoto(e.target.files?.[0])} />
        </div>
      )}

      {/* Today's completed deliveries */}
      {deliveredToday.length > 0 && (
        <div className="card-surface overflow-hidden">
          <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
            <button type="button" onClick={() => setDeliveredTodayOpen(!deliveredTodayOpen)} className="w-full text-left flex items-center justify-between gap-2">
              <div>
                <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
                  <ClipboardList className="w-4 h-4" style={{ color: "#34D399" }} /> Today — {deliveredToday.length} delivered
                </div>
                <div className="text-[10px] font-body mt-1" style={{ color: "#8A8B8C" }}>Completed stops today. Tap to expand.</div>
              </div>
              {deliveredTodayOpen ? <X className="w-4 h-4" style={{ color: "#8A8B8C" }} /> : <FileText className="w-4 h-4" style={{ color: "#8A8B8C" }} />}
            </button>
          </div>
          {deliveredTodayOpen && deliveredToday.map((o: any) => (
            <div key={o.id} className="flex items-center justify-between gap-3 px-4 py-2.5" style={{ borderBottom: "1px solid #18191A" }}>
              <div className="min-w-0">
                <span className="font-mono-data text-[11px]" style={{ color: "#34D399" }}>{o.orderNumber}</span>
                <span className="text-[11px] font-body text-[#8A8B8C]"> · {getCustomer(o)?.name || o.customerName || "N/A"}</span>
              </div>
              <span className="text-[10px] font-mono-data text-[#8A8B8C] flex-shrink-0 ml-2">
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
