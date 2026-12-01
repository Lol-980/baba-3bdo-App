"use strict";

const billingState = {
  service: null, priceItem: null, prices: new Map(), checkout: null,
  month: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
  reportRequest: 0, closingRequest: 0, reportFocus: null, pinMode: "update"
};

function money(cents) {
  if (cents === null || cents === undefined) return "لسه متحددش";
  return `${(cents / 100).toLocaleString("en-EG", { maximumFractionDigits: 2 })} ج.م.`;
}

function moneyInput(id) {
  const raw = $(id).value.trim().replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 1632)).replace(/[٫,]/g, ".");
  if (!raw) return null;
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(raw)) throw "اكتب السعر بالجنيه لحد رقمين بعد العلامة العشرية.";
  const [whole, fraction = ""] = raw.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

function setMoneyInput(id, cents) {
  $(id).value = cents === null || cents === undefined ? "" : String(cents / 100);
}

function amountLine(label, value) {
  return node("div", "invoice-line", node("span", "", label), node("strong", "", value));
}

function openService(service = null) {
  billingState.service = service;
  text("service-title", service ? "عدّل الخدمة" : "ضيف خدمة");
  $("service-name").value = service?.name || "";
  setMoneyInput("service-price", service?.price);
  fieldError("service-error", "");
  $("service-dialog").showModal();
}

function renderServices(services) {
  const cards = services.map((service) => node("article", "panel service-row",
    node("div", "", node("strong", "", service.name),
      node("p", "muted", `${money(service.price)}${service.active ? "" : " · موقوفة"}`)),
    node("div", "actions",
      button("عدّل", "", () => openService(service)),
      button(service.active ? "وقّف" : "رجّع", "", async () => {
        await request("service_save", { ...service, active: !service.active });
        await refreshManager();
      }))));
  $("services").replaceChildren(...cards);
}

function openStockPrice(product) {
  billingState.priceItem = product;
  text("stock-price-title", `أسعار ${product.name}`);
  setMoneyInput("price-purchase", billingState.prices.get(product.id)?.purchase);
  setMoneyInput("price-retail", product.retail);
  fieldError("stock-price-error", "");
  $("stock-price-dialog").showModal();
}

function updateDiscount() {
  const checkout = billingState.checkout;
  const total = checkout.total;
  let after;
  try { after = moneyInput("checkout-paid") ?? total; } catch { after = null; }
  text("checkout-discount", after !== null && after < total ? `الخصم · ${money(total - after)}` : "");
}

function renderCheckout() {
  const checkout = billingState.checkout;
  checkout.total = checkout.services.filter((service) => checkout.selected.has(service.id))
    .reduce((sum, service) => sum + service.price, 0);
  text("checkout-total", `الإجمالي · ${money(checkout.total)}`);
  if (!checkout.customPaid) $("checkout-paid").value = String(checkout.total / 100);
  updateDiscount();
}

async function openCheckout(booking, barber) {
  const { services } = await request("checkout_catalog");
  const checkout = { booking, services: services.filter((service) => service.price != null), selected: new Set(), total: 0, customPaid: false };
  billingState.checkout = checkout;
  text("checkout-customer", `${booking.name} · الحلّاق: ${barber}`);
  $("checkout-services").replaceChildren(...checkout.services.map((service) => {
    const input = node("input");
    input.type = "checkbox";
    input.addEventListener("change", () => {
      if (input.checked) checkout.selected.add(service.id);
      else checkout.selected.delete(service.id);
      renderCheckout();
    });
    return node("label", "checkout-choice", input, node("span", "", service.name), node("strong", "", money(service.price)));
  }));
  if (!checkout.services.length) $("checkout-services").append(empty("حدّد أسعار الخدمات من الإدارة الأول."));
  setHidden("checkout-skip", booking.done_min !== null);
  fieldError("checkout-error", "");
  renderCheckout();
  $("checkout-dialog").showModal();
}

async function showInvoice(id) {
  displayInvoice(await request("invoice_show", { id }));
}

async function showSaleReceipt(id) {
  displayInvoice(await request("stock_receipt", { id }), true);
}

function displayInvoice(invoice, sale = false) {
  text("invoice-title", sale ? "إيصال بيع بابا عبده" : "فاتورة بابا عبده");
  const lines = invoice.lines.map((line) =>
    amountLine(`${line.name}${line.quantity === 1 ? "" : ` × ${line.quantity}`}`, money(line.unit_price * line.quantity)));
  $("invoice-content").replaceChildren(
    node("p", "muted", sale ? (invoice.customer || "بيع في المحل") : `${invoice.customer} · الحلّاق: ${invoice.barber}`),
    node("p", "muted", savedDate(invoice.at)),
    ...lines,
    ...(invoice.paid != null && invoice.paid < invoice.total ? [
      amountLine("الإجمالي قبل الخصم", money(invoice.total)), amountLine("الخصم", money(invoice.total - invoice.paid))
    ] : []),
    node("p", "invoice-total", `${sale ? "الإجمالي" : "المبلغ المحصّل"} · ${money(invoice.paid ?? invoice.total)}`));
  if (invoice.voided) $("invoice-content").append(node("p", "notice warning", "الفاتورة اتلغت."));
  $("invoice-dialog").showModal();
}

