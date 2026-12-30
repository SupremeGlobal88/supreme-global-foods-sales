import { useState, useMemo, useRef, useEffect } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { useRole } from "@/hooks/useRole";
import { reloadFromStorage, generateInvoiceForOrder, dataService, getBankingDetails, diagnoseMissingOrders } from "@/lib/dataService";
import { getCompanyConfig } from "@/lib/companyConfig";
import * as staticData from "@/data/staticData";
import {
  Plus, X, Printer, ChevronDown, ChevronUp, Package, CheckCircle,
  Truck, Ban, Tag, DollarSign, AlertTriangle, FlaskConical,
  ShoppingBag, Pencil, RotateCcw, Info, Search, FileText, Mail,
  Shield,
} from "lucide-react";
import PickingView from "./PickingView";
import DeliveryView from "./DeliveryView";

// Ref for sample quantity override — updated synchronously in startEditOrder
const sampleOverrideRef = { current: false };

const PRICE_TIERS = [
  { key: "corporate", label: "Corporate", color: "#D4A843" },
  { key: "bulk", label: "Bulk", color: "#6366F1" },
  { key: "wholesale", label: "Wholesale", color: "#4ADE80" },
  { key: "retail", label: "Retail", color: "#F59E0B" },
];

const STATUS_LABELS: Record<string, { label: string; color: string }> = {
  pending: { label: "Pending", color: "#F59E0B" },
  picking: { label: "Picking", color: "#6366F1" },
  ready: { label: "Ready", color: "#4ADE80" },
  delivered: { label: "Delivered", color: "#4ADE80" },
  cancelled: { label: "Cancelled", color: "#EF4444" },
  sample_delivered: { label: "Sample", color: "#D4A843" },
  // Quote statuses
  draft: { label: "Draft", color: "#8A8B8C" },
  sent: { label: "Sent", color: "#6366F1" },
  accepted: { label: "Accepted", color: "#4ADE80" },
  rejected: { label: "Rejected", color: "#EF4444" },
  converted: { label: "Converted", color: "#D4A843" },
};

/** GRACE PERIOD for the customer-completeness check: before this date the check
 *  WARNS but does not block; on/after this date it becomes a hard block. */
const COMPLETENESS_HARDEN_DATE = "2027-01-06";

/** Dedicated component for Generate Invoice button.
 *  Uses tRPC useQuery with 5s polling so React auto-renders
 *  when invoices change from other devices. This guarantees the
 *  button always shows correct state after any admin generates. */
function safeNum(n: any, fallback = 0): number {
  const val = Number(n);
  return Number.isFinite(val) ? val : fallback;
}
function GenerateInvoiceButton({
  orderId,
}: {
  orderId: number;
}) {
  const [busy, setBusy] = useState(false);
  const utils = trpc.useUtils();

  // Use tRPC useQuery — ALWAYS fetch fresh on mount + poll every 5s
  // The button only mounts when an order is EXPANDED, so refetchOnMount
  // guarantees we see the latest invoices from other admins
  const { data: liveInvoices } = trpc.invoice.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
    staleTime: 0,
  });

  const hasInvoice = (liveInvoices || []).some(
    (i: any) => i.orderId == orderId && (i.invoiceNumber?.startsWith("SGF") || i.invoiceNumber?.startsWith("RC"))
  );

  return (
    <button
      onClick={async () => {
        if (busy) return;
        setBusy(true);
        reloadFromStorage();
        const invNum = generateInvoiceForOrder(orderId);
        if (invNum) {
          // Push to Firebase — CRITICAL: push BOTH invoice AND order
          // so all devices see the invoiceNumber link on the order
          try {
            const allInv = dataService.invoice.list();
            const newInv = allInv.find((i: any) => i.orderId == orderId && i.invoiceNumber === invNum);
            const allOrd = dataService.order.list();
            const updatedOrd = allOrd.find((o: any) => o.id == orderId);
            const { pushInvoice, pushOrder } = await import("@/lib/firebaseSync");
            if (newInv) await pushInvoice(newInv);
            if (updatedOrd) await pushOrder(updatedOrd);
          } catch (e: any) {
            console.warn("[Invoice] Firebase push:", e?.message);
          }
          // Force UI refresh — tRPC will auto-re-render with fresh data
          await utils.invoice.list.refetch();
          reloadFromStorage();
          alert("Invoice " + invNum + " created and synced!");
        } else {
          alert("Invoice generation is busy. Please wait and try again.");
          setBusy(false);
        }
      }}
      disabled={busy}
      className="btn-secondary text-xs flex items-center gap-1.5"
      style={{
        borderColor: hasInvoice ? "rgba(74,222,128,0.3)" : "rgba(239,68,68,0.5)",
        color: hasInvoice ? "#4ADE80" : busy ? "#8A8B8C" : "#EF4444",
        backgroundColor: hasInvoice ? "rgba(74,222,128,0.08)" : busy ? "rgba(138,139,140,0.08)" : "rgba(239,68,68,0.08)",
        opacity: busy ? 0.6 : 1,
        cursor: busy ? "not-allowed" : "pointer",
      }}
    >
      <FileText className="w-3 h-3" />
      {busy ? "Generating..." : hasInvoice ? "Regenerate Invoice" : "Generate Invoice"}
      {!hasInvoice && !busy && <span className="w-1.5 h-1.5 rounded-full bg-[#EF4444] animate-pulse" />}
    </button>
  );
}

