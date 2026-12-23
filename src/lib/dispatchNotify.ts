/** Notify + trip-sheet helpers for Ready & Dispatch (extracted from ReadyDispatchPanel). */
export function notifyWhatsApp(order: any, getCustomer: (id: any) => any, invoiceFor: (id: any) => any) {
  const cust = getCustomer(order.customerId);
  const inv = invoiceFor(order.id);
  const firstName = (cust?.name || order.customerName || "there").split(" ")[0];
  const isSample = order.orderType === "sample";
  const amount = isSample ? 0 : Number(order.total || 0);
  // HARD GUARD: a sample or zero-total order must never say "have R0,00 ready".
  if (isSample || amount <= 0) {
    const text = `Hi ${firstName}, your Supreme Global Foods order ${order.orderNumber} (invoice ${inv?.invoiceNumber || ""}) is ON ROUTE for delivery today. ${isSample ? "This is a SAMPLE — there is nothing to pay." : "Payment details follow from the office."} — Supreme Global Foods`;
    window.open(`https://wa.me/${(cust?.phone || "").replace(/\D/g, "")}?text=${encodeURIComponent(text)}`, "_blank");
    return;
  }
  const text = `Hi ${firstName}, Your Supreme Global Foods order ${order.orderNumber} (invoice ${inv?.invoiceNumber}) is ON ROUTE for delivery today. Please have R ${amount.toLocaleString("en-ZA", { minimumFractionDigits: 2 })} ready for the driver. — Supreme Global Foods`;
  window.open(`https://wa.me/${(cust?.phone || "").replace(/\D/g, "")}?text=${encodeURIComponent(text)}`, "_blank");
}

export function notifyText(order: any, getCustomer: (id: any) => any, invoiceFor: (id: any) => any) {
  const cust = getCustomer(order.customerId);
  const inv = invoiceFor(order.id);
  const firstName = (cust?.name || order.customerName || "there").split(" ")[0];
  const isSample = order.orderType === "sample";
  const amount = isSample ? 0 : Number(order.total || 0);
  return [
    `Hi ${firstName},`,
    ``,
    `Your Supreme Global Foods order ${order.orderNumber} (invoice ${inv?.invoiceNumber || "—"}) is ON ROUTE for delivery today.`,
    isSample || amount <= 0 ? `This is a SAMPLE — there is nothing to pay.` : `Please have R ${amount.toLocaleString("en-ZA", { minimumFractionDigits: 2 })} ready for the driver.`,
    ``,
    `— Supreme Global Foods`,
  ].join("\n");
}

export function notifyEmail(order: any, getCustomer: (id: any) => any, user: any, invoiceFor: (id: any) => any) {
  const cust = getCustomer(order.customerId);
  window.open(`mailto:${cust.email}?subject=${encodeURIComponent(`Your order is on route — ${order.orderNumber} (${invoiceFor(order.id)?.invoiceNumber || ""})`)}&body=${encodeURIComponent(notifyText(order, getCustomer, invoiceFor))}`, "_self");
}

/** Print the driver's trip sheet (paperless-by-default app, printable on demand). */
export function printTripSheet(readyOrders: any[], getCustomer: (id: any) => any, invoiceFor: (id: any) => any) {
  if (readyOrders.length === 0) { alert("Nothing is ready to deliver right now."); return; }
  const win = window.open("", "_blank");
  if (!win) { alert("Pop-up blocked — allow pop-ups to print the trip sheet."); return; }
  const rows = readyOrders.map((o: any, i: number) => {
    const cust = getCustomer(o.customerId);
    const inv = invoiceFor(o.id);
    return `<tr>
      <td>${i + 1}</td>
      <td>${o.orderNumber}</td>
      <td>${cust?.name || o.customerName || "N/A"}</td>
      <td>${o.deliveryAddress || cust?.physicalAddress || "—"}</td>
      <td style="text-align:right">${o.orderType === "sample" ? "SAMPLE" : `R ${Number(o.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })}`}</td>
      <td>${o.paymentTerms === "cod" && o.orderType !== "sample" ? `COD R ${Number(o.total || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 })} — driver collects a sealed money bag; seal number recorded on the order.` : ""}</td>
    </tr>`;
  }).join("");
  win.document.write(`<!doctype html><html><head><title>Supreme Global Foods — Trip Sheet</title>
    <style>
      body { font-family: Arial, sans-serif; margin: 24px; color: #111; }
      h1 { font-size: 18px; margin-bottom: 4px; }
      .meta { font-size: 12px; color: #555; margin-bottom: 16px; }
      table { width: 100%; border-collapse: collapse; font-size: 12px; }
      th, td { border: 1px solid #ccc; padding: 6px 8px; text-align: left; vertical-align: top; }
      th { background: #f3f3f3; }
      .sign { margin-top: 24px; font-size: 12px; }
      .sign span { display: inline-block; width: 220px; border-bottom: 1px solid #111; margin-right: 24px; }
    </style></head><body>
    <h1>Supreme Global Foods — Driver Trip Sheet</h1>
    <div class="meta">Generated ${new Date().toLocaleString("en-ZA")} &middot; ${readyOrders.length} stop(s)</div>
    <table><thead><tr><th>#</th><th>Order</th><th>Customer</th><th>Address</th><th>Total</th><th>Notes</th></tr></thead>
    <tbody>${rows}</tbody></table>
    <div class="sign"><span></span>Driver signature &nbsp;&nbsp; <span></span>Time out</div>
    </body></html>`);
  win.document.close();
  win.focus();
  setTimeout(() => { try { win.print(); } catch {} }, 300);
}
