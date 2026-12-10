import { useState, useMemo } from "react";
import { useNavigate } from "react-router";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { reloadFromStorage, getBankingDetails } from "@/lib/dataService";
import { getCompanyConfig, type CompanyKey } from "@/lib/companyConfig";
import {
  Search, Printer, DollarSign, CheckCircle, FileText, X, ChevronDown, ChevronUp,
  Pencil, Trash2, Calendar, User, Mail, AlertCircle, Send, Receipt, RotateCcw,
  Database, Zap, ShoppingCart, Globe, FileCheck, Banknote, ArrowLeftRight,
  Download,
} from "lucide-react";

/* ─── InvoicePage ─── */
export default function InvoicesPage() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  const isSuperAdmin = user?.role === "super_admin";
  const banking = getBankingDetails();
  const utils = trpc.useUtils();

  /* Search & filter */
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState("all"); // all | system | sage
  const [companyFilter, setCompanyFilter] = useState<"all" | CompanyKey>("all");
  const [sortBy, setSortBy] = useState("date"); // date | number
  const [expanded, setExpanded] = useState<number | null>(null);

  /* Payment form */
  const [showPayForm, setShowPayForm] = useState(false);
  const [payInvId, setPayInvId] = useState(0);
  const [payInvNumber, setPayInvNumber] = useState("");
  const [payCustName, setPayCustName] = useState("");
  const [payAmt, setPayAmt] = useState("");
  const [payMethod, setPayMethod] = useState("cash");
  const [payDate, setPayDate] = useState(new Date().toISOString().slice(0, 10));
  const [payRef, setPayRef] = useState("");
  const [payNotes, setPayNotes] = useState("");
  const [editPayId, setEditPayId] = useState(0);

  /* Statement modal */
  const [showStmt, setShowStmt] = useState(false);
  const [stmtCust, setStmtCust] = useState(0);
  const [stmtFrom, setStmtFrom] = useState("2020-01-01");
  const [stmtTo, setStmtTo] = useState(new Date().toISOString().slice(0, 10));

  /* Receipt print modal */
  const [showReceipt, setShowReceipt] = useState<any>(null);

  /* Credit note form */
  const [showCreditNote, setShowCreditNote] = useState(false);
  const [cnInvId, setCnInvId] = useState(0);
  const [cnInvNumber, setCnInvNumber] = useState("");
  const [cnCustomerId, setCnCustomerId] = useState(0);
  const [cnAmount, setCnAmount] = useState("");
  const [cnReason, setCnReason] = useState("");
  const [cnLineItems, setCnLineItems] = useState<any[]>([]);

  /* Credit allocation form */
  const [showAllocCredit, setShowAllocCredit] = useState(false);
  const [allocInvId, setAllocInvId] = useState(0);
  const [allocInvNumber, setAllocInvNumber] = useState("");
  const [allocCustId, setAllocCustId] = useState(0);
  const [allocCustName, setAllocCustName] = useState("");
  const [allocBal, setAllocBal] = useState(0);
  const [allocAmt, setAllocAmt] = useState("");
  const [allocCnId, setAllocCnId] = useState(0);
  const [allocOverpaymentFromId, setAllocOverpaymentFromId] = useState(0);

  /* Refund credit note form */
  const [showRefundCn, setShowRefundCn] = useState(false);
  const [refundCnId, setRefundCnId] = useState<number | null>(null);
  const [refundCnMax, setRefundCnMax] = useState(0);
  const [refundCnAmount, setRefundCnAmount] = useState("");
  const [refundCnMethod, setRefundCnMethod] = useState("eft");

  /* Admin edit invoice form */
  const [showEditInv, setShowEditInv] = useState(false);
  const [editInvId, setEditInvId] = useState(0);
  const [editInvNumber, setEditInvNumber] = useState("");
  const [editInvCustomerId, setEditInvCustomerId] = useState(0);
  const [editInvDate, setEditInvDate] = useState("");
  const [editInvTotal, setEditInvTotal] = useState("");
  const [editInvPaid, setEditInvPaid] = useState("");
  const [editInvNotes, setEditInvNotes] = useState("");
  const [editInvStatus, setEditInvStatus] = useState("sent");
  const [editInvPaymentTerms, setEditInvPaymentTerms] = useState("cod");
  const [editInvVatRate, setEditInvVatRate] = useState(0.15);

  /* Data */
  const { data: invoices, refetch: refetchInvoices } = trpc.invoice.list.useQuery();
  const { data: allOrders } = trpc.order.list.useQuery();
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });
  const { data: corporateCustomers } = trpc.corporateCustomer.list.useQuery();
  const { data: stats } = trpc.invoice.getStats.useQuery();
  const { data: allReceipts } = trpc.invoice.getReceipts.useQuery();
  const { data: allCreditNotes } = trpc.invoice.getCreditNotes.useQuery();
  const { data: allCOCs, refetch: refetchCOCs } = trpc.coc.list.useQuery();

  /* Helper: resolve live customer name from customerId first, then fall back to stored name.
     This ensures renamed customers show their current name on invoices. */
  const getLiveCustomerName = (inv: any) => {
    if (!inv) return "N/A";
    const liveById = (corporateCustomers || []).find((c: any) => c.id == inv.customerId) || (customers || []).find((c: any) => c.id == inv.customerId);
    if (liveById?.name) return liveById.name;
    const liveByName = (inv.customerName || inv.customer?.name) ? (corporateCustomers || []).find((c: any) => c.name == (inv.customerName || inv.customer?.name)) || (customers || []).find((c: any) => c.name == (inv.customerName || inv.customer?.name)) : null;
    return liveByName?.name || inv.customerName || inv.customer?.name || "N/A";
  };

  /* Mutations */
  const recordPay = trpc.invoice.recordPayment.useMutation({
    onSuccess: async (data: any) => {
      reloadFromStorage();
      await utils.invoice.list.invalidate();
      await utils.invoice.getReceipts.invalidate();
      await utils.collections.getOverdueInvoices.invalidate();
      await utils.collections.getDailyReport.invalidate();
      await utils.collections.getStats.invalidate();
      await utils.collections.getFollowUpsDue.invalidate();
      closePay();
      // Show the receipt immediately
      if (data?.receipt) setShowReceipt(data.receipt);
    },
    onError: (err: any) => { alert("Payment failed: " + (err.message || "Unknown error")); },
  });
  const editPay = trpc.invoice.editPayment.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.invoice.list.invalidate(); await utils.collections.getOverdueInvoices.invalidate(); await utils.collections.getDailyReport.invalidate(); await utils.collections.getStats.invalidate(); closePay(); },
    onError: (err: any) => { alert("Edit payment failed: " + (err.message || "Unknown error")); closePay(); },
  });
  const delPay = trpc.invoice.deletePayment.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.invoice.list.invalidate(); await utils.collections.getOverdueInvoices.invalidate(); await utils.collections.getDailyReport.invalidate(); await utils.collections.getStats.invalidate(); },
    onError: (err: any) => { alert("Delete payment failed: " + (err.message || "Unknown error")); },
  });
  const deleteReceipt = trpc.invoice.deleteReceipt.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.invoice.getReceipts.invalidate(); await utils.invoice.list.invalidate(); },
    onError: (err: any) => { alert("Delete receipt failed: " + (err.message || "Unknown error")); },
  });
  const createCreditNote = trpc.invoice.createCreditNote.useMutation({
    onSuccess: async () => {
      // Force reload from localStorage to ensure the UI sees the latest
      // credit note allocations before Firebase sync propagates.
      reloadFromStorage();
      await utils.invoice.list.invalidate();
      await utils.invoice.getCreditNotes.invalidate();
      setShowCreditNote(false);
      setCnInvId(0);
      setCnAmount("");
      setCnReason("");
    },
    onError: (err: any) => { alert("Credit note failed: " + (err.message || "Unknown error")); },
  });
  const voidCreditNote = trpc.invoice.voidCreditNote.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.invoice.list.invalidate(); },
  });
  const allocateCredit = trpc.invoice.allocateCredit.useMutation({
    onSuccess: async (data: any) => {
      if (!data || !data.success) {
        alert("Credit allocation failed: " + (data?.error || "Unknown error"));
        return;
      }
      reloadFromStorage();
      await utils.invoice.list.invalidate();
      await utils.invoice.getCreditNotes.invalidate();
      closeAllocCredit();
    },
    onError: (err: any) => { alert("Credit allocation failed: " + (err.message || "Unknown error")); },
  });
  const applyOverpaymentCredit = trpc.invoice.applyOverpaymentCredit.useMutation({
    onSuccess: async (data: any) => {
      if (!data || !data.success) {
        alert("Overpayment credit failed: " + (data?.error || "Unknown error"));
        return;
      }
      reloadFromStorage();
      await utils.invoice.list.invalidate();
      closeAllocCredit();
    },
    onError: (err: any) => { alert("Overpayment credit failed: " + (err.message || "Unknown error")); },
  });
  const removeOverpaymentAllocation = trpc.invoice.removeOverpaymentAllocation.useMutation({
    onSuccess: async (data: any) => {
      if (!data || !data.success) {
        alert("Remove overpayment failed: " + (data?.error || "Unknown error"));
        return;
      }
      reloadFromStorage();
      await utils.invoice.list.invalidate();
    },
    onError: (err: any) => { alert("Remove overpayment failed: " + (err.message || "Unknown error")); },
  });
  const voidCreditNoteAllocation = trpc.invoice.voidCreditNoteAllocation.useMutation({
    onSuccess: async (data: any) => {
      if (!data || !data.success) {
        alert("Remove credit allocation failed: " + (data?.error || "Unknown error"));
        return;
      }
      reloadFromStorage();
      await utils.invoice.list.invalidate();
      await utils.creditNote.list.invalidate();
    },
    onError: (err: any) => { alert("Remove credit allocation failed: " + (err.message || "Unknown error")); },
  });
  const refundCreditNote = trpc.invoice.refundCreditNote.useMutation({
    onSuccess: async (data: any) => {
      if (!data || !data.success) {
        alert("Refund failed: " + (data?.error || "Unknown error"));
        return;
      }
      reloadFromStorage();
      await utils.invoice.list.invalidate();
      await utils.invoice.getCreditNotes.invalidate();
      setShowRefundCn(false);
      setRefundCnId(null);
      setRefundCnAmount("");
      setRefundCnMethod("eft");
    },
    onError: (err: any) => { alert("Refund failed: " + (err.message || "Unknown error")); },
  });
  const updateInvoice = trpc.invoice.update.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.invoice.list.invalidate(); setShowEditInv(false); },
    onError: (err: any) => { alert("Edit invoice failed: " + (err.message || "Unknown error")); },
  });
  const activateInvoice = trpc.invoice.updateStatus.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.invoice.list.invalidate(); },
  });
  const createOrderFromInvoiceMut = trpc.invoice.createOrderFromInvoice.useMutation({
    onSuccess: async (data: any) => {
      if (data && !data.error) {
        alert(`Linked order created: ${data.orderNumber}`);
        await utils.invoice.list.invalidate();
      } else if (data && data.error) {
        alert(data.error);
      }
    },
    onError: (err: any) => alert("Failed: " + (err.message || "Unknown error")),
  });
  const generateCOC = trpc.coc.generateForInvoice.useMutation({
    onSuccess: async (data) => {
      reloadFromStorage();
      await refetchCOCs();
      await utils.coc.list.invalidate();
      const count = Array.isArray(data) ? data.length : 1;
      alert(`COC${count > 1 ? "s" : ""} generated successfully (${count} item${count > 1 ? "s" : ""}).`);
    },
    onError: (err: any) => alert("COC generation failed: " + (err.message || "Unknown error")),
  });
  const deleteInvoice = trpc.invoice.delete.useMutation({
    onSuccess: async () => {
      await utils.invoice.list.invalidate();
      alert("Invoice deleted successfully.");
    },
    onError: (err: any) => alert("Failed to delete invoice: " + (err.message || "Unknown error")),
  });

  function closePay() {
    setShowPayForm(false); setPayInvId(0); setPayInvNumber(""); setPayCustName("");
    setPayAmt(""); setPayMethod("cash"); setPayDate(new Date().toISOString().slice(0, 10));
    setPayRef(""); setPayNotes(""); setEditPayId(0);
  }

  function openPay(inv: any) {
    const bal = typeof inv.balanceDue === "number" ? inv.balanceDue : (inv.total || 0);
    setPayInvId(inv.id);
    setPayInvNumber(inv.invoiceNumber);
    setPayCustName(inv.customerName || inv.customer?.name || "N/A");
    setPayAmt(bal > 0 ? String(bal) : "");
    setEditPayId(0);
    setShowPayForm(true);
  }

  function openCreditNote(inv: any) {
    setCnInvId(inv.id);
    setCnInvNumber(inv.invoiceNumber);
    setCnCustomerId(inv.customerId || 0);
    const bal = typeof inv.balanceDue === "number" ? inv.balanceDue : (inv.total || 0);
    setCnAmount(bal > 0 ? String(bal) : "");
    // Detect sample order — samples have $0 prices but still need stock return tracking
    const isSample = inv.orderType === "sample" || (inv.notes || "").includes("Sample");
    // Load invoice line items into credit note form
    const items = (inv.items || []).map((item: any) => {
      const qty = item.quantity || 0;
      // For samples, use actual stock price for tracking (credit note shows as stock return)
      const price = isSample ? (item.unitPrice || item.actualPrice || 0) : (item.unitPrice || 0);
      const lineTotal = item.lineTotal || (qty * price);
      return {
        stockItemId: item.stockItemId || null,
        productDescription: item.productName || item.description || "Unknown product",
        originalQty: qty,
        returnedQty: 0,
        unitPrice: price,
        originalLineTotal: lineTotal,
        creditAmount: 0,
        selected: false,
        isSample,
      };
    });
    setCnLineItems(items);
    setShowCreditNote(true);
  }

  function openAllocCredit(inv: any) {
    const custId = inv.customerId || (inv.customer && inv.customer.id);
    if (!custId) return;
    setAllocInvId(inv.id);
    setAllocInvNumber(inv.invoiceNumber);
    setAllocCustId(custId);
    setAllocCustName(inv.customerName || inv.customer?.name || "Customer");
    const bal = typeof inv.balanceDue === "number" ? inv.balanceDue : (inv.total || 0);
    setAllocBal(bal);
    setAllocAmt("");
    setAllocCnId(0);
    setShowAllocCredit(true);
  }

  function closeAllocCredit() {
    setShowAllocCredit(false); setAllocInvId(0); setAllocInvNumber("");
    setAllocCustId(0); setAllocCustName(""); setAllocBal(0);
    setAllocAmt(""); setAllocCnId(0); setAllocOverpaymentFromId(0);
  }

  function openEditPay(invId: number, invNumber: string, custName: string, p: any) {
    setPayInvId(invId); setPayInvNumber(invNumber); setPayCustName(custName);
    setEditPayId(p.id); setPayAmt(String(p.amount || ""));
    setPayMethod(p.paymentMethod || "cash"); setPayRef(p.referenceNumber || "");
    setPayNotes(p.notes || ""); setPayDate(p.paymentDate ? p.paymentDate.slice(0, 10) : new Date().toISOString().slice(0, 10));
    setShowPayForm(true);
  }

  /* Filtered list */
  const filtered = useMemo(() => {
    let list = invoices || [];
    const q = search.trim().toLowerCase();
    if (q) {
      list = list.filter((i: any) =>
        (i.invoiceNumber || "").toLowerCase().includes(q) ||
        getLiveCustomerName(i).toLowerCase().includes(q) ||
        (i.customer?.customerCode || "").toLowerCase().includes(q) ||
        (i.orderNumber || "").toLowerCase().includes(q)
      );
    }
    if (statusFilter !== "all") list = list.filter((i: any) => i.status === statusFilter);
    // Source filter: show system-only, sage-only, or all
    if (sourceFilter === "system") list = list.filter((i: any) => i.source !== "sage");
    if (sourceFilter === "sage") list = list.filter((i: any) => i.source === "sage");
    // Company filter
    if (companyFilter !== "all") list = list.filter((i: any) => (i.company || "sgf") === companyFilter);
    return list.sort((a: any, b: any) => {
      if (sortBy === "date") {
        // Sort by invoice date descending (newest first)
        const aTime = new Date(a.invoiceDate || a.createdAt || 0).getTime();
        const bTime = new Date(b.invoiceDate || b.createdAt || 0).getTime();
        if (bTime !== aTime) return bTime - aTime;
      }
      // Extract numeric portion from any invoice number format
      const aNum = parseInt((a.invoiceNumber || "").replace(/\D/g, ""), 10) || 0;
      const bNum = parseInt((b.invoiceNumber || "").replace(/\D/g, ""), 10) || 0;
      // Sort by numeric value descending (highest number first)
      if (bNum !== aNum) return bNum - aNum;
      // Fallback: sort by created date
      return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
    });
  }, [invoices, search, statusFilter, sourceFilter, companyFilter, sortBy]);

  /* Export to Excel */
  async function exportToExcel() {
    const XLSX = await import("xlsx");
    const wb = XLSX.utils.book_new();
    const fileDate = new Date().toISOString().split("T")[0];

    const rows = [
      ["Invoice #", "Customer", "Customer Code", "Order #", "Status", "Source", "Company", "Invoice Date", "Total (R)", "Paid (R)", "Balance Due (R)", "VAT Rate", "Payment Terms", "Notes", "VAT Number"],
    ];
    for (const inv of filtered) {
      rows.push([
        inv.invoiceNumber || "",
        getLiveCustomerName(inv),
        inv.customer?.customerCode || "",
        inv.orderNumber || "",
        inv.status || "",
        inv.source || "system",
        inv.company || "sgf",
        inv.invoiceDate ? new Date(inv.invoiceDate).toLocaleDateString("en-ZA") : "",
        inv.total || 0,
        inv.amountPaid || 0,
        inv.balanceDue || 0,
        inv.vatRate !== undefined ? inv.vatRate : 0.15,
        inv.paymentTerms || "",
        inv.notes || "",
        inv.vatNumber || "",
      ]);
    }
    // Totals row
    const totalAmt = filtered.reduce((s: number, i: any) => s + (i.total || 0), 0);
    const totalPaid = filtered.reduce((s: number, i: any) => s + (i.amountPaid || 0), 0);
    const totalBal = filtered.reduce((s: number, i: any) => s + (i.balanceDue || 0), 0);
    rows.push([]);
    rows.push(["TOTAL", "", "", "", "", "", "", "", totalAmt, totalPaid, totalBal, "", "", "", ""]);

    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws["!cols"] = [
      { wch: 14 }, { wch: 30 }, { wch: 14 }, { wch: 14 }, { wch: 14 },
      { wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 14 },
      { wch: 16 }, { wch: 10 }, { wch: 14 }, { wch: 40 }, { wch: 16 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, "Invoices");

    // Stats sheet
    const statsRows = [
      ["Metric", "Value"],
      ["Total Invoices", filtered.length],
      ["Total Amount", totalAmt],
      ["Total Paid", totalPaid],
      ["Total Balance Due", totalBal],
      ["Status Filter", statusFilter],
      ["Source Filter", sourceFilter],
      ["Company Filter", companyFilter],
      ["Exported On", new Date().toLocaleDateString("en-ZA")],
    ];
    const wsStats = XLSX.utils.aoa_to_sheet(statsRows);
    wsStats["!cols"] = [{ wch: 22 }, { wch: 20 }];
    XLSX.utils.book_append_sheet(wb, wsStats, "Stats");

    XLSX.writeFile(wb, `Invoices_${fileDate}.xlsx`);
  }

  /* Status badge */
  const badge = (s: string) => {
    const m: Record<string, { bg: string; c: string; l: string }> = {
      draft: { bg: "rgba(139,92,246,0.12)", c: "#8B5CF6", l: "Draft" },
      sent: { bg: "rgba(59,130,246,0.12)", c: "#3B82F6", l: "Sent" },
      partially_paid: { bg: "rgba(245,158,11,0.12)", c: "#F59E0B", l: "Partial" },
      paid: { bg: "rgba(74,222,128,0.12)", c: "#4ADE80", l: "Paid" },
      overdue: { bg: "rgba(239,68,68,0.12)", c: "#EF4444", l: "Overdue" },
      cancelled: { bg: "rgba(107,114,128,0.12)", c: "#6B7280", l: "Cancelled" },
    };
    const x = m[s] || { bg: "#222324", c: "#8A8B8C", l: s };
    return <span className="px-2 py-0.5 rounded-full text-xs font-medium" style={{ backgroundColor: x.bg, color: x.c }}>{x.l}</span>;
  };

  /* ── Print Combined Invoice + Delivery Note ── */
  function printDoc(inv: any) {
    // Corporate customers are source-of-truth for corporate data — try them FIRST.
    // The customers array may have an incomplete mirrored copy that shadows the full record.
    const liveById = (corporateCustomers || []).find((c: any) => c.id == inv.customerId) || (customers || []).find((c: any) => c.id == inv.customerId);
    const liveByName = !liveById && (inv.customerName || inv.customer?.name) ? (corporateCustomers || []).find((c: any) => c.name == (inv.customerName || inv.customer?.name)) || (customers || []).find((c: any) => c.name == (inv.customerName || inv.customer?.name)) : null;
    const cust = liveById || liveByName || inv.customer || {};
    // Derive company from invoice number prefix — this is the source of truth.
    // The stored inv.company field may be incorrect due to legacy data or sync issues.
    const invCompany: CompanyKey = inv.invoiceNumber?.startsWith("RC") ? "recircle" : (inv.company || "sgf");
    const cfg = getCompanyConfig(invCompany);
    const logoUrl = `${window.location.origin}${cfg.logoUrl || "/sgf-logo.png"}`;
    const fmtDate = (d: any) => {
      try { const x = d instanceof Date ? d : new Date(d); if (isNaN(x.getTime())) return "N/A"; const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${x.getDate()} ${m[x.getMonth()]} ${x.getFullYear()}`; } catch { return "N/A"; }
    };
    const fmtDateTime = (d: any) => {
      try { const x = d instanceof Date ? d : new Date(d); if (isNaN(x.getTime())) return "N/A"; const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${x.getDate()} ${m[x.getMonth()]} ${x.getFullYear()}, ${String(x.getHours()).padStart(2,"0")}:${String(x.getMinutes()).padStart(2,"0")}`; } catch { return "N/A"; }
    };
    const invDateRaw = inv.invoiceDate || inv.createdAt;
    const invDate = new Date(invDateRaw || Date.now());
    const retDate = new Date(invDate); retDate.setDate(retDate.getDate() + 7);
    const printedAt = fmtDateTime(new Date());
    // CUSTOMER PRINT: sample orders show R 0.00 (no charge to customer)
    // INTERNAL VIEW: still shows real values for admin tracking
    const isSampleInvoice = inv.orderType === "sample" || (inv.notes || "").includes("Sample");
    const rawSub = Number(inv.subtotal || 0), rawVat = Number(inv.vatAmount || 0), rawTot = Number(inv.total || 0);
    const sub = isSampleInvoice ? 0 : rawSub;
    const vat = isSampleInvoice ? 0 : rawVat;
    const tot = isSampleInvoice ? 0 : rawTot;
    const paid = Number(inv.amountPaid || 0), bal = isSampleInvoice ? 0 : Number(inv.balanceDue || tot - paid);
    const items = inv.items || [];

    const copy = (label: string, isOffice: boolean) => `
      <div style="position:relative; padding:18px 24px; min-height:720px; box-sizing:border-box;">
        <div style="position:absolute; top:10px; right:10px; background:${cfg.documentColor}; color:#000; padding:3px 12px; font-size:10px; font-weight:800; letter-spacing:1px; border-radius:2px;">${label}</div>
        <div style="text-align:center; border-bottom:3px solid ${cfg.documentColor}; padding-bottom:10px; margin-bottom:14px;">
          <img src="${logoUrl}" style="height:55px; margin-bottom:4px;" onerror="this.style.display='none'" />
          <div style="font-size:10px; color:#666; line-height:1.4;">
            ${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province}, ${cfg.address.postalCode} &nbsp;|&nbsp; ${cfg.contact.email || ""} &nbsp;|&nbsp; ${cfg.contact.phone || ""}<br/>
            VAT Reg: ${cfg.vatNumber || "N/A"} &nbsp;|&nbsp; ${cfg.legalName}
          </div>
          <div style="font-size:20px; font-weight:800; color:${cfg.documentColor}; margin-top:8px; letter-spacing:2px; text-transform:uppercase;">Tax Invoice &amp; Delivery Note</div>
        </div>
        <table style="width:100%; font-size:11px; margin-bottom:12px; border-collapse:collapse;">
          <tr>
            <td style="vertical-align:top; width:55%; padding-right:12px;">
              <div style="font-size:10px; color:#888; text-transform:uppercase; letter-spacing:1px; margin-bottom:3px;">Bill To</div>
              <div style="font-weight:800; font-size:13px; color:#222;">${cust?.name || "N/A"}</div>
              <div style="color:#444;">${cust?.contactPerson || ""}</div>
              <div style="color:#555;">${cust?.physicalAddress || cust?.deliveryAddress || ""}${cust?.city ? `, ${cust.city}` : ""}${cust?.province ? `, ${cust.province}` : ""}</div>
              <div style="color:#555;">Tel: ${cust?.phone || "N/A"}</div>
              ${cust?.email ? `<div style="color:#555;">${cust.email}</div>` : ""}
              ${cust?.vatNumber ? `<div style="color:#555;">VAT: ${cust.vatNumber}</div>` : ""}
              ${cust?.salesRepName ? `<div style="color:#888; font-size:10px; margin-top:4px;">Sales Rep: ${cust.salesRepName}</div>` : ""}
            </td>
            <td style="vertical-align:top; text-align:right; width:45%;">
              <table style="font-size:11px; width:100%; text-align:right; border-collapse:collapse;">
                <tr><td style="color:#888; padding:2px 0;">Invoice Number</td><td style="font-weight:800; font-size:14px; color:${cfg.documentColor}; padding:2px 0; padding-left:12px;">${inv.invoiceNumber}</td></tr>
                <tr><td style="color:#888; padding:2px 0;">Delivery Note</td><td style="padding:2px 0; padding-left:12px;">${inv.deliveryNoteNumber || `DN-${inv.poNumber || inv.orderNumber || ""}`}</td></tr>
                <tr><td style="color:#888; padding:2px 0;">Order Number</td><td style="padding:2px 0; padding-left:12px;">${inv.poNumber || inv.orderNumber || ""}</td></tr>
                <tr><td style="color:#888; padding:2px 0;">Invoice Date</td><td style="padding:2px 0; padding-left:12px;">${fmtDate(invDate)}</td></tr>
                <tr><td style="color:#888; padding:2px 0;">Payment Terms</td><td style="padding:2px 0; padding-left:12px;">${(inv.paymentTerms || "cod").replace("_", " ").toUpperCase()}</td></tr>
                <tr><td style="color:#888; padding:2px 0;">Return By</td><td style="padding:2px 0; padding-left:12px;">${fmtDate(retDate)}</td></tr>
                <tr><td style="color:#888; padding:2px 0;">Printed</td><td style="padding:2px 0; padding-left:12px; font-size:10px; color:#666;">${printedAt}</td></tr>
              </table>
            </td>
          </tr>
        </table>
        <table style="width:100%; border-collapse:collapse; font-size:11px;">
          <thead><tr style="background:${cfg.documentColor}; color:#fff;">
            <th style="padding:7px 8px; text-align:left; font-size:10px; text-transform:uppercase; letter-spacing:0.5px;">#</th>
            <th style="padding:7px 8px; text-align:left; font-size:10px; text-transform:uppercase; letter-spacing:0.5px;">Description</th>
            <th style="padding:7px 8px; text-align:right; font-size:10px; text-transform:uppercase; letter-spacing:0.5px;">Qty</th>
            <th style="padding:7px 8px; text-align:right; font-size:10px; text-transform:uppercase; letter-spacing:0.5px;">Unit Price</th>
            <th style="padding:7px 8px; text-align:right; font-size:10px; text-transform:uppercase; letter-spacing:0.5px;">Line Total</th>
          </tr></thead>
          <tbody>
            ${items.map((it: any, idx: number) => `<tr style="border-bottom:1px solid #e5e5e5;">
              <td style="padding:7px 8px; color:#888;">${idx + 1}</td>
              <td style="padding:7px 8px;">${it.description || it.productName || ""}</td>
              <td style="padding:7px 8px; text-align:right;">${it.quantity || 0}${it.unitLabel ? ` <span style="color:#888;font-size:9px;">${it.unitLabel}</span>` : ""}</td>
              <td style="padding:7px 8px; text-align:right;">R ${Number(it.unitPrice || 0).toFixed(2)}</td>
              <td style="padding:7px 8px; text-align:right; font-weight:600;">R ${Number(it.lineTotal || 0).toFixed(2)}</td>
            </tr>`).join("")}
          </tbody>
        </table>
        <div style="display:flex; justify-content:flex-end; margin-top:12px;">
          <div style="width:260px; font-size:11px;">
            <div style="display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px solid #e5e5e5;"><span style="color:#666;">Subtotal (excl VAT)</span><strong>R ${sub.toFixed(2)}</strong></div>
            <div style="display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px solid #e5e5e5;"><span style="color:#666;">${inv.vatRate === 0 ? "VAT Exempt @ 0%" : "VAT @ 15%"}</span><strong>R ${vat.toFixed(2)}</strong></div>
            <div style="display:flex; justify-content:space-between; padding:5px 0; border-bottom:2px solid ${cfg.documentColor};"><span style="font-weight:800; font-size:12px;">TOTAL DUE</span><strong style="color:${cfg.documentColor}; font-size:13px;">R ${tot.toFixed(2)}</strong></div>
            ${paid > 0 ? `<div style="display:flex; justify-content:space-between; padding:3px 0;"><span style="color:#666;">Amount Paid</span><span style="color:#2E7D32;">R ${paid.toFixed(2)}</span></div>` : ""}
            ${bal > 0 ? `<div style="display:flex; justify-content:space-between; padding:4px 0; border-top:1px dashed #EF4444; margin-top:2px;"><span style="color:#EF4444; font-weight:800;">BALANCE OUTSTANDING</span><span style="color:#EF4444; font-weight:800;">R ${bal.toFixed(2)}</span></div>` : ""}
          </div>
        </div>
        <div style="margin-top:14px; padding:8px 12px; background:#FFF5F5; border:1.5px solid #EF4444; border-radius:3px; color:#EF4444; font-size:10px; font-weight:800; text-align:center; letter-spacing:0.3px;">
          PLEASE NOTE: NO EXCHANGES OR RETURNS AFTER 7 DAYS FROM INVOICE DATE. RETURNS ACCEPTED UNTIL: ${fmtDate(retDate)}
        </div>
        ${isOffice ? `
        <div style="margin-top:14px; padding:10px; border:1.5px dashed #aaa; border-radius:4px;">
          <div style="font-weight:800; font-size:11px; color:#333; margin-bottom:8px; border-bottom:1px solid #ddd; padding-bottom:4px;">DELIVERY CONFIRMATION &mdash; OFFICE COPY</div>
          <table style="width:100%; font-size:10px; border-collapse:collapse;">
            <tr>
              <td style="width:33%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Received By (Name &amp; Signature)</div><div style="border-bottom:1px solid #333; height:28px;"></div><div style="color:#999; font-size:9px; margin-top:3px;">Customer representative</div></td>
              <td style="width:33%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Date &amp; Time Received</div><div style="border-bottom:1px solid #333; height:28px;"></div><div style="color:#999; font-size:9px; margin-top:3px;">DD/MM/YYYY HH:MM</div></td>
              <td style="width:33%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Delivered By (Name &amp; Signature)</div><div style="border-bottom:1px solid #333; height:28px;"></div><div style="color:#999; font-size:9px; margin-top:3px;">Driver / Sales Rep</div></td>
            </tr>
          </table>
          <div style="font-size:9px; color:#999; text-align:center; margin-top:6px;">I confirm that the above goods were received in good order and condition. This signed copy must be returned to the Supreme Global Foods office.</div>
        </div>
        ` : `
        <div style="margin-top:14px; padding:10px; border:1.5px dashed #ccc; border-radius:4px;">
          <div style="font-weight:800; font-size:11px; color:#333; margin-bottom:6px;">GOODS RECEIPT</div>
          <div style="font-size:10px; color:#555; margin-bottom:8px;">Please sign below to confirm receipt of goods in good order:</div>
          <table style="width:100%; font-size:10px; border-collapse:collapse;">
            <tr>
              <td style="width:50%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Received By (Signature)</div><div style="border-bottom:1px solid #333; height:28px;"></div></td>
              <td style="width:50%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Date</div><div style="border-bottom:1px solid #333; height:28px;"></div></td>
            </tr>
          </table>
          <div style="font-size:9px; color:#999; text-align:center; margin-top:6px;">Keep this copy for your records. Returns accepted within 7 days of invoice date only.</div>
        </div>
        `}
        <div style="margin-top:10px; padding:8px 12px; background:#FFEBEE; border:2px solid #C62828; border-radius:3px; color:#C62828; font-size:11px; font-weight:800; text-align:center; letter-spacing:0.3px;">
          NO CASH DEPOSIT ALLOWED INTO OUR BANK ACCOUNT - BANKING FEE WILL BE CHARGED ON THE NEXT INVOICE FOR CUSTOMER ACCOUNT TO BE SETTLED
        </div>
        <div style="text-align:center; font-size:9px; color:#999; margin-top:12px; border-top:1px solid #ddd; padding-top:6px; line-height:1.5;">
          Banking: ${cfg.banking.bankName} | Acc: ${cfg.banking.accountName} | ${cfg.banking.accountNumber || banking.accountNumber} | Branch: ${cfg.banking.branchCode} | Quote invoice number with payment<br/>
          E&nbsp;&amp;&nbsp;OE. Thank you for your business!
        </div>
      </div>`;

    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(`<!DOCTYPE html><html><head><title>${cfg.shortName} ${inv.invoiceNumber}</title>
      <style>@media print { body { padding: 0; margin: 0; } .page-break { page-break-before: always; } }
      body { font-family: Arial, Helvetica, sans-serif; color: #333; max-width: 210mm; margin: 0 auto; font-size: 11px; line-height: 1.4; }</style></head>
      <body>${copy("CUSTOMER COPY", false)}<div class="page-break"></div>${copy("OFFICE COPY", true)}
      <script>
        (function(){
          var done=false;
          function printIt(){ if(!done){ done=true; setTimeout(function(){ window.print(); }, 200); } }
          if(document.readyState==='complete') printIt();
          else window.onload=printIt;
          setTimeout(printIt, 2000);
        })();
      <\/script></body></html>`);
    w.document.close();
  }

  /* ── Print COC for Invoice (corporate style, one per product line) ── */
  function printCOC(inv: any, cocs: any[]) {
    // Derive company from invoice number prefix — this is the source of truth.
    // The stored inv.company field may be incorrect due to legacy data or sync issues.
    const invCompany: CompanyKey = inv.invoiceNumber?.startsWith("RC") ? "recircle" : (inv.company || "sgf");
    const cfg = getCompanyConfig(invCompany);
    const cocPages = (cocs || []).map((coc) => {
      const isSheep = coc.animalType === "sheep";
      const animalName = isSheep ? "sheep" : "hog";
      return `
      <div style="page-break-after:always; padding:14px 24px; max-width:780px; margin:0 auto; font-family:Arial,sans-serif; color:#000;">
        <div style="text-align:center; margin-bottom:4px;">
          <h2 style="font-size:14px; color:${cfg.documentColor}; margin:0;">${cfg.cocHeader}</h2>
        </div>
        <div style="text-align:center; margin-bottom:8px; border-bottom:2px solid ${cfg.documentColor}; padding-bottom:4px;">
          <h2 style="font-size:14px; letter-spacing:1px; color:#000; margin:0;">${cfg.cocHeader}</h2>
        </div>

        <table style="width:100%; border-collapse:collapse; font-size:11px; margin-bottom:6px;">
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold; width:32%;">PRODUCT CODE ${cfg.shortName}</td><td style="padding:3px 6px; border:1px solid #ccc; font-family:monospace;">${coc.recircleProductCode || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">PRODUCT CODE ${(coc.customerName || "CUSTOMER").toUpperCase()}</td><td style="padding:3px 6px; border:1px solid #ccc; font-family:monospace;">${coc.customerProductCode || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">PRODUCT DESCRIPTION</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.productDescription || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">LOT No</td><td style="padding:3px 6px; border:1px solid #ccc; font-family:monospace;">${coc.lotSealNumber || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">BATCH NUMBER</td><td style="padding:3px 6px; border:1px solid #ccc; font-family:monospace;">${coc.batchNumber || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">DATE OF MFG</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.manufacturingDate || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">USE BY DATE</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.useByDate || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">BARREL NUMBER</td><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">${coc.barrelNumber || "-"}</td></tr>
        </table>

        <h3 style="font-size:12px; margin:4px 0 3px; text-decoration:underline;">PHYSICAL REQUIREMENTS: PER BUNDLE</h3>
        <table style="width:100%; border-collapse:collapse; font-size:11px; margin-bottom:6px;">
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold; width:32%;">CALIBRATION</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.calibration || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">LENGTH</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.length || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">QTY STRANDS</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.qtyStrands || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">STUFFING CAPACITY</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.stuffingCapacity || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">ODOUR</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.odour || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">COLOUR</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.colour || "-"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">PACKING</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.packing || "-"}</td></tr>
        </table>

        <h3 style="font-size:12px; margin:4px 0 3px; text-decoration:underline;">TYPICAL ANALYSIS</h3>
        <p style="font-size:10px; margin:0 0 4px; line-height:1.35; overflow:visible;">Natural ${animalName} casings are simply a thin layer of cleaned ${animalName} intestines that provide a natural casing for the sausage. It&#39;s edible and normally consumed with the sausage.</p>

        <table style="width:100%; border-collapse:collapse; font-size:11px; margin-bottom:4px;">
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold; width:32%;">COUNTRY OF ORIGIN</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.countryOfOrigin || "South Africa"}</td></tr>
          <tr><td style="padding:3px 6px; border:1px solid #ccc; font-weight:bold;">STATUS</td><td style="padding:3px 6px; border:1px solid #ccc;">${coc.status || "Non HALAAL"}</td></tr>
        </table>

        <h3 style="font-size:12px; margin:4px 0 3px; text-decoration:underline;">CLEANING PROCESS</h3>
        <p style="font-size:10px; margin:0 0 4px; line-height:1.35;">${coc.cleaningProcess || "Collect small intestines from Abattoir. Manure stripped by hand. Mucosa is removed, through a series of soaking and feeding through a combination of rollers. Final: Quality control, calibration and measuring processed. Product salted and stored in plastic drums ready for delivery."}</p>

        <h3 style="font-size:12px; margin:4px 0 3px; text-decoration:underline;">HANDLING AND STORAGE CONDITIONS</h3>
        <p style="font-size:10px; margin:0 0 4px; line-height:1.35;">${coc.handlingStorage || "Casings to be handled, transported, packed, selected and dispatched in conformance with Good Manufacturing Practice. Casing supplier to store casings in salt, and at ambient/cool temperature. End user to store casings under refrigerated conditions and use within 10-12 months (Opened/Unopened) of receiving it."}</p>

        <div style="text-align:center; margin-top:10px; font-size:9px; color:#666; border-top:2px solid ${cfg.documentColor}; padding-top:6px;">
          <p style="margin:2px 0;"><strong>${cfg.legalName}</strong> | ${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province} | ${cfg.address.country}</p>
        </div>
      </div>`;
    }).join("");

    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(`<!DOCTYPE html><html><head><title>COCs - ${inv.invoiceNumber}</title><style>@media print{body{-webkit-print-color-adjust:exact;}}</style></head><body style="background:#fff;">${cocPages}<script>(function(){var d=false;function p(){if(!d){d=true;setTimeout(function(){window.print();},300);}}if(document.readyState==='complete')p();else window.onload=p;setTimeout(p,2000);})();<\/script></body></html>`);
    w.document.close();
    w.focus();
  }

  /* ── Print Receipt ── */
  function printReceipt(r: any) {
    const cfg = getCompanyConfig(r.invoiceNumber?.startsWith("RC") ? "recircle" : "sgf");
    const logoUrl = `${window.location.origin}${cfg.logoUrl}`;
    const fmtDate = (d: any) => {
      try { const x = d instanceof Date ? d : new Date(d); if (isNaN(x.getTime())) return "N/A"; const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${x.getDate()} ${m[x.getMonth()]} ${x.getFullYear()}`; } catch { return "N/A"; }
    };
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(`<!DOCTYPE html><html><head><title>Receipt ${r.receiptNumber}</title>
      <style>
        @media print { body { padding: 12px; } }
        body { font-family: Arial, Helvetica, sans-serif; color: #333; max-width: 210mm; margin: 0 auto; font-size: 11px; line-height: 1.4; padding: 20px; }
        .header { text-align: center; border-bottom: 3px solid #D4A843; padding-bottom: 10px; margin-bottom: 16px; }
        .header img { height: 55px; margin-bottom: 4px; }
        .title { font-size: 22px; font-weight: 800; color: #D4A843; letter-spacing: 2px; text-transform: uppercase; margin-top: 6px; }
        .subtitle { font-size: 10px; color: #666; line-height: 1.5; margin-top: 4px; }
        .info-table { width: 100%; font-size: 11px; border-collapse: collapse; margin-bottom: 16px; }
        .info-table td { padding: 4px 0; vertical-align: top; }
        .info-table .label { color: #888; width: 35%; }
        .info-table .value { font-weight: 700; }
        .amount-box { background: #f9f9f9; border: 2px solid #D4A843; border-radius: 6px; padding: 16px; text-align: center; margin: 16px 0; }
        .amount-label { font-size: 10px; color: #888; text-transform: uppercase; letter-spacing: 1px; }
        .amount-value { font-size: 28px; font-weight: 800; color: #D4A843; margin-top: 4px; }
        .signatures { display: flex; gap: 40px; margin-top: 30px; }
        .sig-box { flex: 1; }
        .sig-label { font-size: 10px; color: #888; margin-bottom: 4px; }
        .sig-line { border-bottom: 1px solid #333; height: 30px; }
        .footer { text-align: center; font-size: 9px; color: #999; margin-top: 20px; border-top: 1px solid #ddd; padding-top: 8px; }
        .stamp-area { margin-top: 20px; padding: 15px; border: 2px dashed #D4A843; border-radius: 6px; text-align: center; }
        .stamp-text { font-size: 10px; color: #888; }
      </style></head>
      <body>
        <div class="header">
          <img src="${logoUrl}" onerror="this.style.display='none'" />
          <div class="subtitle">${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province}, ${cfg.address.postalCode} &nbsp;|&nbsp; ${cfg.contact.email} &nbsp;|&nbsp; Tel: ${cfg.contact.phone}<br/>VAT Reg: ${cfg.vatNumber} &nbsp;|&nbsp; Reg No: ${cfg.regNumber}</div>
          <div class="title">Payment Receipt</div>
        </div>

        <table class="info-table">
          <tr><td class="label">Receipt Number</td><td class="value" style="font-size:14px; color:#D4A843;">${r.receiptNumber}</td></tr>
          <tr><td class="label">Date</td><td class="value">${fmtDate(r.paymentDate || r.createdAt)}</td></tr>
          <tr><td class="label">Received From</td><td class="value">${r.customerName || "N/A"}</td></tr>
          <tr><td class="label">Invoice Reference</td><td class="value">${r.invoiceNumber || "N/A"}</td></tr>
          <tr><td class="label">Order Reference</td><td class="value">${r.orderNumber || "N/A"}</td></tr>
          <tr><td class="label">Payment Method</td><td class="value">${(r.paymentMethod || "cash").toUpperCase()}</td></tr>
          ${r.referenceNumber ? `<tr><td class="label">Reference / Cheque #</td><td class="value">${r.referenceNumber}</td></tr>` : ""}
          ${r.notes ? `<tr><td class="label">Notes</td><td class="value" style="font-weight:400;">${r.notes}</td></tr>` : ""}
        </table>

        <div class="amount-box">
          <div class="amount-label">Amount Received</div>
          <div class="amount-value">R ${Number(r.amount || 0).toFixed(2)}</div>
        </div>

        <table class="info-table">
          <tr><td class="label">Total Invoice Amount</td><td>R ${Number(r.totalInvoiceAmount || 0).toFixed(2)}</td></tr>
          <tr><td class="label">Amount Paid Before</td><td>R ${Number(r.amountPaidBefore || 0).toFixed(2)}</td></tr>
          <tr><td class="label" style="color:#c00; font-weight:800;">Balance Remaining</td><td style="color:#c00; font-weight:800;">R ${Number(r.balanceAfter || 0).toFixed(2)}</td></tr>
        </table>

        <div class="stamp-area">
          <div class="stamp-text">OFFICIAL STAMP / AUTHORISED SIGNATURE</div>
          <div style="border-bottom:1px solid #333; height:35px; width:140px; margin:8px auto 0;"></div>
        </div>

        <div class="signatures">
          <div class="sig-box">
            <div class="sig-label">Received By (Signature)</div>
            <div class="sig-line"></div>
          </div>
          <div class="sig-box">
            <div class="sig-label">Date</div>
            <div class="sig-line"></div>
          </div>
        </div>

        <div class="footer">
          This receipt is proof of payment received by Supreme Global Foods.<br/>
          Please retain for your records. Queries: ${getCompanyConfig(invCompany).contact.phone}
        </div>
      </body></html>`);
    w.document.write(`<script>
      (function(){
        var done=false;
        function printIt(){ if(!done){ done=true; setTimeout(function(){ window.print(); }, 200); } }
        if(document.readyState==='complete') printIt();
        else window.onload=printIt;
        setTimeout(printIt, 2000);
      })();
    <\/script>`);
    w.document.close();
  }

  /* ── Credit Note Print ── */
  function printCreditNote(cn: any, inv: any) {
    const cfg = getCompanyConfig(inv?.company);
    const cust = inv?.customer || {};
    const customerLogo = cust?.logoUrl || "";
    const hasCustomerLogo = !!customerLogo;
    const customerLogoSrc = hasCustomerLogo
      ? (customerLogo.startsWith("http") ? customerLogo : `${window.location.origin}${customerLogo.startsWith("/") ? customerLogo : `/${customerLogo}`}`)
      : "";
    const isSample = inv?.orderType === "sample" || (inv?.notes || "").includes("Sample");
    const fmtDate = (d: any) => {
      try { const x = d instanceof Date ? d : new Date(d); if (isNaN(x.getTime())) return "N/A"; const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${x.getDate()} ${m[x.getMonth()]} ${x.getFullYear()}`; } catch { return "N/A"; }
    };

    const page = `
      <div style="padding:30px 40px; max-width:210mm; margin:0 auto; font-family:Arial,sans-serif; color:#000; font-size:12px;">
        ${hasCustomerLogo ? `
        <div style="text-align:center; margin-bottom:8px;">
          <img src="${customerLogoSrc}" style="max-width:100px; max-height:70px; object-fit:contain;" onerror="this.style.display='none'" />
        </div>` : ""}
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:20px;">
          <div>
            <img src="${window.location.origin}${cfg.logoUrl}" style="max-width:100px; max-height:70px; object-fit:contain;" onerror="this.style.display='none'; this.parentElement.innerHTML='<h2 style=\\'color:${cfg.documentColor};margin:0;font-size:18px;letter-spacing:2px;\\'>${cfg.logoText}</h2>'" />
            <p style="margin:4px 0 0; font-size:10px; color:#666;">${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province}<br/>
            Tel: ${cfg.contact.phone} | Email: ${cfg.contact.email}<br/>
            VAT: ${cfg.vatNumber} | Reg: ${cfg.regNumber}</p>
          </div>
          <div style="text-align:right;">
            <h1 style="font-size:22px; color:#C62828; margin:0; letter-spacing:2px;">CREDIT NOTE</h1>
            <p style="font-size:16px; font-weight:800; margin:4px 0; color:#C62828;">${cn.creditNoteNumber}</p>
            <p style="font-size:10px; color:#666; margin:0;">Date: ${fmtDate(cn.createdAt)}</p>
          </div>
        </div>

        <div style="display:flex; justify-content:space-between; margin-bottom:20px; padding:12px; background:#F9F9F9; border-radius:4px;">
          <div>
            <p style="font-size:10px; color:#888; margin:0 0 4px;">CREDIT TO</p>
            <p style="font-weight:800; margin:0 0 2px;">${cust.name || inv.customerName || "Customer"}</p>
            ${cust.contactPerson ? `<p style="margin:0; font-size:10px;">${cust.contactPerson}</p>` : ""}
            <p style="margin:0; font-size:10px;">${cust.physicalAddress || cust.deliveryAddress || ""}</p>
            ${cust.vatNumber ? `<p style="margin:2px 0 0; font-size:10px; color:#666;">VAT: ${cust.vatNumber}</p>` : ""}
          </div>
          <div style="text-align:right;">
            <p style="font-size:10px; color:#888; margin:0 0 4px;">ORIGINAL INVOICE</p>
            <p style="font-weight:800; margin:0; color:#D4A843;">${inv.invoiceNumber || "N/A"}</p>
            ${isSample ? `<p style="margin:0; font-size:10px; color:#C62828;">SAMPLE ORDER — Stock Return Only</p>` : ""}
            <p style="margin:0; font-size:10px; color:#666;">Date: ${fmtDate(inv.invoiceDate)}</p>
          </div>
        </div>

        <div style="margin-bottom:8px;">
          <p style="font-size:10px; color:#888; margin:0 0 4px;">REASON</p>
          <p style="margin:0; font-weight:600;">${cn.reason || "Stock Return"}</p>
        </div>

        <table style="width:100%; border-collapse:collapse; font-size:11px; margin-bottom:16px;">
          <thead>
            <tr style="background:${cfg.documentColor}; color:#fff;">
              <th style="padding:8px; text-align:left; font-size:10px;">PRODUCT DESCRIPTION</th>
              <th style="padding:8px; text-align:right; font-size:10px;">QTY RETURNED</th>
              <th style="padding:8px; text-align:right; font-size:10px;">UNIT PRICE</th>
              <th style="padding:8px; text-align:right; font-size:10px;">CREDIT AMOUNT</th>
            </tr>
          </thead>
          <tbody>
            ${(cn.lineItems || []).map((li: any, idx: number) => `
              <tr style="border-bottom:1px solid #e5e5e5;">
                <td style="padding:8px;">${li.productDescription || "Product"}</td>
                <td style="padding:8px; text-align:right;">${li.returnedQty || 0}</td>
                <td style="padding:8px; text-align:right;">R ${Number(li.unitPrice || 0).toFixed(2)}</td>
                <td style="padding:8px; text-align:right; font-weight:600;">R ${Number(li.creditAmount || 0).toFixed(2)}</td>
              </tr>
            `).join("") || `
              <tr style="border-bottom:1px solid #e5e5e5;">
                <td style="padding:8px;" colspan="3">${cn.reason || "Credit"}</td>
                <td style="padding:8px; text-align:right; font-weight:600;">R ${Number(cn.amount || 0).toFixed(2)}</td>
              </tr>
            `}
          </tbody>
        </table>

        <div style="display:flex; justify-content:flex-end;">
          <div style="width:260px; font-size:11px;">
            ${!isSample ? `
            <div style="display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px solid #e5e5e5;">
              <span style="color:#666;">Subtotal (excl VAT)</span><strong>R ${(Number(cn.amount || 0) / 1.15).toFixed(2)}</strong>
            </div>
            <div style="display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px solid #e5e5e5;">
              <span style="color:#666;">VAT @ 15%</span><strong>R ${(Number(cn.amount || 0) - Number(cn.amount || 0) / 1.15).toFixed(2)}</strong>
            </div>
            ` : ""}
            <div style="display:flex; justify-content:space-between; padding:5px 0; border-bottom:2px solid #C62828;">
              <span style="font-weight:800; font-size:12px;">TOTAL CREDIT</span>
              <strong style="color:#C62828; font-size:13px;">R ${Number(cn.amount || 0).toFixed(2)}</strong>
            </div>
          </div>
        </div>

        <div style="margin-top:20px; padding:10px; background:#FFF5F5; border:1px solid #C62828; border-radius:4px; font-size:10px; color:#C62828;">
          <strong>NOTE:</strong> This credit note ${isSample ? "records the return of sample stock. No monetary value is applicable for sample orders." : "reduces the balance of the original invoice. If the invoice is already paid, the credit will be applied to the customer's account for future use."}
        </div>

        <div style="margin-top:14px; padding:8px 12px; background:#FFEBEE; border:2px solid #C62828; border-radius:3px; color:#C62828; font-size:11px; font-weight:800; text-align:center; letter-spacing:0.3px;">
          NO CASH DEPOSIT ALLOWED INTO OUR BANK ACCOUNT - BANKING FEE WILL BE CHARGED ON THE NEXT INVOICE FOR CUSTOMER ACCOUNT TO BE SETTLED
        </div>
        <div style="margin-top:16px; text-align:center; font-size:9px; color:#999; border-top:1px solid #ddd; padding-top:8px; line-height:1.5;">
          <strong>${cfg.legalName}</strong> | ${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province} | ${cfg.address.country}<br/>
          Banking: ${cfg.banking.bankName} | Acc: ${cfg.banking.accountName} | ${cfg.banking.accountNumber} | Branch: ${cfg.banking.branchCode}<br/>
          E&nbsp;&amp;&nbsp;OE. This is a system-generated credit note.
        </div>
      </div>
    `;

    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(`<!DOCTYPE html><html><head><title>Credit Note ${cn.creditNoteNumber}</title><style>@media print{body{-webkit-print-color-adjust:exact;}}</style></head><body style="background:#fff;">${page}<script>(function(){var d=false;function p(){if(!d){d=true;setTimeout(function(){window.print();},300);}}if(document.readyState==='complete')p();else window.onload=p;setTimeout(p,2000);})();<\/script></body></html>`);
    w.document.close();
  }

  /* ── Statement Print ── */
  async function printStmt() {
    // Fetch FRESH invoice data — bypass stale closure variable
    const freshInvoices = await utils.invoice.list.fetch();
    const cust = (customers || []).find((c: any) => c.id == stmtCust);
    if (!cust) { alert("Please select a customer."); return; }
    let invCompany: CompanyKey = cust?.company || "sgf";
    // If no company on main customer record, check corporate customer list
    if (!cust?.company) {
      const corpCust = (corporateCustomers || []).find((c: any) => c.id == cust.id);
      if (corpCust?.company) invCompany = corpCust.company;
    }
    const cfg = getCompanyConfig(invCompany);
    const logoUrl = `${window.location.origin}${cfg.logoUrl || "/sgf-logo.png"}`;
    const fmtDate = (d: any) => {
      try { const x = d instanceof Date ? d : new Date(d); if (isNaN(x.getTime())) return "N/A"; const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${x.getDate()} ${m[x.getMonth()]} ${x.getFullYear()}`; } catch { return "N/A"; }
    };

    // Build invoice list — same matching as the invoice list search
    const custCode = cust.customerCode;
    let list = (freshInvoices || []).filter((i: any) => {
      if (i.customerId == stmtCust) return true;
      if (i.customer && i.customer.name === cust.name) return true;
      if (i.customerCode === custCode) return true;
      if (i.customer && i.customer.customerCode === custCode) return true;
      return false;
    });
    // Exclude cancelled orders/invoices and drafts from statements
    list = list.filter((i: any) => {
      const status = (i.status || "").toLowerCase();
      return status !== "cancelled" && status !== "draft";
    });
    if (stmtFrom) list = list.filter((i: any) => new Date(i.invoiceDate || i.createdAt) >= new Date(stmtFrom));
    if (stmtTo) list = list.filter((i: any) => new Date(i.invoiceDate || i.createdAt) <= new Date(stmtTo + "T23:59:59"));
    list = list.sort((a: any, b: any) => new Date(a.invoiceDate || a.createdAt).getTime() - new Date(b.invoiceDate || b.createdAt).getTime());

    let runningBal = 0;
    const lines = list.map((inv: any) => {
      const debit = Number(inv.total || 0);
      const credit = Number(inv.amountPaid || 0);
      runningBal += debit - credit;
      return { date: inv.invoiceDate || inv.createdAt, invoiceNumber: inv.invoiceNumber, orderNumber: inv.orderNumber || "", description: inv.notes || "Invoice", paymentTerms: inv.paymentTerms || "cod", debit, credit, balance: runningBal };
    });

    const totalDebit = list.reduce((s: number, i: any) => s + Number(i.total || 0), 0);
    const totalCredit = list.reduce((s: number, i: any) => s + Number(i.amountPaid || 0), 0);
    const closingBal = totalDebit - totalCredit;

    // Aging buckets
    const now = new Date();
    const aging = { current: 0, days30: 0, days60: 0, days90: 0, days90plus: 0 };
    for (const inv of list) {
      const bal = Number(inv.balanceDue || inv.total || 0) - Number(inv.amountPaid || 0);
      if (bal <= 0) continue;
      const invDate = new Date(inv.invoiceDate || inv.createdAt);
      const daysDiff = Math.floor((now.getTime() - invDate.getTime()) / 86400000);
      if (daysDiff <= 30) aging.current += bal;
      else if (daysDiff <= 60) aging.days30 += bal;
      else if (daysDiff <= 90) aging.days60 += bal;
      else if (daysDiff <= 120) aging.days90 += bal;
      else aging.days90plus += bal;
    }

    const fromStr = stmtFrom ? fmtDate(stmtFrom) : "All time";
    const toStr = stmtTo ? fmtDate(stmtTo) : fmtDate(new Date());

    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(`<!DOCTYPE html><html><head><title>Statement - ${cust.name}</title>
      <style>
        @media print { body { padding: 0 12px; } }
        body { font-family: Arial, Helvetica, sans-serif; color: #333; max-width: 210mm; margin: 0 auto; font-size: 11px; line-height: 1.4; padding: 20px; }
        .header { text-align: center; border-bottom: 3px solid #D4A843; padding-bottom: 10px; margin-bottom: 16px; }
        .header img { height: 50px; margin-bottom: 6px; }
        .header h1 { font-size: 20px; font-weight: 800; color: #D4A843; margin: 6px 0; letter-spacing: 1px; text-transform: uppercase; }
        .info-grid { display: flex; justify-content: space-between; margin-bottom: 16px; font-size: 11px; }
        .info-block .label { font-size: 10px; color: #888; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 2px; }
        .info-block .value { font-weight: 700; font-size: 13px; color: #222; }
        table.ledger { width: 100%; border-collapse: collapse; font-size: 10.5px; }
        table.ledger thead th { background: #D4A843; color: #fff; padding: 7px 8px; text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; }
        table.ledger tbody td { padding: 6px 8px; border-bottom: 1px solid #e5e5e5; vertical-align: top; }
        table.ledger .num { text-align: right; }
        table.ledger .bal-positive { color: #c00; font-weight: 700; }
        .summary { margin-top: 12px; display: flex; justify-content: flex-end; }
        .summary-box { width: 260px; font-size: 11px; }
        .summary-box .row { display: flex; justify-content: space-between; padding: 4px 0; border-bottom: 1px solid #e5e5e5; }
        .summary-box .total { font-weight: 800; font-size: 13px; border-top: 2px solid #D4A843; border-bottom: 2px solid #D4A843; padding: 6px 0; margin-top: 2px; }
        .footer { text-align: center; font-size: 9px; color: #999; margin-top: 20px; border-top: 1px solid #ddd; padding-top: 8px; }
        .overdue-note { background: #FFF5F5; border: 1px solid #EF4444; color: #EF4444; padding: 6px; border-radius: 3px; font-size: 10px; font-weight: 700; text-align: center; margin-top: 12px; }
      </style></head>
      <body>
        <div class="header">
          <img src="${logoUrl}" onerror="this.style.display='none'" />
          <h1>Statement of Account</h1>
          <div style="font-size:10px; color:#666;">Period: ${fromStr} &nbsp;to&nbsp; ${toStr} &nbsp;|&nbsp; Generated: ${fmtDate(new Date())}</div>
        </div>
        <div class="info-grid">
          <div class="info-block">
            <div class="label">Customer</div>
            <div class="value">${cust.name}</div>
            <div>${cust.contactPerson || ""}</div>
            <div>${cust.physicalAddress || cust.deliveryAddress || ""}${cust.city ? `, ${cust.city}` : ""}</div>
            <div>Tel: ${cust.phone || "N/A"}</div>
            ${cust.email ? `<div>${cust.email}</div>` : ""}
          </div>
          <div class="info-block" style="text-align:right;">
            <div class="label">Account Summary</div>
            <div style="margin-top:4px;">Code: <strong>${cust.customerCode || "N/A"}</strong></div>
            <div>Total Debit: <strong>R ${totalDebit.toFixed(2)}</strong></div>
            <div>Total Credit: <strong>R ${totalCredit.toFixed(2)}</strong></div>
            ${closingBal > 0 ? `<div style="color:#c00; font-weight:800; font-size:13px; margin-top:4px;">BALANCE DUE: R ${closingBal.toFixed(2)}</div>` : `<div style="color:#2E7D32; font-weight:800; font-size:13px; margin-top:4px;">ACCOUNT SETTLED</div>`}
          </div>
        </div>
        <table class="ledger">
          <thead><tr>
            <th style="width:12%">Date</th>
            <th style="width:18%">Invoice #</th>
            <th style="width:18%">Order #</th>
            <th>Description</th>
            <th style="width:12%" class="num">Debit (R)</th>
            <th style="width:12%" class="num">Credit (R)</th>
            <th style="width:12%" class="num">Balance (R)</th>
          </tr></thead>
          <tbody>
            ${lines.length === 0 ? `<tr><td colspan="7" style="text-align:center; color:#999; padding:16px;">No invoices for the selected period.</td></tr>` : ""}
            ${lines.map((line: any) => `
              <tr>
                <td>${fmtDate(line.date)}</td>
                <td><strong>${line.invoiceNumber}</strong></td>
                <td>${line.orderNumber || ""}</td>
                <td>${line.description || "Invoice"} <span style="color:#888;">(${(line.paymentTerms || "cod").replace("_"," ")})</span></td>
                <td class="num">${line.debit > 0 ? line.debit.toFixed(2) : "-"}</td>
                <td class="num" style="color:#2E7D32;">${line.credit > 0 ? line.credit.toFixed(2) : "-"}</td>
                <td class="num ${line.balance > 0 ? 'bal-positive' : ''}">${line.balance.toFixed(2)}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
        <div class="summary">
          <div class="summary-box">
            <div class="row"><span style="color:#666;">Subtotal Debit</span><strong>R ${totalDebit.toFixed(2)}</strong></div>
            <div class="row"><span style="color:#666;">Subtotal Credit</span><strong>R ${totalCredit.toFixed(2)}</strong></div>
            <div class="total" style="${closingBal > 0 ? 'color:#c00;' : 'color:#2E7D32;'}">
              <span>${closingBal > 0 ? "CLOSING BALANCE DUE" : "ACCOUNT BALANCE"}</span>
              <strong>R ${Math.abs(closingBal).toFixed(2)}</strong>
            </div>
          </div>
        </div>
        <!-- Aging Summary -->
        <div style="margin-top:16px; border:1px solid #D4A843; border-radius:6px; overflow:hidden;">
          <div style="background:#D4A843; color:#fff; padding:6px 10px; font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px;">Outstanding Balance Aging</div>
          <table style="width:100%; border-collapse:collapse; font-size:10.5px;">
            <thead><tr style="background:#f9f9f9;">
              <th style="padding:6px 8px; text-align:left; border-bottom:1px solid #e5e5e5;">Current (0-30d)</th>
              <th style="padding:6px 8px; text-align:right; border-bottom:1px solid #e5e5e5;">30 Days</th>
              <th style="padding:6px 8px; text-align:right; border-bottom:1px solid #e5e5e5;">60 Days</th>
              <th style="padding:6px 8px; text-align:right; border-bottom:1px solid #e5e5e5;">90 Days</th>
              <th style="padding:6px 8px; text-align:right; border-bottom:1px solid #e5e5e5; color:#c00;">90+ Days</th>
              <th style="padding:6px 8px; text-align:right; border-bottom:1px solid #e5e5e5; background:#D4A843; color:#fff;">Total Outstanding</th>
            </tr></thead>
            <tbody><tr>
              <td style="padding:6px 8px; border-bottom:1px solid #e5e5e5;"><strong>R ${aging.current.toFixed(2)}</strong></td>
              <td style="padding:6px 8px; text-align:right; border-bottom:1px solid #e5e5e5;">R ${aging.days30.toFixed(2)}</td>
              <td style="padding:6px 8px; text-align:right; border-bottom:1px solid #e5e5e5;">R ${aging.days60.toFixed(2)}</td>
              <td style="padding:6px 8px; text-align:right; border-bottom:1px solid #e5e5e5;">R ${aging.days90.toFixed(2)}</td>
              <td style="padding:6px 8px; text-align:right; border-bottom:1px solid #e5e5e5; color:#c00; font-weight:700;">R ${aging.days90plus.toFixed(2)}</td>
              <td style="padding:6px 8px; text-align:right; border-bottom:1px solid #e5e5e5; font-weight:800; background:#FFF9E6;">R ${(aging.current + aging.days30 + aging.days60 + aging.days90 + aging.days90plus).toFixed(2)}</td>
            </tr></tbody>
          </table>
        </div>

        ${closingBal > 0 ? `<div class="overdue-note">Please arrange payment within your agreed terms. Outstanding balance must be settled to avoid account hold.</div>` : ""}
        <div style="margin:14px 0; padding:8px 12px; background:#FFEBEE; border:2px solid #C62828; border-radius:3px; color:#C62828; font-size:11px; font-weight:800; text-align:center; letter-spacing:0.3px;">
          NO CASH DEPOSIT ALLOWED INTO OUR BANK ACCOUNT - BANKING FEE WILL BE CHARGED ON THE NEXT INVOICE FOR CUSTOMER ACCOUNT TO BE SETTLED
        </div>
        <div class="footer">
          ${cfg.legalName} &nbsp;|&nbsp; ${cfg.address.street}, ${cfg.address.city}, ${cfg.address.province}, ${cfg.address.postalCode} &nbsp;|&nbsp; ${cfg.contact.phone}<br/>
          Banking: ${cfg.banking.bankName} | Acc: ${cfg.banking.accountNumber} | Branch: ${cfg.banking.branchCode} | Quote customer code with payment
        </div>
      <script>
        (function(){
          var done=false;
          function printIt(){ if(!done){ done=true; setTimeout(function(){ window.print(); }, 200); } }
          if(document.readyState==='complete') printIt();
          else window.onload=printIt;
          setTimeout(printIt, 2000);
        })();
      <\/script></body></html>`);
    w.document.close();
  }

  /* ─── Email invoice via mailto ─── */
  function sendEmail(inv: any) {
    // Corporate customers are source-of-truth for corporate data — try them FIRST.
    // The customers array may have an incomplete mirrored copy that shadows the full record.
    const liveById = (corporateCustomers || []).find((c: any) => c.id == inv.customerId) || (customers || []).find((c: any) => c.id == inv.customerId);
    const liveByName = !liveById && (inv.customerName || inv.customer?.name) ? (corporateCustomers || []).find((c: any) => c.name == (inv.customerName || inv.customer?.name)) || (customers || []).find((c: any) => c.name == (inv.customerName || inv.customer?.name)) : null;
    const cust = liveById || liveByName || inv.customer || {};
    if (!cust?.email) { alert("Customer has no email address."); return; }
    const subject = encodeURIComponent(`Tax Invoice ${inv.invoiceNumber} - ${cust.name || ""}`);
    const body = encodeURIComponent(
      `Dear ${cust.name || "Valued Customer"},\n\n` +
      `Please find attached your Tax Invoice ${inv.invoiceNumber} for order ${inv.orderNumber || ""}.\n\n` +
      `Invoice Date: ${new Date(inv.invoiceDate || inv.createdAt).toLocaleDateString("en-ZA")}\n` +
      `Total Amount: R ${Number(inv.total || 0).toFixed(2)}\n` +
      `Payment Terms: ${(inv.paymentTerms || "cod").replace("_", " ").toUpperCase()}\n\n` +
      `Banking Details:\n${banking.bankName} | Acc: ${banking.accountNumber} | Branch: ${banking.branchCode}\n` +
      `Please quote your invoice number with payment.\n\n` +
      `PLEASE NOTE: NO EXCHANGES OR RETURNS AFTER 7 DAYS FROM INVOICE DATE.\n\n` +
      `Kind regards,\nSupreme Global Foods Team\nTel: ${getCompanyConfig((inv.company || "sgf") as CompanyKey).contact.phone}`
    );
    window.location.href = `mailto:${cust.email}?subject=${subject}&body=${body}`;
  }

  /* ─── Render ─── */
  return (
    <div className="space-y-6">

      {/* ═══════ HEADER ═══════ */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem,3vw,2.5rem)", letterSpacing: "-0.03em" }}>Invoices</h1>
          <p className="text-[#8A8B8C] font-body text-sm mt-1">
            Outstanding: R {(stats?.outstanding || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} &middot; {stats?.total || 0} invoices
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={exportToExcel} className="btn-secondary text-xs flex items-center gap-1.5" title="Export filtered invoices to Excel">
            <Download className="w-3.5 h-3.5" /> Export to Excel
          </button>
          <button onClick={() => { setShowStmt(true); setStmtCust(0); setStmtFrom("2020-01-01"); setStmtTo(new Date().toISOString().slice(0, 10)); }} className="btn-secondary text-xs">
            <FileText className="w-3.5 h-3.5" /> Print Statement
          </button>
        </div>
      </div>

      {/* ═══════ STATS CARDS (clickable filters) ═══════ */}
      <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-3">
        {[
          { key: "all", label: "ALL", v: stats?.total || 0, c: "#8A8B8C" },
          { key: "draft", label: "DRAFT", v: stats?.draft || 0, c: "#8B5CF6" },
          { key: "sent", label: "SENT", v: stats?.sent || 0, c: "#3B82F6" },
          { key: "partially_paid", label: "PARTIAL", v: stats?.partiallyPaid || 0, c: "#F59E0B" },
          { key: "paid", label: "PAID", v: stats?.paid || 0, c: "#4ADE80" },
          { key: "overdue", label: "OVERDUE", v: stats?.overdue || 0, c: "#EF4444" },
          { key: "cancelled", label: "CANCELLED", v: stats?.cancelled || 0, c: "#6B7280" },
        ].map((s) => (
          <button
            key={s.key}
            onClick={() => setStatusFilter(s.key)}
            className="card-surface p-3 text-center cursor-pointer transition-all hover:brightness-110"
            style={{ border: statusFilter === s.key ? `2px solid ${s.c}` : "1px solid #222324" }}
          >
            <div className="label-text mb-1">{s.label}</div>
            <div className="stat-number" style={{ fontSize: "1.5rem", color: s.c }}>{s.v}</div>
          </button>
        ))}
      </div>

      {/* ═══════ SEARCH + SOURCE FILTER + SORT ═══════ */}
      <div className="card-surface p-4">
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="flex-1 relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#8A8B8C]" />
            <input
              type="text" value={search} onChange={(e) => setSearch(e.target.value)}
              placeholder="Search invoice number, customer name, order number..."
              className="input-field w-full pl-10"
            />
          </div>
          <div className="flex gap-2 flex-wrap">
            {/* Company filter */}
            <select
              value={companyFilter}
              onChange={(e) => setCompanyFilter(e.target.value as any)}
              className="input-field text-sm py-2 px-3"
              style={{ minWidth: "120px" }}
            >
              <option value="all">All Companies</option>
              <option value="sgf">Supreme Global Foods</option>
              <option value="recircle">Recircle SA</option>
            </select>
            {/* Source filter */}
            <select
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
              className="input-field text-sm py-2 px-3"
              style={{ minWidth: "120px" }}
            >
              <option value="all">All Sources</option>
              <option value="system">System Only</option>
              <option value="sage">Sage Import</option>
            </select>
            {/* Sort by */}
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              className="input-field text-sm py-2 px-3"
              style={{ minWidth: "110px" }}
            >
              <option value="date">Sort by Date</option>
              <option value="number">Sort by Number</option>
            </select>
          </div>
        </div>
        {/* Sage count indicator */}
        {(invoices || []).filter((i: any) => i.source === "sage").length > 0 && (
          <div className="mt-3 flex items-center gap-2 text-xs">
            <span className="px-2 py-0.5 rounded-full" style={{ backgroundColor: "rgba(99,102,241,0.15)", color: "#818CF8", border: "1px solid rgba(99,102,241,0.3)" }}>
              Sage Import
            </span>
            <span className="text-[#8A8B8C]">
              {(invoices || []).filter((i: any) => i.source === "sage").length} historical invoice(s) loaded
              {sourceFilter !== "all" && (
                <button onClick={() => setSourceFilter("all")} className="ml-2 underline text-[#D4A843] hover:text-white">Show all</button>
              )}
            </span>
          </div>
        )}
      </div>

      {/* ═══════ INVOICE TABLE ═══════ */}
      <div className="card-surface overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr style={{ backgroundColor: "#131415", borderBottom: "1px solid #222324" }}>
                <th className="text-left p-3 label-text" style={{ width: "18%" }}>Invoice #</th>
                <th className="text-left p-3 label-text">Customer</th>
                <th className="text-left p-3 label-text">Order #</th>
                <th className="text-left p-3 label-text">Date</th>
                <th className="text-right p-3 label-text">Amount</th>
                <th className="text-right p-3 label-text">Balance</th>
                <th className="text-center p-3 label-text">Status</th>
                <th className="text-right p-3 label-text">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 && (
                <tr><td colSpan={8} className="text-center py-8 text-[#8A8B8C] font-body">No invoices found.</td></tr>
              )}
              {(() => {
                // Pre-group receipts by invoiceId ONCE — avoids O(n²) filter
                // inside the row render loop (was filtering allReceipts per row)
                const receiptsByInvoice: Record<string, any[]> = {};
                for (const r of (allReceipts || [])) {
                  const key = String(r?.invoiceId);
                  if (!receiptsByInvoice[key]) receiptsByInvoice[key] = [];
                  receiptsByInvoice[key].push(r);
                }
                // Pagination: only render first 200 invoices for speed
                const PAGE_SIZE = 200;
                const visible = filtered.slice(0, PAGE_SIZE);
                const remaining = filtered.length - visible.length;
                return (<>
                {remaining > 0 && (
                  <div style={{ padding: "12px 16px", color: "#888", fontSize: 13, borderBottom: "1px solid #222" }}>
                    Showing {visible.length} of {filtered.length} invoices — use search or filters to narrow results
                  </div>
                )}
                {visible.map((inv: any) => {
                const isExp = expanded === inv.id;
                const tot = Number(inv.total || 0);
                const isSample = inv.orderType === "sample" || (inv.notes || "").includes("Sample");
                const displayTot = isSample ? 0 : tot;
                const paid = Number(inv.amountPaid || 0);
                const bal = typeof inv.balanceDue === "number" ? inv.balanceDue : (tot - paid);
                const displayBal = isSample ? 0 : bal;
                // Use pre-grouped receipts (loose equality — Firebase may convert IDs to strings)
                const invReceipts = receiptsByInvoice[String(inv.id)] || [];
                return (
                  <>
                    <tr
                      key={inv.id}
                      className="cursor-pointer transition-colors hover:bg-[#131415]"
                      style={{ borderBottom: "1px solid #18191A" }}
                      onClick={() => setExpanded(isExp ? null : inv.id)}
                    >
                      <td className="p-3 font-display font-semibold text-sm text-[#D4A843]">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {inv.invoiceNumber}
                          {(() => {
                            const icfg = getCompanyConfig(inv.company);
                            return <span className="px-1.5 py-0.5 rounded text-[10px] font-medium" style={{ backgroundColor: icfg.documentColor + "22", color: icfg.documentColor }}>{icfg.shortName}</span>;
                          })()}
                          {inv.source === "sage" && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-medium" style={{ backgroundColor: "rgba(99,102,241,0.15)", color: "#818CF8", border: "1px solid rgba(99,102,241,0.3)" }}>SAGE</span>
                          )}
                          {isSample && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-medium" style={{ backgroundColor: "rgba(59,130,246,0.15)", color: "#3B82F6", border: "1px solid rgba(59,130,246,0.3)" }}>SAMPLE</span>
                          )}
                          {(inv.items || []).length > 0 && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-medium" style={{ backgroundColor: "rgba(74,222,128,0.1)", color: "#4ADE80" }}>{inv.items.length} item{(inv.items || []).length !== 1 ? "s" : ""}</span>
                          )}
                        </div>
                      </td>
                      <td className="p-3 text-sm text-[#E8E8E9] font-body">{getLiveCustomerName(inv)}</td>
                      <td className="p-3 text-xs text-[#8A8B8C] font-mono-data">{inv.poNumber || inv.orderNumber || "-"}</td>
                      <td className="p-3 text-xs text-[#8A8B8C]">{new Date(inv.invoiceDate || inv.createdAt).toLocaleDateString("en-ZA")}</td>
                      <td className="p-3 text-right text-sm text-white font-display">R {displayTot.toFixed(2)}</td>
                      <td className="p-3 text-right text-sm font-display" style={{ color: displayBal > 0 ? "#EF4444" : displayBal < 0 ? "#3B82F6" : "#4ADE80" }}>
                        {displayBal < 0 ? `Credit R ${Math.abs(displayBal).toFixed(2)}` : `R ${displayBal.toFixed(2)}`}
                      </td>
                      <td className="p-3 text-center">{badge(inv.status)}</td>
                      <td className="p-3 text-right">
                        <div className="flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                          {/* Activate draft invoice */}
                          {isAdmin && inv.status === "draft" && (
                            <button
                              onClick={() => { if (confirm(`Activate invoice ${inv.invoiceNumber}? This will change status from Draft to Sent and allow payment recording.`)) activateInvoice.mutate({ id: inv.id, status: "sent" }); }}
                              className="p-1.5 rounded hover:bg-[#222324]"
                              title="Activate Invoice"
                              style={{ color: "#F59E0B" }}
                            >
                              <Zap className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {isAdmin && inv.status === "draft" && String(inv.orderNumber || "").startsWith("QTE-") && (
                            <button
                              onClick={() => { if (confirm(`Delete draft invoice ${inv.invoiceNumber}? This invoice was auto-generated for a quote and should not exist.`)) deleteInvoice.mutate(inv.id); }}
                              className="p-1.5 rounded hover:bg-[#222324]"
                              title="Delete Draft Invoice"
                              style={{ color: "#EF4444" }}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {isSuperAdmin && (
                            <button
                              onClick={() => { if (confirm(`SUPER ADMIN ONLY\n\nDelete invoice ${inv.invoiceNumber} permanently?\n\nThis action cannot be undone and will remove the invoice from the system entirely.`)) deleteInvoice.mutate(inv.id); }}
                              className="p-1.5 rounded hover:bg-[#222324]"
                              title="Super Admin: Delete Invoice"
                              style={{ color: "#EF4444" }}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button onClick={() => printDoc(inv)} className="p-1.5 rounded hover:bg-[#222324]" title="Print Invoice & Delivery Note"><Printer className="w-3.5 h-3.5 text-[#8A8B8C]" /></button>
                          {isAdmin && (
                            <button onClick={() => { setEditInvId(inv.id); setEditInvNumber(inv.invoiceNumber); setEditInvCustomerId(inv.customerId || 0); setEditInvDate(inv.invoiceDate ? inv.invoiceDate.slice(0, 10) : ""); setEditInvTotal(String(inv.total || 0)); setEditInvPaid(String(inv.amountPaid || 0)); setEditInvNotes(inv.notes || ""); setEditInvStatus(inv.status || "sent"); setEditInvPaymentTerms(inv.paymentTerms || "cod"); setEditInvVatRate(inv.vatRate !== undefined ? inv.vatRate : 0.15); setShowEditInv(true); }} className="p-1.5 rounded hover:bg-[#222324]" title="Edit Invoice"><Pencil className="w-3.5 h-3.5 text-[#D4A843]" /></button>
                          )}
                          {isAdmin && !isSample && bal > 0 && inv.status !== "cancelled" && (
                            <button onClick={() => openPay(inv)} className="p-1.5 rounded hover:bg-[#222324]" title="Record Payment"><DollarSign className="w-3.5 h-3.5 text-[#4ADE80]" /></button>
                          )}
                          {isAdmin && !isSample && inv.status !== "draft" && inv.status !== "cancelled" && (
                            <button onClick={() => openCreditNote(inv)} className="p-1.5 rounded hover:bg-[#222324]" title="Credit Note"><RotateCcw className="w-3.5 h-3.5 text-[#F59E0B]" /></button>
                          )}
                          {isAdmin && !isSample && inv.status !== "draft" && inv.status !== "cancelled" && (
                            <button onClick={() => sendEmail(inv)} className="p-1.5 rounded hover:bg-[#222324]" title="Email Invoice"><Mail className="w-3.5 h-3.5 text-[#3B82F6]" /></button>
                          )}
                        </div>
                      </td>
                    </tr>

                    {/* Expanded detail row */}
                    {isExp && (
                      <tr><td colSpan={8} className="p-0">
                        <div className="p-5" style={{ backgroundColor: "#0A0A0B" }}>

                          {/* 7-day returns notice */}
                          <div className="flex items-center gap-2 p-2.5 rounded-lg text-xs font-bold mb-4" style={{ backgroundColor: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.3)", color: "#EF4444" }}>
                            <AlertCircle className="w-4 h-4 shrink-0" />
                            PLEASE NOTE: NO EXCHANGES OR RETURNS AFTER 7 DAYS FROM INVOICE DATE
                          </div>

                          {/* Items table */}
                          {(inv.items || []).length > 0 && (
                            <div className="mb-4">
                              <div className="label-text mb-2 flex items-center gap-2">
                                {inv.source === "sage" ? (
                                  <>
                                    <Database className="w-3.5 h-3.5 text-[#818CF8]" /> Sage Order Details — {(inv.items || []).length} line item{(inv.items || []).length !== 1 ? "s" : ""}
                                  </>
                                ) : (
                                  <>Invoice Items</>
                                )}
                              </div>
                              <table className="w-full text-xs">
                                <thead>
                                  <tr style={{ borderBottom: "1px solid #222324" }}>
                                    <th className="text-left p-2 label-text">#</th>
                                    <th className="text-left p-2 label-text">Description</th>
                                    <th className="text-right p-2 label-text">Qty</th>
                                    <th className="text-right p-2 label-text">Unit Price</th>
                                    <th className="text-right p-2 label-text">Line Total</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {(() => {
                                    // Use loose equality (==) — Firebase may convert number IDs to strings
                                    const invCNs = (allCreditNotes || []).filter((cn: any) => cn.invoiceId == inv.id && !cn.voided);
                                    return inv.items.map((it: any, idx: number) => {
                                      // Check if this line item has been credited
                                      // DEDUPLICATE by creditNoteId — prevents "CREDITED: 5" when only 1 qty was returned
                                      // (old bug created duplicate creditedLines entries)
                                      const seenCNIds = new Set();
                                      const credited = (inv.creditedLines || []).filter((cl: any) => {
                                        if (seenCNIds.has(cl.creditNoteId)) return false;
                                        const matches = cl.productDescription === (it.productName || it.description) || cl.productDescription?.includes(it.productName || it.description);
                                        if (matches) seenCNIds.add(cl.creditNoteId);
                                        return matches;
                                      });
                                      const totalCreditedQty = credited.reduce((sum: number, cl: any) => sum + (cl.returnedQty || 0), 0);
                                      const isFullyCredited = totalCreditedQty >= (it.quantity || 0);
                                      return (
                                        <tr key={idx} style={{ borderBottom: "1px solid #18191A", opacity: isFullyCredited ? 0.5 : 1 }}>
                                          <td className="p-2 text-[#888]">{idx + 1}</td>
                                          <td className="p-2 text-[#E8E8E9]">
                                            {it.description || it.productName || "Item"}
                                            {totalCreditedQty > 0 && (
                                              <span className="ml-2 px-1.5 py-0.5 rounded text-[9px] font-medium" style={{ backgroundColor: "rgba(245,158,11,0.15)", color: "#F59E0B" }}>
                                                CREDITED: {totalCreditedQty} {isFullyCredited ? "(FULL)" : ""}
                                              </span>
                                            )}
                                          </td>
                                          <td className="p-2 text-right text-white">{it.quantity || 0}</td>
                                          <td className="p-2 text-right text-[#8A8B8C]">R {Number(it.unitPrice || 0).toFixed(2)}</td>
                                          <td className="p-2 text-right text-[#D4A843] font-medium">R {Number(it.lineTotal || 0).toFixed(2)}</td>
                                        </tr>
                                      );
                                    });
                                  })()}
                                </tbody>
                              </table>
                            </div>
                          )}

                          {/* Totals */}
                          <div className="flex justify-end mb-4">
                            <div className="text-right space-y-1 text-xs" style={{ width: 220 }}>
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">Subtotal (excl VAT):</span><span>R {isSample ? "0.00" : Number(inv.subtotal || 0).toFixed(2)}</span></div>
                              <div className="flex justify-between"><span className="text-[#8A8B8C]">{inv.vatRate === 0 ? "VAT Exempt @ 0%" : `VAT ${(inv.vatRate !== undefined ? inv.vatRate * 100 : 15).toFixed(0)}%`}:</span><span>R {isSample ? "0.00" : Number(inv.vatAmount || 0).toFixed(2)}</span></div>
                              <div className="flex justify-between pt-1" style={{ borderTop: "1px solid #D4A843" }}>
                                <span className="text-[#D4A843] font-semibold">Total:</span><span className="text-[#D4A843] font-bold">R {displayTot.toFixed(2)}</span>
                              </div>
                              {paid > 0 && !isSample && <div className="flex justify-between"><span className="text-[#8A8B8C]">Paid:</span><span className="text-[#4ADE80]">R {paid.toFixed(2)}</span></div>}
                              {(() => {
                                const allocCredits = (inv.creditAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
                                const lineCredits = (inv.creditedLines || []).reduce((sum: number, cl: any) => sum + (cl.creditAmount || 0), 0);
                                const creditsApplied = allocCredits + lineCredits;
                                return creditsApplied > 0 && !isSample ? (
                                  <div className="flex justify-between">
                                    <span className="text-[#8A8B8C]">Credits Applied:</span>
                                    <span className="text-[#F59E0B]">R {creditsApplied.toFixed(2)}</span>
                                  </div>
                                ) : null;
                              })()}
                              {(() => {
                                const opAllocs = (inv.overpaymentAllocations || []).reduce((sum: number, a: any) => sum + (a.amount || 0), 0);
                                return opAllocs > 0 && !isSample ? (
                                  <div className="flex justify-between">
                                    <span className="text-[#8A8B8C]">Overpayment Credits Applied:</span>
                                    <span className="text-[#3B82F6]">R {opAllocs.toFixed(2)}</span>
                                  </div>
                                ) : null;
                              })()}
                              {displayBal > 0 && (
                                <div className="flex justify-between pt-1" style={{ borderTop: "1px solid #EF4444" }}>
                                  <span className="text-[#EF4444] font-bold">Balance Due:</span><span className="text-[#EF4444] font-bold">R {displayBal.toFixed(2)}</span>
                                </div>
                              )}
                              {displayBal < 0 && (
                                <div className="flex justify-between pt-1" style={{ borderTop: "1px solid #3B82F6" }}>
                                  <span className="text-[#3B82F6] font-bold">Customer Credit:</span><span className="text-[#3B82F6] font-bold">R {Math.abs(displayBal).toFixed(2)}</span>
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Payment History */}
                          {inv.payments && inv.payments.length > 0 && (
                            <div className="mb-4">
                              <div className="label-text mb-2 flex items-center gap-2">
                                <DollarSign className="w-3.5 h-3.5" /> Payment History
                              </div>
                              <div className="space-y-1">
                                {inv.payments.map((p: any) => (
                                  <div key={p.id} className="flex items-center justify-between p-2.5 rounded-lg text-xs" style={{ backgroundColor: "#18191A" }}>
                                    <div className="flex items-center gap-3 flex-wrap">
                                      <CheckCircle className="w-3.5 h-3.5 text-[#4ADE80] shrink-0" />
                                      <span className="text-[#4ADE80] font-semibold">R {Number(p.amount || 0).toFixed(2)}</span>
                                      <span className="text-[#8A8B8C] px-1.5 py-0.5 rounded" style={{ backgroundColor: "#0A0A0B" }}>{(p.paymentMethod || "cash").toUpperCase()}</span>
                                      {p.referenceNumber && <span className="text-[#8A8B8C]">Ref: {p.referenceNumber}</span>}
                                      <span className="text-[#8A8B8C]">{new Date(p.paymentDate || p.createdAt).toLocaleDateString("en-ZA")}</span>
                                      {p.notes && <span className="text-[#8A8B8C] italic">{p.notes}</span>}
                                    </div>
                                    {isAdmin && (
                                      <div className="flex gap-1">
                                        <button onClick={() => openEditPay(inv.id, inv.invoiceNumber, inv.customerName || inv.customer?.name, p)} className="p-1.5 rounded hover:bg-[#222324]" title="Edit"><Pencil className="w-3 h-3 text-[#D4A843]" /></button>
                                        <button onClick={() => { if (confirm("Delete this payment?")) delPay.mutate({ invoiceId: inv.id, paymentId: p.id }); }} className="p-1.5 rounded hover:bg-[#222324]" title="Delete"><Trash2 className="w-3 h-3 text-[#EF4444]" /></button>
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Overpayment Credits received by this invoice */}
                          {inv.overpaymentAllocations && inv.overpaymentAllocations.length > 0 && (
                            <div className="mb-4">
                              <div className="label-text mb-2 flex items-center gap-2">
                                <ArrowLeftRight className="w-3.5 h-3.5" /> Overpayment Credits
                              </div>
                              <div className="space-y-1">
                                {inv.overpaymentAllocations.map((oa: any, oaIdx: number) => {
                                  const fromInv = (invoices || []).find((i: any) => i.id == oa.fromInvoiceId);
                                  const fromRef = fromInv?.invoiceNumber || `INV-${oa.fromInvoiceId}`;
                                  return (
                                    <div key={oaIdx} className="flex items-center justify-between p-2.5 rounded-lg text-xs" style={{ backgroundColor: "rgba(59,130,246,0.08)", border: "1px solid rgba(59,130,246,0.2)" }}>
                                      <div className="flex items-center gap-3 flex-wrap">
                                        <ArrowLeftRight className="w-3.5 h-3.5 text-[#3B82F6] shrink-0" />
                                        <span className="text-[#3B82F6] font-semibold">R {Number(oa.amount || 0).toFixed(2)}</span>
                                        <span className="text-[#8A8B8C]">from {fromRef}</span>
                                        <span className="text-[#8A8B8C]">{new Date(oa.allocatedAt).toLocaleDateString("en-ZA")}</span>
                                      </div>
                                      {isAdmin && (
                                        <button
                                          onClick={() => {
                                            if (confirm(`Remove overpayment credit of R ${Number(oa.amount || 0).toFixed(2)} from ${fromRef}?\\n\\nThis will restore the balance on both invoices.`)) {
                                              removeOverpaymentAllocation.mutate({ invoiceId: inv.id, fromInvoiceId: oa.fromInvoiceId });
                                            }
                                          }}
                                          className="p-1.5 rounded hover:bg-[#222324]"
                                          title="Remove Overpayment Credit"
                                          disabled={removeOverpaymentAllocation.isPending}
                                        >
                                          <Trash2 className="w-3 h-3 text-[#EF4444]" />
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Outgoing Overpayment Credits — when THIS invoice's overpayment was allocated TO other invoices */}
                          {(() => {
                            const outgoingOPs = (invoices || [])
                              .flatMap((otherInv: any) =>
                                (otherInv.overpaymentAllocations || [])
                                  .filter((oa: any) => oa.fromInvoiceId == inv.id)
                                  .map((oa: any) => ({ ...oa, toInvoiceNumber: otherInv.invoiceNumber, toInvoiceId: otherInv.id }))
                              );
                            return outgoingOPs.length > 0 ? (
                              <div className="mb-4">
                                <div className="label-text mb-2 flex items-center gap-2">
                                  <ArrowLeftRight className="w-3.5 h-3.5" /> Overpayment Credits Applied to Other Invoices
                                </div>
                                <div className="space-y-1">
                                  {outgoingOPs.map((oa: any, oaIdx: number) => (
                                    <div key={oaIdx} className="flex items-center justify-between p-2.5 rounded-lg text-xs" style={{ backgroundColor: "rgba(59,130,246,0.08)", border: "1px solid rgba(59,130,246,0.2)" }}>
                                      <div className="flex items-center gap-3 flex-wrap">
                                        <ArrowLeftRight className="w-3.5 h-3.5 text-[#3B82F6] shrink-0" />
                                        <span className="text-[#3B82F6] font-semibold">R {Number(oa.amount || 0).toFixed(2)}</span>
                                        <span className="text-[#8A8B8C]">to {oa.toInvoiceNumber || `INV-${oa.toInvoiceId}`}</span>
                                        <span className="text-[#8A8B8C]">{new Date(oa.allocatedAt).toLocaleDateString("en-ZA")}</span>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            ) : null;
                          })()}

                          {/* Credit Allocations — credit notes applied TO this invoice */}
                          {inv.creditAllocations && inv.creditAllocations.length > 0 && (
                            <div className="mb-4">
                              <div className="label-text mb-2 flex items-center gap-2">
                                <RotateCcw className="w-3.5 h-3.5" /> Credit Allocations
                              </div>
                              <div className="space-y-1">
                                {inv.creditAllocations.map((ca: any, caIdx: number) => {
                                  const cn = (allCreditNotes || []).find((c: any) => c.id == ca.creditNoteId);
                                  const cnRef = cn?.creditNoteNumber || `CN-${ca.creditNoteId}`;
                                  return (
                                    <div key={caIdx} className="flex items-center justify-between p-2.5 rounded-lg text-xs" style={{ backgroundColor: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.2)" }}>
                                      <div className="flex items-center gap-3 flex-wrap">
                                        <RotateCcw className="w-3.5 h-3.5 text-[#F59E0B] shrink-0" />
                                        <span className="text-[#F59E0B] font-semibold">R {Number(ca.amount || 0).toFixed(2)}</span>
                                        <span className="text-[#8A8B8C]">from {cnRef}</span>
                                        <span className="text-[#8A8B8C]">{new Date(ca.allocatedAt).toLocaleDateString("en-ZA")}</span>
                                      </div>
                                      {isAdmin && (
                                        <button
                                          onClick={() => {
                                            if (confirm(`Remove credit allocation of R ${Number(ca.amount || 0).toFixed(2)} from ${cnRef}?\n\nThis will restore the balance on the invoice and the credit note.`)) {
                                              voidCreditNoteAllocation.mutate({ creditNoteId: ca.creditNoteId, invoiceId: inv.id });
                                            }
                                          }}
                                          className="p-1.5 rounded hover:bg-[#222324]"
                                          title="Remove Credit Allocation"
                                          disabled={voidCreditNoteAllocation.isPending}
                                        >
                                          <Trash2 className="w-3 h-3 text-[#EF4444]" />
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Receipts for this invoice */}
                          {invReceipts.length > 0 && (
                            <div className="mb-4">
                              <div className="label-text mb-2 flex items-center gap-2">
                                <Receipt className="w-3.5 h-3.5" /> Receipts Issued
                              </div>
                              <div className="flex flex-wrap gap-2">
                                {invReceipts.map((r: any) => (
                                  <div key={r.id} className="flex items-center gap-1">
                                    <button
                                      onClick={() => setShowReceipt(r)}
                                      className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs transition-all hover:brightness-110"
                                      style={{ backgroundColor: "rgba(212,168,67,0.12)", border: "1px solid rgba(212,168,67,0.3)", color: "#D4A843" }}
                                    >
                                      <Receipt className="w-3.5 h-3.5" />
                                      {r.receiptNumber} &mdash; R {Number(r.amount || 0).toFixed(2)} &mdash; {new Date(r.createdAt).toLocaleDateString("en-ZA")}
                                    </button>
                                    {isSuperAdmin && (
                                      <button
                                        onClick={(e) => { e.stopPropagation(); if (confirm(`SUPER ADMIN ONLY\n\nDelete receipt ${r.receiptNumber} permanently?\n\nThis action cannot be undone.`)) deleteReceipt.mutate(r.id); }}
                                        className="p-1.5 rounded-md hover:bg-red-500/20 text-red-400 transition-colors"
                                        title="Delete receipt"
                                      >
                                        <Trash2 className="w-3 h-3" />
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Credit Notes */}
                          {isAdmin && (
                            <div className="mb-4">
                              <div className="label-text mb-2 flex items-center gap-2">
                                <RotateCcw className="w-3.5 h-3.5" /> Credit Notes
                              </div>
                              {(() => {
                                // Use loose equality (==) — Firebase may convert number IDs to strings
                                const invCreditNotes = (allCreditNotes || []).filter((cn: any) => cn.invoiceId == inv.id && !cn.voided);
                                return invCreditNotes.length > 0 ? (
                                  <div className="space-y-2">
                                    {invCreditNotes.map((cn: any) => (
                                      <div key={cn.id} className="p-2.5 rounded-lg text-xs" style={{ backgroundColor: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.2)" }}>
                                        <div className="flex items-center justify-between mb-1.5">
                                          <div className="flex items-center gap-2">
                                            <RotateCcw className="w-3.5 h-3.5 text-[#F59E0B] shrink-0" />
                                            <span className="text-[#F59E0B] font-semibold">{cn.creditNoteNumber}</span>
                                            <span className="text-[#F59E0B] font-bold">R {Number(cn.amount || 0).toFixed(2)}</span>
                                            <span className="text-[#8A8B8C]">{cn.reason}</span>
                                            <span className="text-[#8A8B8C]">{new Date(cn.createdAt).toLocaleDateString("en-ZA")}</span>
                                          </div>
                                          <div className="flex items-center gap-1">
                                            <button onClick={() => printCreditNote(cn, inv)} className="p-1.5 rounded hover:bg-[#222324]" title="Print Credit Note"><Printer className="w-3 h-3 text-[#D4A843]" /></button>
                                            {(cn.remainingAmount || 0) > 0.01 && (
                                              <button onClick={() => { setRefundCnId(cn.id); setRefundCnMax(cn.remainingAmount || 0); setRefundCnAmount(String(cn.remainingAmount || 0)); setShowRefundCn(true); }} className="p-1.5 rounded hover:bg-[#222324]" title="Refund Customer"><Banknote className="w-3 h-3 text-[#10B981]" /></button>
                                            )}
                                            <button onClick={() => { if (confirm("Void this credit note? The invoice balance will be restored.")) voidCreditNote.mutate(cn.id); }} className="p-1.5 rounded hover:bg-[#222324]" title="Void"><Trash2 className="w-3 h-3 text-[#EF4444]" /></button>
                                          </div>
                                        </div>
                                        {/* Refund history */}
                                        {cn.refundHistory && cn.refundHistory.length > 0 && (
                                          <div className="mt-1.5 pt-1.5 space-y-1" style={{ borderTop: "1px solid rgba(16,185,129,0.2)" }}>
                                            {cn.refundHistory.map((rh: any, rhIdx: number) => (
                                              <div key={rhIdx} className="flex items-center justify-between pl-5">
                                                <span className="text-[#10B981] text-[10px] uppercase tracking-wider">Refunded</span>
                                                <span className="text-[#10B981] shrink-0 ml-2">R {Number(rh.amount || 0).toFixed(2)} ({rh.method?.toUpperCase()}) — {new Date(rh.refundedAt).toLocaleDateString("en-ZA")}</span>
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                        {/* Line item breakdown */}
                                        {cn.lineItems && cn.lineItems.length > 0 && (
                                          <div className="mt-1.5 pt-1.5 space-y-1" style={{ borderTop: "1px solid rgba(245,158,11,0.15)" }}>
                                            {cn.lineItems.map((li: any, liIdx: number) => (
                                              <div key={liIdx} className="flex items-center justify-between pl-5">
                                                <span className="text-[#8A8B8C] truncate flex-1">{li.productDescription}</span>
                                                <span className="text-[#F59E0B] shrink-0 ml-2">{li.returnedQty} x R {Number(li.unitPrice).toFixed(2)} = R {Number(li.creditAmount).toFixed(2)}</span>
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                ) : <div className="text-xs text-[#8A8B8C]">No credit notes</div>;
                              })()}
                            </div>
                          )}

                          {/* Action buttons row */}
                          <div className="flex gap-2 flex-wrap pt-3" style={{ borderTop: "1px solid #222324" }}>
                            <button onClick={() => printDoc(inv)} className="btn-secondary text-xs"><Printer className="w-3 h-3" /> Print Invoice &amp; DN</button>
                            {(() => {
                              const existingCOCs = (allCOCs || []).filter((c: any) => c.invoiceId == inv.id);
                              if (existingCOCs.length > 0) {
                                return (
                                  <>
                                    <button onClick={() => printCOC(inv, existingCOCs)} className="btn-secondary text-xs" style={{ borderColor: "rgba(34,197,94,0.4)", color: "#22C55E" }}><FileCheck className="w-3 h-3" /> Print COC{existingCOCs.length > 1 ? "s" : ""}</button>
                                    <button onClick={() => { if (confirm(`Regenerate Certificate of Compliance for invoice ${inv.invoiceNumber}? This will replace existing COCs.`)) generateCOC.mutate(inv.id); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(34,197,94,0.2)", color: "#22C55E", opacity: 0.8 }}><FileCheck className="w-3 h-3" /> Regenerate COC</button>
                                  </>
                                );
                              }
                              return <button onClick={() => { if (confirm(`Generate Certificate of Compliance for invoice ${inv.invoiceNumber}?`)) generateCOC.mutate(inv.id); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(34,197,94,0.3)", color: "#22C55E" }}><FileCheck className="w-3 h-3" /> Generate COC</button>;
                            })()}
                            {isAdmin && !isSample && bal > 0 && inv.status !== "cancelled" && (
                              <button onClick={() => openPay(inv)} className="btn-primary text-xs"><DollarSign className="w-3 h-3" /> Record Payment</button>
                            )}
                            {isAdmin && !isSample && bal > 0 && inv.status !== "cancelled" && inv.status !== "draft" && (
                              <button onClick={() => openAllocCredit(inv)} className="btn-primary text-xs" style={{ background: "rgba(245,158,11,0.15)", borderColor: "rgba(245,158,11,0.4)" }}><RotateCcw className="w-3 h-3" /> Apply Credit</button>
                            )}
                            {isAdmin && !isSample && inv.status !== "draft" && inv.status !== "cancelled" && (
                              <button onClick={() => openCreditNote(inv)} className="btn-secondary text-xs" style={{ borderColor: "rgba(245,158,11,0.3)" }}><RotateCcw className="w-3 h-3" /> Credit Note</button>
                            )}
                            {isAdmin && !isSample && inv.status !== "draft" && inv.status !== "cancelled" && (
                              <button onClick={() => sendEmail(inv)} className="btn-secondary text-xs" style={{ borderColor: "rgba(59,130,246,0.3)" }}><Mail className="w-3 h-3" /> Email to Customer</button>
                            )}
                            {isAdmin && (!inv.orderId || !(allOrders || []).find((o: any) => o.id === inv.orderId)) && (
                              <button onClick={() => { if (confirm(`Create a linked order for invoice ${inv.invoiceNumber}? This will recreate the missing order.`)) createOrderFromInvoiceMut.mutate(inv.id); }} className="btn-secondary text-xs" style={{ borderColor: "rgba(74,222,128,0.3)", color: "#4ADE80" }}><ShoppingCart className="w-3 h-3" /> Create Linked Order</button>
                            )}
                          </div>

                        </div>
                      </td></tr>
                    )}
                  </>
                );
                })}
                </>);
              })()}
            </tbody>
          </table>
        </div>
      </div>

      {/* ═══════ PAYMENT MODAL ═══════ */}
      {showPayForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-6 max-w-md w-full mx-4" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className="font-display font-semibold text-white text-lg">{editPayId ? "Edit Payment" : "Record Payment"}</h2>
                <p className="text-xs text-[#8A8B8C] mt-0.5">{payInvNumber} &middot; {payCustName}</p>
              </div>
              <button onClick={closePay} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>
            <div className="p-3 rounded-lg mb-4 text-xs" style={{ backgroundColor: "rgba(74,222,128,0.06)", border: "1px solid rgba(74,222,128,0.15)", color: "#4ADE80" }}>
              After saving, a payment receipt will be generated automatically and can be printed for the customer.
            </div>
            <div className="space-y-4">
              <div>
                <label className="label-text block mb-1.5">Amount (R) *</label>
                <input type="number" step="0.01" value={payAmt} onChange={(e) => setPayAmt(e.target.value)} className="input-field" placeholder="0.00" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label-text block mb-1.5">Method</label>
                  <select value={payMethod} onChange={(e) => setPayMethod(e.target.value)} className="input-field">
                    <option value="cash">Cash</option>
                    <option value="eft">EFT</option>
                    <option value="card">Card</option>
                    <option value="cheque">Cheque</option>
                  </select>
                </div>
                <div>
                  <label className="label-text block mb-1.5">Date</label>
                  <input type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} className="input-field" />
                </div>
              </div>
              <div>
                <label className="label-text block mb-1.5">Reference / Cheque #</label>
                <input type="text" value={payRef} onChange={(e) => setPayRef(e.target.value)} className="input-field" placeholder="EFT ref or cheque number" />
              </div>
              <div>
                <label className="label-text block mb-1.5">Notes</label>
                <textarea value={payNotes} onChange={(e) => setPayNotes(e.target.value)} className="input-field" rows={2} />
              </div>
              <button
                onClick={() => {
                  const amount = parseFloat(payAmt);
                  if (isNaN(amount) || amount <= 0) { alert("Please enter a valid payment amount greater than 0."); return; }
                  const payload = { invoiceId: payInvId, amount, paymentMethod: payMethod, paymentDate: payDate, referenceNumber: payRef, notes: payNotes };
                  if (editPayId) editPay.mutate({ ...payload, paymentId: editPayId });
                  else recordPay.mutate(payload);
                }}
                className="btn-primary w-full justify-center"
              >
                <DollarSign className="w-4 h-4" /> {editPayId ? "Update Payment" : "Record Payment & Generate Receipt"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ═══════ STATEMENT MODAL ═══════ */}
      {showStmt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-6 max-w-md w-full mx-4" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-display font-semibold text-white text-lg">Print Statement</h2>
              <button onClick={() => setShowStmt(false)} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="label-text block mb-1.5">Customer *</label>
                <select value={stmtCust} onChange={(e) => setStmtCust(parseInt(e.target.value))} className="input-field">
                  <option value={0}>Select customer...</option>
                  {(customers || []).sort((a: any, b: any) => a.name?.localeCompare(b.name || "") || 0).map((c: any) => <option key={c.id} value={c.id}>{c.name} ({c.customerCode || ""})</option>)}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div><label className="label-text block mb-1.5">From Date</label><input type="date" value={stmtFrom} onChange={(e) => setStmtFrom(e.target.value)} className="input-field" /></div>
                <div><label className="label-text block mb-1.5">To Date</label><input type="date" value={stmtTo} onChange={(e) => setStmtTo(e.target.value)} className="input-field" /></div>
              </div>
              {(() => {
                const sc = (customers || []).find((c: any) => c.id == stmtCust);
                if (!sc) return null;
                // Use same filter as printStmt for consistent count
                const allInv = invoices || [];
                const stmtCount = allInv.filter((i: any) => {
                  if (i.customerId == stmtCust) return true;
                  if (i.customer && i.customer.name === sc.name) return true;
                  if (i.customerCode === sc.customerCode) return true;
                  if (i.customer && i.customer.customerCode === sc.customerCode) return true;
                  return false;
                }).length;
                return (
                  <div className="text-xs text-center" style={{ color: stmtCount > 0 ? "#4ADE80" : "#8A8B8C" }}>
                    {stmtCount} invoice{stmtCount !== 1 ? "s" : ""} found
                  </div>
                );
              })()}
              <button
                onClick={() => { if (stmtCust) { navigate(`/statement/${stmtCust}`); setShowStmt(false); } }}
                disabled={!stmtCust}
                className="btn-primary w-full justify-center"
                style={{ opacity: stmtCust ? 1 : 0.5 }}
              >
                <Printer className="w-4 h-4" /> View & Print Statement
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ═══════ CREDIT NOTE MODAL — LINE ITEM SELECTION ═══════ */}
      {showCreditNote && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-6 max-w-lg w-full mx-4 max-h-[90vh] overflow-y-auto" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className="font-display font-semibold text-white text-lg flex items-center gap-2">
                  <RotateCcw className="w-5 h-5 text-[#F59E0B]" /> Create Credit Note
                </h2>
                <p className="text-xs text-[#8A8B8C] mt-0.5">Invoice: {cnInvNumber || cnInvId}</p>
              </div>
              <button onClick={() => { setShowCreditNote(false); setCnLineItems([]); }} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>
            {(() => {
              const isSample = cnLineItems.some((li) => li.isSample);
              return isSample ? (
                <div className="p-3 rounded-lg mb-4 text-xs" style={{ backgroundColor: "rgba(59,130,246,0.08)", border: "1px solid rgba(59,130,246,0.2)", color: "#3B82F6" }}>
                  <strong>SAMPLE ORDER — Stock Return</strong><br/>
                  This is a sample order credit note. No monetary value will be credited — only stock quantities will be returned to inventory for tracking purposes.
                </div>
              ) : (
                <div className="p-3 rounded-lg mb-4 text-xs" style={{ backgroundColor: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.2)", color: "#F59E0B" }}>
                  Select which products are being returned and enter the quantity. The system will calculate the credit amount per line and return stock to inventory.
                </div>
              );
            })()}

            {/* Line Item Selection */}
            <div className="space-y-3 mb-4">
              <label className="label-text block">Select Products to Credit</label>
              {cnLineItems.length === 0 && (
                <p className="text-xs text-[#8A8B8C]">Loading invoice items...</p>
              )}
              {cnLineItems.map((li, idx) => (
                <div key={idx} className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B", border: "1px solid #222324" }}>
                  <div className="flex items-center justify-between mb-2">
                    <div>
                      <p className="text-sm font-medium text-white">{li.productDescription}</p>
                      <p className="text-xs text-[#8A8B8C]">Original: {li.originalQty} x R {li.unitPrice.toFixed(2)} = R {li.originalLineTotal.toFixed(2)}</p>
                    </div>
                    <input
                      type="checkbox"
                      checked={li.selected}
                      onChange={(e) => {
                        const updated = [...cnLineItems];
                        updated[idx] = { ...li, selected: e.target.checked };
                        setCnLineItems(updated);
                      }}
                      className="w-5 h-5 accent-[#D4A843]"
                    />
                  </div>
                  {li.selected && (
                    <div className="mt-2">
                      <label className="text-xs text-[#8A8B8C] block mb-1">Qty to Return (max {li.originalQty})</label>
                      <input
                        type="number"
                        min={0.01}
                        max={li.originalQty}
                        step={li.unitPrice < 1 ? 0.01 : 1}
                        value={li.returnedQty}
                        onChange={(e) => {
                          const val = parseFloat(e.target.value) || 0;
                          const clamped = Math.max(0, Math.min(val, li.originalQty));
                          const creditAmount = clamped * li.unitPrice;
                          const updated = [...cnLineItems];
                          updated[idx] = { ...li, returnedQty: clamped, creditAmount };
                          setCnLineItems(updated);
                        }}
                        className="input-field text-sm"
                        style={{ maxWidth: 120 }}
                      />
                      <p className="text-xs mt-1" style={{ color: "#F59E0B" }}>
                        Line: R {li.creditAmount.toFixed(2)} excl VAT / R {(li.creditAmount * 1.15).toFixed(2)} incl VAT
                      </p>
                    </div>
                  )}
                </div>
              ))}
            </div>

            {/* Total Credit Summary */}
            {(() => {
              const selectedItems = cnLineItems.filter((li) => li.selected);
              const totalCredit = selectedItems.reduce((sum, li) => sum + li.creditAmount, 0);
              const isSample = selectedItems.some((li) => li.isSample);
              if (selectedItems.length === 0) return null;
              return isSample ? (
                <div className="p-3 rounded-lg mb-4" style={{ backgroundColor: "rgba(59,130,246,0.08)", border: "1px solid rgba(59,130,246,0.2)" }}>
                  <div className="flex justify-between text-sm font-semibold">
                    <span className="text-[#3B82F6]">Total Items Being Returned:</span>
                    <span className="text-white">{selectedItems.reduce((sum, li) => sum + li.returnedQty, 0)} units</span>
                  </div>
                  <p className="text-xs text-[#8A8B8C] mt-1">No monetary credit — stock return only</p>
                </div>
              ) : (
                <div className="p-3 rounded-lg mb-4" style={{ backgroundColor: "rgba(74,222,128,0.08)", border: "1px solid rgba(74,222,128,0.2)" }}>
                  <div className="flex justify-between text-sm">
                    <span className="text-[#4ADE80]">Total Credit (excl VAT):</span>
                    <span className="text-white font-semibold">R {totalCredit.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-[#4ADE80]">VAT @ 15%:</span>
                    <span className="text-white">R {(totalCredit * 0.15).toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-sm font-semibold mt-1 pt-1" style={{ borderTop: "1px solid rgba(74,222,128,0.2)" }}>
                    <span className="text-[#4ADE80]">Total Credit (incl VAT):</span>
                    <span className="text-[#D4A843]">R {(totalCredit * 1.15).toFixed(2)}</span>
                  </div>
                </div>
              );
            })()}

            {/* Reason */}
            <div className="mb-4">
              <label className="label-text block mb-1.5">Reason *</label>
              <select value={cnReason} onChange={(e) => setCnReason(e.target.value)} className="input-field w-full">
                <option value="">Select reason...</option>
                <option value="Stock return">Stock Return</option>
                <option value="Damaged goods">Damaged Goods</option>
                <option value="Price adjustment">Price Adjustment</option>
                <option value="Discount applied">Discount Applied</option>
                <option value="Other">Other</option>
              </select>
            </div>

            {/* Create Button */}
            <button
              onClick={() => {
                const selectedItems = cnLineItems.filter((li) => li.selected && li.returnedQty > 0);
                if (selectedItems.length === 0) { alert("Please select at least one product and enter a return quantity."); return; }
                if (!cnReason) { alert("Please select a reason for the credit note."); return; }
                const totalExclVAT = selectedItems.reduce((sum, li) => sum + li.creditAmount, 0);
                const totalInclVAT = totalExclVAT * 1.15; // Credit note amount must include VAT
                const isSample = selectedItems.some((li) => li.isSample);
                createCreditNote.mutate({
                  invoiceId: cnInvId,
                  invoiceNumber: cnInvNumber,
                  customerId: cnCustomerId,
                  amount: isSample ? 0 : totalInclVAT,
                  reason: isSample ? `Sample Stock Return — ${cnReason}` : cnReason,
                  lineItems: selectedItems.map((li) => ({
                    stockItemId: li.stockItemId,
                    productDescription: li.productDescription,
                    originalQty: li.originalQty,
                    returnedQty: li.returnedQty,
                    unitPrice: li.unitPrice,
                    creditAmount: li.creditAmount,
                  })),
                });
                setShowCreditNote(false);
                setCnLineItems([]);
                setCnReason("");
              }}
              className="btn-primary w-full justify-center"
            >
              <RotateCcw className="w-4 h-4" /> {cnLineItems.some((li) => li.isSample) ? "Record Stock Return" : "Create Credit Note"}
            </button>
          </div>
        </div>
      )}

      {/* ═══════ ALLOCATE CREDIT MODAL ═══════ */}
      {showAllocCredit && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-6 max-w-lg w-full mx-4 max-h-[90vh] overflow-y-auto" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className="font-display font-semibold text-white text-lg flex items-center gap-2">
                  <RotateCcw className="w-5 h-5 text-[#F59E0B]" /> Apply Available Credit
                </h2>
                <p className="text-xs text-[#8A8B8C] mt-0.5">Invoice: {allocInvNumber} | Balance: R {allocBal.toFixed(2)}</p>
              </div>
              <button onClick={closeAllocCredit} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>
            {(() => {
              // Credit notes
              const allCustCns = (allCreditNotes || []).filter((cn: any) => cn.customerId == allocCustId && !cn.voided);
              const availableCns = allCustCns.filter((cn: any) => {
                const remaining = cn.remainingAmount !== undefined ? cn.remainingAmount : 0;
                return remaining > 0.01;
              });
              // Overpayment credits from paid invoices with negative balance
              const overpaymentInvs = (invoices || []).filter((inv: any) => {
                if (inv.id == allocInvId) return false; // Can't apply from target invoice
                if (inv.customerId != allocCustId) return false;
                const bal = typeof inv.balanceDue === "number" ? inv.balanceDue : (inv.total || 0) - (inv.amountPaid || 0);
                return bal < -0.01;
              }).map((inv: any) => {
                const bal = typeof inv.balanceDue === "number" ? inv.balanceDue : (inv.total || 0) - (inv.amountPaid || 0);
                return { ...inv, overpaymentAmount: Math.abs(bal) };
              });
              const cnTotal = availableCns.reduce((sum: number, cn: any) => sum + (cn.remainingAmount || 0), 0);
              const opTotal = overpaymentInvs.reduce((sum: number, inv: any) => sum + inv.overpaymentAmount, 0);
              const totalAvailable = cnTotal + opTotal;
              const hasAnyCredit = availableCns.length > 0 || overpaymentInvs.length > 0;

              if (!hasAnyCredit) {
                return (
                  <div className="p-4 rounded-lg text-center" style={{ backgroundColor: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.2)" }}>
                    <p className="text-sm text-[#EF4444] font-semibold mb-1">No Available Credits</p>
                    <p className="text-xs text-[#8A8B8C]">This customer has no unallocated credit notes or overpayment credits.</p>
                  </div>
                );
              }
              return (
                <div>
                  <div className="p-3 rounded-lg mb-4" style={{ backgroundColor: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.2)" }}>
                    <p className="text-sm text-[#F59E0B] font-semibold">Total Available Credit: R {totalAvailable.toFixed(2)}</p>
                    <p className="text-xs text-[#8A8B8C] mt-0.5">Invoice Balance: R {allocBal.toFixed(2)}</p>
                    {cnTotal > 0 && <p className="text-xs text-[#8A8B8C]">Credit Notes: R {cnTotal.toFixed(2)}</p>}
                    {opTotal > 0 && <p className="text-xs text-[#8A8B8C]">Overpayment Credits: R {opTotal.toFixed(2)}</p>}
                  </div>
                  <div className="space-y-2 mb-4 max-h-60 overflow-y-auto">
                    {/* Credit Notes */}
                    {availableCns.map((cn: any) => (
                      <div
                        key={cn.id}
                        onClick={() => { setAllocCnId(cn.id); setAllocOverpaymentFromId(0); const maxAmt = allocBal > 0.01 ? Math.min(cn.remainingAmount || 0, allocBal) : (cn.remainingAmount || 0); setAllocAmt(maxAmt > 0 ? maxAmt.toFixed(2) : ""); }}
                        className={`p-3 rounded-lg cursor-pointer transition-all ${allocCnId == cn.id ? "ring-1 ring-[#D4A843]" : ""}`}
                        style={{ backgroundColor: allocCnId == cn.id ? "rgba(212,168,67,0.08)" : "#0A0A0B", border: "1px solid #222324" }}
                      >
                        <div className="flex justify-between items-center">
                          <div>
                            <p className="text-sm font-medium text-white">{cn.creditNoteNumber || "Credit Note"}</p>
                            <p className="text-xs text-[#8A8B8C]">{cn.reason || "No reason"}</p>
                          </div>
                          <div className="text-right">
                            <p className="text-sm font-semibold text-[#4ADE80]">R {(cn.remainingAmount || 0).toFixed(2)} avail</p>
                            <p className="text-xs text-[#8A8B8C]">of R {(cn.amount || 0).toFixed(2)}</p>
                          </div>
                        </div>
                      </div>
                    ))}
                    {/* Overpayment Credits */}
                    {overpaymentInvs.map((inv: any) => (
                      <div
                        key={inv.id}
                        onClick={() => { setAllocOverpaymentFromId(inv.id); setAllocCnId(0); const maxAmt = Math.min(inv.overpaymentAmount, allocBal); setAllocAmt(maxAmt > 0 ? maxAmt.toFixed(2) : ""); }}
                        className={`p-3 rounded-lg cursor-pointer transition-all ${allocOverpaymentFromId == inv.id ? "ring-1 ring-[#D4A843]" : ""}`}
                        style={{ backgroundColor: allocOverpaymentFromId == inv.id ? "rgba(212,168,67,0.08)" : "#0A0A0B", border: "1px solid #222324" }}
                      >
                        <div className="flex justify-between items-center">
                          <div>
                            <p className="text-sm font-medium text-white">Overpayment Credit</p>
                            <p className="text-xs text-[#8A8B8C]">Invoice {inv.invoiceNumber} — {new Date(inv.invoiceDate).toLocaleDateString("en-ZA")}</p>
                          </div>
                          <div className="text-right">
                            <p className="text-sm font-semibold text-[#4ADE80]">R {inv.overpaymentAmount.toFixed(2)} avail</p>
                            <p className="text-xs text-[#8A8B8C]">Paid: R {(inv.amountPaid || 0).toFixed(2)} / Total: R {(inv.total || 0).toFixed(2)}</p>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                  {(!!allocCnId || !!allocOverpaymentFromId) && (
                    <div className="mb-4">
                      <label className="label-text block mb-1.5">Amount to Allocate *</label>
                      <input
                        type="number"
                        min={0.01}
                        step={0.01}
                        value={allocAmt}
                        onChange={(e) => setAllocAmt(e.target.value)}
                        className="input-field w-full"
                        placeholder="Enter amount..."
                      />
                    </div>
                  )}
                  <button
                    onClick={() => {
                      const amount = parseFloat(allocAmt);
                      if (!amount || amount <= 0) { alert("Please enter a valid amount."); return; }
                      if (amount > allocBal + 0.01) { alert("Amount exceeds invoice balance."); return; }
                      if (allocCnId) {
                        const cn = availableCns.find((c: any) => c.id == allocCnId);
                        if (!cn) { alert("Please select a credit note."); return; }
                        if (amount > (cn.remainingAmount || 0) + 0.01) { alert("Amount exceeds available credit."); return; }
                        allocateCredit.mutate({ creditNoteId: allocCnId, invoiceId: allocInvId, amount });
                      } else if (allocOverpaymentFromId) {
                        const fromInv = overpaymentInvs.find((i: any) => i.id == allocOverpaymentFromId);
                        if (!fromInv) { alert("Please select an overpayment credit."); return; }
                        if (amount > fromInv.overpaymentAmount + 0.01) { alert("Amount exceeds available overpayment."); return; }
                        applyOverpaymentCredit.mutate({ fromInvoiceId: allocOverpaymentFromId, toInvoiceId: allocInvId, amount });
                      }
                    }}
                    disabled={(!allocCnId && !allocOverpaymentFromId) || !allocAmt || allocateCredit.isPending || applyOverpaymentCredit.isPending}
                    className="btn-primary w-full justify-center"
                  >
                    {allocateCredit.isPending || applyOverpaymentCredit.isPending ? "Processing..." : "Apply Credit to Invoice"}
                  </button>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* ═══════ REFUND CREDIT NOTE MODAL ═══════ */}
      {showRefundCn && refundCnId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-6 max-w-md w-full mx-4" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-display font-semibold text-white text-lg flex items-center gap-2">
                <Banknote className="w-5 h-5 text-[#10B981]" /> Refund Customer Credit
              </h2>
              <button onClick={() => { setShowRefundCn(false); setRefundCnId(null); setRefundCnAmount(""); setRefundCnMethod("eft"); }} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>
            <div className="space-y-4">
              <div className="p-3 rounded-lg" style={{ backgroundColor: "rgba(16,185,129,0.08)", border: "1px solid rgba(16,185,129,0.2)" }}>
                <div className="text-xs text-[#8A8B8C]">Available to refund</div>
                <div className="text-xl font-display font-bold text-[#10B981]">R {refundCnMax.toFixed(2)}</div>
              </div>
              <div>
                <label className="label-text mb-1 block">Refund Amount</label>
                <input type="number" value={refundCnAmount} onChange={(e) => setRefundCnAmount(e.target.value)} className="form-input w-full" placeholder="Enter amount" min="0.01" max={refundCnMax} step="0.01" />
              </div>
              <div>
                <label className="label-text mb-1 block">Refund Method</label>
                <select value={refundCnMethod} onChange={(e) => setRefundCnMethod(e.target.value)} className="form-select w-full">
                  <option value="eft">EFT</option>
                  <option value="cash">Cash</option>
                </select>
              </div>
              <div className="flex gap-2 pt-2">
                <button onClick={() => { setShowRefundCn(false); setRefundCnId(null); setRefundCnAmount(""); setRefundCnMethod("eft"); }} className="btn btn-secondary flex-1">Cancel</button>
                <button onClick={() => { const amt = parseFloat(refundCnAmount); if (!amt || amt <= 0) return alert("Enter a valid amount"); if (amt > refundCnMax + 0.01) return alert("Amount exceeds available credit"); refundCreditNote.mutate({ creditNoteId: refundCnId, amount: amt, method: refundCnMethod }); }} className="btn btn-primary flex-1" style={{ backgroundColor: "#10B981" }}>Process Refund</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ═══════ RECEIPT PRINT MODAL ═══════ */}
      {showReceipt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-6 max-w-md w-full mx-4" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className="font-display font-semibold text-white text-lg flex items-center gap-2">
                  <Receipt className="w-5 h-5 text-[#D4A843]" /> Receipt {showReceipt.receiptNumber}
                </h2>
                <p className="text-xs text-[#8A8B8C] mt-0.5">{showReceipt.customerName} &middot; {new Date(showReceipt.createdAt).toLocaleDateString("en-ZA")}</p>
              </div>
              <button onClick={() => setShowReceipt(null)} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>

            <div className="p-4 rounded-lg mb-4 text-center" style={{ backgroundColor: "rgba(212,168,67,0.08)", border: "2px solid #D4A843" }}>
              <div className="text-xs text-[#8A8B8C] uppercase tracking-wider mb-1">Amount Received</div>
              <div className="text-3xl font-display font-bold" style={{ color: "#D4A843" }}>R {Number(showReceipt.amount || 0).toFixed(2)}</div>
            </div>

            <div className="space-y-2 text-xs mb-4">
              <div className="flex justify-between py-1" style={{ borderBottom: "1px solid #222324" }}>
                <span className="text-[#8A8B8C]">Invoice</span><span className="text-white">{showReceipt.invoiceNumber}</span>
              </div>
              <div className="flex justify-between py-1" style={{ borderBottom: "1px solid #222324" }}>
                <span className="text-[#8A8B8C]">Payment Method</span><span className="text-white">{(showReceipt.paymentMethod || "cash").toUpperCase()}</span>
              </div>
              {showReceipt.referenceNumber && (
                <div className="flex justify-between py-1" style={{ borderBottom: "1px solid #222324" }}>
                  <span className="text-[#8A8B8C]">Reference</span><span className="text-white">{showReceipt.referenceNumber}</span>
                </div>
              )}
              <div className="flex justify-between py-1" style={{ borderBottom: "1px solid #222324" }}>
                <span className="text-[#8A8B8C]">Invoice Total</span><span className="text-white">R {Number(showReceipt.totalInvoiceAmount || 0).toFixed(2)}</span>
              </div>
              <div className="flex justify-between py-1" style={{ borderBottom: "1px solid #222324" }}>
                <span className="text-[#8A8B8C]">Paid Before</span><span className="text-white">R {Number(showReceipt.amountPaidBefore || 0).toFixed(2)}</span>
              </div>
              <div className="flex justify-between py-2" style={{ borderTop: "1px solid #EF4444", borderBottom: "1px solid #EF4444" }}>
                <span className="text-[#EF4444] font-bold">Balance Remaining</span>
                <span className="text-[#EF4444] font-bold">R {Number(showReceipt.balanceAfter || 0).toFixed(2)}</span>
              </div>
            </div>

            {showReceipt.notes && (
              <div className="p-2.5 rounded-lg mb-4 text-xs text-[#8A8B8C] italic" style={{ backgroundColor: "#18191A" }}>{showReceipt.notes}</div>
            )}

            <button onClick={() => printReceipt(showReceipt)} className="btn-primary w-full justify-center">
              <Printer className="w-4 h-4" /> Print Receipt for Customer
            </button>
          </div>
        </div>
      )}

      {/* ═══════ ADMIN EDIT INVOICE MODAL ═══════ */}
      {showEditInv && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-6 max-w-md w-full mx-4" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-display font-semibold text-white text-lg flex items-center gap-2">
                <Pencil className="w-5 h-5 text-[#D4A843]" /> Edit Invoice {editInvNumber}
              </h2>
              <button onClick={() => setShowEditInv(false)} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>
            <div className="p-3 rounded-lg mb-4 text-xs" style={{ backgroundColor: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.2)", color: "#F59E0B" }}>
              Admin only: Use this to correct historical invoice data. Changes are saved immediately.
            </div>
            <div className="space-y-4">
              <div>
                <label className="label-text block mb-1.5">Invoice Number *</label>
                <input
                  type="text"
                  value={editInvNumber}
                  onChange={(e) => setEditInvNumber(e.target.value)}
                  className="input-field"
                  placeholder="e.g. SGF1817"
                />
              </div>
              <div>
                <label className="label-text block mb-1.5">Customer *</label>
                <select value={editInvCustomerId} onChange={(e) => setEditInvCustomerId(parseInt(e.target.value))} className="input-field">
                  <option value={0}>Select customer...</option>
                  {/* Regular customers */}
                  {(customers || []).sort((a: any, b: any) => a.name?.localeCompare(b.name || "") || 0).map((c: any) => (
                    <option key={c.id} value={c.id}>{c.name} ({c.customerCode || ""})</option>
                  ))}
                  {/* Corporate customers */}
                  {(corporateCustomers || []).sort((a: any, b: any) => a.name?.localeCompare(b.name || "") || 0).map((c: any) => (
                    <option key={`corp-${c.id}`} value={c.id}>{c.name} (Corp)</option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label-text block mb-1.5">Invoice Date</label>
                  <input type="date" value={editInvDate} onChange={(e) => setEditInvDate(e.target.value)} className="input-field" />
                </div>
                <div>
                  <label className="label-text block mb-1.5">Status</label>
                  <select value={editInvStatus} onChange={(e) => setEditInvStatus(e.target.value)} className="input-field">
                    <option value="sent">Sent</option>
                    <option value="paid">Paid</option>
                    <option value="partially_paid">Partially Paid</option>
                    <option value="overdue">Overdue</option>
                    <option value="cancelled">Cancelled</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="label-text block mb-1.5">Payment Terms</label>
                <select value={editInvPaymentTerms} onChange={(e) => setEditInvPaymentTerms(e.target.value)} className="input-field">
                  <option value="cod">COD</option>
                  <option value="7_days">7 Days</option>
                  <option value="14_days">14 Days</option>
                  <option value="30_days">30 Days</option>
                </select>
              </div>
              <div>
                <label className="label-text block mb-1.5">VAT Rate</label>
                <select value={editInvVatRate} onChange={(e) => setEditInvVatRate(parseFloat(e.target.value))} className="input-field">
                  <option value={0.15}>15% VAT (Standard)</option>
                  <option value={0}>0% VAT Exempt (Rural / International / Export)</option>
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label-text block mb-1.5">Total (R)</label>
                  <input type="number" step="0.01" value={editInvTotal} onChange={(e) => setEditInvTotal(e.target.value)} className="input-field" />
                </div>
                <div>
                  <label className="label-text block mb-1.5">Amount Paid (R)</label>
                  <input type="number" step="0.01" value={editInvPaid} onChange={(e) => setEditInvPaid(e.target.value)} className="input-field" />
                </div>
              </div>
              <div>
                <label className="label-text block mb-1.5">Notes</label>
                <textarea value={editInvNotes} onChange={(e) => setEditInvNotes(e.target.value)} className="input-field" rows={2} />
              </div>
              <button
                onClick={() => {
                  // FIX: Allow saving Sage invoices with customerId=0.
                  // Previously: if (!editInvCustomerId) blocked all Sage invoices
                  // that had no matched customer (customerId=0 evaluates to falsy).
                  if (editInvCustomerId === undefined || editInvCustomerId === null) return;
                  const payload: any = {
                    id: editInvId,
                    data: {
                      invoiceNumber: editInvNumber,
                      customerId: editInvCustomerId,
                      invoiceDate: editInvDate ? new Date(editInvDate).toISOString() : undefined,
                      total: parseFloat(editInvTotal),
                      amountPaid: parseFloat(editInvPaid),
                      balanceDue: parseFloat(editInvTotal) - parseFloat(editInvPaid),
                      status: editInvStatus,
                      paymentTerms: editInvPaymentTerms,
                      vatRate: editInvVatRate,
                      notes: editInvNotes,
                    },
                  };
                  updateInvoice.mutate(payload);
                }}
                className="btn-primary w-full justify-center"
              >
                <Pencil className="w-4 h-4" /> Save Changes
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

