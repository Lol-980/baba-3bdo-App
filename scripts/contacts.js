const bookingContactInvoke = window.__TAURI__?.core?.invoke;

if (bookingContactInvoke && /Android/i.test(navigator.userAgent)) {
  setHidden("booking-contact", false);
  bindButton("booking-contact", async () => {
    const contact = await bookingContactInvoke("pick_booking_contact");
    if (!contact || !$("booking-dialog").open) return;

    $("customer").value = contact.name;
    $("phone").value = contact.phone;
    fieldError("customer-error", "", "customer");
    fieldError("phone-error", "", "phone");
  }, (error) => fieldError("phone-error", errorText(error)));
}