function saleCard(sale, showReceipt) {
  const who = [sale.place, sale.buyer && `الزبون ${sale.buyer}`, sale.employee && `الموظف ${sale.employee}`].filter(Boolean).join(" · ");
  const card = node("article", "panel", node("strong", "", `${sale.name} × ${sale.quantity}`),
    node("p", "muted", [savedDate(sale.at), who].filter(Boolean).join(" · ")),
    amountLine("سعر بيع القطعة", money(sale.unit_sale)), amountLine("إجمالي البيع", money(sale.revenue)),
    amountLine("تكلفة الشراء", money(sale.cost)), amountLine("ربح البيعة", money(sale.profit)));
  if (showReceipt && sale.unit_sale != null && sale.quantity > 0) card.append(button("إيصال البيع", "", () => showSaleReceipt(sale.id)));
  return card;
}

function closingGroup(label, total, rows) {
  return node("details", "panel", node("summary", "", `${label} · ${money(total)}`),
    node("div", "list section-gap", ...(rows.length ? rows : [empty("مفيش تسجيلات في اليوم ده.")])));
}

async function renderClosing() {
  const version = ++billingState.closingRequest;
  const day = $("closing-day").value || state.today;
  $("closing-day").value = day;
  const report = await request("financial_report", { from: day, to: day });
  if (version !== billingState.closingRequest || state.panel !== "closing" || !state.token) return;
  const groups = report.barbers.map((person) => {
    const invoices = report.bills.filter(({ invoice }) => invoice.employee === person.id);
    return node("details", "panel", node("summary", "", `${person.name} · خلّص ${person.completed} · ${money(person.total)}`),
      node("div", "list section-gap", ...invoices.map(({ invoice, amount }) => {
        const actions = node("div", "actions", button("اعرض الفاتورة", "", () => showInvoice(invoice.id)));
        if (!invoice.voided && !state.viewer) actions.append(button("الغِ الفاتورة", "", async () => {
          if (!window.confirm("تأكيد إلغاء الفاتورة؟ الإيراد والرصيد هيتحدّثوا.")) return;
          await request("invoice_void", { id: invoice.id });
          await renderClosing();
        }));
        return node("article", "panel", amountLine(invoice.customer, money(amount)), actions);
      })));
  });
  const expenses = report.expenses.map((entry) => node("article", "panel",
    amountLine(entry.name, money(entry.amount)), node("p", "muted", savedDate(entry.at)),
    ...(state.viewer ? [] : [button("حذف", "", async () => { await removeRecord("expense", entry); })])));
  $("closing-output").replaceChildren(
    closingGroup("الفواتير حسب الحلّاق", report.totals.invoice_revenue, groups),
    closingGroup("بيع الأجهزة والأصناف", report.totals.standalone_revenue, report.sales.filter((sale) => !sale.invoice).map((sale) => saleCard(sale, true))),
    closingGroup("نسرياات", report.totals.expenses, expenses));
}

async function renderProfit() {
  const version = ++billingState.reportRequest;
  const date = billingState.month;
  const year = date.getFullYear();
  const month = date.getMonth();
  text("profit-month", `${months[month]} ${year}`);
  const from = dateKey(new Date(year, month, 1));
  let to = dateKey(new Date(year, month + 1, 0));
  if (state.today >= from && state.today < to) to = state.today;
  const report = await request("financial_report", { from, to });
  if (version !== billingState.reportRequest || state.panel !== "report" || stock.view !== "profit" || !state.token) return;
  const { totals } = report;
  const summary = node("section", "panel", node("h3", "", "ملخص الشهر"),
    amountLine("محصّل فواتير الخدمات", money(totals.services_revenue)),
    amountLine("ربح بيع الأجهزة والأصناف", money(totals.product_profit)),
    amountLine("تكلفة الاستهلاك الداخلي", money(totals.consumed_cost)),
    amountLine("نسرياات ومصاريف المحل", money(totals.expenses)),
    amountLine("مرتبات الموظفين", money(totals.salaries)),
    amountLine("صافي ربح الشهر", totals.monthly_net == null ? "البيانات ناقصة" : money(totals.monthly_net)));
  if (totals.unknown_usage || totals.unknown_sales || totals.missing_salaries) summary.append(node("p", "notice warning",
    "كمّل أسعار شراء الأصناف والمرتبات عشان صافي الربح يطلع كامل. سجّل صفر لو مفيش مرتب."));
  const grouped = new Map();
  for (const sale of report.sales) {
    if (!grouped.has(sale.name)) grouped.set(sale.name, []);
    grouped.get(sale.name).push(sale);
  }
  const sales = [...grouped.entries()].map(([name, rows]) => {
    const sum = (field) => rows.reduce((total, row) => total + (row[field] || 0), 0);
    const profit = rows.some((row) => row.profit == null) ? null : sum("profit");
    return node("details", "panel", node("summary", "", `${name} · ${sum("quantity")} قطعة`),
      amountLine("إجمالي البيع", money(sum("revenue"))), amountLine("الربح", money(profit)), ...rows.map((sale) => saleCard(sale, false)));
  });
  $("profit-output").replaceChildren(summary, node("h3", "section-gap", "الأصناف اللي اتباعت"),
    ...(sales.length ? sales : [empty("مفيش أصناف اتباعت في الشهر ده.")]));
}

