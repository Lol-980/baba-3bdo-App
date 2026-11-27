"use strict";

const days = ["الأحد", "الاتنين", "التلات", "الأربع", "الخميس", "الجمعة", "السبت"];
const months = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
const themeLabels = { system: "لون الجهاز", light: "فاتح", dark: "غامق" };
const tabs = { book: "الحجوزات", staff: "حضور وانصراف الموظفين", manager: "الإدارة" };
const countLabels = {
  booking: "الحجوزات", employee: "الموظفين", attendance: "الحضور", period: "فترات الشغل",
  category: "الأنواع", item: "الأصناف", settings: "الإعدادات", inventory: "حركات المخزون", invoice: "الفواتير", service: "الخدمات",
};

const $ = (id) => document.getElementById(id);

function dateKey(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

function localDate(key) {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day, 12);
}

const start = new Date();
const state = {
  tab: "book", panel: "employees", date: dateKey(start), today: dateKey(start),
  month: new Date(start.getFullYear(), start.getMonth(), 1), filter: null,
  token: null, hasPin: false, theme: "system", view: null, dayRequest: 0, managerRequest: 0,
  bookingDate: null, removeRequest: null, backupBusy: false,
  preview: null, restoring: false,
};

function node(tag, className, ...children) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  item.append(...children);
  return item;
}

function button(text, className, action) {
  const item = node("button", className, text);
  item.type = "button";
  item.addEventListener("click", () => busy(item, action));
  return item;
}

function setHidden(id, hidden) { $(id).hidden = hidden; }

function text(id, value) { $(id).textContent = value; }

function errorText(error) {
  if (typeof error === "string" && !error.startsWith("invalid args")) return error;
  return "في مشكلة في تشغيل الطلب. جرّب تاني.";
}

function showMessage(message = "", error = false, id = "message") {
  const target = $(id);
  text(id, message);
  target.hidden = !message;
  target.classList.toggle("error", error);
}

function fieldError(id, message = "", inputId = null) {
  text(id, message);
  setHidden(id, !message);
  if (inputId) $(inputId).setAttribute("aria-invalid", String(Boolean(message)));
}

async function busy(control, action, onError = (error) => showMessage(errorText(error), true)) {
  if (control.disabled) return;
  control.disabled = true;
  try {
    await action();
  } catch (error) {
    onError(error);
  } finally {
    control.disabled = false;
  }
}

async function request(action, fields = {}) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) throw "افتح بابا عبده من تطبيق سطح المكتب.";
  try {
    return await invoke("dispatch", { request: { action, ...fields }, token: state.token });
  } catch (error) {
    if (error === "ادخل الرقم السري للإدارة الأول." && state.token) clearManager();
    throw error;
  }
}

function dateLabel(key) {
  const date = localDate(key);
  return `${days[date.getDay()]} ${date.getDate()} ${months[date.getMonth()]}`;
}

function clockParts(minutes) {
  const h = Math.floor(minutes / 60) % 12 || 12;
  return [`${h}:${String(minutes % 60).padStart(2, "0")}`, minutes >= 720 ? "م" : "ص"];
}

function timeLabel(minutes) { return clockParts(minutes).join(" "); }

function storedTime(timestamp) {
  const [hour, minute] = timestamp.slice(11, 16).split(":").map(Number);
  return timeLabel(hour * 60 + minute);
}

function savedDate(timestamp) {
  if (!timestamp) return "لسه مفيش";
  const date = new Date(timestamp);
  if (Number.isNaN(date.valueOf())) return "التاريخ مش متاح";
  return `${dateLabel(dateKey(date))} ${date.getFullYear()} · ${timeLabel(date.getHours() * 60 + date.getMinutes())}`;
}

function duration(value) {
  const hours = Math.floor(value / 60);
  const rest = value % 60;
  if (!hours) return rest === 30 ? "نص ساعة" : rest === 15 ? "ربع ساعة" : `${rest} دقيقة`;
  const first = hours === 1 ? "ساعة" : hours === 2 ? "ساعتين" : `${hours} ساعات`;
  if (!rest) return first;
  return `${first} و${rest === 30 ? "نص" : rest === 15 ? "ربع" : `${rest} دقيقة`}`;
}

function customers(count) {
  if (count === 0) return "مفيش زباين";
  if (count === 1) return "زبون واحد";
  if (count === 2) return "زبونين";
  return `${count} ${count <= 10 ? "زباين" : "زبون"}`;
}

function avatar(name) { return node("span", "avatar", Array.from(name.replace(/^عم\s+/, ""))[0] || "؟"); }
function nameBlock(name, detail) { return node("div", "card-copy", node("div", "name", name), node("div", "detail", detail)); }
function empty(message) { return node("p", "empty", message); }
function tags(labels) { return node("div", "tags", ...labels.map((label) => node("span", "", label))); }

function endEntry(person, total) {
  const tally = node("div", "tally");
  tally.setAttribute("aria-hidden", "true");
  for (let remaining = total; remaining > 0; remaining -= 5) {
    const group = node("span", remaining >= 5 ? "tally-group five" : "tally-group");
    for (let i = 0; i < Math.min(remaining, 4); i++) group.append(node("i"));
    tally.append(group);
  }
  return node("article", "card", avatar(person.name),
    nameBlock(person.name, total ? `حلق ${customers(total)}` : "لسه ما حلقش حد"), tally);
}

