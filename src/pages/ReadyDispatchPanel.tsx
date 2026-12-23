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
import CollectAtFactorySection from "@/components/CollectAtFactory";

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
  const [flagBusyId, setFlagBusyId] = useState<any | null>(null);

  /** Flag (or unflag) an order as collect-at-factory. Flagged orders leave the
   * dispatch board and the trip sheet — the customer collects at the factory
   * and signs on collection. */
  async function toggleCollectAtFactory(o: any) {
    const turningOn = o.collectionMethod !== "customer_collect";
    if (!turningOn && !window.confirm("Remove the collect-at-factory flag? The order goes back on the trip sheet.")) return;
    setFlagBusyId(o.id);
    try {
      const now = new Date().toISOString();
      const payload: any = {
        collectionMethod: turningOn ? "customer_collect" : "delivery",
        updatedAt: now,
      };
      await updateOrder.mutateAsync({ id: o.id, data: payload });
      try { await pushOrder({ ...o, ...payload }); } catch (e: any) { console.warn("[collect-flag] push:", e?.message); }
      try { await utils.order.list.invalidate(); } catch {}
      try { reloadFromStorage(["sgf_orders"]); } catch {}
      setCheckedIds((prev) => { const n = new Set(prev); n.delete(o.id); return n; });
    } catch (e: any) {
      console.warn("[collect-flag]:", e?.message);
      alert("Could not update the collection method — please try again.");
    } finally {
      setFlagBusyId(null);
    }
  }

  function getCustomer(id: any) {
    return (customers || []).find((c: any) => c.id == id);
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
    // Draft invoices are included: the invoice engine rebalance-updates an
    // existing draft in place instead of duplicating it, so the office can
    // finalize a draft straight from here. Only FINAL invoices are skipped.
    const targets = readyOrders.filter((o: any) => checkedIds.has(o.id) && !isInvoiceFinal(invoiceFor(o.id)));
    if (targets.length === 0) { alert("Every selected order already has a final invoice."); return; }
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

  async function handlePhoto(file: File | undefined) {
    const order = photoTargetRef.current;
    if (!file || !order) return;
    setPhotoBusyId(order.id);
    try {
      const reader = new FileReader();
      const dataUrl = await new Promise<string>((res, rej) => {
        reader.onload = () => res(reader.result as string);
        reader.onerror = rej;
        reader.readAsDataURL(file);
      });
      // Downscale the image to keep the record light
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = dataUrl; });
      const canvas = document.createElement("canvas");
      const maxDim = 800;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
      const small = canvas.toDataURL("image/jpeg", 0.75);

      const updated = dataService.order.getById(order.id);
      if (updated) {
        await uploadOrderPhoto(order.id, small);
        await pushOrder({ ...updated, dispatchPhoto: small, updatedAt: new Date().toISOString() });
        const inv = invoiceFor(order.id);
        if (inv) {
          await utils.invoice.update.mutateAsync({ id: inv.id, data: { photoUrl: small, updatedAt: new Date().toISOString() } }).catch(() => {});
        }
        try { await utils.order.list.invalidate(); } catch {}
        try { reloadFromStorage(["sgf_orders"]); } catch {}
      }
    } catch (e: any) {
      console.warn("[Dispatch] photo:", e?.message);
      alert("Could not save the photo — please try again.");
    } finally {
      setPhotoBusyId(null);
      if (photoFileRef.current) photoFileRef.current.value = "";
    }
  }
