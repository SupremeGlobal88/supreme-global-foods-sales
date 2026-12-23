import { trpc } from "@/providers/trpc";
import { buildInvoiceMessage } from "@/lib/invoiceShare";
import { getCompanyConfig } from "@/lib/companyConfig";
import { MessageCircle, Mail, Printer } from "lucide-react";

/** Build a clean printable tax invoice in a new window (no PDF library — the
 *  browser's print dialog can save as PDF). Covers invoice + order fallback. */
function printInvoice(order: any, invoice: any, customer: any) {
  const cfg = getCompanyConfig(invoice?.company || order?.company || "sgf");
  const rows = (invoice?.items || order?.items || []) as any[];
  const money = (n: any) => `R ${Number(n || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}`;
  const esc = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lineRows = rows.length
    ? rows.map((it: any) => `<tr><td>${esc(it.description || it.name || "Item")}</td><td style="text-align:right">${Number(it.quantity || it.qty || 0)}</td><td style="text-align:right">${money(it.unitPrice || it.price)}</td><td style="text-align:right">${money(it.total ?? (Number(it.quantity || it.qty || 0) * Number(it.unitPrice || it.price || 0)))}</td></tr>`).join("")
    : `<tr><td colspan="4">Order ${esc(order?.orderNumber || "")} — ${money(invoice?.total ?? order?.total)}</td></tr>`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Invoice ${esc(invoice?.invoiceNumber || "")}</title>
<style>body{font-family:Arial,sans-serif;margin:32px;color:#111}h1{font-size:20px;margin:0}table{width:100%;border-collapse:collapse;margin-top:16px}td,th{border:1px solid #999;padding:6px 8px;font-size:12px}th{background:#eee}.tot td{border:none;font-weight:bold}.bank{margin-top:24px;font-size:12px}</style></head><body>
<h1>TAX INVOICE — ${esc(cfg.legalName || "Supreme Global Foods")}</h1>
<div style="font-size:12px;margin-top:8px">
  <b>Invoice:</b> ${esc(invoice?.invoiceNumber || "—")}<br>
  <b>Order:</b> ${esc(order?.orderNumber || "—")} &nbsp; <b>Date:</b> ${esc((invoice?.date || invoice?.createdAt || "").slice?.(0, 10) || "")}<br>
  <b>Bill to:</b> ${esc(customer?.name || order?.customerName || "—")}${customer?.phone ? ` &nbsp; <b>Tel:</b> ${esc(customer.phone)}` : ""}
</div>
<table><tr><th>Description</th><th style="text-align:right">Qty</th><th style="text-align:right">Unit price</th><th style="text-align:right">Amount</th></tr>${lineRows}
<tr class="tot"><td colspan="3" style="text-align:right">TOTAL (incl. VAT)</td><td style="text-align:right">${money(invoice?.total ?? order?.total)}</td></tr></table>
<div class="bank"><b>Banking details for EFT:</b><br>Bank: ${esc(cfg.banking.bankName)}<br>Account name: ${esc(cfg.banking.accountName)}<br>Account number: ${esc(cfg.banking.accountNumber)}<br>Branch code: ${esc(cfg.banking.branchCode)}<br><b>Reference: ${esc(invoice?.invoiceNumber || order?.orderNumber || "")}</b></div>
<script>window.onload=function(){window.print()}</script></body></html>`;
  const w = window.open("", "_blank", "width=800,height=900");
  if (!w) { alert("Please allow pop-ups to print the invoice."); return; }
  w.document.write(html);
  w.document.close();
}

/**
 * "Send the customer their invoice" box — shown once the order has been
 * signed for (driver delivery or factory collection). WhatsApp + email carry
 * the invoice number, amount due and banking details (buildInvoiceMessage);
 * the print button produces the complete tax invoice (save as PDF from the
 * print dialog) to attach.
 */
export default function SendInvoiceBox({ order, customer }: { order: any; customer?: any }) {
  const { data: invoices = [] } = trpc.invoice.list.useQuery();
  const invoice = (invoices as any[]).find(
    (i: any) => i && i.orderId == order?.id && i.status !== "cancelled" && i.status !== "canceled"
  );
  if (!order) return null;
  if (!invoice) {
    return (
      <div className="mt-2 text-[10px] font-body" style={{ color: "#8A8B8C" }}>
        Invoice not generated yet — use “Generate SGF Invoices” above, then send.
      </div>
    );
  }
  const message = buildInvoiceMessage(order, invoice, customer);
  const phone = (customer?.phone || order?.customerPhone || "").replace(/\D/g, "");
  const email = customer?.email || order?.customerEmail || "";
  const btnStyle: any = {
    display: "inline-flex", alignItems: "center", gap: 6,
    fontSize: 11, padding: "6px 10px", borderRadius: 6, cursor: "pointer",
    border: "1px solid #2A2B2C", backgroundColor: "transparent", color: "#E8E8E9",
  };
  return (
    <div className="mt-2">
      <div className="text-[10px] font-body mb-1" style={{ color: "#4ADE80" }}>
        Send invoice {invoice.invoiceNumber} to customer for payment:
      </div>
      <div className="flex flex-wrap gap-2">
        {phone ? (
          <a
            href={`https://wa.me/${phone.startsWith("27") ? phone : phone.startsWith("0") ? "27" + phone.slice(1) : phone}?text=${encodeURIComponent(message)}`}
            target="_blank" rel="noreferrer" style={{ ...btnStyle, borderColor: "rgba(74,222,128,0.4)", color: "#4ADE80" }}
          >
            <MessageCircle className="w-3 h-3" /> WhatsApp invoice
          </a>
        ) : (
          <span style={{ ...btnStyle, opacity: 0.45, cursor: "not-allowed" }} title="No phone number on file">
            <MessageCircle className="w-3 h-3" /> WhatsApp invoice
          </span>
        )}
        {email ? (
          <a
            href={`mailto:${email}?subject=${encodeURIComponent(`Invoice ${invoice.invoiceNumber} — Supreme Global Foods`)}&body=${encodeURIComponent(message)}`}
            style={{ ...btnStyle, borderColor: "rgba(59,130,246,0.4)", color: "#3B82F6" }}
          >
            <Mail className="w-3 h-3" /> Email invoice
          </a>
        ) : (
          <span style={{ ...btnStyle, opacity: 0.45, cursor: "not-allowed" }} title="No email address on file">
            <Mail className="w-3 h-3" /> Email invoice
          </span>
        )}
        <button type="button" onClick={() => printInvoice(order, invoice, customer)} style={btnStyle} title="Open the tax invoice — print or save as PDF">
          <Printer className="w-3 h-3" /> Print / save invoice
        </button>
      </div>
    </div>
  );
}
