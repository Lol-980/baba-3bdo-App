"use strict";

let employeeInView = null;
let reviewDay = null;
let employeeRequest = 0;

function stockUndoLabel(kind) {
  return { sale: "تراجع عن البيع", usage: "تراجع عن الاستخدام", inbound: "تراجع عن الإضافة", opening: "تراجع عن الإضافة", count: "تراجع عن الجرد" }[kind] || "تراجع";
}

async function removeRecord(kind, row) {
  const affected = await request("deletion_summary", { kind, id: row.id });
  const details = [
    affected.bookings && `الحجوزات ${affected.bookings}`, affected.invoices && `الفواتير ${affected.invoices}`,
    affected.shifts && `أيام الحضور ${affected.shifts}`, affected.movements && `حركات المخزون ${affected.movements}`
  ].filter(Boolean);
  const extra = details.length ? ` هيتأثر ${details.join("، ")}.` : "";
  if (!window.confirm(`تحذف «${row.name}» نهائيًا؟${extra}`)) return;
  await request("delete", { kind, id: row.id });
  if ($("employee-dialog").open && kind === "booking") await renderEmployeeMonth();
  await refreshManager();
}

async function renderRecentStock() {
  const day = state.date;
  if (state.viewer || day !== state.today) { setHidden("recent-stock-wrap", true); return; }
  const rows = await request("stock_recent");
  if (state.date !== day || state.tab !== "book") return;
  $("recent-stock").replaceChildren(...rows.map((row) => node("article", "invoice-line",
    node("span", "", `${row.name} × ${row.quantity} · ${row.kind === "sale" ? "بيع" : "استهلاك"}`),
    button(stockUndoLabel(row.kind), "", async () => {
      if (!window.confirm("تأكيد التراجع؟ الكمية هترجع للمخزون.")) return;
      await request("stock_undo", { id: row.id });
      await renderRecentStock();
      showMessage("التراجع اتسجّل والكمية رجعت للمخزون.");
    }))));
  setHidden("recent-stock-wrap", !rows.length);
}

async function renderEmployeeMonth() {
  const person = employeeInView;
  const version = ++employeeRequest;
  if (!person) return;
  const year = state.month.getFullYear();
  const month = state.month.getMonth();
  text("month-label", `${months[month]} ${year}`);
  const data = await request("report", { year, month: month + 1, employee: person.id });
  if (version === employeeRequest) renderReport(data);
}

