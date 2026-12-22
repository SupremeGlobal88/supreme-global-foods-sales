import { useState } from "react";
import { trpc } from "@/providers/trpc";
import { useAuth } from "@/hooks/useAuth";
import { reloadFromStorage, dataService } from "@/lib/dataService";
import { pushOrder } from "@/lib/firebaseSync";
import {
  Lock, Banknote, CheckCircle, AlertTriangle, X, Camera,
  MessageCircle, Mail, FileText, User, Clock,
} from "lucide-react";

/**
 * CLUSTER 4 — CASH-UP & SEALS (Admin only)
 * The money-bag process from the enhancements script, digitised:
 *  1. DRIVER (at the COD stop): customer seals the money bag with a free-typed
 *     6-digit seal; driver photographs the sealed bag (saved on the order as
 *     cashSeal, status "sealed").
 *  2. ADMIN (this page): bag returns to the office → admin COUNTS the cash,
 *     enters the seal number (locked — must match the driver's seal to open),
 *     selects the invoice the cash must be allocated to (can be a PREVIOUS
 *     outstanding invoice, not only today's delivery), enters the counted
 *     amount and allocates. Allocation reuses the app's normal receipt
 *     engine (trpc.invoice.recordPayment → REC-xxx receipt, balance update,
 *     partially_paid/paid statuses, audit log) so accounting rules are
 *     unchanged.
 *  3. RECEIPT: once allocated, one tap sends the receipt to the customer via
 *     WhatsApp (wa.me) or Email (mailto) — the confirmation that helps both
 *     sides catch short payments / incorrect counts.
 */

