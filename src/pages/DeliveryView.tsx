import { useState, useRef, useEffect } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { reloadFromStorage } from "@/lib/dataService";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";
import { pushOrder, uploadOrderPhoto } from "@/lib/firebaseSync";
import { recordDeliveryException, recordDoorReturn } from "@/lib/factoryScenarios";
import { collectStockReturn, returnGeoCheckIn } from "@/lib/returnWorkflow";
import {
  Truck, CheckCircle, MapPin, Phone, Camera, X, PenLine,
  Calendar, Banknote, Package, FlaskConical, FileText, Navigation,
  LocateFixed, AlertTriangle, UserCheck, MessageCircle, Mail, RotateCcw,
} from "lucide-react";

/**
 * PHASE 3 + CLUSTER 3/4 — DRIVER DELIVERY VIEW
 * Shown to driver-role users INSTEAD of the orders page:
 *  - TRIP SHEET: all ready orders as sequenced stops (delivery date, then time
 *    placed) — the paperless digital run list. No printouts.
 *  - per stop: Navigate (Google Maps, no API key), CHECK-IN with GPS capture
 *    (lat/lng + distance from saved address) BEFORE the signature opens,
 *    NO-SKIP rule (stop N unlocks only after N-1 is confirmed),
 *    issue recording at the door, then signature pad + photos + confirm.
 *  - driver is part of the office: full invoice pricing is visible per stop.
 *  - Invoice generation lives on TAB3 (Ready — Invoicing & Dispatch) per the
 *    script; the driver sees each stop's SGF/RC invoice number + full pricing.
 *  - CLUSTER 4 — COD stops: customer seals the money bag with a 6-digit seal;
 *    driver enters the seal number + photographs the sealed bag. The office
 *    (Cash Up page) opens the seal, counts the cash and allocates it.
 *  - confirm writes deliveredAt/deliveredBy/signature/photos/checkIn/issue
 *    onto the order via the SAME cloud path as the tRPC mutations
 *    (localStorage sgf_orders -> pushOrder -> reloadFromStorage -> event).
 *  - Samples and customer-collect orders never appear here — samples are
 *    handled by the sales rep (Samples tab) and customer-collect orders are
 *    handed over at the factory.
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
  const [checkedIn, setCheckedIn] = useState<{ lat: number; lng: number; at: string; distanceKm: number | null } | null>(null);
  const [issueType, setIssueType] = useState<string>("");
  const [exceptionBusy, setExceptionBusy] = useState(false);
  // SCRIPT g.iv–vii — customer return / exchange at the door
  const [retOpen, setRetOpen] = useState(false);
  const [retInvoiceId, setRetInvoiceId] = useState<any | null>(null);
  const [retQtys, setRetQtys] = useState<Record<number, string>>({});
  const [retReason, setRetReason] = useState("");
  const [retExchange, setRetExchange] = useState<"none" | "same" | "different">("none");
  const [retExId, setRetExId] = useState<any | null>(null);
  const [retExQty, setRetExQty] = useState("1");
  const [retExPrice, setRetExPrice] = useState("");
  const [retExUnit, setRetExUnit] = useState("");
  const [retPhoto, setRetPhoto] = useState<string | null>(null);
  const [retPhotoBusy, setRetPhotoBusy] = useState(false);
  const [retCustSig, setRetCustSig] = useState<string | null>(null);
  const [retRepSig, setRetRepSig] = useState<string | null>(null);
  const [retBusy, setRetBusy] = useState(false);
  const retFileRef = useRef<HTMLInputElement>(null);
  // CLUSTER 4 — signature -> automatic email + WhatsApp to the customer
  const [deliveryNotice, setDeliveryNotice] = useState<{ order: any; customer: any } | null>(null);
  // CLUSTER 4 — cash-up & seals: customer seals the money bag with a free-typed
  // 6-digit seal; driver photographs the sealed bag. Admin opens it later.
  const [sealNumber, setSealNumber] = useState("");
  const [sealPhoto, setSealPhoto] = useState<string | null>(null);
  const [sealBusy, setSealBusy] = useState(false);
  // v2.14.5 — COD payment method at the door: the customer pays CASH (seal the
  // money bag) OR by EFT (no cash changes hands; office allocates the EFT to the
  // invoice when it reflects). Driver picks before confirming.
  const [codPayMethod, setCodPayMethod] = useState<"cash" | "eft">("cash");
  const fileRef = useRef<HTMLInputElement>(null);
  const sealFileRef = useRef<HTMLInputElement>(null);

  // CLUSTER 3 — invoice state per order: refresh invoices on mount + poll,
  // so the Generate Invoice / invoice number chips always reflect the cloud.
  const { data: invoices } = trpc.invoice.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const invoiceFor = (orderId: any) =>
    (invoices || []).find((i: any) => i.orderId == orderId && (i.invoiceNumber?.startsWith("SGF") || i.invoiceNumber?.startsWith("RC")));

  // CLUSTER 3 — DRIVER CHECK-IN: capture GEO location at the customer's shop
  // BEFORE the order opens for signature. Records the GPS point and shows
  // the distance from the customer's saved address for the audit trail.
  function driverCheckIn(order: any, customer: any) {
    if (!navigator.geolocation) { alert("GPS is not available on this device."); return; }
    setGeoBusy(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        let distanceKm: number | null = null;
        const custLat = Number(customer?.latitude);
        const custLng = Number(customer?.longitude);
        if (Number.isFinite(custLat) && Number.isFinite(custLng) && custLat !== 0 && custLng !== 0) {
          // Haversine distance in km
          const R = 6371;
          const dLat = ((custLat - lat) * Math.PI) / 180;
          const dLng = ((custLng - lng) * Math.PI) / 180;
          const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat * Math.PI) / 180) * Math.cos((custLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
          distanceKm = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        }
        setCheckedIn({ lat, lng, at: new Date().toISOString(), distanceKm });
        setGeoBusy(false);
      },
      (err) => { setGeoBusy(false); alert("Could not get GPS: " + (err?.message || "unknown error")); },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  }

  // CLUSTER 3 — per-stop navigation: open Google Maps with the delivery address.
  // No API key needed — the maps app handles it.
  function navigateTo(customer: any, order: any) {
    const addr = order?.deliveryAddress || customer?.physicalAddress || customer?.city;
    const name = customer?.name || order?.customerName || "";
    if (!addr) { alert("No delivery address on record for this stop."); return; }
    const q = encodeURIComponent(`${name} ${addr} South Africa`);
    window.open(`https://www.google.com/maps/search/?api=1&query=${q}`, "_blank");
  }

  const { data: orders } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });
  // SCRIPT g.iv–vii — replacement product picker for exchanges
  const { data: products } = trpc.stock.list.useQuery();

  const all = (orders || []) as any[];
  // Samples are collected by the sales rep (Samples tab) and customer-collect
  // orders are handed over at the factory — neither ever appears on the
  // driver's trip sheet, needs a route or gets a customer signature here.
  const readyOrders = all
    .filter((o: any) => o.orderType !== "quote" && o.orderType !== "sample" && o.collectionMethod !== "customer_collect" && o.status === "ready")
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

  // v2.16.0 — returns activated by the office for this person's run.
  const myReturns = all
    .filter((o: any) => {
      const sr = o.stockReturn;
      if (!sr) return false;
      if (sr.status !== "awaiting_collection" && sr.status !== "checked_in") return false;
      return sr.assignedTo === "both" || sr.assignedTo ===…[~4342 tokens omitted during compaction]…                <div className="text-[10px] text-[#8A8B8C] font-body mt-1">
                        GPS {checkedIn.lat.toFixed(5)}, {checkedIn.lng.toFixed(5)}
                        {checkedIn.distanceKm !== null && ` · ${checkedIn.distanceKm < 1 ? (checkedIn.distanceKm * 1000).toFixed(0) + " m" : checkedIn.distanceKm.toFixed(1) + " km"} from saved address`}
                      </div>
                    </div>
                  )}

                  {/* STEP 3 — signature + photos + issue (only after check-in) */}
                  {checkedIn && (
                    <>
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

                      {/* CLUSTER 3 — issues recorded at the door */}
                      <div>
                        <label className="label-text block mb-1.5 flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> Issue at stop (if any)</label>
                        <select value={issueType} onChange={(e) => setIssueType(e.target.value)} className="input-field w-full text-sm">
                          <option value="">No issue — clean delivery</option>
                          <option value="short">Short delivery — customer took less</option>
                          <option value="damaged">Damaged goods on arrival</option>
                          <option value="refused">Refused — customer rejected</option>
                          <option value="partial">Partial — some items only</option>
                          <option value="other">Other (describe in note)</option>
                        </select>
                      </div>

                      {/* CLUSTER 4 — COD: sealed money bag proof (customer seals bag) */}
                      {isCod && !isSample && (
                        <div className="p-3 rounded-lg space-y-3" style={{ backgroundColor: "rgba(212,168,67,0.05)", border: "1px solid rgba(212,168,67,0.3)" }}>
                          <div className="text-xs font-body font-semibold flex items-center gap-2" style={{ color: "#D4A843" }}>
                            <Banknote className="w-3 h-3" /> COD COLLECTION — how will the customer pay?
                          </div>
                          {/* v2.14.5 — payment method selector: CASH (seal the bag) or EFT (no cash) */}
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => setCodPayMethod("cash")}
                              className="flex-1 py-2 rounded-md text-xs font-body font-semibold cursor-pointer"
                              style={codPayMethod === "cash"
                                ? { backgroundColor: "rgba(212,168,67,0.2)", border: "1px solid #D4A843", color: "#D4A843" }
                                : { backgroundColor: "transparent", border: "1px solid #2A2B2C", color: "#8A8B8C" }}
                            >
                              Cash — seal bag
                            </button>
                            <button
                              type="button"
                              onClick={() => setCodPayMethod("eft")}
                              className="flex-1 py-2 rounded-md text-xs font-body font-semibold cursor-pointer"
                              style={codPayMethod === "eft"
                                ? { backgroundColor: "rgba(59,130,246,0.18)", border: "1px solid #3B82F6", color: "#3B82F6" }
                                : { backgroundColor: "transparent", border: "1px solid #2A2B2C", color: "#8A8B8C" }}
                            >
                              Customer pays EFT
                            </button>
                          </div>
                          {codPayMethod === "cash" ? (
                          <>
                          <div>
                            <label className="label-text block mb-1.5">Seal number on the bag (6 digits, from the customer)</label>
                            <input
                              value={sealNumber}
                              onChange={(e) => setSealNumber(e.target.value.replace(/\D/g, "").slice(0, 6))}
                              placeholder="e.g. 452190"
                              inputMode="numeric"
                              className="input-field w-full text-center font-mono-data text-lg tracking-widest"
                            />
                          </div>
                          <div>
                            <label className="label-text block mb-1.5 flex items-center gap-1"><Camera className="w-3 h-3" /> Photo of the sealed bag *</label>
                            {sealPhoto ? (
                              <div className="relative inline-block">
                                <img src={sealPhoto} alt="Sealed money bag" className="rounded-md object-cover" style={{ width: 96, height: 96, border: "1px solid #2A2B2C" }} />
                                <button
                                  type="button"
                                  onClick={() => setSealPhoto(null)}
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
                                disabled={sealBusy}
                                onClick={() => sealFileRef.current?.click()}
                                className="rounded-md flex flex-col items-center justify-center cursor-pointer"
                                style={{ width: 96, height: 96, border: "2px dashed #2A2B2C", color: "#8A8B8C", opacity: sealBusy ? 0.5 : 1 }}
                              >
                                <Camera className="w-5 h-5" />
                                <span className="text-[10px] mt-1">{sealBusy ? "..." : "Bag photo"}</span>
                              </button>
                            )}
                            <input
                              ref={sealFileRef}
                              type="file"
                              accept="image/*"
                              capture="environment"
                              className="hidden"
                              onChange={(e) => handleSealPhoto(e.target.files?.[0])}
                            />
                          </div>
                          <div className="text-[10px] text-[#8A8B8C] font-body">
                            The office opens the seal, counts the cash and allocates it to the invoice — the customer gets an automatic receipt.
                          </div>
                          </>
                          ) : (
                          <div className="p-2.5 rounded-md" style={{ backgroundColor: "rgba(59,130,246,0.06)", border: "1px solid rgba(59,130,246,0.25)" }}>
                            <div className="text-[11px] font-body font-semibold mb-1" style={{ color: "#3B82F6" }}>No cash collected — customer pays by EFT</div>
                            <div className="text-[10px] text-[#8A8B8C] font-body leading-relaxed">
                              The customer EFTs R {Number(order.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} (banking details are on the invoice). When the payment reflects, the office allocates it to the invoice — nothing to seal or carry on this stop.
                            </div>
                          </div>
                          )}
                        </div>
                      )}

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

                      {/* ITEM 7 — exception path: refused / damaged / short / partial.
                          The order leaves the trip sheet; the office resolves it.
                          Exceptions never auto-create returns. */}
                      <div className="flex items-center gap-2 mt-3 flex-wrap">
                        <button
                          type="button"
                          disabled={exceptionBusy}
                          onClick={() => reportException(order)}
                          className="btn-secondary text-xs"
                          style={exceptionBusy ? { opacity: 0.6, borderColor: "rgba(239,68,68,0.4)", color: "#EF4444" } : { borderColor: "rgba(239,68,68,0.4)", color: "#EF4444" }}
                        >
                          <AlertTriangle className="w-3 h-3" />
                          {exceptionBusy ? "Saving..." : "Report Exception (no delivery)"}
                        </button>
                        <span className="text-[10px] text-[#8A8B8C] font-body">issue type + optional photos — no customer signature needed for a refusal</span>
                      </div>

                      {/* SCRIPT g.iv–vii — customer return / exchange at the door:
                          invoice + items + qty + reason + photo + BOTH signatures.
                          A manager approves before goods move or credit is issued. */}
                      <div className="mt-3 pt-3" style={{ borderTop: "1px solid #18191A" }}>
                        <button
                          type="button"
                          disabled={retBusy}
                          onClick={() => { if (retOpen) { resetRet(); } else { setRetOpen(true); } }}
                          className="btn-secondary text-xs w-full justify-center"
                          style={{ borderColor: "rgba(212,168,67,0.4)", color: "#D4A843", opacity: retBusy ? 0.6 : 1 }}
                        >
                          <RotateCcw className="w-3 h-3" />
                          {retOpen ? "Close Return / Exchange" : "Customer Return / Exchange"}
                        </button>

                        {retOpen && (() => {
                          const customerInvoices = (invoices || []).filter((i: any) => i.customerId == order.customerId && i.status !== "cancelled" && !i.creditNote);
                          const selInvoice = customerInvoices.find((i: any) => i.id == retInvoiceId);
                          const retOrder = selInvoice ? all.find((o: any) => o.id == selInvoice.orderId) : null;
                          return (
                            <div className="mt-3 space-y-3 p-3 rounded-lg" style={{ border: "1px solid #2A2B2C" }}>
                              <div>
                                <label className="label-text block mb-1.5">Invoice *</label>
                                <select
                                  value={retInvoiceId ?? ""}
                                  onChange={(e) => { const v = e.target.value; setRetInvoiceId(v ? Number(v) : null); setRetQtys({}); }}
                                  className="input-field w-full text-sm"
                                >
                                  <option value="">Select invoice…</option>
                                  {customerInvoices.map((i: any) => (
                                    <option key={i.id} value={i.id}>{i.invoiceNumber} — {i.customer || order.customerName} (R {Number(i.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })})</option>
                                  ))}
                                </select>
                              </div>

                              {retOrder && (
                                <>
                                  <div className="text-[10px] font-mono-data" style={{ color: "#8A8B8C" }}>{retOrder.orderNumber} — items coming back:</div>
                                  {(retOrder.items || []).map((it: any, i: number) => (
                                    <div key={i} className="flex items-center gap-2">
                                      <span className="text-xs font-body text-[#E8E8E9] flex-1 truncate">{it.productName}{it.unitLabel ? <span className="text-[#8A8B8C]"> ({it.unitLabel})</span> : ""}</span>
                                      <input
                                        type="number" min="0" max={it.quantity}
                                        value={retQtys[i] ?? ""}
                                        onChange={(e) => setRetQtys((p) => ({ ...p, [i]: e.target.value }))}
                                        className="input-field w-20 text-xs text-right"
                                        placeholder={`max ${it.quantity}`}
                                      />
                                    </div>
                                  ))}
                                  <div>
                                    <label className="label-text block mb-1.5">Reason</label>
                                    <input value={retReason} onChange={(e) => setRetReason(e.target.value)} className="input-field w-full text-xs" placeholder="e.g. damaged on arrival, wrong item ordered" />
                                  </div>

                                  <div>
                                    <label className="label-text block mb-1.5">Exchange?</label>
                                    <select value={retExchange} onChange={(e) => setRetExchange(e.target.value as any)} className="input-field w-full text-sm">
                                      <option value="none">Return only — credit note after manager approval</option>
                                      <option value="same">Exchange — same item swap (replacement off the truck now)</option>
                                      <option value="different">Exchange — different item (invoice rebalanced)</option>
                                    </select>
                                  </div>

                                  {retExchange === "different" && (
                                    <div className="space-y-2 p-2 rounded-md" style={{ border: "1px dashed #2A2B2C" }}>
                                      <select
                                        value={retExId ?? ""}
                                        onChange={(e) => {
                                          const id = e.target.value;
                                          setRetExId(id || null);
                                          const p = (products || []).find((x: any) => String(x.id) === id);
                                          if (p) { setRetExPrice(String(Number(p.unitPrice) || 0)); setRetExUnit(p.unitLabel || p.unit || ""); }
                                        }}
                                        className="input-field w-full text-xs"
                                      >
                                        <option value="">Replacement product…</option>
                                        {(products || []).map((p: any) => (<option key={p.id} value={p.id}>{p.name || p.productName}</option>))}
                                      </select>
                                      <div className="flex gap-2">
                                        <input type="number" min="1" value={retExQty} onChange={(e) => setRetExQty(e.target.value)} className="input-field w-20 text-xs" title="Qty" />
                                        <input type="number" min="0" step="0.01" value={retExPrice} onChange={(e) => setRetExPrice(e.target.value)} className="input-field flex-1 text-xs" title="Unit price (R)" placeholder="Unit price R" />
                                      </div>
                                      <div className="text-[10px] text-[#8A8B8C] font-body">Replacement is added to the order — the invoice is rebalanced and the price difference stays outstanding (or nets against the credit note if cheaper).</div>
                                    </div>
                                  )}
                                  {retExchange === "same" && (
                                    <div className="text-[10px] font-body" style={{ color: "#D4A843" }}>Same-item swap: return exactly one line. The replacement comes off the truck now — no money moves, returned goods go to the factory holding area.</div>
                                  )}

                                  <div>
                                    <label className="label-text block mb-1.5 flex items-center gap-1"><Camera className="w-3 h-3" /> Photo of returned stock *</label>
                                    {retPhoto ? (
                                      <div className="relative inline-block">
                                        <img src={retPhoto} alt="Returned stock" className="rounded-md object-cover" style={{ width: 72, height: 72, border: "1px solid #2A2B2C" }} />
                                        <button type="button" onClick={() => setRetPhoto(null)} className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer" style={{ backgroundColor: "#EF4444", color: "#fff" }} title="Retake"><X className="w-3 h-3" /></button>
                                      </div>
                                    ) : (
                                      <button type="button" disabled={retPhotoBusy} onClick={() => retFileRef.current?.click()} className="rounded-md flex flex-col items-center justify-center cursor-pointer" style={{ width: 72, height: 72, border: "2px dashed #2A2B2C", color: "#8A8B8C", opacity: retPhotoBusy ? 0.5 : 1 }}>
                                        <Camera className="w-5 h-5" /><span className="text-[10px] mt-1">{retPhotoBusy ? "..." : "Add"}</span>
                                      </button>
                                    )}
                                    <input ref={retFileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => handleRetPhoto(e.target.files?.[0])} />
                                  </div>

                                  <div>
                                    <label className="label-text block mb-1.5"><PenLine className="w-3 h-3 inline" /> Customer signature *</label>
                                    <SignaturePad onChange={setRetCustSig} />
                                  </div>
                                  <div>
                                    <label className="label-text block mb-1.5"><PenLine className="w-3 h-3 inline" /> Rep / driver signature *</label>
                                    <SignaturePad onChange={setRetRepSig} />
                                  </div>

                                  <div className="text-[10px] text-[#8A8B8C] font-body">A manager or super admin must approve this before goods move or a credit note is issued. Exchange differences are handled on the rebalanced invoice.</div>
                                  <button type="button" disabled={retBusy} onClick={() => submitDoorReturn(order)} className="btn-primary w-full justify-center text-xs" style={{ opacity: retBusy ? 0.6 : 1 }}>
                                    <RotateCcw className="w-3 h-3" />
                                    {retBusy ? "Saving..." : "Record Return / Exchange — await approval"}
                                  </button>
                                </>
                              )}
                              {!selInvoice && customerInvoices.length === 0 && (
                                <div className="text-[11px] text-[#8A8B8C] font-body">No open invoices for this customer.</div>
                              )}
                            </div>
                          );
                        })()}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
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
