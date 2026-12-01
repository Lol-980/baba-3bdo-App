"use strict";

const days = ["الأحد", "الاتنين", "التلات", "الأربع", "الخميس", "الجمعة", "السبت"];
const months = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
const themeLabels = { system: "لون الجهاز", light: "فاتح", dark: "غامق" };
const tabs = { book: "الحجوزات", staff: "حضور وانصراف الموظفين", manager: "الإدارة" };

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
  viewer: false,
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

function endEntry(person, done, remaining) {
  return node("article", "card", avatar(person.name),
    nameBlock(person.name, `خلّص ${done} · فاضل ${remaining}`));
}

let bookingPress = null;
let bookingRenderDeferred = false;
let suppressedBookingClick = null;

function canMoveBooking(booking) {
  return booking.done_min === null && !state.view.invoices?.[booking.id];
}

function matchingBookings(timed) {
  return state.view.bookings.filter((booking) => canMoveBooking(booking) &&
    (booking.slot !== null) === timed && (!state.filter || booking.employee === state.filter));
}

async function saveBookingMove(source, target, context, placement) {
  if (state.tab !== "book" || state.viewer || context.day !== state.date || context.employee !== state.filter) {
    throw "افتح يوم الحجز وجرّب تاني.";
  }
  await request("booking_reorder", {
    id: source.id, target: target.id, day: context.day, employee: context.employee,
    slot: source.slot, target_slot: target.slot, placement,
  });
  await refreshDay();
  showMessage(source.slot === null ? "ترتيب الدور اتحفظ." : "المعادين اتبدّلوا.");
}

function openBookingMove(booking, dropTargetId = null) {
  const timed = booking.slot !== null;
  const candidates = matchingBookings(timed);
  const source = candidates.find((candidate) => candidate.id === booking.id);
  if (!source) return;
  const context = { day: state.date, employee: state.filter };
  const targets = candidates.filter((candidate) => candidate !== source && (!timed || candidate.slot !== source.slot));
  const dropTarget = targets.find((candidate) => candidate.id === dropTargetId);
  if (!targets.length || (dropTargetId && !dropTarget)) return;

  const title = node("h2", "", timed ? "تبدّل المعادين؟" : `غيّر دور ${source.name}`);
  title.id = "booking-move-title";
  const summary = node("p", "muted section-gap");
  summary.setAttribute("aria-live", "polite");
  const choices = node("select", "", new Option("اختار حجز", ""), ...targets.map((target) =>
    new Option(`${target.name} · ${timed ? timeLabel(target.slot) : `رقم ${candidates.indexOf(target) + 1}`}`, target.id)));
  choices.id = "booking-move-target";
  const label = node("label", "", timed ? "الحجز اللي هتبدّل معاه" : "المكان الجديد في الدور");
  label.htmlFor = choices.id;
  const choiceField = node("div", "", label, choices);
  choiceField.hidden = Boolean(dropTarget);
  const error = node("p", "field-error");
  error.setAttribute("role", "status");
  error.hidden = true;
  const submit = node("button", "primary", timed ? "بدّل المعادين" : "انقل الحجز");
  submit.type = "submit";
  const cancel = button("إلغاء", "", () => dialog.close());
  const form = node("form", "modal", title, choiceField, summary, error, node("div", "actions section-gap", submit, cancel));
  const dialog = node("dialog", "", form);
  dialog.setAttribute("aria-labelledby", title.id);

  function updateTarget() {
    const target = dropTarget || targets.find((candidate) => candidate.id === choices.value);
    submit.disabled = !target;
    summary.hidden = !timed || !target;
    if (timed && target) {
      summary.replaceChildren(node("span", "", `${source.name} هيبقى الساعة ${timeLabel(target.slot)}`),
        node("br"), node("span", "", `${target.name} هيبقى الساعة ${timeLabel(source.slot)}`));
    }
    error.hidden = true;
    return target;
  }
  updateTarget();
  choices.addEventListener("change", updateTarget);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const target = updateTarget();
    if (!target) return;
    const placement = candidates.indexOf(source) < candidates.indexOf(target) ? "after" : "before";
    busy(submit, async () => {
      choices.disabled = true;
      cancel.disabled = true;
      try {
        await saveBookingMove(source, target, context, placement);
        dialog.close();
      } finally {
        choices.disabled = false;
        cancel.disabled = false;
      }
    }, (failure) => {
      error.textContent = errorText(failure);
      error.hidden = false;
    });
  });
  dialog.addEventListener("cancel", (event) => { if (choices.disabled) event.preventDefault(); });
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

