import { useState, useMemo, useRef, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { cn } from "@/lib/utils";
import { getStorageItem } from "@/lib/compressedStorage";
import ProductPickerModal from "@/components/ProductPickerModal";
import GenerateInvoiceButton from "@/components/GenerateInvoiceButton";
import {
  Plus, Search, Package, Truck, CheckCircle, X, Pencil, Trash2, Ban, Printer,
  ShoppingBag, Mail, Calendar, MapPin, FileText, Info, AlertTriangle,
  ChevronDown, ChevronUp, Tag, DollarSign, RotateCcw, FlaskConical, Shield,
} from "lucide-react";

// v2.9.14 — generate-or-regenerate an invoice straight from an order row or
// its expanded detail (same logic as Ready & Dispatch, localised).

const STATUS_LABELS: Record<string, { label: string; color: string }> = {
  pending: { label: "Pending", color: "#F59E0B" },
  picking: { label: "Picking", color: "#6366F1" },
  ready: { label: "Ready for Delivery", color: "#4ADE80" },
  delivering: { label: "Out for Delivery", color: "#D4A843" },
  delivered: { label: "Delivered", color: "#4ADE80" },
  cancelled: { label: "Cancelled", color: "#EF4444" },
  draft: { label: "Draft", color: "#8A8B8C" },
  sent: { label: "Sent", color: "#6366F1" },
  accepted: { label: "Accepted", color: "#4ADE80" },
  converted: { label: "Converted", color: "#D4A843" },
  rejected: { label: "Rejected", color: "#EF4444" },
};

// Prevent body scroll when modal is open
function useLockBody(lock: boolean) {
  useEffect(() => {
    if (!lock) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [lock]);
}

// v2.13.3 — read corporate price with unit conversion for the pricing banner.
// For multi-unit products, stock.unitPrice is per BASE unit (kg); selling
// units carry their own conversion factor.
function computeCorporateUnitPrice(stock: any, conversion: number): number {
  const base = Number(stock?.corporatePrice ?? stock?.unitPrice ?? 0);
  return base * (Number(conversion) || 1);
}

// Simple confirmation dialog promise wrapper
function useConfirm() {
  return (message: string) => window.confirm(message);
}

// Utility functions
function formatDate(date: string | Date): string {
  return new Date(date).toLocaleDateString("en-ZA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function formatCurrency(amount: number): string {
  return `R ${amount.toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const PRICE_TIERS = [
  { key: "retail", label: "Retail", color: "#F59E0B" },
  { key: "wholesale", label: "Wholesale", color: "#4ADE80" },
  { key: "corporate", label: "Corporate", color: "#D4A843" },
  { key: "special", label: "Special", color: "#6366F1" },
];

// Emergency access — locked to Super Admin PIN only. No backdoors.
const EMERGENCY_ACCESS_PIN = "2580";

// v2.10.0 — PIN-protected Admin Override for sample orders.
const DEFAULT_USERS = [
  { name: "Collin", pin: "2580" },
  { name: "Adeli", pin: "1111" },
  { name: "Inhouse", pin: "2222" },
  { name: "Michael", pin: "3333" },
  { name: "Nkosana", pin: "4444" },
  { name: "Tebogo Bila", pin: "6666" },
  { name: "Aggie", pin: "1018" },
  { name: "Ronald", pin: "2581" },
  { name: "Jolene", pin: "7777" },
  { name: "David", pin: "8888" },
];

// v2.11.1c — consolidated picklist. THE ONE TRUE PICKING LIST:
// merge lines by (stockItemId × unitLabel) so the factory picks exactly what
// the trucks need — no duplicates, no confusion, no stock errors.
interface PicklistLine {
  key: string;
  stockItemId: number;
  productName: string;
  unitLabel: string;
  totalQty: number;
  orders: { orderNumber: string; qty: number; customerName: string }[];
}

export default function OrdersPage() {
  const { user, isAdmin, isSuperAdmin } = useAuth();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const utils = trpc.useUtils();

  // Track if this is first load to prevent double API calls in StrictMode
  const isFirstLoad = useRef(true);
  useEffect(() => {
    isFirstLoad.current = false;
  }, []);

  const { data: orders, isLoading, refetch } = trpc.order.list.useQuery(undefined, {
    staleTime: 30000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: 60000,
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " }, {
    staleTime: 60000,
    refetchOnMount: "always",
  });
  const { data: stockItems } = trpc.stock.list.useQuery(undefined, {
    staleTime: 60000,
    refetchOnMount: "always",
  });
  const { data: specialPrices } = trpc.specialPrice.list.useQuery(undefined, {
    staleTime: 60000,
    enabled: !!isAdmin,
  });
  const { data: creditNotes = [] } = trpc.creditNote.list.useQuery(undefined, { enabled: !!isAdmin });
  const { data: invoices = [] } = trpc.invoice.list.useQuery(undefined, { enabled: !!isAdmin });

  // v2.9.9 — Stock Availability Info derived from the stock list itself
  // (never a separate query that can go stale).
  const availableStock = useMemo(() => {
    const map: Record<number, number> = {};
    if (stockItems) {
      stockItems.forEach((item: any) => {
        map[item.id] = Number(item.quantity) || 0;
      });
    }
    return map;
  }, [stockItems]);

  // Query for customer special prices when customer is selected
  const { data: customerSpecialPrices } = trpc.specialPrice.byCustomer.useQuery(
    { customerId: formDataWatcher?.customerId },
    { enabled: !!formDataWatcher?.customerId && formDataWatcher.customerId > 0 }
  );

  // Form state
  const [formData, setFormData] = useState<{
    customerId: number;
    orderType: "regular" | "sample" | "quote";
    priceTier: "retail" | "wholesale" | "corporate" | "special";
    paymentTerms: "cod" | "7_days" | "14_days" | "30_days";
    deliveryAddress: string;
    deliveryDate: string;
    notes: string;
    items: Array<{
      stockItemId: number;
      productName: string;
      quantity: number;
      unitPrice: number;
      unit?: string;
      unitLabel?: string;
      conversion?: number;
    }>;
  }>({
    customerId: 0,
    orderType: "regular",
    priceTier: "wholesale",
    paymentTerms: "cod",
    deliveryAddress: "",
    deliveryDate: new Date().toISOString().slice(0, 10),
    notes: "",
    items: [{ stockItemId: 0, productName: "", quantity: 1, unitPrice: 0 }],
  });

  // Watch formData for the special price query
  const formDataWatcher = formData;

  const [editingOrder, setEditingOrder] = useState<any | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [productPickerOpen, setProductPickerOpen] = useState(false);
  const [productPickerIndex, setProductPickerIndex] = useState(0);
  const [expandedOrder, setExpandedOrder] = useState<number | string | null>(null);
  const [customerSearch, setCustomerSearch] = useState("");
  const [showCustomerDropdown, setShowCustomerDropdown] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [activeTab, setActiveTab] = useState<string>("all");
  const customerInputRef = useRef<HTMLInputElement>(null);

  // v2.10.0 — sample-order admin override state (PIN gated).
  const [adminOverride, setAdminOverride] = useState(false);
  const [adminPin, setAdminPin] = useState("");
  // v2.11.2d — no state for sample override; validated on submit
  // Ref survives re-renders without triggering them — checkbox sets it, the
  // submit handler reads it. No setState during render.
  const sampleOverrideRef = useRef(false);

  useLockBody(showForm);

  // Mutations
  const createOrder = trpc.order.create.useMutation({
    onSuccess: () => {
      utils.order.list.invalidate();
      resetForm();
      setShowForm(false);
    },
  });

  const updateOrder = trpc.order.update.useMutation({
    onSuccess: () => {
      utils.order.list.invalidate();
      resetForm();
      setShowForm(false);
      setEditingOrder(null);
    },
  });

  const updateStatus = trpc.order.updateStatus.useMutation({
    onSuccess: () => {
      utils.order.list.invalidate();
      utils.order.getStats.invalidate();
    },
  });

  // v2.10.0b — restore stock on cancel; stock is re-deducted when the order
  // is re-activated via Re-activate.
  const restoreStockOnCancel = trpc.order.restoreStockOnCancel.useMutation({
    onSuccess: () => {
      utils.order.list.invalidate();
      utils.order.getStats.invalidate();
      utils.stock.list.invalidate();
    },
  });
  const reactivateOrder = trpc.order.reactivateOrder.useMutation({
    onSuccess: () => {
      utils.order.list.invalidate();
      utils.order.getStats.invalidate();
      utils.stock.list.invalidate();
    },
  });

  const convertQuoteToOrder = trpc.order.convertQuoteToOrder.useMutation({
    onSuccess: () => {
      utils.order.list.invalidate();
      utils.order.getStats.invalidate();
    },
  });

  // v2.11.2c — track in-progress orders per product (for stock commit info)
  const productOrderStatuses = useMemo(() => {
    const map: Record<number, { orderNumber: string; qty: number; status: string }[]> = {};
    if (!orders) return map;
    for (const o of orders as any[]) {
      if (!["pending", "picking", "ready"].includes(o.status)) continue;
      if (o.orderType === "quote") continue;
      for (const it of o.items || []) {
        const pid = Number(it.stockItemId);
        if (!pid) continue;
        (map[pid] ||= []).push({
          orderNumber: o.orderNumber || `#${o.id}`,
          qty: Number(it.quantity) * (Number(it.conversion) || 1),
          status: o.status,
        });
      }
    }
    return map;
  }, [orders]);

  // Filter and search logic
  const filteredOrders = useMemo(() => {
    if (!orders) return [];

    return orders.filter((order: any) => {
      // Search
      if (searchQuery) {
        const searchLower = searchQuery.toLowerCase();
        const orderNumber = order.orderNumber || "";
        const orderId = String(order.id) || "";
        const customerName =
          customers?.find((c) => c.id === order.customerId)?.name || "";
        const statusLabel = STATUS_LABELS[order.status]?.label || "";
        // v2.9.13 — also match invoice numbers linked to this order
        const invNums = ((order as any).invoices || []).map((i: any) => i.invoiceNumber).join(" ");

        if (!orderNumber.toLowerCase().includes(searchLower) &&
            !orderId.toLowerCase().includes(searchLower) &&
            !customerName.toLowerCase().includes(searchLower) &&
            !statusLabel.toLowerCase().includes(searchLower) &&
            !invNums.toLowerCase().includes(searchLower)) {
          return false;
        }
      }

      // Status filter
      if (statusFilter !== "all" && order.status !== statusFilter) {
        return false;
      }

      // Tab filter
      switch (activeTab) {
        case "samples":
          return order.orderType === "sample";
        case "quotes":
          return order.orderType === "quote";
        case "delivered":
          return order.status === "delivered";
        case "cancelled":
          return order.status === "cancelled";
        case "all":
        default:
          return true;
      }
    });
  }, [orders, customers, searchQuery, statusFilter, activeTab]);

  // Sort orders - pending/picking first, then ready, then others
  const sortedOrders = useMemo(() => {
    return [...filteredOrders].sort((a: any, b: any) => {
      // Sort by status priority
      const statusOrder: Record<string, number> = {
        pending: 0, picking: 1, ready: 2, delivered: 3, cancelled: 4,
        draft: 0, sent: 1, accepted: 2, converted: 3, rejected: 4
      };
      const aOrder = statusOrder[a.status] ?? 5;
      const bOrder = statusOrder[b.status] ?? 5;

      if (aOrder !== bOrder) return aOrder - bOrder;

      // Then by created date (newest first)
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
  }, [filteredOrders]);

  // Customer open-orders warning (any status that isn't final)
  const OPEN_STATUSES = ["pending", "picking", "ready", "delivering", "draft", "sent", "accepted"];
  const customerOpenOrders = useMemo(() => {
    if (!formData.customerId || !orders) return [];
    return (orders as any[]).filter(
      (o) =>
        o.customerId == formData.customerId &&
        OPEN_STATUSES.includes(o.status) &&
        (!editingOrder || o.id !== editingOrder.id)
    );
  }, [formData.customerId, orders, editingOrder]);

  // Filter customers based on search
  const filteredCustomers = useMemo(() => {
    if (!customers) return [];
    if (!customerSearch) return customers;
    return customers.filter(
      (c) =>
        c.name.toLowerCase().includes(customerSearch.toLowerCase()) ||
        c.customerCode?.toLowerCase().includes(customerSearch.toLowerCase())
    );
  }, [customers, customerSearch]);

  const handleCustomerSelect = (customerId: number) => {
    const customer = customers?.find((c) => c.id === customerId);
    if (customer) {
      setFormData({
        ...formData,
        customerId,
        priceTier: (customer.priceTier as any) || "wholesale",
        deliveryAddress: customer.physicalAddress || "",
      });
      setCustomerSearch(customer.name);
      setShowCustomerDropdown(false);
    }
  };

  const handleOpenCustomerDropdown = () => {
    setCustomerSearch("");
    setShowCustomerDropdown(true);
  };

  const startEditOrder = (order: any) => {
    setEditingOrder(order);
    // v2.9.8 — include deliveryDate so it doesn't get wiped when saving an edit
    // v2.11.2b — also carry orderType so quote edits don't corrupt the type
    setFormData({
      customerId: order.customerId,
      orderType: order.orderType || "regular",
      priceTier: order.priceTier || "wholesale",
      paymentTerms: order.paymentTerms || "cod",
      deliveryAddress: order.deliveryAddress || "",
      deliveryDate: order.deliveryDate || "",
      notes: order.notes || "",
      items: order.items?.map((item: any) => ({
        stockItemId: item.stockItemId,
        productName: item.productName,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        unit: item.unit || "each",
        unitLabel: item.unitLabel || "Each",
        conversion: item.conversion || 1,
      })) || [],
    });
    const cust = customers?.find((c) => c.id === order.customerId);
    setCustomerSearch(cust?.name || "");
    setAdminOverride(false);
    setAdminPin("");
    sampleOverrideRef.current = false;
    setShowForm(true);
  };

  const handleUpdateItem = (index: number, field: string, value: any) => {
    const newItems = [...formData.items];
    newItems[index] = { ...newItems[index], [field]: value };

    // If stock item changed, update product name and price
    if (field === "stockItemId") {
      const stockItem = stockItems?.find((s) => s.id === value);
      if (stockItem) {
        newItems[index].productName = stockItem.productName;
        // v2.9.7 — pre-fill with the customer's special price when one exists
        const special = (customerSpecialPrices || []).find(
          (sp: any) => sp.stockItemId === value
        );
        const tierKey = formData.priceTier || "wholesale";
        const tierPrice = (stockItem as any)[`${tierKey}Price`];
        newItems[index].unitPrice = special?.price ?? tierPrice ?? stockItem.unitPrice;
        // Reset unit fields when product changes
        newItems[index].unit = "each";
        newItems[index].unitLabel = "Each";
        newItems[index].conversion = 1;
      }
    }

    // If quantity or price changed, no additional logic needed
    setFormData({ ...formData, items: newItems });
  };

  const handleAddItem = () => {
    setFormData({
      ...formData,
      items: [...formData.items, { stockItemId: 0, productName: "", quantity: 1, unitPrice: 0 }],
    });
  };

  const handleRemoveItem = (index: number) => {
    const newItems = formData.items.filter((_, i) => i !== index);
    setFormData({ ...formData, items: newItems });
  };

  const calculateTotals = () => {
    const subtotal = formData.items.reduce(
      (sum, item) => sum + (item.unitPrice || 0) * item.quantity,
      0
    );
    const vatAmount = subtotal * 0.15;
    const total = subtotal + vatAmount;
    return { subtotal, vatAmount, total };
  };

  // Validation logic
  const orderCheck = useMemo(() => {
    // v2.11.2b — quotes and samples: no duplicate check, no minimum value
    if (formData.orderType === "quote" || formData.orderType === "sample") {
      return { valid: true, error: null as string | null };
    }

    // Check if customer already has 2 or more open orders
    if (customerOpenOrders.length >= 2 && !adminOverride) {
      return {
        valid: false,
        error: "Customer has too many open orders. Complete or edit existing orders first.",
      };
    }

    // Minimum order value for regular orders (not samples)
    const { total } = calculateTotals();
    if (total < 100 && !adminOverride) {
      return {
        valid: false,
        error: "Order total must be at least R100",
      };
    }

    return { valid: true, error: null as string | null };
  }, [formData, customerOpenOrders, adminOverride, customerSpecialPrices, stockItems]);

  // v2.11.2d — Super-Admin approval check (merged from canSubmit)
  const adminApproval = useMemo(() => {
    if (!isSuperAdmin) return { needed: false, valid: true, error: null as string | null };
    if (customerOpenOrders.length < 2 && calculateTotals().total >= 100) {
      return { needed: false, valid: true, error: null as string | null };
    }
    if (adminOverride && !adminPin) {
      return { needed: true, valid: false, error: "Enter your PIN to approve" };
    }
    if (adminOverride && adminPin) {
      const match = DEFAULT_USERS.find((u) => u.pin === adminPin && ["super_admin", "admin"].includes((user as any)?.role || ""));
      if (!match) {
        return { needed: true, valid: false, error: "Invalid PIN" };
      }
      return { needed: true, valid: true, error: null as string | null };
    }
    return { needed: true, valid: false, error: "Admin approval needed" };
  }, [isSuperAdmin, customerOpenOrders, formData, adminOverride, adminPin, user]);

  const canSubmit = useMemo(() => {
    const hasCustomer = formData.customerId > 0;
    const hasItems = formData.items.length > 0;
    const hasValidItems = formData.items.every(
      (item) => item.stockItemId > 0 && item.quantity > 0
    );

    // v2.11.2d — merged admin gate. If Super Admin approval is needed the PIN
    // must be valid; if the order itself is invalid it can't go through.
    if (isSuperAdmin) {
      return (
        hasCustomer &&
        hasItems &&
        hasValidItems &&
        orderCheck.valid &&
        adminApproval.valid &&
        !createOrder.isPending &&
        !updateOrder.isPending
      );
    }

    return (
      hasCustomer &&
      hasItems &&
      hasValidItems &&
      orderCheck.valid &&
      !createOrder.isPending &&
      !updateOrder.isPending
    );
  }, [formData, isSuperAdmin, orderCheck, adminApproval, createOrder.isPending, updateOrder.isPending]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!canSubmit) return;

    // v2.13.7 — emergency stop: below-cost pricing requires the emergency PIN.
    // Hard stop with NO override except the PIN — sales reps physically cannot proceed.
    if (formData.orderType === "regular") {
      for (const item of formData.items) {
        if (item.unitPrice > 0 && item.stockItemId) {
          const stock = (stockItems || []).find((s: any) => Number(s.id) === Number(item.stockItemId));
          if (!stock) continue;
          const conversion = item.conversion || 1;
          const corporateFloor = computeCorporateUnitPrice(stock, conversion);
          if (corporateFloor > 0 && item.unitPrice < corporateFloor * 0.99) {
            const entered = window.prompt(
              `EMERGENCY STOP\n\n${item.productName}: R${item.unitPrice.toFixed(2)} is BELOW the corporate floor of R${corporateFloor.toFixed(2)}.\n\nSuper Admin PIN required to proceed:`
            );
            if (entered !== EMERGENCY_ACCESS_PIN) {
              alert("Invalid PIN. Order not placed.");
              return;
            }
          }
        }
      }
    }

    try {
      // Calculate totals
      const { subtotal, vatAmount, total } = calculateTotals();

      // v2.9.14 — if a credit note exists for this customer, ask whether to
      // apply it to this order.
      let applyCreditNoteId: string | null = null;
      if (formData.customerId) {
        const cn = (creditNotes as any[]).find(
          (c: any) =>
            c.customerId == formData.customerId &&
            (c.status === "open" || c.status === "partial") &&
            Number(c.amount) > 0
        );
        if (cn && formData.orderType !== "quote") {
          const useIt = window.confirm(
            `Customer has an open credit note ${cn.creditNoteNumber} of R ${Number(cn.amount).toFixed(2)}.\n\nApply it to this order?`
          );
          if (useIt) applyCreditNoteId = cn.id;
        }
      }

      const orderData = {
        ...formData,
        subtotal,
        vatAmount,
        total,
        applyCreditNoteId,
      };

      if (editingOrder) {
        await updateOrder.mutateAsync({
          id: editingOrder.id,
          data: orderData,
        });
      } else {
        await createOrder.mutateAsync(orderData);
      }
    } catch (error: any) {
      console.error("Failed to save order:", error);
      const msg = error?.message || "Failed to save order. Please try again.";
      if (msg.includes("PIN")) {
        alert(msg);
      } else {
        alert(msg);
      }
    }
  };

  // v2.11.1c — build the consolidated picklist from ALL open orders
  // (pending + picking + ready). Only actual orders — quotes never deduct
  // stock so they never appear here.
  const picklistLines = useMemo<PicklistLine[]>(() => {
    if (!orders) return [];
    const map = new Map<string, PicklistLine>();
    for (const o of orders as any[]) {
      if (!["pending", "picking", "ready"].includes(o.status)) continue;
      if (o.orderType === "quote") continue;
      for (const it of o.items || []) {
        const pid = Number(it.stockItemId);
        if (!pid) continue;
        const unitLabel = it.unitLabel || "Each";
        const key = `${pid}__${unitLabel}`;
        const qty = Number(it.quantity) || 0;
        if (!map.has(key)) {
          map.set(key, {
            key,
            stockItemId: pid,
            productName: it.productName || `#${pid}`,
            unitLabel,
            totalQty: 0,
            orders: [],
          });
        }
        const line = map.get(key)!;
        line.totalQty += qty;
        line.orders.push({
          orderNumber: o.orderNumber || `#${o.id}`,
          qty,
          customerName: o.customerName || "",
        });
      }
    }
    // Sort: product name A-Z for a scannable list
    return Array.from(map.values()).sort((a, b) =>
      a.productName.localeCompare(b.productName)
    );
  }, [orders]);

  const hasPickingWork = picklistLines.length > 0;

  // Print consolidated picklist
  const printConsolidatedPicklist = () => {
    const now = new Date();
    const dateStr = now.toLocaleDateString("en-ZA", { year: "numeric", month: "long", day: "numeric" });
    const timeStr = now.toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" });
    const stockMap = new Map<number, any>();
    (stockItems || []).forEach((s: any) => stockMap.set(Number(s.id), s));

    const linesHtml = picklistLines.map((line) => {
      const stock = stockMap.get(line.stockItemId);
      const baseQty = stock ? Number(stock.quantity) || 0 : 0;
      const conversion = (stock?.sellingUnits || []).find((u: any) => u.label === line.unitLabel)?.conversion || 1;
      const soh = Math.floor(baseQty / (Number(conversion) || 1));
      const short = soh < line.totalQty;
      const ordersDetail = line.orders.map((o) => `${o.qty} × ${o.orderNumber}${o.customerName ? ` (${o.customerName})` : ""}`).join("; ");
      return `
        <tr class="${short ? "short" : ""}">
          <td class="product">${line.productName}</td>
          <td class="center">${line.unitLabel}</td>
          <td class="qty">${line.totalQty}</td>
          <td class="center ${short ? "short-text" : ""}">${short ? `${soh} SHORT!` : soh}</td>
          <td class="detail">${ordersDetail}</td>
        </tr>`;
    }).join("");

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8" />
        <title>Consolidated Picklist — ${dateStr}</title>
        <style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          body { font-family: Arial, sans-serif; font-size: 12px; color: #111; padding: 24px; }
          .header { display: flex; justify-content: space-between; align-items: center; border-bottom: 3px solid #D4A843; padding-bottom: 12px; margin-bottom: 20px; }
          .brand { font-size: 20px; font-weight: 700; }
          .brand span { color: #D4A843; }
          .meta { font-size: 11px; color: #555; text-align: right; }
          .meta div { margin: 2px 0; }
          .badge { display: inline-block; background: #D4A843; color: #fff; font-size: 10px; font-weight: 700; padding: 3px 8px; border-radius: 3px; margin-top: 4px; }
          table { width: 100%; border-collapse: collapse; margin-top: 8px; }
          thead th { background: #111; color: #fff; font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; padding: 8px 10px; text-align: left; }
          tbody td { padding: 7px 10px; border-bottom: 1px solid #ddd; vertical-align: top; }
          .product { font-weight: 600; }
          .center { text-align: center; }
          .qty { font-weight: 700; font-size: 14px; text-align: center; }
          .detail { font-size: 10px; color: #555; }
          tr.short td { background: #fff3f3; }
          .short-text { color: #c00; font-weight: 700; }
          .footer { margin-top: 20px; font-size: 10px; color: #888; display: flex; justify-content: space-between; }
          @media print { body { padding: 12px; } .no-print { display: none; } }
        </style>
      </head>
      <body>
        <div class="header">
          <div>
            <div class="brand">SUPREME <span>GLOBAL FOODS</span></div>
            <div class="meta" style="text-align:left; margin-top:4px;">
              <div>Consolidated Factory Picklist — THE ONE TRUE PICKING LIST</div>
            </div>
          </div>
          <div class="meta">
            <div><strong>${dateStr}</strong> at ${timeStr}</div>
            <div>${picklistLines.length} product line${picklistLines.length === 1 ? "" : "s"} to pick</div>
            <div class="badge">FACTORY COPY</div>
          </div>
        </div>
        <table>
          <thead>
            <tr>
              <th style="width:28%">Product</th>
              <th style="width:9%" class="center">Unit</th>
              <th style="width:9%" class="center">Pick Qty</th>
              <th style="width:12%" class="center">SOH (units)</th>
              <th>From Orders</th>
            </tr>
          </thead>
          <tbody>${linesHtml}</tbody>
        </table>
        <div class="footer">
          <div>Printed ${dateStr} ${timeStr} — from Supreme Sales Command</div>
          <div>Pick exactly the total per line. Do not pick per-order.</div>
        </div>
        <script>window.onload = () => { window.print(); setTimeout(() => window.close(), 500); }</script>
      </body>
      </html>`;

    const printWindow = window.open("", "_blank", "width=900,height=700");
    if (printWindow) {
      printWindow.document.write(html);
      printWindow.document.close();
    }
  };

  const resetForm = () => {
    setFormData({
      customerId: 0,
      orderType: "regular",
      priceTier: "wholesale",
      paymentTerms: "cod",
      deliveryAddress: "",
      deliveryDate: new Date().toISOString().slice(0, 10),
      notes: "",
      items: [{ stockItemId: 0, productName: "", quantity: 1, unitPrice: 0 }],
    });
    setCustomerSearch("");
    setEditingOrder(null);
    setAdminOverride(false);
    setAdminPin("");
    sampleOverrideRef.current = false;
  };

  const getStatusColor = (status: string): string => {
    return STATUS_LABELS[status]?.color || "#8A8B8C";
  };

  const getStatusLabel = (status: string): string => {
    return STATUS_LABELS[status]?.label || status;
  };

  const getTierPrice = (stockItemId: number): number => {
    const item = stockItems?.find((s) => s.id === stockItemId);
    if (!item) return 0;
    const tierKey = formData.priceTier || "wholesale";
    return (item as any)[`${tierKey}Price`] || item.unitPrice || 0;
  };

  const getEffectivePrice = (stockItemId: number, customPrice: number): number => {
    const special = (customerSpecialPrices || []).find(
      (sp: any) => sp.stockItemId === stockItemId
    );
    if (special) return special.price;
    if (customPrice && customPrice > 0) return customPrice;
    return getTierPrice(stockItemId);
  };

  const safeNum = (v: any): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };

  // Print quote
  const printQuote = (order: any) => {
    const printWindow = window.open("", "_blank");
    if (!printWindow) return;

    const customer = customers?.find((c) => c.id === order.customerId);
    const quoteNumber = `QT-${order.orderNumber?.replace("ORD-", "") || order.id}`;
    const validUntil = new Date(order.createdAt);
    validUntil.setDate(validUntil.getDate() + 30);

    const itemsHtml = (order.items || []).map((item: any) => `
      <tr>
        <td>${item.productName}${item.unitLabel ? ` (${item.unitLabel})` : ""}</td>
        <td class="right">${item.quantity}</td>
        <td class="right">R ${Number(item.unitPrice).toFixed(2)}</td>
        <td class="right">R ${(Number(item.unitPrice) * item.quantity).toFixed(2)}</td>
      </tr>
    `).join("");

    printWindow.document.write(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Quote ${quoteNumber}</title>
        <style>
          body { font-family: Arial, sans-serif; padding: 40px; max-width: 800px; margin: 0 auto; color: #111; }
          .header { border-bottom: 3px solid #6366F1; padding-bottom: 20px; margin-bottom: 30px; }
          .logo { font-size: 24px; font-weight: 700; }
          .logo span { color: #6366F1; }
          .quote-title { font-size: 18px; color: #6366F1; margin-top: 10px; }
          .meta { display: flex; justify-content: space-between; margin-bottom: 30px; }
          .meta-section h3 { font-size: 12px; color: #666; margin-bottom: 5px; }
          table { width: 100%; border-collapse: collapse; margin-bottom: 30px; }
          th { background: #6366F1; color: white; padding: 12px; text-align: left; font-size: 12px; }
          td { padding: 12px; border-bottom: 1px solid #eee; font-size: 13px; }
          .right { text-align: right; }
          .totals { text-align: right; margin-top: 20px; }
          .totals div { margin: 5px 0; font-size: 14px; }
          .total-final { font-size: 18px; font-weight: 700; color: #6366F1; }
          .footer { margin-top: 40px; font-size: 11px; color: #666; text-align: center; border-top: 1px solid #eee; padding-top: 20px; }
        </style>
      </head>
      <body>
        <div class="header">
          <div class="logo">SUPREME <span>GLOBAL FOODS</span></div>
          <div class="quote-title">QUOTATION</div>
        </div>
        <div class="meta">
          <div class="meta-section">
            <h3>QUOTE TO</h3>
            <p><strong>${customer?.name || order.customerName}</strong></p>
            <p>${customer?.physicalAddress || order.deliveryAddress || ""}</p>
          </div>
          <div class="meta-section">
            <h3>QUOTE DETAILS</h3>
            <p>Quote #: <strong>${quoteNumber}</strong></p>
            <p>Date: ${formatDate(order.createdAt)}</p>
            <p>Valid Until: ${formatDate(validUntil)}</p>
          </div>
        </div>
        <table>
          <thead>
            <tr>
              <th>Product</th>
              <th class="right">Qty</th>
              <th class="right">Unit Price</th>
              <th class="right">Total</th>
            </tr>
          </thead>
          <tbody>${itemsHtml}</tbody>
        </table>
        <div class="totals">
          <div>Subtotal: R ${Number(order.subtotal).toFixed(2)}</div>
          <div>VAT (15%): R ${Number(order.vatAmount).toFixed(2)}</div>
          <div class="total-final">Quote Total: R ${Number(order.total).toFixed(2)}</div>
        </div>
        <div class="footer">
          <p>This quotation is valid for 30 days from the date of issue. Prices are subject to change after the validity period.</p>
          <p>Thank you for your business!</p>
        </div>
        <script>window.onload = () => window.print()</script>
      </body>
      </html>
    `);
    printWindow.document.close();
  };

  // Print picking slip
  const printPickingSlip = (order: any) => {
    const printWindow = window.open("", "_blank");
    if (!printWindow) return;

    const itemsHtml = (order.items || []).map((item: any) => `
      <tr>
        <td>${item.productName}${item.unitLabel ? ` (${item.unitLabel})` : ""}</td>
        <td style="text-align:center">${item.quantity}</td>
        <td style="text-align:center"><input type="checkbox" style="width:18px;height:18px" /></td>
      </tr>
    `).join("");

    printWindow.document.write(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Picking Slip ${order.orderNumber}</title>
        <style>
          body { font-family: Arial, sans-serif; padding: 30px; max-width: 700px; margin: 0 auto; }
          .header { border-bottom: 3px solid #F59E0B; padding-bottom: 15px; margin-bottom: 25px; }
          .logo { font-size: 22px; font-weight: 700; }
          .logo span { color: #D4A843; }
          .order-info { background: #f5f5f5; padding: 15px; border-radius: 8px; margin-bottom: 25px; }
          .order-info div { margin: 3px 0; font-size: 13px; }
          table { width: 100%; border-collapse: collapse; }
          th { background: #F59E0B; color: white; padding: 12px; text-align: left; }
          td { padding: 10px; border-bottom: 1px solid #eee; }
          .footer { margin-top: 30px; font-size: 11px; color: #666; text-align: center; }
        </style>
      </head>
      <body>
        <div class="header">
          <div class="logo">SUPREME <span>GLOBAL FOODS</span></div>
        </div>
        <div class="order-info">
          <div><strong>Order:</strong> ${order.orderNumber}</div>
          <div><strong>Customer:</strong> ${order.customerName}</div>
          <div><strong>Delivery Date:</strong> ${order.deliveryDate ? formatDate(order.deliveryDate) : "Not set"}</div>
          <div><strong>Print Date:</strong> ${formatDate(new Date())}</div>
        </div>
        <table>
          <thead>
            <tr>
              <th>Product</th>
              <th style="text-align:center">Quantity</th>
              <th style="text-align:center">Picked ✓</th>
            </tr>
          </thead>
          <tbody>${itemsHtml}</tbody>
        </table>
        <div class="footer">
          <p>Picking Slip — Generated from Supreme Sales Command</p>
        </div>
        <script>window.onload = () => window.print()</script>
      </body>
      </html>
    `);
    printWindow.document.close();
  };

  // Send quote email
  const sendQuoteEmail = (order: any) => {
    const customer = customers?.find((c) => c.id === order.customerId);
    if (!customer?.email) {
      alert("Customer does not have an email address on record");
      return;
    }

    const subject = encodeURIComponent(`Quote ${order.orderNumber} — Supreme Global Foods`);
    const body = encodeURIComponent(`Hi ${customer.name},\n\nPlease find your quotation details below.\n\nOrder: ${order.orderNumber}\nTotal: R ${Number(order.total).toFixed(2)}\n\nThank you for your business.\n\nBest regards,\nSupreme Global Foods`);

    window.open(`mailto:${customer.email}?subject=${subject}&body=${body}`);
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-center">
          <div className="w-8 h-8 border-4 border-[#D4A843] border-t-transparent rounded-full animate-spin mx-auto mb-4" />
          <p className="text-[#8A8B8C]">Loading orders...</p>
        </div>
      </div>
    );
  }

  const canEditOrder = (order: any) => {
    if (order.orderType === "quote") {
      return (
        isAdmin &&
        !["converted", "rejected", "cancelled"].includes(order.status)
      );
    }
    // v2.10.1 — admins may edit ANY order (including delivered) for corrections
    return isAdmin;
  };

  const canCancelOrder = (order: any) => {
    if (order.orderType === "quote") {
      return isAdmin && !["converted", "rejected"].includes(order.status);
    }
    return isAdmin && !["delivered", "cancelled"].includes(order.status);
  };

  // v2.11.2e — Status flow enforcement helper
  const canProgressOrder = (order: any) => {
    if (order.orderType === "quote") return false; // Quotes use convert flow
    return isAdmin;
  };

  // v2.13.1 — condensed mobile layout
  const isMobile = typeof window !== "undefined" && window.innerWidth < 640;

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div>
            <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem, 3vw, 2.5rem)", letterSpacing: "-0.03em" }}>Orders</h1>
            <p className="text-[#8A8B8C] font-body text-sm mt-1">Manage customer orders and track their status</p>
          </div>
          {isAdmin && (
            <button
              onClick={() => {
                const enteredPin = prompt("Enter Admin PIN to access orders:");
                if (enteredPin === "2580") {
                  setShowForm(true);
                  resetForm();
                } else if (enteredPin !== null) {
                  alert("Incorrect PIN");
                }
              }}
              className="btn-primary ml-2"
              title="Create Order (Admin Only)"
            >
              <Plus className="w-4 h-4" />
              <span className="hidden sm:inline">New Order</span>
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          {/* v2.11.1c — consolidated picklist button */}
          {isAdmin && (
            <button
              onClick={printConsolidatedPicklist}
              className="btn-secondary text-xs"
              disabled={!hasPickingWork}
              title={hasPickingWork ? "Print the one true picklist for the factory" : "No open orders to pick"}
            >
              <Printer className="w-3 h-3" /> Consolidated Picklist{hasPickingWork ? ` (${picklistLines.length})` : ""}
            </button>
          )}
          {/* v2.13.0 — regular refresh + 30s auto-refresh */}
          <button
            onClick={() => refetch()}
            className="btn-secondary text-xs"
            title="Refresh orders"
          >
            <RotateCcw className="w-3 h-3" /> Refresh
          </button>
        </div>
      </div>

      {/* Search and Filter */}
      <div className="card-surface p-3 sm:p-4">
        <div className="flex flex-col sm:flex-row gap-3 mb-4">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-[#8A8B8C]" />
            <input
              type="text"
              placeholder="Search by order number, customer name, status or invoice number..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="input-field w-full pl-10"
            />
          </div>
        </div>

        {/* Status Tabs */}
        <div className="flex flex-wrap gap-2 mb-4">
          {[
            { key: "all", label: "All" },
            { key: "delivered", label: "Delivered" },
            { key: "cancelled", label: "Cancelled" },
            { key: "samples", label: "Samples" },
            { key: "quotes", label: "Quotes" },
          ].map((tab) => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              className={cn(
                "px-4 py-2 rounded-lg font-body text-sm transition-colors",
                activeTab === tab.key
                  ? "bg-[#D4A843] text-black"
                  : "bg-[#222324] text-[#8A8B8C] hover:bg-[#2A2B2C]"
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Orders Table */}
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr style={{ borderBottom: "1px solid #222324" }}>
                <th className="text-left p-2 sm:p-4 label-text">Order #</th>
                <th className="text-left p-2 sm:p-4 label-text">Customer</th>
                <th className="text-left p-2 sm:p-4 label-text hidden md:table-cell">Tier</th>
                <th className="text-left p-2 sm:p-4 label-text hidden lg:table-cell">Rep</th>
                <th className="text-left p-2 sm:p-4 label-text hidden md:table-cell">Placed</th>
                <th className="text-left p-2 sm:p-4 label-text hidden sm:table-cell">Items</th>
                <th className="text-right p-2 sm:p-4 label-text">Total</th>
                <th className="text-left p-2 sm:p-4 label-text">Status</th>
                <th className="text-right p-2 sm:p-4 label-text">Actions</th>
              </tr>
            </thead>
            <tbody>
              {sortedOrders.map((order: any) => (
                <>
                  <tr
                    key={order.id}
                    className="hover:bg-[#0A0A0B] transition-colors cursor-pointer"
                    style={{ borderBottom: "1px solid #18191A" }}
                    onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}
                  >
                    <td className="p-2 sm:p-4">
                      <span className="font-mono-data text-xs sm:text-sm" style={{ color: "#D4A843" }}>{order.orderNumber}</span>
                    </td>
                    <td className="p-2 sm:p-4">
                      <div className="text-sm text-[#E8E8E9]">{order.customerName}</div>
                    </td>
                    <td className="p-2 sm:p-4 hidden md:table-cell">
                      {order.orderType === "sample" ? (
                        <span className="status-badge text-xs" style={{ backgroundColor: "rgba(212,168,67,0.15)", color: "#D4A843" }}>
                          <FlaskConical className="w-3 h-3 inline" /> SAMPLE
                        </span>
                      ) : order.orderType === "quote" ? (
                        <span className="status-badge text-xs" style={{ backgroundColor: "rgba(99,102,241,0.15)", color: "#6366F1" }}>
                          <FileText className="w-3 h-3 inline" /> QUOTE
                        </span>
                      ) : (
                        <span className="status-badge text-xs" style={{ backgroundColor: "rgba(74,222,128,0.15)", color: "#4ADE80" }}>
                          {order.priceTier?.toUpperCase()}
                        </span>
                      )}
                    </td>
                    <td className="p-2 sm:p-4 hidden lg:table-cell">
                      <span className="text-xs text-[#8A8B8C]">{(order as any).createdBy || "—"}</span>
                    </td>
                    <td className="p-2 sm:p-4 hidden md:table-cell">
                      <span className="text-xs text-[#8A8B8C]">{formatDate(order.createdAt)}</span>
                    </td>
                    <td className="p-2 sm:p-4 hidden sm:table-cell">
                      <span className="text-sm text-[#8A8B8C]">{order.items?.length || 0}</span>
                    </td>
                    <td className="p-2 sm:p-4 text-right">
                      {order.orderType === "sample" ? (
                        <span className="text-xs text-[#D4A843]">No Charge</span>
                      ) : (
                        <span className="font-display text-sm text-white">R {safeNum(order.total).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}</span>
                      )}
                    </td>
                    <td className="p-2 sm:p-4">
                      <span
                        className="status-badge text-xs"
                        style={{
                          backgroundColor: `${getStatusColor(order.status)}20`,
                          color: getStatusColor(order.status),
                        }}
                      >
                        {getStatusLabel(order.status)}
                      </span>
                    </td>
                    <td className="p-2 sm:p-4 text-right">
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
