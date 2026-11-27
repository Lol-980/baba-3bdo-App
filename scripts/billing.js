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

function renderCheckout() {
  const checkout = billingState.checkout;
  if (!checkout) return;
  $("checkout-products").replaceChildren(...[...checkout.products.values()].map((line) =>
    node("div", "invoice-line", node("span", "", `${line.name} × ${line.quantity}`),
      node("strong", "", money(line.sale_price * line.quantity)),
      button("شيل", "", () => { checkout.products.delete(line.item); renderCheckout(); }))));
  const services = checkout.services.filter((service) => checkout.selected.has(service.id));
  const serviceTotal = services.reduce((sum, service) => sum + service.price, 0);
  const productTotal = [...checkout.products.values()].reduce((sum, line) => sum + line.sale_price * line.quantity, 0);
  text("checkout-total", `الإجمالي · ${money(serviceTotal + productTotal)}`);
}

async function openCheckout(booking, barber) {
  const catalog = await request("checkout_catalog");
  const checkout = {
    booking, services: catalog.services, selected: new Set(), products: new Map(),
    inventory: catalog.products.filter((product) => product.balance > 0)
  };
  billingState.checkout = checkout;
  text("checkout-customer", `${booking.name} · الحلّاق: ${barber}`);
  const services = catalog.services.filter((service) => service.price !== null);
  $("checkout-services").replaceChildren(...services.map((service) => {
    const input = node("input");
    input.type = "checkbox";
    input.addEventListener("change", () => {
      if (input.checked) checkout.selected.add(service.id);
      else checkout.selected.delete(service.id);
      renderCheckout();
    });
    return node("label", "checkout-choice", input, node("span", "", service.name), node("strong", "", money(service.price)));
  }));
  if (!services.length) $("checkout-services").append(empty("حدّد أسعار الخدمات من الإدارة الأول."));
  $("checkout-item").replaceChildren(new Option("اختار صنف", ""),
    ...checkout.inventory.map((entry) => new Option(`${entry.category} · ${entry.name} (${entry.balance})`, entry.id)));
  $("checkout-qty").value = "1";
  setMoneyInput("checkout-price", null);
  setHidden("checkout-product-fields", !checkout.inventory.length);
  setHidden("checkout-add", !checkout.inventory.length);
  setHidden("checkout-skip", booking.done_min !== null);
  fieldError("checkout-error", "");
  renderCheckout();
  $("checkout-dialog").showModal();
}

async function showInvoice(id) {
  displayInvoice(await request("invoice_show", { id }));
}

function displayInvoice(invoice) {
  const lines = invoice.lines.map((line) =>
    amountLine(`${line.name}${line.quantity === 1 ? "" : ` × ${line.quantity}`}`, money(line.unit_price * line.quantity)));
  $("invoice-content").replaceChildren(
    node("p", "muted", `${invoice.customer} · الحلّاق: ${invoice.barber}`),
    node("p", "muted", savedDate(invoice.at)),
    ...lines,
    node("p", "invoice-total", `الإجمالي · ${money(invoice.total)}`));
  if (invoice.voided) $("invoice-content").append(node("p", "notice warning", "الفاتورة اتلغت."));
  $("invoice-dialog").showModal();
}

function financialSummary(totals, monthly) {
  const result = node("section", "panel", node("h3", "", monthly ? "ملخص الشهر" : "محصلة اليوم"),
    amountLine("الفواتير", money(totals.invoice_revenue)),
    amountLine("بيع أصناف خارج الفواتير", money(totals.standalone_revenue)),
    amountLine("إجمالي اللي اتدفع", money(totals.revenue)),
    amountLine("تكلفة الأصناف المباعة", money(totals.sold_cost)),
    amountLine("تكلفة الاستخدام الداخلي", money(totals.consumed_cost)),
    amountLine("صافي قبل مصاريف المحل", totals.net === null ? "التكلفة ناقصة" : money(totals.net)));
  if (monthly) result.append(
    amountLine("قيمة شراء البضاعة", money(totals.purchases)),
    amountLine("ربح بيع الأصناف", totals.product_profit === null ? "التكلفة ناقصة" : money(totals.product_profit)));
  if (totals.unknown_usage || totals.unknown_sales || totals.unknown_purchases) {
    result.append(node("p", "notice warning", "في حركات قديمة أو أصناف سعرها ناقص. الأرقام المعروضة تشمل الأسعار المتسجّلة."));
  }
  return result;
}