function bookingCard(booking, barber, next, queueNumber) {
  const done = booking.done_min !== null;
  const card = node("article", `card${done ? " done" : next ? " next" : ""}`);
  if (booking.slot !== null) {
    const [hour, meridiem] = clockParts(booking.slot);
    card.append(node("div", "time", hour, node("small", "", meridiem)));
  } else {
    card.append(node("div", "avatar", done ? "✓" : String(queueNumber)));
  }
  const copy = nameBlock(booking.name, `الحلّاق: ${barber}`);
  if (booking.phone) {
    const phone = node("bdi", "", booking.phone);
    phone.dir = "ltr";
    copy.append(node("div", "detail", "موبايل: ", phone));
  }
  if (next) copy.append(node("span", "badge", "دوره دلوقتي"));
  const actions = node("div", "booking-actions");
  const change = (action) => async () => {
    await request("booking_action", { id: booking.id, change: action });
    await refreshDay();
  };
  if (done) {
    const invoice = state.view?.invoices?.[booking.id];
    actions.append(node("span", "badge", `خلّص ${timeLabel(booking.done_min)}`));
    if (invoice) actions.append(button("اعرض الفاتورة", "", () => showInvoice(invoice)));
    else actions.append(button("طلّع فاتورة", "", () => openCheckout(booking, barber)), button("تراجع", "undo", change("undo")));
  } else {
    const waiting = booking.slot !== null && !booking.arrived;
    if (booking.phone && (booking.slot === null || waiting)) {
      const call = button("اتصل", "call", () => request("call", { phone: booking.phone }));
      call.setAttribute("aria-label", `اتصل بـ ${booking.name}`);
      actions.append(call);
    }
    if (booking.slot !== null && booking.arrived) actions.append(node("span", "badge", "حضر"));
    actions.append(waiting ? button("سجّل حضور", "", change("arrive")) : button("خلّص وفاتورة", "strong", () => openCheckout(booking, barber)));
  }
  card.append(copy, actions);
  return card;
}

function renderBookings() {
  if (!state.view) return;
  const { bookings, barbers } = state.view;
  if (state.filter && !barbers.some((person) => person.id === state.filter)) state.filter = null;
  const counts = new Map();
  const finished = new Map();
  for (const booking of bookings) {
    counts.set(booking.employee, (counts.get(booking.employee) || 0) + 1);
    if (booking.done_min !== null) finished.set(booking.employee, (finished.get(booking.employee) || 0) + 1);
  }
  const filtered = state.filter ? bookings.filter((item) => item.employee === state.filter) : bookings;
  const queue = filtered.filter((booking) => booking.slot === null)
    .sort((a, b) => Number(a.done_min !== null) - Number(b.done_min !== null));
  const appointments = filtered.filter((booking) => booking.slot !== null).sort((a, b) => a.slot - b.slot);
  const done = state.filter ? (finished.get(state.filter) || 0) : [...finished.values()].reduce((a, b) => a + b, 0);
  const names = new Map(barbers.map((p) => [p.id, p.name]));

  text("day-label", `${state.date === state.today ? "النهارده · " : ""}${dateLabel(state.date)}`);
  $("stats").replaceChildren(...[
    [filtered.length, state.date === state.today ? "زباين النهارده" : "زباين اليوم"],
    [queue.length, "بالدور"], [appointments.length, "بميعاد"], [done, "خلّصوا"],
  ].map(([total, label]) => node("div", "stat", node("strong", "", String(total)), node("span", "", label))));

  const activeChip = $("chips").contains(document.activeElement) ? document.activeElement.dataset.filter : undefined;
  const visible = [{ id: null, name: "الكل" }, ...barbers];
  $("chips").replaceChildren(...visible.map((person) => {
    const total = person.id === null ? bookings.length : (counts.get(person.id) || 0);
    const chip = button(`${person.name} (${total})`, "chip", () => {
      state.filter = person.id;
      renderBookings();
    });
    chip.prepend(person.id === null ? node("span", "avatar", "★") : avatar(person.name));
    chip.setAttribute("aria-pressed", String(state.filter === person.id));
    chip.dataset.filter = person.id || "";
    return chip;
  }));
  if (activeChip !== undefined) [...$("chips").children].find((chip) => chip.dataset.filter === activeChip)?.focus();
  const summary = state.filter ? `مع ${names.get(state.filter)}` : "كل الحلّاقين";
  text("summary", barbers.some((p) => p.active) || bookings.length
    ? `${summary} · ${customers(filtered.length)} · خلّص ${done} من ${filtered.length}`
    : "ضيف الحلّاقين من «الإدارة» الأول، وبعدها تقدر تحجز.");

  $("queue").replaceChildren(...(queue.length
    ? queue.map((item, index) => bookingCard(item, names.get(item.employee), index === 0 && item.done_min === null, index + 1))
    : [empty("مفيش حد بالدور. دوس «احجز لزبون» عشان تضيف زبون.")]));
  $("appts").replaceChildren(...(appointments.length
    ? appointments.map((item) => bookingCard(item, names.get(item.employee), false, 0))
    : [empty("مفيش مواعيد. اختار «بميعاد» وإنت بتحجز لزبون.")]));
  text("queue-count", String(queue.length));
  text("appt-count", String(appointments.length));
  setHidden("end", !barbers.length);
  $("tally").replaceChildren(...barbers.map((p) => endEntry(p, finished.get(p.id) || 0)));
}

function renderStaff() {
  if (!state.view) return;
  const { staff } = state.view;
  $("staff").replaceChildren(...(staff.length ? staff.map(({id, name, shift}) => {
    let detail = "لسه ما سجّلش حضور";
    if (shift) {
      detail = `حضر ${storedTime(shift.in_at)}`;
      if (shift.day !== state.today) detail += ` · ${dateLabel(shift.day)}`;
      if (shift.out_at) detail += ` · انصرف ${storedTime(shift.out_at)}`;
    }
    const control = shift?.out_at ? node("span", "badge", "خلّص النهارده")
      : button(shift ? "سجّل انصرافي" : "سجّل حضوري", "strong", async () => {
        await request("shift", { employee: id, change: shift ? "check_out" : "check_in" });
        await refreshDay();
      });
    return node("article", "card", avatar(name), nameBlock(name, detail), control);
  }) : [empty("لسه ما فيش موظفين. ادخل «الإدارة» وضيف أول موظف.")]));
}