function timeInputMinutes(id) {
  const value = $(id).value;
  if (!value) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function clockInput(minutes) {
  const clock = minutes % 1440;
  return `${String(Math.floor(clock / 60)).padStart(2, "0")}:${String(clock % 60).padStart(2, "0")}`;
}

function setShiftEnd() {
  const start = timeInputMinutes("edit-start");
  const length = Math.round(Number($("edit-hours").value) * 60);
  if (start === null || length < 1 || length > 1440) return;
  $("edit-end").value = clockInput(start + length);
  setHidden("edit-end-day", start + length < 1440);
}

function setShiftHours() {
  const start = timeInputMinutes("edit-start");
  const end = timeInputMinutes("edit-end");
  if (start === null || end === null) return;
  const length = (end - start + 1440) % 1440 || 1440;
  $("edit-hours").value = Number((length / 60).toFixed(4));
  setHidden("edit-end-day", end > start);
}

async function openEmployee(person, terms) {
  employeeInView = person;
  const now = new Date();
  state.month = new Date(now.getFullYear(), now.getMonth(), 1);
  text("employee-title", person.name);
  const start = terms.start ?? person.start_min;
  $("edit-start").value = clockInput(start);
  $("edit-hours").value = Number(((terms.minutes ?? 720) / 60).toFixed(4));
  setShiftEnd();
  setMoneyInput("edit-salary", terms.salary);
  $("edit-target").value = terms.target ?? "";
  setHidden("edit-target-field", !person.barber);
  setHidden("employee-edit-form", Boolean(state.viewer));
  fieldError("employee-edit-error");
  $("report").replaceChildren();
  $("employee-dialog").showModal();
  await renderEmployeeMonth();
}

function openAttendance(date, review) {
  reviewDay = date;
  text("attendance-title", `اعتماد يوم ${dateLabel(date)}`);
  $("attendance-is-approved").value = review?.approved === false ? "no" : "yes";
  $("attendance-excuse").value = review?.excuse ?? "";
  fieldError("attendance-error");
  $("attendance-dialog").showModal();
}

function setupOperations() {
  $("edit-start").addEventListener("input", setShiftEnd);
  $("edit-hours").addEventListener("input", setShiftEnd);
  $("edit-end").addEventListener("input", setShiftHours);
  bindButton("employee-close", () => $("employee-dialog").close());
  bindForm("employee-edit-form", async () => {
    const start = timeInputMinutes("edit-start");
    const target = $("edit-target").value;
    await request("employee_terms", { id: employeeInView.id, start,
      minutes: Math.round(Number($("edit-hours").value) * 60),
      target: employeeInView.barber && target !== "" ? Number(target) : null, salary: moneyInput("edit-salary") });
    $("employee-dialog").close();
    await refreshManager();
    showMessage("تعديلات الموظف اتحفظت.");
  }, (error) => fieldError("employee-edit-error", errorText(error)));
  bindButton("attendance-cancel", () => $("attendance-dialog").close());
  bindForm("attendance-form", async () => {
    await request("attendance_review", { id: employeeInView.id, day: reviewDay,
      approved: $("attendance-is-approved").value === "yes", excuse: $("attendance-excuse").value });
    $("attendance-dialog").close();
    await renderEmployeeMonth();
  }, (error) => fieldError("attendance-error", errorText(error)));
  bindButton("expense-open", () => {
    $("expense-form").reset();
    fieldError("expense-error");
    $("expense-dialog").showModal();
  });
  bindButton("expense-cancel", () => $("expense-dialog").close());
  bindForm("expense-form", async () => {
    await request("expense_add", { name: $("expense-name").value, amount: moneyInput("expense-amount") });
    $("expense-dialog").close();
    showMessage("النسرياات اتسجّلت.");
  }, (error) => fieldError("expense-error", errorText(error)));
}

let linkState = {};
let syncing = false;

function applyDeviceLayout() {
  setHidden("book-header", state.tab !== "book" || state.viewer);
  setHidden("fab", state.tab !== "book" || state.viewer);
  setHidden("reception-tools", state.viewer);
  setHidden("theme", state.viewer);
  setHidden("employee-form", state.viewer);
  for (const panel of ["categories", "services"]) {
    document.querySelector(`[data-panel="${panel}"]`).hidden = state.viewer;
  }
}

function paintMobileStatus(settings) {
  const role = settings.role;
  const date = settings.updated_at ? savedDate(settings.updated_at) : "لسه";
  setHidden("mobile-banner", !role);
  text("mobile-banner", `${role === "viewer" ? "متابعة المحل" : "مزامنة المحل"} · آخر تحديث ${date}`);
  setHidden("pair-open", Boolean(role || state.view?.barbers?.length));
  if (state.panel !== "backup" || !state.token) return;
  setHidden("tablet-activate", Boolean(role));
  setHidden("make-pair-code", role !== "tablet");
  setHidden("backup-controls", state.viewer);
  text("link-status", role ? `آخر تحديث ${date}${settings.error ? " · " + settings.error : ""}` : "فعّل التابلت هنا، وبعدها تقدر تربط موبايل المدير بكود.");
  text("drive-status", settings.backup_at ? `آخر نسخة ناجحة ${savedDate(settings.backup_at)}` : "لسه مفيش نسخة اتحفظت على Drive.");
  text("drive-connect", settings.drive_account ? "غيّر حساب النسخ" : "اربط Google Drive");
}

async function refreshMobileSettings() {
  linkState = await request("mobile_status");
  paintMobileStatus(linkState);
}

async function syncShop() {
  if (syncing || document.hidden || !navigator.onLine) return;
  syncing = true;
  try {
    if (!linkState.role) await refreshMobileSettings();
    if (!linkState.role) return;
    const result = await request("mobile_tick");
    await refreshMobileSettings();
    if (result?.changed) {
      await refreshDay();
      await refreshManager();
      if ($("employee-dialog").open) await renderEmployeeMonth();
    }
  } catch {
    await refreshMobileSettings().catch(() => {});
  } finally {
    syncing = false;
  }
}

function setupMobileSync() {
  bindButton("pair-open", () => {
    $("pair-input").value = "";
    fieldError("pair-error");
    $("pair-dialog").showModal();
  });
  bindButton("pair-cancel", () => $("pair-dialog").close());
  bindForm("pair-form", async () => {
    await request("mobile_pair", { code: $("pair-input").value });
    $("pair-dialog").close();
    await refreshMobileSettings();
    await refreshDay();
    await syncShop();
  }, (error) => fieldError("pair-error", errorText(error)));
  bindButton("tablet-activate", () => {
    $("tablet-code").value = "";
    fieldError("tablet-error");
    $("tablet-dialog").showModal();
  });
  bindButton("tablet-cancel", () => $("tablet-dialog").close());
  bindForm("tablet-form", async () => {
    await request("mobile_activate", { code: $("tablet-code").value });
    $("tablet-dialog").close();
    await refreshMobileSettings();
    await syncShop();
  }, (error) => fieldError("tablet-error", errorText(error)));
  bindButton("make-pair-code", async () => {
    const code = await request("mobile_code");
    if (typeof code !== "string") throw "استنى المزامنة تخلص وجرب تاني.";
    text("pair-code-output", code);
    setHidden("pair-code-output", false);
    setTimeout(() => { if ($("pair-code-output").textContent === code) setHidden("pair-code-output", true); }, 600000);
    showMessage("الكود صالح ١٠ دقايق. اكتبه في «اربط موبايل المتابعة».", false, "backup-message");
  }, (error) => showMessage(errorText(error), true, "backup-message"));
  bindButton("drive-connect", async () => {
    if (!linkState.role) throw "فعّل تابلت المحل الأول.";
    await request("mobile_drive_connect");
  }, (error) => showMessage(errorText(error), true, "backup-message"));
  window.addEventListener("online", syncShop);
  document.addEventListener("visibilitychange", syncShop);
  setInterval(syncShop, 5000);
  syncShop();
}