async function renderClosing() {
  const version = ++billingState.closingRequest;
  const day = $("closing-day").value || state.today;
  $("closing-day").value = day;
  const report = await request("financial_report", { from: day, to: day });
  if (version !== billingState.closingRequest || state.panel !== "closing" || !state.token) return;
  const cards = report.barbers.map((person) => amountLine(`${person.name} · ${person.count} فاتورة`, money(person.total)));
  const bills = report.bills.map(({ invoice, issued_in_period: issued, cancelled_in_period: cancelled, amount }) => {
    const actions = node("div", "actions",
      button("اعرض الفاتورة", "", () => showInvoice(invoice.id)));
    if (!invoice.voided) actions.append(button("الغِ الفاتورة", "", async () => {
      if (!window.confirm("إلغاء الفاتورة وتسجيل عكس البيع للأصناف؟")) return;
      await request("invoice_void", { id: invoice.id });
      await refreshDay();
      await renderClosing();
    }));
    return node("article", "panel", node("strong", "", invoice.customer),
      node("p", "muted", `${invoice.barber} · ${savedDate(issued ? invoice.at : invoice.voided)}`),
      amountLine(cancelled ? "المبلغ بعد الإلغاء" : "الإجمالي", money(amount)), actions);
  });
  $("closing-output").replaceChildren(financialSummary(report.totals, false),
    node("section", "panel", node("h3", "", "الفواتير حسب الحلّاق"), ...(cards.length ? cards : [empty("مفيش فواتير في اليوم ده.")])),
    ...bills);
}

async function renderProfit() {
  const version = ++billingState.reportRequest;
  const date = billingState.month;
  const year = date.getFullYear();
  const month = date.getMonth();
  text("profit-month", `${months[month]} ${year}`);
  const report = await request("financial_report", { from: dateKey(new Date(year, month, 1)), to: dateKey(new Date(year, month + 1, 0)) });
  if (version !== billingState.reportRequest || state.panel !== "report" || stock.view !== "profit" || !state.token) return;
  const sales = report.sales.map((sale) => {
    const who = [sale.buyer && `الزبون: ${sale.buyer}`, sale.employee && `الموظف: ${sale.employee}`].filter(Boolean).join(" · ");
    const card = node("article", "panel", node("strong", "", `${sale.name} × ${sale.quantity}`),
      node("p", "muted", [savedDate(sale.at), who].filter(Boolean).join(" · ")),
      amountLine("البيع", money(sale.revenue)), amountLine("تكلفة الشراء", money(sale.cost)),
      amountLine("ربح الحركة", sale.profit === null ? "التكلفة ناقصة" : money(sale.profit)));
    if (sale.invoice) card.append(button("اعرض الفاتورة", "", () => showInvoice(sale.invoice)));
    return card;
  });
  const purchases = (report.purchases || []).map((purchase) =>
    node("article", "panel", node("strong", "", `${purchase.name} × ${purchase.quantity}`),
      node("p", "muted", savedDate(purchase.at)),
      amountLine("شراء الوحدة", money(purchase.unit_cost)), amountLine("الإجمالي", money(purchase.total))));
  $("profit-output").replaceChildren(financialSummary(report.totals, true),
    node("h3", "section-gap", "بيع الأصناف"), ...(sales.length ? sales : [empty("مفيش أصناف اتباعت في الشهر ده.")]),
    node("h3", "section-gap", "البضاعة اللي دخلت"), ...(purchases.length ? purchases : [empty("مفيش بضاعة دخلت في الشهر ده.")]));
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

  $("checkout-item").addEventListener("change", () => {
    const product = billingState.checkout?.inventory.find((item) => item.id === $("checkout-item").value);
    setMoneyInput("checkout-price", product?.retail);
  });
  bindButton("checkout-add", () => {
    const checkout = billingState.checkout;
    const product = checkout.inventory.find((item) => item.id === $("checkout-item").value);
    const quantity = Number($("checkout-qty").value);
    const price = moneyInput("checkout-price");
    if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > Math.min(9999, product.balance) || price === null) {
      throw "اختار صنف واكتب كمية في حدود المتبقي وسعر البيع.";
    }
    fieldError("checkout-error", "");
    checkout.products.set(product.id, { item: product.id, name: product.name, quantity, sale_price: price });
    $("checkout-item").value = "";
    $("checkout-qty").value = "1";
    setMoneyInput("checkout-price", null);
    renderCheckout();
  }, (error) => fieldError("checkout-error", errorText(error)));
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
    if ($("checkout-item").value) throw "اضغط «ضيف الصنف للفاتورة» الأول.";
    const invoice = await request("invoice_issue", { booking: checkout.booking.id, services: [...checkout.selected], products: [...checkout.products.values()] });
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
