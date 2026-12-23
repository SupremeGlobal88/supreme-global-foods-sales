import { useState, useRef, useEffect } from "react";
import { trpc } from "@/providers/trpc";
import { reloadFromStorage, generateInvoiceForOrder, dataService } from "@/lib/dataService";
import { pushOrder, uploadOrderPhoto } from "@/lib/firebaseSync";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";
import { useAuth } from "@/hooks/useAuth";
import { confirmAmendment, reviewShortStockReport, buildOrderTrail, resolveDeliveryException, reviewDoorReturn } from "@/lib/factoryScenarios";
import {
  Camera, CheckCircle, FileText, FlaskConical, MessageCircle, Mail,
  Navigation, X, AlertTriangle, Truck, Pencil, History, RotateCcw, Ban, Warehouse,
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
  // COLLECT AT FACTORY: ready orders the customer collects themselves. They never
  // go on the trip sheet; the office/factory records the collection (signature +
  // optional photo) in the section below the dispatch list.
  const collectOrders = all
    .filter((o: any) => o.orderType !== "quote" && o.orderType !== "sample" && o.collectionMethod === "customer_collect" && (o.status === "ready" || o.status === "delivering"))
    .sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  const updateOrder = trpc.order.update.useMutation();

  function getCustomer(id: any) {
    return (customers || []).find((c: any) => c.id == id);
  }
  const [collectingFor, setCollectingFor] = useState<any | null>(null);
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
      // Downscale to keep the record light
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
        updatedAt: now,
      };
      if (collectPhoto) payload.collectionPhoto = collectPhoto;
      await updateOrder.mutateAsync({ id: collectingFor.id, data: payload });
      try { await pushOrder({ ...collectingFor, ...payload }); } catch (e: any) { console.warn("[collect] push:", e?.message); }
      try { await utils.order.list.invalidate(); } catch {}
      try { reloadFromStorage(["sgf_orders"]); } catch {}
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

  function invoiceFor(orderId: any) {
    return (invoices || []).find((inv: any) => inv.orderId == orderId && inv.status !== "cancelled");
  }
  // Draft invoices still block "Generate Invoices" (they exist) but the office
  // may still want to view/print or re-finalize them — so only lock the
  // checkbox once an invoice has actually been sent/finalized.
  function isInvoiceFinal(inv: any) {
    return !!inv && ["sent", "paid", "partial"].includes(inv.status);
  }

  function toggleChecked(id: any) {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  /** Generate SGF invoices for every selected ready order (samples excluded —
   * samples are zero-value and invoiced at creation). Idempotent per order:
   * if an SGF invoice already exists for the order, the invoice engine
   * rebalance-updates it in place (new totals from the order's current items)
   * instead of creating a second one. */
  async function generateInvoices() {
    if (checkedIds.size === 0) { alert("Select at least one order first."); return; }
    // Only orders with NO invoice at all are "new" invoice candidates.
    // Draft invoices are intentionally excluded from re-generation — the
    // office can view/print them from the Invoices page; re-generating a
    // draft here would only restate the same totals.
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
