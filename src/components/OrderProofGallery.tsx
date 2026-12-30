import { openPhotoViewer } from "@/lib/photoViewer";
import AddProofPhotoButton from "@/components/AddProofPhotoButton";

/**
 * v2.14.1 — every photo and signature recorded against an order, in one
 * place. Every item opens full size in a new tab (save / copy / print from
 * there) — thumbnails are never the only view.
 *   Photos: dispatch photo (office), delivery photos (driver), collection
 *           photo (factory collect).
 *   Signatures: customer delivery signature, customer collection signature.
 */
export default function OrderProofGallery({ order }: { order: any }) {
  if (!order) return null;
  const photos: { src: string; label: string }[] = [];
  if (order.dispatchPhoto) photos.push({ src: order.dispatchPhoto, label: "Dispatch photo (office)" });
  (order.deliveryPhotos || []).forEach((p: string, i: number) =>
    photos.push({ src: p, label: `Delivery photo ${i + 1} (driver)` })
  );
  if (order.collectionPhoto) photos.push({ src: order.collectionPhoto, label: "Collection photo (factory)" });
  const signatures: { src: string; label: string }[] = [];
  if (order.deliverySignature) signatures.push({ src: order.deliverySignature, label: "Delivery signature (customer)" });
  if (order.collectionSignature) signatures.push({ src: order.collectionSignature, label: "Collection signature (customer)" });
  if (!photos.length && !signatures.length) return null;
  const item: any = {
    display: "inline-block", border: "1px solid #2A2B2C", borderRadius: 6,
    padding: "4px 4px 2px", backgroundColor: "transparent", cursor: "pointer",
  };
  return (
    <div className="mt-2 mb-1">
      <div className="text-[10px] font-body mb-1" style={{ color: "#5A5B5C" }}>
        Photos &amp; signatures — click any item to open full size (save / copy)
      </div>
      <div className="flex flex-wrap gap-2">
        {photos.map((p, i) => (
          <button key={`ph${i}`} type="button" onClick={() => openPhotoViewer(p.src, p.label)} title={`${p.label} — click to open full size`} style={item}>
            <img src={p.src} alt={p.label} style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 4, display: "block" }} />
            <div className="text-[9px] font-body mt-1" style={{ color: "#8A8B8C", maxWidth: 56, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {p.label}
            </div>
          </button>
        ))}
        {signatures.map((s, i) => (
          <button key={`sg${i}`} type="button" onClick={() => openPhotoViewer(s.src, s.label)} title={`${s.label} — click to open full size`} style={item}>
            <img src={s.src} alt={s.label} style={{ width: 56, height: 56, objectFit: "contain", borderRadius: 4, display: "block", backgroundColor: "#141516" }} />
            <div className="text-[9px] font-body mt-1" style={{ color: "#8A8B8C", maxWidth: 56, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {s.label}
            </div>
          </button>
        ))}
        {/* v2.15.6 — photos can never be skipped; Super Admin attaches a
            missing proof photo from this device's gallery. */}
        <div className="flex flex-col gap-1 justify-center">
          <AddProofPhotoButton order={order} kind="delivery" />
          <AddProofPhotoButton order={order} kind="collection" />
          <AddProofPhotoButton order={order} kind="dispatch" />
        </div>
      </div>
    </div>
  );
}