function openPin(mode) {
  billingState.pinMode = mode;
  const reset = mode === "reset";
  text("pin-dialog-title", reset ? "استرجاع الرقم السري" : "الرقم السري والاحتياطي");
  text("pin-change-hint", reset
    ? "اكتب رقمك الاحتياطي اللي سجلته قبل كده، وبعده رقم دخول جديد."
    : "سجّل رقم احتياطي من 4 أرقام عشان تقدر تسترجع الدخول لو نسيت الرقم السري.");
  setHidden("pin-current-field", reset);
  for (const id of ["pin-current", "pin-recovery", "pin-new"]) $(id).value = "";
  $("pin-current").required = !reset;
  $("pin-recovery").required = reset;
  $("pin-new").required = reset;
  fieldError("pin-change-error", "");
  $("pin-dialog").showModal();
}

function setupBilling() {
  bindButton("service-add", () => openService());
  bindButton("service-cancel", () => $("service-dialog").close());
  bindForm("service-form", async () => {
    const service = billingState.service;
    await request("service_save", { id: service?.id, name: $("service-name").value, price: moneyInput("service-price"), active: service?.active ?? true });
    $("service-dialog").close();
    await refreshManager();
  }, (error) => fieldError("service-error", errorText(error)));

  bindButton("stock-price-cancel", () => $("stock-price-dialog").close());
  bindForm("stock-price-form", async () => {
    await request("stock_price", { item: billingState.priceItem.id, purchase: moneyInput("price-purchase"), retail: moneyInput("price-retail") });
    $("stock-price-dialog").close();
    await refreshManager();
  }, (error) => fieldError("stock-price-error", errorText(error)));

  $("checkout-paid").addEventListener("input", () => {
    billingState.checkout.customPaid = Boolean($("checkout-paid").value.trim());
    updateDiscount();
  });
  bindButton("checkout-cancel", () => $("checkout-dialog").close());
  bindButton("invoice-close", () => $("invoice-dialog").close());
  bindButton("checkout-skip", async () => {
    if (!window.confirm("تأكيد إنهاء الحجز من غير فاتورة؟")) return;
    await request("booking_action", { id: billingState.checkout.booking.id, change: "finish" });
    $("checkout-dialog").close();
    await refreshDay();
  }, (error) => fieldError("checkout-error", errorText(error)));
  bindForm("checkout-form", async () => {
    const checkout = billingState.checkout;
    if (!checkout.selected.size) throw "اختار خدمة واحدة على الأقل.";
    const paid = moneyInput("checkout-paid") ?? checkout.total;
    if (paid > checkout.total) throw "المبلغ اللي اتحاسب عليه الزبون لازم يكون في حدود الإجمالي.";
    const invoice = await request("invoice_issue", { booking: checkout.booking.id, services: [...checkout.selected], products: [], paid });
    $("checkout-dialog").close();
    displayInvoice(invoice);
    await refreshDay();
  }, (error) => fieldError("checkout-error", errorText(error)));

  $("closing-day").addEventListener("change", () => renderClosing().catch((error) => showMessage(errorText(error), true)));
  bindButton("report-profit", () => selectReport("profit"));
  for (const [id,offset] of [["profit-prev",-1],["profit-next",1]]) {
    bindButton(id, async () => {
      const current = billingState.month;
      billingState.month = new Date(current.getFullYear(), current.getMonth() + offset, 1);
      await renderProfit();
    });
  }

  bindButton("pin-settings", () => openPin("update"));
  bindButton("pin-forgot", () => openPin("reset"));
  bindButton("pin-change-cancel", () => $("pin-dialog").close());
  $("pin-dialog").addEventListener("close", () => {
    for (const id of ["pin-current", "pin-recovery", "pin-new"]) $(id).value = "";
  });
  bindForm("pin-change-form", async () => {
    const reset = billingState.pinMode === "reset";
    const pin = $("pin-new").value || null;
    const recovery = $("pin-recovery").value || null;
    const current = $("pin-current").value || null;
    await request(reset ? "pin_reset" : "pin_update", { current, recovery, pin });
    $("pin-dialog").close();
    if (reset) {
      clearManager();
      fieldError("pin-error", "الرقم السري اتغيّر. ادخل بالرقم الجديد.");
      $("pin").focus();
    } else showMessage("إعدادات الرقم السري اتحفظت.");
  }, (error) => fieldError("pin-change-error", errorText(error)));
}
