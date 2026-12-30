import { useState } from "react";
import { CheckCircle } from "lucide-react";
import OrderProofGallery from "@/components/OrderProofGallery";
import SendInvoiceBox from "@/components/SendInvoiceBox";
import { useAuth } from "@/hooks/useAuth";

/**
 * v2.14.1 — RECENTLY DELIVERED: the moment an order is signed for (driver at
 * the door, or customer collect at factory), it lands here with its proof
 * (photos + signature, click to open full size) and a one-tap "send the
 * customer their invoice" box (WhatsApp / email / PDF). This is where the
 * office makes sure every customer receives the invoice for payment right
 * after signing.
 */
export default function RecentlyDeliveredSection({ orders, getCustomer }: { orders: any[]; getCustomer: (id: any) => any }) {
  const [openId, setOpenId] = useState<any | null>(null);
  const { user } = useAuth();
  const isSuperAdmin = user?.role === "super_admin";
  if (!orders || orders.length === 0) return null;
  return (
    <div style={{ borderTop: "1px solid #18191A" }}>
      <div className="px-4 py-3 flex items-center gap-2" style={{ backgroundColor: "rgba(74,222,128,0.05)" }}>
        <CheckCircle className="w-4 h-4" style={{ color: "#4ADE80" }} />
        <span className="text-xs font-body font-semibold" style={{ color: "#4ADE80" }}>Recently delivered — send invoice ({orders.length})</span>
        <span className="text-[10px] font-body ml-auto" style={{ color: "#5A5B5C" }}>Customer signs → invoice goes out</span>
      </div>
      {orders.map((o: any) => {
        const cust = getCustomer(o.customerId);
        const open = openId === o.id;
        // v2.15.6 — photos can never be skipped; flag orders with no proof
        // photo so the Super Admin can attach one from the device gallery.
        const missingPhoto = !(o.deliveryPhotos || []).length && !o.collectionPhoto && !o.dispatchPhoto;
        return (
          <div key={o.id} style={{ borderBottom: "1px solid #18191A" }}>
            <div className="flex items-center gap-3 px-4 py-3 flex-wrap">
              <div className="min-w-0 flex-1">
                <div className="font-mono-data text-xs flex items-center gap-2 flex-wrap" style={{ color: "#4ADE80" }}>
                  {o.orderNumber}
                  {missingPhoto && (
                    <span className="text-[9px] font-body px-1.5 py-0.5 rounded" style={{ backgroundColor: "rgba(212,168,67,0.15)", color: "#D4A843" }}>
                      missing photo — open to attach
                    </span>
                  )}
                </div>
                <div className="text-xs text-[#E8E8E9] font-body">{cust?.name || o.customerName || "N/A"}</div>
                <div className="text-[10px] text-[#8A8B8C] font-body">
                  {o.deliveredAt ? new Date(o.deliveredAt).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : "—"}
                  {o.collectionMethod === "customer_collect" ? " · collected at factory" : " · delivered"}
                  {` · R ${Number(o.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}`}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setOpenId(open ? null : o.id)}
                className="text-[10px] font-body px-2 py-1 rounded-md cursor-pointer"
                style={{ border: "1px solid #2A2B2C", color: "#8A8B8C" }}
              >
                {open ? "Close" : "Invoice & proof"}
              </button>
            </div>
            {open && (
              <div className="px-4 pb-4">
                <OrderProofGallery order={o} />
                <SendInvoiceBox order={o} customer={cust} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