function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  text("theme", themeLabels[theme]);
  $("theme").setAttribute("aria-label", `تغيير لون الواجهة · ${themeLabels[theme]}`);
}

async function refreshDay() {
  const version = ++state.dayRequest;
  const data = await request("view", { day: state.date });
  if (version !== state.dayRequest) return;
  state.view = data;
  state.hasPin = data.has_pin;
  applyTheme(data.theme);
  if (state.tab === "staff") renderStaff();
  if (state.tab === "book") renderBookings();
  if (state.tab === "manager") renderGate();
}

async function moveDay(amount) {
  const date = localDate(state.date);
  date.setDate(date.getDate() + amount);
  state.date = dateKey(date);
  await refreshDay();
}

function fillTimes(select, from, until) {
  for (let i = from; i <= until; i += 30) select.add(new Option(timeLabel(i), String(i)));
}

function openBooking() {
  if (!state.view) return;
  $("booking-form").reset();
  fieldError("customer-error", "", "customer");
  fieldError("phone-error", "", "phone");
  fieldError("slot-error", "", "slot");
  fieldError("barber-error");
  fieldError("booking-error");
  setHidden("slot-field", true);
  state.bookingDate = state.date;
  text("booking-day", dateLabel(state.bookingDate));
  const barbers = state.view.barbers.filter((person) => person.active);
  $("booking-barbers").replaceChildren(...(barbers.length ? barbers.map((person) => {
    const radio = node("input");
    radio.type = "radio";
    radio.name = "barber";
    radio.value = person.id;
    radio.checked = state.filter === person.id;
    return node("label", "", radio, node("span", "", person.name));
  }) : [node("p", "field-error", "ضيف حلّاق من «الإدارة» الأول.")]));
  $("booking-dialog").showModal();
  $("customer").focus();
}

async function saveBooking() {
  const data = new FormData($("booking-form"));
  const name = $("customer").value.trim();
  const phone = $("phone").value.replace(/\s/g, "");
  const employee = data.get("barber");
  const appointment = data.get("booking-kind") === "appointment";
  const slot = appointment ? $("slot").value : "";
  const nameError = !name ? "اكتب اسم الزبون." : /[\u0000-\u001f\u007f]/.test(name) ? "اكتب اسم الزبون من غير رموز تحكّم." : "";
  const phoneError = !phone ? "اكتب رقم الموبايل." : !/^01[0-9]{9}$/.test(phone)
    ? "رقم الموبايل لازم يبقى 11 رقم وبيبدأ بـ 01." : "";
  fieldError("customer-error", nameError, "customer");
  fieldError("phone-error", phoneError, "phone");
  fieldError("barber-error", !employee ? "اختار الحلّاق." : "");
  fieldError("slot-error", appointment && !slot ? "اختار الساعة." : "", "slot");
  if (nameError || phoneError || !employee || (appointment && !slot)) return;
  fieldError("booking-error");
  await request("book", { employee, name, phone, day: state.bookingDate, slot: slot ? Number(slot) : null });
  $("booking-dialog").close();
  showMessage("الحجز اتحفظ.");
  await refreshDay();
}

function renderGate() {
  setHidden("pin-form", Boolean(state.token));
  setHidden("manager", !state.token);
  text("pin-title", state.hasPin ? "دخول المدير" : "اعمل رقم سري للمدير");
  text("pin-hint", state.hasPin ? "اكتب الرقم السري عشان تدخل الإدارة." : "اختار 4 أرقام. هتحتاجهم كل مرة تدخل الإدارة.");
  text("unlock", state.hasPin ? "ادخل" : "احفظ الرقم");
  setHidden("pin-forgot", !state.hasPin);
}

function clearManager() {
  state.token = null;
  billingState.reportRequest++;
  billingState.closingRequest++;
  billingState.prices.clear();
  for (const id of ["profit-output", "closing-output", "services"]) $(id).replaceChildren();
  for (const id of ["service-dialog", "stock-price-dialog", "pin-dialog"]) {
    if ($(id).open) $(id).close();
  }
  stock.version++;
  stock.rows = [];
  $("stock-totals").replaceChildren();
  $("stock-history").replaceChildren();
  if ($("stock-dialog").open) $("stock-dialog").close();
  $("cloud-password").value = "";
  if ($("cloud-login-dialog").open) $("cloud-login-dialog").close();
  state.managerRequest++;
  state.removeRequest = null;
  state.preview = null;
  $("pin").value = "";
  for (const id of ["employees", "removed", "report", "categories", "backup-status", "record-counts"]) $(id).replaceChildren();
  if ($("restore-dialog").open) $("restore-dialog").close();
  renderGate();
}

async function lock() {
  clearManager();
  await request("lock");
}

async function navigate(tab) {
  if (tab === state.tab) return;
  const leaving = state.tab === "manager";
  state.tab = tab;
  if (leaving) await lock();
  if (state.tab !== tab) return;
  for (const name of Object.keys(tabs)) {
    setHidden(`tab-${name}`, name !== tab);
    document.querySelector(`[data-tab="${name}"]`).setAttribute("aria-pressed", String(name === tab));
  }
  text("page-title", tabs[tab]);
  setHidden("book-header", tab !== "book");
  setHidden("fab", tab !== "book");
  showMessage();
  if (tab === "manager") {
    renderGate();
    $("pin").focus();
  } else {
    await refreshDay();
  }
}

