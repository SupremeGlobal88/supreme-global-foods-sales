import { useState, useRef } from "react";
import { trpc } from "@/providers/trpc";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";
import { pushOrder, uploadOrderPhoto } from "@/lib/firebaseSync";
import { useAuth } from "@/hooks/useAuth";
import {
  Camera, CheckCircle, Clock, MessageCircle, MapPin, X,
  AlertTriangle, FileText, Truck, Phone, User, Banknote, ShieldAlert, RotateCcw,
} from "lucide-react";

/**
 * CLUSTER 4 (TAB4) — DELIVERY: DRIVER'S RUN
 * The driver's day, in script order:
 *  A. Driver check-in (GPS) with battery-saver hints
 *  B. COD money instructions + SEALED money bag step (Cluster 4)
 *  C. Delivery stops sorted by the admin's trip sheet order
 *  D. Per-stop actions:
 *      - "Delivered" — GPS + optional photo + signatures (customer + driver)
 *      - "Exception" — short / damaged / refused / other
 *  E. Cash-up: driver counts cash, seals the bag, office verifies
 * Every step writes to the SAME order record in Firebase, so the office
 * sees it live.
 */

interface Stop {
  id: string;
  orderId: string;
  customerName: string;
  address: string;
  contact: string;
  amount: number;
  payment: string; // "account" | "cod"
  isSample: boolean;
  status: "pending" | "done" | "exception";
  gps?: { lat: number; lng: number; at: string };
  signedBy?: string;
  deliveredAt?: string;
  exception?: { type: string; note: string; at: string };
  photo?: string;
}

