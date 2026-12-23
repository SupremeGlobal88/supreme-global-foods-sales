import { getCompanyConfig, type CompanyKey } from "./companyConfig";
import { getAllOrders } from "./dataService";

/**
 * v2.14.2 — Branded "Tax Invoice & Delivery Note" print, mirroring the office
 * InvoicesPage printDoc exactly (logo, gold header, VAT/Reg numbers, banking,
 * returns note, CUSTOMER + OFFICE copies) so nothing of the original
 * stationery is lost. PLUS the customer's captured signature — recorded at the
 * door (driver delivery) or at the factory (customer collect) — is embedded on
 * the document as proof of receipt, with the collection/delivery date/time.
 */
/**
 * Same branded document, framed for saving as PDF: the window title is the
 * desired filename, so the print dialog pre-fills "Save as PDF" with e.g.
 * SGF3141_Supreme_Global_Foods_Signed_Invoice.pdf. Used by the Email flow —
 * one click downloads the PDF, then the mail client opens with everything
 * pre-filled (browsers cannot attach files to mailto links).
 */
export function downloadSignedInvoicePdf(order: any, invoice: any, customer?: any): void {
  openInvoiceWindow(order, invoice, customer, true);
}

export function printBrandedInvoiceDoc(order: any, invoice: any, customer?: any): void {
  openInvoiceWindow(order, invoice, customer, false);
}