function bookingDropTarget(press, x, y) {
  const hovered = document.elementFromPoint(x, y)?.closest("[data-booking-move]");
  return hovered !== press.card && hovered?.parentElement === press.card.parentElement &&
    (press.booking.slot === null || hovered.dataset.bookingSlot !== press.card.dataset.bookingSlot) ? hovered : null;
}

function finishBookingPress(press, event) {
  if (bookingPress !== press) return;
  const point = event?.changedTouches?.[0] || event;
  const target = point && press.active ? bookingDropTarget(press, point.clientX, point.clientY) : null;
  const placement = target && (press.card.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING)
    ? "after" : "before";
  clearTimeout(press.timer);
  cancelAnimationFrame(press.frame);
  press.listeners.abort();
  press.card.classList.remove("booking-drag-source");
  press.target?.classList.remove("booking-drop-target");
  press.preview?.remove();
  bookingPress = null;
  if (press.active) {
    event?.preventDefault();
    suppressedBookingClick = press.booking.id;
  }
  if (bookingRenderDeferred) {
    bookingRenderDeferred = false;
    requestAnimationFrame(() => { if (state.tab === "book") renderBookings(); });
  }
  if (!target || press.context.day !== state.date || press.context.employee !== state.filter || state.viewer || state.tab !== "book") return;
  if (press.booking.slot !== null) {
    openBookingMove(press.booking, target.dataset.bookingMove);
  } else {
    const destination = matchingBookings(false).find((booking) => booking.id === target.dataset.bookingMove);
    if (destination) saveBookingMove(press.booking, destination, press.context, placement)
      .catch((failure) => showMessage(errorText(failure), true));
  }
}

function trackBookingPress(press) {
  if (bookingPress !== press) return;
  const edge = 64;
  if (press.y < edge) window.scrollBy(0, -Math.ceil(Math.max(0, edge - press.y) / 4));
  if (press.y > window.innerHeight - edge) window.scrollBy(0, Math.ceil(Math.max(0, press.y - window.innerHeight + edge) / 4));
  const previewX = Math.max(8, Math.min(press.x + 12, window.innerWidth - press.preview.offsetWidth - 8));
  press.preview.style.transform = `translate(${previewX}px, ${Math.max(8, press.y - 42)}px)`;
  const target = bookingDropTarget(press, press.x, press.y);
  if (target !== press.target) {
    press.target?.classList.remove("booking-drop-target");
    target?.classList.add("booking-drop-target");
    press.target = target;
  }
  press.frame = requestAnimationFrame(() => trackBookingPress(press));
}

function startBookingPress(event, booking, card) {
  const touch = event.type === "touchstart";
  if (bookingPress || (touch ? event.touches.length !== 1 : event.button !== 0)) return;
  suppressedBookingClick = null;
  const point = touch ? event.touches[0] : event;
  const press = { booking, card, startX: point.clientX, startY: point.clientY, x: point.clientX, y: point.clientY,
    active: false, frame: null, target: null, listeners: new AbortController(),
    context: { day: state.date, employee: state.filter } };
  bookingPress = press;
  press.timer = setTimeout(() => {
    press.active = true;
    card.classList.add("booking-drag-source");
    press.preview = node("span", "booking-drag-preview", booking.name);
    press.preview.setAttribute("aria-hidden", "true");
    document.body.append(press.preview);
    trackBookingPress(press);
  }, 420);
  const signal = press.listeners.signal;
  document.addEventListener(touch ? "touchmove" : "mousemove", (move) => {
    if (touch && move.touches.length !== 1) return finishBookingPress(press);
    const next = touch ? move.touches[0] : move;
    press.x = next.clientX;
    press.y = next.clientY;
    if (press.active) move.preventDefault();
    else if (Math.hypot(press.x - press.startX, press.y - press.startY) > 10) {
      suppressedBookingClick = booking.id;
      finishBookingPress(press);
    }
  }, { signal, passive: false });
  document.addEventListener(touch ? "touchend" : "mouseup", (end) => finishBookingPress(press, end), { signal, passive: false });
  document.addEventListener("touchcancel", () => finishBookingPress(press), { signal });
  document.addEventListener("keydown", (key) => { if (key.key === "Escape") finishBookingPress(press); }, { signal });
  window.addEventListener("blur", () => finishBookingPress(press), { signal });
}