export default function DeliveryView() {
  const utils = trpc.useUtils();
  const { user } = useAuth();
  const fileRef = useRef<HTMLInputElement>(null);
  const [photoTargetId, setPhotoTargetId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [sigStop, setSigStop] = useState<string | null>(null);
  const [sigName, setSigName] = useState("");
  const [exceptionFor, setExceptionFor] = useState<string | null>(null);
  const [exceptionType, setExceptionType] = useState("short");
  const [exceptionNote, setExceptionNote] = useState("");
  const [cashUpOpen, setCashUpOpen] = useState(false);
  const [codCount, setCodCount] = useState("");

  const { data: orders } = trpc.order.list.useQuery();
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });

  const all = (orders || []) as any[];
  const deliveredToday = all.filter((o: any) => o.status === "delivered" && o.deliveredAt?.slice(0, 10) === new Date().toISOString().slice(0, 10));
  const codStopsToday = deliveredToday.filter((o: any) => o.paymentTerms === "cod" && Number(o.total || 0) > 0);
  const codTotal = codStopsToday.reduce((s: number, o: any) => s + (Number(o.total) || 0), 0);

  // Delivery stops: today's out-for-delivery orders. Deliveries without a date
  // are considered due today too — the office sets delivery dates on the order.
  const today = new Date().toISOString().slice(0, 10);
  const deliveryStops = all
    .filter((o: any) =>
      o.orderType !== "quote" &&
      o.orderType !== "sample" &&
      o.status === "out_for_delivery" &&
      (!o.deliveryDate || o.deliveryDate <= today)
    )
    .map((o: any): Stop => ({
      id: String(o.id),
      orderId: o.orderNumber,
      customerName: (customers || []).find((c: any) => c.id == o.customerId)?.name || o.customerName || "N/A",
      address: o.deliveryAddress || (customers || []).find((c: any) => c.id == o.customerId)?.physicalAddress || "—",
      contact: (customers || []).find((c: any) => c.id == o.customerId)?.phone || "",
      amount: Number(o.total || 0),
      payment: o.paymentTerms || "account",
      isSample: o.orderType === "sample",
      status: o.deliveredAt ? "done" : o.deliveryException ? "exception" : "pending",
      gps: o.deliveredGps,
      signedBy: o.signedBy,
      deliveredAt: o.deliveredAt,
      exception: o.deliveryException,
      photo: o.deliveryPhoto,
    }))
    .sort((a: Stop, b: Stop) => (a.address > b.address ? 1 : -1));

  // Today's check-in (driver has started their day)
  const { data: checkins } = trpc.checkin.today.useQuery();
  const myCheckin = (checkins || []).find((c: any) => c.userName === user?.name);

  function getPosition(): Promise<{ lat: number; lng: number }> {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) { reject(new Error("GPS not available")); return; }
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        (err) => reject(err),
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
      );
    });
  }

  /** Compress to a JPEG dataURL (max 1024px, quality 0.72) — same recipe as the
   *  factory proof-of-load photo so all photos stay small and consistent. */
  async function compressPhoto(file: File): Promise<string> {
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

  async function handlePhoto(file: File | null | undefined) {
    const stopId = photoTargetId;
    setPhotoTargetId(null);
    if (!file || !stopId) return;
    setBusy(stopId);
    try {
      const dataUrl = await compressPhoto(file);
      const photoUrl = await uploadOrderPhoto(stopId, "delivery", dataUrl);
      const order = all.find((o: any) => String(o.id) === stopId);
      if (!order) return;
      // v2.13.6 — read the compressed key through the wrapper (raw parse throws).
      const raw = getStorageItem("sgf_orders");
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == order.id);
      if (idx >= 0) {
        allOrders[idx] = { ...allOrders[idx], deliveryPhoto: photoUrl || dataUrl, updatedAt: new Date().toISOString() };
        setStorageItem("sgf_orders", JSON.stringify(allOrders));
        reloadFromStorage(["sgf_orders"]);
        try { await pushOrder(allOrders[idx]); } catch (e: any) { console.warn("[Delivery] push:", e?.message); }
        window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } }));
        try { await utils.order.list.invalidate(); } catch {}
      }
    } catch (e: any) {
      console.warn("[Delivery] photo:", e?.message);
      alert("Photo could not be saved — please try again.");
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function markDelivered(stop: Stop) {
    if (!confirm(`Mark ${stop.orderId} as delivered?\n\nCustomer: ${stop.customerName}\nAmount: ${stop.isSample ? "SAMPLE — no charge" : `R ${stop.amount.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}`}`)) return;
    setBusy(stop.id);
    try {
      // Get GPS
      let gps = null;
      try { gps = await getPosition(); } catch { /* GPS optional */ }

      // Update order in the SAME dataService the whole app uses:
      // localStorage sgf_orders -> pushOrder -> Firebase RTDB
      const order = all.find((o: any) => String(o.id) === stop.id);
      if (!order) throw new Error("Order not found");

      const updatedOrder = {
        ...order,
        status: "delivered" as const,
        deliveredAt: new Date().toISOString(),
        deliveredGps: gps,
        deliveredBy: user?.name || "driver",
      };

      // Persist through the same path as every other order mutation
      const raw = localStorage.getItem("sgf_orders");
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == order.id);
      if (idx >= 0) {
        allOrders[idx] = updatedOrder;
        localStorage.setItem("sgf_orders", JSON.stringify(allOrders));
        reloadFromStorage(["sgf_orders"]);
        try { await pushOrder(updatedOrder); } catch (e: any) { console.warn("[Delivery] push:", e?.message); }
      }
      window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } }));
      try { await utils.order.list.invalidate(); } catch {}
    } catch (e: any) {
      console.warn("[Delivery] markDelivered:", e?.message);
      alert("Could not mark delivered — please try again.");
    } finally {
      setBusy(null);
    }
  }

  async function submitSignature() {
    if (!sigStop) return;
    const stop = deliveryStops.find((s) => s.id === sigStop);
    if (!stop) { setSigStop(null); return; }
    if (!sigName.trim()) { alert("Enter the customer name who signed."); return; }
    setBusy(sigStop);
    try {
      const order = all.find((o: any) => String(o.id) === sigStop);
      if (order) {
        const updatedOrder = {
          ...order,
          signedBy: sigName.trim(),
          signedAt: new Date().toISOString(),
        };
        const raw = localStorage.getItem("sgf_orders");
        const allOrders: any[] = raw ? JSON.parse(raw) : [];
        const idx = allOrders.findIndex((o: any) => o.id == order.id);
        if (idx >= 0) {
          allOrders[idx] = updatedOrder;
          localStorage.setItem("sgf_orders", JSON.stringify(allOrders));
          reloadFromStorage(["sgf_orders"]);
          try { await pushOrder(updatedOrder); } catch (e: any) { console.warn("[Delivery] push:", e?.message); }
        }
        window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } }));
        try { await utils.order.list.invalidate(); } catch {}
      }
    } catch (e: any) {
      console.warn("[Delivery] signature:", e?.message);
      alert("Could not save signature — please try again.");
    } finally {
      setBusy(null);
      setSigStop(null);
      setSigName("");
    }
  }

  async function submitException() {
    if (!exceptionFor) return;
    const stop = deliveryStops.find((s) => s.id === exceptionFor);
    if (!stop) { setExceptionFor(null); return; }
    if (!exceptionNote.trim()) { alert("Describe what happened at the door."); return; }
    setBusy(exceptionFor);
    try {
      let gps = null;
      try { gps = await getPosition(); } catch { /* GPS optional */ }
      const order = all.find((o: any) => String(o.id) === exceptionFor);
      if (!order) throw new Error("Order not found");
      const updatedOrder = {
        ...order,
        status: "delivery_exception" as const,
        deliveryException: {
          type: exceptionType,
          note: exceptionNote.trim(),
          at: new Date().toISOString(),
          by: user?.name || "driver",
          checkIn: gps,
        },
      };
      const raw = localStorage.getItem("sgf_orders");
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == order.id);
      if (idx >= 0) {
        allOrders[idx] = updatedOrder;
        localStorage.setItem("sgf_orders", JSON.stringify(allOrders));
        reloadFromStorage(["sgf_orders"]);
        try { await pushOrder(updatedOrder); } catch (e: any) { console.warn("[Delivery] push:", e?.message); }
      }
      window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } }));
      try { await utils.order.list.invalidate(); } catch {}
    } catch (e: any) {
      console.warn("[Delivery] exception:", e?.message);
      alert("Could not save the exception — please try again.");
    } finally {
      setBusy(null);
      setExceptionFor(null);
      setExceptionNote("");
    }
  }

  async function submitCashUp() {
    if (!codCount) return;
    const counted = Number(codCount);
    if (isNaN(counted)) { alert("Enter a valid amount."); return; }
    const diff = counted - codTotal;
    if (!confirm(`Cash-up: you counted R ${counted.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}.\nExpected COD total: R ${codTotal.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}.\n${diff !== 0 ? `\nDifference: R ${diff.toLocaleString("en-ZA", { minimumFractionDigits: 2 })} ${diff > 0 ? "(over)" : "(short)"}` : "\nPerfect match."}\n\nSeal the money bag with the seal number recorded on the COD summary and hand it to the office.`)) return;
    setBusy("cashup");
    try {
      // Record cash-up on each COD order for the audit trail
      for (const o of codStopsToday) {
        const updatedOrder = {
          ...o,
          cashUp: {
            countedAt: new Date().toISOString(),
            countedBy: user?.name || "driver",
            amountCounted: counted,
            expectedAmount: Number(o.total || 0),
            difference: counted - Number(o.total || 0),
            sealed: true,
          },
        };
        const raw = localStorage.getItem("sgf_orders");
        const allOrders: any[] = raw ? JSON.parse(raw) : [];
        const idx = allOrders.findIndex((x: any) => x.id == o.id);
        if (idx >= 0) {
          allOrders[idx] = updatedOrder;
          localStorage.setItem("sgf_orders", JSON.stringify(allOrders));
          reloadFromStorage(["sgf_orders"]);
          try { await pushOrder(updatedOrder); } catch (e: any) { console.warn("[CashUp] push:", e?.message); }
        }
      }
      window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } }));
      try { await utils.order.list.invalidate(); } catch {}
      alert("Cash-up recorded. Bag sealed — hand to office.");
      setCashUpOpen(false);
      setCodCount("");
    } catch (e: any) {
      console.warn("[CashUp]:", e?.message);
      alert("Could not record cash-up — please try again.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem, 3vw, 2.5rem)", letterSpacing: "-0.03em" }}>Delivery Run</h1>
          <p className="text-[#8A8B8C] font-body text-sm mt-1">Check in, run your stops, record every signature and seal the COD bag</p>
        </div>
        <div className="flex gap-2 flex-wrap">
          {codStopsToday.length > 0 && (
            <button type="button" onClick={() => setCashUpOpen(true)} className="btn-secondary text-xs">
              <Banknote className="w-3 h-3" /> Cash-up ({codStopsToday.length} COD · R {codTotal.toLocaleString("en-ZA", { minimumFractionDigits: 2 })})
            </button>
          )}
        </div>
      </div>

      {/* A. Driver check-in */}
      <div className="card-surface p-4">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-3">
            {myCheckin ? (
              <>
                <CheckCircle className="w-6 h-6 flex-shrink-0" style={{ color: "#4ADE80" }} />
                <div>
                  <div className="font-body font-semibold text-white text-sm">Checked in at {new Date(myCheckin.at).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}</div>
                  {myCheckin.gps && <div className="text-[10px] text-[#8A8B8C] font-mono-data">GPS {Number(myCheckin.gps.lat).toFixed(5)}, {Number(myCheckin.gps.lng).toFixed(5)}</div>}
                </div>
              </>
            ) : (
              <>
                <Clock className="w-6 h-6 flex-shrink-0" style={{ color: "#F59E0B" }} />
                <div>
                  <div className="font-body font-semibold text-white text-sm">Not checked in yet</div>
                  <div className="text-[10px] text-[#8A8B8C] font-body">Battery saver: turn it OFF for accurate GPS. The app uses GPS only when you tap a location button.</div>
                </div>
              </>
            )}
          </div>
          {!myCheckin && (
            <button type="button" onClick={async () => {
              setBusy("checkin");
              try {
                let gps = null;
                try { gps = await getPosition(); } catch { /* optional */ }
                await utils.checkin.checkIn.mutateAsync({ userName: user?.name || "driver", gps });
                try { await utils.checkin.today.invalidate(); } catch {}
              } catch (e: any) {
                alert("Check-in failed — " + (e?.message || "try again"));
              } finally { setBusy(null); }
            }} disabled={busy === "checkin"} className="btn-primary text-xs">
              <MapPin className="w-3 h-3" /> {busy === "checkin" ? "Checking in..." : "Check in now"}
            </button>
          )}
        </div>
      </div>

      {/* B. COD money instructions */}
      {deliveryStops.some((s) => s.payment === "cod" && !s.isSample && s.amount > 0) && (
        <div className="card-surface p-4" style={{ borderLeft: "4px solid #F59E0B" }}>
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 flex-shrink-0 mt-0.5" style={{ color: "#F59E0B" }} />
            <div className="text-xs font-body space-y-1" style={{ color: "#E8E8E9" }}>
              <div className="font-semibold" style={{ color: "#F59E0B" }}>COD stops today — money handling</div>
              <div>1. Collect the exact amount in cash or card.</div>
              <div>2. Put the money in the <strong>sealed money bag</strong> immediately — never in your pocket.</div>
              <div>3. Write the seal number on the COD summary sheet.</div>
              <div>4. At the end of the run, count the bag with the office (Cash-up button above) and hand it over sealed.</div>
            </div>
          </div>
        </div>
      )}

      {/* C. Stops */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h2 className="font-body font-semibold text-white text-sm">Stops ({deliveryStops.length})</h2>
          <span className="text-[10px] text-[#8A8B8C] font-body">Sorted by address — same order as the trip sheet</span>
        </div>

        {deliveryStops.length === 0 && (
          <div className="card-surface p-10 text-center">
            <Truck className="w-10 h-10 mx-auto mb-3" style={{ color: "#8A8B8C" }} />
            <div className="font-display font-semibold text-white text-lg">No stops today</div>
            <div className="text-[#8A8B8C] font-body text-sm mt-1">Orders confirmed by the office and loaded will appear here.</div>
          </div>
        )}

        <div className="space-y-3">
          {deliveryStops.map((stop, i) => (
            <div key={stop.id} className="card-surface overflow-hidden">
              <div className="p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[10px] font-mono-data px-1.5 py-0.5 rounded" style={{ backgroundColor: "rgba(212,168,67,0.15)", color: "#D4A843" }}>STOP {i + 1}</span>
                      <span className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{stop.orderId}</span>
                      {stop.status === "done" && <span className="text-[10px] font-body" style={{ color: "#4ADE80" }}>✓ Delivered</span>}
                      {stop.status === "exception" && <span className="text-[10px] font-body" style={{ color: "#EF4444" }}>⚠ Exception</span>}
                    </div>
                    <div className="font-body font-semibold text-white text-sm mt-1">{stop.customerName}</div>
                    <div className="text-[11px] text-[#8A8B8C] font-body mt-0.5 flex items-start gap-1">
                      <MapPin className="w-3 h-3 mt-0.5 flex-shrink-0" /> {stop.address}
                    </div>
                    {stop.contact && (
                      <div className="text-[11px] text-[#8A8B8C] font-body mt-0.5 flex items-center gap-1">
                        <Phone className="w-3 h-3 flex-shrink-0" />
                        <a href={`tel:${stop.contact}`} className="hover:text-white" style={{ color: "#D4A843" }}>{stop.contact}</a>
                      </div>
                    )}
                    <div className="text-[10px] font-mono-data mt-1" style={{ color: stop.isSample ? "#D4A843" : stop.payment === "cod" ? "#F59E0B" : "#8A8B8C" }}>
                      {stop.isSample ? "SAMPLE — no charge" : stop.payment === "cod" ? `COD — collect R ${stop.amount.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}` : `Account — R ${stop.amount.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}`}
                    </div>
                  </div>
                  {stop.photo && (
                    <img src={stop.photo} alt="Delivery" className="rounded-md object-cover flex-shrink-0" style={{ width: 48, height: 48, border: "1px solid #2A2B2C" }} />
                  )}
                </div>

                {/* GPS proof */}
                {stop.gps && (
                  <div className="text-[10px] font-mono-data mt-2" style={{ color: "#4ADE80" }}>
                    GPS {Number(stop.gps.lat).toFixed(5)}, {Number(stop.gps.lng).toFixed(5)} at {new Date(stop.gps.at).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}
                  </div>
                )}
                {stop.signedBy && (
                  <div className="text-[10px] font-body mt-1" style={{ color: "#4ADE80" }}>
                    <User className="w-3 h-3 inline mr-1" /> Signed by {stop.signedBy}
                  </div>
                )}
                {stop.deliveredAt && (
                  <div className="text-[10px] font-body mt-0.5" style={{ color: "#8A8B8C" }}>
                    <CheckCircle className="w-3 h-3 inline mr-1" /> {new Date(stop.deliveredAt).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" })}
                  </div>
                )}
                {stop.exception && (
                  <div className="mt-2 text-[11px] font-body" style={{ color: "#EF4444" }}>
                    <AlertTriangle className="w-3 h-3 inline mr-1" />
                    {({ short: "Short delivery", damaged: "Damaged goods", refused: "Delivery refused", partial: "Partial delivery", other: "Other" } as any)[stop.exception.type] || "Issue"}
                    {" — "}{stop.exception.note}
                  </div>
                )}
              </div>

              {/* D. Actions */}
              {stop.status === "pending" && (
                <div className="px-4 pb-4 flex gap-2 flex-wrap">
                  <button
                    type="button"
                    disabled={busy === stop.id}
                    onClick={() => { setPhotoTargetId(stop.id); fileRef.current?.click(); }}
                    className="btn-secondary text-xs flex-shrink-0"
                    style={{ opacity: busy === stop.id ? 0.6 : 1 }}
                  >
                    <Camera className="w-3 h-3" /> {stop.photo ? "Retake" : "Photo"}
                  </button>
                  <button
                    type="button"
                    disabled={busy === stop.id}
                    onClick={() => setSigStop(stop.id)}
                    className="btn-secondary text-xs flex-shrink-0"
                    style={{ opacity: busy === stop.id ? 0.6 : 1 }}
                  >
                    <FileText className="w-3 h-3" /> Sign
                  </button>
                  <button
                    type="button"
                    disabled={busy === stop.id}
                    onClick={() => markDelivered(stop)}
                    className="btn-primary text-xs flex-shrink-0"
                    style={{ opacity: busy === stop.id ? 0.6 : 1 }}
                  >
                    <CheckCircle className="w-3 h-3" /> {busy === stop.id ? "Saving..." : "Delivered"}
                  </button>
                  <button
                    type="button"
                    disabled={busy === stop.id}
                    onClick={() => setExceptionFor(stop.id)}
                    className="btn-secondary text-xs flex-shrink-0"
                    style={{ borderColor: "rgba(239,68,68,0.35)", color: "#EF4444", opacity: busy === stop.id ? 0.6 : 1 }}
                  >
                    <AlertTriangle className="w-3 h-3" /> Exception
                  </button>
                </div>
              )}
              {stop.status === "exception" && (
                <div className="px-4 pb-4">
                  <div className="text-[10px] font-body mb-2" style={{ color: "#8A8B8C" }}>Office will see this exception. Wait for their instruction before re-delivering or marking delivered.</div>
                  <button
                    type="button"
                    disabled={busy === stop.id}
                    onClick={() => markDelivered(stop)}
                    className="btn-primary text-xs"
                    style={{ opacity: busy === stop.id ? 0.6 : 1 }}
                  >
                    <CheckCircle className="w-3 h-3" /> Resolved at door — mark delivered
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Signature modal */}
      {sigStop && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: "rgba(0,0,0,0.75)" }} onClick={() => setSigStop(null)}>
          <div className="card-surface w-full max-w-sm p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-body font-semibold text-white">Customer signature</h3>
              <button type="button" onClick={() => setSigStop(null)} className="text-[#8A8B8C] hover:text-white cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="text-xs text-[#8A8B8C] font-body">
              Type the full name of the person who received the order. This is recorded on {deliveryStops.find(s => s.id === sigStop)?.orderId}.
            </div>
            <input
              type="text"
              value={sigName}
              onChange={(e) => setSigName(e.target.value)}
              placeholder="Full name"
              className="w-full input-field"
              autoFocus
            />
            <button type="button" onClick={submitSignature} disabled={busy === sigStop} className="btn-primary w-full text-sm">
              <FileText className="w-3 h-3" /> {busy === sigStop ? "Saving..." : "Save signature"}
            </button>
          </div>
        </div>
      )}

      {/* Exception modal */}
      {exceptionFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: "rgba(0,0,0,0.75)" }} onClick={() => setExceptionFor(null)}>
          <div className="card-surface w-full max-w-sm p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-body font-semibold text-white">Delivery exception</h3>
              <button type="button" onClick={() => setExceptionFor(null)} className="text-[#8A8B8C] hover:text-white cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="text-xs text-[#8A8B8C] font-body">
              {deliveryStops.find(s => s.id === exceptionFor)?.orderId} — what happened at the door?
            </div>
            <div className="grid grid-cols-2 gap-2">
              {[
                { id: "short", label: "Short stock" },
                { id: "damaged", label: "Damaged" },
                { id: "refused", label: "Refused" },
                { id: "other", label: "Other" },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setExceptionType(t.id)}
                  className="px-3 py-2 rounded-md text-xs font-body text-left"
                  style={{
                    border: exceptionType === t.id ? "1px solid #D4A843" : "1px solid #2A2B2C",
                    color: exceptionType === t.id ? "#D4A843" : "#8A8B8C",
                    backgroundColor: exceptionType === t.id ? "rgba(212,168,67,0.08)" : "transparent",
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <textarea
              value={exceptionNote}
              onChange={(e) => setExceptionNote(e.target.value)}
              placeholder="What happened? (e.g. customer only took 2 of 5 boxes)"
              rows={3}
              className="w-full input-field text-xs"
            />
            <button type="button" onClick={submitException} disabled={busy === exceptionFor} className="btn-primary w-full text-sm">
              <AlertTriangle className="w-3 h-3" /> {busy === exceptionFor ? "Saving..." : "Save exception"}
            </button>
          </div>
        </div>
      )}

      {/* Cash-up modal */}
      {cashUpOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: "rgba(0,0,0,0.75)" }} onClick={() => setCashUpOpen(false)}>
          <div className="card-surface w-full max-w-sm p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-body font-semibold text-white">COD cash-up</h3>
              <button type="button" onClick={() => setCashUpOpen(false)} className="text-[#8A8B8C] hover:text-white cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="text-xs text-[#8A8B8C] font-body space-y-1">
              <div>{codStopsToday.length} COD delivery(s) today — expected total:</div>
              <div className="font-mono-data text-base" style={{ color: "#D4A843" }}>R {codTotal.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}</div>
            </div>
            <div>
              <label className="text-[10px] font-body block mb-1" style={{ color: "#8A8B8C" }}>Amount counted in the bag</label>
              <input
                type="number"
                value={codCount}
                onChange={(e) => setCodCount(e.target.value)}
                placeholder="0.00"
                className="w-full input-field"
                autoFocus
              />
            </div>
            <button type="button" onClick={submitCashUp} disabled={busy === "cashup"} className="btn-primary w-full text-sm">
              <Banknote className="w-3 h-3" /> {busy === "cashup" ? "Saving..." : "Confirm cash-up & seal"}
            </button>
          </div>
        </div>
      )}

      <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => handlePhoto(e.target.files?.[0])} />
    </div>
  );
}
