import { useState } from "react";
import { useNavigate } from "react-router";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { reloadFromStorage } from "@/lib/dataService";
import { getStorageItem, setStorageItem } from "@/lib/compressedStorage";
import { getCompanyConfig, type CompanyKey } from "@/lib/companyConfig";
import {
  Search, Plus, Pencil, Trash2, X, Users, MapPin, Mail,
  Download, Upload, FileText, Tag, DollarSign, ShieldAlert, History,
  AlertTriangle, Eye,
} from "lucide-react";

const PRICE_TIER_COLORS: Record<string, string> = {
  corporate: "#D4A843",
  bulk: "#6366F1",
  wholesale: "#4ADE80",
  retail: "#F59E0B",
};

export default function CustomersPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  const isSuperAdmin = user?.role === "super_admin";
  const myRepName = user?.name || "";
  const utils = trpc.useUtils();

  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [selectedCustomer, setSelectedCustomer] = useState<number | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [duplicateWarning, setDuplicateWarning] = useState<{ show: boolean; similar: any[]; payload: any }>({ show: false, similar: [], payload: null });
  const [showSpecialPriceForm, setShowSpecialPriceForm] = useState(false);
  const [showAuditTrail, setShowAuditTrail] = useState(false);
  const [specialPriceData, setSpecialPriceData] = useState({ stockItemId: 0, specialPrice: 0 });
  const [vatError, setVatError] = useState("");

  const [formData, setFormData] = useState({
    customerCode: "", name: "", businessName: "", contactPerson: "", phone: "", email: "",
    physicalAddress: "", city: "", province: "", postalCode: "", paymentTerms: "cod" as "cod" | "7_days" | "14_days" | "30_days",
    priceTier: "wholesale" as "corporate" | "bulk" | "wholesale" | "retail",
    salesRepName: "", vatNumber: "", vatExempt: false, notVatRegistered: false, notes: "",
    company: "sgf" as CompanyKey,
    isActive: true,
    creditLimit: "",
  });

  const { data: customers } = trpc.customer.search.useQuery({ query: search || " " });
  const { data: stats } = trpc.customer.getStats.useQuery();
  const { data: stockItems } = trpc.stock.search.useQuery({ query: " " });
  const { data: salesReps } = trpc.customer.getSalesReps.useQuery();
  const { data: auditDeletions } = trpc.audit.getCustomerDeletions.useQuery(undefined, { enabled: showAuditTrail });

  const selected = (customers || []).find((c) => c.id === selectedCustomer);
  const { data: specialPrices } = trpc.specialPrice.listByCustomer.useQuery(
    { customerId: selectedCustomer || 0 },
    { enabled: !!selectedCustomer }
  );

  const createCustomer = trpc.customer.create.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.customer.list.invalidate(); await utils.customer.search.invalidate(); await utils.customer.getStats.invalidate(); setShowForm(false); resetForm(); setImportStatus(""); },
    onError: (err: any) => { setImportStatus(`Error: ${err.message || "Failed to create customer"}`); },
  });
  const updateCustomer = trpc.customer.update.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.customer.list.invalidate(); await utils.customer.search.invalidate(); await utils.customer.getStats.invalidate(); await utils.invoice.list.invalidate(); await utils.order.list.invalidate(); setShowForm(false); setEditingId(null); setImportStatus(""); },
    onError: (err: any) => { setImportStatus(`Error: ${err.message || "Failed to update customer"}`); },
  });
  const deleteCustomer = trpc.customer.delete.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.customer.list.invalidate(); await utils.customer.search.invalidate(); await utils.customer.getStats.invalidate(); await utils.invoice.list.invalidate(); await utils.order.list.invalidate(); setSelectedCustomer(null); },
    onError: (err: any) => { alert("Failed to delete customer: " + (err.message || "Unknown error")); },
  });
  const setSpecialPrice = trpc.specialPrice.set.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.specialPrice.listByCustomer.invalidate(); setShowSpecialPriceForm(false); setSpecialPriceData({ stockItemId: 0, specialPrice: 0 }); },
  });
  const deleteSpecialPrice = trpc.specialPrice.delete.useMutation({
    onSuccess: async () => { reloadFromStorage(); await utils.specialPrice.listByCustomer.invalidate(); },
  });

  function resetForm() {
    setFormData({ customerCode: "", name: "", businessName: "", contactPerson: "", phone: "", email: "", physicalAddress: "", city: "", province: "", postalCode: "", paymentTerms: "cod", priceTier: "wholesale", salesRepName: myRepName, vatNumber: "", vatExempt: false, notVatRegistered: false, notes: "", company: "sgf", isActive: true, creditLimit: "" });
    setVatError("");
  }

  function handleEdit(cust: NonNullable<typeof customers>[0]) {
    setFormData({ customerCode: cust.customerCode, name: cust.name, businessName: cust.businessName || "", contactPerson: cust.contactPerson || "", phone: cust.phone || "", email: cust.email || "", physicalAddress: cust.physicalAddress || "", city: cust.city || "", province: cust.province || "", postalCode: cust.postalCode || "", paymentTerms: cust.paymentTerms as "cod" | "7_days" | "14_days" | "30_days", priceTier: (cust.priceTier as "corporate" | "bulk" | "wholesale" | "retail") || "wholesale", salesRepName: cust.salesRepName || "", vatNumber: cust.vatNumber || "", vatExempt: !!cust.vatExempt, notVatRegistered: !!(cust as any).notVatRegistered, notes: cust.notes || "", company: (cust.company as CompanyKey) || "sgf", isActive: cust.isActive !== false, creditLimit: cust.creditLimit != null ? String(cust.creditLimit) : "" });
    setEditingId(cust.id); setShowForm(true);
  }

  function findSimilarCustomers(name: string, code: string) {
    if (!customers) return [];
    const normName = name.trim().replace(/\s+/g, " ").toLowerCase();
    const normCode = code.trim().toLowerCase();
    return customers.filter((c) => {
      const nameSimilar = (c.name || "").trim().replace(/\s+/g, " ").toLowerCase() === normName;
      const codeSimilar = normCode && (c.customerCode || "").toLowerCase() === normCode;
      return nameSimilar || codeSimilar;
    });
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // Name is required
    if (!formData.name || formData.name.trim() === "") {
      setImportStatus("Error: Customer name is required");
      return;
    }
    // Sales rep is required for new customers
    if (!editingId && (!formData.salesRepName || formData.salesRepName.trim() === "")) {
      setImportStatus("Error: Please select a sales rep");
      return;
    }
    // VAT validation: 10 digits only, optional
    if (formData.vatNumber && !/^\d{10}$/.test(formData.vatNumber)) {
      setVatError("VAT number must be exactly 10 digits");
      return;
    }
    setVatError("");
    setImportStatus("");
    const payload: any = {
      ...formData,
      isActive: formData.isActive,
      creditLimit: formData.creditLimit === "" ? 0 : Number(formData.creditLimit),
    };
    if (editingId) {
      updateCustomer.mutate({ id: editingId, data: payload });
    } else {
      // Auto-generate customer code for new customers
      if (!payload.customerCode || payload.customerCode.trim() === "") {
        payload.customerCode = "AUTO"; // Will be replaced by backend
      }
      // Check for duplicates before creating
      const similar = findSimilarCustomers(payload.name, payload.customerCode || "");
      if (similar.length > 0) {
        setDuplicateWarning({ show: true, similar, payload });
        return;
      }
      createCustomer.mutate(payload);
    }
  }

  function handleVatChange(value: string) {
    // Only allow digits, max 10
    const digitsOnly = value.replace(/\D/g, "").slice(0, 10);
    setFormData({ ...formData, vatNumber: digitsOnly });
    if (digitsOnly.length === 10 || digitsOnly.length === 0) {
      setVatError("");
    }
  }

  async function handleExport() {
    if (!customers) return;
    const regularCustomers = customers.filter((c) => !c.isCorporate && c.priceTier !== "corporate");
    const headers = ["Customer Code", "Name", "Business Name", "Contact Person", "Phone", "Email", "Address", "City", "Province", "Payment Terms", "Price Tier", "Sales Rep", "VAT Number"];
    const rows = regularCustomers.map((c) => [c.customerCode, c.name, c.businessName || "", c.contactPerson || "", c.phone || "", c.email || "", c.physicalAddress || "", c.city || "", c.province || "", c.paymentTerms, c.priceTier || "wholesale", c.salesRepName || "", c.vatNumber || ""]);
    const XLSX = await import("xlsx");
    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Customers");
    XLSX.writeFile(wb, `customers_${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  const bulkUploadCustomers = trpc.customer.bulkUpload.useMutation({
    onSuccess: async (res: any) => {
      reloadFromStorage();
      await utils.customer.search.invalidate();
      await utils.customer.getStats.invalidate();
      const created = res?.created || 0;
      const updated = res?.updated || 0;
      if (updated > 0 && created > 0) {
        setImportStatus(`${updated} customers updated, ${created} new customers added!`);
      } else if (updated > 0) {
        setImportStatus(`${updated} customers updated!`);
      } else {
        setImportStatus(`${created} new customers added!`);
      }
      setTimeout(() => { setImportStatus(""); setShowImport(false); }, 3000);
    },
    onError: (err: any) => {
      setImportStatus(`Upload failed: ${err.message || "Unknown error"}`);
    },
  });

  const [importStatus, setImportStatus] = useState("");

  // Remove duplicate customers by name (keeps the first/original).
  // Before deleting a duplicate, re-links any invoices or orders to the kept customer.
  function removeDuplicateCustomers() {
    try {
      // Read via compressedStorage (LZ-String) — NOT raw localStorage
      const rawCustomers = getStorageItem("sgf_customers");
      const allCustomers = JSON.parse(rawCustomers);

      // Build name -> kept customer map (first occurrence wins)
      const seen = new Map<string, any>(); // normName -> kept customer
      const duplicates: any[] = []; // customers to remove
      const unique: any[] = [];     // customers to keep
      for (const cust of allCustomers) {
        const normName = (cust.name || "").toString().trim().replace(/\s+/g, " ").toLowerCase();
        if (!normName) {
          unique.push(cust);
          continue;
        }
        if (seen.has(normName)) {
          duplicates.push({ duplicate: cust, kept: seen.get(normName) });
        } else {
          seen.set(normName, cust);
          unique.push(cust);
        }
      }

      if (duplicates.length === 0) {
        alert("No duplicate customers found.");
        return;
      }

      // Read linked data via compressedStorage
      let invoices: any[] = [];
      let orders: any[] = [];
      try {
        const rawInvoices = getStorageItem("sgf_invoices");
        invoices = JSON.parse(rawInvoices);
      } catch {
        console.warn("[Customers] Could not read sgf_invoices, skipping invoice re-linking.");
      }
      try {
        const rawOrders = getStorageItem("sgf_orders");
        orders = JSON.parse(rawOrders);
      } catch {
        console.warn("[Customers] Could not read sgf_orders, skipping order re-linking.");
      }

      let reLinkedInvoices = 0;
      let reLinkedOrders = 0;

      for (const { duplicate, kept } of duplicates) {
        const dupId = duplicate.id;
        const keepId = kept.id;
        if (dupId == null || keepId == null) continue;

        // Re-link invoices
        for (const inv of invoices) {
          if (inv.customerId == dupId) {
            inv.customerId = keepId;
            inv.customer = { ...kept };
            inv.customerName = kept.name;
            inv.customerCode = kept.customerCode;
            reLinkedInvoices++;
          }
        }

        // Re-link orders (includes quotes and samples)
        for (const order of orders) {
          if (order.customerId == dupId) {
            order.customerId = keepId;
            order.customer = { ...kept };
            reLinkedOrders++;
          }
        }
      }

      // Save back via compressedStorage (handles LZ-String compression)
      setStorageItem("sgf_customers", JSON.stringify(unique));
      setStorageItem("sgf_invoices", JSON.stringify(invoices));
      setStorageItem("sgf_orders", JSON.stringify(orders));

      // Reload in-memory arrays
      reloadFromStorage(["sgf_customers", "sgf_invoices", "sgf_orders"]);

      // Refresh tRPC queries
      utils.customer.search.invalidate();
      utils.customer.getStats.invalidate();
      utils.invoice.list.invalidate();
      utils.order.list.invalidate();

      const msg = [
        `Removed ${duplicates.length} duplicate customer(s).`,
        `${unique.length} unique customers remaining.`,
        reLinkedInvoices > 0 ? `Re-linked ${reLinkedInvoices} invoice(s).` : null,
        reLinkedOrders > 0 ? `Re-linked ${reLinkedOrders} order(s).` : null,
      ].filter(Boolean).join("\n");

      alert(msg);
    } catch (e) {
      console.error("[Customers] Error removing duplicates:", e);
      alert("Error removing duplicates: " + (e instanceof Error ? e.message : String(e)));
    }
  }

  // Helper: map price tier from Excel values
  function mapPriceTier(val: string): "corporate" | "bulk" | "wholesale" | "retail" {
    const v = val.toLowerCase().trim();
    if (v.includes("corp")) return "corporate";
    if (v.includes("bulk")) return "bulk";
    if (v.includes("retail")) return "retail";
    return "wholesale"; // default
  }

  // Helper: map payment terms from Excel values
  function mapPaymentTerms(val: string): "cod" | "7_days" | "14_days" | "30_days" {
    const v = val.toLowerCase().trim();
    if (v.includes("30")) return "30_days";
    if (v.includes("14")) return "14_days";
    if (v.includes("7")) return "7_days";
    return "cod"; // default
  }

  async function handleCustomerImport(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = "";
    setImportStatus("Reading file...");

    try {
      const XLSX = await import("xlsx");
      const data = await file.arrayBuffer();
      const workbook = XLSX.read(new Uint8Array(data), { type: "array" });
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: "" }) as any[][];

      if (rows.length < 2) {
        setImportStatus("Error: File appears to be empty.");
        return;
      }

      // Find header row
      const headers = rows[0].map((h: any) => String(h).toLowerCase().trim());
      const findCol = (...names: string[]) => {
        for (const n of names) {
          const i = headers.findIndex((h) => h === n.toLowerCase() || h.includes(n.toLowerCase()));
          if (i >= 0) return i;
        }
        return -1;
      };

      // Map columns from the Excel file — supports both old and new column naming
      const colIdx = {
        name: findCol("client name", "name"),
        ref: findCol("ref", "customer code"),
        businessName: findCol("business name"),
        level: findCol("level", "price tier"),
        payment: findCol("payment", "payment terms"),
        itemSpices: findCol("item spices"),
        industry: findCol("industry"),
        group: findCol("group"),
        area: findCol("area", "province"),
        salesRep: findCol("sale rep", "sales rep"),
        contactPerson: findCol("contact person"),
        contactNumber: findCol("contact number", "phone"),
        email: findCol("email"),
        deliveryAddress: findCol("delivery address", "address"),
        city: findCol("city"),
        vatNumber: findCol("vat number"),
        contactPerson2: findCol("contact person 2"),
        contactNo2: findCol("contact no 2"),
      };

      if (colIdx.name < 0) {
        setImportStatus(`Error: Could not find "Name" column. Headers: ${headers.join(", ")}`);
        return;
      }

      const customers: any[] = [];
      for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        if (!row || row.length === 0) continue;

        const name = String(row[colIdx.name] || "").trim();
        if (!name) continue;

        // Return undefined for empty cells so bulkUpload preserves existing data
        const getVal = (idx: number) => {
          if (idx < 0) return undefined;
          const val = row[idx];
          if (val === "" || val == null) return undefined;
          return String(val).trim();
        };

        const code = getVal(colIdx.ref);
        const bizName = getVal(colIdx.businessName);
        const cPerson = getVal(colIdx.contactPerson);
        const phone = getVal(colIdx.contactNumber);
        const email = getVal(colIdx.email);
        const addr = getVal(colIdx.deliveryAddress);
        const city = getVal(colIdx.city);
        const province = getVal(colIdx.area);
        const salesRep = getVal(colIdx.salesRep);
        const vat = getVal(colIdx.vatNumber);

        // Payment terms and price tier: only update if cell has a value
        const paymentRaw = getVal(colIdx.payment);
        const tierRaw = getVal(colIdx.level);

        // Build notes from items and any extra info (legacy columns)
        const notesParts: string[] = [];
        if (colIdx.itemSpices >= 0 && row[colIdx.itemSpices]) notesParts.push(String(row[colIdx.itemSpices]));
        if (colIdx.industry >= 0 && row[colIdx.industry]) notesParts.push(`Industry: ${row[colIdx.industry]}`);
        if (colIdx.group >= 0 && row[colIdx.group]) notesParts.push(`Group: ${row[colIdx.group]}`);

        const customer: any = { name };
        if (code) customer.customerCode = code;
        if (bizName !== undefined) customer.businessName = bizName;
        if (cPerson !== undefined) customer.contactPerson = cPerson;
        if (phone !== undefined) customer.phone = phone;
        if (email !== undefined) customer.email = email;
        if (addr !== undefined) customer.physicalAddress = addr;
        if (city !== undefined) customer.city = city;
        if (province !== undefined) customer.province = province;
        if (paymentRaw !== undefined) customer.paymentTerms = mapPaymentTerms(paymentRaw);
        if (tierRaw !== undefined) customer.priceTier = mapPriceTier(tierRaw);
        if (salesRep !== undefined) customer.salesRepName = salesRep;
        if (vat !== undefined) customer.vatNumber = vat;
        if (notesParts.length > 0) customer.notes = notesParts.join(" | ");

        customers.push(customer);
      }

      if (customers.length > 0) {
        setImportStatus(`Parsed ${customers.length} customers. Processing...`);
        bulkUploadCustomers.mutate(customers);
      } else {
        setImportStatus("No valid customers found in file.");
      }
    } catch (err: any) {
      setImportStatus(`Error: ${err.message || "Could not read file"}`);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem, 3vw, 2.5rem)", letterSpacing: "-0.03em" }}>Customers</h1>
          <p className="text-[#8A8B8C] font-body text-sm mt-1">{stats?.total || 0} customers &middot; {stats?.active || 0} active</p>
        </div>
        <div className="flex gap-3 flex-wrap">
          {isAdmin && <button onClick={() => setShowAuditTrail(true)} className="btn-secondary"><History className="w-4 h-4" /> Audit Trail</button>}
          {isAdmin && <button onClick={() => { setShowImport(true); setImportStatus(""); }} className="btn-secondary"><Upload className="w-4 h-4" /> Import Customers</button>}
          {isAdmin && <button onClick={removeDuplicateCustomers} className="btn-secondary" style={{ borderColor: "rgba(239,68,68,0.3)", color: "#EF4444" }} title="Remove customers with duplicate names"><Trash2 className="w-4 h-4" /> Remove Duplicates</button>}
          {isAdmin && <button onClick={handleExport} className="btn-secondary"><Download className="w-4 h-4" /> Export</button>}
          <button onClick={() => { setShowForm(true); resetForm(); setEditingId(null); }} className="btn-primary"><Plus className="w-4 h-4" /> Add Customer</button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="card-surface p-4"><div className="label-text mb-1">TOTAL</div><div className="stat-number">{stats?.total || 0}</div></div>
        <div className="card-surface p-4"><div className="label-text mb-1">ACTIVE</div><div className="stat-number" style={{ color: "#4ADE80" }}>{stats?.active || 0}</div></div>
        <div className="card-surface p-4"><div className="label-text mb-1">NEW THIS MONTH</div><div className="stat-number" style={{ color: "#D4A843" }}>{stats?.thisMonth || 0}</div></div>
        <div className="card-surface p-4"><div className="label-text mb-1">30-DAY ACCOUNTS</div><div className="stat-number" style={{ color: "#6366F1" }}>{(customers || []).filter((c) => c.paymentTerms === "30_days").length}</div></div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        <div className="lg:col-span-2 space-y-4">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#8A8B8C]" />
            <input type="text" placeholder="Search customers..." value={search} onChange={(e) => setSearch(e.target.value)} className="input-field pl-10 w-full" />
          </div>
          <div className="space-y-3 max-h-[600px] overflow-y-auto pr-1">
            {(customers || []).sort((a: any, b: any) => a.name?.localeCompare(b.name || "") || 0).map((cust) => (
              <div key={cust.id} onClick={() => setSelectedCustomer(cust.id)} className="card-surface p-4 cursor-pointer transition-all" style={{ borderLeft: selectedCustomer === cust.id ? "3px solid #D4A843" : "3px solid transparent", backgroundColor: selectedCustomer === cust.id ? "rgba(212, 168, 67, 0.08)" : undefined }}>
                <div className="flex items-start justify-between">
                  <div className="flex-1 min-w-0">
                    <h3 className="font-display font-medium text-white text-sm truncate">{cust.name}</h3>
                    <p className="text-xs text-[#8A8B8C] font-body truncate">{cust.businessName || "No business name"}</p>
                    <div className="flex items-center gap-3 mt-2 flex-wrap">
                      <span className="flex items-center gap-1 text-xs text-[#8A8B8C]"><MapPin className="w-3 h-3" /> {cust.city || "N/A"}</span>
                      <span className="text-xs font-mono-data" style={{ color: PRICE_TIER_COLORS[cust.priceTier] || "#8A8B8C" }}>{cust.priceTier?.toUpperCase() || "WHOLESALE"}</span>
                      {cust.salesRepName && <span className="text-xs" style={{ color: "#6366F1" }}>Rep: {cust.salesRepName}</span>}
                    </div>
                  </div>
                  <span className="status-badge text-xs flex-shrink-0 ml-2" style={{ backgroundColor: cust.paymentTerms === "cod" ? "rgba(245, 158, 11, 0.12)" : cust.paymentTerms === "30_days" ? "rgba(99, 102, 241, 0.12)" : "rgba(74, 222, 128, 0.12)", color: cust.paymentTerms === "cod" ? "#F59E0B" : cust.paymentTerms === "30_days" ? "#6366F1" : "#4ADE80" }}>{(cust.paymentTerms || "cod").replace("_", " ").toUpperCase()}</span>
                </div>
              </div>
            ))}
            {(!customers || customers.length === 0) && <div className="card-surface p-8 text-center text-[#8A8B8C] font-body"><Users className="w-12 h-12 mx-auto mb-3 opacity-30" />No customers found</div>}
          </div>
        </div>

        <div className="lg:col-span-3">
          {selected ? (
            <div className="space-y-4">
              <div className="card-surface p-6">
                <div className="flex items-start justify-between mb-6">
                  <div>
                    <h2 className="font-display font-semibold text-white text-xl">{selected.name}</h2>
                    <p className="text-[#8A8B8C] font-body text-sm">{selected.businessName}</p>
                    <div className="flex items-center gap-2 mt-2">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${selected.isActive !== false ? "bg-[rgba(74,222,128,0.12)] text-[#4ADE80]" : "bg-[rgba(239,68,68,0.12)] text-[#EF4444]"}`}>
                        {selected.isActive !== false ? "ACTIVE" : "INACTIVE"}
                      </span>
                      {selected.creditLimit > 0 && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-medium bg-[rgba(99,102,241,0.12)] text-[#818CF8]">
                          Credit: R {Number(selected.creditLimit).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() => navigate(`/customer/${selected.id}`)}
                      className="p-2 rounded-lg hover:bg-[#D4A843]/10 text-[#D4A843] transition-colors"
                      title="View full profile"
                    >
                      <Eye className="w-4 h-4" />
                    </button>
                    {isAdmin && (
                      <button
                        onClick={() => {
                          const newStatus = selected.isActive !== false ? false : true;
                          updateCustomer.mutate({ id: selected.id, data: { isActive: newStatus } });
                        }}
                        className={`btn-secondary text-xs ${selected.isActive !== false ? "hover:text-[#EF4444]" : "hover:text-[#4ADE80]"}`}
                        title={selected.isActive !== false ? "Deactivate customer" : "Reactivate customer"}
                      >
                        {selected.isActive !== false ? "Deactivate" : "Reactivate"}
                      </button>
                    )}
                    {isAdmin && <button onClick={() => handleEdit(selected)} className="btn-secondary text-xs"><Pencil className="w-3 h-3" /> Edit</button>}
                    {isAdmin && <button onClick={() => { if (confirm("Delete this customer?")) deleteCustomer.mutate({ id: selected.id }); }} className="btn-secondary text-xs hover:text-[#EF4444]"><Trash2 className="w-3 h-3" /></button>}
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-6">
                  <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><FileText className="w-3 h-3" /> Customer Code</div><div className="text-white text-sm font-body font-mono-data">{selected.customerCode}</div></div>
                  <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><Mail className="w-3 h-3" /> Email</div><div className="text-white text-sm font-body">{selected.email || "N/A"}</div></div>
                  <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><MapPin className="w-3 h-3" /> Address</div><div className="text-white text-sm font-body">{selected.physicalAddress || "N/A"}<br />{selected.city}, {selected.province} {selected.postalCode}</div></div>
                  <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><DollarSign className="w-3 h-3" /> Price Tier</div><div className="text-sm font-body font-semibold" style={{ color: PRICE_TIER_COLORS[selected.priceTier] || "#E8E8E9" }}>{selected.priceTier?.toUpperCase() || "WHOLESALE"}</div></div>
                  <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><FileText className="w-3 h-3" /> Company</div><div className="text-sm font-body font-semibold" style={{ color: selected.company === "recircle" ? "#3B82F6" : "#D4A843" }}>{selected.company === "recircle" ? "Recircle SA" : "Supreme Global Foods"}</div></div>
                  <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><Tag className="w-3 h-3" /> Payment Terms</div><div className="text-white text-sm font-body">{(selected.paymentTerms || "cod").replace("_", " ").toUpperCase()}</div></div>
                  <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><UserIcon className="w-3 h-3" /> Sales Rep</div><div className="text-white text-sm font-body">{selected.salesRepName || "Unassigned"}</div></div>
                </div>
                {selected.notes && <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="text-[#8A8B8C] text-xs mb-1">Notes</div><div className="text-white text-sm font-body">{selected.notes}</div></div>}
                {selected.vatNumber && <div className="mt-3 p-3 rounded-lg" style={{ backgroundColor: "rgba(212, 168, 67, 0.08)" }}><div className="text-[#D4A843] text-xs mb-1">VAT Number</div><div className="text-white text-sm font-body">{selected.vatNumber}</div></div>}
              </div>

              {/* Special Prices */}
              <div className="card-surface p-6">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="font-display font-semibold text-white flex items-center gap-2"><Tag className="w-4 h-4 text-[#D4A843]" /> Special Prices</h3>
                  <button onClick={() => setShowSpecialPriceForm(true)} className="btn-primary text-xs"><Plus className="w-3 h-3" /> Add Special Price</button>
                </div>
                {(specialPrices || []).length === 0 ? (
                  <div className="text-center py-4 text-[#8A8B8C] font-body text-sm">No special prices set for this customer</div>
                ) : (
                  <div className="space-y-2">
                    {(specialPrices || []).map((sp) => (
                      <div key={sp.id} className="flex items-center justify-between p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}>
                        <div>
                          <div className="text-sm text-white font-body">{sp.stockItem?.productName || "Unknown Product"}</div>
                          <div className="text-xs text-[#8A8B8C] font-mono-data">{sp.stockItem?.productCode}</div>
                        </div>
                        <div className="flex items-center gap-4">
                          <div className="text-right">
                            <div className="text-xs text-[#8A8B8C] line-through">R {Number(sp.stockItem?.wholesalePrice).toFixed(2)}</div>
                            <div className="text-sm font-display font-semibold" style={{ color: "#D4A843" }}>R {Number(sp.specialPrice).toFixed(2)}</div>
                          </div>
                          <button onClick={() => { if (confirm("Remove special price?")) deleteSpecialPrice.mutate({ id: sp.id }); }} className="p-1 hover:text-[#EF4444] cursor-pointer"><X className="w-4 h-4 text-[#8A8B8C]" /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="card-surface p-12 text-center"><Users className="w-16 h-16 mx-auto mb-4 opacity-20" style={{ color: "#D4A843" }} /><p className="text-[#8A8B8C] font-body">Select a customer to view details and manage special prices</p></div>
          )}
        </div>
      </div>

      {/* Customer Form Dialog */}
      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-8 max-w-xl w-full mx-4 max-h-[90vh] overflow-y-auto" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-6">
              <h2 className="font-display font-semibold text-white text-xl">{editingId ? (isAdmin ? "Edit Customer" : "View Customer (Admin Only)") : "Add Customer"}</h2>
              <button onClick={() => setShowForm(false)} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>
            {editingId && !isAdmin ? (
              <div className="text-center py-8">
                <ShieldAlert className="w-12 h-12 mx-auto mb-3" style={{ color: "#F59E0B" }} />
                <p className="text-[#E8E8E9] font-body">Only administrators can edit or delete customers.</p>
                <p className="text-[#8A8B8C] font-body text-sm mt-2">Please contact your admin to make changes.</p>
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-4">
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="label-text block mb-1.5">Customer Code {editingId ? "" : "(Auto)"}</label>
                    <input type="text" value={formData.customerCode} onChange={(e) => setFormData({ ...formData, customerCode: e.target.value })} className="input-field" required={!!editingId} placeholder={editingId ? "" : "Auto-generated"} readOnly={!editingId} style={{ backgroundColor: editingId ? undefined : "#0A0A0B" }} />
                  </div>
                  <div>
                    <label className="label-text block mb-1.5">Sales Rep *</label>
                    <select value={formData.salesRepName} onChange={(e) => setFormData({ ...formData, salesRepName: e.target.value })} className="input-field" required>
                      <option value="">Select rep...</option>
                      {(salesReps || []).map((rep: string) => <option key={rep} value={rep}>{rep}</option>)}
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div><label className="label-text block mb-1.5">Price Tier</label><select value={formData.priceTier} onChange={(e) => setFormData({ ...formData, priceTier: e.target.value as "corporate" | "bulk" | "wholesale" | "retail" })} className="input-field"><option value="corporate">Corporate</option><option value="bulk">Bulk</option><option value="wholesale">Wholesale</option><option value="retail">Retail</option></select></div>
                  <div><label className="label-text block mb-1.5">Payment Terms</label><select value={formData.paymentTerms} onChange={(e) => setFormData({ ...formData, paymentTerms: e.target.value as "cod" | "7_days" | "14_days" | "30_days" })} className="input-field"><option value="cod">COD</option><option value="7_days">7 Days</option><option value="14_days">14 Days</option><option value="30_days">30 Days</option></select></div>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="label-text block mb-1.5">Approved Credit Limit <span className="text-[#8A8B8C] font-normal">(0 = no limit)</span></label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={formData.creditLimit}
                      onChange={(e) => setFormData({ ...formData, creditLimit: e.target.value })}
                      className="input-field"
                      placeholder="e.g. 5000"
                      readOnly={!isSuperAdmin}
                      style={{ backgroundColor: !isSuperAdmin ? "#0A0A0B" : undefined }}
                      title={!isSuperAdmin ? "Only Super Admin can edit credit limits" : ""}
                    />
                  </div>
                  <div className="flex items-center gap-3 pt-6">
                    <input
                      type="checkbox"
                      id="isActive"
                      checked={formData.isActive}
                      onChange={(e) => setFormData({ ...formData, isActive: e.target.checked })}
                      className="w-4 h-4 accent-[#D4A843] cursor-pointer"
                    />
                    <label htmlFor="isActive" className="label-text cursor-pointer">Account Active</label>
                  </div>
                </div>
                <div><label className="label-text block mb-1.5">Company</label><select value={formData.company} onChange={(e) => setFormData({ ...formData, company: e.target.value as CompanyKey })} className="input-field"><option value="sgf">Supreme Global Foods</option><option value="recircle">Recircle SA</option></select></div>
                <div><label className="label-text block mb-1.5">Name *</label><input type="text" value={formData.name} onChange={(e) => setFormData({ ...formData, name: e.target.value })} className="input-field" required /></div>
                <div className="grid grid-cols-2 gap-4">
                  <div><label className="label-text block mb-1.5">Business Name</label><input type="text" value={formData.businessName} onChange={(e) => setFormData({ ...formData, businessName: e.target.value })} className="input-field" /></div>
                  <div><label className="label-text block mb-1.5">Contact Person</label><input type="text" value={formData.contactPerson} onChange={(e) => setFormData({ ...formData, contactPerson: e.target.value })} className="input-field" /></div>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div><label className="label-text block mb-1.5">Phone</label><input type="text" value={formData.phone} onChange={(e) => setFormData({ ...formData, phone: e.target.value })} className="input-field" /></div>
                  <div><label className="label-text block mb-1.5">Email</label><input type="email" value={formData.email} onChange={(e) => setFormData({ ...formData, email: e.target.value })} className="input-field" /></div>
                </div>
                <div><label className="label-text block mb-1.5">Physical Address</label><textarea value={formData.physicalAddress} onChange={(e) => setFormData({ ...formData, physicalAddress: e.target.value })} className="input-field" rows={2} /></div>
                <div className="grid grid-cols-3 gap-4"><div><label className="label-text block mb-1.5">City</label><input type="text" value={formData.city} onChange={(e) => setFormData({ ...formData, city: e.target.value })} className="input-field" /></div><div><label className="label-text block mb-1.5">Province</label><input type="text" value={formData.province} onChange={(e) => setFormData({ ...formData, province: e.target.value })} className="input-field" /></div><div><label className="label-text block mb-1.5">Postal Code</label><input type="text" value={formData.postalCode} onChange={(e) => setFormData({ ...formData, postalCode: e.target.value })} className="input-field" /></div></div>
                <div>
                  <label className="label-text block mb-1.5">VAT Number <span className="text-[#8A8B8C] font-normal">(10 digits, optional)</span></label>
                  <input type="text" value={formData.vatNumber} onChange={(e) => handleVatChange(e.target.value)} className={`input-field ${vatError ? "border-red-500" : ""}`} maxLength={10} placeholder="0123456789" />
                  {vatError && <p className="text-[#EF4444] text-xs mt-1">{vatError}</p>}
                </div>
                <div className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    id="vatExempt"
                    checked={formData.vatExempt}
                    onChange={(e) => setFormData({ ...formData, vatExempt: e.target.checked })}
                    className="w-4 h-4 accent-[#D4A843] cursor-pointer"
                  />
                  <label htmlFor="vatExempt" className="label-text cursor-pointer">
                    VAT Exempt <span className="text-[#8A8B8C] font-normal">(rural / international / export customer — 0% VAT on invoices)</span>
                  </label>
                </div>
                <div className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    id="notVatRegistered"
                    checked={formData.notVatRegistered}
                    onChange={(e) => setFormData({ ...formData, notVatRegistered: e.target.checked })}
                    className="w-4 h-4 accent-[#D4A843] cursor-pointer"
                  />
                  <label htmlFor="notVatRegistered" className="label-text cursor-pointer">
                    Customer is not VAT registered with SARS <span className="text-[#8A8B8C] font-normal">(no VAT number on file — VAT is still charged normally on invoices)</span>
                  </label>
                </div>
                <div><label className="label-text block mb-1.5">Notes</label><textarea value={formData.notes} onChange={(e) => setFormData({ ...formData, notes: e.target.value })} className="input-field" rows={3} /></div>
                <button type="submit" className="btn-primary w-full justify-center">{editingId ? "Update" : "Add"} Customer</button>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Audit Trail Dialog */}
      {showAuditTrail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-8 max-w-3xl w-full mx-4 max-h-[90vh] overflow-y-auto" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-6">
              <h2 className="font-display font-semibold text-white text-xl flex items-center gap-2"><History className="w-5 h-5 text-[#D4A843]" /> Customer Audit Trail</h2>
              <button onClick={() => setShowAuditTrail(false)} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>
            <div className="space-y-3">
              {(auditDeletions || []).length === 0 && <div className="text-center py-8 text-[#8A8B8C] font-body">No audit records found</div>}
              {(auditDeletions || []).map((entry: any) => (
                <div key={entry.id} className="p-4 rounded-lg" style={{ backgroundColor: "#0A0A0B", borderLeft: "3px solid #EF4444" }}>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono-data text-[#EF4444]">{entry.action}</span>
                    <span className="text-xs text-[#8A8B8C]">{new Date(entry.createdAt).toLocaleString("en-ZA")}</span>
                  </div>
                  <p className="text-sm text-[#E8E8E9] font-body mt-1">{entry.details}</p>
                  <p className="text-xs text-[#8A8B8C] mt-1">By: {entry.userName}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Import Dialog */}
      {showImport && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-8 max-w-md w-full mx-4" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-6"><h2 className="font-display font-semibold text-white text-xl">Import Customers</h2><button onClick={() => setShowImport(false)} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button></div>
            <input type="file" accept=".xlsx,.csv" onChange={handleCustomerImport} className="hidden" id="customer-csv-import" />
            <label htmlFor="customer-csv-import" className="border-2 border-dashed rounded-xl p-8 text-center mb-4 block cursor-pointer" style={{ borderColor: "#D4A843", backgroundColor: "rgba(212, 168, 67, 0.05)" }}>
              <Upload className="w-12 h-12 mx-auto mb-4" style={{ color: "#D4A843" }} />
              <p className="text-[#E8E8E9] font-body text-sm mb-2">Tap here to browse for Excel file</p>
              <p className="text-[#8A8B8C] text-xs font-body">Supports: Excel (.xlsx) and CSV</p>
            </label>
            <div className="text-xs text-[#8A8B8C] font-body space-y-1 mb-4">
              <p>Expected columns: Client name, Ref, Level, Payment, Item Spices, Industry, Group, Area, Sale Rep, Contact Person, Contact Number, Email, Delivery Address</p>
              <p>Existing customers are matched by Ref code and updated. New Ref codes create new customers.</p>
            </div>
            {importStatus && (
              <div className={`p-3 rounded-lg text-sm font-body ${importStatus.includes("updated") || importStatus.includes("added") ? "text-[#4ADE80]" : importStatus.includes("Error") || importStatus.includes("failed") ? "text-[#EF4444]" : "text-[#D4A843]"}`} style={{ backgroundColor: importStatus.includes("updated") || importStatus.includes("added") ? "rgba(74,222,128,0.08)" : importStatus.includes("Error") || importStatus.includes("failed") ? "rgba(239,68,68,0.08)" : "rgba(212,168,67,0.08)" }}>
                {importStatus}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Special Price Dialog */}
      {showSpecialPriceForm && selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.7)" }}>
          <div className="card-surface p-8 max-w-md w-full mx-4" style={{ borderRadius: 16 }}>
            <div className="flex items-center justify-between mb-6"><h2 className="font-display font-semibold text-white text-xl">Add Special Price for {selected.name}</h2><button onClick={() => setShowSpecialPriceForm(false)} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button></div>
            <form onSubmit={(e) => { e.preventDefault(); if (specialPriceData.stockItemId === 0) return; setSpecialPrice.mutate({ customerId: selected.id, stockItemId: specialPriceData.stockItemId, specialPrice: specialPriceData.specialPrice }); }} className="space-y-4">
              <div>
                <label className="label-text block mb-1.5">Product *</label>
                <select value={specialPriceData.stockItemId} onChange={(e) => setSpecialPriceData({ ...specialPriceData, stockItemId: parseInt(e.target.value) })} className="input-field" required>
                  <option value={0}>Select product...</option>
                  {(stockItems || []).map((s) => <option key={s.id} value={s.id}>{s.productName} (Wholesale: R {Number(s.wholesalePrice).toFixed(2)})</option>)}
                </select>
              </div>
              <div>
                <label className="label-text block mb-1.5">Special Price (R) *</label>
                <input type="number" step="0.01" value={specialPriceData.specialPrice} onChange={(e) => setSpecialPriceData({ ...specialPriceData, specialPrice: parseFloat(e.target.value) || 0 })} className="input-field" required min={0} />
              </div>
              <button type="submit" className="btn-primary w-full justify-center">Save Special Price</button>
            </form>
          </div>
        </div>
      )}

      {/* Duplicate Warning Modal */}
      {duplicateWarning.show && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: "rgba(0,0,0,0.8)" }}>
          <div className="card-surface p-6 max-w-lg w-full mx-4" style={{ borderRadius: 16, border: "1px solid rgba(239,68,68,0.3)" }}>
            <div className="flex items-center gap-3 mb-4">
              <div className="p-2 rounded-full bg-[#EF4444]/10">
                <AlertTriangle className="w-6 h-6 text-[#EF4444]" />
              </div>
              <h2 className="font-display font-semibold text-white text-xl">Similar Customer(s) Found</h2>
            </div>
            <p className="text-sm text-[#9CA3AF] font-body mb-4">
              A customer with a similar name or code already exists. Creating a duplicate may overwrite existing data.
            </p>
            <div className="space-y-2 mb-6">
              {duplicateWarning.similar.map((c: any) => (
                <div key={c.id} className="flex items-center justify-between p-3 rounded-lg bg-[#0a0a0a] border" style={{ borderColor: "rgba(255,255,255,0.05)" }}>
                  <div>
                    <p className="text-sm font-body text-[#F5F5F0]">{c.name}</p>
                    <p className="text-xs text-[#9CA3AF]">{c.customerCode || "No code"} · {c.city || "No city"}</p>
                  </div>
                  <button onClick={() => navigate(`/customer/${c.id}`)} className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#D4A843]/10 text-[#D4A843] text-xs font-body hover:bg-[#D4A843]/20 transition-colors">
                    <Eye className="w-3 h-3" />
                    View
                  </button>
                </div>
              ))}
            </div>
            <div className="flex gap-3">
              <button onClick={() => setDuplicateWarning({ show: false, similar: [], payload: null })} className="flex-1 py-2.5 rounded-lg border text-sm font-body transition-colors" style={{ borderColor: "rgba(255,255,255,0.1)", color: "#9CA3AF" }}>
                Cancel
              </button>
              <button onClick={() => { createCustomer.mutate(duplicateWarning.payload); setDuplicateWarning({ show: false, similar: [], payload: null }); }} className="flex-1 py-2.5 rounded-lg bg-[#D4A843] text-black text-sm font-body font-semibold hover:bg-[#D4A843]/90 transition-colors">
                Create Anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Inline icon component for user/sales rep
function UserIcon(props: any) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>
    </svg>
  );
}