function bookingCard(booking, barber, next, queueNumber, movable) {
  const done = booking.done_min !== null;
  const card = node("article", `card booking-card${done ? " done" : next ? " next" : ""}`);
  if (booking.slot !== null) {
    const [hour, meridiem] = clockParts(booking.slot);
    card.append(node("div", "time", hour, node("small", "", meridiem)));
  } else {
    card.append(node("div", "avatar", done ? "✓" : String(queueNumber)));
  }
  const copy = nameBlock(booking.name, `الحلّاق: ${barber}`);
  if (movable) {
    card.dataset.bookingMove = booking.id;
    card.dataset.bookingSlot = booking.slot ?? "";
    const grip = node("span", "", "↕");
    grip.setAttribute("aria-hidden", "true");
    const handle = node("button", "name booking-move-handle", node("span", "", booking.name), grip);
    handle.type = "button";
    handle.setAttribute("aria-label", `غيّر مكان حجز ${booking.name}`);
    handle.addEventListener("click", (event) => {
      if (event.detail && suppressedBookingClick === booking.id) return;
      openBookingMove(booking);
    });
    handle.addEventListener("contextmenu", (event) => event.preventDefault());
    handle.addEventListener("touchstart", (event) => startBookingPress(event, booking, card), { passive: true });
    handle.addEventListener("mousedown", (event) => startBookingPress(event, booking, card));
    copy.firstElementChild.replaceWith(handle);
  }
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
  if (!state.viewer && !state.view?.invoices?.[booking.id]) actions.append(button("حذف الحجز", "", async () => {
    if (!window.confirm(`تحذف حجز ${booking.name} نهائيًا؟ الحجز هيخرج من العدّاد.`)) return;
    await request("booking_delete", { id: booking.id });
    await refreshDay();
  }));
  card.append(copy, state.viewer ? node("span", "badge", done ? "خلّص" : "لسه") : actions);
  return card;
}