function openInvoiceWindow(order: any, invoice: any, customer: any | undefined, asPdf: boolean): void {
  const invCompany: CompanyKey = invoice?.invoiceNumber?.startsWith("RC") ? "recircle" : (invoice?.company || order?.company || "sgf");
  const cfg = getCompanyConfig(invCompany);
  // Signature proof: capture happened BEFORE the order reached "delivered",
  // so merge from the full order store to get the signature even if the
  // caller's order object was already overwritten by the cloud sync.
  const liveOrder = (getAllOrders() || []).find((o: any) => o && o.id == order?.id) || order || {};
  const sigImg = liveOrder.deliverySignature || liveOrder.collectionSignature || null;
  const sigWhen = liveOrder.deliveredAt || liveOrder.collectedAt || null;
  const sigHow = liveOrder.collectionSignature ? "Collected at factory" : "Delivered";
  const isSampleInvoice =
    invoice?.orderType === "sample" || (invoice?.notes || "").includes("Sample");
  const rawSub = Number(invoice?.subtotal || 0);
  const rawVat = Number(invoice?.vatAmount || 0);
  const rawTot = Number(invoice?.total || order?.total || 0);
  const sub = isSampleInvoice ? 0 : rawSub;
  const vat = isSampleInvoice ? 0 : rawVat;
  const tot = isSampleInvoice ? 0 : rawTot;
  const paid = Number(invoice?.amountPaid || 0);
  const bal = isSampleInvoice ? 0 : Number(invoice?.balanceDue || tot - paid);
  const items = (invoice?.items || order?.items || []) as any[];
  const logoUrl = `${window.location.origin}${cfg.logoUrl || "/sgf-logo.png"}`;
  const fmtDate = (d: any) => {
    try { const x = d instanceof Date ? d : new Date(d); if (isNaN(x.getTime())) return "N/A"; const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${x.getDate()} ${m[x.getMonth()]} ${x.getFullYear()}`; } catch { return "N/A"; }
  };
  const fmtDateTime = (d: any) => {
    try { const x = d instanceof Date ? d : new Date(d); if (isNaN(x.getTime())) return "N/A"; const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${x.getDate()} ${m[x.getMonth()]} ${x.getFullYear()}, ${String(x.getHours()).padStart(2,"0")}:${String(x.getMinutes()).padStart(2,"0")}`; } catch { return "N/A"; }
  };
  const invDateRaw = invoice?.invoiceDate || invoice?.createdAt || order?.createdAt;
  const invDate = new Date(invDateRaw || Date.now());
  const retDate = new Date(invDate); retDate.setDate(retDate.getDate() + 7);
  const printedAt = fmtDateTime(new Date());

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
              <div style="font-weight:800; font-size:13px; color:#222;">${customer?.name || order?.customerName || "N/A"}</div>
              <div style="color:#444;">${customer?.contactPerson || ""}</div>
              <div style="color:#555;">${customer?.physicalAddress || customer?.deliveryAddress || ""}${customer?.city ? `, ${customer.city}` : ""}${customer?.province ? `, ${customer.province}` : ""}</div>
              <div style="color:#555;">Tel: ${customer?.phone || order?.customerPhone || "N/A"}</div>
              ${customer?.email ? `<div style="color:#555;">${customer.email}</div>` : ""}
              ${customer?.vatNumber ? `<div style="color:#555;">VAT: ${customer.vatNumber}</div>` : ""}
              ${customer?.salesRepName ? `<div style="color:#888; font-size:10px; margin-top:4px;">Sales Rep: ${customer.salesRepName}</div>` : ""}
            </td>
            <td style="vertical-align:top; text-align:right; width:45%;">
              <table style="font-size:11px; width:100%; text-align:right; border-collapse:collapse;">
                <tr><td style="color:#888; padding:2px 0;">Invoice Number</td><td style="font-weight:800; font-size:14px; color:${cfg.documentColor}; padding:2px 0; padding-left:12px;">${invoice?.invoiceNumber || "—"}</td></tr>
                <tr><td style="color:#888; padding:2px 0;">Delivery Note</td><td style="padding:2px 0; padding-left:12px;">${invoice?.deliveryNoteNumber || `DN-${invoice?.poNumber || invoice?.orderNumber || order?.orderNumber || ""}`}</td></tr>
                <tr><td style="color:#888; padding:2px 0;">Order Number</td><td style="padding:2px 0; padding-left:12px;">${invoice?.poNumber || invoice?.orderNumber || order?.orderNumber || ""}</td></tr>
                <tr><td style="color:#888; padding:2px 0;">Invoice Date</td><td style="padding:2px 0; padding-left:12px;">${fmtDate(invDate)}</td></tr>
                <tr><td style="color:#888; padding:2px 0;">Payment Terms</td><td style="padding:2px 0; padding-left:12px;">${(invoice?.paymentTerms || order?.paymentTerms || "cod").replace("_", " ").toUpperCase()}</td></tr>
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
            ${items.length ? items.map((it: any, idx: number) => `<tr style="border-bottom:1px solid #e5e5e5;">
              <td style="padding:7px 8px; color:#888;">${idx + 1}</td>
              <td style="padding:7px 8px;">${it.description || it.productName || it.name || ""}</td>
              <td style="padding:7px 8px; text-align:right;">${it.quantity || it.qty || 0}${it.unitLabel ? ` <span style="color:#888;font-size:9px;">${it.unitLabel}</span>` : ""}</td>
              <td style="padding:7px 8px; text-align:right;">R ${Number(it.unitPrice || it.price || 0).toFixed(2)}</td>
              <td style="padding:7px 8px; text-align:right; font-weight:600;">R ${Number((it.lineTotal ?? it.total) ?? (Number(it.quantity || it.qty || 0) * Number(it.unitPrice || it.price || 0))).toFixed(2)}</td>
            </tr>`).join("") : `<tr style="border-bottom:1px solid #e5e5e5;"><td style="padding:7px 8px; color:#888;">1</td><td style="padding:7px 8px;">Order ${order?.orderNumber || ""}</td><td style="padding:7px 8px; text-align:right;">1</td><td style="padding:7px 8px; text-align:right;">R ${tot.toFixed(2)}</td><td style="padding:7px 8px; text-align:right; font-weight:600;">R ${tot.toFixed(2)}</td></tr>`}
          </tbody>
        </table>
        <div style="display:flex; justify-content:flex-end; margin-top:12px;">
          <div style="width:260px; font-size:11px;">
            <div style="display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px solid #e5e5e5;"><span style="color:#666;">Subtotal (excl VAT)</span><strong>R ${sub.toFixed(2)}</strong></div>
            <div style="display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px solid #e5e5e5;"><span style="color:#666;">${invoice?.vatRate === 0 ? "VAT Exempt @ 0%" : "VAT @ 15%"}</span><strong>R ${vat.toFixed(2)}</strong></div>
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
          ${sigImg ? `
          <table style="width:100%; font-size:10px; border-collapse:collapse;">
            <tr>
              <td style="width:40%; padding:6px; vertical-align:top;">
                <div style="color:#888; margin-bottom:4px;">Customer Signature (captured electronically)</div>
                <img src="${sigImg}" style="height:60px; border:1px solid #ddd; background:#fff;" />
                <div style="color:#999; font-size:9px; margin-top:3px;">Signed via Supreme Sales App</div>
              </td>
              <td style="width:30%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Date &amp; Time Received</div><div style="font-weight:700; padding-top:8px;">${sigWhen ? fmtDateTime(sigWhen) : ""}</div></td>
              <td style="width:30%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Method</div><div style="font-weight:700; padding-top:8px;">${sigHow}</div></td>
            </tr>
          </table>
          <div style="font-size:9px; color:#999; text-align:center; margin-top:6px;">Signature captured on the Supreme Sales App at handover.</div>
          ` : `
          <table style="width:100%; font-size:10px; border-collapse:collapse;">
            <tr>
              <td style="width:33%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Received By (Name &amp; Signature)</div><div style="border-bottom:1px solid #333; height:28px;"></div><div style="color:#999; font-size:9px; margin-top:3px;">Customer representative</div></td>
              <td style="width:33%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Date &amp; Time Received</div><div style="border-bottom:1px solid #333; height:28px;"></div><div style="color:#999; font-size:9px; margin-top:3px;">DD/MM/YYYY HH:MM</div></td>
              <td style="width:33%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Delivered By (Name &amp; Signature)</div><div style="border-bottom:1px solid #333; height:28px;"></div><div style="color:#999; font-size:9px; margin-top:3px;">Driver / Sales Rep</div></td>
            </tr>
          </table>
          <div style="font-size:9px; color:#999; text-align:center; margin-top:6px;">I confirm that the above goods were received in good order and condition. This signed copy must be returned to the Supreme Global Foods office.</div>
          `}
        </div>
        ` : `
        <div style="margin-top:14px; padding:10px; border:1.5px dashed #ccc; border-radius:4px;">
          <div style="font-weight:800; font-size:11px; color:#333; margin-bottom:6px;">GOODS RECEIPT</div>
          ${sigImg ? `
          <div style="font-size:10px; color:#555; margin-bottom:8px;">Received in good order &amp; condition — signed electronically ${sigWhen ? `on ${fmtDateTime(sigWhen)}` : ""} (${sigHow.toLowerCase()}):</div>
          <img src="${sigImg}" style="height:60px; border:1px solid #ddd; background:#fff;" />
          ` : `
          <div style="font-size:10px; color:#555; margin-bottom:8px;">Please sign below to confirm receipt of goods in good order:</div>
          <table style="width:100%; font-size:10px; border-collapse:collapse;">
            <tr>
              <td style="width:50%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Received By (Signature)</div><div style="border-bottom:1px solid #333; height:28px;"></div></td>
              <td style="width:50%; padding:6px; vertical-align:top;"><div style="color:#888; margin-bottom:4px;">Date</div><div style="border-bottom:1px solid #333; height:28px;"></div></td>
            </tr>
          </table>
          <div style="font-size:9px; color:#999; text-align:center; margin-top:6px;">Keep this copy for your records. Returns accepted within 7 days of invoice date only.</div>
          `}
        </div>
        `}
        <div style="margin-top:10px; padding:8px 12px; background:#FFEBEE; border:2px solid #C62828; border-radius:3px; color:#C62828; font-size:11px; font-weight:800; text-align:center; letter-spacing:0.3px;">
          NO CASH DEPOSIT ALLOWED INTO OUR BANK ACCOUNT - BANKING FEE WILL BE CHARGED ON THE NEXT INVOICE FOR CUSTOMER ACCOUNT TO BE SETTLED
        </div>
        <div style="text-align:center; font-size:9px; color:#999; margin-top:12px; border-top:1px solid #ddd; padding-top:6px; line-height:1.5;">
          Banking: ${cfg.banking.bankName} | Acc: ${cfg.banking.accountName} | ${cfg.banking.accountNumber} | Branch: ${cfg.banking.branchCode} | Quote invoice number with payment<br/>
          E&nbsp;&amp;&nbsp;OE. Thank you for your business!
        </div>
      </div>`;

  const w = window.open("", "_blank");
  if (!w) { alert("Please allow pop-ups to print the invoice."); return; }
  const title = asPdf
    ? `${invoice?.invoiceNumber || "invoice"}_Supreme_Global_Foods_Signed_Invoice.pdf`
    : `${cfg.shortName} ${invoice?.invoiceNumber || ""}`;
  w.document.write(`<!DOCTYPE html><html><head><title>${title}</title>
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