function cancelRemoval() {
  const intent = state.removeRequest;
  if (!intent) return;
  state.removeRequest = null;
  intent.control.textContent = "شيل";
  intent.control.classList.remove("primary");
}

function personCard(person, totals = [0, 0]) {
  const role = person.barber ? "حلّاق" : "موظف";
  const detail = person.active ? role + " · ميعاد الشغل " + timeLabel(person.start_min) : "اتشال";
  const control = button(person.active ? "شيل" : "رجّعه", "", async () => {
    if (person.active && state.removeRequest?.control !== control) {
      cancelRemoval();
      const intent = { control };
      state.removeRequest = intent;
      control.textContent = "أكّد الشيل";
      control.classList.add("primary");
      setTimeout(() => { if (state.removeRequest === intent) cancelRemoval(); }, 4000);
      return;
    }
    cancelRemoval();
    await request("employee_active", { id: person.id, active: !person.active });
    if (state.filter === person.id) state.filter = null;
    await refreshManager();
  });
  const actions = node("div", "actions", control);
  if (person.barber) actions.append(button(`حجوزات الشهر · ${totals[1]} خلّصوا من ${totals[0]}`, "", async () => {
    const now = new Date();
    state.month = new Date(now.getFullYear(), now.getMonth(), 1);
    billingState.reportFocus = person.id;
    stock.view = "personnel";
    await selectPanel("report");
  }));
  return node("article", "card", avatar(person.name), nameBlock(person.name, detail), actions);
}

function renderEmployees(people, counts = {}) {
  const active = people.filter((p) => p.active);
  const removed = people.filter((p) => !p.active);
  cancelRemoval();
  $("employees").replaceChildren(...(active.length ? active.map((person) => personCard(person, counts[person.id]))
    : [empty("لسه ما ضفتش موظفين. اكتب الاسم تحت وضيف أول موظف.")]));
  $("removed").replaceChildren(...removed.map((person) => personCard(person, counts[person.id])));
  setHidden("removed-section", !removed.length);
}

function renderCategories(categories, stock = []) {
  const sections = categories.map((category) => {
    const id = `item-${category.id}`;
    const input = node("input");
    input.id = id;
    input.maxLength = 120;
    input.placeholder = "اسم الصنف";
    input.required = true;
    const label = node("label", "", "اسم الصنف");
    label.htmlFor = id;
    const quantity = node("input");
    quantity.id = `quantity-${category.id}`;
    quantity.type = "number";
    quantity.inputMode = "numeric";
    quantity.min = "0";
    quantity.max = "1000000000";
    quantity.step = "1";
    quantity.placeholder = "0";
    const quantityLabel = node("label", "", "الكمية عند البداية");
    quantityLabel.htmlFor = quantity.id;
    const purchase = node("input");
    purchase.id = `purchase-${category.id}`;
    purchase.inputMode = "decimal";
    purchase.placeholder = "ج.م.";
    const purchaseLabel = node("label", "", "سعر شراء الوحدة");
    purchaseLabel.htmlFor = purchase.id;
    const retail = node("input");
    retail.id = `retail-${category.id}`;
    retail.inputMode = "decimal";
    retail.placeholder = "ج.م.";
    const retailLabel = node("label", "", "سعر بيع الوحدة");
    retailLabel.htmlFor = retail.id;
    const submit = node("button", "strong", "ضيف صنف");
    submit.type = "submit";
    const form = node("form", "stack", node("div", "fields",
      node("div", "", label, input), node("div", "", quantityLabel, quantity),
      node("div", "", purchaseLabel, purchase), node("div", "", retailLabel, retail)), submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      busy(submit, async () => {
        await request("add_item", { category: category.id, name: input.value, quantity: Number(quantity.value || 0), purchase: moneyInput(purchase.id), retail: moneyInput(retail.id) });
        await refreshManager();
        $(id)?.focus();
      });
    });
    const products = stock.filter((product) => product.category_id === category.id);
    const cards = products.map((product) => node("article", "stock-card",
      node("h4", "", product.name),
      tags([`الكمية عند البداية · ${product.opening}`, `المتبقي · ${product.balance}`]),
      node("div", "actions stock-actions",
        button("الأسعار", "", () => openStockPrice(product)),
        button("بيع للمحل", "", () => openStock("inbound", product.id)),
        button("بيع للزبون", "", () => openStock("sale", product.id)),
        button("جرد دلوقتي", "", () => openStock("count", product.id)),
        button("سجل الحركة", "", () => showStockHistory(product.id))
      )));
    const count = category.items.length;
    const detail = count === 0 ? "لسه ما فيهوش أصناف" : count === 1 ? "صنف واحد" : count === 2 ? "صنفين" : `${count} أصناف`;
    return node("section", "panel", node("h3", "", category.name), node("p", "detail", detail), ...cards, form);
  });
  $("categories").replaceChildren(...(sections.length ? sections : [empty("لسه ما ضفتش أنواع. اكتب اسم النوع فوق وضيفه.")]));
}

const stock = { view: "personnel", version: 0, selected: "", products: [], rows: [], limit: 50, edit: null };
const stockTitles = { inbound: "بيع للمحل", sale: "بيع للزبون", usage: "سجّل استخدام صنف", count: "جرد دلوقتي" };

function fillStockDates() {
  const today = new Date();
  const from = new Date(today);
  if ($("stock-period").value === "custom") return;
  if ($("stock-period").value === "week") from.setDate(from.getDate() - 6);
  if ($("stock-period").value === "month") from.setDate(1);
  $("stock-from").value = dateKey(from);
  $("stock-to").value = dateKey(today);
}