function renderBookings() {
  if (!state.view) return;
  if (bookingPress) {
    bookingRenderDeferred = true;
    return;
  }
  const { bookings, barbers } = state.view;
  if (state.filter && !barbers.some((person) => person.id === state.filter)) state.filter = null;
  const counts = new Map();
  const finished = new Map();
  for (const booking of bookings) {
    counts.set(booking.employee, (counts.get(booking.employee) || 0) + 1);
    if (booking.done_min !== null) finished.set(booking.employee, (finished.get(booking.employee) || 0) + 1);
  }
  const filtered = state.filter ? bookings.filter((item) => item.employee === state.filter) : bookings;
  const waitlist = filtered.filter((booking) => booking.slot === null && booking.done_min === null);
  const servedQueue = filtered.filter((booking) => booking.slot === null && booking.done_min !== null);
  const queueCount = waitlist.length + servedQueue.length;
  const appointments = filtered.filter((booking) => booking.slot !== null).sort((a, b) => a.slot - b.slot);
  const movableQueue = !state.viewer && waitlist.filter(canMoveBooking).length > 1;
  const movableAppointments = !state.viewer && new Set(appointments.filter(canMoveBooking).map((booking) => booking.slot)).size > 1;
  const done = state.filter ? (finished.get(state.filter) || 0) : [...finished.values()].reduce((a, b) => a + b, 0);
  const names = new Map(barbers.map((p) => [p.id, p.name]));

  text("day-label", `${state.date === state.today ? "النهارده · " : ""}${dateLabel(state.date)}`);
  $("stats").replaceChildren(...[
    [filtered.length, state.date === state.today ? "زباين النهارده" : "زباين اليوم"],
    [queueCount, "بالدور"], [appointments.length, "بميعاد"], [done, "خلّصوا"],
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

  $("queue").replaceChildren(...(queueCount
    ? [...waitlist.map((item, index) => bookingCard(item, names.get(item.employee), index === 0, index + 1, movableQueue && canMoveBooking(item))),
      ...servedQueue.map((item) => bookingCard(item, names.get(item.employee), false, 0, false))]
    : [empty("مفيش حد بالدور. دوس «احجز لزبون» عشان تضيف زبون.")]));
  $("appts").replaceChildren(...(appointments.length
    ? appointments.map((item) => bookingCard(item, names.get(item.employee), false, 0, movableAppointments && canMoveBooking(item)))
    : [empty("مفيش مواعيد. اختار «بميعاد» وإنت بتحجز لزبون.")]));
  text("queue-count", String(queueCount));
  text("appt-count", String(appointments.length));
  setHidden("end", !barbers.length);
  $("tally").replaceChildren(...barbers.map((p) => endEntry(p, finished.get(p.id) || 0, (counts.get(p.id) || 0) - (finished.get(p.id) || 0))));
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
    return node("article", "card", avatar(name), nameBlock(name, detail), ...(state.viewer ? [] : [control]));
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
  state.viewer = Boolean(data.viewer);
  applyDeviceLayout();
  state.hasPin = data.has_pin;
  applyTheme(data.theme);
  if (state.tab === "staff") renderStaff();
  if (state.tab === "book") { renderBookings(); await renderRecentStock(); }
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
  for (const id of ["service-dialog", "stock-price-dialog", "pin-dialog", "employee-dialog", "attendance-dialog", "tablet-dialog"]) {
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
  for (const id of ["employees", "removed", "report", "categories"]) $(id).replaceChildren();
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
  applyDeviceLayout();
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

function personCard(person, totals = [0, 0], terms = {}) {
  const role = person.barber ? "حلّاق" : "موظف";
  const start = terms.start ?? person.start_min;
  const end = start + (terms.minutes ?? 720);
  const detail = person.active
    ? `${role} · من ${timeLabel(start)} لـ${timeLabel(end % 1440)}${end >= 1440 ? " تاني يوم" : ""}`
    : "اتشال";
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
  const actions = node("div", "actions", button("التفاصيل", "", () => openEmployee(person, terms)));
  if (!state.viewer) {
    actions.append(control);
    if (!person.active) actions.append(button("حذف نهائي", "", () => removeRecord("employee", person)));
  }
  const progress = person.barber ? (terms.target ? ` · حلق ${totals[1]} من ${terms.target} زبون` : ` · حلق ${totals[1]} الشهر ده`) : "";
  return node("article", "card", avatar(person.name), nameBlock(person.name, detail + progress), actions);
}

function renderEmployees(people, counts = {}, terms = {}) {
  const active = people.filter((p) => p.active);
  const removed = people.filter((p) => !p.active);
  cancelRemoval();
  $("employees").replaceChildren(...(active.length ? active.map((person) => personCard(person, counts[person.id], terms[person.id]))
    : [empty("لسه ما ضفتش موظفين. اكتب الاسم تحت وضيف أول موظف.")]));
  $("removed").replaceChildren(...removed.map((person) => personCard(person, counts[person.id], terms[person.id])));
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
      tags([`كمية البداية ${product.opening}`, `المتبقي ${product.balance}`, `شراء الوحدة ${money(billingState.prices.get(product.id)?.purchase)}`,
        ...(product.retail == null ? [] : [`بيع مقترح ${money(product.retail)}`])]),
      node("div", "actions stock-actions",
        button("الأسعار", "", () => openStockPrice(product)),
        button("ضيف كمية", "", () => openStock("inbound", product.id)),
        button("بيع للزبون", "", () => openStock("sale", product.id)),
        button("جرد دلوقتي", "", () => openStock("count", product.id)),
        button("سجل الحركة", "", () => showStockHistory(product.id)),
        button("حذف الصنف", "", () => removeRecord("item", product))
      )));
    const count = category.items.length;
    const detail = count === 0 ? "لسه ما فيهوش أصناف" : count === 1 ? "صنف واحد" : count === 2 ? "صنفين" : `${count} أصناف`;
    return node("section", "panel", node("h3", "", category.name), node("p", "detail", detail), ...cards, form,
      ...(products.length ? [] : [button("حذف النوع", "section-gap", () => removeRecord("category", category))]));
  });
  $("categories").replaceChildren(...(sections.length ? sections : [empty("لسه ما ضفتش أنواع. اكتب اسم النوع فوق وضيفه.")]));
}

