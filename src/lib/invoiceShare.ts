import { getCompanyConfig } from "./companyConfig";

/**
 * v2.14.1 — builds the customer-facing invoice message sent over WhatsApp or
 * email the moment the order is signed for. Carries the invoice number,
 * amount due and full banking details so the customer can pay immediately.
 */
export function buildInvoiceMessage(order: any, invoice: any, customer?: any): string {
  const cfg = getCompanyConfig(invoice?.company || order?.company || "sgf");
  const firstName = (customer?.name || order?.customerName || "there").trim().split(" ")[0];
  const total = Number(invoice?.total ?? order?.total ?? 0);
  const lines = [
    `Hi ${firstName},`,
    ``,
    `Your order ${order?.orderNumber || ""} was signed for. Please use the invoice below for payment.`,
    ``,
    `INVOICE: ${invoice?.invoiceNumber || "—"}`,
    `Amount due: R ${total.toLocaleString("en-ZA", { minimumFractionDigits: 2 })}`,
    ``,
    `Banking details for EFT:`,
    `Bank: ${cfg.banking.bankName}`,
    `Account name: ${cfg.banking.accountName}`,
    `Account number: ${cfg.banking.accountNumber}`,
    `Branch code: ${cfg.banking.branchCode}`,
    `Reference: ${invoice?.invoiceNumber || order?.orderNumber || ""}`,
    ``,
    `Thank you for your business.`,
    `— ${cfg.legalName || "Supreme Global Foods"}`,
  ];
  return lines.join("\n");
}