function stockFilters() {
  return { from: $("stock-from").value, to: $("stock-to").value, item: $("stock-filter").value || null };
}

function renderStockRows() {
  $("stock-history").replaceChildren(...stock.rows.slice(0, stock.limit).map((entry) => {
    const sign = entry.quantity > 0 ? "+" : "";
    const detail = [
      `${entry.timestamp.slice(0, 10)} · ${entry.timestamp.slice(11, 19)}`,
      entry.employee_name,
      entry.actual === null ? null : `العد الفعلي ${entry.actual}`
    ].filter(Boolean).join(" · ");
    const card = node("article", "panel stock-entry", node("h4", "", `${entry.name} · ${entry.kind_label}`),
      node("p", "muted", detail), tags([`الحركة ${sign}${entry.quantity}`, `الرصيد بعدها ${entry.balance}`]));
    if (entry.reversible) card.append(button("صحّح الحركة", "", async () => {
      if (!window.confirm("تسجيل حركة تصحيح عكس الحركة دي؟")) return;
      await request("stock_record", { item: entry.item, kind: "reverse", original: entry.id });
      await refreshStockReport();
    }));
    return card;
  }));
  if (!stock.rows.length) $("stock-history").append(empty("مفيش حركات في الفترة دي."));
  setHidden("stock-more", stock.rows.length <= stock.limit);
}

async function refreshStockReport() {
  const version = ++stock.version;
  fieldError("stock-report-error", "");
  const report = await request("stock_report", stockFilters());
  if (version !== stock.version || stock.view !== "stock" || state.panel !== "report" || !state.token) return;
  $("stock-totals").replaceChildren(...report.summaries.map(({ product, totals }) =>
    node("article", "panel stock-entry", node("h4", "", `${product.category} · ${product.name}`), tags([
      `رصيد البداية ${totals.opening}`, `بيع للمحل ${totals.inbound}`, `استخدام ${totals.usage}`,
      `بيع للزبون ${totals.sale}`, `تسويات ${totals.adjustment}`, `المتبقي ${totals.balance}`
    ]))));
  if (!report.summaries.length) $("stock-totals").append(empty("مفيش أصناف لعرضها."));
  stock.rows = report.movements;
  stock.limit = 50;
  renderStockRows();
}

async function selectReport(mode) {
  stock.view = mode;
  setHidden("personnel-report", mode !== "personnel");
  setHidden("stock-report", mode !== "stock");
  setHidden("profit-report", mode !== "profit");
  $("report-personnel").setAttribute("aria-pressed", String(mode === "personnel"));
  $("report-stock").setAttribute("aria-pressed", String(mode === "stock"));
  $("report-profit").setAttribute("aria-pressed", String(mode === "profit"));
  if (mode === "profit") return renderProfit();
  if (mode === "personnel") return refreshManager();
  const catalog = await request("stock_catalog");
  if (stock.view !== "stock" || !state.token || state.panel !== "report") return;
  $("stock-filter").replaceChildren(new Option("كل الأصناف", ""), ...catalog.products.map((product) =>
    new Option(`${product.category} · ${product.name}`, product.id)));
  $("stock-filter").value = catalog.products.some((product) => product.id === stock.selected) ? stock.selected : "";
  if (!$("stock-from").value) fillStockDates();
  await refreshStockReport();
}

async function showStockHistory(item) {
  stock.selected = item;
  stock.view = "stock";
  $("stock-period").value = "month";
  fillStockDates();
  await selectPanel("report");
}

function showStockBalance() {
  const product = stock.products.find((entry) => entry.id === $("stock-item").value);
  text("stock-balance", product ? `المتبقي المسجّل · ${product.balance}` : "");
  const sale = stock.edit === "sale" || (stock.edit === "usage" && $("stock-reason").value === "sale");
  setHidden("stock-sale-fields", !sale);
  setMoneyInput("stock-sale-price", product?.retail);
  setMoneyInput("stock-purchase", billingState.prices.get(product?.id)?.purchase);
}

async function openStock(kind, item = "") {
  const catalog = await request("stock_catalog");
  if (!catalog.products.length) throw "ضيف صنف وكمية من الإدارة الأول.";
  if (kind === "usage" && !catalog.employees.length) throw "ضيف موظف من الإدارة الأول.";
  stock.products = catalog.products;
  stock.edit = kind;
  setHidden("stock-reason-field", kind !== "usage");
  setHidden("stock-purchase-field", kind !== "inbound");
  $("stock-reason").value = "usage";
  $("stock-buyer").value = "";
  text("stock-title", kind === "usage" ? "سجّل استخدام أو بيع صنف" : stockTitles[kind]);
  text("stock-quantity-label", kind === "count" ? "العدد الفعلي اللي عدّيته" : "الكمية");
  $("stock-item").replaceChildren(...catalog.products.map((product) =>
    new Option(`${product.category} · ${product.name}`, product.id)));
  if (item) $("stock-item").value = item;
  $("stock-quantity").min = kind === "count" ? "0" : "1";
  $("stock-quantity").value = kind === "count" ? "" : "1";
  const employee = $("stock-employee");
  employee.replaceChildren(new Option(kind === "usage" ? "اختار الموظف" : "اختياري", ""),
    ...catalog.employees.map((person) => new Option(person.name, person.id)));
  employee.required = kind === "usage";
  setHidden("stock-employee-field", kind === "count");
  fieldError("stock-error", "");
  showStockBalance();
  $("stock-dialog").showModal();
}

