import { trpc } from "@/providers/trpc";
import { buildInvoiceMessage } from "@/lib/invoiceShare";
import { printBrandedInvoiceDoc, downloadSignedInvoicePdf } from "@/lib/invoiceDocument";
import { MessageCircle, Mail, Printer } from "lucide-react";

/**
 * "Send the customer their invoice" box — shown once the order has been
 * signed for (driver delivery or factory collection). WhatsApp + email carry
 * the invoice number, amount due and banking details (buildInvoiceMessage);
 * the print button produces the branded Tax Invoice & Delivery Note —
 * identical to the office InvoicesPage print, INCLUDING the customer's
 * captured signature as proof of receipt.
 * v2.14.4: Email now also downloads the SIGNED invoice as a PDF first
 * (browsers cannot attach files to mailto — this is the one-click path).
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
  const mailto = `mailto:${email}?subject=${encodeURIComponent(`Invoice ${invoice.invoiceNumber} — Supreme Global Foods`)}&body=${encodeURIComponent(message)}`;
  /** Email flow: browsers can't attach files to mailto, so first download the
   *  signed branded invoice as a PDF (proper filename pre-filled), then open
   *  the pre-filled email — attach the downloaded PDF and send. */
  function emailWithPdf(e: any) {
    if (e && e.preventDefault) e.preventDefault();
    try { downloadSignedInvoicePdf(order, invoice, customer); } catch {}
    setTimeout(() => { window.location.href = mailto; }, 350);
  }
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
            href={mailto}
            onClick={emailWithPdf}
            style={{ ...btnStyle, borderColor: "rgba(59,130,246,0.4)", color: "#3B82F6" }}
            title="Downloads the signed invoice PDF, then opens your mail app — attach the PDF and send"
          >
            <Mail className="w-3 h-3" /> Email invoice + PDF
          </a>
        ) : (
          <span style={{ ...btnStyle, opacity: 0.45, cursor: "not-allowed" }} title="No email address on file">
            <Mail className="w-3 h-3" /> Email invoice
          </span>
        )}
        <button
          type="button"
          onClick={() => printBrandedInvoiceDoc(order, invoice, customer)}
          style={{ ...btnStyle, borderColor: "rgba(212,168,67,0.4)", color: "#D4A843" }}
          title="Branded tax invoice with the customer's signature — print or save as PDF"
        >
          <Printer className="w-3 h-3" /> Print signed invoice
        </button>
      </div>
    </div>
  );
}
