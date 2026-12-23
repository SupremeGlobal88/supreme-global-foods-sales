import { useState, useMemo, useRef } from "react";
import { useAuth } from "@/hooks/useAuth";
import { useRole } from "@/hooks/useRole";
import { trpc } from "@/providers/trpc";
import { formatR, safeNum } from "@/lib/format";
import {
  Plus, Search, Eye, Printer, X, Edit, Copy, Trash2,
  AlertTriangle, CheckCircle, Clock, FileText, FlaskConical,
} from "lucide-react";
import PickingView from "./PickingView";
import DeliveryView from "./DeliveryView";
import { ROLE_LABELS } from "@/components/RoleGuard";
import { printDocument, formatDate, formatDateTime } from "@/lib/print";
import { getCompanyConfig, COMPANY_KEYS } from "@/lib/companyConfig";

// NOTE: InvoicesPage.tsx is intentionally NOT imported here — it must never
// receive changes (user mandate). Do not add imports from InvoicesPage.

const STATUS_LABELS: Record<string, { label: string; color: string }> = {
  pending: { label: "Pending", color: "#F59E0B" },
  picking: { label: "Picking", color: "#6366F1" },
  ready: { label: "Ready for Delivery", color: "#3B82F6" },
  delivered: { label: "Delivered", color: "#4ADE80" },
  cancelled: { label: "Cancelled", color: "#EF4444" },
  converted: { label: "Converted to Order", color: "#4ADE80" },
};

const PRICE_TIERS = [
  { key: "wholesale", label: "Wholesale", color: "#4ADE80" },
  { key: "semi_wholesale", label: "Semi-Wholesale", color: "#F59E0B" },
  { key: "retail", label: "Retail", color: "#EF4444" },
  { key: "corporate", label: "Corporate", color: "#6366F1" },
];