function renderReport(data) {
  const cards = data.people.map((person) => {
    const worked = `${Math.floor(person.worked / 60)} ساعة${person.worked % 60 ? ` و${person.worked % 60} دقيقة` : ""}`;
    const summary = node("summary", "", avatar(person.name), node("div", "card-copy", node("div", "name", person.name),
      tags([`حضر ${person.present} يوم`, `غاب ${person.absent} يوم`, `التأخير: ${person.late ? duration(person.late) : "مفيش"}`, `ساعات الشغل: ${worked}`])));
    const rows = person.days.map(({date, shift, late}) => {
      const datePart = dateLabel(date);
      const info = shift
        ? `من ${storedTime(shift.in_at)} ${shift.out_at ? `إلى ${storedTime(shift.out_at)}${shift.out_at.slice(0, 10) !== date ? ` · ${dateLabel(shift.out_at.slice(0, 10))}` : ""}` : shift.archived ? "والانصراف مش متسجّل" : "ولسه ما انصرفش"}`
        : "غاب اليوم كله";
      const latePart = !shift ? "غياب" : late ? `اتأخر ${duration(late)}` : "في الميعاد";
      return node("div", "report-row", node("span", "", datePart), node("span", "", info), node("span", !shift || late ? "late" : "", latePart));
    });
    const card = node("details", "panel report-card", summary, ...(rows.length ? rows : [empty("مفيش حضور متسجّل في الشهر ده.")]));
    if (person.barber) {
      const bookings = person.bookings || [];
      const details = node("details", "section-gap", node("summary", "", `الحجوزات · ${person.completed} خلّصوا من ${bookings.length}`));
      details.append(...bookings.map((booking) => {
        const date = `${dateLabel(booking.day)} · ${booking.slot === null ? (booking.done === null ? "بالدور" : timeLabel(booking.done)) : timeLabel(booking.slot)}`;
        const line = node("div", "invoice-line", node("span", "", `${booking.name} · ${date}`));
        if (booking.invoice) line.append(button("الفاتورة", "", () => showInvoice(booking.invoice)));
        else line.append(node("strong", "", booking.done === null ? "لسه" : "خلّص"));
        return line;
      }));
      if (!bookings.length) details.append(empty("مفيش حجوزات للشهر ده."));
      details.open = billingState.reportFocus === person.id;
      card.append(details);
    }
    card.dataset.employee = person.id || "";
    card.open = true;
    return card;
  });
  $("report").replaceChildren(...(cards.length ? cards : [empty("مفيش موظفين في تقرير الشهر ده.")]));
}

async function refreshManager() {
  if (state.tab !== "manager" || !state.token) return;
  const version = ++state.managerRequest;
  const { panel } = state;
  let data;
  if (panel === "report") {
    if (stock.view === "stock" || stock.view === "profit") return selectReport(stock.view);
    const year = state.month.getFullYear();
    const month = state.month.getMonth();
    text("month-label", `${months[month]} ${year}`);
    data = await request("report", { year, month: month + 1 });
  } else if (panel === "closing") {
    return renderClosing();
  } else if (panel === "backup") {
    data = await request("backup_status");
  } else {
    data = await request("manager");
  }
  if (version !== state.managerRequest || state.panel !== panel) return;
  if (panel === "employees") renderEmployees(data.people, data.barber_totals);
  if (panel === "services") renderServices(data.services);
  if (panel === "categories") {
    billingState.prices = new Map((data.prices || []).map((price) => [price.item, price]));
    renderCategories(data.categories, data.stock);
  }
  if (panel === "report") {
    renderReport(data);
    if (billingState.reportFocus) {
      [...$("report").children].find((card) => card.dataset.employee === billingState.reportFocus)?.scrollIntoView({ block: "start" });
      billingState.reportFocus = null;
    }
  }
  if (panel === "backup") renderBackup(data);
}

async function selectPanel(panel) {
  if (!state.token) return;
  state.panel = panel;
  for (const control of document.querySelectorAll("[data-panel]")) {
    const active = panel === control.dataset.panel;
    control.setAttribute("aria-pressed", String(active));
    setHidden(`panel-${control.dataset.panel}`, !active);
  }
  showMessage();
  if (panel === "report") return selectReport(stock.view);
  await refreshManager();
}

async function moveMonth(amount) {
  state.month = new Date(state.month.getFullYear(), state.month.getMonth() + amount, 1);
  await refreshManager();
}

function renderBackup({ local, progress, recovery_mode: recovery, cloud_configured: linked }) {
  text("cloud-login-open", linked ? "غيّر حساب النسخ" : "تسجيل دخول لحساب النسخ");
  setHidden("cloud-disconnect", !linked);
  const statuses = [
    ["قاعدة البيانات المحلية", recovery ? "شغّالة في وضع الاسترجاع. الملف القديم محفوظ على الجهاز." : "شغّالة"],
    ["الاتصال بقاعدة البيانات", linked ? "الجهاز جاهز للنسخ" : "سجّل دخول لحساب النسخ"],
    ["تغييرات مستنية النسخ", String(local.pending)],
    ["آخر حفظ ناجح", savedDate(local.last_export)],
    ["آخر نتيجة", local.last_result || "لسه مفيش"],
  ];
  $("backup-status").replaceChildren(...statuses.flatMap(([key, value]) => [node("dt", "", key), node("dd", "", value)]));
  $("record-counts").replaceChildren(...Object.entries(countLabels).map(([key,label]) => node("span", "", `${label} · ${local.counts[key] || 0}`)));
  setHidden("backup-progress", !progress.active);
  if (progress.total > 0) {
    $("progress-bar").max = progress.total;
    $("progress-bar").value = progress.staged;
    text("progress-text", progress.staged < progress.total
      ? `اتجهّز ${progress.staged} من ${progress.total} سجل.` : "الدفعات جاهزة. جاري تأكيد الحفظ.");
  } else {
    $("progress-bar").removeAttribute("value");
    text("progress-text", "جاري الاتصال بقاعدة البيانات…");
  }
}