export default function CashUpPage() {
  const { user } = useAuth();
  const utils = trpc.useUtils();

  const { data: orders } = trpc.order.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: invoices } = trpc.invoice.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
  const { data: customers } = trpc.customer.search.useQuery({ query: " " });

  const recordPay = trpc.invoice.recordPayment.useMutation({
    onSuccess: async (data: any) => {
      reloadFromStorage();
      try {
        await utils.invoice.list.invalidate();
        await utils.invoice.getReceipts.invalidate();
        await utils.collections.getOverdueInvoices.invalidate();
        await utils.collections.getDailyReport.invalidate();
        await utils.collections.getStats.invalidate();
        await utils.order.list.invalidate();
      } catch {}
      // Mark the seal as counted + allocation recorded on the ORDER (cloud path)
      if (activeBag) {
        try {
          const raw = localStorage.getItem("sgf_orders");
          const allOrders: any[] = raw ? JSON.parse(raw) : [];
          const idx = allOrders.findIndex((o: any) => o.id == activeBag.id);
          if (idx >= 0) {
            const nowIso = new Date().toISOString();
            allOrders[idx] = {
              ...allOrders[idx],
              cashSeal: {
                ...(allOrders[idx].cashSeal || {}),
                status: "counted",
                countedAt: nowIso,
                countedBy: user?.name || "",
                amountCounted: Number(countedAmount || 0),
                allocatedInvoiceId: selectedInvoiceId,
                allocatedInvoiceNumber: data?.invoice?.invoiceNumber || null,
                receiptNumber: data?.receipt?.receiptNumber || null,
              },
              updatedAt: nowIso,
            };
            localStorage.setItem("sgf_orders", JSON.stringify(allOrders));
            reloadFromStorage(["sgf_orders"]);
            try { await pushOrder(allOrders[idx]); } catch (e: any) { console.warn("[CashUp] push:", e?.message); }
            try { window.dispatchEvent(new CustomEvent("firebaseDataReceived", { detail: { type: "orders", count: 1 } })); } catch {}
          }
        } catch (e: any) { console.warn("[CashUp] seal status:", e?.message); }
      }
      setLastReceipt(data?.receipt || null);
      setBusy(false);
    },
    onError: (err: any) => { setBusy(false); alert("Payment failed: " + (err.message || "Unknown error")); },
  });

  // ---- seal unlock + count state ----
  const [activeBag, setActiveBag] = useState<any | null>(null);
  const [sealEntry, setSealEntry] = useState("");
  const [sealUnlocked, setSealUnlocked] = useState(false);
  const [sealError, setSealError] = useState("");
  const [countedAmount, setCountedAmount] = useState("");
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<number | string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<any | null>(null);
  const [busy, setBusy] = useState(false);
  // manual entry (cash for a previous invoice with no driver seal record)
  const [manualCustomer, setManualCustomer] = useState<any | null>(null);

  const all = (orders || []) as any[];
  const allInvoices = (invoices || []) as any[];

  // Bags waiting to be opened: any order carrying a sealed cash bag
  const pendingBags = all
    .filter((o: any) => o.cashSeal && o.cashSeal.status === "sealed")
    .sort((a: any, b: any) => new Date(b.cashSeal.at).getTime() - new Date(a.cashSeal.at).getTime());

  const todayStr = new Date().toDateString();
  const countedToday = all.filter((o: any) => {
    const cs = o.cashSeal;
    if (!cs || cs.status !== "counted" || !cs.countedAt) return false;
    return new Date(cs.countedAt).toDateString() === todayStr;
  });

  function getCustomer(id: any) {
    return (customers || []).find((c: any) => c.id == id);
  }
  function customerName(o: any) {
    return getCustomer(o.customerId)?.name || o.customerName || "N/A";
  }

  // Invoices available for allocation for this customer — outstanding first,
  // then recent. The cash may belong to a PREVIOUS invoice per the script.
  function invoicesForCustomer(o: any) {
    const cust = getCustomer(o.customerId);
    const list = allInvoices.filter((inv: any) => {
      if (inv.status === "paid" && Number(inv.balanceDue || 0) <= 0.01) return false;
      if (cust && inv.customerId != null && inv.customerId == cust.id) return true;
      const nm = (inv.customerName || inv.customer?.name || "").toLowerCase();
      return nm && nm === (customerName(o) || "").toLowerCase();
    });
    return list.sort((a: any, b: any) => Number(b.balanceDue || b.total || 0) - Number(a.balanceDue || a.total || 0));
  }

  function openBag(o: any) {
    setActiveBag(o);
    setSealEntry("");
    setSealUnlocked(false);
    setSealError("");
    setCountedAmount(String(Number(o.cashSeal?.expected || o.total || 0)));
    setSelectedInvoiceId(null);
    setLastReceipt(null);
    setManualCustomer(null);
    const invs = invoicesForCustomer(o);
    if (invs.length > 0) setSelectedInvoiceId(invs[0].id);
  }

  function tryUnlock() {
    if (!/^[0-9]{6}$/.test(sealEntry)) { setSealError("Seal number must be exactly 6 digits."); return; }
    if (sealEntry !== String(activeBag.cashSeal?.sealNumber || "")) {
      setSealError("Seal does NOT match the number the driver captured. Check the bag photo — do not open if it doesn't match.");
      setSealUnlocked(false);
      return;
    }
    setSealError("");
    setSealUnlocked(true);
  }

  const expectedAmount = Number(activeBag?.cashSeal?.expected || activeBag?.total || 0);
  const counted = Number(countedAmount || 0);
  const difference = counted - expectedAmount;
  const selectedInvoice = allInvoices.find((i: any) => i.id == selectedInvoiceId) || null;

  function allocate() {
    if (!sealUnlocked) return;
    if (!(counted > 0)) { alert("Enter the counted cash amount first."); return; }
    if (!selectedInvoice) { alert("Select the invoice this cash must be allocated to."); return; }
    if (!confirm(
      `Allocate R ${counted.toLocaleString("en-ZA", { minimumFractionDigits: 2 })} cash to invoice ${selectedInvoice.invoiceNumber}?\n\n` +
      (Math.abs(difference) >= 0.01
        ? `DIFFERENCE: counted is R ${Math.abs(difference).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} ${difference > 0 ? "OVER" : "SHORT"} vs the expected bag amount.\n\n`
        : "") +
      `Seal ${sealEntry} will be marked counted and a receipt generated.`
    )) return;
    setBusy(true);
    recordPay.mutate({
      invoiceId: selectedInvoice.id,
      amount: counted,
      paymentMethod: "cash",
      paymentDate: new Date().toISOString(),
      referenceNumber: `SEAL ${sealEntry}`,
      notes: `Cash-up: money bag sealed by customer, seal ${sealEntry}, counted by ${user?.name || "admin"}. Order ${activeBag.orderNumber}.`,
    });
  }

  // ---- receipt notification text (WhatsApp / Email) ----
  function receiptText() {
    if (!lastReceipt) return "";
    const inv = allInvoices.find((i: any) => i.id == lastReceipt.invoiceId) || selectedInvoice;
    return [
      `Supreme Global Foods — Payment Receipt ${lastReceipt.receiptNumber}`,
      ``,
      `Invoice: ${lastReceipt.invoiceNumber}`,
      `Customer: ${lastReceipt.customerName || customerName(activeBag || {})}`,
      `Cash received: R ${Number(lastReceipt.amount).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} (seal ${sealEntry})`,
      inv ? `Invoice balance now: R ${Number(inv.balanceDue || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}` : "",
      ``,
      `Counted & allocated by ${user?.name || "admin"} on ${new Date().toLocaleDateString("en-ZA")}.`,
      `Thank you for your payment.`,
    ].filter(Boolean).join("\n");
  }
  function sendWhatsApp() {
    const cust = activeBag ? getCustomer(activeBag.customerId) : null;
    const phone = String(cust?.cellPhone || cust?.phone || "").replace(/\D/g, "");
    if (!phone) { alert("No cell number on the customer record — add one on the Customer page first."); return; }
    const intl = phone.startsWith("0") ? "27" + phone.slice(1) : phone;
    window.open(`https://wa.me/${intl}?text=${encodeURIComponent(receiptText())}`, "_blank");
  }
  function sendEmail() {
    const cust = activeBag ? getCustomer(activeBag.customerId) : null;
    const email = cust?.email;
    if (!email) { alert("No email address on the customer record."); return; }
    window.open(`mailto:${email}?subject=${encodeURIComponent(`Payment Receipt ${lastReceipt?.receiptNumber || ""} — Supreme Global Foods`)}&body=${encodeURIComponent(receiptText())}`, "_self");
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display font-semibold text-white" style={{ fontSize: "clamp(1.8rem, 3vw, 2.5rem)", letterSpacing: "-0.03em" }}>Cash Up &amp; Seals</h1>
        <p className="text-[#8A8B8C] font-body text-sm mt-1">
          {pendingBags.length} sealed bag{pendingBags.length === 1 ? "" : "s"} waiting to be opened
          {countedToday.length > 0 ? ` · ${countedToday.length} counted today` : ""}
        </p>
      </div>

      {/* Queue of sealed bags returned by drivers */}
      {pendingBags.length === 0 && !activeBag && (
        <div className="card-surface p-10 text-center">
          <CheckCircle className="w-10 h-10 mx-auto mb-3" style={{ color: "#4ADE80" }} />
          <div className="font-display font-semibold text-white text-lg">No bags waiting</div>
          <div className="text-[#8A8B8C] font-body text-sm mt-1">Sealed money bags the drivers bring back will appear here for counting.</div>
        </div>
      )}

      {!activeBag && pendingBags.map((o: any) => (
        <div key={o.id} className="card-surface overflow-hidden" style={{ borderLeft: "4px solid #D4A843" }}>
          <div className="p-4 flex items-center gap-4 flex-wrap">
            {o.cashSeal?.sealPhoto ? (
              <img src={o.cashSeal.sealPhoto} alt="Sealed bag" className="rounded-md object-cover flex-shrink-0" style={{ width: 64, height: 64, border: "1px solid #2A2B2C" }} />
            ) : (
              <div className="rounded-md flex items-center justify-center flex-shrink-0" style={{ width: 64, height: 64, border: "2px dashed #2A2B2C", color: "#8A8B8C" }}>
                <Camera className="w-5 h-5" />
              </div>
            )}
            <div className="min-w-0 flex-1">
              <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{o.orderNumber}</div>
              <div className="font-body font-semibold text-white text-sm">{customerName(o)}</div>
              <div className="text-[10px] text-[#8A8B8C] font-body mt-0.5 flex items-center gap-1">
                <User className="w-3 h-3" /> {o.cashSeal?.by || "driver"} · <Clock className="w-3 h-3" /> {new Date(o.cashSeal?.at).toLocaleString("en-ZA", { dateStyle: "short", timeStyle: "short" })}
              </div>
            </div>
            <div className="text-right flex-shrink-0">
              <div className="text-[10px] text-[#8A8B8C] font-body">EXPECTED IN BAG</div>
              <div className="font-display font-semibold text-lg" style={{ color: "#D4A843" }}>
                R {Number(o.cashSeal?.expected || o.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}
              </div>
              <div className="text-[10px] font-body" style={{ color: "#6366F1" }}>SEAL {o.cashSeal?.sealNumber || "—"}</div>
            </div>
            <button type="button" onClick={() => openBag(o)} className="btn-primary text-xs flex-shrink-0">
              <Lock className="w-3 h-3" /> Open &amp; Count
            </button>
          </div>
        </div>
      ))}

      {/* Active bag: unlock seal -> count -> allocate */}
      {activeBag && (
        <div className="card-surface overflow-hidden" style={{ borderLeft: "4px solid #6366F1" }}>
          <div className="p-4 space-y-5">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div>
                <div className="font-mono-data text-sm" style={{ color: "#D4A843" }}>{activeBag.orderNumber}</div>
                <div className="font-body font-semibold text-white">{customerName(activeBag)}</div>
              </div>
              <button type="button" onClick={() => setActiveBag(null)} className="text-[#8A8B8C] hover:text-white cursor-pointer"><X className="w-5 h-5" /></button>
            </div>

            {/* Bag photo for visual seal check */}
            {activeBag.cashSeal?.sealPhoto && (
              <div>
                <div className="label-text mb-1.5">Driver's bag photo — check the seal number on the bag</div>
                <img src={activeBag.cashSeal.sealPhoto} alt="Sealed bag" className="rounded-lg w-full object-cover" style={{ maxHeight: 280, border: "1px solid #2A2B2C" }} />
              </div>
            )}

            {/* STEP 1 — unlock the seal (locked to admin) */}
            {!sealUnlocked && !lastReceipt && (
              <div className="p-4 rounded-lg" style={{ backgroundColor: "rgba(99,102,241,0.05)", border: "1px solid rgba(99,102,241,0.3)" }}>
                <div className="font-body font-semibold text-white text-sm mb-3 flex items-center gap-2"><Lock className="w-4 h-4" style={{ color: "#6366F1" }} /> 1. Open the seal</div>
                <div className="flex gap-2">
                  <input
                    value={sealEntry}
                    onChange={(e) => setSealEntry(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    placeholder="6-digit seal number"
                    inputMode="numeric"
                    className="input-field flex-1 text-center font-mono-data text-lg tracking-widest"
                  />
                  <button type="button" onClick={tryUnlock} className="btn-primary text-sm">Unlock</button>
                </div>
                {sealError && (
                  <div className="mt-2 p-2.5 rounded-lg text-xs font-body flex items-start gap-2" style={{ backgroundColor: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.35)", color: "#EF4444" }}>
                    <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" /> {sealError}
                  </div>
                )}
                <div className="text-[10px] text-[#8A8B8C] font-body mt-2">The seal number is locked to the admin. It must match what the driver captured before the bag can be opened for counting.</div>
              </div>
            )}

            {/* STEP 2 + 3 — count cash + allocate (after unlock, before receipt) */}
            {sealUnlocked && !lastReceipt && (
              <>
                <div className="p-4 rounded-lg" style={{ backgroundColor: "rgba(212,168,67,0.05)", border: "1px solid rgba(212,168,67,0.3)" }}>
                  <div className="font-body font-semibold text-white text-sm mb-3 flex items-center gap-2"><Banknote className="w-4 h-4" style={{ color: "#D4A843" }} /> 2. Count the cash</div>
                  <div className="flex items-center gap-3 flex-wrap">
                    <input
                      value={countedAmount}
                      onChange={(e) => setCountedAmount(e.target.value.replace(/[^\d.]/g, ""))}
                      placeholder="0.00"
                      inputMode="decimal"
                      className="input-field w-44 text-right font-mono-data text-lg"
                    />
                    <span className="text-xs text-[#8A8B8C] font-body">Expected R {expectedAmount.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}</span>
                    {Math.abs(difference) >= 0.01 && (
                      <span className="status-badge text-xs" style={{
                        backgroundColor: difference > 0 ? "rgba(74,222,128,0.12)" : "rgba(239,68,68,0.12)",
                        color: difference > 0 ? "#4ADE80" : "#EF4444",
                      }}>
                        {difference > 0 ? "OVER by" : "SHORT by"} R {Math.abs(difference).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}
                      </span>
                    )}
                    {Math.abs(difference) < 0.01 && counted > 0 && (
                      <span className="status-badge text-xs" style={{ backgroundColor: "rgba(74,222,128,0.12)", color: "#4ADE80" }}>
                        <CheckCircle className="w-3 h-3 inline mr-1" /> Count matches
                      </span>
                    )}
                  </div>
                </div>

                <div className="p-4 rounded-lg" style={{ backgroundColor: "rgba(74,222,128,0.05)", border: "1px solid rgba(74,222,128,0.3)" }}>
                  <div className="font-body font-semibold text-white text-sm mb-3 flex items-center gap-2"><FileText className="w-4 h-4" style={{ color: "#4ADE80" }} /> 3. Allocate to invoice</div>
                  <div className="text-[10px] text-[#8A8B8C] font-body mb-2">
                    The cash may be for a PREVIOUS outstanding invoice, not only today's delivery — pick the invoice the customer paid.
                  </div>
                  <select
                    value={selectedInvoiceId ?? ""}
                    onChange={(e) => setSelectedInvoiceId(e.target.value ? Number(e.target.value) : null)}
                    className="input-field w-full text-sm"
                  >
                    {invoicesForCustomer(activeBag).map((inv: any) => (
                      <option key={inv.id} value={inv.id}>
                        {inv.invoiceNumber} — balance R {Number(inv.balanceDue ?? inv.total ?? 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} ({inv.status})
                      </option>
                    ))}
                    {invoicesForCustomer(activeBag).length === 0 && (
                      <option value="">No outstanding invoices found for this customer</option>
                    )}
                  </select>
                  {selectedInvoice && (
                    <div className="mt-2 text-xs text-[#8A8B8C] font-body">
                      Allocating R {counted.toLocaleString("en-ZA", { minimumFractionDigits: 2 })} to {selectedInvoice.invoiceNumber}
                      {Number(counted) > Number(selectedInvoice.balanceDue || 0) + 0.01 && (
                        <span className="block mt-1" style={{ color: "#EF4444" }}>
                          Warning: counted amount is MORE than the invoice balance — the excess stays as customer credit on the invoice.
                        </span>
                      )}
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={busy || !(counted > 0) || !selectedInvoice}
                    onClick={allocate}
                    className="btn-primary w-full justify-center mt-3"
                    style={(!(counted > 0) || !selectedInvoice || busy) ? { opacity: 0.5 } : {}}
                  >
                    <CheckCircle className="w-4 h-4" />
                    {busy ? "Allocating..." : `Confirm Count & Allocate R ${counted.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}`}
                  </button>
                </div>
              </>
            )}

            {/* STEP 4 — receipt + automatic notification */}
            {lastReceipt && (
              <div className="p-4 rounded-lg" style={{ backgroundColor: "rgba(74,222,128,0.06)", border: "1px solid rgba(74,222,128,0.35)" }}>
                <div className="font-body font-semibold text-white text-sm mb-1 flex items-center gap-2">
                  <CheckCircle className="w-4 h-4" style={{ color: "#4ADE80" }} /> Receipt {lastReceipt.receiptNumber} generated
                </div>
                <div className="text-xs text-[#8A8B8C] font-body mb-3">
                  R {Number(lastReceipt.amount).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} allocated to {lastReceipt.invoiceNumber}
                  {lastReceipt.balanceAfter != null && ` · balance after R ${Number(lastReceipt.balanceAfter).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}`}
                  {Math.abs(difference) >= 0.01 && (
                    <span style={{ color: "#EF4444" }}> · count was {difference > 0 ? "OVER" : "SHORT"} by R {Math.abs(difference).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}</span>
                  )}
                </div>
                <div className="text-xs font-body text-white mb-2">Send the receipt to the customer:</div>
                <div className="flex gap-2 flex-wrap">
                  <button type="button" onClick={sendWhatsApp} className="btn-secondary text-xs" style={{ borderColor: "rgba(37,211,102,0.3)", color: "#25D366" }}>
                    <MessageCircle className="w-3 h-3" /> WhatsApp Receipt
                  </button>
                  <button type="button" onClick={sendEmail} className="btn-secondary text-xs" style={{ borderColor: "rgba(59,130,246,0.3)", color: "#3B82F6" }}>
                    <Mail className="w-3 h-3" /> Email Receipt
                  </button>
                  <button type="button" onClick={() => setActiveBag(null)} className="btn-secondary text-xs">Done — Next Bag</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Today's counted bags */}
      {countedToday.length > 0 && (
        <div className="card-surface overflow-hidden">
          <div className="p-4" style={{ borderBottom: "1px solid #18191A" }}>
            <div className="font-body font-semibold text-white text-sm">Counted today ({countedToday.length})</div>
          </div>
          {countedToday.map((o: any) => (
            <div key={o.id} className="flex items-center justify-between px-4 py-2.5 text-sm flex-wrap gap-2" style={{ borderBottom: "1px solid #18191A" }}>
              <div className="min-w-0">
                <span className="font-mono-data text-xs" style={{ color: "#D4A843" }}>{o.orderNumber}</span>
                <span className="text-[#8A8B8C] font-body text-xs ml-2">{customerName(o)}</span>
              </div>
              <span className="text-xs text-[#8A8B8C] font-body">
                seal {o.cashSeal?.sealNumber} · R {Number(o.cashSeal?.amountCounted || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}
                {o.cashSeal?.receiptNumber ? ` · ${o.cashSeal.receiptNumber}` : ""}
                {o.cashSeal?.allocatedInvoiceNumber ? ` → ${o.cashSeal.allocatedInvoiceNumber}` : ""}
              </span>
              <span className="text-xs text-[#8A8B8C] font-body flex-shrink-0">
                {o.cashSeal?.countedBy} · {new Date(o.cashSeal?.countedAt).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
