import { useRef, useState } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { pushOrder } from "@/lib/firebaseSync";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";
import { reloadFromStorage } from "@/lib/dataService";
import { Camera } from "lucide-react";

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

/**
 * v2.15.6 — SUPER ADMIN ONLY. Customers and reps cannot skip photos, but
 * phones fail / photos get lost. If a delivered order is missing a proof
 * photo, Super Admin can attach one from the phone's photo gallery right in
 * the "Recently delivered" section. The photo is saved onto the order
 * (deliveryPhotos) and pushed to the cloud so every device sees it.
 */
export default function AddProofPhotoButton({ order, kind }: { order: any; kind: "delivery" | "collection" | "dispatch" }) {
  const { user } = useAuth();
  const utils = trpc.useUtils();
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  if (!user || user.role !== "super_admin") return null;

  const hasPhoto = kind === "delivery"
    ? (order.deliveryPhotos || []).length > 0
    : kind === "collection" ? !!order.collectionPhoto : !!order.dispatchPhoto;

  async function handle(file?: File | null) {
    if (!file || busy) return;
    setBusy(true);
    try {
      const dataUrl = await compressImage(file);
      const raw = getStorageItem("sgf_orders");
      const allOrders: any[] = raw ? JSON.parse(raw) : [];
      const idx = allOrders.findIndex((o: any) => o.id == order.id);
      if (idx < 0) { alert("Order not found — refresh and try again."); return; }
      const nowIso = new Date().toISOString();
      if (kind === "delivery") {
        const existing = Array.isArray(allOrders[idx].deliveryPhotos) ? allOrders[idx].deliveryPhotos : [];
        allOrders[idx] = { ...allOrders[idx], deliveryPhotos: [...existing, dataUrl], updatedAt: nowIso };
      } else if (kind === "collection") {
        allOrders[idx] = { ...allOrders[idx], collectionPhoto: dataUrl, updatedAt: nowIso };
      } else {
        allOrders[idx] = { ...allOrders[idx], dispatchPhoto: dataUrl, updatedAt: nowIso };
      }
      setStorageItem("sgf_orders", JSON.stringify(allOrders));
      reloadFromStorage(["sgf_orders"]);
      try { await pushOrder(allOrders[idx]); } catch (e: any) { console.warn("[proof-photo] push:", e?.message); }
      try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } })); } catch {}
      try { await utils.order.list.invalidate(); } catch {}
    } catch (e: any) {
      alert("Could not add the photo: " + (e?.message || "unknown error"));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => handle(e.target.files?.[0])}
      />
      <button
        type="button"
        disabled={busy}
        onClick={() => fileRef.current?.click()}
        className="text-[10px] font-body px-2 py-1 rounded-md cursor-pointer flex items-center gap-1"
        style={{
          border: "1px solid rgba(212,168,67,0.45)",
          color: busy ? "#8A8B8C" : "#D4A843",
          opacity: busy ? 0.6 : 1,
        }}
        title={`Super Admin: attach a ${kind} photo from this device's gallery`}
      >
        <Camera className="w-3 h-3" />
        {busy ? "Saving..." : hasPhoto ? `Add another ${kind} photo` : `Add ${kind} photo (missing)`}
      </button>
    </>
  );
}