// Mobile-friendly product picker modal
function ProductPickerModal({
  isOpen,
  onClose,
  onSelect,
  stockItems,
  availableStock,
  selectedId,
}: {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (id: number) => void;
  stockItems: any[];
  availableStock: Record<number, number>;
  selectedId: number;
}) {
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isOpen) {
      setSearch("");
      // Only auto-focus on desktop — mobile keyboard pushes modal up
      const isMobile = window.innerWidth < 768 || "ontouchstart" in window;
      if (!isMobile) {
        setTimeout(() => searchRef.current?.focus(), 100);
      }
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const filtered = (stockItems || [])
    .filter((s) => {
      if (!search.trim()) return true;
      const q = search.toLowerCase();
      return (
        s.productName?.toLowerCase().includes(q) ||
        s.productCode?.toLowerCase().includes(q) ||
        s.category?.toLowerCase().includes(q)
      );
    })
    .sort((a, b) => {
      // Sort by availability first (in-stock first), then alphabetically
      const availA = availableStock[a.id] || 0;
      const availB = availableStock[b.id] || 0;
      if (availA > 0 && availB <= 0) return -1;
      if (availA <= 0 && availB > 0) return 1;
      return (a.productName || "").localeCompare(b.productName || "");
    });

  return (
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.8)" }} onClick={onClose}>
      <div
        className="card-surface w-full sm:max-w-lg sm:mx-4 max-h-[85vh] flex flex-col"
        style={{ borderRadius: "16px 16px 0 0", maxHeight: "85vh" }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b" style={{ borderColor: "#222324" }}>
          <h3 className="font-display font-semibold text-white text-lg">Select Product</h3>
          <button onClick={onClose} className="p-2 rounded-full hover:bg-[#222324] cursor-pointer">
            <X className="w-5 h-5 text-[#8A8B8C]" />
          </button>
        </div>

        {/* Search */}
        <div className="p-4 border-b" style={{ borderColor: "#222324" }}>
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#8A8B8C]" />
            <input
              ref={searchRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by name, code or category..."
              className="input-field w-full pl-10"
              autoComplete="off"
            />
          </div>
          <div className="flex items-center gap-4 mt-2 text-xs">
            <span className="text-[#4ADE80]">● In Stock</span>
            <span className="text-[#EF4444]">● Out of Stock</span>
            <span className="text-[#8A8B8C]">{filtered.length} products</span>
          </div>
        </div>

        {/* Product List */}
        <div className="flex-1 overflow-y-auto" style={{ maxHeight: "calc(85vh - 160px)" }}>
          {filtered.length === 0 && (
            <div className="p-8 text-center text-[#8A8B8C] text-sm">No products found</div>
          )}
          {filtered.map((s) => {
            const avail = availableStock[s.id] || 0;
            const isOutOfStock = avail <= 0;
            const isSelected = selectedId === s.id;
            const canSelect = !isOutOfStock || isSelected;
            return (
              <div
                key={s.id}
                onPointerUp={(e) => {
                  // Only select if user actually tapped (minimal movement)
                  if (canSelect) {
                    onSelect(s.id);
                    onClose();
                  }
                }}
                className="w-full text-left border-b select-none"
                style={{
                  borderColor: "#18191A",
                  backgroundColor: isSelected ? "rgba(212, 168, 67, 0.12)" : "transparent",
                  opacity: isOutOfStock && !isSelected ? 0.5 : 1,
                  minHeight: 56,
                  padding: "12px 16px",
                  cursor: canSelect ? "pointer" : "not-allowed",
                  touchAction: "manipulation",
                  WebkitTapHighlightColor: "rgba(212,168,67,0.2)",
                }}
                role="button"
                aria-label={`${s.productName}, ${avail} available`}
              >
                <div className="flex items-center justify-between pointer-events-none">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className="w-2.5 h-2.5 rounded-full flex-shrink-0"
                        style={{ backgroundColor: isOutOfStock ? "#EF4444" : "#4ADE80" }}
                      />
                      <span className="text-sm font-body font-medium text-[#E8E8E9] truncate">
                        {s.productName}
                      </span>
                      {isSelected && (
                        <span className="text-xs flex-shrink-0 px-2 py-0.5 rounded-full" style={{ backgroundColor: "rgba(212, 168, 67, 0.2)", color: "#D4A843" }}>
                          Selected
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 mt-1 ml-[18px]">
                      <span className="text-xs text-[#8A8B8C] font-mono-data">{s.productCode}</span>
                      <span className="text-xs text-[#8A8B8C]">{s.category}</span>
                      {s.color && <span className="text-xs" style={{ color: "#D4A843" }}>{s.color}</span>}
                      {s.description && <span className="text-xs text-[#8A8B8C] truncate max-w-[200px]">{s.description}</span>}
                    </div>
                  </div>
                  <div className="text-right flex-shrink-0 ml-3">
                    <div className={`text-sm font-display font-semibold ${isOutOfStock ? "text-[#EF4444]" : "text-[#4ADE80]"}`}>
                      {avail} avail
                    </div>
                    <div className="text-xs text-[#8A8B8C]">SOH: {s.quantity || 0}</div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// Order queue (row 1) — the operational pipeline per the enhancements script:
// TAB1 For Approval, TAB2 Pending, TAB3 Picking/Picklist, TAB4 Ready for Delivery
const queueTabs = [
  { key: "approval", label: "For Approval" },
  { key: "pending", label: "Pending" },
  { key: "picking", label: "Picking / Picklist" },
  { key: "ready", label: "Ready for Delivery" },
  { key: "all", label: "All Orders" },
];
// View filters (row 2) — narrower slices of any queue (replaces the old status tabs)
const viewFilters = [
  { key: "all", label: "All" },
  { key: "delivered", label: "Delivered" },
  { key: "cancelled", label: "Cancelled" },
  { key: "sample", label: "Samples" },
  { key: "quotes", label: "Quotes" },
];

export default function OrdersPage() {
  const { user } = useAuth();
  const { isAdmin, isSalesRep, isSuperAdmin, role } = useRole();
  const myRepName = user?.name || "";
  // BELOW-CORPORATE APPROVAL is restricted to David (Super Admin) only — per Collin, 22 Dec 2026.
  // Other super admins keep the customer-blocking overrides (inactive / credit / COD)
  // but can never approve a price below the corporate floor.
  const isDavid = (user?.name || "").trim().toLowerCase() === "david";
  const canApproveBelowCorporate = isSuperAdmin && isDavid;
  const banking = getBankingDetails();
  const utils = trpc.useUtils();

  const [queueTab, setQueueTab] = useState("all");
  const [viewFilter, setViewFilter] = useState("all");
  const [orderSearch, setOrderSearch] = useState("");
  const [expandedOrder, setExpandedOrder] = useState<number | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingOrder, setEditingOrder] = useState<any>(null);

  const [formData, setFormData] = useState({
    customerId: 0, orderType: "regular" as "regular" | "sample" | "quote",
    paymentTerms: "cod" as "cod" | "7_days" | "14_days" | "30_days",
    priceTier: "wholesale" as "corporate" | "bulk" | "wholesale" | "retail",
    deliveryAddress: "", deliveryDate: "", notes: "",
    items: [] as { stockItemId: number; quantity: number; unitPrice?: number }[],
  });
  const [customerSearch, setCustomerSearch] = useState("");
  const [showCustomerDropdown, setShowCustomerDropdown] = useState(false);
  const customerInputRef = useRef<HTMLInputElement>(null);

  // Admin override for below-corporate pricing
  const [adminOverride, setAdminOverride] = useState(false);
  const [adminPin, setAdminPin] = useState("");

  // Product picker modal state
  const [productPickerOpen, setProductPickerOpen] = useState(false);
  const [productPickerIndex, setProductPickerIndex] = useState<number>(0);

  const { data: orders } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: invoices } = trpc.invoice.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });
  const { data: stockItems } = trpc.stock.search.useQuery({ query: " " });
  const { data: stats } = trpc.order.getStats.useQuery();

  // Direct dataService check — bypasses tRPC cache for "NO INVOICE" detection
  const [liveInvoiceOrderIds, setLiveInvoiceOrderIds] = useState<Set<number>>(new Set());
  useEffect(() => {
    function refresh() {
      const allInv = dataService.invoice.list();
      const ids = new Set(allInv.filter((i: any) => i.invoiceNumber?.startsWith("SGF") || i.invoiceNumber?.startsWith("RC")).map((i: any) => Number(i.orderId)));
      setLiveInvoiceOrderIds(ids);
    }
    refresh();
    const interval = setInterval(refresh, 3000);
    window.addEventListener("firebaseDataReceived", refresh);
    return () => { clearInterval(interval); window.removeEventListener("firebaseDataReceived", refresh); };
  }, []);

  // DEEP DIAGNOSTIC: Search for missing orders across all data sources
  useEffect(() => {
    try {
      const missingNumbers = ["SMP-20261028-09379008", "ORD-20261028-08534720"];
      const diag = diagnoseMissingOrders(missingNumbers);
      console.log("[ORDER DEEP DIAGNOSTIC] Results:", diag);
      for (const f of diag.findings) {
        console.group(`Order: ${f.orderNumber}`);
        console.log("In orders:", f.inOrders);
        console.log("In invoices:", f.inInvoices);
        console.log("In audit log:", f.inAuditLog);
        console.log("In follow-ups:", f.inFollowUps);
        console.log("Similar orders:", f.similarOrders);
        console.log("Similar invoices:", f.similarInvoices);
        console.log("Audit entries:", f.auditEntries);
        console.groupEnd();
      }
    } catch (e) {
      console.error("[ORDER DIAGNOSTIC] Error:", e);
    }
  }, []);

  const { data: customerSpecialPrices } = trpc.specialPrice.listByCustomer.useQuery(
    { customerId: formData.customerId }, { enabled: formData.customerId > 0 }
  );

  const updateStatus = trpc.order.updateStatus.useMutation({
    onSuccess: async () => {
      reloadFromStorage(); // Force re-read from localStorage into memory
      await utils.order.list.invalidate();
      await utils.order.getStats.invalidate();
      await utils.invoice.list.invalidate();
      await utils.invoice.getStats.invalidate();
      await utils.salesRep.getStats.invalidate();
      await utils.salesRep.getSalesBreakdown.invalidate();
      await utils.stock.search.invalidate();
      await utils.stock.list.invalidate();
      await utils.stock.getStats.invalidate();
      await utils.sampleReport.getAll.invalidate();
    },
  });
  const createOrder = trpc.order.create.useMutation({
    onSuccess: async () => {
      // CRITICAL FIX: Close popup IMMEDIATELY before any async work.
      // Previously setShowForm(false) was AFTER await invalidate() calls.
      // If refetching 5000+ items hangs, the popup stays open forever.
      setShowForm(false); setEditingOrder(null); sampleOverrideRef.current = false; resetForm();
      // Background sync — don't block the UI
      reloadFromStorage();
      utils.order.list.invalidate();
      utils.order.getStats.invalidate();
      utils.salesRep.getStats.invalidate();
      utils.salesRep.getSalesBreakdown.invalidate();
      utils.stock.search.invalidate();
      utils.stock.list.invalidate();
      utils.stock.getStats.invalidate();
      utils.sampleReport.getAll.invalidate();
    },
    onError: (err: any) => {
      alert("Failed to place order: " + (err.message || "Unknown error. Please check console for details."));
      console.error("[createOrder] error:", err);
    },
    onSettled: () => {
      // Safety net: always re-enable the form regardless of success/failure
      setShowForm(false); setEditingOrder(null); sampleOverrideRef.current = false;
    },
  });
  const updateOrder = trpc.order.update.useMutation({
    onSuccess: async () => {
      setShowForm(false); setEditingOrder(null); sampleOverrideRef.current = false; resetForm();
      reloadFromStorage();
      utils.order.list.invalidate();
      utils.order.getStats.invalidate();
      utils.salesRep.getStats.invalidate();
      utils.salesRep.getSalesBreakdown.invalidate();
      utils.stock.search.invalidate();
      utils.stock.list.invalidate();
      utils.stock.getStats.invalidate();
      utils.sampleReport.getAll.invalidate();
    },
    onError: (err: any) => {
      alert("Update failed: " + (err.message || "Unknown error"));
    },
    onSettled: () => {
      setShowForm(false); setEditingOrder(null); sampleOverrideRef.current = false;
    },
  });
  const convertQuoteToOrder = trpc.order.convertQuoteToOrder.useMutation({
    onSuccess: async (data) => {
      reloadFromStorage();
      await utils.order.list.invalidate();
      await utils.order.getStats.invalidate();
      await utils.salesRep.getStats.invalidate();
      await utils.salesRep.getSalesBreakdown.invalidate();
      await utils.stock.search.invalidate();
      await utils.stock.list.invalidate();
      await utils.stock.getStats.invalidate();
      await utils.invoice.list.invalidate();
      if (data?.order) {
        alert(`Quote converted to order ${data.order.orderNumber} successfully!`);
      }
    },
    onError: (err: any) => {
      alert("Failed to convert quote: " + (err.message || "Unknown error"));
    },
  });

  // Build committed stock map: for each product, total qty in non-delivered/cancelled orders
  const committedStock = useMemo(() => {
    const map: Record<number, number> = {};
    (orders || [])
      .filter((o) => o.status !== "delivered" && o.status !== "cancelled" && o.status !== "sample_delivered")
      .flatMap((o) => o.items || [])
      .forEach((item: any) => { map[item.stockItemId] = (map[item.stockItemId] || 0) + (item.quantity || 0); });
    return map;
  }, [orders]);

  // Available = current SOH (stock already deducted at order creation).
  // Stock is physically deducted in order.create and stays deducted through
  // the entire lifecycle. Only cancelled orders restore stock.
  // committedStock is used for display/info only, NOT for availability calc.
  const availableStock = useMemo(() => {
    const map: Record<number, number> = {};
    (stockItems || []).forEach((s) => {
      map[s.id] = s.quantity || 0;
    });
    return map;
  }, [stockItems]);

  // For each product, get the active order statuses consuming that stock
  const productOrderStatuses = useMemo(() => {
    const map: Record<number, Array<{ orderNumber: string; status: string; qty: number }>> = {};
    (orders || [])
      .filter((o) => o.status !== "delivered" && o.status !== "cancelled" && o.status !== "sample_delivered")
      .forEach((o) => {
        (o.items || []).forEach((item: any) => {
          if (!map[item.stockItemId]) map[item.stockItemId] = [];
          map[item.stockItemId].push({ orderNumber: o.orderNumber, status: o.status, qty: item.quantity });
        });
      });
    return map;
  }, [orders]);

  // TAB1 FOR APPROVAL: an order needs approval if a Super Admin override was used at
  // placement (adminApproved / superAdminOverride flags) or any item was priced below
  // the corporate floor. Auto-detected from existing data — no new fields needed.
  // Delivered/cancelled orders no longer need approval.
  function orderNeedsApproval(o: any): boolean {
    if (!o || o.orderType === "quote") return false;
    if (["delivered", "cancelled", "sample_delivered"].includes(o.status)) return false;
    if ((o as any).adminApproved || (o as any).superAdminOverride) return true;
    return ((o as any).items || []).some((it: any) => {
      if (!it.unitPrice || it.unitPrice <= 0) return false;
      const stock = (stockItems || []).find((s: any) => Number(s.id) === Number(it.stockItemId));
      if (!stock) return false;
      const conversion = it.conversion || 1;
      const floor = Number(stock.corporatePrice || 0) * conversion;
      return floor > 0 && it.unitPrice < floor * 0.99;
    });
  }

  // Live counts for the queue tab badges
  const queueCounts = useMemo(() => {
    const list = (orders || []) as any[];
    return {
      approval: list.filter(orderNeedsApproval).length,
      pending: list.filter((o: any) => o.status === "pending").length,
      picking: list.filter((o: any) => o.status === "picking").length,
      ready: list.filter((o: any) => o.status === "ready").length,
    };
  }, [orders, stockItems]);

  function resetForm() {
    setFormData({ customerId: 0, orderType: "regular", paymentTerms: "cod", priceTier: "wholesale", deliveryAddress: "", deliveryDate: "", notes: "", items: [] });
    setCustomerSearch("");
    setShowCustomerDropdown(false);
    setAdminOverride(false);
    setAdminPin("");
  }

  function getTierPrice(stockItemId: number | string, tier?: string): number {
    const stock = (stockItems || []).find((s) => String(s.id) === String(stockItemId));
    if (!stock) return 0;
    // Sample orders ALWAYS use corporate price tier regardless of formData.priceTier
    const effectiveTier = formData.orderType === "sample" ? "corporate" : (tier || formData.priceTier);
    let rawPrice: number;
    switch (effectiveTier) {
      case "corporate": rawPrice = Number(stock.corporatePrice); break;
      case "bulk": rawPrice = Number(stock.bulkPrice); break;
      case "retail": rawPrice = Number(stock.retailPrice); break;
      default: rawPrice = Number(stock.wholesalePrice); break;
    }
    // If loaded price is 0 or missing, fall back to STATIC_PRODUCTS (source of truth)
    if (!Number.isFinite(rawPrice) || rawPrice <= 0) {
      let staticProd = (staticData.STATIC_PRODUCTS || []).find((p: any) => String(p.id) === String(stockItemId) || p.productCode === stock.productCode || (stock.productName && p.productName && String(p.productName).toLowerCase().trim() === String(stock.productName).toLowerCase().trim()));
      // Renamed-format fallback: productCode may hold the static name (e.g. "20 MEGA LONG VALUE")
      // with color appended to productName (e.g. "MEGA LONG VALUE Brown")
      if (!staticProd && stock.productCode) {
        const codeNorm = String(stock.productCode).toLowerCase().trim().replace(/\s+/g, " ");
        const colorNorm = String(stock.color || "").toLowerCase().trim();
        staticProd = (staticData.STATIC_PRODUCTS || []).find((p: any) =>
          String(p.productName || "").toLowerCase().trim().replace(/\s+/g, " ") === codeNorm &&
          (!colorNorm || String(p.color || "").toLowerCase().trim() === colorNorm)
        );
      }
      if (staticProd) {
        switch (effectiveTier) {
          case "corporate": rawPrice = Number(staticProd.corporatePrice); break;
          case "bulk": rawPrice = Number(staticProd.bulkPrice); break;
          case "retail": rawPrice = Number(staticProd.retailPrice); break;
          default: rawPrice = Number(staticProd.wholesalePrice); break;
        }
      }
    }
    return rawPrice;
  }

  function getEffectivePrice(stockItemId: number | string, customPrice?: number): number {
    if (customPrice && customPrice > 0) return customPrice;
    // Sample orders must ALWAYS use corporate price — never special/customer prices
    if (formData.orderType === "sample") {
      return getTierPrice(stockItemId);
    }
    const sp = (customerSpecialPrices || []).find((p: any) => String(p.stockItemId) === String(stockItemId));
    if (sp) return Number(sp.specialPrice);
    return getTierPrice(stockItemId);
  }

  function handleCustomerSelect(cid: number | string) {
    const customer = (Array.isArray(customers) ? customers : []).find((c) => String(c.id) === String(cid));
    if (!customer) return; // Guard: if customer not found, don't corrupt form
    setFormData({ ...formData, customerId: Number(cid) || 0,
      priceTier: (customer.priceTier as any) || "wholesale",
      paymentTerms: (customer.paymentTerms as any) || "cod",
      deliveryAddress: customer.physicalAddress || "",
      // Only clear items when creating a NEW order — preserve items when editing
      items: editingOrder ? formData.items : [],
    });
    setCustomerSearch(customer.name || "");
    setShowCustomerDropdown(false);
  }

  function handleOpenCustomerDropdown() {
    setShowCustomerDropdown(true);
    setCustomerSearch("");
    setTimeout(() => customerInputRef.current?.focus(), 50);
  }

  const filteredCustomers = useMemo(() => {
    // Defensive: ensure customers is always an array
    const raw = Array.isArray(customers) ? customers : [];
    // Deduplicate by customerCode or id so Firebase-sync duplicates don't break the dropdown
    const dedupedMap = new Map<string, any>();
    for (const c of raw) {
      if (!c) continue;
      const key = (c.customerCode || "").toString().trim().toLowerCase() || String(c.id);
      if (!key || key === "undefined" || key === "null") continue;
      dedupedMap.set(key, c);
    }
    const list = Array.from(dedupedMap.values()).sort((a: any, b: any) => a.name?.localeCompare(b.name || "") || 0);
    if (!showCustomerDropdown) return [];
    const q = (customerSearch || "").toString().toLowerCase().trim();
    if (!q || q.length < 1) return list;
    return list.filter((c) =>
      (c.name || "").toString().toLowerCase().includes(q) ||
      (c.customerCode || "").toString().toLowerCase().includes(q) ||
      (c.city || "").toString().toLowerCase().includes(q)
    );
  }, [customers, customerSearch, showCustomerDropdown]);

  function handleAddItem() { setFormData({ ...formData, items: [...formData.items, { stockItemId: 0, quantity: 1 }] }); }
  function handleRemoveItem(index: number) { setFormData({ ...formData, items: formData.items.filter((_, i) => i !== index) }); }

  const handleUpdateItem = (index: number, field: string, value: number | string) => {
    setFormData((prev) => {
      const updated = [...prev.items];
      updated[index] = { ...updated[index], [field]: value };
      if (field === "stockItemId" && Number(value) > 0) {
        const product = (stockItems || []).find((s) => String(s.id) === String(value));
        const units = product?.sellingUnits || [];
        if (units.length > 0) {
          updated[index].unit = units[0].unit;
          updated[index].conversion = units[0].conversion;
          updated[index].unitLabel = units[0].label;
        } else {
          updated[index].unit = "each";
          updated[index].conversion = 1;
          updated[index].unitLabel = "Each";
        }
        if (prev.orderType === "sample" && !sampleOverrideRef.current) updated[index].quantity = 1;
      }
      if (prev.orderType === "sample" && field === "quantity" && Number(value) > 1 && !sampleOverrideRef.current) {
        updated[index].quantity = 1;
      }
      return { ...prev, items: updated };
    });
  };

  function canEditOrderBasic(): { valid: boolean; error?: string } {
    // Basic validation for admin editing existing orders — no stock check
    const validItems = formData.items.filter((i) => Number(i.stockItemId) > 0 && Number(i.quantity) > 0);
    if (validItems.length === 0) return { valid: false, error: "Add at least one item" };
    if (Number(formData.customerId) === 0) return { valid: false, error: "Select a customer" };
    return { valid: true };
  }

  function canPlaceOrder(): { valid: boolean; error?: string; warning?: string } {
    const validItems = formData.items.filter((i) => Number(i.stockItemId) > 0 && Number(i.quantity) > 0);
    if (validItems.length === 0) return { valid: false, error: "Add at least one item" };
    if (Number(formData.customerId) === 0) return { valid: false, error: "Select a customer" };
    // Quotes don't deduct stock — skip stock validation
    if (formData.orderType === "quote") return { valid: true };
    for (const item of validItems) {
      const stockId = Number(item.stockItemId);
      const avail = availableStock[stockId] || 0;
      const conversion = item.conversion || 1;
      const requestedQty = Number(item.quantity) * conversion;
      if (avail <= 0) { const s = (stockItems || []).find((x) => Number(x.id) === stockId); return { valid: false, error: `${s?.productName || "Product"} is OUT OF STOCK.` }; }
      if (formData.orderType === "sample") {
        // When editing, exclude the current order from the duplicate check
        const existing = (orders || []).some((o) => 
          o.id !== editingOrder?.id && // Exclude the order being edited
          Number(o.customerId) === Number(formData.customerId) && 
          o.orderType === "sample" && 
          o.items?.some((it: any) => Number(it.stockItemId) === stockId)
        );
        if (existing && !sampleOverrideRef.current) { const s = (stockItems || []).find((x) => Number(x.id) === stockId); return { valid: false, error: `Customer already sampled ${s?.productName || "this product"}. Only Super Admin can override.` }; }
        if (Number(item.quantity) > 1 && !sampleOverrideRef.current) return { valid: false, error: "Sample orders: 1 unit per product max. Only Super Admin can override." };
      } else { if (requestedQty > avail) { const s = (stockItems || []).find((x) => Number(x.id) === stockId); return { valid: false, error: `Insufficient stock for ${s?.productName || "product"}. Available: ${avail} kg, Requested: ${requestedQty} kg (${item.quantity} ${item.unitLabel || "units"})` }; } }
    }

    // CUSTOMER ACCOUNT CHECK: validate active status, credit limit, COD overdue
    const customer = (customers || []).find((c) => String(c.id) === String(formData.customerId));
    if (customer) {
      // CUSTOMER COMPLETENESS CHECK: until COMPLETENESS_HARDEN_DATE this only WARNS
      // (grace period so reps can keep trading while records are cleaned up); on/after
      // that date it becomes a hard block. Applies to ALL order types so the office
      // always has a cell number, delivery address, email and VAT status on file.
      // Only Super Admin can override (same pattern as other account checks).
      const missing: string[] = [];
      if (!customer.phone || !String(customer.phone).trim()) missing.push("Cell phone number");
      if (!customer.physicalAddress || !String(customer.physicalAddress).trim()) missing.push("Delivery address");
      if (!customer.email || !String(customer.email).trim()) missing.push("Email address");
      const hasVatNumber = customer.vatNumber && String(customer.vatNumber).trim();
      const vatExemptTicked = customer.vatExempt === true;
      const notVatRegisteredTicked = (customer as any).notVatRegistered === true;
      if (!hasVatNumber && !vatExemptTicked && !notVatRegisteredTicked) missing.push("VAT number (or tick 'No VAT number' / 'Not VAT registered with SARS' on the Customer page)");
      if (missing.length > 0 && !(isSuperAdmin && adminOverride)) {
        const hardBlockActive = new Date() >= new Date(COMPLETENESS_HARDEN_DATE + "T00:00:00");
        if (hardBlockActive) {
          return { valid: false, error: `CUSTOMER RECORD INCOMPLETE — update the Customer page first:\n${missing.map((m) => "  • " + m).join("\n")}\n\nOnly Super Admin can override this block.` };
        }
        // GRACE PERIOD (until COMPLETENESS_HARDEN_DATE): warn but allow the order
        return { valid: true, warning: `CUSTOMER RECORD INCOMPLETE — order allowed during the grace period (hard block from ${new Date(COMPLETENESS_HARDEN_DATE + "T00:00:00").toLocaleDateString("en-ZA")}):\n${missing.map((m) => "  • " + m).join("\n")}\n\nPlease update the Customer page.` };
      }
      // Delivery date is required for all order types (orders, samples, quotes)
      if (!formData.deliveryDate) {
        return { valid: false, error: "Please select a Delivery Date for this order." };
      }
      // Check inactive
      if (customer.isActive === false && !(isSuperAdmin && adminOverride)) {
        return { valid: false, error: `Customer account is INACTIVE. Only Super Admin can place orders for inactive customers.` };
      }
      // Check credit limit (non-COD only)
      const creditLimit = Number(customer.creditLimit || 0);
      if (creditLimit > 0 && formData.paymentTerms !== "cod") {
        const outstanding = (invoices || [])
          .filter((inv: any) => inv.customerId == customer.id && inv.status !== "cancelled" && (inv.balanceDue || 0) > 0.01)
          .reduce((sum: number, inv: any) => sum + (inv.balanceDue || 0), 0);
        if (outstanding >= creditLimit && !(isSuperAdmin && adminOverride)) {
          return { valid: false, error: `Credit limit exceeded. Limit: R ${creditLimit.toFixed(2)}, Outstanding: R ${outstanding.toFixed(2)}. Only Super Admin can override.` };
        }
      }
      // Check COD overdue (2 days) — skip for sample orders (samples are free,
      // no payment terms apply)
      if (formData.paymentTerms === "cod" && formData.orderType !== "sample") {
        const twoDaysAgo = new Date(Date.now() - 2 * 86400000);
        const unpaidCOD = (invoices || [])
          .filter((inv: any) => {
            if (inv.customerId != customer.id) return false;
            if (inv.status === "cancelled") return false;
            if ((inv.balanceDue || 0) <= 0.01) return false;
            return new Date(inv.invoiceDate || inv.createdAt) < twoDaysAgo;
          });
        if (unpaidCOD.length > 0 && !(isSuperAdmin && adminOverride)) {
          const totalUnpaid = unpaidCOD.reduce((s: number, inv: any) => s + (inv.balanceDue || 0), 0);
          return { valid: false, error: `COD account has unpaid invoices older than 2 days (R ${totalUnpaid.toFixed(2)}). Settle in full before placing new orders. Only Super Admin can override.` };
        }
      }
    }

    // OPEN ORDER CHECK: Block if customer already has an open order (pending/picking/ready)
    // Super Admin can override. Skipped when editing an existing order.
    // Sample orders are always allowed (free samples, no payment risk).
    if (!editingOrder && formData.orderType !== "sample") {
      const openStatuses = ["pending", "picking", "ready"];
      const openOrders = (orders || []).filter((o: any) =>
        Number(o.customerId) === Number(formData.customerId) &&
        openStatuses.includes(o.status) &&
        o.orderType !== "quote"
      );
      if (openOrders.length > 0 && !(isSuperAdmin && adminOverride)) {
        const o = openOrders[0];
        const items = o.items?.length || 0;
        const total = Number(o.total || 0).toFixed(2);
        const date = o.createdAt ? new Date(o.createdAt).toLocaleDateString("en-ZA") : "";
        const list = openOrders.map((oo: any) =>
          `  ${oo.orderNumber || oo.id} — ${oo.status?.toUpperCase()} — ${oo.items?.length || 0} items — R${Number(oo.total || 0).toFixed(2)} — ${oo.createdAt ? new Date(oo.createdAt).toLocaleDateString("en-ZA") : ""}`
        ).join("\n");
        return {
          valid: false,
          error: `CUSTOMER HAS OPEN ORDER${openOrders.length > 1 ? "S" : ""}:\n${list}\n\nEdit the existing order or get Super Admin approval to place another.`
        };
      }
    }

    // ZERO AMOUNT VALIDATION: Calculate running total — reject if R0
    if (formData.orderType !== "sample" && formData.orderType !== "quote") {
      let runningSubtotal = 0;
      for (const item of validItems) {
        const stock = (stockItems || []).find((s) => Number(s.id) === Number(item.stockItemId));
        const conversion = item.conversion || 1;
        const basePrice = getEffectivePrice(item.stockItemId);
        const unitPrice = item.unitPrice && item.unitPrice > 0 ? item.unitPrice : basePrice * conversion;
        runningSubtotal += unitPrice * item.quantity;
      }
      const runningTotal = runningSubtotal * 1.15;
      if (runningTotal <= 0) {
        return { valid: false, error: "Order total is R0.00. Please enter a valid unit price for each item before placing the order." };
      }

      // BELOW-CORPORATE VALIDATION: Check custom prices against corporate floor
      const belowItems: string[] = [];
      for (const item of validItems) {
        // Only check items where a custom price was explicitly entered (> 0)
        if (item.unitPrice && item.unitPrice > 0) {
          const stock = (stockItems || []).find((s) => Number(s.id) === Number(item.stockItemId));
          if (stock) {
            const conversion = item.conversion || 1;
            const corporateFloor = Number(stock.corporatePrice || 0) * conversion;
            if (corporateFloor > 0 && item.unitPrice < corporateFloor * 0.99) {
              belowItems.push(`${stock.productName}: R${item.unitPrice.toFixed(2)} (floor R${corporateFloor.toFixed(2)})`);
            }
          }
        }
      }
      if (belowItems.length > 0 && !(canApproveBelowCorporate && adminOverride)) {
        return { valid: false, error: `PRICE BELOW CORPORATE FLOOR:\n${belowItems.join("\n")}\n\nOnly David (Super Admin) can approve below-corporate pricing. Adjust the price to the corporate floor or contact David.` };
      }
    }

    // SUPER ADMIN PIN VALIDATION: if override checkbox is checked, require valid PIN
    if (adminOverride) {
      if (!adminPin || adminPin.trim().length === 0) {
        return { valid: false, error: "Please enter your admin PIN to approve this order." };
      }
      // Resolve PIN from multiple sources (cloud-first: Firebase may not have pin field synced)
      let effectivePin = "";
      // 1. sgf_users in localStorage (Firebase-synced users) — HIGHEST priority (user may have changed PIN)
      try {
        const rawUsers = localStorage.getItem("sgf_users");
        if (rawUsers) {
          const allUsers = JSON.parse(rawUsers);
          const dbUser = allUsers.find((u: any) =>
            String(u.id) === String(user?.id) ||
            (u.name && user?.name && u.name.toLowerCase() === user.name.toLowerCase())
          );
          if (dbUser?.pin != null) effectivePin = String(dbUser.pin);
        }
      } catch { /* ignore */ }
      // 2. Direct localStorage read for currently logged-in user (bypasses React state / tRPC cache)
      if (!effectivePin) {
        try {
          const demoStr = localStorage.getItem("demo_user");
          if (demoStr) {
            const demo = JSON.parse(demoStr);
            if (String(demo?.id) === String(user?.id) && demo.pin != null) {
              effectivePin = String(demo.pin);
            }
          }
        } catch { /* ignore */ }
      }
      // 3. Hardcoded defaults — ONLY as fallback if no stored PIN exists
      if (!effectivePin) {
        const DEFAULT_USERS = [
          { id: 1, name: "Collin", pin: "2580" },
          { id: 2, name: "Adeli", pin: "1111" },
          { id: 3, name: "Inhouse", pin: "2222" },
          { id: 4, name: "Michael", pin: "3333" },
          { id: 5, name: "Nkosana", pin: "4444" },
          { id: 6, name: "Tebogo Bila", pin: "6666" },
          { id: 7, name: "Aggie", pin: "1018" },
          { id: 8, name: "Ronald", pin: "2581" },
          { id: 9, name: "Jolene", pin: "7777" },
          { id: 10, name: "David", pin: "8888" },
        ];
        const defaultUser = DEFAULT_USERS.find((u) =>
          String(u.id) === String(user?.id) ||
          (u.name && user?.name && u.name.toLowerCase() === user.name.toLowerCase())
        );
        if (defaultUser) effectivePin = defaultUser.pin;
      }
      if (String(adminPin).trim() !== String(effectivePin).trim()) {
        return { valid: false, error: "Incorrect admin PIN. Please enter your correct PIN to approve this order." };
      }
    }

    return { valid: true };
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // When editing ANY order, use basic validation (no stock check, no duplicate checks)
    // Stock was already deducted when order was created; we're just updating details
    const check = editingOrder ? canEditOrderBasic() : canPlaceOrder();
    if (!check.valid) { alert(check.error); return; }
    const validItems = formData.items.filter((i) => Number(i.stockItemId) > 0 && Number(i.quantity) > 0);
    // CRITICAL FIX: Coerce IDs to numbers because Firebase returns them as strings.
    // tRPC Zod schema expects numbers; without coercion, client-side validation
    // fails silently (no onError), making the Place Order button appear to do nothing.
    const payload: any = {
      customerId: Number(formData.customerId) || 0,
      orderType: formData.orderType,
      paymentTerms: formData.paymentTerms,
      priceTier: formData.priceTier,
      deliveryAddress: formData.deliveryAddress,
      deliveryDate: formData.deliveryDate || null,
      notes: formData.notes,
      items: validItems.map((item) => ({
        stockItemId: Number(item.stockItemId) || 0,
        quantity: formData.orderType === "sample" && !sampleOverrideRef.current ? 1 : Number(item.quantity) || 0,
        unitPrice: formData.orderType === "sample" ? 0 : (item.unitPrice && item.unitPrice > 0 ? item.unitPrice : undefined),
        unit: item.unit || "each",
        conversion: item.conversion || 1,
        unitLabel: item.unitLabel || "Each"
      }))
    };
    // Only set salesRepName on NEW orders. On edit, preserve original.
    // Use the customer's assigned sales rep, not the logged-in user.
    if (!editingOrder) {
      const customer = (customers || []).find((c) => String(c.id) === String(formData.customerId));
      payload.salesRepName = customer?.salesRepName || user?.name || "";
      // Pass admin override flag for below-corporate pricing approval
      if (adminOverride) {
        payload.adminApproved = true;
      }
      // Pass super admin override for customer blocking (inactive, credit limit, COD overdue)
      if (isSuperAdmin && adminOverride) {
        payload.superAdminOverride = true;
      }
    }
    if (editingOrder) {
      updateOrder.mutate({ id: editingOrder.id, data: payload });
    } else {
      createOrder.mutate(payload);
    }
  }

  function startEditOrder(order: any) {
    setEditingOrder(order);
    sampleOverrideRef.current = order?.orderType === "sample" && user?.role === "super_admin";
    setAdminOverride(false);
    setAdminPin("");
    setFormData({
      customerId: order.customerId, orderType: order.orderType || "regular",
      paymentTerms: order.paymentTerms || "cod", priceTier: order.priceTier || "wholesale",
      deliveryAddress: order.deliveryAddress || "", deliveryDate: order.deliveryDate || "", notes: order.notes || "",
      items: (order.items || []).map((it: any) => ({ stockItemId: it.stockItemId, quantity: it.quantity, unitPrice: it.unitPrice, unit: it.unit || "each", conversion: it.conversion || 1, unitLabel: it.unitLabel || "Each" })),
    });
    // Pre-fill customer search with existing customer name so field is not blank
    const cust = (customers || []).find((c) => c.id === order.customerId);
    setCustomerSearch(cust?.name || "");
    setShowForm(true);
  }

  function canEditOrder(order: any): boolean {
    // ONLY ADMIN can edit orders (admin or super_admin).
    // Sales reps can NO LONGER edit their own orders — they must contact admin.
    // Quotes: only admin can edit while in draft or sent status.
    if (order.orderType === "quote") {
      if (order.status === "converted" || order.status === "rejected") return false;
      return isAdmin;
    }
    // Admin can edit ANY order (including delivered/cancelled/sample_delivered)
    return isAdmin;
  }

  function canCancelOrder(order: any): boolean {
    // ONLY ADMIN can cancel orders.
    // Sales reps can NO LONGER cancel orders — they must contact admin.
    // Quotes: only admin can reject while in draft or sent status.
    if (order.orderType === "quote") {
      if (order.status === "converted" || order.status === "rejected") return false;
      return isAdmin;
    }
    // Admin can cancel ANY non-cancelled order
    return isAdmin && order.status !== "cancelled";
  }

  function canProgressOrder(order: any): boolean {
    // Quotes don't use the normal order status flow
    if (order.orderType === "quote") return false;
    // ONLY ADMIN can click status buttons (Mark Picking / Mark Ready / Mark Delivered)
    if (!isAdmin) return false;
    if (order.status === "delivered" || order.status === "cancelled") return false;
    return true;
  }

  function getCustomer(order: any) {
    return (customers || []).find((c) => c.id === order.customerId);
  }

  function printPickingSlip(order: any) {
    const cfg = getCompanyConfig((order.company || "sgf") as any);
    const customer = getCustomer(order);
    const matchedInvoice = (invoices || []).find((i: any) => i.orderId == order.id);
    const invoiceNumber = matchedInvoice?.invoiceNumber || "N/A";
    const logoUrl = `${window.location.origin}${cfg.logoUrl}`;
    const now = new Date();
    const fmtDate = (d: any) => {
      try { const x = d instanceof Date ? d : new Date(d); if (isNaN(x.getTime())) return "N/A"; const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${x.getDate()} ${m[x.getMonth()]} ${x.getFullYear()}`; } catch { return "N/A"; }
    };
    const fmtDateTime = (d: any) => {
      try { const x = d instanceof Date ? d : new Date(d); if (isNaN(x.getTime())) return "N/A"; const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${x.getDate()} ${m[x.getMonth()]} ${x.getFullYear()}, ${String(x.getHours()).padStart(2,"0")}:${String(x.getMinutes()).padStart(2,"0")}`; } catch { return "N/A"; }
    };
    const printedAt = fmtDateTime(now);
    const printWindow = window.open("", "_blank");
    if (!printWindow) return;
    printWindow.document.write(`
<html><head><title>Picking Slip - ${order.orderNumber}</title>
<style>
  @media print { body { padding: 0; } .no-print { display: none; } }
  body { font-family: Arial, sans-serif; padding: 30px; max-width: 800px; margin: 0 auto; color: #333; }
  .header { text-align: center; margin-bottom: 20px; border-bottom: 3px solid ${cfg.documentColor}; padding-bottom: 15px; }
  .logo-img { height: 55px; margin-bottom: 4px; }
  .logo-fallback { font-size: 28px; font-weight: bold; color: ${cfg.documentColor}; letter-spacing: 1px; display: none; }
  .subtitle { color: #666; font-size: 12px; margin-top: 4px; }
  .doc-title { text-align: center; color: ${cfg.documentColor}; font-size: 22px; font-weight: bold; margin: 15px 0; letter-spacing: 2px; }
  .info-section { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 20px; padding: 15px; background: #f9f9f9; border-radius: 8px; }
  .label { font-size: 10px; color: #888; text-transform: uppercase; letter-spacing: 1px; }
  .value { font-size: 14px; font-weight: 600; margin-top: 3px; color: #222; }
  .inv-num { color: ${cfg.documentColor}; font-size: 16px; }
  table { width: 100%; border-collapse: collapse; margin-top: 15px; }
  th { background: ${cfg.documentColor}; color: white; padding: 12px; text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; }
  td { padding: 12px; border-bottom: 1px solid #e0e0e0; font-size: 13px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 10px; font-weight: bold; text-transform: uppercase; }
  .badge-sample { background: #FFF3E0; color: #E65100; }
  .footer { margin-top: 40px; border-top: 2px solid ${cfg.documentColor}; padding-top: 20px; }
  .signatures { display: grid; grid-template-columns: 1fr 1fr; gap: 40px; margin-top: 20px; }
  .sig-line { border-bottom: 1px solid #333; height: 40px; margin-top: 8px; }
  .sig-label { font-size: 11px; color: #666; margin-top: 6px; }
</style></head><body>
  <div class="header">
    <img class="logo-img" src="${logoUrl}" onerror="this.style.display='none';document.getElementById('logo-fb').style.display='block'" />
    <div id="logo-fb" class="logo-fallback">${cfg.name}</div>
    <div class="subtitle">${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province} ${cfg.address.postalCode} &middot; ${cfg.contact.email}</div>
    <div class="subtitle">Tel: ${cfg.contact.phone}</div>
  </div>
  <div class="doc-title">FACTORY PICKING SLIP</div>
  <div style="text-align:center;margin-bottom:10px;font-size:11px;color:#888;">Printed: ${printedAt}</div>
  <div style="text-align:center;margin-bottom:15px;">
    <span class="badge ${order.orderType === "sample" ? "badge-sample" : ""}">${order.orderType === "sample" ? "SAMPLE ORDER — NO CHARGE" : `PRICE TIER: ${(order.priceTier || "WHOLESALE").toUpperCase()}`}</span>
  </div>
  <div class="info-section">
    <div class="info-block"><div class="label">Invoice Number</div><div class="value inv-num">${invoiceNumber}</div></div>
    <div class="info-block"><div class="label">Order Number</div><div class="value">${order.orderNumber}</div></div>
    <div class="info-block"><div class="label">Date</div><div class="value">${fmtDate(order.createdAt)}</div></div>
    <div class="info-block"><div class="label">Sales Rep</div><div class="value" style="color:${cfg.documentColor};font-weight:700;">${customer?.salesRepName || order.salesRepName || "N/A"}</div></div>
    <div class="info-block"><div class="label">Customer</div><div class="value">${customer?.name || "N/A"}</div></div>
    <div class="info-block"><div class="label">Customer Code</div><div class="value">${customer?.customerCode || "N/A"}</div></div>
    <div class="info-block"><div class="label">Contact Person</div><div class="value">${customer?.contactPerson || "N/A"}</div></div>
    <div class="info-block"><div class="label">Phone</div><div class="value">${customer?.phone || "N/A"}</div></div>
    <div class="info-block" style="grid-column: 1 / -1;"><div class="label">Delivery Address</div><div class="value">${order.deliveryAddress || customer?.physicalAddress || "N/A"}${customer?.city ? `, ${customer.city}` : ""}</div></div>
    ${order.notes ? `<div class="info-block" style="grid-column: 1 / -1;"><div class="label">Notes</div><div class="value" style="font-style:italic;color:#888;">${order.notes}</div></div>` : ""}
  </div>
  <table>
    <thead><tr><th>Product Code</th><th>Product Name</th><th>Qty</th></tr></thead>
    <tbody>
      ${order.items?.map((item: any) => `<tr><td>${item.productCode}</td><td>${item.productName}</td><td style="font-weight:bold;font-size:16px;">${item.quantity}${item.unitLabel ? ` <span style="color:#888;font-size:10px;">${item.unitLabel}</span>` : ""}</td></tr>`).join("") || ""}
    </tbody>
  </table>
  <div class="footer">
    <div class="signatures">
      <div><div class="label">Picked By (Name & Signature)</div><div class="sig-line"></div><div class="sig-label">Print name and sign</div></div>
      <div><div class="label">Time Completed</div><div class="sig-line"></div><div class="sig-label">Date & Time order was picked</div></div>
    </div>
    <div style="margin-top:30px;text-align:center;font-size:10px;color:#999;">This is an internal factory document. Prices are not shown. For office use only.</div>
  </div>
  <script>
    (function(){
      var done=false;
      function printIt(){ if(!done){ done=true; setTimeout(function(){ window.print(); }, 200); } }
      if(document.readyState==='complete') printIt();
      else window.onload=printIt;
      setTimeout(printIt, 2000);
    })();
  </script>
</body></html>`);
    printWindow.document.close();
  }

  /** Print ONE consolidated picklist covering ALL orders currently in Picking.
   *  Factory-floor copy: product totals first (pick by product), then per-order breakdown. */
  function printConsolidatedPicklist() {
    const pickingOrders = ((orders || []) as any[]).filter((o: any) => o.status === "picking");
    if (pickingOrders.length === 0) { alert("No orders in Picking right now."); return; }
    const cfg = getCompanyConfig("sgf");
    const logoUrl = `${window.location.origin}${cfg.logoUrl}`;
    // Group quantities by product across all picking orders
    const totals: Record<string, { productName: string; productCode: string; qty: number }> = {};
    for (const o of pickingOrders) {
      for (const it of o.items || []) {
        const key = `${it.productCode || it.stockItemId}||${it.productName}`;
        if (!totals[key]) totals[key] = { productName: it.productName || "Unknown", productCode: it.productCode || "", qty: 0 };
        totals[key].qty += Number(it.quantity) || 0;
      }
    }
    const totalRows = Object.values(totals).sort((a, b) => a.productName.localeCompare(b.productName));
    const printedAt = new Date().toLocaleString("en-ZA", { dateStyle: "medium", timeStyle: "short" });
    const printWindow = window.open("", "_blank");
    if (!printWindow) return;
    printWindow.document.write(`
<html><head><title>Consolidated Picklist</title>
<style>
  @media print { body { padding: 0; } }
  body { font-family: Arial, sans-serif; padding: 30px; max-width: 800px; margin: 0 auto; color: #333; }
  .header { text-align: center; margin-bottom: 20px; border-bottom: 3px solid ${cfg.documentColor}; padding-bottom: 15px; }
  .logo-img { height: 55px; margin-bottom: 4px; }
  .logo-fallback { font-size: 28px; font-weight: bold; color: ${cfg.documentColor}; letter-spacing: 1px; display: none; }
  .subtitle { color: #666; font-size: 12px; margin-top: 4px; }
  .doc-title { text-align: center; color: ${cfg.documentColor}; font-size: 22px; font-weight: bold; margin: 15px 0; letter-spacing: 2px; }
  table { width: 100%; border-collapse: collapse; margin-top: 15px; }
  th { background: ${cfg.documentColor}; color: white; padding: 10px; text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; }
  td { padding: 10px; border-bottom: 1px solid #e0e0e0; font-size: 13px; }
  .qty { font-weight: bold; font-size: 15px; }
  .section-title { margin-top: 28px; font-size: 13px; font-weight: bold; color: ${cfg.documentColor}; text-transform: uppercase; letter-spacing: 1px; border-bottom: 2px solid ${cfg.documentColor}; padding-bottom: 4px; }
  .order-head { font-size: 12px; font-weight: bold; margin-top: 14px; color: #222; }
  .order-meta { font-size: 11px; color: #888; margin-bottom: 4px; }
  .sig { margin-top: 40px; display: grid; grid-template-columns: 1fr 1fr; gap: 40px; }
  .sig-line { border-bottom: 1px solid #333; height: 40px; }
  .sig-label { font-size: 11px; color: #666; margin-top: 6px; }
  .footer-note { margin-top: 30px; text-align: center; font-size: 10px; color: #999; }
</style></head><body>
  <div class="header">
    <img class="logo-img" src="${logoUrl}" onerror="this.style.display='none';document.getElementById('logo-fb').style.display='block'" />
    <div id="logo-fb" class="logo-fallback">${cfg.name}</div>
    <div class="subtitle">${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province} ${cfg.address.postalCode} &middot; ${cfg.contact.email}</div>
    <div class="subtitle">Tel: ${cfg.contact.phone}</div>
  </div>
  <div class="doc-title">CONSOLIDATED PICKLIST</div>
  <div style="text-align:center;margin-bottom:10px;font-size:11px;color:#888;">Printed: ${printedAt} &middot; ${pickingOrders.length} order(s) in picking</div>

  <div class="section-title">Pick by product — total quantities</div>
  <table>
    <thead><tr><th>Product Code</th><th>Product Name</th><th style="text-align:right;">Total Qty</th></tr></thead>
    <tbody>
      ${totalRows.map((r) => `<tr><td>${r.productCode}</td><td>${r.productName}</td><td class="qty" style="text-align:right;">${r.qty}</td></tr>`).join("")}
    </tbody>
  </table>

  <div class="section-title">Per-order breakdown</div>
  ${pickingOrders.map((o: any) => `
    <div class="order-head">${o.orderNumber} — ${(getCustomer(o)?.name || o.customerName || "N/A")}</div>
    <div class="order-meta">${(o.items || []).length} item(s)${(o as any).deliveryDate ? ` &middot; deliver ${(o as any).deliveryDate}` : ""}</div>
    <table>
      <thead><tr><th>Product Code</th><th>Product Name</th><th style="text-align:right;">Qty</th></tr></thead>
      <tbody>
        ${(o.items || []).map((it: any) => `<tr><td>${it.productCode || ""}</td><td>${it.productName || "Unknown"}</td><td class="qty" style="text-align:right;">${it.quantity}${it.unitLabel ? ` <span style="color:#888;font-size:10px;">${it.unitLabel}</span>` : ""}</td></tr>`).join("")}
      </tbody>
    </table>
  `).join("")}

  <div class="sig">
    <div><div class="sig-line"></div><div class="sig-label">Picked By (Name &amp; Signature)</div></div>
    <div><div class="sig-line"></div><div class="sig-label">Time Completed</div></div>
  </div>
  <div class="footer-note">Internal factory document. Prices are not shown. For office use only.</div>
  <script>
    (function(){ var done=false; function printIt(){ if(!done){ done=true; setTimeout(function(){ window.print(); }, 200); } } if(document.readyState==='complete') printIt(); else window.onload=printIt; setTimeout(printIt, 2000); })();
  </script>
</body></html>`);
    printWindow.document.close();
  }

  /** Print a professional quote document on Supreme Global Foods stationery */
  function printQuote(order: any) {
    const cfg = getCompanyConfig((order.company || "sgf") as any);
    const customer = getCustomer(order);
    const logoUrl = `${window.location.origin}${cfg.logoUrl}`;
    const fmtDate = (d: any) => {
      try { const x = d instanceof Date ? d : new Date(d); if (isNaN(x.getTime())) return "N/A"; const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${x.getDate()} ${m[x.getMonth()]} ${x.getFullYear()}`; } catch { return "N/A"; }
    };
    const orderDate = new Date(order.createdAt || Date.now());
    const validUntil = new Date(orderDate);
    validUntil.setDate(validUntil.getDate() + 30);
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(`
<html><head><title>Quote - ${order.orderNumber}</title>
<style>
  @page { size: A4; margin: 10mm; }
  @media print { body { padding: 0; } .no-print { display: none; } }
  body { font-family: Arial, sans-serif; padding: 20px; max-width: 800px; margin: 0 auto; color: #333; }
  .header { text-align: center; margin-bottom: 12px; border-bottom: 3px solid ${cfg.documentColor}; padding-bottom: 10px; }
  .logo-img { height: 45px; margin-bottom: 2px; }
  .logo-fallback { font-size: 24px; font-weight: bold; color: ${cfg.documentColor}; letter-spacing: 1px; display: none; }
  .subtitle { color: #666; font-size: 11px; margin-top: 2px; }
  .doc-title { text-align: center; color: ${cfg.documentColor}; font-size: 20px; font-weight: bold; margin: 10px 0; letter-spacing: 2px; }
  .badge { display: inline-block; padding: 3px 10px; border-radius: 4px; font-size: 10px; font-weight: bold; text-transform: uppercase; background: #6366F1; color: white; }
  .info-section { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 12px; padding: 10px; background: #f9f9f9; border-radius: 6px; }
  .label { font-size: 9px; color: #888; text-transform: uppercase; letter-spacing: 1px; }
  .value { font-size: 12px; font-weight: 600; margin-top: 2px; color: #222; }
  .full-width { grid-column: 1 / -1; }
  table { width: 100%; border-collapse: collapse; margin-top: 10px; }
  th { background: ${cfg.documentColor}; color: white; padding: 8px; text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: 1px; }
  td { padding: 8px; border-bottom: 1px solid #e0e0e0; font-size: 11px; }
  .text-right { text-align: right; }
  .totals { margin-top: 12px; padding: 10px; background: #fafafa; border-radius: 6px; border-left: 4px solid ${cfg.documentColor}; }
  .total-row { display: flex; justify-content: space-between; padding: 4px 0; font-size: 12px; }
  .total-final { font-size: 16px; font-weight: bold; color: ${cfg.documentColor}; border-top: 2px solid ${cfg.documentColor}; padding-top: 6px; margin-top: 4px; }
  .terms { margin-top: 14px; padding: 10px; background: #f5f5f5; border-radius: 6px; }
  .terms-title { font-size: 11px; font-weight: bold; color: ${cfg.documentColor}; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 6px; }
  .terms-text { font-size: 10px; color: #666; line-height: 1.5; }
  .footer { margin-top: 16px; text-align: center; font-size: 10px; color: #999; border-top: 1px solid #e0e0e0; padding-top: 10px; }
  .banking { margin-top: 12px; padding: 10px; background: #fafafa; border-radius: 6px; border: 1px solid #e0e0e0; }
  .banking-title { font-size: 11px; font-weight: bold; color: ${cfg.documentColor}; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 6px; }
  .banking-row { display: grid; grid-template-columns: 120px 1fr; font-size: 11px; padding: 2px 0; }
  .banking-label { color: #888; }
  .banking-value { color: #333; font-weight: 600; }
</style></head><body>
  <div class="header">
    <img class="logo-img" src="${logoUrl}" onerror="this.style.display='none';document.getElementById('logo-fb').style.display='block'" />
    <div id="logo-fb" class="logo-fallback">${cfg.name}</div>
    <div class="subtitle">${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province} ${cfg.address.postalCode}</div>
    <div class="subtitle">${cfg.contact.email} &middot; Tel: ${cfg.contact.phone}</div>
  </div>
  <div class="doc-title">QUOTATION</div>
  <div style="text-align:center;margin-bottom:10px;"><span class="badge">QUOTE</span></div>
  <div class="info-section">
    <div><div class="label">Quote Number</div><div class="value" style="color:${cfg.documentColor};font-size:14px;">${order.orderNumber}</div></div>
    <div><div class="label">Date</div><div class="value">${fmtDate(orderDate)}</div></div>
    <div><div class="label">Printed</div><div class="value">${new Date().toLocaleString("en-ZA", { dateStyle: "medium", timeStyle: "short" })}</div></div>
    <div><div class="label">Valid Until</div><div class="value" style="color:#6366F1;">${fmtDate(validUntil)}</div></div>
    <div><div class="label">Prepared By</div><div class="value">${customer?.salesRepName || order.salesRepName || "N/A"}</div></div>
    <div class="full-width" style="margin-top:4px;border-top:1px solid #e0e0e0;padding-top:8px;">
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <div>
          <div class="label">Customer</div><div class="value">${customer?.name || "N/A"}</div>
          <div class="label" style="margin-top:4px;">Customer Code</div><div class="value">${customer?.customerCode || "N/A"}</div>
          <div class="label" style="margin-top:4px;">Contact Person</div><div class="value">${customer?.contactPerson || "N/A"}</div>
          <div class="label" style="margin-top:4px;">Phone</div><div class="value">${customer?.phone || "N/A"}</div>
        </div>
        <div>
          <div class="label">Delivery Address</div><div class="value">${order.deliveryAddress || customer?.physicalAddress || "N/A"}${customer?.city ? `, ${customer.city}` : ""}</div>
          <div class="label" style="margin-top:4px;">Payment Terms</div><div class="value">${order.paymentTerms === "cod" ? "Cash on Delivery" : order.paymentTerms === "7_days" ? "7 Days" : order.paymentTerms === "14_days" ? "14 Days" : order.paymentTerms === "30_days" ? "30 Days" : order.paymentTerms || "N/A"}</div>
          <div class="label" style="margin-top:4px;">Price Tier</div><div class="value">${(order.priceTier || "wholesale").toUpperCase()}</div>
        </div>
      </div>
    </div>
  </div>
  <table>
    <thead><tr><th>Product Code</th><th>Product Name</th><th style="text-align:center;">Qty</th><th style="text-align:right;">Unit</th><th style="text-align:right;">Unit Price</th><th style="text-align:right;">Line Total</th></tr></thead>
    <tbody>
      ${order.items?.map((item: any) => `
        <tr>
          <td>${item.productCode || "N/A"}</td>
          <td><strong>${item.productName || "Unknown"}</strong>${item.unitLabel ? `<br/><span style="color:#888;font-size:9px;">${item.unitLabel}</span>` : ""}</td>
          <td style="text-align:center;font-weight:bold;">${item.quantity}</td>
          <td style="text-align:right;">${item.unit || "each"}</td>
          <td style="text-align:right;">R ${safeNum(item.unitPrice).toFixed(2)}</td>
          <td style="text-align:right;font-weight:600;">R ${safeNum(item.lineTotal).toFixed(2)}</td>
        </tr>
      `).join("") || ""}
    </tbody>
  </table>
  <div class="totals">
    <div class="total-row"><span>Subtotal</span><span>R ${safeNum(order.subtotal).toFixed(2)}</span></div>
    <div class="total-row"><span>VAT (15%)</span><span>R ${safeNum(order.vatAmount).toFixed(2)}</span></div>
    <div class="total-row total-final"><span>QUOTE TOTAL</span><span>R ${safeNum(order.total).toFixed(2)}</span></div>
  </div>
  ${order.notes ? `<div style="margin-top:10px;padding:8px;background:#fff8e1;border-radius:6px;border-left:3px solid ${cfg.documentColor};"><div class="label">Notes</div><div style="font-size:11px;color:#666;font-style:italic;margin-top:2px;">${order.notes}</div></div>` : ""}
  <div class="banking">
    <div class="banking-title">Banking Details</div>
    <div class="banking-row"><div class="banking-label">Bank Name</div><div class="banking-value">${banking?.bankName || "N/A"}</div></div>
    <div class="banking-row"><div class="banking-label">Account Name</div><div class="banking-value">${banking?.accountName || "N/A"}</div></div>
    <div class="banking-row"><div class="banking-label">Account Number</div><div class="banking-value">${banking?.accountNumber || "N/A"}</div></div>
    <div class="banking-row"><div class="banking-label">Branch Code</div><div class="banking-value">${banking?.branchCode || "N/A"}</div></div>
  </div>
  <div class="terms">
    <div class="terms-title">Terms &amp; Conditions</div>
    <div class="terms-text">
      1. This quotation is valid for 30 days from the date of issue.<br/>
      2. Prices are subject to change after the validity period.<br/>
      3. Stock availability is confirmed at the time of order placement.<br/>
      4. Payment terms: ${order.paymentTerms === "cod" ? "Cash on Delivery" : order.paymentTerms === "7_days" ? "7 Days from invoice date" : order.paymentTerms === "14_days" ? "14 Days from invoice date" : order.paymentTerms === "30_days" ? "30 Days from invoice date" : "As agreed"}.<br/>
      5. To accept this quote, please contact your sales representative or reply to this quotation.<br/>
      6. VAT is included at 15% as per South African tax regulations.<br/>
      7. Delivery address must be confirmed before dispatch.
    </div>
  </div>
  <div class="footer">
    ${cfg.legalName} &middot; ${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province}, ${cfg.address.postalCode}<br/>
    ${cfg.contact.email} &middot; Tel: ${cfg.contact.phone}<br/>
    <em>This is a quotation and not a tax invoice. No VAT registration number is shown on quotations.</em>
  </div>
  <script>
    (function(){ var done=false; function printIt(){ if(!done){ done=true; setTimeout(function(){ window.print(); }, 200); } } if(document.readyState==='complete') printIt(); else window.onload=printIt; setTimeout(printIt, 2000); })();
  </script>
</body></html>`);
    w.document.close();
  }

  /** Generate a mailto: link with quote summary for email sending */
  function sendQuoteEmail(order: any) {
    const cfg = getCompanyConfig((order.company || "sgf") as any);
    const banking = cfg.banking;
    const customer = getCustomer(order);
    const customerEmail = customer?.email || "";
    const customerName = customer?.name || "Valued Customer";
    const subject = encodeURIComponent(`Quotation ${order.orderNumber} — ${cfg.name}`);
    const itemsList = (order.items || []).map((item: any) =>
      `• ${item.productName} (${item.productCode || "N/A"}) — ${item.quantity} ${item.unit || "each"} × R${safeNum(item.unitPrice).toFixed(2)} = R${safeNum(item.lineTotal).toFixed(2)}`
    ).join("\n");
    const body = encodeURIComponent(
      `Dear ${customerName},\n\n` +
      `Please find below your quotation from ${cfg.name}.\n\n` +
      `QUOTE NUMBER: ${order.orderNumber}\n` +
      `DATE: ${new Date(order.createdAt).toLocaleDateString("en-ZA")}\n` +
      `VALID UNTIL: ${new Date(new Date(order.createdAt).getTime() + 30 * 24 * 60 * 60 * 1000).toLocaleDateString("en-ZA")}\n` +
      `SALES REP: ${customer?.salesRepName || order.salesRepName || "N/A"}\n\n` +
      `ITEMS:\n${itemsList}\n\n` +
      `SUBTOTAL: R${safeNum(order.subtotal).toFixed(2)}\n` +
      `VAT (15%): R${safeNum(order.vatAmount).toFixed(2)}\n` +
      `TOTAL: R${safeNum(order.total).toFixed(2)}\n\n` +
      `PAYMENT TERMS: ${order.paymentTerms === "cod" ? "Cash on Delivery" : order.paymentTerms === "7_days" ? "7 Days" : order.paymentTerms === "14_days" ? "14 Days" : order.paymentTerms === "30_days" ? "30 Days" : "As agreed"}\n` +
      `DELIVERY ADDRESS: ${order.deliveryAddress || customer?.physicalAddress || "As per customer record"}\n\n` +
      `BANKING DETAILS:\n` +
      `Bank: ${banking?.bankName || "N/A"}\n` +
      `Account Name: ${banking?.accountName || "N/A"}\n` +
      `Account Number: ${banking?.accountNumber || "N/A"}\n` +
      `Branch Code: ${banking?.branchCode || "N/A"}\n\n` +
      `To accept this quote, please reply to this email or contact your sales representative.\n\n` +
      `Kind regards,\n` +
      `${customer?.salesRepName || order.salesRepName || cfg.name + " Team"}\n` +
      `${cfg.contact.email} | Tel: ${cfg.contact.phone}\n\n` +
      `—\n${cfg.name}\n${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province} ${cfg.address.postalCode}`
    );
    const mailtoLink = `mailto:${customerEmail}?subject=${subject}&body=${body}`;
    window.location.href = mailtoLink;
  }

  const filteredOrders = (orders || [])
    .filter((o) => {
      // View filters (row 2) override the queue tab when one is selected
      if (viewFilter === "sample") return o.orderType === "sample";
      if (viewFilter === "quotes") return o.orderType === "quote";
      if (viewFilter === "delivered") return o.status === "delivered";
      if (viewFilter === "cancelled") return o.status === "cancelled";
      // Queue tabs (row 1)
      if (queueTab === "all") return true;
      if (queueTab === "approval") return orderNeedsApproval(o);
      if (queueTab === "pending") return o.status === "pending";
      if (queueTab === "picking") return o.status === "picking";
      return o.status === "ready";
    })
    .filter((o) => {
      if (!orderSearch.trim()) return true;
      const q = orderSearch.toLowerCase();
      return (
        (o.orderNumber || "").toLowerCase().includes(q) ||
        (o.customer?.name || "").toLowerCase().includes(q) ||
        (o.customerName || "").toLowerCase().includes(q) ||
        (o.status || "").toLowerCase().includes(q) ||
        (o.invoiceNumber || "").toLowerCase().includes(q)
      );
    })
    .sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  const orderCheck = editingOrder && isAdmin ? canEditOrderBasic() : canPlaceOrder();

  // PICKER ROLE: factory staff see the Phase 2 digital picking view instead of the
  // orders page — it lists orders in Picking with tick-off items and NO pricing.
  if (user?.role === "picker") {
    return <PickingView />;
  }

  // DRIVER ROLE: delivery staff see the Phase 3 delivery view instead of the
  // orders page — orders in Ready, customer signature + photos on delivery.
  if (user?.role === "driver") {
    return <DeliveryView />;
  }

  // Warning banner: show open orders for the selected customer
  const customerOpenOrders = useMemo(() => {
    if (!formData.customerId || editingOrder) return [];
    const openStatuses = ["pending", "picking", "ready"];
    return (orders || []).filter((o: any) =>
      Number(o.customerId) === Number(formData.customerId) &&
      openStatuses.includes(o.status) &&
      o.orderType !== "quote"
    );
  }, [formData.customerId, orders, editingOrder]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem, 3vw, 2.5rem)", letterSpacing: "-0.03em" }}>Orders</h1>
          <p className="text-[#8A8B8C] font-body text-sm mt-1">{stats?.total || 0} orders &middot; R {(stats?.totalValue || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} total value</p>
        </div>
        <button onClick={() => { setShowForm(true); setEditingOrder(null); sampleOverrideRef.current = false; resetForm(); if (viewFilter === "quotes") setFormData(prev => ({ ...prev, orderType: "quote" })); }} className="btn-primary"><Plus className="w-4 h-4" /> {viewFilter === "quotes" ? "New Quote" : "New Order"}</button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {[
          { key: "pending", label: "PENDING", color: STATUS_LABELS.pending.color, value: stats?.pending },
          { key: "picking", label: "PICKING", color: STATUS_LABELS.picking.color, value: stats?.picking },
          { key: "ready", label: "READY", color: STATUS_LABELS.ready.color, value: stats?.ready },
          { key: "delivered", label: "DELIVERED", color: STATUS_LABELS.delivered.color, value: stats?.delivered },
          { key: "quotes", label: "QUOTES", color: "#6366F1", value: stats?.quotes },
        ].map((card) => (
          <div key={card.key} className="card-surface p-3 text-center">
            <div className="label-text mb-1">{card.label}</div>
            <div className="stat-number" style={{ fontSize: "1.5rem", color: card.color }}>
              {card.value ?? 0}
            </div>
          </div>
        ))}
      </div>

      {/* Queue tabs (row 1): For Approval / Pending / Picking-Picklist / Ready for Delivery / All */}
      <div className="flex flex-wrap gap-2">
        {queueTabs.map((tab) => {
          const count = tab.key === "approval" ? queueCounts.approval : tab.key === "pending" ? queueCounts.pending : tab.key === "picking" ? queueCounts.picking : tab.key === "ready" ? queueCounts.ready : null;
          return (
            <button key={tab.key} onClick={() => setQueueTab(tab.key)} className="px-4 py-2 rounded-full text-sm font-body font-medium transition-all cursor-pointer" style={{ backgroundColor: queueTab === tab.key ? "#D4A843" : "#18191A", color: queueTab === tab.key ? "#0A0A0B" : "#8A8B8C", border: queueTab === tab.key ? "none" : "1px solid #2A2B2C" }}>
              {tab.label}{count !== null && count > 0 ? ` (${count})` : ""}
            </button>
          );
        })}
      </div>

      {/* View filters (row 2): All / Delivered / Cancelled / Samples / Quotes */}
      <div className="flex flex-wrap gap-2">
        {viewFilters.map((tab) => (
          <button key={tab.key} onClick={() => setViewFilter(tab.key)} className="px-3 py-1.5 rounded-full text-xs font-body font-medium transition-all cursor-pointer" style={{ backgroundColor: viewFilter === tab.key ? "#2A2B2C" : "transparent", color: viewFilter === tab.key ? "#E8E8E9" : "#8A8B8C", border: "1px solid #2A2B2C" }}>{tab.label}</button>
        ))}
      </div>

      {/* TAB1 explainer */}
      {queueTab === "approval" && viewFilter === "all" && (
        <div className="p-3 rounded-lg text-xs" style={{ backgroundColor: "rgba(245, 158, 11, 0.08)", border: "1px solid rgba(245, 158, 11, 0.3)", color: "#F59E0B" }}>
          <AlertTriangle className="w-3 h-3 inline mr-1" />Orders with below-corporate pricing or a Super Admin override used at placement. Only David (Super Admin) can approve below-corporate pricing. Review them here before they move to picking.
        </div>
      )}

      {/* TAB3: consolidated picklist for the factory floor */}
      {queueTab === "picking" && viewFilter === "all" && queueCounts.picking > 0 && (
        <div className="flex justify-end">
          <button onClick={printConsolidatedPicklist} className="btn-secondary text-xs"><Printer className="w-3 h-3" /> Print Consolidated Picklist ({queueCounts.picking} order{queueCounts.picking > 1 ? "s" : ""})</button>
        </div>
      )}

      <div className="relative">
        <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#8A8B8C]" />
        <input
          type="text"
          value={orderSearch}
          onChange={(e) => setOrderSearch(e.target.value)}
          placeholder="Search by order number, customer name, status or invoice number..."
          className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg pl-10 pr-4 py-2.5 text-sm text-white placeholder-[#555] focus:outline-none focus:border-[#D4A843]"
        />
        {orderSearch && (
          <button onClick={() => setOrderSearch("")} className="absolute right-3 top-1/2 -translate-y-1/2 text-[#8A8B8C] hover:text-white text-xs">Clear</button>
        )}
      </div>

      <div className="card-surface overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr style={{ backgroundColor: "#131415", borderBottom: "1px solid #222324" }}>
                <th className="text-left p-4 label-text">Order #</th>
                <th className="text-left p-4 label-text">Customer</th>
                <th className="text-left p-4 label-text">Tier</th>
                <th className="text-left p-4 label-text">Rep</th>
                <th className="text-left p-4 label-text">Placed</th>
                <th className="text-right p-4 label-text">Items</th>
                <th className="text-right p-4 label-text">Total</th>
                <th className="text-left p-4 label-text">Status</th>
                <th className="text-right p-4 label-text">Actions</th>
              </tr>
            </thead>
            <tbody>
              {(filteredOrders || []).map((order) => (
                <>
                  <tr key={order.id} className="transition-colors hover:bg-[#131415]" style={{ borderBottom: "1px solid #18191A" }}>
                    <td className="p-4 font-mono-data text-xs text-[#D4A843] cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}>
                      {order.orderNumber}
                      {order.orderType === "sample" && <span className="ml-2 status-badge text-xs" style={{ backgroundColor: "rgba(212, 168, 67, 0.15)", color: "#D4A843" }}><FlaskConical className="w-3 h-3 inline" /> SAMPLE</span>}
                      {order.orderType === "quote" && <span className="ml-2 status-badge text-xs" style={{ backgroundColor: "rgba(99, 102, 241, 0.15)", color: "#6366F1" }}><FileText className="w-3 h-3 inline" /> QUOTE</span>}
                      {order.orderType === "quote" && order.status === "converted" && (
                        <span className="ml-2 status-badge text-xs" style={{ backgroundColor: "rgba(74, 222, 128, 0.15)", color: "#4ADE80" }}>→ {order.convertedOrderNumber}</span>
                      )}
                      {isAdmin && order.orderType !== "quote" && !(invoices || []).some((inv: any) => inv.orderId == order.id && (inv.invoiceNumber?.startsWith("SGF") || inv.invoiceNumber?.startsWith("RC"))) && (
                        <span className="ml-2 status-badge text-xs" style={{ backgroundColor: "rgba(239, 68, 68, 0.15)", color: "#EF4444" }}>NO INVOICE</span>
                      )}
                      {/* DATA CORRUPTION WARNING: invoice cancelled but order status not cancelled */}
                      {(invoices || []).some((inv: any) => inv.orderId == order.id && inv.status === "cancelled") && order.status !== "cancelled" && (
                        <span className="ml-2 status-badge text-xs" style={{ backgroundColor: "rgba(245, 158, 11, 0.15)", color: "#F59E0B" }} title="Invoice is cancelled but order status is not. Click Cancel to fix.">
                          <AlertTriangle className="w-3 h-3 inline" /> NEEDS CANCEL
                        </span>
                      )}
                    </td>
                    <td className="p-4 text-sm text-[#E8E8E9] font-body cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}>{(getCustomer(order)?.name || order.customerName || "N/A")}</td>
                    <td className="p-4 cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}>
                      {order.orderType === "sample"
                        ? <span className="status-badge text-xs" style={{ backgroundColor: "rgba(212, 168, 67, 0.12)", color: "#D4A843" }}><FlaskConical className="w-3 h-3 inline" /> SAMPLE</span>
                        : order.orderType === "quote"
                        ? <span className="status-badge text-xs" style={{ backgroundColor: "rgba(99, 102, 241, 0.12)", color: "#6366F1" }}><FileText className="w-3 h-3 inline" /> QUOTE</span>
                        : <span className="status-badge text-xs" style={{ backgroundColor: `${PRICE_TIERS.find((t) => t.key === order.priceTier)?.color || "#4ADE80"}20`, color: PRICE_TIERS.find((t) => t.key === order.priceTier)?.color || "#4ADE80" }}>{order.priceTier?.toUpperCase() || "WHOLESALE"}</span>
                      }
                    </td>
                    <td className="p-4 cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}>
                      <div className="text-xs text-white font-body">{(order as any).salesRepName || (order as any).createdBy || "—"}</div>
                    </td>
                    <td className="p-4 text-sm text-[#8A8B8C] font-body cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}>
                      {new Date(order.createdAt).toLocaleDateString("en-ZA")}
                      <div className="text-[10px] text-[#5A5B5C]">{new Date(order.createdAt).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}</div>
                    </td>
                    <td className="p-4 text-right text-sm text-white font-display cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}>{order.items?.length || 0}</td>
                    <td className="p-4 text-right font-display font-semibold cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)} style={{ color: order.orderType === "sample" ? "#D4A843" : order.orderType === "quote" ? "#6366F1" : "#FFFFFF" }}>
                      {order.orderType === "sample" ? "R 0.00" : `R ${safeNum(order.total).toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                    </td>
                    <td className="p-4 cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}>
                      <span className="status-badge" style={{ backgroundColor: `${STATUS_LABELS[order.status]?.color}20`, color: STATUS_LABELS[order.status]?.color }}>{STATUS_LABELS[order.status]?.label || order.status}</span>
                      {((order as any).pickingStartedAt || (order as any).pickingCompletedAt) && (order.status === "picking" || order.status === "ready") && (
                        <div className="text-[10px] text-[#8A8B8C] font-body mt-1">
                          {(order as any).pickingStartedAt && <>pick {(order as any).pickingStartedBy ? `${(order as any).pickingStartedBy} ` : ""}{new Date((order as any).pickingStartedAt).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}<br /></>}
                          {(order as any).pickingCompletedAt && <>done {new Date((order as any).pickingCompletedAt).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}</>}
                        </div>
                      )}
                    </td>
                    <td className="p-4 text-right">
                      <div className="flex items-center justify-end gap-2 flex-wrap">
                        {/* Status flow buttons for normal orders */}
                        {canProgressOrder(order) && order.status === "pending" && (
                          <button onClick={(e) => { e.stopPropagation(); updateStatus.mutate({ id: order.id, status: "picking" }); }} className="btn-primary text-xs"><Package className="w-3 h-3" /> Mark Picking</button>
                        )}
                        {canProgressOrder(order) && order.status === "picking" && (
                          <button onClick={(e) => { e.stopPropagation(); updateStatus.mutate({ id: order.id, status: "ready" }); }} className="btn-primary text-xs"><CheckCircle className="w-3 h-3" /> Mark Ready</button>
                        )}
                        {canProgressOrder(order) && order.status === "ready" && (
                          <button onClick={(e) => { e.stopPropagation(); updateStatus.mutate({ id: order.id, status: "delivered" }); }} className="btn-primary text-xs"><Truck className="w-3 h-3" /> Mark Delivered</button>
                        )}
                        {/* Quote actions */}
                        {order.orderType === "quote" && order.status !== "converted" && order.status !== "rejected" && (
                          <>
                            {order.status === "draft" && (
                              <>
                                <button onClick={(e) => { e.stopPropagation(); printQuote(order); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(212,168,67,0.3)", color: "#D4A843" }}><Printer className="w-3 h-3" /> Print</button>
                                <button onClick={(e) => { e.stopPropagation(); sendQuoteEmail(order); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(99,102,241,0.3)", color: "#6366F1" }}><Mail className="w-3 h-3" /> Email</button>
                                <button onClick={(e) => { e.stopPropagation(); if (confirm("Mark this quote as sent to customer?")) updateStatus.mutate({ id: order.id, status: "sent" }); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(99,102,241,0.3)", color: "#6366F1" }}><FileText className="w-3 h-3" /> Send</button>
                              </>
                            )}
                            {order.status === "sent" && (
                              <>
                                <button onClick={(e) => { e.stopPropagation(); printQuote(order); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(212,168,67,0.3)", color: "#D4A843" }}><Printer className="w-3 h-3" /> Print</button>
                                <button onClick={(e) => { e.stopPropagation(); sendQuoteEmail(order); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(99,102,241,0.3)", color: "#6366F1" }}><Mail className="w-3 h-3" /> Email</button>
                                <button onClick={(e) => { e.stopPropagation(); if (confirm("Mark this quote as accepted by customer?")) updateStatus.mutate({ id: order.id, status: "accepted" }); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(34,197,94,0.3)", color: "#22C55E" }}><CheckCircle className="w-3 h-3" /> Accept</button>
                                <button onClick={(e) => { e.stopPropagation(); if (confirm("Customer accepted the quote? Convert to order?")) convertQuoteToOrder.mutate({ quoteId: order.id }); }} className="btn-primary text-xs" style={{ backgroundColor: "#6366F1" }}><ShoppingBag className="w-3 h-3" /> Convert to Order</button>
                              </>
                            )}
                            {order.status === "accepted" && (
                              <>
                                <button onClick={(e) => { e.stopPropagation(); printQuote(order); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(212,168,67,0.3)", color: "#D4A843" }}><Printer className="w-3 h-3" /> Print</button>
                                <button onClick={(e) => { e.stopPropagation(); sendQuoteEmail(order); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(99,102,241,0.3)", color: "#6366F1" }}><Mail className="w-3 h-3" /> Email</button>
                                <button onClick={(e) => { e.stopPropagation(); if (confirm("Convert this accepted quote to an order?")) convertQuoteToOrder.mutate({ quoteId: order.id }); }} className="btn-primary text-xs" style={{ backgroundColor: "#6366F1" }}><ShoppingBag className="w-3 h-3" /> Convert to Order</button>
                              </>
                            )}
                          </>
                        )}
                        {canEditOrder(order) && (
                          <button onClick={(e) => { e.stopPropagation(); startEditOrder(order); }} className="p-1.5 rounded hover:bg-[#222324]" title="Edit order"><Pencil className="w-4 h-4 text-[#D4A843]" /></button>
                        )}
                        {expandedOrder === order.id ? <ChevronUp className="w-4 h-4 text-[#8A8B8C]" /> : <ChevronDown className="w-4 h-4 text-[#8A8B8C]" />}
                      </div>
                    </td>
                  </tr>
                  {expandedOrder === order.id && (
                    <tr><td colSpan={8} className="p-0">
                      <div className="p-6" style={{ backgroundColor: "#0A0A0B" }}>
                        {/* Status flow indicator */}
                        <div className="flex items-center gap-2 mb-4 p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}>
                          {order.orderType === "quote" ? (
                            // Quote status flow
                            ["draft", "sent", "accepted", "converted"].map((s, i, arr) => {
                              const isCurrent = order.status === s;
                              const isPast = ["sent", "accepted", "converted"].indexOf(order.status) > ["draft", "sent", "accepted", "converted"].indexOf(s);
                              const colors: Record<string, string> = { draft: "#8A8B8C", sent: "#6366F1", accepted: "#4ADE80", converted: "#D4A843" };
                              return (
                                <div key={s} className="flex items-center gap-2">
                                  <span className="text-xs font-body px-3 py-1 rounded-full" style={{ backgroundColor: isCurrent ? `${colors[s]}30` : isPast ? `${colors[s]}15` : "#222324", color: isCurrent ? colors[s] : isPast ? "#8A8B8C" : "#555", border: isCurrent ? `1px solid ${colors[s]}` : "1px solid transparent", fontWeight: isCurrent ? 700 : 400 }}>
                                    {STATUS_LABELS[s]?.label}
                                  </span>
                                  {i < arr.length - 1 && <span style={{ color: isPast ? "#4ADE80" : "#333" }}>→</span>}
                                </div>
                              );
                            })
                          ) : (
                            // Normal order status flow
                            ["pending", "picking", "ready", "delivered"].map((s, i, arr) => {
                              const isCurrent = order.status === s;
                              const isPast = arr.indexOf(order.status) > i;
                              const colors: Record<string, string> = { pending: "#F59E0B", picking: "#6366F1", ready: "#4ADE80", delivered: "#4ADE80" };
                              return (
                                <div key={s} className="flex items-center gap-2">
                                  <span className="text-xs font-body px-3 py-1 rounded-full" style={{ backgroundColor: isCurrent ? `${colors[s]}30` : isPast ? `${colors[s]}15` : "#222324", color: isCurrent ? colors[s] : isPast ? "#8A8B8C" : "#555", border: isCurrent ? `1px solid ${colors[s]}` : "1px solid transparent", fontWeight: isCurrent ? 700 : 400 }}>
                                    {STATUS_LABELS[s]?.label}
                                  </span>
                                  {i < arr.length - 1 && <span style={{ color: isPast ? "#4ADE80" : "#333" }}>→</span>}
                                </div>
                              );
                            })
                          )}
                        </div>

                        <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
                          <div>
                            <h3 className="font-display font-semibold text-white">{order.orderType === "quote" ? "Quote Details" : "Order Details"}</h3>
                            <span className="text-xs text-[#8A8B8C]">
                              {order.orderType === "sample" ? "Sample Order — No Charge" :
                               order.orderType === "quote" ? `Quote — ${order.status === "converted" ? `Converted to ${order.convertedOrderNumber}` : "Waiting for customer acceptance"}` :
                               `Price Tier: ${(order.priceTier || "wholesale").toUpperCase()}`}
                            </span>
                          </div>
                          <div className="flex gap-2 flex-wrap">
                            {canEditOrder(order) && (
                              <button onClick={() => startEditOrder(order)} className="btn-secondary text-xs" style={{ borderColor: "rgba(212,168,67,0.3)" }}><Pencil className="w-3 h-3" /> Edit {order.orderType === "quote" ? "Quote" : "Order"}</button>
                            )}
                            {order.orderType === "quote" && (
                              <>
                                <button onClick={() => printQuote(order)} className="btn-secondary text-xs" style={{ borderColor: "rgba(212,168,67,0.3)", color: "#D4A843" }}><Printer className="w-3 h-3" /> Print Quote</button>
                                <button onClick={() => sendQuoteEmail(order)} className="btn-secondary text-xs" style={{ borderColor: "rgba(99,102,241,0.3)", color: "#6366F1" }}><Mail className="w-3 h-3" /> Email Quote</button>
                              </>
                            )}
                            {order.orderType !== "quote" && (
                              <button onClick={() => printPickingSlip(order)} className="btn-secondary text-xs"><Printer className="w-3 h-3" /> Print Picking Slip</button>
                            )}
                            {isAdmin && order.orderType !== "quote" && (
                              <GenerateInvoiceButton
                                orderId={order.id}
                              />
                            )}
                          </div>
                        </div>

                        {/* Status flow buttons */}
                        <div className="flex gap-2 flex-wrap mb-4">
                          {canProgressOrder(order) && order.status === "pending" && <button onClick={() => updateStatus.mutate({ id: order.id, status: "picking" })} className="btn-primary text-xs"><Package className="w-3 h-3" /> Mark Picking</button>}
                          {canProgressOrder(order) && order.status === "picking" && <button onClick={() => updateStatus.mutate({ id: order.id, status: "ready" })} className="btn-primary text-xs"><CheckCircle className="w-3 h-3" /> Mark Ready</button>}
                          {canProgressOrder(order) && order.status === "ready" && <button onClick={() => updateStatus.mutate({ id: order.id, status: "delivered" })} className="btn-primary text-xs"><Truck className="w-3 h-3" /> Mark Delivered</button>}
                          {/* Quote actions in expanded view */}
                          {order.orderType === "quote" && order.status !== "converted" && order.status !== "rejected" && (
                            <>
                              <button onClick={() => printQuote(order)} className="btn-secondary text-xs" style={{ borderColor: "rgba(212,168,67,0.3)", color: "#D4A843" }}><Printer className="w-3 h-3" /> Print Quote</button>
                              <button onClick={() => sendQuoteEmail(order)} className="btn-secondary text-xs" style={{ borderColor: "rgba(99,102,241,0.3)", color: "#6366F1" }}><Mail className="w-3 h-3" /> Email Quote</button>
                              {order.status === "draft" && (
                                <button onClick={() => { if (confirm("Mark this quote as sent to customer?")) updateStatus.mutate({ id: order.id, status: "sent" }); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(99,102,241,0.3)", color: "#6366F1" }}><FileText className="w-3 h-3" /> Mark as Sent</button>
                              )}
                              {order.status === "sent" && (
                                <button onClick={() => { if (confirm("Mark this quote as accepted by customer?")) updateStatus.mutate({ id: order.id, status: "accepted" }); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(34,197,94,0.3)", color: "#22C55E" }}><CheckCircle className="w-3 h-3" /> Mark as Accepted</button>
                              )}
                              {(order.status === "sent" || order.status === "accepted") && (
                                <button onClick={() => { if (confirm(`Convert this ${order.status === "sent" ? "sent" : "accepted"} quote to an order?`)) convertQuoteToOrder.mutate({ quoteId: order.id }); }} className="btn-primary text-xs" style={{ backgroundColor: "#6366F1" }}><ShoppingBag className="w-3 h-3" /> Convert to Order</button>
                              )}
                              {canCancelOrder(order) && (
                                <button onClick={() => { if (confirm("Reject this quote?")) updateStatus.mutate({ id: order.id, status: "rejected" }); }} className="btn-secondary text-xs hover:text-[#EF4444]"><Ban className="w-3 h-3" /> Reject</button>
                              )}
                            </>
                          )}
                          {canCancelOrder(order) && order.orderType !== "quote" && <button onClick={() => { if (confirm("Cancel this order? Stock will be restored.")) updateStatus.mutate({ id: order.id, status: "cancelled" }); }} className="btn-secondary text-xs hover:text-[#EF4444]"><Ban className="w-3 h-3" /> Cancel</button>}
                          {isAdmin && order.status === "cancelled" && <button onClick={() => updateStatus.mutate({ id: order.id, status: "pending" })} className="btn-primary text-xs"><RotateCcw className="w-3 h-3" /> Re-activate</button>}
                        </div>
                        <table className="w-full mb-4">
                          <thead><tr style={{ borderBottom: "1px solid #222324" }}><th className="text-left p-2 label-text">Product</th><th className="text-right p-2 label-text">Qty</th><th className="text-right p-2 label-text">SOH</th><th className="text-right p-2 label-text">Unit Price</th><th className="text-right p-2 label-text">Line Total</th></tr></thead>
                          <tbody>
                            {order.items?.map((item: any) => {
                              const sohStock = (stockItems || []).find((s: any) => Number(s.id) === Number(item.stockItemId));
                              const sohQty = sohStock ? Number(sohStock.quantity || 0) : null;
                              const sohShort = sohQty !== null && sohQty < Number(item.quantity);
                              return (
                              <tr key={item.id || item.stockItemId} style={{ borderBottom: "1px solid #18191A" }}>
                                <td className="p-2 text-sm text-[#E8E8E9]">{item.productName}{item.unitLabel ? <span className="text-[#8A8B8C] text-xs ml-1">({item.unitLabel})</span> : ""}</td>
                                <td className="p-2 text-right text-sm text-white">{item.quantity}</td>
                                <td className="p-2 text-right text-sm" style={{ color: sohShort ? "#EF4444" : "#8A8B8C" }} title={sohShort ? "Stock on hand is below ordered quantity" : "Stock on hand"}>{sohQty === null ? "—" : `${sohQty} ${item.unitLabel || ""}`.trim()}</td>
                                <td className="p-2 text-right text-sm text-[#8A8B8C]">R {safeNum(item.unitPrice).toFixed(2)}</td>
                                <td className="p-2 text-right text-sm text-white font-display">R {safeNum(item.lineTotal).toFixed(2)}</td>
                              </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        <div className="flex justify-end gap-6 text-sm">
                          {order.orderType === "sample"
                            ? <div className="font-display font-semibold text-[#D4A843] text-lg"><FlaskConical className="w-5 h-5 inline mr-2" />SAMPLE ORDER — No Charge</div>
                            : order.orderType === "quote"
                            ? <><div className="text-[#8A8B8C]">Subtotal: <span className="text-white">R {safeNum(order.subtotal).toFixed(2)}</span></div><div className="text-[#8A8B8C]">VAT (15%): <span className="text-white">R {safeNum(order.vatAmount).toFixed(2)}</span></div><div className="font-display font-semibold text-[#6366F1]">Quote Total: R {safeNum(order.total).toFixed(2)}</div></>
                            : <><div className="text-[#8A8B8C]">Subtotal: <span className="text-white">R {safeNum(order.subtotal).toFixed(2)}</span></div><div className="text-[#8A8B8C]">VAT (15%): <span className="text-white">R {safeNum(order.vatAmount).toFixed(2)}</span></div><div className="font-display font-semibold text-[#D4A843]">Total: R {safeNum(order.total).toFixed(2)}</div></>
                          }
                        </div>
                        {/* v2.16.1 — factory substitutions stay office-visible for
                            the full life of the order (including delivered), while
                            the customer's invoice only ever shows ordered lines. */}
                        {Array.isArray((order as any).substitutions) && (order as any).substitutions.length > 0 && (
                          <div className="mt-4 p-3 rounded-lg" style={{ backgroundColor: "rgba(212,168,67,0.06)", border: "1px solid rgba(212,168,67,0.35)" }}>
                            <div className="label-text mb-2 flex items-center gap-1.5" style={{ color: "#D4A843" }}><RotateCcw className="w-3 h-3" /> FACTORY SUBSTITUTIONS AT PICKING ({(order as any).substitutions.length})</div>
                            <div className="space-y-1.5">
                              {(order as any).substitutions.map((s: any, si: number) => (
                                <div key={si} className="text-xs font-body text-[#E8E8E9]">
                                  <span style={{ color: "#D4A843" }}>{s.takenQty}{s.unitLabel ? " " + s.unitLabel : ""} of {s.substituteName}</span>
                                  {s.substituteCode ? <span className="text-[#8A8B8C]"> ({s.substituteCode})</span> : ""}
                                  {" "}was taken to complete the customer's order of <span style={{ color: "#D4A843" }}>{s.mainProductName}</span>
                                  {s.mainCode ? <span className="text-[#8A8B8C]"> ({s.mainCode})</span> : ""}
                                  <span className="text-[#8A8B8C]"> — stock adjusted, customer invoice unchanged</span>
                                  {s.note ? <span className="text-[#8A8B8C]"> · {s.note}</span> : ""}
                                  <span className="text-[#5A5B5C]"> · by {s.by || "factory"} · {s.at ? new Date(s.at).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" }) : ""}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                        {order.deliveryAddress && <div className="mt-4 p-3 rounded-lg" style={{ backgroundColor: "#18191A" }}><div className="label-text mb-1">Delivery Address</div><div className="text-sm text-[#E8E8E9]">{order.deliveryAddress}</div></div>}
                        {(order as any).deliveryDate && <div className="mt-2 p-3 rounded-lg" style={{ backgroundColor: "#18191A" }}><div className="label-text mb-1">Delivery Date</div><div className="text-sm text-[#E8E8E9]">{new Date((order as any).deliveryDate + "T00:00:00").toLocaleDateString("en-ZA")}</div></div>}
                        {order.notes && <div className="mt-2 p-3 rounded-lg" style={{ backgroundColor: "#18191A" }}><div className="label-text mb-1">Notes</div><div className="text-sm text-[#E8E8E9]">{order.notes}</div></div>}
                      </div>
                    </td></tr>
                  )}
                </>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Product Picker Modal */}
      <ProductPickerModal
        isOpen={productPickerOpen}
        onClose={() => setProductPickerOpen(false)}
        onSelect={(id) => handleUpdateItem(productPickerIndex, "stockItemId", id)}
        stockItems={stockItems || []}
        availableStock={availableStock}
        selectedId={formData.items[productPickerIndex]?.stockItemId || 0}
      />

      {/* New / Edit Order Dialog */}
      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-4 sm:p-8 w-full mx-2 sm:mx-4 max-h-[90vh] overflow-y-auto" style={{ maxWidth: 720, borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-6">
              <h2 className="font-display font-semibold text-white text-xl">
                {editingOrder
                  ? `Edit ${editingOrder.orderType === "quote" ? "Quote" : "Order"} ${editingOrder.orderNumber}`
                  : formData.orderType === "quote"
                  ? "New Quote"
                  : "New Order"}
              </h2>
              <button onClick={() => { setShowForm(false); setEditingOrder(null); sampleOverrideRef.current = false; setAdminOverride(false); setAdminPin(""); }} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>
            {editingOrder && (
              <div className="mb-4 p-3 rounded-lg text-sm" style={{ backgroundColor: "rgba(212, 168, 67, 0.08)", border: "1px solid rgba(212, 168, 67, 0.2)", color: "#D4A843" }}>
                <Info className="w-4 h-4 inline mr-2" />
                {isAdmin
                  ? "Admin: Editing will restore old stock and re-deduct new quantities."
                  : "Editing will restore old stock and re-deduct new quantities."
                }
              </div>
            )}
            {(() => {
              const showBanner = editingOrder?.orderType === "sample";
              if (!showBanner) return null;
              return sampleOverrideRef.current ? (
                <div className="mb-4 p-3 rounded-lg text-sm flex items-center gap-2" style={{ backgroundColor: "rgba(212, 168, 67, 0.12)", border: "1px solid rgba(212, 168, 67, 0.3)", color: "#D4A843" }}>
                  <Shield className="w-4 h-4" />
                  <span className="font-semibold">Super Admin Override Active</span>
                  <span className="text-xs opacity-80">— You can change sample quantities above 1</span>
                </div>
              ) : (
                <div className="mb-4 p-3 rounded-lg text-sm flex items-center gap-2" style={{ backgroundColor: "rgba(239, 68, 68, 0.08)", border: "1px solid rgba(239, 68, 68, 0.2)", color: "#EF4444" }}>
                  <AlertTriangle className="w-4 h-4" />
                  <span className="font-semibold">Sample Order Locked</span>
                  <span className="text-xs opacity-80">— Only Super Admin can change quantities. Contact Collin, Ronald or David.</span>
                </div>
              );
            })()}
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div style={{ position: "relative", zIndex: 20 }}>
                  <label className="label-text block mb-1.5">Customer *</label>
                  <>
                    <input
                      ref={customerInputRef}
                      type="text"
                      value={customerSearch}
                      onChange={(e) => { setCustomerSearch(e.target.value); setShowCustomerDropdown(true); }}
                      onFocus={handleOpenCustomerDropdown}
                      placeholder="Type to search customers..."
                      className="input-field w-full"
                      required
                      autoComplete="off"
                      disabled={editingOrder && !isAdmin}
                      style={editingOrder && !isAdmin ? { opacity: 0.7, cursor: "not-allowed" } : {}}
                    />
                    {editingOrder && !isAdmin && (
                      <p className="text-xs mt-1" style={{ color: "#8A8B8C" }}>Admin can change customer</p>
                    )}
                    {showCustomerDropdown && (
                      <div style={{ position: "absolute", top: "100%", left: 0, right: 0, maxHeight: 200, overflowY: "auto", backgroundColor: "#18191A", border: "1px solid #2A2B2C", borderRadius: 8, zIndex: 30, marginTop: 4 }}>
                        {filteredCustomers.length === 0 && (
                          <div style={{ padding: 12, color: "#8A8B8C", fontSize: 12 }}>No customers found</div>
                        )}
                        {filteredCustomers.map((c, idx) => (
                          <div
                            key={`cust-${c.id}-${idx}`}
                            onClick={() => { if (!editingOrder || isAdmin) handleCustomerSelect(c.id); }}
                            style={{ padding: "10px 12px", cursor: (!editingOrder || isAdmin) ? "pointer" : "not-allowed", borderBottom: "1px solid #222324", color: String(formData.customerId) === String(c.id) ? "#D4A843" : "#E8E8E9", fontSize: 13 }}
                            className="hover:bg-[#222324]"
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-body font-medium">{c.name}</span>
                              <span className="font-mono-data text-xs" style={{ color: "#8A8B8C" }}>{c.customerCode}</span>
                            </div>
                            <div className="flex items-center gap-2 mt-0.5">
                              <span className="text-xs" style={{ color: "#4ADE80" }}>{c.priceTier}</span>
                              <span className="text-xs" style={{ color: "#8A8B8C" }}>{c.city}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                  {customerOpenOrders.length > 0 && (
                    <div style={{
                      marginTop: 8,
                      padding: "10px 12px",
                      backgroundColor: "rgba(212, 168, 67, 0.08)",
                      border: "1px solid rgba(212, 168, 67, 0.35)",
                      borderRadius: 6,
                      fontSize: 12,
                      color: "#D4A843",
                    }}>
                      <div style={{ fontWeight: 600, marginBottom: 4 }}>
                        ⚠️ {customerOpenOrders.length} open order{customerOpenOrders.length > 1 ? "s" : ""} for this customer
                      </div>
                      {customerOpenOrders.map((o: any) => (
                        <div key={o.id} style={{ color: "#B8A050", marginBottom: 2 }}>
                          {o.orderNumber || o.id} — {o.status?.toUpperCase()} — {o.items?.length || 0} items — R{Number(o.total || 0).toFixed(2)} — {o.createdAt ? new Date(o.createdAt).toLocaleDateString("en-ZA") : ""}
                        </div>
                      ))}
                      <div style={{ color: "#8A8B8C", marginTop: 4, fontSize: 11 }}>
                        {isSuperAdmin
                          ? "Super Admin: tick Admin Override to place another order."
                          : "Edit the existing order or ask Super Admin to override."}
                      </div>
                    </div>
                  )}
                </div>
                <div>
                  <label className="label-text block mb-1.5">Payment Terms</label>
                  <select
                    value={formData.paymentTerms}
                    disabled={!isSuperAdmin}
                    title={!isSuperAdmin ? "Only Super Admin can change payment terms" : undefined}
                    onChange={(e) => {
                      if (!isSuperAdmin) return;
                      setFormData({ ...formData, paymentTerms: e.target.value as any });
                    }}
                    className="input-field"
                    style={!isSuperAdmin ? { color: "#8A8B8C", backgroundColor: "#111", opacity: 0.6, cursor: "not-allowed" } : {}}
                  >
                    <option value="cod">COD</option><option value="7_days">7 Days</option><option value="14_days">14 Days</option><option value="30_days">30 Days</option>
                  </select>
                  {!isSuperAdmin && (
                    <div style={{ fontSize: 11, color: "#8A8B8C", marginTop: 4 }}>Only Super Admin can change payment terms</div>
                  )}
                </div>
              </div>

              {/* Order Type */}
              <div>
                <label className="label-text block mb-2">Order Type *</label>
                {/* When editing a quote, lock the order type — must use Convert to Order button */}
                {editingOrder?.orderType === "quote" ? (
                  <div className="p-3 rounded-xl text-center" style={{ backgroundColor: "rgba(99, 102, 241, 0.08)", border: "2px solid #6366F1" }}>
                    <FileText className="w-5 h-5 mx-auto mb-1" style={{ color: "#6366F1" }} />
                    <div className="text-sm font-display font-semibold" style={{ color: "#6366F1" }}>Quote</div>
                    <div className="text-xs text-[#8A8B8C] mt-1">Send to customer</div>
                    <div className="text-xs text-[#F59E0B] mt-2">Use the "Convert to Order" button to change this quote to an order</div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <button type="button" onClick={() => setFormData({ ...formData, orderType: "regular" })} className="p-3 rounded-xl text-center transition-all cursor-pointer" style={{ backgroundColor: formData.orderType === "regular" ? "rgba(74, 222, 128, 0.08)" : "#0A0A0B", border: formData.orderType === "regular" ? "2px solid #4ADE80" : "2px solid #222324" }}>
                      <ShoppingBag className="w-5 h-5 mx-auto mb-1" style={{ color: formData.orderType === "regular" ? "#4ADE80" : "#8A8B8C" }} />
                      <div className="text-sm font-display font-semibold" style={{ color: formData.orderType === "regular" ? "#4ADE80" : "#8A8B8C" }}>Regular</div>
                      <div className="text-xs text-[#8A8B8C] mt-1">Customer charged</div>
                    </button>
                    <button type="button" onClick={() => setFormData({ ...formData, orderType: "sample", priceTier: "corporate" })} className="p-3 rounded-xl text-center transition-all cursor-pointer" style={{ backgroundColor: formData.orderType === "sample" ? "rgba(212, 168, 67, 0.08)" : "#0A0A0B", border: formData.orderType === "sample" ? "2px solid #D4A843" : "2px solid #222324" }}>
                      <FlaskConical className="w-5 h-5 mx-auto mb-1" style={{ color: formData.orderType === "sample" ? "#D4A843" : "#8A8B8C" }} />
                      <div className="text-sm font-display font-semibold" style={{ color: formData.orderType === "sample" ? "#D4A843" : "#8A8B8C" }}>Sample</div>
                      <div className="text-xs text-[#8A8B8C] mt-1">No charge</div>
                    </button>
                    <button type="button" onClick={() => setFormData({ ...formData, orderType: "quote" })} className="p-3 rounded-xl text-center transition-all cursor-pointer" style={{ backgroundColor: formData.orderType === "quote" ? "rgba(99, 102, 241, 0.08)" : "#0A0A0B", border: formData.orderType === "quote" ? "2px solid #6366F1" : "2px solid #222324" }}>
                      <FileText className="w-5 h-5 mx-auto mb-1" style={{ color: formData.orderType === "quote" ? "#6366F1" : "#8A8B8C" }} />
                      <div className="text-sm font-display font-semibold" style={{ color: formData.orderType === "quote" ? "#6366F1" : "#8A8B8C" }}>Quote</div>
                      <div className="text-xs text-[#8A8B8C] mt-1">Send to customer</div>
                    </button>
                  </div>
                )}
                {formData.orderType === "sample" && (
                  <div className="mt-2 p-2 rounded-lg text-xs" style={{ backgroundColor: "rgba(212, 168, 67, 0.05)", color: "#D4A843" }}>
                    1 unit per product max. Customer not charged. Follow-up in 4 days.
                  </div>
                )}
                {/* Super Admin override for NEW sample orders */}
                {formData.orderType === "sample" && isSuperAdmin && !editingOrder && (
                  <label className="mt-2 flex items-center gap-2 cursor-pointer select-none p-2 rounded-lg" style={{ backgroundColor: "rgba(212, 168, 67, 0.08)", border: "1px solid rgba(212, 168, 67, 0.2)" }}>
                    <input
                      type="checkbox"
                      checked={sampleOverrideRef.current}
                      onChange={(e) => {
                        sampleOverrideRef.current = e.target.checked;
                        // force re-render so validation and banners update
                        setFormData({ ...formData });
                      }}
                      className="w-4 h-4 rounded accent-[#D4A843]"
                    />
                    <span className="text-xs font-medium" style={{ color: "#D4A843" }}>
                      Super Admin Override — allow duplicate samples &amp; quantities above 1
                    </span>
                  </label>
                )}
                {formData.orderType === "quote" && (
                  <div className="mt-2 p-2 rounded-lg text-xs" style={{ backgroundColor: "rgba(99, 102, 241, 0.05)", color: "#6366F1" }}>
                    Quotes don't deduct stock. Convert to an order when the customer accepts.
                  </div>
                )}
              </div>

              {/* Price Tier */}
              {formData.orderType !== "sample" && (
                <div>
                  <label className="label-text block mb-2">Pricing Tier *</label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    {PRICE_TIERS.map((tier) => (
                      <button key={tier.key} type="button" onClick={() => setFormData({ ...formData, priceTier: tier.key as any })} className="p-3 rounded-xl text-center transition-all cursor-pointer" style={{ backgroundColor: formData.priceTier === tier.key ? `${tier.color}20` : "#0A0A0B", border: formData.priceTier === tier.key ? `2px solid ${tier.color}` : "2px solid #222324" }}>
                        <DollarSign className="w-5 h-5 mx-auto mb-1" style={{ color: tier.color }} />
                        <div className="text-sm font-display font-semibold" style={{ color: formData.priceTier === tier.key ? tier.color : "#8A8B8C" }}>{tier.label}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {formData.customerId > 0 && (customerSpecialPrices || []).length > 0 && (
                <div className="p-3 rounded-lg flex items-center gap-2" style={{ backgroundColor: "rgba(212, 168, 67, 0.08)", border: "1px solid rgba(212, 168, 67, 0.15)" }}>
                  <Tag className="w-4 h-4 text-[#D4A843]" />
                  <span className="text-sm text-[#D4A843] font-body">{(customerSpecialPrices || []).length} special price(s) active</span>
                </div>
              )}

              {/* Order Items */}
              <div>
                <label className="label-text block mb-2">Order Items</label>
                <div className="space-y-3">
                  {formData.items.map((item, index) => {
                    const product = Number(item.stockItemId) > 0 ? (stockItems || []).find((s) => String(s.id) === String(item.stockItemId)) : null;
                    const sellingUnits = product?.sellingUnits || [];
                    const hasMultipleUnits = sellingUnits.length > 1;
                    const selectedUnit = hasMultipleUnits ? sellingUnits.find((u: any) => u.unit === item.unit) : null;
                    const conversion = item.conversion || 1;
                    const effectivePrice = getEffectivePrice(item.stockItemId, item.unitPrice);
                    const hasSpecial = Number(item.stockItemId) > 0 && !!(customerSpecialPrices || []).find((sp: any) => String(sp.stockItemId) === String(item.stockItemId));
                    const isCustom = item.unitPrice && item.unitPrice > 0;
                    const tierPrice = getTierPrice(item.stockItemId);
                    const availSOH = availableStock[Number(item.stockItemId)] || 0;
                    const availInUnit = Math.floor(availSOH / conversion);
                    const inProgressOrders = productOrderStatuses[Number(item.stockItemId)] || [];

                    return (
                      <div key={index} className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B", border: availSOH <= 0 && Number(item.stockItemId) > 0 ? "1px solid #EF4444" : "1px solid #222324" }}>
                        <div className="flex gap-3 mb-2">
                          {/* Mobile-friendly product picker */}
                          <button
                            type="button"
                            onClick={() => { setProductPickerIndex(index); setProductPickerOpen(true); }}
                            className="input-field flex-1 text-left flex items-center justify-between cursor-pointer"
                            style={{ minHeight: 40 }}
                          >
                            <span className={item.stockItemId > 0 ? "text-[#E8E8E9]" : "text-[#8A8B8C]"}>
                              {item.stockItemId > 0
                                ? product?.productName || "Select product..."
                                : "Select product..."}
                            </span>
                            <ChevronDown className="w-4 h-4 text-[#8A8B8C] flex-shrink-0" />
                          </button>
                          {/* Unit selector for products with multiple selling units */}
                          {hasMultipleUnits && formData.orderType !== "sample" && (
                            <select
                              value={item.unit || "each"}
                              onChange={(e) => {
                                const unit = sellingUnits.find((u: any) => u.unit === e.target.value);
                                if (unit) {
                                  const updated = [...formData.items];
                                  updated[index] = {
                                    ...updated[index],
                                    unit: unit.unit,
                                    conversion: unit.conversion,
                                    unitLabel: unit.label,
                                    unitPrice: 0, // reset custom price so tier price recalculates
                                  };
                                  setFormData({ ...formData, items: updated });
                                }
                              }}
                              className="input-field w-32 text-xs"
                            >
                              {sellingUnits.map((u: any) => (
                                <option key={u.unit} value={u.unit}>{u.label}</option>
                              ))}
                            </select>
                          )}
                          {(() => {
                            const allowEdit = !(formData.orderType === "sample" && !sampleOverrideRef.current);
                            if (!allowEdit) {
                              return <div className="w-20 p-2 rounded-lg text-center text-sm font-display" style={{ backgroundColor: "rgba(212, 168, 67, 0.12)", color: "#D4A843" }}>{item.quantity}</div>;
                            }
                            return <input type="number" value={item.quantity} onChange={(e) => handleUpdateItem(index, "quantity", parseInt(e.target.value) || 1)} className="input-field w-20" min={1} max={(editingOrder && isAdmin) ? undefined : (availInUnit > 0 ? availInUnit : undefined)} />;
                          })()}
                          <button type="button" onClick={() => handleRemoveItem(index)} className="p-2 hover:text-[#EF4444] cursor-pointer"><X className="w-4 h-4 text-[#8A8B8C]" /></button>
                        </div>
                        {item.stockItemId > 0 && (
                          <div className="space-y-2">
                            <div className="flex items-center gap-3">
                              <span className="text-xs text-[#8A8B8C]">Available Stock:</span>
                              <span className={`text-sm font-display font-semibold ${availSOH <= 0 ? "text-[#EF4444]" : "text-[#4ADE80]"}`}>
                                {availSOH} kg
                                {hasMultipleUnits && (
                                  <span className="text-[#8A8B8C] font-normal"> ({availInUnit} {selectedUnit?.label || "units"})</span>
                                )}
                                {availSOH <= 0 && <span className="ml-2"><AlertTriangle className="w-3 h-3 inline" /> OUT OF STOCK</span>}
                              </span>
                            </div>
                            {/* In-progress orders for this product */}
                            {inProgressOrders.length > 0 && (
                              <div className="p-2 rounded-lg" style={{ backgroundColor: "rgba(99, 102, 241, 0.06)", border: "1px solid rgba(99, 102, 241, 0.15)" }}>
                                <div className="text-xs text-[#6366F1] mb-1"><Info className="w-3 h-3 inline mr-1" />Stock committed by other orders:</div>
                                {inProgressOrders.map((io: any, idx: number) => (
                                  <div key={idx} className="flex items-center justify-between text-xs">
                                    <span className="text-[#8A8B8C]">{io.orderNumber}</span>
                                    <span className="font-mono-data" style={{ color: STATUS_LABELS[io.status]?.color }}>{io.qty} units — {STATUS_LABELS[io.status]?.label || io.status}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                            <div className="flex items-center gap-4 flex-wrap">
                              {formData.orderType === "sample" ? (
                                // Sample orders: show ONLY corporate price, no custom input, no special badge
                                <div className="flex items-center gap-2 text-xs">
                                  <span className="text-[#8A8B8C]">corporate:</span>
                                  <span className="font-display" style={{ color: "#D4A843" }}>
                                    R {(tierPrice * conversion).toFixed(2)}
                                    {hasMultipleUnits && <span className="text-[#8A8B8C] font-normal text-[10px]"> / {selectedUnit?.label || "unit"}</span>}
                                  </span>
                                  <span className="text-[#8A8B8C] text-[10px]">(Sample — Corporate Price)</span>
                                </div>
                              ) : (
                                <>
                                  <div className="flex items-center gap-2 text-xs">
                                    <span className="text-[#8A8B8C]">{formData.priceTier}:</span>
                                    <span className="font-display" style={{ color: PRICE_TIERS.find((t) => t.key === formData.priceTier)?.color }}>
                                      R {(tierPrice * conversion).toFixed(2)}
                                      {hasMultipleUnits && <span className="text-[#8A8B8C] font-normal text-[10px]"> / {selectedUnit?.label || "unit"}</span>}
                                    </span>
                                  </div>
                                  {hasSpecial && !isCustom && <span className="status-badge text-xs" style={{ backgroundColor: "rgba(212, 168, 67, 0.12)", color: "#D4A843" }}><Tag className="w-3 h-3" /> Special: R {(effectivePrice * conversion).toFixed(2)}</span>}
                                  <div className="flex items-center gap-2 ml-auto">
                                    <span className="text-xs text-[#8A8B8C]">Custom Price (R):</span>
                                    <input type="number" step="0.01" value={item.unitPrice || ""} onChange={(e) => handleUpdateItem(index, "unitPrice", parseFloat(e.target.value) || 0)} className="input-field w-28 text-sm" placeholder={`${(effectivePrice * conversion).toFixed(2)}`} min={0} />
                                    {isCustom && <span className="status-badge text-xs" style={{ backgroundColor: "rgba(99, 102, 241, 0.12)", color: "#6366F1" }}>Custom</span>}
                                  </div>
                                </>
                              )}
                              <div className="font-display font-semibold text-sm text-white">= R {((item.unitPrice || effectivePrice * conversion) * item.quantity).toFixed(2)}</div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                <button type="button" onClick={handleAddItem} className="btn-secondary text-xs mt-3"><Plus className="w-3 h-3" /> Add Item</button>
              </div>

              <div>
                <label className="label-text block mb-1.5">Delivery Address</label>
                <textarea value={formData.deliveryAddress} onChange={(e) => setFormData({ ...formData, deliveryAddress: e.target.value })} className="input-field" rows={2} />
              </div>
              <div>
                <label className="label-text block mb-1.5">Delivery Date *</label>
                <input type="date" value={formData.deliveryDate} onChange={(e) => setFormData({ ...formData, deliveryDate: e.target.value })} className="input-field" min={new Date().toISOString().slice(0, 10)} />
                <div style={{ fontSize: 11, color: "#8A8B8C", marginTop: 4 }}>Select the date the order must be delivered to the customer</div>
              </div>
              <div><label className="label-text block mb-1.5">Notes</label><textarea value={formData.notes} onChange={(e) => setFormData({ ...formData, notes: e.target.value })} className="input-field" rows={2} /></div>

              {!orderCheck.valid && formData.items.length > 0 && (
                <div className="p-3 rounded-lg text-sm" style={{ backgroundColor: "rgba(239, 68, 68, 0.08)", border: "1px solid rgba(239, 68, 68, 0.2)", color: "#EF4444" }}><AlertTriangle className="w-4 h-4 inline mr-2" />{orderCheck.error}</div>
              )}

              {(orderCheck as any).warning && formData.items.length > 0 && (
                <div className="p-3 rounded-lg text-sm" style={{ backgroundColor: "rgba(245, 158, 11, 0.08)", border: "1px solid rgba(245, 158, 11, 0.3)", color: "#F59E0B", whiteSpace: "pre-line" }}><AlertTriangle className="w-4 h-4 inline mr-2" />{(orderCheck as any).warning}</div>
              )}

              {/* Admin Override — below-corporate pricing or customer blocking */}
              {(() => {
                if (formData.orderType === "quote" || !isSuperAdmin) return null;
                const validItems = formData.items.filter((i) => Number(i.stockItemId) > 0 && Number(i.quantity) > 0);
                const belowItems: string[] = [];
                for (const item of validItems) {
                  if (item.unitPrice && item.unitPrice > 0) {
                    const stock = (stockItems || []).find((s) => Number(s.id) === Number(item.stockItemId));
                    if (stock) {
                      const conversion = item.conversion || 1;
                      const corporateFloor = Number(stock.corporatePrice || 0) * conversion;
                      if (corporateFloor > 0 && item.unitPrice < corporateFloor * 0.99) {
                        belowItems.push(`${stock.productName}: R${item.unitPrice.toFixed(2)} (floor R${corporateFloor.toFixed(2)})`);
                      }
                    }
                  }
                }
                // Check customer blocking conditions
                const customer = (customers || []).find((c) => String(c.id) === String(formData.customerId));
                const blockingReasons: string[] = [];
                if (customer) {
                  if (customer.isActive === false) blockingReasons.push("Customer account is INACTIVE");
                  const creditLimit = Number(customer.creditLimit || 0);
                  if (creditLimit > 0 && formData.paymentTerms !== "cod") {
                    const outstanding = (invoices || [])
                      .filter((inv: any) => inv.customerId == customer.id && inv.status !== "cancelled" && (inv.balanceDue || 0) > 0.01)
                      .reduce((sum: number, inv: any) => sum + (inv.balanceDue || 0), 0);
                    if (outstanding >= creditLimit) blockingReasons.push(`Credit limit exceeded (R${outstanding.toFixed(2)} / R${creditLimit.toFixed(2)})`);
                  }
                  if (formData.paymentTerms === "cod" && formData.orderType !== "sample") {
                    const twoDaysAgo = new Date(Date.now() - 2 * 86400000);
                    const unpaidCOD = (invoices || [])
                      .filter((inv: any) => {
                        if (inv.customerId != customer.id) return false;
                        if (inv.status === "cancelled") return false;
                        if ((inv.balanceDue || 0) <= 0.01) return false;
                        return new Date(inv.invoiceDate || inv.createdAt) < twoDaysAgo;
                      });
                    if (unpaidCOD.length > 0) {
                      const totalUnpaid = unpaidCOD.reduce((s: number, inv: any) => s + (inv.balanceDue || 0), 0);
                      blockingReasons.push(`COD unpaid >2 days: ${unpaidCOD.length} invoice(s), R${totalUnpaid.toFixed(2)}`);
                    }
                  }
                }
                if (belowItems.length === 0 && blockingReasons.length === 0) return null;
                // BELOW-CORPORATE: David-only approval. Other super admins get a hard
                // block with NO override checkbox — adjust the price or contact David.
                if (belowItems.length > 0 && !isDavid) {
                  return (
                    <div className="p-3 rounded-lg text-sm" style={{ backgroundColor: "rgba(239, 68, 68, 0.08)", border: "1px solid rgba(239, 68, 68, 0.2)" }}>
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 text-[#EF4444] flex-shrink-0 mt-0.5" />
                        <div className="text-[#EF4444]">
                          <strong>PRICE BELOW CORPORATE FLOOR — approval restricted</strong>
                          <div className="text-xs mt-1 opacity-80">{belowItems.join(" | ")}</div>
                          <div className="text-xs mt-1 opacity-80">Only David (Super Admin) can approve below-corporate pricing. Adjust the price to the corporate floor or contact David.</div>
                        </div>
                      </div>
                    </div>
                  );
                }
                return (
                  <div className="p-3 rounded-lg text-sm" style={{ backgroundColor: "rgba(245, 158, 11, 0.08)", border: "1px solid rgba(245, 158, 11, 0.3)" }}>
                    <div className="flex items-start gap-2 mb-2">
                      <AlertTriangle className="w-4 h-4 text-[#F59E0B] flex-shrink-0 mt-0.5" />
                      <div className="text-[#F59E0B]">
                        <strong>Admin Approval Required</strong>
                        {belowItems.length > 0 && (
                          <div className="text-xs mt-1 opacity-80">Below corporate: {belowItems.join(" | ")}</div>
                        )}
                        {blockingReasons.length > 0 && (
                          <div className="text-xs mt-1 opacity-80">{blockingReasons.join(" | ")}</div>
                        )}
                      </div>
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={adminOverride}
                        onChange={(e) => { setAdminOverride(e.target.checked); if (!e.target.checked) setAdminPin(""); }}
                        className="w-4 h-4 rounded accent-[#D4A843]"
                      />
                      <span className="text-[#E8E8E9] text-xs">I am a Super Admin — approve this order</span>
                    </label>
                    {adminOverride && (
                      <div className="mt-2">
                        <label className="label-text block mb-1 text-xs">Enter your PIN to approve</label>
                        <input
                          type="password"
                          inputMode="numeric"
                          maxLength={6}
                          value={adminPin}
                          onChange={(e) => setAdminPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                          placeholder="Enter PIN"
                          className="input-field w-32 text-sm"
                          autoComplete="off"
                        />
                      </div>
                    )}
                  </div>
                );
              })()}

              <button type="submit" className="btn-primary w-full justify-center" disabled={!orderCheck.valid || createOrder.isPending || updateOrder.isPending}>
                {createOrder.isPending || updateOrder.isPending ? (
                  <span className="flex items-center gap-2"><span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />Processing...</span>
                ) : editingOrder ? (
                  "Update Order"
                ) : (
                  "Place Order"
                )}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}