const stock = { view: "stock", version: 0, selected: "", products: [], rows: [], limit: 50, edit: null };
const stockTitles = { inbound: "ضيف كمية", sale: "بيع للزبون", usage: "سجّل استخدام صنف", count: "جرد دلوقتي" };

function fillStockDates() {
  const today = new Date();
  const from = new Date(today);
  if ($("stock-period").value === "custom") return;
  if ($("stock-period").value === "week") from.setDate(from.getDate() - (from.getDay() + 1) % 7);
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
      entry.employee_name, entry.reason,
      entry.actual === null ? null : `العد الفعلي ${entry.actual}`
    ].filter(Boolean).join(" · ");
    const card = node("article", "panel stock-entry", node("h4", "", `${entry.name} · ${entry.kind_label}`),
      node("p", "muted", detail), tags([`الحركة ${sign}${entry.quantity}`, `الرصيد بعدها ${entry.balance}`]));
    if (entry.reversible && !state.viewer) card.append(button(stockUndoLabel(entry.kind), "", async () => {
      if (!window.confirm("تأكيد التراجع؟ رصيد الصنف والحسابات هيتحدّثوا.")) return;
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
      `رصيد أول الفترة ${totals.opening}`, `ضفنا ${totals.inbound}`, `استخدمنا ${totals.usage}`,
      `بعنا ${totals.sale}`, `فرق الجرد ${totals.adjustment}`, `رصيد آخر الفترة ${totals.balance}`
    ]))));
  if (!report.summaries.length) $("stock-totals").append(empty("مفيش أصناف لعرضها."));
  stock.rows = report.movements;
  stock.limit = 50;
  renderStockRows();
}

async function selectReport(mode) {
  stock.view = mode;
  setHidden("stock-report", mode !== "stock");
  setHidden("profit-report", mode !== "profit");
  $("report-stock").setAttribute("aria-pressed", String(mode === "stock"));
  $("report-profit").setAttribute("aria-pressed", String(mode === "profit"));
  if (mode === "profit") return renderProfit();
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
  $("stock-movements").open = true;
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
  stock.products = catalog.products;
  stock.edit = kind;
  setHidden("stock-reason-field", kind !== "usage");
  setHidden("stock-purchase-field", kind !== "inbound");
  setHidden("stock-count-field", kind !== "count");
  $("stock-count-reason").value = "";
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
  employee.replaceChildren(new Option("اختياري", ""),
    ...catalog.employees.map((person) => new Option(person.name, person.id)));
  employee.required = false;
  setHidden("stock-employee-field", kind === "count");
  fieldError("stock-error", "");
  showStockBalance();
  $("stock-dialog").showModal();
}