export default function OrdersPage() {
  const { user } = useAuth();
  const { isAdmin } = useRole();
  const utils = trpc.useUtils();
  const [showForm, setShowForm] = useState(false);
  const [editingOrder, setEditingOrder] = useState<any | null>(null);
  const [expandedOrder, setExpandedOrder] = useState<any | null>(null);
  const [orderSearch, setOrderSearch] = useState("");
  const [viewFilter, setViewFilter] = useState("all");
  const [queueTab, setQueueTab] = useState("all");
  const formRef = useRef<HTMLDivElement>(null);

  const { data: orders, isLoading } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 8000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });
  const { data: stockItems } = trpc.stock.list.useQuery();
  const { data: invoices } = trpc.invoice.list.useQuery(undefined, {
    refetchInterval: 8000,
    refetchOnMount: "always",
  });
  const { data: stats } = trpc.order.getStats.useQuery(undefined, {
    refetchInterval: 8000,
  });

  const createOrder = trpc.order.create.useMutation({
    onSuccess: () => {
      utils.order.list.invalidate();
      utils.order.getStats.invalidate();
      setShowForm(false);
      resetForm();
    },
  });
  const updateOrder = trpc.order.update.useMutation({
    onSuccess: () => {
      utils.order.list.invalidate();
      utils.order.getStats.invalidate();
      setShowForm(false);
      setEditingOrder(null);
      resetForm();
    },
  });
  const updateStatus = trpc.order.updateStatus.useMutation({
    onSuccess: () => {
      utils.order.list.invalidate();
      utils.order.getStats.invalidate();
    },
  });
  const deleteOrder = trpc.order.delete.useMutation({
    onSuccess: () => utils.order.list.invalidate(),
  });
  const updateStockQty = trpc.stock.updateQuantity.useMutation({
    onSuccess: () => utils.stock.list.invalidate(),
  });

  const [formData, setFormData] = useState({
    customerId: "",
    deliveryDate: "",
    deliveryAddress: "",
    paymentTerms: "cod",
    priceTier: "wholesale",
    notes: "",
    orderType: "order",
    items: [{ stockItemId: "", quantity: 1, unitPrice: 0 }],
  });
  const [approvalInfo, setApprovalInfo] = useState<any | null>(null);
  const sampleOverrideRef = useRef(false);

  const totalValue = useMemo(
    () =>
      (orders || [])
        .filter((o: any) => o.orderType !== "quote")
        .reduce((sum: number, o: any) => sum + (o.total || 0), 0),
    [orders]
  );

  const formatCurrency = (value: number) =>
    value.toLocaleString("en-ZA", { style: "currency", currency: "ZAR" });

  function getCustomer(order: any) {
    return (customers || []).find((c: any) => c.id === order.customerId);
  }

  const PRICING_RULES: Record<string, Record<string, number>> = {
    wholesale: { wholesale: 1.0, semi_wholesale: 1.0, retail: 1.0, corporate: 1.0 },
    semi_wholesale: { wholesale: 0, semi_wholesale: 1.0, retail: 1.0, corporate: 1.0 },
    retail: { wholesale: 0, semi_wholesale: 0.25, retail: 1.0, corporate: 1.0 },
    corporate: { wholesale: 0, semi_wholesale: 0, retail: 0, corporate: 1.0 },
  };

  function getEffectiveTier(orderTier: string, customerTier: string) {
    const rule = PRICING_RULES[orderTier] || PRICING_RULES.wholesale;
    const allowed = Object.keys(rule).filter((k) => rule[k] > 0);
    if (allowed.includes(customerTier)) return customerTier;
    return allowed[0];
  }

  const activeRules = (orderTier: string) =>
    Object.entries(PRICING_RULES[orderTier] || PRICING_RULES.wholesale)
      .filter(([, v]) => v > 0)
      .map(([k]) => k);

  const canPlaceOrder = () => {
    if (!formData.customerId || !formData.deliveryDate || formData.items.length === 0)
      return false;
    const customer = customers?.find((c: any) => c.id === formData.customerId);
    if (!customer) return false;
    return formData.items.every((item) => {
      if (!item.stockItemId || !item.quantity || item.quantity <= 0) return false;
      const stockItem = stockItems?.find((s: any) => s.id === item.stockItemId);
      if (!stockItem) return false;
      const effectiveTier = getEffectiveTier(
        formData.priceTier,
        customer.priceTier || "wholesale"
      );
      const price = (stockItem.tiers as any)?.[effectiveTier];
      if (price == null || price === 0) return false;
      const available = stockItem.quantity * (stockItem.unitSize || 1);
      return item.quantity <= available;
    });
  };

  const canEditOrderBasic = () => {
    if (!formData.customerId || !formData.deliveryDate || formData.items.length === 0)
      return false;
    const customer = customers?.find((c: any) => c.id === formData.customerId);
    if (!customer) return false;
    return formData.items.every((item) => {
      if (!item.stockItemId || !item.quantity || item.quantity <= 0) return false;
      const stockItem = stockItems?.find((s: any) => s.id === item.stockItemId);
      if (!stockItem) return false;
      const effectiveTier = getEffectiveTier(
        formData.priceTier,
        customer.priceTier || "wholesale"
      );
      const price = (stockItem.tiers as any)?.[effectiveTier];
      if (price == null || price === 0) return false;
      const available = stockItem.quantity * (stockItem.unitSize || 1);
      return item.quantity <= available;
    });
  };

  const orderNeedsApproval = (order: any) => {
    if (order.status !== "pending" || order.orderType === "quote") return false;
    const customer = getCustomer(order);
    if (!customer) return false;
    if (order.priceTier === "corporate") {
      return (order.items || []).some((item: any) => {
        const stockItem = stockItems?.find((s: any) => s.id === item.stockItemId);
        if (!stockItem) return false;
        const effectiveTier = getEffectiveTier(
          order.priceTier,
          customer.priceTier || "wholesale"
        );
        const tierPrice = (stockItem.tiers as any)?.[effectiveTier];
        if (tierPrice == null) return false;
        return item.unitPrice < tierPrice * 0.95;
      });
    }
    if (order.priceTier === "wholesale" && (customer.priceTier || "wholesale") !== "wholesale") {
      return (order.items || []).some((item: any) => {
        const stockItem = stockItems?.find((s: any) => s.id === item.stockItemId);
        if (!stockItem) return false;
        const effectiveTier = getEffectiveTier(
          order.priceTier,
          customer.priceTier || "wholesale"
        );
        const tierPrice = (stockItem.tiers as any)?.[effectiveTier];
        if (tierPrice == null) return false;
        return item.unitPrice < tierPrice * 0.95;
      });
    }
    return false;
  };

  const addApprovalRecord = async (order: any, reason: string) => {
    try {
      const raw = localStorage.getItem("sgf_orders");
      if (!raw) return;
      const allOrders = JSON.parse(raw);
      const idx = allOrders.findIndex((o: any) => o.id === order.id);
      if (idx < 0) return;
      const approvals = allOrders[idx].approvals || [];
      approvals.push({
        timestamp: new Date().toISOString(),
        approvedBy: user?.name || "Unknown",
        reason,
      });
      allOrders[idx] = { ...allOrders[idx], approvals, approved: true };
      localStorage.setItem("sgf_orders", JSON.stringify(allOrders));
      const { reloadFromStorage } = await import("@/lib/dataService");
      reloadFromStorage(["sgf_orders"]);
      const { pushOrder } = await import("@/lib/firebaseSync");
      await pushOrder(allOrders[idx]);
      window.dispatchEvent(
        new CustomEvent("firebaseDataReceived", {
          detail: { type: "orders", count: 1 },
        })
      );
      await utils.order.list.invalidate();
    } catch (e) {
      console.warn("[Orders] addApprovalRecord:", e);
    }
  };

  const convertQuote = (quote: any) => {
    const newOrder = {
      ...quote,
      orderType: "order",
      status: "pending",
      orderNumber: `ORD-${new Date().getFullYear()}${String(new Date().getMonth() + 1).padStart(2, "0")}${String(new Date().getDate()).padStart(2, "0")}-${Math.floor(Math.random() * 900000 + 100000)}`,
      deliveryDate: new Date().toISOString().split("T")[0],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      convertedFromQuote: quote.orderNumber,
    };
    delete (newOrder as any).id;
    createOrder.mutate(newOrder);
    updateStatus.mutate({ id: quote.id, status: "converted" });
  };

  const resetForm = () => {
    setFormData({
      customerId: "",
      deliveryDate: "",
      deliveryAddress: "",
      paymentTerms: "cod",
      priceTier: "wholesale",
      notes: "",
      orderType: "order",
      items: [{ stockItemId: "", quantity: 1, unitPrice: 0 }],
    });
    setApprovalInfo(null);
  };

  const handleSubmit = async (e: React.FormEvent, forceBelowCorporate = false) => {
    e.preventDefault();
    const customer = customers?.find((c: any) => c.id === formData.customerId);
    if (!customer) return;

    const items = formData.items.map((item) => {
      const stockItem = stockItems?.find((s: any) => s.id === item.stockItemId);
      const effectiveTier = getEffectiveTier(
        formData.priceTier,
        customer.priceTier || "wholesale"
      );
      return {
        stockItemId: item.stockItemId,
        quantity: item.quantity,
        unitPrice:
          item.unitPrice ||
          (stockItem?.tiers as any)?.[effectiveTier] ||
          0,
        productName: stockItem?.name || "Unknown",
        productCode: stockItem?.code || "N/A",
        unit: stockItem?.unit || "each",
        unitLabel: stockItem?.unitLabel || "",
      };
    });

    const subtotal = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
    const vatAmount = subtotal * 0.15;
    const total = subtotal + vatAmount;

    const isSample = formData.orderType === "sample";
    const orderNumber = isSample
      ? `SMP-${new Date().getFullYear()}${String(new Date().getMonth() + 1).padStart(2, "0")}${String(new Date().getDate()).padStart(2, "0")}-${Math.floor(Math.random() * 900000 + 100000)}`
      : `ORD-${new Date().getFullYear()}${String(new Date().getMonth() + 1).padStart(2, "0")}${String(new Date().getDate()).padStart(2, "0")}-${Math.floor(Math.random() * 900000 + 100000)}`;

    // Check for below-corporate pricing when order tier is corporate
    if (formData.priceTier === "corporate") {
      const hasBelowCorporate = items.some((item: any) => {
        const stockItem = stockItems?.find((s: any) => s.id === item.stockItemId);
        if (!stockItem) return false;
        const corporatePrice = (stockItem.tiers as any)?.corporate;
        return corporatePrice != null && item.unitPrice < corporatePrice;
      });
      if (hasBelowCorporate && !forceBelowCorporate) {
        setApprovalInfo({ type: "below_corporate" });
        return;
      }
    }

    const orderData = {
      ...formData,
      customerId: Number(formData.customerId),
      items,
      subtotal,
      vatAmount,
      total,
      orderNumber,
      salesRepName: customer.salesRepName || user?.name || "",
      createdBy: user?.name || "",
      status: formData.orderType === "quote" ? "pending" : "pending",
      deliveryAddress:
        formData.deliveryAddress || customer.physicalAddress || "",
    };

    if (editingOrder) {
      updateOrder.mutate({ id: editingOrder.id, ...orderData });
    } else {
      createOrder.mutate(orderData);
    }

    // Stock deduction for non-quote orders
    if (!isSample && formData.orderType !== "quote") {
      items.forEach((item) => {
        const stockItem = stockItems?.find((s: any) => s.id === item.stockItemId);
        if (stockItem) {
          const newQty =
            stockItem.quantity - Math.ceil(item.quantity / (stockItem.unitSize || 1));
          if (newQty >= 0) {
            updateStockQty.mutate({ id: stockItem.id, quantity: newQty });
          }
        }
      });
    }
  };

  const duplicateOrder = (order: any) => {
    const newOrder = {
      ...order,
      status: "pending",
      orderNumber: `ORD-${new Date().getFullYear()}${String(new Date().getMonth() + 1).padStart(2, "0")}${String(new Date().getDate()).padStart(2, "0")}-${Math.floor(Math.random() * 900000 + 100000)}`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    delete (newOrder as any).id;
    delete (newOrder as any).approvals;
    delete (newOrder as any).approved;
    delete (newOrder as any).deliveredAt;
    delete (newOrder as any).deliverySignature;
    delete (newOrder as any).deliveryPhotos;
    createOrder.mutate(newOrder);
  };

  const handleDelete = (order: any) => {
    if (confirm(`Delete order ${order.orderNumber}?`)) {
      deleteOrder.mutate({ id: order.id });
    }
  };

  const queueCounts = useMemo(() => {
    const list = (orders || []) as any[];
    return {
      approval: list.filter((o) => orderNeedsApproval(o)).length,
      pending: list.filter((o) => o.status === "pending" && o.orderType !== "quote").length,
      picking: list.filter((o) => o.status === "picking").length,
      ready: list.filter((o) => o.status === "ready").length,
    };
  }, [orders, stockItems, customers]);

  const queueTabs = [
    { key: "approval", label: "For Approval" },
    { key: "pending", label: "Pending" },
    { key: "picking", label: "Picking | Picklist" },
    { key: "ready", label: "Ready for Delivery" },
    { key: "all", label: "All Orders" },
  ];

  const viewFilters = [
    { key: "all", label: "All" },
    { key: "delivered", label: "Delivered" },
    { key: "cancelled", label: "Cancelled" },
    { key: "sample", label: "Samples" },
    { key: "quotes", label: "Quotes" },
  ];

  const printOrder = (order: any) => {
    const cfg = getCompanyConfig((order.company || "sgf") as any);
    const customer = getCustomer(order);
    const isSample = order.orderType === "sample";
    const orderDate = new Date(order.createdAt);
    const html = `
<!DOCTYPE html>
<html><head><title>Order ${order.orderNumber}</title>
<style>
  body { font-family: Arial, sans-serif; margin: 40px; color: #333; font-size: 12px; }
  .header { text-align: center; margin-bottom: 20px; border-bottom: 2px solid ${cfg.documentColor}; padding-bottom: 15px; }
  .logo-img { max-height: 60px; max-width: 200px; object-fit: contain; margin-bottom: 8px; }
  .logo-fallback { font-size: 24px; font-weight: bold; color: ${cfg.documentColor}; letter-spacing: 2px; margin-bottom: 8px; display: none; }
  .company-name { font-size: 20px; font-weight: bold; color: ${cfg.documentColor}; }
  .subtitle { font-size: 11px; color: #666; margin-top: 3px; }
  .doc-title { text-align: center; font-size: 16px; font-weight: bold; margin: 20px 0 15px; color: ${cfg.documentColor}; letter-spacing: 1px; }
  .info-section { display: grid; grid-template-columns: 1fr 1fr; gap: 15px; margin-bottom: 20px; }
  .info-box { border: 1px solid #ddd; padding: 10px; border-radius: 4px; }
  .info-label { font-weight: bold; font-size: 10px; color: #888; text-transform: uppercase; margin-bottom: 3px; }
  .info-value { font-size: 12px; }
  table { width: 100%; border-collapse: collapse; margin: 15px 0; }
  th { background: ${cfg.documentColor}; color: white; padding: 8px; text-align: left; font-size: 11px; }
  td { padding: 8px; border-bottom: 1px solid #eee; }
  .totals { margin-left: auto; width: 250px; margin-top: 15px; }
  .total-row { display: flex; justify-content: space-between; padding: 5px 0; }
  .total-final { font-weight: bold; font-size: 14px; border-top: 2px solid #333; margin-top: 5px; padding-top: 8px; }
  .badge { display: inline-block; padding: 4px 12px; border-radius: 12px; font-size: 11px; font-weight: bold; }
  .sample-badge { background: #fff3cd; color: #856404; border: 1px solid #ffeaa7; }
  .notes { margin-top: 15px; padding: 10px; background: #fff8e1; border-left: 3px solid ${cfg.documentColor}; font-style: italic; }
  .footer { margin-top: 30px; padding-top: 15px; border-top: 1px solid #ddd; font-size: 10px; color: #666; text-align: center; }
  .footer-banking { margin-top: 10px; font-size: 11px; }
  .footer-banking strong { color: #333; }
  .terms { margin-top: 15px; font-size: 10px; color: #666; }
  .terms strong { color: #333; }
  .terms ol { margin: 5px 0 0 20px; padding: 0; }
  .terms li { margin-bottom: 3px; }
</style></head><body>
  <div class="header">
    <img class="logo-img" src="${cfg.logo}" onerror="this.style.display='none';document.getElementById('logo-fb').style.display='block'" />
    <div id="logo-fb" class="logo-fallback">${cfg.name}</div>
    <div class="subtitle">${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province} ${cfg.address.postalCode}</div>
    <div class="subtitle">${cfg.contact.email} &middot; Tel: ${cfg.contact.phone}</div>
  </div>
  <div class="doc-title">${isSample ? "SAMPLE ORDER" : "ORDER CONFIRMATION"}</div>
  <div style="text-align:center;margin-bottom:15px;">
    ${isSample ? '<span class="badge sample-badge">SAMPLE — NO CHARGE</span>' : ''}
  </div>
  <div class="info-section">
    <div class="info-box">
      <div class="info-label">Order Number</div>
      <div class="info-value" style="color:${cfg.documentColor};font-weight:bold;font-size:14px;">${order.orderNumber}</div>
      <div class="info-label" style="margin-top:8px;">Date</div>
      <div class="info-value">${formatDate(orderDate)}</div>
      <div class="info-label" style="margin-top:8px;">Delivery Date</div>
      <div class="info-value">${formatDate(new Date(order.deliveryDate))}</div>
      <div class="info-label" style="margin-top:8px;">Payment Terms</div>
      <div class="info-value">${order.paymentTerms === "cod" ? "Cash on Delivery" : order.paymentTerms === "7_days" ? "7 Days" : order.paymentTerms === "14_days" ? "14 Days" : order.paymentTerms === "30_days" ? "30 Days" : order.paymentTerms || "N/A"}</div>
    </div>
    <div class="info-box">
      <div class="info-label">Customer</div>
      <div class="info-value"><strong>${customer?.name || "N/A"}</strong></div>
      <div class="info-label" style="margin-top:8px;">Customer Code</div>
      <div class="info-value">${customer?.customerCode || "N/A"}</div>
      <div class="info-label" style="margin-top:8px;">Contact Person</div>
      <div class="info-value">${customer?.contactPerson || "N/A"}</div>
      <div class="info-label" style="margin-top:8px;">Phone</div>
      <div class="info-value">${customer?.phone || "N/A"}</div>
    </div>
  </div>
  <div class="info-box" style="margin-bottom:15px;">
    <div class="info-label">Delivery Address</div>
    <div class="info-value">${order.deliveryAddress || customer?.physicalAddress || "N/A"}${customer?.city ? `, ${customer.city}` : ""}</div>
  </div>
  <table>
    <thead><tr><th>Product Code</th><th>Product Name</th><th style="text-align:right;">Qty</th><th style="text-align:right;">Unit Price</th><th style="text-align:right;">Line Total</th></tr></thead>
    <tbody>
      ${order.items?.map((item: any) => `
        <tr>
          <td>${item.productCode || "N/A"}</td>
          <td><strong>${item.productName || "Unknown"}</strong>${item.unitLabel ? `<br/><span style="color:#888;font-size:9px;">${item.unitLabel}</span>` : ""}</td>
          <td style="text-align:center;font-weight:bold;">${item.quantity}</td>
          <td style="text-align:right;">R ${safeNum(item.unitPrice).toFixed(2)}</td>
          <td style="text-align:right;font-weight:600;">R ${safeNum(item.lineTotal).toFixed(2)}</td>
        </tr>
      `).join("") || ""}
    </tbody>
  </table>
  <div class="totals">
    <div class="total-row"><span>Subtotal</span><span>R ${safeNum(order.subtotal).toFixed(2)}</span></div>
    <div class="total-row"><span>VAT (15%)</span><span>R ${safeNum(order.vatAmount).toFixed(2)}</span></div>
    <div class="total-row total-final"><span>${isSample ? "ORDER TOTAL (SAMPLE)" : "ORDER TOTAL"}</span><span>R ${safeNum(order.total).toFixed(2)}</span></div>
  </div>
  ${isSample ? `<div style="margin-top:15px;padding:10px;background:#fff3cd;border:1px solid #ffeaa7;border-radius:4px;font-size:11px;color:#856404;"><strong>NOTE:</strong> This is a sample order. No charge will be applied to the customer's account.</div>` : ""}
  ${order.notes ? `<div class="notes"><strong>Notes:</strong> ${order.notes}</div>` : ""}
  <div class="footer">
    <div class="footer-banking">
      <strong>Banking Details:</strong> ${cfg.banking.bankName} &middot; Acc: ${cfg.banking.accountNumber} &middot; Branch: ${cfg.banking.branchCode}<br/>
      <span style="font-size:10px;">Please use your customer code as reference</span>
    </div>
    <div style="margin-top:10px;">
      ${cfg.legalName} &middot; ${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province}, ${cfg.address.postalCode}<br/>
      ${cfg.contact.email} &middot; Tel: ${cfg.contact.phone}<br/>
      <em>Thank you for your business!</em>
    </div>
  </div>
  <div class="terms">
    <strong>Terms &amp; Conditions:</strong>
    <ol>
      <li>Payment is due within the agreed payment terms.</li>
      <li>Prices are subject to change without notice.</li>
      <li>Goods remain the property of ${cfg.name} until paid in full.</li>
      <li>Returns accepted within 7 days with prior authorization.</li>
      <li>Delivery times are estimates and may vary.</li>
    </ol>
  </div>
  <script>
    window.onload = function() { window.print(); }
  </script>
</body></html>`;
    printDocument(`Order ${order.orderNumber}`, html);
  };

  const printPickingSlip = (order: any) => {
    const cfg = getCompanyConfig((order.company || "sgf") as any);
    const customer = getCustomer(order);
    const orderDate = new Date(order.createdAt);
    const html = `
<!DOCTYPE html>
<html><head><title>Picking Slip ${order.orderNumber}</title>
<style>
  body { font-family: Arial, sans-serif; margin: 30px; color: #333; font-size: 12px; }
  .header { text-align: center; margin-bottom: 15px; }
  .company { font-size: 18px; font-weight: bold; color: ${cfg.documentColor}; }
  .doc-title { text-align: center; font-size: 16px; font-weight: bold; margin: 15px 0; color: ${cfg.documentColor}; letter-spacing: 1px; }
  .info { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 15px; font-size: 11px; }
  .info div { padding: 5px; }
  .label { font-weight: bold; color: #888; font-size: 10px; text-transform: uppercase; }
  table { width: 100%; border-collapse: collapse; margin: 15px 0; }
  th { background: ${cfg.documentColor}; color: white; padding: 8px; text-align: left; font-size: 11px; }
  td { padding: 8px; border-bottom: 1px solid #eee; }
  .checkbox { width: 18px; height: 18px; border: 2px solid #333; display: inline-block; vertical-align: middle; }
  .footer { margin-top: 20px; padding-top: 10px; border-top: 1px solid #ddd; font-size: 10px; color: #666; }
</style></head><body>
  <div class="header">
    <div class="company">${cfg.name}</div>
    <div style="font-size:11px;color:#666;">${cfg.address.street}, ${cfg.address.city}</div>
  </div>
  <div class="doc-title">PICKING SLIP</div>
  <div class="info">
    <div><span class="label">Order Number:</span> ${order.orderNumber}</div>
    <div><span class="label">Date:</span> ${formatDate(orderDate)}</div>
    <div><span class="label">Customer:</span> ${customer?.name || "N/A"}</div>
    <div><span class="label">Delivery Date:</span> ${formatDate(new Date(order.deliveryDate))}</div>
  </div>
  <table>
    <thead><tr><th style="width:30px;">Picked</th><th>Product Code</th><th>Product Name</th><th style="text-align:right;">Qty</th></tr></thead>
    <tbody>
      ${order.items?.map((item: any) => `
        <tr>
          <td style="text-align:center;"><span class="checkbox"></span></td>
          <td>${item.productCode || "N/A"}</td>
          <td><strong>${item.productName || "Unknown"}</strong></td>
          <td style="text-align:right;font-weight:bold;">${item.quantity}</td>
        </tr>
      `).join("") || ""}
    </tbody>
  </table>
  <div class="footer">
    <p><strong>Instructions:</strong> Please pick items carefully and verify quantities. Mark items as picked on the system when complete.</p>
  </div>
  <script>
    window.onload = function() { window.print(); }
  </script>
</body></html>`;
    printDocument(`Picking Slip ${order.orderNumber}`, html);
  };

  // Bulk consolidated picklist: merges all orders in Picking status into a
  // single product-by-product list for the factory floor.
  const printConsolidatedPicklist = () => {
    const cfg = getCompanyConfig("sgf");
    const pickingOrders = ((orders || []) as any[]).filter(
      (o) => o.orderType !== "quote" && o.status === "picking"
    );
    if (pickingOrders.length === 0) return;

    // Merge items across orders: product code -> total qty, then per-order detail
    const totals = new Map<string, { name: string; qty: number }>();
    pickingOrders.forEach((o) =>
      (o.items || []).forEach((it: any) => {
        const key = it.productCode || it.productName || "unknown";
        const cur = totals.get(key) || { name: it.productName || key, qty: 0 };
        cur.qty += Number(it.quantity || 0);
        totals.set(key, cur);
      })
    );
    const totalRows = Array.from(totals.entries()).map(([code, v]) => ({
      productCode: code,
      productName: v.name,
      qty: v.qty,
    }));

    const html = `
<!DOCTYPE html>
<html><head><title>Consolidated Picklist</title>
<style>
  body { font-family: Arial, sans-serif; margin: 30px; color: #333; font-size: 12px; }
  .header { text-align: center; margin-bottom: 15px; }
  .company { font-size: 18px; font-weight: bold; color: ${cfg.documentColor}; }
  .doc-title { text-align: center; font-size: 16px; font-weight: bold; margin: 15px 0; color: ${cfg.documentColor}; letter-spacing: 1px; }
  .section-title { font-size: 13px; font-weight: bold; margin: 15px 0 8px; padding: 6px 10px; background: #f5f5f5; border-left: 3px solid ${cfg.documentColor}; }
  table { width: 100%; border-collapse: collapse; margin: 10px 0; }
  th { background: ${cfg.documentColor}; color: white; padding: 8px; text-align: left; font-size: 11px; }
  td { padding: 8px; border-bottom: 1px solid #eee; }
  .order-head { font-weight: bold; background: #f9f9f9; padding: 8px; margin-top: 10px; border-left: 3px solid #333; }
  .order-meta { font-size: 10px; color: #666; padding: 4px 8px; }
  .checkbox { width: 18px; height: 18px; border: 2px solid #333; display: inline-block; vertical-align: middle; }
  .qty { font-weight: bold; }
  .footer { margin-top: 20px; padding-top: 10px; border-top: 1px solid #ddd; font-size: 10px; color: #666; }
</style></head><body>
  <div class="header">
    <div class="company">${cfg.name}</div>
    <div style="font-size:11px;color:#666;">${cfg.address.street}, ${cfg.address.city}</div>
  </div>
  <div class="doc-title">CONSOLIDATED PICKLIST</div>
  <div style="text-align:center;margin-bottom:10px;font-size:11px;color:#666;">
    ${pickingOrders.length} order(s) &middot; Printed ${new Date().toLocaleString("en-ZA", { dateStyle: "medium", timeStyle: "short" })}
  </div>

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
        ${(o.items || []).map((it: any) => `<tr><td>${it.productCode || "N/A"}</td><td>${it.productName || "Unknown"}</td><td style="text-align:right;">${it.quantity}</td></tr>`).join("")}
      </tbody>
    </table>
  `).join("")}
  <div class="footer">
    <p><strong>Instructions:</strong> Pick total quantities by product, then split per order below. Update the system as each order is completed.</p>
  </div>
  <script>
    window.onload = function() { window.print(); }
  </script>
</body></html>`;
    printDocument("Consolidated Picklist", html);
  };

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
                      <div>{new Date(order.createdAt).toLocaleDateString("en-ZA")}</div>
                      <div className="text-[10px] text-[#5A5B5C]">{new Date(order.createdAt).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}</div>
                    </td>
                    <td className="p-4 text-right text-sm text-white font-display cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}>{order.items?.length || 0}</td>
                    <td className="p-4 text-right font-display font-semibold cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)} style={{ color: order.orderType === "sample" ? "#D4A843" : order.orderType === "quote" ? "#6366F1" : "#FFFFFF" }}>
                      {order.orderType === "sample" ? "R 0.00" : `R ${safeNum(order.total).toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                    </td>
                    <td className="p-4 cursor-pointer" onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)}>
                      <span className="status-badge" style={{ backgroundColor: `${STATUS_LABELS[order.status]?.color}20`, color: STATUS_LABELS[order.status]?.color }}>{STATUS_LABELS[order.status]?.label || order.status}</span>
                      {((order as any).pickingStartedAt || (order as any).pickingCompletedAt) && (order.status === "picking" || order.status === "ready") && (
                        <div className="text-[9px] text-[#5A5B5C] font-body mt-1" style={{ lineHeight: 1.4 }}>
                          {(order as any).pickingStartedAt && <>pick {(order as any).pickingStartedBy ? `${(order as any).pickingStartedBy} ` : ""}{new Date((order as any).pickingStartedAt).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}<br /></>}
                          {(order as any).pickingCompletedAt && <>done {new Date((order as any).pickingCompletedAt).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}</>}
                        </div>
                      )}
                    </td>
                    <td className="p-4 text-right">
                      <div className="flex items-center justify-end gap-1">
                        <button onClick={() => setExpandedOrder(expandedOrder === order.id ? null : order.id)} className="p-1.5 rounded-md hover:bg-[#222324] cursor-pointer" title="View Details">
                          <Eye className="w-4 h-4 text-[#8A8B8C] hover:text-white" />
                        </button>
                        {order.status === "pending" && (
                          <>
                            <button onClick={() => { setEditingOrder(order); const fd = { customerId: String(order.customerId), deliveryDate: order.deliveryDate || "", deliveryAddress: order.deliveryAddress || "", paymentTerms: order.paymentTerms || "cod", priceTier: order.priceTier || "wholesale", notes: order.notes || "", orderType: order.orderType || "order", items: order.items?.map((item: any) => ({ stockItemId: String(item.stockItemId), quantity: item.quantity, unitPrice: item.unitPrice })) || [] }; setFormData(fd); setShowForm(true); formRef.current?.scrollIntoView({ behavior: "smooth" }); }} className="p-1.5 rounded-md hover:bg-[#222324] cursor-pointer" title="Edit Order">
                              <Edit className="w-4 h-4 text-[#8A8B8C] hover:text-white" />
                            </button>
                            <button onClick={() => duplicateOrder(order)} className="p-1.5 rounded-md hover:bg-[#222324] cursor-pointer" title="Duplicate Order">
                              <Copy className="w-4 h-4 text-[#8A8B8C] hover:text-white" />
                            </button>
                          </>
                        )}
                        {order.status === "picking" && (
                          <button onClick={() => printPickingSlip(order)} className="p-1.5 rounded-md hover:bg-[#222324] cursor-pointer" title="Print Picking Slip">
                            <Printer className="w-4 h-4 text-[#8A8B8C] hover:text-white" />
                          </button>
                        )}
                        {order.status === "ready" && (
                          <>
                            <button onClick={() => printOrder(order)} className="p-1.5 rounded-md hover:bg-[#222324] cursor-pointer" title="Print Order">
                              <Printer className="w-4 h-4 text-[#8A8B8C] hover:text-white" />
                            </button>
                            <button onClick={() => updateStatus.mutate({ id: order.id, status: "delivered" })} className="p-1.5 rounded-md hover:bg-[#222324] cursor-pointer" title="Mark Delivered">
                              <CheckCircle className="w-4 h-4 text-[#4ADE80]" />
                            </button>
                          </>
                        )}
                        <button onClick={() => handleDelete(order)} className="p-1.5 rounded-md hover:bg-[#222324] cursor-pointer" title="Delete">
                          <Trash2 className="w-4 h-4 text-[#8A8B8C] hover:text-[#EF4444]" />
                        </button>
                      </div>
                    </td>
                  </tr>
                  {expandedOrder === order.id && (
                    <tr>
                      <td colSpan={9} className="p-4 bg-[#0D0D0E]">
                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                          <div>
                            <h3 className="font-display font-semibold text-white mb-3">Order Details</h3>
                            <div className="space-y-2 text-sm font-body">
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">Order Number:</span><span className="text-white">{order.orderNumber}</span></div>
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">Customer:</span><span className="text-white">{getCustomer(order)?.name || order.customerName || "N/A"}</span></div>
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">Price Tier:</span><span className="text-white">{(order.priceTier || "wholesale").toUpperCase()}</span></div>
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">Delivery Date:</span><span className="text-white">{formatDate(new Date(order.deliveryDate))}</span></div>
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">Payment Terms:</span><span className="text-white">{order.paymentTerms === "cod" ? "Cash on Delivery" : order.paymentTerms === "7_days" ? "7 Days" : order.paymentTerms === "14_days" ? "14 Days" : order.paymentTerms === "30_days" ? "30 Days" : order.paymentTerms || "N/A"}</span></div>
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">Delivery Address:</span><span className="text-white text-right max-w-[60%]">{order.deliveryAddress || getCustomer(order)?.physicalAddress || "N/A"}</span></div>
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">Sales Rep:</span><span className="text-white">{getCustomer(order)?.salesRepName || order.salesRepName || "N/A"}</span></div>
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">Created:</span><span className="text-white">{formatDateTime(new Date(order.createdAt))}</span></div>
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">Status:</span><span style={{ color: STATUS_LABELS[order.status]?.color }}>{STATUS_LABELS[order.status]?.label || order.status}</span></div>
                              {order.orderType === "quote" && order.status === "converted" && order.convertedOrderNumber && (
                                <div className="flex justify-between"><span className="text-[#8A8B8C]">Converted To:</span><span className="text-[#4ADE80]">{order.convertedOrderNumber}</span></div>
                              )}
                              {order.deliveredAt && (
                                <div className="flex justify-between"><span className="text-[#8A8B8C]">Delivered:</span><span className="text-[#4ADE80]">{formatDateTime(new Date(order.deliveredAt))}</span></div>
                              )}
                              {order.cancelledAt && (
                                <div className="flex justify-between"><span className="text-[#8A8B8C]">Cancelled:</span><span className="text-[#EF4444]">{formatDateTime(new Date(order.cancelledAt))}</span></div>
                              )}
                              {order.cancelReason && (
                                <div className="flex justify-between"><span className="text-[#8A8B8C]">Cancel Reason:</span><span className="text-[#EF4444]">{order.cancelReason}</span></div>
                              )}
                              {order.approvals && order.approvals.length > 0 && (
                                <div className="mt-3 p-2 bg-[#131415] rounded-lg">
                                  <div className="text-[#8A8B8C] text-xs mb-1">Approval History:</div>
                                  {order.approvals.map((a: any, i: number) => (
                                    <div key={i} className="text-xs text-[#E8E8E9]">
                                      {formatDateTime(new Date(a.timestamp))} — {a.approvedBy} ({a.reason})
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                            <div className="mt-4 p-3 rounded-lg" style={{ backgroundColor: "#131415", border: "1px solid #2A2B2C" }}>
                              <div className="text-xs text-[#8A8B8C] mb-2">Items:</div>
                              <div className="overflow-x-auto">
                                <table className="w-full">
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
                              </div>
                              <div className="mt-2 space-y-1 text-sm font-body">
                                <div className="flex justify-between text-[#8A8B8C]"><span>Subtotal:</span><span>R {safeNum(order.subtotal).toFixed(2)}</span></div>
                                <div className="flex justify-between text-[#8A8B8C]"><span>VAT (15%):</span><span>R {safeNum(order.vatAmount).toFixed(2)}</span></div>
                                <div className="flex justify-between text-white font-display font-semibold pt-2 border-t border-[#2A2B2C]"><span>Total:</span><span>R {safeNum(order.total).toFixed(2)}</span></div>
                              </div>
                            </div>
                            {order.notes && (
                              <div className="mt-3 p-3 rounded-lg" style={{ backgroundColor: "rgba(212, 168, 67, 0.05)", border: "1px solid rgba(212, 168, 67, 0.2)" }}>
                                <div className="text-xs text-[#D4A843] mb-1">Notes:</div>
                                <div className="text-sm text-[#E8E8E9] font-body italic">{order.notes}</div>
                              </div>
                            )}
                            {/* Delivery proof */}
                            {(order as any).deliverySignature && (
                              <div className="mt-3 p-3 rounded-lg" style={{ backgroundColor: "#131415", border: "1px solid #2A2B2C" }}>
                                <div className="text-xs text-[#8A8B8C] mb-2">Customer Signature:</div>
                                <img src={(order as any).deliverySignature} alt="Signature" className="max-h-24 bg-white rounded p-1" />
                              </div>
                            )}
                            {(order as any).deliveryPhotos && (order as any).deliveryPhotos.length > 0 && (
                              <div className="mt-3 p-3 rounded-lg" style={{ backgroundColor: "#131415", border: "1px solid #2A2B2C" }}>
                                <div className="text-xs text-[#8A8B8C] mb-2">Delivery Photos ({(order as any).deliveryPhotos.length}):</div>
                                <div className="flex flex-wrap gap-2">
                                  {(order as any).deliveryPhotos.map((p: string, i: number) => (
                                    <img key={i} src={p} alt={`Delivery ${i + 1}`} className="w-20 h-20 object-cover rounded" />
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                          <div>
                            <h3 className="font-display font-semibold text-white mb-3">Actions</h3>
                            <div className="space-y-2">
                              <button onClick={() => printOrder(order)} className="w-full btn-secondary text-sm"><Printer className="w-4 h-4" /> Print Order</button>
                              <button onClick={() => printPickingSlip(order)} className="w-full btn-secondary text-sm"><Printer className="w-4 h-4" /> Print Picking Slip</button>
                              <button
                                onClick={() => {
                                  const hasInvoice = (invoices || []).some(
                                    (inv: any) =>
                                      inv.orderId == order.id &&
                                      (inv.invoiceNumber?.startsWith("SGF") ||
                                        inv.invoiceNumber?.startsWith("RC"))
                                  );
                                  if (hasInvoice) {
                                    if (confirm("This order already has an invoice. Do you want to regenerate it? This will create a new invoice number.")) {
                                      import("@/lib/dataService").then(async ({ generateInvoiceForOrder }) => {
                                        reloadForInvoice();
                                        const invNum = generateInvoiceForOrder(order.id);
                                        if (invNum) {
                                          alert(`New invoice generated: ${invNum}`);
                                          utils.invoice.list.invalidate();
                                        } else {
                                          alert("Could not generate invoice. Please try again.");
                                        }
                                      });
                                    }
                                  } else {
                                    import("@/lib/dataService").then(async ({ generateInvoiceForOrder }) => {
                                      reloadForInvoice();
                                      const invNum = generateInvoiceForOrder(order.id);
                                      if (invNum) {
                                        alert(`Invoice generated: ${invNum}`);
                                        utils.invoice.list.invalidate();
                                      } else {
                                        alert("Could not generate invoice. Please try again.");
                                      }
                                    });
                                  }
                                }}
                                className="w-full btn-secondary text-sm"
                              >
                                <FileText className="w-4 h-4" /> Regenerate Invoice
                              </button>
                              {order.orderType === "quote" && order.status === "pending" && (
                                <button onClick={() => convertQuote(order)} className="w-full btn-primary text-sm"><CheckCircle className="w-4 h-4" /> Convert to Order</button>
                              )}
                              {order.status === "pending" && order.orderType !== "quote" && (
                                <>
                                  <button onClick={() => updateStatus.mutate({ id: order.id, status: "picking" })} className="w-full btn-primary text-sm"><Clock className="w-4 h-4" /> Mark Approved — Send to Picking</button>
                                  {orderNeedsApproval(order) && (
                                    <button
                                      onClick={() => {
                                        if (confirm(`Approve below-corporate pricing for ${order.orderNumber}?`)) {
                                          addApprovalRecord(order, "below_corporate");
                                          updateStatus.mutate({ id: order.id, status: "picking" });
                                        }
                                      }}
                                      className="w-full text-sm font-body font-medium"
                                      style={{ backgroundColor: "rgba(245, 158, 11, 0.1)", color: "#F59E0B", border: "1px solid rgba(245, 158, 11, 0.3)", padding: "10px 16px", borderRadius: 8 }}
                                    >
                                      <AlertTriangle className="w-4 h-4 inline mr-1" /> Approve Below-Corporate &amp; Send
                                    </button>
                                  )}
                                </>
                              )}
                              {order.status === "ready" && (
                                <button onClick={() => updateStatus.mutate({ id: order.id, status: "delivered" })} className="w-full btn-primary text-sm" style={{ backgroundColor: "#4ADE80", color: "#0A0A0B" }}><CheckCircle className="w-4 h-4" /> Mark Delivered</button>
                              )}
                              {order.status === "pending" && (
                                <button
                                  onClick={() => {
                                    const reason = prompt("Reason for cancellation?");
                                    if (reason) {
                                      updateStatus.mutate({ id: order.id, status: "cancelled", reason });
                                    }
                                  }}
                                  className="w-full text-sm font-body font-medium"
                                  style={{ backgroundColor: "rgba(239, 68, 68, 0.1)", color: "#EF4444", border: "1px solid rgba(239, 68, 68, 0.3)", padding: "10px 16px", borderRadius: 8 }}
                                >
                                  Cancel Order
                                </button>
                              )}
                              {(order.status === "pending" || order.status === "cancelled") && (
                                <button onClick={() => duplicateOrder(order)} className="w-full btn-secondary text-sm"><Copy className="w-4 h-4" /> Duplicate Order</button>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showForm && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50 p-4" onClick={() => { setShowForm(false); setEditingOrder(null); }}>
          <div className="card-surface max-w-4xl w-full max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="p-6">
              <div className="flex items-center justify-between mb-6">
                <h2 className="font-display font-semibold text-white text-lg">
                  {editingOrder ? "Edit Order" : viewFilter === "quotes" || formData.orderType === "quote" ? "New Quote" : formData.orderType === "sample" ? "New Sample Order" : "New Order"}
                </h2>
                <button onClick={() => { setShowForm(false); setEditingOrder(null); }} className="text-[#8A8B8C] hover:text-white cursor-pointer">
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={(e) => handleSubmit(e)} className="space-y-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="label-text block mb-2">Customer *</label>
                    <select
                      value={formData.customerId}
                      onChange={(e) => setFormData({ ...formData, customerId: e.target.value })}
                      className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg px-4 py-2.5 text-sm text-white focus:outline-none focus:border-[#D4A843]"
                      required
                    >
                      <option value="">Select Customer</option>
                      {(customers || []).map((customer: any) => (
                        <option key={customer.id} value={customer.id}>
                          {customer.name} ({customer.customerCode})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="label-text block mb-2">Delivery Date *</label>
                    <input
                      type="date"
                      value={formData.deliveryDate}
                      onChange={(e) => setFormData({ ...formData, deliveryDate: e.target.value })}
                      className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg px-4 py-2.5 text-sm text-white focus:outline-none focus:border-[#D4A843]"
                      required
                    />
                  </div>
                </div>

                {formData.customerId && customerOpenOrders.length > 0 && (
                  <div className="p-3 rounded-lg text-xs" style={{ backgroundColor: "rgba(245, 158, 11, 0.08)", border: "1px solid rgba(245, 158, 11, 0.3)", color: "#F59E0B" }}>
                    <AlertTriangle className="w-3 h-3 inline mr-1" />
                    This customer has {customerOpenOrders.length} open order(s):
                    {customerOpenOrders.map((o: any) => (
                      <span key={o.id} className="ml-2 font-mono-data">{o.orderNumber}</span>
                    ))}
                  </div>
                )}

                <div>
                  <label className="label-text block mb-2">Delivery Address</label>
                  <textarea
                    value={formData.deliveryAddress}
                    onChange={(e) => setFormData({ ...formData, deliveryAddress: e.target.value })}
                    className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg px-4 py-2.5 text-sm text-white focus:outline-none focus:border-[#D4A843]"
                    rows={2}
                    placeholder="Leave empty to use customer's physical address"
                  />
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div>
                    <label className="label-text block mb-2">Payment Terms</label>
                    <select
                      value={formData.paymentTerms}
                      onChange={(e) => setFormData({ ...formData, paymentTerms: e.target.value })}
                      className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg px-4 py-2.5 text-sm text-white focus:outline-none focus:border-[#D4A843]"
                    >
                      <option value="cod">Cash on Delivery</option>
                      <option value="7_days">7 Days</option>
                      <option value="14_days">14 Days</option>
                      <option value="30_days">30 Days</option>
                    </select>
                  </div>
                  <div>
                    <label className="label-text block mb-2">Price Tier</label>
                    <select
                      value={formData.priceTier}
                      onChange={(e) => setFormData({ ...formData, priceTier: e.target.value })}
                      className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg px-4 py-2.5 text-sm text-white focus:outline-none focus:border-[#D4A843]"
                    >
                      {PRICE_TIERS.map((tier) => (
                        <option key={tier.key} value={tier.key}>
                          {tier.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="label-text block mb-2">Order Type</label>
                    <select
                      value={formData.orderType}
                      onChange={(e) => setFormData({ ...formData, orderType: e.target.value })}
                      className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg px-4 py-2.5 text-sm text-white focus:outline-none focus:border-[#D4A843]"
                    >
                      <option value="order">Order</option>
                      <option value="sample">Sample</option>
                      {viewFilter === "quotes" && <option value="quote">Quote</option>}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="label-text block mb-2">Items</label>
                  <div className="space-y-3">
                    {formData.items.map((item, index) => {
                      const stockItem = stockItems?.find((s: any) => s.id === item.stockItemId);
                      const customer = customers?.find((c: any) => c.id === formData.customerId);
                      const effectiveTier = customer
                        ? getEffectiveTier(formData.priceTier, customer.priceTier || "wholesale")
                        : formData.priceTier;
                      const availSOH = stockItem
                        ? stockItem.quantity * (stockItem.unitSize || 1)
                        : 0;
                      return (
                        <div key={index} className="flex gap-3 items-end p-3 bg-[#131415] rounded-lg border border-[#2A2B2C]">
                          <div className="flex-1">
                            <label className="label-text block mb-1">Product</label>
                            <select
                              value={item.stockItemId}
                              onChange={(e) => {
                                const newItems = [...formData.items];
                                newItems[index].stockItemId = e.target.value;
                                const si = stockItems?.find((s: any) => s.id === e.target.value);
                                if (si) {
                                  newItems[index].unitPrice = (si.tiers as any)?.[effectiveTier] || 0;
                                }
                                setFormData({ ...formData, items: newItems });
                              }}
                              className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-[#D4A843]"
                            >
                              <option value="">Select Product</option>
                              {(stockItems || []).map((stock: any) => (
                                <option key={stock.id} value={stock.id}>
                                  {stock.name} ({stock.code}) — {stock.quantity} avail
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="w-24">
                            <label className="label-text block mb-1">Qty</label>
                            <input
                              type="number"
                              min="1"
                              value={item.quantity}
                              onChange={(e) => {
                                const newItems = [...formData.items];
                                newItems[index].quantity = parseInt(e.target.value) || 0;
                                setFormData({ ...formData, items: newItems });
                              }}
                              className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-[#D4A843]"
                            />
                          </div>
                          <div className="w-32">
                            <label className="label-text block mb-1">Unit Price</label>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              value={item.unitPrice}
                              onChange={(e) => {
                                const newItems = [...formData.items];
                                newItems[index].unitPrice = parseFloat(e.target.value) || 0;
                                setFormData({ ...formData, items: newItems });
                              }}
                              className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-[#D4A843]"
                            />
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              const newItems = formData.items.filter((_, i) => i !== index);
                              setFormData({ ...formData, items: newItems });
                            }}
                            className="p-2 text-[#EF4444] hover:bg-[#222324] rounded-lg cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => {
                        setFormData({
                          ...formData,
                          items: [...formData.items, { stockItemId: "", quantity: 1, unitPrice: 0 }],
                        });
                      }}
                      className="btn-secondary text-sm"
                    >
                      <Plus className="w-4 h-4" /> Add Item
                    </button>
                  </div>
                </div>

                <div>
                  <label className="label-text block mb-2">Notes</label>
                  <textarea
                    value={formData.notes}
                    onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                    className="w-full bg-[#18191A] border border-[#2A2B2C] rounded-lg px-4 py-2.5 text-sm text-white focus:outline-none focus:border-[#D4A843]"
                    rows={2}
                  />
                </div>

                {approvalInfo && (
                  <div className="p-4 rounded-lg" style={{ backgroundColor: "rgba(239, 68, 68, 0.08)", border: "1px solid rgba(239, 68, 68, 0.3)" }}>
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="w-5 h-5 text-[#EF4444] flex-shrink-0 mt-0.5" />
                      <div>
                        <div className="font-body font-semibold text-[#EF4444] text-sm">Below-Corporate Pricing Detected</div>
                        <div className="text-[#8A8B8C] font-body text-xs mt-1">
                          This order contains items priced below corporate pricing for a corporate-tier customer.
                        </div>
                        <div className="mt-3 space-y-2">
                          <button
                            type="button"
                            onClick={() => {
                              setApprovalInfo(null);
                              handleSubmit({ preventDefault: () => {} } as any, true);
                            }}
                            className="w-full text-sm font-body font-medium"
                            style={{ backgroundColor: "rgba(245, 158, 11, 0.1)", color: "#F59E0B", border: "1px solid rgba(245, 158, 11, 0.3)", padding: "10px 16px", borderRadius: 8 }}
                          >
                            Override — Send Anyway
                          </button>
                          <button
                            type="button"
                            onClick={() => setApprovalInfo(null)}
                            className="w-full btn-secondary text-sm"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                <div className="flex gap-3 pt-4" style={{ borderTop: "1px solid #2A2B2C" }}>
                  <button
                    type="submit"
                    disabled={!orderCheck || createOrder.isPending || updateOrder.isPending}
                    className="flex-1 btn-primary"
                    style={{ opacity: !orderCheck || createOrder.isPending || updateOrder.isPending ? 0.5 : 1, cursor: !orderCheck ? "not-allowed" : "pointer" }}
                  >
                    {createOrder.isPending || updateOrder.isPending ? "Saving..." : editingOrder ? "Update Order" : formData.orderType === "quote" ? "Create Quote" : formData.orderType === "sample" ? "Create Sample Order" : "Create Order"}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setShowForm(false); setEditingOrder(null); }}
                    className="btn-secondary"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {sampleOverrideRef.current && null}
    </div>
  );
}

function reloadForInvoice() {
  // Ensure dataService has the latest localStorage data before generating
  import("@/lib/dataService").then(({ reloadFromStorage }) => reloadFromStorage());
}