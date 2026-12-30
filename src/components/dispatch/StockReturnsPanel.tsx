import { useState, useRef } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import {
  activateStockReturn, collectStockReturn, markStockReturnedAtFactory,
  allocateReturnOutcome, returnGeoCheckIn,
  type StockReturn, type ReturnItem, type ReturnPerson,
} from "@/lib/returnWorkflow";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";
import { Undo2, MapPin, LocateFixed, PenLine, Camera, CheckCircle, Package, AlertTriangle, X, UserCheck } from "lucide-react";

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
        const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
        URL.revokeObjectURL(url);
        resolve(dataUrl);
      } catch (e) { URL.revokeObjectURL(url); reject(e); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("image load failed")); };
  });
}

/** Minimal signature pad (white on dark) — same pattern as delivery/sign views. */
function SignaturePad({ onChange }: { onChange: (dataUrl: string | null) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const hasInkRef = useRef(false);
  const [inked, setInked] = useState(false);

  useState(() => {
    setTimeout(() => {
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
    }, 0);
  });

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

/**
 * STOCK RETURNS — office-side panel (v2.16.0).
 * Section 1: ACTIVATE — pick an invoice, assign rep / driver / both.
 * Section 2: ACTIVE — the collect-at-customer work area (also available on
 *            the driver's phone as a stop on their run).
 * Section 3: COLLECTED — factory "stock returned" + office allocation.
 * Section 4: COMPLETED — audit trail.
 */
export default function StockReturnsPanel() {
  const utils = trpc.useUtils();
  const { user } = useAuth();
  const { data: orders } = trpc.order.list.useQuery(undefined, { refetchInterval: 8000 });
  const { data: invoices } = trpc.invoice.list.useQuery();
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });
  const { data: users } = trpc.user.list.useQuery();

  const all = (orders || []) as any[];
  const returns = all.filter((o: any) => o.stockReturn).map((o: any) => o.stockReturn as StockReturn);

  const [invSel, setInvSel] = useState("");
  const [assignTo, setAssignTo] = useState<ReturnPerson>("driver");
  const [assigneeId, setAssigneeId] = useState("");
  const [activateBusy, setActivateBusy] = useState(false);

  const [work, setWork] = useState<StockReturn | null>(null);
  const [workOrder, setWorkOrder] = useState<any | null>(null);
  const [qtys, setQtys] = useState<Record<number, string>>({});
  const [resolutions, setResolutions] = useState<Record<number, "credit" | "replacement">>({});
  const [reasons, setReasons] = useState<Record<number, string>>({});
  const [custSig, setCustSig] = useState<string | null>(null);
  const [repSig, setRepSig] = useState<string | null>(null);
  const [photos, setPhotos] = useState<string[]>([]);
  const [geo, setGeo] = useState<{ lat: number; lng: number } | null>(null);
  const [geoBusy, setGeoBusy] = useState(false);
  const [collectBusy, setCollectBusy] = useState(false);
  const photoRef = useRef<HTMLInputElement>(null);

  const [allocFor, setAllocFor] = useState<StockReturn | null>(null);
  const [outcome, setOutcome] = useState<"credit" | "replacement" | "mixed">("credit");
  const [replItems, setReplItems] = useState<{ productId: number | string; productName: string; qty: number; unitPrice?: number }[]>([]);
  const [allocNotes, setAllocNotes] = useState("");
  const [allocBusy, setAllocBusy] = useState(false);

  // Invoices with a delivered/paid/sent status — eligible for returns.
  const eligibleInvoices = (invoices || []).filter((inv: any) => inv.status !== "cancelled" && inv.status !== "draft");
  function invoiceOrder(inv: any) {
    return all.find((o: any) => o.id == inv.orderId);
  }

  function personName(role: ReturnPerson, id?: string) {
    if (!id) return role === "both" ? "Rep + Driver" : role === "rep" ? "Sales rep" : "Driver";
    const u = (users || []).find((x: any) => x.id == id);
    return u?.name || (role === "both" ? "Rep + Driver" : role);
  }

  function roleUsers(role: ReturnPerson) {
    const list = users || [];
    if (role === "rep") return list.filter((u: any) => /sales|rep/i.test(u.role || ""));
    if (role === "driver") return list.filter((u: any) => /driver/i.test(u.role || ""));
    return list;
  }

  async function doActivate() {
    if (!invSel) { alert("Select the invoice the return is against."); return; }
    const inv = eligibleInvoices.find((i: any) => i.invoiceNumber === invSel || i.id == invSel);
    if (!inv) { alert("Invoice not found."); return; }
    const order = invoiceOrder(inv);
    if (!order) { alert("Order for this invoice not found on this device yet — sync and retry."); return; }
    if (order.stockReturn && order.stockReturn.status !== "completed") {
      alert(`Already has an active return (${order.stockReturn.status.replace(/_/g, " ")}).`);
      return;
    }
    setActivateBusy(true);
    try {
      const res = await activateStockReturn({
        orderId: order.id,
        invoiceNumber: inv.invoiceNumber || invSel,
        assignedTo: assignTo,
        assignedToName: personName(assignTo, assigneeId || undefined),
        by: user?.name || "office",
      });
      alert(res.message);
      if (res.ok) {
        setInvSel("");
        try { await utils.order.list.invalidate(); } catch {}
      }
    } finally {
      setActivateBusy(false);
    }
  }

  function openWork(sr: StockReturn) {
    const order = all.find((o: any) => o.id == sr.orderId);
    setWorkOrder(order || null);
    const q: Record<number, string> = {};
    const r: Record<number, "credit" | "replacement"> = {};
    const rs: Record<number, string> = {};
    (order?.items || []).forEach((_: any, i: number) => { q[i] = ""; r[i] = "credit"; rs[i] = ""; });
    setQtys(q); setResolutions(r); setReasons(rs);
    setCustSig(null); setRepSig(null); setPhotos([]); setGeo(null);
    setWork(sr);
  }

  function captureGeo() {
    if (!navigator.geolocation) { alert("GPS is not available on this device."); return; }
    setGeoBusy(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const g = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        setGeo(g);
        setGeoBusy(false);
        if (work) returnGeoCheckIn(work, g).catch(() => {});
      },
      (err) => { setGeoBusy(false); alert("Could not get GPS: " + (err?.message || "unknown error")); },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  }

  async function handlePhoto(file?: File | null) {
    if (!file) return;
    try {
      const dataUrl = await compressImage(file);
      setPhotos((p) => [...p, dataUrl]);
    } catch {
      alert("Could not read that photo.");
    } finally {
      if (photoRef.current) photoRef.current.value = "";
    }
  }

  async function doCollect() {
    if (!work || !workOrder) return;
    const items: ReturnItem[] = Object.entries(qtys)
      .filter(([, v]) => v !== "" && Number(v) > 0)
      .map(([i, v]) => {
        const idx = Number(i);
        const line = (workOrder.items || [])[idx];
        return {
          itemIndex: idx,
          productId: line?.productId,
          productName: line?.productName,
          qty: Number(v),
          unitLabel: line?.unitLabel,
          reason: reasons[idx] || "stock return",
          resolution: (resolutions[idx] === "replacement" ? "replacement" : "credit") as "replacement" | "credit",
        };
      });
    if (!items.length) { alert("Enter a return quantity for at least one item."); return; }
    const uniq = new Set(items.map((i) => i.resolution));
    setCollectBusy(true);
    try {
      const res = await collectStockReturn({
        sr: work, items,
        resolution: uniq.size > 1 ? "mixed" : items[0].resolution,
        customerSignature: custSig || "",
        repSignature: repSig || "",
        photos,
        by: user?.name || "office",
      });
      alert(res.message);
      if (res.ok) {
        setWork(null); setWorkOrder(null);
        try { await utils.order.list.invalidate(); } catch {}
        try { await utils.stock.list.invalidate(); } catch {}
      }
    } finally {
      setCollectBusy(false);
    }
  }

  async function doFactory(sr: StockReturn) {
    if (!window.confirm("Confirm the returned stock physically arrived back at the factory?")) return;
    const res = await markStockReturnedAtFactory(sr, user?.name || "office");
    alert(res.message);
    if (res.ok) { try { await utils.order.list.invalidate(); } catch {} }
  }

  function openAlloc(sr: StockReturn) {
    setAllocFor(sr);
    setOutcome(sr.resolution || "credit");
    const order = all.find((o: any) => o.id == sr.orderId);
    setReplItems((sr.items || []).map((it) => ({
      productId: it.productId || (order?.items || [])[it.itemIndex]?.productId,
      productName: it.productName || (order?.items || [])[it.itemIndex]?.productName || "Item",
      qty: it.qty,
      unitPrice: (order?.items || [])[it.itemIndex]?.unitPrice || (order?.items || [])[it.itemIndex]?.price,
    })));
    setAllocNotes("");
  }

  async function doAllocate() {
    if (!allocFor) return;
    setAllocBusy(true);
    try {
      const res = await allocateReturnOutcome({
        sr: allocFor,
        outcome,
        replacementItems: outcome === "replacement" || outcome === "mixed" ? replItems.filter((i) => i.qty > 0) : undefined,
        notes: allocNotes || undefined,
        by: user?.name || "office",
      });
      alert(res.message);
      if (res.ok) {
        setAllocFor(null);
        try { await utils.order.list.invalidate(); } catch {}
      }
    } finally {
      setAllocBusy(false);
    }
  }

  const awaiting = returns.filter((r) => r.status === "awaiting_collection" || r.status === "checked_in");
  const collected = returns.filter((r) => r.status === "collected" || r.status === "returned_to_factory");
  const completed = returns.filter((r) => r.status === "completed").sort((a, b) => (b.completedAt || "").localeCompare(a.completedAt || ""));

  const st: Record<string, string> = {
    awaiting_collection: "Awaiting collection",
    checked_in: "Checked in",
    collected: "Collected — goods in holding",
    returned_to_factory: "Returned to factory",
    completed: "Completed",
  };

  return (
    <div className="card-surface overflow-hidden" style={{ borderLeft: "4px solid #D4A843" }}>
      <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
        <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
          <Undo2 className="w-4 h-4" style={{ color: "#D4A843" }} /> Stock Returns
        </div>
        <div className="text-[10px] font-body mt-1" style={{ color: "#8A8B8C" }}>
          Activate a return against an invoice → the assigned rep/driver collects at the customer (GPS + signatures + photo) → factory confirms return → office allocates credit note or replacement.
        </div>
      </div>

      {/* ---- SECTION 1: ACTIVATE ---- */}
      <div className="p-4 space-y-3" style={{ borderBottom: "1px solid #18191A" }}>
        <div className="text-[11px] font-body font-semibold" style={{ color: "#D4A843" }}>1 · Activate a return (office)</div>
        <div className="grid gap-3 md:grid-cols-4 items-end">
          <div className="md:col-span-2">
            <label className="label-text block mb-1 flex items-center gap-1"><FileTextMini /> Invoice *</label>
            <select value={invSel} onChange={(e) => setInvSel(e.target.value)} className="input-field w-full" style={{ fontSize: "0.8rem" }}>
              <option value="">Select invoice…</option>
              {eligibleInvoices.map((inv: any) => {
                const o = invoiceOrder(inv);
                const c = (customers || []).find((x: any) => x.id == (o?.customerId ?? inv.customerId));
                return (
                  <option key={inv.id} value={inv.invoiceNumber || inv.id}>
                    {inv.invoiceNumber || inv.id} — {c?.name || o?.customerName || "customer"} ({inv.status})
                  </option>
                );
              })}
            </select>
          </div>
          <div>
            <label className="label-text block mb-1">Collect by</label>
            <select value={assignTo} onChange={(e) => { setAssignTo(e.target.value as ReturnPerson); setAssigneeId(""); }} className="input-field w-full" style={{ fontSize: "0.8rem" }}>
              <option value="driver">Driver</option>
              <option value="rep">Sales rep</option>
              <option value="both">Rep + driver</option>
            </select>
          </div>
          <div>
            <label className="label-text block mb-1">Person (optional)</label>
            <select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} className="input-field w-full" style={{ fontSize: "0.8rem" }}>
              <option value="">Anyone</option>
              {roleUsers(assignTo).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </div>
        </div>
        <button type="button" disabled={activateBusy} onClick={doActivate} className="btn-primary text-xs" style={activateBusy ? { opacity: 0.6 } : {}}>
          <Undo2 className="w-3 h-3" /> {activateBusy ? "Activating..." : "Activate return — appears on their run"}
        </button>
      </div>

      {/* ---- SECTION 2: ACTIVE / COLLECT ---- */}
      <div className="p-4 space-y-3" style={{ borderBottom: "1px solid #18191A" }}>
        <div className="text-[11px] font-body font-semibold flex items-center gap-2" style={{ color: "#D4A843" }}>
          2 · Active returns ({awaiting.length}) <span className="text-[10px] font-normal" style={{ color: "#8A8B8C" }}>also on the assigned person's phone</span>
        </div>
        {awaiting.length === 0 && <div className="text-[11px] font-body" style={{ color: "#8A8B8C" }}>No active returns.</div>}
        {awaiting.map((sr) => (
          <div key={sr.id} className="rounded-lg p-3" style={{ backgroundColor: "#0A0A0B", border: "1px solid #1C1D1E" }}>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="min-w-0">
                <div className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{sr.orderNumber} · {sr.invoiceNumber}</div>
                <div className="text-xs text-[#E8E8E9] font-body">{sr.customerName || "Customer"}</div>
                <div className="text-[10px] text-[#8A8B8C] font-body">{st[sr.status]} · assigned to {sr.assignedToName} by {sr.assignedBy}</div>
              </div>
              {work?.id !== sr.id ? (
                <button type="button" className="btn-primary text-xs flex-shrink-0" onClick={() => openWork(sr)}>
                  <MapPin className="w-3 h-3" /> Collect at customer
                </button>
              ) : (
                <button type="button" className="btn-secondary text-xs flex-shrink-0" onClick={() => setWork(null)}>
                  <X className="w-3 h-3" /> Close
                </button>
              )}
            </div>

            {work?.id === sr.id && workOrder && (
              <div className="mt-3 space-y-3">
                {!geo ? (
                  <button type="button" disabled={geoBusy} onClick={captureGeo} className="btn-primary w-full justify-center text-xs" style={{ backgroundColor: "#6366F1", opacity: geoBusy ? 0.6 : 1 }}>
                    <LocateFixed className="w-3 h-3" /> {geoBusy ? "Getting GPS..." : "Check In at Customer (GPS)"}
                  </button>
                ) : (
                  <div className="p-2 rounded-lg flex items-center gap-2 text-[10px] font-body" style={{ backgroundColor: "rgba(99,102,241,0.08)", color: "#6366F1" }}>
                    <UserCheck className="w-3 h-3" /> Checked in at {geo.lat.toFixed(5)}, {geo.lng.toFixed(5)}
                  </div>
                )}

                <div className="space-y-2">
                  {(workOrder.items || []).map((it: any, i: number) => (
                    <div key={i} className="flex items-center gap-2 flex-wrap p-2 rounded" style={{ backgroundColor: "#101113", border: "1px solid #1C1D1E" }}>
                      <span className="flex-1 min-w-0 text-xs font-body truncate" style={{ color: "#E8E8E9" }}>{it.productName}</span>
                      <span className="text-[10px] font-mono-data text-[#8A8B8C]">invoiced {it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""}</span>
                      <input type="number" min={0} max={it.quantity} placeholder="return qty"
                        value={qtys[i] ?? ""}
                        onChange={(e) => setQtys((p) => ({ ...p, [i]: e.target.value }))}
                        className="input-field w-24 text-right" style={{ fontSize: "0.8rem", padding: "5px 8px" }} />
                      <select value={resolutions[i] || "credit"}
                        onChange={(e) => setResolutions((p) => ({ ...p, [i]: e.target.value as "credit" | "replacement" }))}
                        className="input-field w-36" style={{ fontSize: "0.8rem", padding: "5px 8px" }}>
                        <option value="credit">Credit note</option>
                        <option value="replacement">Replacement</option>
                      </select>
                      <input type="text" placeholder="reason (optional)"
                        value={reasons[i] ?? ""}
                        onChange={(e) => setReasons((p) => ({ ...p, [i]: e.target.value }))}
                        className="input-field flex-1 min-w-[140px]" style={{ fontSize: "0.75rem", padding: "5px 8px" }} />
                    </div>
                  ))}
                </div>

                <div className="grid gap-3 md:grid-cols-2">
                  <div>
                    <label className="label-text block mb-1 flex items-center gap-1"><PenLine className="w-3 h-3" /> Customer signature *</label>
                    <SignaturePad onChange={setCustSig} />
                  </div>
                  <div>
                    <label className="label-text block mb-1 flex items-center gap-1"><PenLine className="w-3 h-3" /> {user?.name || "Rep"} signature *</label>
                    <SignaturePad onChange={setRepSig} />
                  </div>
                </div>

                <div>
                  <label className="label-text block mb-1 flex items-center gap-1"><Camera className="w-3 h-3" /> Photo of returned stock *</label>
                  <div className="flex items-center gap-2 flex-wrap">
                    {photos.map((p, i) => (
                      <div key={i} className="relative">
                        <img src={p} alt="return" style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 6, border: "1px solid #2A2B2C" }} />
                        <button type="button" onClick={() => setPhotos((x) => x.filter((_, j) => j !== i))}
                          className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer"
                          style={{ backgroundColor: "#EF4444", color: "#fff" }}>
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                    <button type="button" onClick={() => photoRef.current?.click()}
                      className="rounded-md flex flex-col items-center justify-center cursor-pointer"
                      style={{ width: 72, height: 72, border: "2px dashed #2A2B2C", color: "#8A8B8C" }}>
                      <Camera className="w-4 h-4" />
                      <span className="text-[9px] mt-1">Add photo</span>
                    </button>
                  </div>
                </div>

                <button type="button" disabled={collectBusy} onClick={doCollect} className="btn-primary w-full justify-center" style={collectBusy ? { opacity: 0.6 } : {}}>
                  <CheckCircle className="w-4 h-4" />
                  {collectBusy ? "Saving..." : "Confirm collection — goods to holding area, credit note issued"}
                </button>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* ---- SECTION 3: COLLECTED → FACTORY + ALLOCATE ---- */}
      <div className="p-4 space-y-3" style={{ borderBottom: "1px solid #18191A" }}>
        <div className="text-[11px] font-body font-semibold flex items-center gap-2" style={{ color: "#D4A843" }}>
          3 · Goods back at factory — allocate outcome ({collected.length})
        </div>
        {collected.length === 0 && <div className="text-[11px] font-body" style={{ color: "#8A8B8C" }}>Nothing waiting on factory confirmation or allocation.</div>}
        {collected.map((sr) => (
          <div key={sr.id} className="rounded-lg p-3" style={{ backgroundColor: "#0A0A0B", border: "1px solid #1C1D1E" }}>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="min-w-0">
                <div className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{sr.orderNumber} · {sr.invoiceNumber}</div>
                <div className="text-xs text-[#E8E8E9] font-body">{sr.customerName || "Customer"} — {sr.items.reduce((s, i) => s + Number(i.qty), 0)} unit(s) returned · credit note {sr.creditNoteNumber || "—"}</div>
                <div className="text-[10px] text-[#8A8B8C] font-body">{st[sr.status]}{sr.factoryReceivedAt ? ` · received by ${sr.factoryReceivedBy}` : ""}{sr.collectedAt ? ` · collected ${new Date(sr.collectedAt).toLocaleString()}` : ""}</div>
              </div>
              <div className="flex gap-2 flex-shrink-0 flex-wrap">
                {sr.status === "collected" && (
                  <button type="button" className="btn-secondary text-xs" onClick={() => doFactory(sr)}>
                    <Package className="w-3 h-3" /> Stock returned
                  </button>
                )}
                <button type="button" className="btn-primary text-xs" onClick={() => openAlloc(sr)}>
                  <CheckCircle className="w-3 h-3" /> Allocate outcome
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* ---- SECTION 4: COMPLETED TRAIL ---- */}
      {completed.length > 0 && (
        <div className="p-4 space-y-2">
          <div className="text-[11px] font-body font-semibold flex items-center gap-2" style={{ color: "#8A8B8C" }}>
            <CheckCircle className="w-3 h-3" /> Completed returns ({completed.length})
          </div>
          {completed.slice(0, 10).map((sr) => (
            <div key={sr.id} className="rounded p-2 text-[11px] font-body flex items-center justify-between gap-2 flex-wrap" style={{ backgroundColor: "#0A0A0B", border: "1px solid #1C1D1E" }}>
              <div className="min-w-0">
                <span className="font-mono-data" style={{ color: "#D4A843" }}>{sr.orderNumber}</span>
                <span className="text-[#8A8B8C]"> — {sr.outcome?.kind === "replacement" ? `replacement${sr.outcome.replacementOrderNumber ? ` (${sr.outcome.replacementOrderNumber})` : " (manual order)"}` : sr.outcome?.kind === "mixed" ? "mixed" : "credit"}</span>
                {sr.creditNoteNumber && <span className="text-[#8A8B8C]"> · {sr.creditNoteNumber}</span>}
              </div>
              <span className="text-[10px] text-[#8A8B8C]">{sr.completedAt ? new Date(sr.completedAt).toLocaleString() : ""}</span>
            </div>
          ))}
        </div>
      )}

      {/* ---- ALLOCATION MODAL ---- */}
      {allocFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: "rgba(0,0,0,0.75)" }}>
          <div className="card-surface w-full max-w-lg p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="font-body font-semibold text-white text-sm">Allocate return — {allocFor.orderNumber}</div>
              <button type="button" onClick={() => setAllocFor(null)} className="btn-secondary text-xs"><X className="w-3 h-3" /></button>
            </div>
            <div className="text-[11px] font-body" style={{ color: "#8A8B8C" }}>
              Credit note {allocFor.creditNoteNumber || "—"} was issued at collection. Choose how to resolve the return:
            </div>
            <div className="grid gap-2 md:grid-cols-3">
              {(["credit", "replacement", "mixed"] as const).map((k) => (
                <button key={k} type="button" onClick={() => setOutcome(k)}
                  className="p-2 rounded-lg text-xs font-body text-left"
                  style={{
                    border: outcome === k ? "1px solid #D4A843" : "1px solid #1C1D1E",
                    backgroundColor: outcome === k ? "rgba(212,168,67,0.08)" : "#0A0A0B",
                    color: outcome === k ? "#D4A843" : "#8A8B8C",
                  }}>
                  <div className="font-semibold" style={{ textTransform: "capitalize" }}>{k}</div>
                  <div className="text-[10px] mt-1">
                    {k === "credit" ? "Apply the credit note to the invoice" : k === "replacement" ? "Replacement stock for the customer" : "Both"}
                  </div>
                </button>
              ))}
            </div>

            {(outcome === "replacement" || outcome === "mixed") && (
              <div className="space-y-2">
                <div className="text-[10px] font-body flex items-center gap-1" style={{ color: "#8A8B8C" }}>
                  <AlertTriangle className="w-3 h-3" /> Same items → a replacement order is auto-created (pending, normal process). Different items → create the order manually; the credit note covers the returned value on the original invoice.
                </div>
                {replItems.map((it, i) => (
                  <div key={i} className="flex items-center gap-2 flex-wrap p-2 rounded" style={{ backgroundColor: "#0A0A0B", border: "1px solid #1C1D1E" }}>
                    <span className="flex-1 min-w-0 text-xs font-body truncate" style={{ color: "#E8E8E9" }}>{it.productName}</span>
                    <input type="number" min={0} value={it.qty}
                      onChange={(e) => setReplItems((p) => p.map((x, j) => j === i ? { ...x, qty: Number(e.target.value) } : x))}
                      className="input-field w-24 text-right" style={{ fontSize: "0.8rem", padding: "5px 8px" }} />
                  </div>
                ))}
              </div>
            )}

            <textarea value={allocNotes} onChange={(e) => setAllocNotes(e.target.value)}
              placeholder="Notes for the file (optional)" rows={2}
              className="input-field w-full" style={{ fontSize: "0.8rem" }} />

            <button type="button" disabled={allocBusy} onClick={doAllocate} className="btn-primary w-full justify-center" style={allocBusy ? { opacity: 0.6 } : {}}>
              <CheckCircle className="w-4 h-4" /> {allocBusy ? "Saving..." : "Confirm allocation"}
            </button>
          </div>
        </div>
      )}

      <input ref={photoRef} type="file" accept="image/*" className="hidden" onChange={(e) => handlePhoto(e.target.files?.[0])} />
    </div>
  );
}

function FileTextMini() {
  return (
    <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" />
    </svg>
  );
}
