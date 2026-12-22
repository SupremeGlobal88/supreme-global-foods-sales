import { useState, useMemo } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { useRole } from "@/hooks/useRole";
import { useNavigate } from "react-router";
import { Search, Plus, X, Pencil, Trash2, Users, Eye, MapPin, Mail, Phone, DollarSign, Tag, FileText, User as UserIcon, ArrowRight } from "lucide-react";
import { reloadFromStorage } from "@/lib/dataService";
import { useCompany } from "@/contexts/CompanyContext";
import type { CompanyKey } from "@/contexts/CompanyContext";

const PRICE_TIER_COLORS: Record<string, string> = { corporate: "#D4A843", bulk: "#06B6D4", wholesale: "#818CF8", retail: "#F59E0B" };

export default function CustomersPage() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { isAdmin, isSalesRep } = useRole();
  const { company: activeCompany } = useCompany();

  const utils = trpc.useUtils();
  const { data: customerList, isLoading } = trpc.customer.list.useQuery();
  const createCustomer = trpc.customer.create.useMutation({ onSuccess: async () => { reloadFromStorage(); await utils.customer.list.invalidate(); } });
  const updateCustomer = trpc.customer.update.useMutation({ onSuccess: async () => { reloadFromStorage(); await utils.customer.list.invalidate(); } });
  const deleteCustomer = trpc.customer.delete.useMutation({ onSuccess: async () => { reloadFromStorage(); await utils.customer.list.invalidate(); } });

  const [search, setSearch] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [selectedCustomer, setSelectedCustomer] = useState<number | null>(null);
  const [formData, setFormData] = useState({
    customerCode: "", name: "", businessName: "", contactPerson: "", phone: "", email: "",
    physicalAddress: "", city: "", province: "", postalCode: "",
    paymentTerms: "cod" as "cod" | "7_days" | "14_days" | "30_days",
    priceTier: "wholesale" as "corporate" | "bulk" | "wholesale" | "retail",
    salesRepName: "", vatNumber: "", vatExempt: false, notVatRegistered: false, notes: "",
    company: "sgf" as CompanyKey,
    isActive: true,
    creditLimit: "",
  });

  const customers = useMemo(() => {
    let list = customerList || [];
    // Company filter: non-admins only see customers of their active company
    if (!isAdmin) list = list.filter((c: any) => (c.company || "sgf") === activeCompany);
    if (isSalesRep && user?.name) list = list.filter((c: any) => c.salesRepName === user.name);
    if (search) list = list.filter((c: any) => c.name?.toLowerCase().includes(search.toLowerCase()) || c.businessName?.toLowerCase().includes(search.toLowerCase()) || c.customerCode?.includes(search));
    return list;
  }, [customerList, search, isSalesRep, user, isAdmin, activeCompany]);

  const selected = customers.find((c: any) => c.id === selectedCustomer);

  const myRepName = user?.role === "sales_rep" || user?.role === "sales_manager" ? user.name : "";

  function resetForm() {
    setFormData({ customerCode: "", name: "", businessName: "", contactPerson: "", phone: "", email: "", physicalAddress: "", city: "", province: "", postalCode: "", paymentTerms: "cod", priceTier: "wholesale", salesRepName: myRepName, vatNumber: "", vatExempt: false, notVatRegistered: false, notes: "", company: "sgf", isActive: true, creditLimit: "" });
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const payload: any = { ...formData, creditLimit: formData.creditLimit === "" ? 0 : Number(formData.creditLimit) };
    if (editingId) {
      updateCustomer.mutate({ id: editingId, data: payload });
    } else {
      createCustomer.mutate(payload);
    }
    resetForm(); setShowForm(false); setEditingId(null);
  }

  function handleEdit(cust: any) {
    setEditingId(cust.id);
    setFormData({ customerCode: cust.customerCode, name: cust.name, businessName: cust.businessName || "", contactPerson: cust.contactPerson || "", phone: cust.phone || "", email: cust.email || "", physicalAddress: cust.physicalAddress || "", city: cust.city || "", province: cust.province || "", postalCode: cust.postalCode || "", paymentTerms: cust.paymentTerms as "cod" | "7_days" | "14_days" | "30_days", priceTier: (cust.priceTier as "corporate" | "bulk" | "wholesale" | "retail") || "wholesale", salesRepName: cust.salesRepName || "", vatNumber: cust.vatNumber || "", vatExempt: !!cust.vatExempt, notVatRegistered: !!(cust as any).notVatRegistered, notes: cust.notes || "", company: (cust.company as CompanyKey) || "sgf", isActive: cust.isActive !== false, creditLimit: cust.creditLimit != null ? String(cust.creditLimit) : "" });
    setShowForm(true);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem,3vw,2.5rem)", letterSpacing: "-0.03em" }}>Customers</h1>
          <p className="text-[#8A8B8C] font-body text-sm mt-1">{customers.length} customers &middot; {isSalesRep ? "Your customers" : isAdmin ? "All customers" : "Team view"}</p>
        </div>
        {isAdmin && (
          <button onClick={() => { resetForm(); setEditingId(null); setShowForm(true); }} className="btn-primary">
            <Plus className="w-4 h-4" /> Add Customer
          </button>
        )}
      </div>

      {/* Add/Edit Form Modal */}
      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: "rgba(0,0,0,0.8)" }}>
          <div className="card-surface p-6 max-w-2xl w-full max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between mb-6">
              <h2 className="font-display font-semibold text-white text-xl">{editingId ? "Edit Customer" : "Add New Customer"}</h2>
              <button onClick={() => { setShowForm(false); setEditingId(null); }} className="cursor-pointer"><X className="w-5 h-5 text-[#8A8B8C]" /></button>
            </div>
            <form onSubmit={handleSubmit} className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div><label className="label-text block mb-1.5">Customer Code *</label><input type="text" value={formData.customerCode} onChange={(e) => setFormData({ ...formData, customerCode: e.target.value })} className="input-field" required /></div>
              <div><label className="label-text block mb-1.5">Customer Name *</label><input type="text" value={formData.name} onChange={(e) => setFormData({ ...formData, name: e.target.value })} className="input-field" required /></div>
              <div><label className="label-text block mb-1.5">Business Name</label><input type="text" value={formData.businessName} onChange={(e) => setFormData({ ...formData, businessName: e.target.value })} className="input-field" /></div>
              <div><label className="label-text block mb-1.5">Contact Person</label><input type="text" value={formData.contactPerson} onChange={(e) => setFormData({ ...formData, contactPerson: e.target.value })} className="input-field" /></div>
              <div><label className="label-text block mb-1.5">Phone *</label><input type="tel" value={formData.phone} onChange={(e) => setFormData({ ...formData, phone: e.target.value })} className="input-field" required /></div>
              <div><label className="label-text block mb-1.5">Email</label><input type="email" value={formData.email} onChange={(e) => setFormData({ ...formData, email: e.target.value })} className="input-field" /></div>
              <div className="sm:col-span-2"><label className="label-text block mb-1.5">Physical Address</label><textarea value={formData.physicalAddress} onChange={(e) => setFormData({ ...formData, physicalAddress: e.target.value })} className="input-field" rows={2} /></div>
              <div><label className="label-text block mb-1.5">City</label><input type="text" value={formData.city} onChange={(e) => setFormData({ ...formData, city: e.target.value })} className="input-field" /></div>
              <div><label className="label-text block mb-1.5">Province</label><input type="text" value={formData.province} onChange={(e) => setFormData({ ...formData, province: e.target.value })} className="input-field" /></div>
              <div><label className="label-text block mb-1.5">Postal Code</label><input type="text" value={formData.postalCode} onChange={(e) => setFormData({ ...formData, postalCode: e.target.value })} className="input-field" /></div>
              <div>
                <label className="label-text block mb-1.5">Payment Terms</label>
                <select value={formData.paymentTerms} onChange={(e) => setFormData({ ...formData, paymentTerms: e.target.value as any })} className="input-field">
                  <option value="cod">C.O.D</option>
                  <option value="7_days">7 Days</option>
                  <option value="14_days">14 Days</option>
                  <option value="30_days">30 Days</option>
                </select>
              </div>
              <div>
                <label className="label-text block mb-1.5">Price Tier</label>
                <select value={formData.priceTier} onChange={(e) => setFormData({ ...formData, priceTier: e.target.value as any })} className="input-field">
                  <option value="retail">Retail</option>
                  <option value="wholesale">Wholesale</option>
                  <option value="bulk">Bulk</option>
                  <option value="corporate">Corporate</option>
                </select>
              </div>
              <div>
                <label className="label-text block mb-1.5">Company</label>
                <select value={formData.company} onChange={(e) => setFormData({ ...formData, company: e.target.value as CompanyKey })} className="input-field">
                  <option value="sgf">Supreme Global Foods</option>
                  <option value="rc">Recircle SA</option>
                </select>
              </div>
              <div>
                <label className="label-text block mb-1.5">Sales Rep</label>
                <select value={formData.salesRepName} onChange={(e) => setFormData({ ...formData, salesRepName: e.target.value })} className="input-field">
                  <option value="">Select Rep</option>
                  {[...new Set((customerList || []).map((c: any) => c.salesRepName).filter(Boolean))].map((rep: any) => (
                    <option key={rep} value={rep}>{rep}</option>
                  ))}
                  {formData.salesRepName && ![...new Set((customerList || []).map((c: any) => c.salesRepName).filter(Boolean))].includes(formData.salesRepName) && (
                    <option value={formData.salesRepName}>{formData.salesRepName}</option>
                  )}
                </select>
              </div>
              <div><label className="label-text block mb-1.5">VAT Number</label><input type="text" value={formData.vatNumber} onChange={(e) => setFormData({ ...formData, vatNumber: e.target.value })} className="input-field" /></div>
              <div><label className="label-text block mb-1.5">Credit Limit (R)</label><input type="number" value={formData.creditLimit} onChange={(e) => setFormData({ ...formData, creditLimit: e.target.value })} className="input-field" placeholder="0" /></div>
              <div className="sm:col-span-2 space-y-2">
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
              </div>
              <div className="sm:col-span-2"><label className="label-text block mb-1.5">Notes</label><textarea value={formData.notes} onChange={(e) => setFormData({ ...formData, notes: e.target.value })} className="input-field" rows={2} /></div>
              <div className="sm:col-span-2 flex gap-3 pt-2">
                <button type="submit" className="btn-primary flex-1 justify-center">{editingId ? "Update Customer" : "Create Customer"}</button>
                <button type="button" onClick={() => { setShowForm(false); setEditingId(null); }} className="btn-secondary">Cancel</button>
              </div>
            </form>
          </div>
        </div>
      )}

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
                  <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><Phone className="w-3 h-3" /> Phone</div><div className="text-white text-sm font-body">{selected.phone || "N/A"}</div></div>
                  <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><FileText className="w-3 h-3" /> VAT Number</div><div className="text-white text-sm font-body font-mono-data">{selected.vatNumber || "N/A"}</div></div>
                  {selected.creditLimit > 0 && (
                    <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><DollarSign className="w-3 h-3" /> Credit Limit</div><div className="text-white text-sm font-body">R {Number(selected.creditLimit).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}</div></div>
                  )}
                  {selected.vatExempt && (
                    <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><FileText className="w-3 h-3" /> VAT Status</div><div className="text-sm font-body font-semibold text-[#F59E0B]">VAT EXEMPT</div></div>
                  )}
                  {(selected as any).notVatRegistered && (
                    <div className="p-3 rounded-lg" style={{ backgroundColor: "#0A0A0B" }}><div className="flex items-center gap-2 text-[#8A8B8C] text-xs mb-1"><FileText className="w-3 h-3" /> VAT Status</div><div className="text-sm font-body font-semibold text-[#8A8B8C]">NOT VAT REGISTERED WITH SARS</div></div>
                  )}
                </div>

                {selected.notes && (
                  <div className="p-3 rounded-lg mb-4" style={{ backgroundColor: "#0A0A0B" }}>
                    <div className="text-[#8A8B8C] text-xs mb-1">Notes</div>
                    <div className="text-sm font-body whitespace-pre-wrap">{selected.notes}</div>
                  </div>
                )}

                <div className="flex justify-end pt-2 border-t border-[#1A1B1C]">
                  <button onClick={() => navigate(`/customer/${selected.id}`)} className="text-[#D4A843] text-sm font-medium flex items-center gap-1.5 hover:opacity-80 cursor-pointer">
                    View Full Profile <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="card-surface p-12 text-center text-[#8A8B8C] font-body">
              <Users className="w-16 h-16 mx-auto mb-4 opacity-30" />
              <p>Select a customer from the list to view details</p>
            </div>
          )}
        </div>
      </div>

      {isLoading && (
        <div className="text-center text-[#8A8B8C] py-4">Loading customers...</div>
      )}
    </div>
  );
}