function renderReport(data) {
  const cards = data.people.map((person) => {
    const worked = duration(person.worked);
    const summary = node("summary", "", avatar(person.name), node("div", "card-copy", node("div", "name", person.name),
      tags([`حضر ${person.present} يوم`, `غاب ${person.absent} يوم`, `التأخير: ${person.late ? duration(person.late) : "مفيش"}`, `ساعات الشغل: ${worked}`, `أوفرتايم: ${duration(person.overtime || 0)}`])));
    const rows = person.days.map(({date, shift, late, overtime, review}) => {
      const datePart = dateLabel(date);
      const info = shift
        ? `من ${storedTime(shift.in_at)} ${shift.out_at ? `إلى ${storedTime(shift.out_at)}${shift.out_at.slice(0, 10) !== date ? ` · ${dateLabel(shift.out_at.slice(0, 10))}` : ""}` : shift.archived ? "والانصراف مش متسجّل" : "ولسه ما انصرفش"}`
        : "غاب اليوم كله";
      const latePart = !shift ? "غياب" : late ? `اتأخر ${duration(late)}` : "في الميعاد";
      const status = [latePart, overtime ? `أوفرتايم ${duration(overtime)}` : null,
        review?.approved ? "معتمد" : null, review?.excuse ? `عذر: ${review.excuse}` : (!shift || late ? "مفيش عذر متسجّل" : null)].filter(Boolean);
      return node("div", "attendance-row", node("strong", "", datePart), node("p", "muted", info),
        tags(status), ...(state.viewer ? [] : [button("راجع اليوم", "", () => openAttendance(date, review))]));
    });
    const card = node("details", "panel report-card", summary, ...(rows.length ? rows : [empty("مفيش حضور متسجّل في الشهر ده.")]));
    if (person.barber) {
      const bookings = person.bookings || [];
      const details = node("details", "section-gap", node("summary", "", `الحجوزات · ${person.completed} خلّصوا من ${bookings.length}`));
      details.append(...bookings.map((booking) => {
        const date = `${dateLabel(booking.day)} · ${booking.slot === null ? (booking.done === null ? "بالدور" : timeLabel(booking.done)) : timeLabel(booking.slot)}`;
        const line = node("div", "invoice-line", node("span", "", `${booking.name} · ${date}`));
        if (booking.invoice) line.append(button("الفاتورة", "", () => showInvoice(booking.invoice)),
          ...(state.viewer ? [] : [button("حذف الحجز", "", () => removeRecord("booking", booking))]));
        else if (booking.id && !state.viewer) line.append(button("حذف الحجز", "", () => removeRecord("booking", booking)));
        else line.append(node("strong", "", booking.done === null ? "لسه" : "خلّص"));
        return line;
      }));
      if (!bookings.length) details.append(empty("مفيش حجوزات للشهر ده."));
      details.open = false;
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
    return selectReport(stock.view);
  } else if (panel === "closing") {
    return renderClosing();
  } else if (panel === "backup") {
    return refreshMobileSettings();
  } else {
    data = await request("manager");
  }
  if (version !== state.managerRequest || state.panel !== panel) return;
  if (panel === "employees") renderEmployees(data.people, data.barber_totals, data.employee_terms);
  if (panel === "services") renderServices(data.services);
  if (panel === "categories") {
    billingState.prices = new Map((data.prices || []).map((price) => [price.item, price]));
    renderCategories(data.categories, data.stock);
  }
}

async function selectPanel(panel) {
  if (!state.token) return;
  state.panel = panel;
  if (panel === "report") stock.view = "stock";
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
  await renderEmployeeMonth();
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
  try {
    const result = await request(action, fields);
    if (!state.token || state.tab !== "manager") return;
    if (action === "local_create" && result) showMessage("النسخة اتحفظت على الجهاز.", false, "backup-message");
    if (action === "local_preview" || action === "cloud_preview") previewRestore(result);
    if (action === "legacy_import" && result !== null) {
      showMessage(result ? `اتضاف ${result} سجل من النسخة القديمة.` : "البيانات دي موجودة بالفعل، أو الملف مفيهوش سجلات.", false, "backup-message");
      await refreshDay();
    }
  } catch (error) {
    showMessage(errorText(error), true, "backup-message");
  } finally {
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
  const saved = await request(reception ? "stock_use" : "stock_record", {
    kind, item: $("stock-item").value, quantity: Number($("stock-quantity").value),
    purchase: kind === "inbound" ? moneyInput("stock-purchase") : null,
    sale_price: kind === "sale" ? moneyInput("stock-sale-price") : null,
    buyer: kind === "sale" ? $("stock-buyer").value : null,
    reason: kind === "count" ? $("stock-count-reason").value : null,
    employee: $("stock-employee").value || null
  });
  $("stock-dialog").close();
  await refreshManager();
  showMessage(kind === "count" ? "الجرد اتسجّل." : `حركة الصنف اتسجّلت. المتبقي ${saved?.balance ?? "—"}`);
  if (reception) {
    await renderRecentStock();
    $("recent-stock-wrap").open = true;
  }
  if (kind === "sale" && saved?.id) await showSaleReceipt(saved.id);
}, (error) => fieldError("stock-error", errorText(error)));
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
setupOperations();
setupMobileSync();
refreshDay().catch((error) => showMessage(errorText(error), true));