function previewRestore(preview) {
  if (!preview) return;
  state.preview = preview.id;
  fieldError("restore-error");
  text("restore-info", `${preview.from_cloud ? "نسخة قاعدة البيانات" : "نسخة من الجهاز"} · ${savedDate(preview.saved_at)} · ${preview.count} سجل`);
  text("restore-pending", preview.pending
    ? `في ${preview.pending} تغيير محلي مستني النسخ. التغييرات هتفضل في نسخة الأمان لو كملت.`
    : "النسخة المختارة هي اللي هتظهر بعد الاسترجاع.");
  $("restore-dialog").showModal();
  $("restore-cancel").focus();
}

async function backupAction(action, fields = {}) {
  if (state.backupBusy) return;
  state.backupBusy = true;
  showMessage("", false, "backup-message");
  const controls = [...document.querySelectorAll("#panel-backup button")];
  for (const control of controls) control.disabled = true;
  let progress = null;
  if (action === "cloud_export") {
    setHidden("backup-progress", false);
    $("progress-bar").removeAttribute("value");
    text("progress-text", "جاري الاتصال بقاعدة البيانات…");
    progress = setInterval(() => {
      if (state.panel === "backup" && state.tab === "manager") refreshManager().catch(() => {});
    }, 650);
  }
  try {
    const result = await request(action, fields);
    if (!state.token || state.tab !== "manager") return;
    if (action === "cloud_export") showMessage(result.count
      ? `اتحفظ ${result.count} سجل على قاعدة البيانات.` : "مفيش تغييرات جديدة محتاجة تتحفظ.", false, "backup-message");
    if (action === "local_create" && result) showMessage("النسخة اتحفظت على الجهاز.", false, "backup-message");
    if (action === "local_preview" || action === "cloud_preview") previewRestore(result);
    if (action === "legacy_import" && result !== null) {
      showMessage(result ? `اتضاف ${result} سجل من النسخة القديمة.` : "البيانات دي موجودة بالفعل، أو الملف مفيهوش سجلات.", false, "backup-message");
      await refreshDay();
    }
  } catch (error) {
    showMessage(errorText(error), true, "backup-message");
  } finally {
    clearInterval(progress);
    state.backupBusy = false;
    for (const control of controls) control.disabled = false;
    await refreshManager();
  }
}

function bindForm(id, handler, onError) {
  $(id).addEventListener("submit", (event) => {
    event.preventDefault();
    if (event.submitter) busy(event.submitter, () => handler(event), onError);
  });
}

function bindButton(id, handler, onError) {
  $(id).addEventListener("click", () => busy($(id), handler, onError));
}

function leaveSplash(focus = false) {
  if ($("splash").classList.contains("out")) return;
  $("splash").classList.add("out");
  $("splash").inert = true;
  if (focus) document.querySelector("[data-tab='book']").focus();
  setTimeout(() => setHidden("splash", true), 380);
}

function tick() {
  const date = new Date();
  const second = date.getSeconds();
  const minute = date.getMinutes() + second / 60;
  const hour = date.getHours() + minute / 60;
  for (const [id, angle] of [["hh", hour * 30], ["hm", minute * 6], ["hs", second * 6]]) {
    $(id).setAttribute("transform", `rotate(${angle} 50 50)`);
  }
  $("clock").setAttribute("aria-label", `الساعة ${timeLabel(date.getHours() * 60 + date.getMinutes())}`);
  const today = dateKey(date);
  text("today-label", dateLabel(today));
  if (today === state.today) return;
  if (state.date === state.today) state.date = today;
  const previous = localDate(state.today);
  if (state.month.getFullYear() === previous.getFullYear() && state.month.getMonth() === previous.getMonth()) {
    state.month = new Date(date.getFullYear(), date.getMonth(), 1);
  }
  state.today = today;
  refreshDay().then(refreshManager).catch((error) => showMessage(errorText(error), true));
}

fillTimes($("slot"), 600, 1320);
fillTimes($("employee-start"), 360, 840);
$("employee-start").value = "600";
$("splash").addEventListener("click", () => leaveSplash(true));
setTimeout(leaveSplash, 3200);
tick();
setInterval(tick, 1000);
applyTheme(state.theme);

