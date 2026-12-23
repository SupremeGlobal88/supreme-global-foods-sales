import { useState } from "react";
import { trpc } from "@/providers/trpc";
import { reloadFromStorage, generateInvoiceForOrder } from "@/lib/dataService";
import { pushOrder, uploadOrderPhoto } from "@/lib/firebaseSync";

/** Invoice generation + order photo capture for Ready & Dispatch (extracted). */
export function useInvoiceActions({ readyOrders, checkedIds, setCheckedIds, invoiceFor, isInvoiceFinal, photoTargetRef, photoFileRef }: any) {
  const utils = trpc.useUtils();
  const [invBusy, setInvBusy] = useState(false);
  const [photoBusyId, setPhotoBusyId] = useState<any | null>(null);

  /** Generate SGF invoices for every selected ready order (samples excluded —
   *  the zero-total guard at the bottom is a hard backstop too). */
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
        await generateInvoiceForOrder(order.id);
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

  async function handlePhoto(file?: File | null) {
    const target = photoTargetRef.current;
    photoTargetRef.current = null;
    if (!file || !target) return;
    setPhotoBusyId(target.id);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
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
      // Upload to Firebase Storage when available; keep the dataUrl fallback.
      const photoUrl = await uploadOrderPhoto(target.id, "dispatch", dataUrl);
      const raw = localStorage.getItem("sgf_orders");
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == target.id);
      if (idx < 0) { alert("Could not find this order in the local store — try again in a moment."); return; }
      allOrders[idx] = { ...allOrders[idx], dispatchPhoto: photoUrl || dataUrl, updatedAt: new Date().toISOString() };
      localStorage.setItem("sgf_orders", JSON.stringify(allOrders));
      reloadFromStorage(["sgf_orders"]);
      try { await pushOrder(allOrders[idx]); } catch (e: any) { console.warn("[Dispatch] Firebase push:", e?.message); }
      try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } })); } catch {}
      try { await utils.order.list.invalidate(); } catch {}
    } catch (e: any) {
      console.warn("[Dispatch] photo upload:", e?.message);
      alert("Photo could not be saved — please try again.");
    } finally {
      setPhotoBusyId(null);
      if (photoFileRef.current) photoFileRef.current.value = "";
    }
  }

  return { invBusy, photoBusyId, generateInvoices, handlePhoto };
}
