import { useState, useRef } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import {
  activateStockReturn, collectStockReturn, markStockReturnedAtFactory,
  allocateReturnOutcome, returnGeoCheckIn, returnsByStatus,
  type StockReturn, type ReturnItem, type ReturnPerson,
} from "@/lib/returnWorkflow";
import { Undo2, MapPin, LocateFixed, PenLine, Camera, CheckCircle, Package, X, UserCheck } from "lucide-react";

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

/** Touch/mouse signature pad (same pattern as delivery / samples views). */
function SignaturePad({ onChange, label }: { onChange: (dataUrl: string | null) => void; label: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const dirtyRef = useRef(false);
  const lastRef = useRef<{ x: number; y: number } | null>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 560, h: 180 });

  function setup() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const parent = canvas.parentElement;
    const w = parent ? Math.max(320, parent.clientWidth - 2) : 560;
    canvas.width = w;
    canvas.height = 180;
    setSize({ w, h: 180 });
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
  useState(() => { setTimeout(setup, 0); });

  function getPos(e: React.PointerEvent) {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  function start(e: React.PointerEvent) {
    setup();
    drawingRef.current = true;
    dirtyRef.current = true;
    lastRef.current = getPos(e);
    (e.target as Element).setPointerCapture?.(e.pointerId);
  }
  function move(e: React.PointerEvent) {
    if (!drawingRef.current || !lastRef.current) return;
    const ctx = canvasRef.current!.getContext("2d")!;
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
          style={{ display: "block", width: "100%", height: size.h, cursor: "crosshair", touchAction: "none" }}
        />
      </div>
      <div className="flex items-center justify-between mt-1">
        <span className="text-xs text-[#8A8B8C]">{label}</span>
        <button type="button" onClick={clear} className="text-xs text-[#8A8B8C] hover:text-white cursor-pointer">Clear</button>
      </div>
    </div>
  );
}

/** Pick from the sgf_users list — admins AND reps AND drivers. */
function PersonPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { data: users } = trpc.user.list.useQuery(undefined, { staleTime: 30000 });
  const opts = ((users as any[]) || []).filter((u: any) => u.active !== false && u.name);
  return (
    <select className="input-field" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Select person…</option>
      {opts.map((u: any) => (
        <option key={u.id} value={u.name}>{u.name} — {u.role || "user"}</option>
      ))}
    </select>
  );
}