for (const control of document.querySelectorAll("[data-tab]")) control.addEventListener("click", () => busy(control, () => navigate(control.dataset.tab)));
for (const control of document.querySelectorAll("[data-panel]")) control.addEventListener("click", () => busy(control, () => selectPanel(control.dataset.panel)));
bindButton("theme", async () => {
  const themes = Object.keys(themeLabels);
  const theme = themes[(themes.indexOf(state.theme) + 1) % themes.length];
  await request("theme", { theme });
  applyTheme(theme);
});
bindButton("stock-use", () => openStock("usage"));
bindButton("stock-cancel", () => $("stock-dialog").close());
$("stock-item").addEventListener("change", showStockBalance);
$("stock-reason").addEventListener("change", showStockBalance);
bindForm("stock-form", async () => {
  const reception = stock.edit === "usage";
  const kind = reception ? $("stock-reason").value : stock.edit;
  await request(reception ? "stock_use" : "stock_record", {
    kind, item: $("stock-item").value, quantity: Number($("stock-quantity").value),
    purchase: kind === "inbound" ? moneyInput("stock-purchase") : null,
    sale_price: kind === "sale" ? moneyInput("stock-sale-price") : null,
    buyer: kind === "sale" ? $("stock-buyer").value : null,
    employee: $("stock-employee").value || null
  });
  $("stock-dialog").close();
  await refreshManager();
  showMessage(kind === "count" ? "الجرد اتسجّل." : "حركة الصنف اتسجّلت.");
}, (error) => fieldError("stock-error", errorText(error)));
bindButton("report-personnel", () => selectReport("personnel"));
bindButton("report-stock", () => selectReport("stock"));
$("stock-period").addEventListener("change", fillStockDates);
for (const id of ["stock-from", "stock-to"]) {
  $(id).addEventListener("change", () => { $("stock-period").value = "custom"; });
}
$("stock-filter").addEventListener("change", () => { stock.selected = $("stock-filter").value; });
bindForm("stock-report-form", refreshStockReport, (error) => fieldError("stock-report-error", errorText(error)));
bindButton("stock-excel", async () => {
  fieldError("stock-report-error", "");
  if (await request("stock_excel", stockFilters())) showMessage("ملف Excel اتحفظ.");
}, (error) => fieldError("stock-report-error", errorText(error)));
bindButton("stock-more", () => { stock.limit += 50; renderStockRows(); });
bindButton("prev-day", () => moveDay(-1));
bindButton("next-day", () => moveDay(1));
bindButton("prev-month", () => moveMonth(-1));
bindButton("next-month", () => moveMonth(1));
bindButton("book-header", openBooking);
bindButton("fab", openBooking);
bindButton("cancel-booking", () => $("booking-dialog").close());
$("booking-dialog").addEventListener("click", (event) => {
  if (event.target === $("booking-dialog")) $("booking-dialog").close();
});
for (const id of ["customer", "phone", "slot"]) {
  $(id).addEventListener("input", () => fieldError(`${id}-error`, "", id));
}
$("booking-barbers").addEventListener("change", () => fieldError("barber-error"));
$("booking-form").addEventListener("change", (event) => {
  if (event.target.name !== "booking-kind") return;
  const appointment = event.target.value === "appointment";
  setHidden("slot-field", !appointment);
  if (!appointment) {
    $("slot").value = "";
    fieldError("slot-error", "", "slot");
  }
});
bindForm("booking-form", saveBooking, (error) => fieldError("booking-error", errorText(error)));

bindForm("pin-form", async () => {
  const original = state.managerRequest;
  fieldError("pin-error");
  const pin = $("pin").value;
  $("pin").value = "";
  let result;
  try {
    result = await request("unlock", { pin });
  } catch (error) {
    if (state.hasPin && pin === "0000" && errorText(error) === "الرقم السري غلط.") {
      openPin("reset");
      return;
    }
    throw error;
  }
  if (state.tab !== "manager" || state.managerRequest !== original) {
    if (state.tab !== "manager") await request("lock");
    return;
  }
  state.token = result.token;
  state.hasPin = true;
  renderGate();
  await selectPanel("employees");
}, (error) => fieldError("pin-error", errorText(error), "pin"));
$("pin").addEventListener("input", () => fieldError("pin-error", "", "pin"));
bindButton("lock", async () => { await lock(); $("pin").focus(); });
bindForm("employee-form", async () => {
  const role = new FormData($("employee-form")).get("employee-role");
  await request("add_employee", { name: $("employee-name").value, barber: role === "barber", start_min: Number($("employee-start").value) });
  $("employee-name").value = "";
  showMessage();
  await refreshManager();
});
bindForm("category-form", async () => {
  await request("add_category", { name: $("category-name").value });
  $("category-name").value = "";
  showMessage();
  await refreshManager();
});
bindButton("local-create", () => backupAction("local_create"));
bindButton("local-restore", () => backupAction("local_preview"));
bindButton("legacy-import", () => backupAction("legacy_import"));
$("cloud-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const action = event.submitter?.value || "cloud_export";
  backupAction(action).catch((error) => showMessage(errorText(error), true, "backup-message"));
});
bindButton("cloud-login-open", () => {
  fieldError("cloud-login-error", "");
  $("cloud-login-dialog").showModal();
});
bindButton("cloud-login-cancel", () => $("cloud-login-dialog").close());
$("cloud-login-dialog").addEventListener("close", () => { $("cloud-password").value = ""; });
bindForm("cloud-login-form", async () => {
  fieldError("cloud-login-error", "");
  const email = $("cloud-email").value;
  const password = $("cloud-password").value;
  $("cloud-password").value = "";
  await request("cloud_connect", { email, password });
  $("cloud-login-dialog").close();
  showMessage("حساب النسخ اتربط بالجهاز.", false, "backup-message");
  await refreshManager();
}, (error) => fieldError("cloud-login-error", errorText(error)));
bindButton("cloud-disconnect", async () => {
  await request("cloud_disconnect");
  $("cloud-email").value = "";
  showMessage("حساب النسخ خرج من الجهاز.", false, "backup-message");
  await refreshManager();
}, (error) => showMessage(errorText(error), true, "backup-message"));
bindButton("restore-cancel", () => $("restore-dialog").close());
$("restore-dialog").addEventListener("cancel", (event) => { if (state.restoring) event.preventDefault(); });
$("restore-dialog").addEventListener("close", () => {
  if (state.preview && state.token) request("preview_cancel").catch(() => {});
  state.preview = null;
});
bindButton("restore-confirm", async () => {
  const id = state.preview;
  if (!id) return;
  state.restoring = true;
  $("restore-cancel").disabled = true;
  fieldError("restore-error");
  try {
    await request("restore", { preview_id: id });
    state.preview = null;
    $("restore-dialog").close();
    state.filter = null;
    showMessage("النسخة اترجعت بنجاح.", false, "backup-message");
    await refreshDay();
    await refreshManager();
  } finally {
    state.restoring = false;
    $("restore-cancel").disabled = false;
  }
}, (error) => fieldError("restore-error", errorText(error)));

setupBilling();
refreshDay().catch((error) => showMessage(errorText(error), true));