export default function StockReturnsPanel() {
  const { user } = useAuth();
  const utils = trpc.useUtils();
  const { data: orders } = trpc.order.list.useQuery(undefined, { refetchInterval: 8000 });
  const { data: invoices = [] } = trpc.invoice.list.useQuery();
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });

  const groups = returnsByStatus();
  const awaiting = groups.awaiting_collection || [];
  const checkedIn = groups.checked_in || [];
  const collected = groups.collected || [];
  const returned = groups.returned_to_factory || [];
  const completed = groups.completed || [];

  const [activateFor, setActivateFor] = useState<any | null>(null);
  const [activateInv, setActivateInv] = useState("");
  const [assignTo, setAssignTo] = useState<ReturnPerson>("rep");
  const [assignName, setAssignName] = useState("");
  const [actBusy, setActBusy] = useState(false);

  const [workSr, setWorkSr] = useState<StockReturn | null>(null);
  const [workOrder, setWorkOrder] = useState<any | null>(null);
  const [selItems, setSelItems] = useState<Record<number, { qty: string; reason: string; resolution: string }>>({});
  const [custSig, setCustSig] = useState<string | null>(null);
  const [repSig, setRepSig] = useState<string | null>(null);
  const [photos, setPhotos] = useState<string[]>([]);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [geo, setGeo] = useState<{ lat: number; lng: number } | null>(null);
  const [geoBusy, setGeoBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const photoRef = useRef<HTMLInputElement>(null);

  const [allocSr, setAllocSr] = useState<StockReturn | null>(null);
  const [allocKind, setAllocKind] = useState<"credit" | "replacement" | "mixed">("credit");
  const [replItems, setReplItems] = useState<{ productId: string; productName: string; qty: string; unitPrice: string }[]>([]);
  const [allocBusy, setAllocBusy] = useState(false);

  function invalidateAll() {
    try { utils.order.list.invalidate(); } catch {}
    try { utils.invoice.list.invalidate(); } catch {}
    try { utils.stock.list.invalidate(); } catch {}
  }

  function getOrder(id: any) { return (orders || []).find((o: any) => o.id == id); }
  function getCustomer(id: any) { return (customers || []).find((c: any) => c.id == id); }

  // Invoices eligible for return activation: generated, not cancelled.
  const eligibleInvoices = (invoices as any[]).filter((i: any) => i.status !== "cancelled" && i.status !== "canceled" && i.orderId);

  async function doActivate(order: any) {
    if (!activateInv) { alert("Select the invoice for this return."); return; }
    setActBusy(true);
    const res = await activateStockReturn({
      orderId: order.id,
      invoiceNumber: activateInv,
      assignedTo: assignTo,
      assignedToName: assignName || undefined,
      by: user?.name || "office",
    });
    setActBusy(false);
    alert(res.message);
    if (res.ok) { setActivateFor(null); setActivateInv(""); setAssignName(""); invalidateAll(); }
  }

  async function doGeo() {
    if (!navigator.geolocation) { alert("GPS unavailable on this device."); return; }
    setGeoBusy(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => { setGeo({ lat: pos.coords.latitude, lng: pos.coords.longitude }); setGeoBusy(false); },
      (err) => { setGeoBusy(false); alert("GPS failed: " + (err?.message || "unknown")); },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  }

  async function doCollect() {
    if (!workSr || !workOrder) return;
    const items: ReturnItem[] = Object.entries(selItems)
      .filter(([, v]) => v.qty !== "" && Number(v.qty) > 0)
      .map(([i, v]) => {
        const src = (workOrder.items || [])[Number(i)];
        return {
          itemIndex: Number(i),
          productId: src?.productId,
          productName: src?.productName,
          qty: Number(v.qty),
          unitLabel: src?.unitLabel,
          reason: v.reason.trim(),
          resolution: v.resolution === "replacement" ? "replacement" : "credit",
        };
      });
    if (!items.length) { alert("Enter a return quantity for at least one item."); return; }
    const resolutions = new Set(items.map((i) => i.resolution));
    const resolution = resolutions.size > 1 ? "mixed" : (items[0].resolution as "replacement" | "credit");
    setBusy(true);
    const res = await collectStockReturn({
      sr: workSr, items, resolution,
      customerSignature: custSig || "", repSignature: repSig || "",
      photos, by: user?.name || "office",
    });
    setBusy(false);
    alert(res.message);
    if (res.ok) {
      if (geo && workSr) await returnGeoCheckIn({ ...workSr, status: "collected" }, geo).catch(() => {});
      setWorkSr(null); setWorkOrder(null); setSelItems({}); setCustSig(null); setRepSig(null); setPhotos([]); setGeo(null);
      invalidateAll();
    }
  }

  async function doFactory(sr: StockReturn) {
    const res = await markStockReturnedAtFactory(sr, user?.name || "office");
    alert(res.message);
    if (res.ok) invalidateAll();
  }

  async function doAllocate() {
    if (!allocSr) return;
    setAllocBusy(true);
    const res = await allocateReturnOutcome({
      sr: allocSr,
      outcome: allocKind,
      replacementItems: replItems
        .filter((r) => r.productId && r.qty !== "" && Number(r.qty) > 0)
        .map((r) => ({ productId: r.productId, productName: r.productName, qty: Number(r.qty), unitPrice: Number(r.unitPrice || 0) })),
      by: user?.name || "office",

    });
    setAllocBusy(false);
    alert(res.message);
    if (res.ok) { setAllocSr(null); setReplItems([]); invalidateAll(); }
  }

  function addReplItem() {
    setReplItems((p) => [...p, { productId: "", productName: "", qty: "1", unitPrice: "" }]);
  }

  async function handlePhoto(file?: File | null) {
    if (!file) return;
    setPhotoBusy(true);
    try {
      const dataUrl = await compressImage(file);
      setPhotos((p) => [...p, dataUrl]);
    } catch {
      alert("Could not read that photo.");
    } finally {
      setPhotoBusy(false);
      if (photoRef.current) photoRef.current.value = "";
    }
  }

  function openWork(sr: StockReturn) {
    const o = getOrder(sr.orderId);
    setWorkSr(sr); setWorkOrder(o || null);
    const q: any = {};
    (o?.items || []).forEach((_: any, i: number) => { q[i] = { qty: "", reason: "", resolution: "credit" }; });
    setSelItems(q); setCustSig(null); setRepSig(null); setPhotos([]); setGeo(null);
  }

  const style = {
    section: { borderBottom: "1px solid #18191A" } as any,
    head: { color: "#D4A843" } as any,
    badge: (txt: string, color: string, bg: string) => (
      <span className="text-[9px] font-body px-1.5 py-0.5 rounded" style={{ backgroundColor: bg, color }}>{txt}</span>
    ),
  };

  const statusBadge = (sr: StockReturn) => {
    switch (sr.status) {
      case "awaiting_collection": return style.badge("awaiting collection", "#D4A843", "rgba(212,168,67,0.15)");
      case "checked_in": return style.badge("checked in at customer", "#6366F1", "rgba(99,102,241,0.15)");
      case "collected": return style.badge("collected — en route to factory", "#3B82F6", "rgba(59,130,246,0.15)");
      case "returned_to_factory": return style.badge("returned to factory — allocate", "#EF4444", "rgba(239,68,68,0.15)");
      default: return style.badge("completed", "#4ADE80", "rgba(74,222,128,0.15)");
    }
  };

  const renderSrRow = (sr: StockReturn, actions: React.ReactNode) => {
    const o = getOrder(sr.orderId);
    const cust = getCustomer(sr.customerId);
    return (
      <div key={sr.id} className="px-4 py-3" style={style.section}>
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <div className="font-mono-data text-xs flex items-center gap-2 flex-wrap" style={style.head}>
              {sr.orderNumber} · {sr.invoiceNumber} {statusBadge(sr)}
            </div>
            <div className="text-xs text-[#E8E8E9] font-body">{cust?.name || sr.customerName || "N/A"}</div>
            <div className="text-[10px] text-[#8A8B8C] font-body">
              assigned to {sr.assignedToName || sr.assignedTo} by {sr.assignedBy} · {new Date(sr.createdAt).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" })}
              {sr.items?.length ? ` · ${sr.items.reduce((s, i) => s + Number(i.qty), 0)} unit(s)` : ""}
              {sr.creditNoteNumber ? ` · CN ${sr.creditNoteNumber}` : ""}
            </div>
            {o && (
              <div className="text-[10px] text-[#5A5B5C] font-body mt-0.5">
                {(o.items || []).map((it: any) => `${it.quantity}${it.unitLabel ? " " + it.unitLabel : ""} × ${it.productName}`).join(", ")}
              </div>
            )}
          </div>
          <div className="flex gap-2 flex-wrap flex-shrink-0">{actions}</div>
        </div>
      </div>
    );
  };

  return (
    <div className="card-surface overflow-hidden mt-6" style={{ borderLeft: "4px solid #D4A843" }}>
      <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
        <div className="font-body font-semibold text-white text-sm flex items-center gap-2">
          <Undo2 className="w-4 h-4" style={{ color: "#D4A843" }} /> Stock returns — invoice-based
          <span className="text-[10px] font-body font-normal ml-2" style={{ color: "#8A8B8C" }}>
            activate on an invoice → collect at customer (GPS + signatures + photo) → factory confirms → office allocates credit or replacement
          </span>
        </div>
      </div>

      {/* ACTIVATE */}
      <div className="px-4 py-3" style={{ borderBottom: "1px solid #18191A", backgroundColor: "rgba(212,168,67,0.04)" }}>
        <div className="text-[10px] font-body mb-2" style={{ color: "#D4A843" }}>1 · ACTIVATE A RETURN — pick an invoice and choose who collects (sales rep, driver, or both)</div>
        {!activateFor ? (
          <button type="button" className="btn-secondary text-xs" style={{ borderColor: "rgba(212,168,67,0.4)", color: "#D4A843" }}
            onClick={() => setActivateFor({})}>
            <Undo2 className="w-3 h-3" /> Activate return on an invoice…
          </button>
        ) : (
          <div className="space-y-2 p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B", border: "1px solid #222324" }}>
            <div>
              <label className="label-text block mb-1">Invoice *</label>
              <select className="input-field" value={activateInv} onChange={(e) => setActivateInv(e.target.value)}>
                <option value="">Select invoice…</option>
                {eligibleInvoices.map((i: any) => {
                  const o = getOrder(i.orderId);
                  return (
                    <option key={i.id} value={i.invoiceNumber}>
                      {i.invoiceNumber} — {(o?.customerName || getCustomer(i.customerId)?.name || "customer")} · R {Number(i.total ?? o?.total ?? 0).toLocaleString("en-ZA")}
                    </option>
                  );
                })}
              </select>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <div>
                <label className="label-text block mb-1">Collect by *</label>
                <select className="input-field" value={assignTo} onChange={(e) => setAssignTo(e.target.value as ReturnPerson)}>
                  <option value="rep">Sales rep</option>
                  <option value="driver">Driver</option>
                  <option value="both">Both (rep + driver)</option>
                </select>
              </div>
              <div>
                <label className="label-text block mb-1">Person (appears on their run)</label>
                <PersonPicker value={assignName} onChange={setAssignName} />
              </div>
            </div>
            <div className="flex gap-2">
              <button type="button" disabled={actBusy} className="btn-primary text-xs" onClick={() => {
                const inv = eligibleInvoices.find((i: any) => i.invoiceNumber === activateInv);
                const o = inv ? getOrder(inv.orderId) : null;
                if (!o) { alert("Could not find the order for this invoice."); return; }
                doActivate(o);
              }}>
                <CheckCircle className="w-3 h-3" /> {actBusy ? "Saving..." : "Activate return"}
              </button>
              <button type="button" className="btn-secondary text-xs" onClick={() => { setActivateFor(null); setActivateInv(""); }}>
                <X className="w-3 h-3" /> Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ACTIVE (awaiting + checked in) */}
      {(awaiting.length > 0 || checkedIn.length > 0) && (
        <>
          <div className="px-4 py-2 text-[10px] font-body" style={{ color: "#8A8B8C", borderBottom: "1px solid #18191A" }}>
            2 · ACTIVE — waiting for collection at the customer
          </div>
          {[...awaiting, ...checkedIn].map((sr) => renderSrRow(sr, (
            <>
              <button type="button" className="btn-primary text-xs" onClick={() => openWork(sr)}>
                <MapPin className="w-3 h-3" /> Collect at customer
              </button>
            </>
          )))}
        </>
      )}

      {/* COLLECTED / RETURNED — factory + office actions */}
      {(collected.length > 0 || returned.length > 0) && (
        <>
          <div className="px-4 py-2 text-[10px] font-body" style={{ color: "#8A8B8C", borderBottom: "1px solid #18191A" }}>
            3 · COLLECTED — factory confirms physical return, office allocates the outcome
          </div>
          {[...collected, ...returned].map((sr) => renderSrRow(sr, (
            <>
              {sr.status === "collected" && (
                <button type="button" className="btn-secondary text-xs" style={{ borderColor: "rgba(59,130,246,0.4)", color: "#3B82F6" }}
                  onClick={() => doFactory(sr)}>
                  <Package className="w-3 h-3" /> Stock returned
                </button>
              )}
              <button type="button" className="btn-primary text-xs"
                onClick={() => { setAllocSr(sr); setAllocKind(sr.resolution === "replacement" ? "replacement" : "credit"); setReplItems([]); }}>
                <CheckCircle className="w-3 h-3" /> Allocate outcome
              </button>
            </>
          )))}
        </>
      )}

      {/* COMPLETED TRAIL */}
      {completed.length > 0 && (
        <>
          <div className="px-4 py-2 text-[10px] font-body" style={{ color: "#8A8B8C", borderBottom: "1px solid #18191A" }}>
            4 · COMPLETED RETURNS
          </div>
          {completed.slice(0, 10).map((sr: any) => renderSrRow(sr, (
            <span className="text-[10px] font-body" style={{ color: "#4ADE80" }}>
              {sr.outcome?.kind === "replacement" && sr.outcome.replacementOrderNumber ? `replacement ${sr.outcome.replacementOrderNumber}` : ""}
              {sr.outcome?.kind === "credit" ? `credit ${sr.creditNoteNumber || ""} applied` : ""}
              {sr.outcome?.kind === "mixed" ? `credit + replacement (${sr.outcome.replacementOrderNumber || "manual order"})` : ""}
            </span>
          )))}
        </>
      )}

      {/* WORK MODAL — collect at customer */}
      {workSr && workOrder && (
        <div className="px-4 py-3" style={{ backgroundColor: "rgba(99,102,241,0.04)", borderBottom: "1px solid #18191A" }}>
          <div className="flex items-center justify-between mb-2">
            <div className="text-xs font-body font-semibold" style={{ color: "#6366F1" }}>
              Collect return — {workSr.orderNumber} at {getCustomer(workSr.customerId)?.name || workSr.customerName}
            </div>
            <button type="button" className="text-[10px] font-body" style={{ color: "#8A8B8C" }} onClick={() => setWorkSr(null)}>
              <X className="w-3 h-3" /> Close
            </button>
          </div>

          {!geo ? (
            <button type="button" disabled={geoBusy} onClick={doGeo} className="btn-primary w-full justify-center text-xs mb-3"
              style={{ backgroundColor: "#6366F1", opacity: geoBusy ? 0.6 : 1 }}>
              <LocateFixed className="w-3 h-3" /> {geoBusy ? "Getting GPS..." : "Check in at customer (GPS)"}
            </button>
          ) : (
            <div className="p-2 rounded-lg mb-3 flex items-center gap-2 text-[10px] font-body" style={{ backgroundColor: "rgba(99,102,241,0.08)", color: "#6366F1" }}>
              <UserCheck className="w-3 h-3" /> Checked in at {geo.lat.toFixed(5)}, {geo.lng.toFixed(5)}
            </div>
          )}

          <div className="space-y-2 mb-3">
            {(workOrder.items || []).map((it: any, i: number) => (
              <div key={i} className="flex items-center gap-2 flex-wrap p-2 rounded" style={{ backgroundColor: "#0A0A0B", border: "1px solid #1C1D1E" }}>
                <span className="flex-1 min-w-0 text-xs font-body truncate" style={{ color: "#E8E8E9" }}>{it.productName}</span>
                <span className="text-[10px] font-mono-data text-[#8A8B8C]">delivered {it.quantity}{it.unitLabel ? ` ${it.unitLabel}` : ""}</span>
                <input type="number" min={0} max={it.quantity} placeholder="return qty"
                  value={selItems[i]?.qty ?? ""}
                  onChange={(e) => setSelItems((p) => ({ ...p, [i]: { ...(p[i] || { reason: "", resolution: "credit" }), qty: e.target.value } }))}
                  className="input-field w-24 text-right" style={{ fontSize: "0.8rem", padding: "5px 8px" }} />
                <select value={selItems[i]?.resolution || "credit"}
                  onChange={(e) => setSelItems((p) => ({ ...p, [i]: { ...(p[i] || { qty: "", reason: "" }), resolution: e.target.value } }))}
                  className="input-field w-36" style={{ fontSize: "0.8rem", padding: "5px 8px" }}>
                  <option value="credit">Credit note</option>
                  <option value="replacement">Replacement</option>
                </select>
                <input placeholder="reason (damaged / wrong item…)"
                  value={selItems[i]?.reason ?? ""}
                  onChange={(e) => setSelItems((p) => ({ ...p, [i]: { ...(p[i] || { qty: "", resolution: "credit" }), reason: e.target.value } }))}
                  className="input-field flex-1 min-w-40" style={{ fontSize: "0.8rem", padding: "5px 8px" }} />
              </div>
            ))}
          </div>

          <div className="grid gap-3 md:grid-cols-2 mb-3">
            <div>
              <label className="label-text block mb-1 flex items-center gap-1"><PenLine className="w-3 h-3" /> Customer signature *</label>
              <SignaturePad onChange={setCustSig} label="Customer signs the return" />
            </div>
            <div>
              <label className="label-text block mb-1 flex items-center gap-1"><PenLine className="w-3 h-3" /> Rep / driver signature *</label>
              <SignaturePad onChange={setRepSig} label={`${user?.name || "Rep"} signs`} />
            </div>
          </div>

          <div className="mb-3">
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
              <button type="button" disabled={photoBusy} onClick={() => photoRef.current?.click()}
                className="rounded-md flex flex-col items-center justify-center cursor-pointer"
                style={{ width: 72, height: 72, border: "2px dashed #2A2B2C", color: "#8A8B8C", opacity: photoBusy ? 0.5 : 1 }}>
                <Camera className="w-4 h-4" />
                <span className="text-[9px] mt-1">{photoBusy ? "..." : "Add photo"}</span>
              </button>
            </div>
          </div>

          <button type="button" disabled={busy} onClick={doCollect} className="btn-primary w-full justify-center"
            style={busy ? { opacity: 0.6 } : {}}>
            <CheckCircle className="w-4 h-4" />
            {busy ? "Saving..." : "Confirm collection — goods to holding area, credit note issued"}
          </button>
        </div>
      )}

      {/* ALLOCATE MODAL */}
      {allocSr && (
        <div className="px-4 py-3" style={{ backgroundColor: "rgba(74,222,128,0.03)", borderBottom: "1px solid #18191A" }}>
          <div className="flex items-center justify-between mb-2">
            <div className="text-xs font-body font-semibold" style={{ color: "#4ADE80" }}>
              Allocate outcome — {allocSr.orderNumber} · {allocSr.invoiceNumber} {allocSr.creditNoteNumber ? `· CN ${allocSr.creditNoteNumber}` : ""}
            </div>
            <button type="button" className="text-[10px] font-body" style={{ color: "#8A8B8C" }} onClick={() => setAllocSr(null)}>
              <X className="w-3 h-3" /> Close
            </button>
          </div>

          <div className="grid gap-3 md:grid-cols-3 mb-3">
            {(["credit", "replacement", "mixed"] as const).map((k) => (
              <button key={k} type="button" onClick={() => setAllocKind(k)}
                className="p-3 rounded-lg text-left cursor-pointer"
                style={{
                  border: `2px solid ${allocKind === k ? "#4ADE80" : "#2A2B2C"}`,
                  backgroundColor: allocKind === k ? "rgba(74,222,128,0.06)" : "transparent",
                }}>
                <div className="text-xs font-body font-semibold" style={{ color: allocKind === k ? "#4ADE80" : "#E8E8E9" }}>
                  {k === "credit" ? "Credit note" : k === "replacement" ? "Replacement stock" : "Mixed (credit + replacement)"}
                </div>
                <div className="text-[10px] font-body mt-1" style={{ color: "#8A8B8C" }}>
                  {k === "credit"
                    ? `Apply ${allocSr.creditNoteNumber || "the credit note"} to ${allocSr.invoiceNumber} — standard accounting.`
                    : k === "replacement"
                      ? "Same items: auto-create a new order (standard process). Different items: create it manually — the credit covers the returned value."
                      : "Part credit, part replacement."}
                </div>
              </button>
            ))}
          </div>

          {(allocKind === "replacement" || allocKind === "mixed") && (
            <div className="mb-3 space-y-2">
              <div className="text-[10px] font-body" style={{ color: "#8A8B8C" }}>
                Replacement items (leave empty to create the replacement order manually):
              </div>
              {replItems.map((r, i) => (
                <div key={i} className="flex items-center gap-2 flex-wrap">
                  <input placeholder="Product ID" value={r.productId}
                    onChange={(e) => setReplItems((p) => p.map((x, j) => j === i ? { ...x, productId: e.target.value } : x))}
                    className="input-field w-24" style={{ fontSize: "0.8rem", padding: "5px 8px" }} />
                  <input placeholder="Product name" value={r.productName}
                    onChange={(e) => setReplItems((p) => p.map((x, j) => j === i ? { ...x, productName: e.target.value } : x))}
                    className="input-field flex-1 min-w-40" style={{ fontSize: "0.8rem", padding: "5px 8px" }} />
                  <input type="number" min={1} placeholder="Qty" value={r.qty}
                    onChange={(e) => setReplItems((p) => p.map((x, j) => j === i ? { ...x, qty: e.target.value } : x))}
                    className="input-field w-20 text-right" style={{ fontSize: "0.8rem", padding: "5px 8px" }} />
                  <input type="number" min={0} placeholder="Unit price" value={r.unitPrice}
                    onChange={(e) => setReplItems((p) => p.map((x, j) => j === i ? { ...x, unitPrice: e.target.value } : x))}
                    className="input-field w-24 text-right" style={{ fontSize: "0.8rem", padding: "5px 8px" }} />
                  <button type="button" className="btn-secondary text-xs" onClick={() => setReplItems((p) => p.filter((_, j) => j !== i))}>
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
              <button type="button" className="btn-secondary text-xs" onClick={addReplItem}>+ Add replacement item</button>
            </div>
          )}

          <button type="button" disabled={allocBusy} onClick={doAllocate} className="btn-primary w-full justify-center"
            style={allocBusy ? { opacity: 0.6 } : {}}>
            <CheckCircle className="w-4 h-4" />
            {allocBusy ? "Saving..." : "Confirm allocation"}
          </button>
        </div>
      )}

      <input ref={photoRef} type="file" accept="image/*" className="hidden" onChange={(e) => handlePhoto(e.target.files?.[0])} />
    </div>
  );
}
