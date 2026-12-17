(() => {
  const RECENT_REFS_KEY = "ejj_recent_booking_refs";
  const LAST_EMAIL_KEY = "ejj_last_guest_email";
  const MAX_OPEN_PLAY = 16;

  const PAYMENT_QR_SLOTS = [
    { method: "gcash", settingKey: "gcash_qr_image", label: "GCash" },
    { method: "maya", settingKey: "maya_qr_image", label: "Maya" },
    { method: "bank", settingKey: "bank_qr_image", label: "Bank / QRPh" },
  ];
  const MOBILE_BANKING_METHODS = new Set(["GCash", "Maya", "Bank Transfer"]);
  const PH_MOBILE_REGEX = /^(?:\+63|63|0)9\d{9}$/;

  const state = {
    csrfToken: null,
    user: null,
    lang: "en",
    serverTodayISO: null,
    dateISO: new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" }),
    bookingType: "court_rental", // court_rental | open_play
    envFilter: "all",
    calendars: [],
    paymentMethods: {},
    selectedSlot: null, // { courtId, courtName, startTime, endTime, hoursCount, totalAmount, playerCount }
    lookupBookings: [],
    lookupPayments: [],
    lookupNotifications: [],
    bookingsFilter: "upcoming",
    publicModeFilter: "all",
    publicQuery: "",
    publicBookedSchedule: [],
    publicOpenPlay: [],
    adminCourtsCache: [],
    adminBatchesCache: [],
    adminConfirmedRentalsCache: [],
    adminClosedHoursSet: new Set(),
    settings: null,
    pendingQrFiles: {},
    removedQrMethods: new Set(),
  };

  const bookingModalEl = document.getElementById("bookingModal");
  const bookingModal = new bootstrap.Modal(bookingModalEl);
  const authModalEl = document.getElementById("authModal");
  const authModal = new bootstrap.Modal(authModalEl);
  const changePwModalEl = document.getElementById("changePasswordModal");
  const changePwModal = changePwModalEl ? new bootstrap.Modal(changePwModalEl) : null;
  const receiptModal = new bootstrap.Modal(document.getElementById("receiptModal"));
  const rescheduleModal = new bootstrap.Modal(document.getElementById("rescheduleModal"));
  const adminCourtModal = new bootstrap.Modal(document.getElementById("adminCourtModal"));
  const adminBatchModal = new bootstrap.Modal(document.getElementById("adminBatchModal"));
  const timeAvailabilityModal = new bootstrap.Modal(document.getElementById("timeAvailabilityModal"));
  const qrScannerModalEl = document.getElementById("qrScannerModal");
  const qrScannerModal = qrScannerModalEl ? new bootstrap.Modal(qrScannerModalEl) : null;
  const timesUpModalEl = document.getElementById("timesUpModal");
  const timesUpModal = timesUpModalEl ? new bootstrap.Modal(timesUpModalEl) : null;
  const TIMESUP_DISMISSED_KEY = "ejj_timesup_dismissed_keys";
  let pendingReceiptAfterHide = null;
  let qrCameraStream = null;
  let qrScanRafId = null;
  let qrLastScanTick = 0;
  let alarmAudioCtx = null;
  let alarmLoopTimer = null;
  let activeTimesUpRentals = [];

  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  const php = (n) =>
    `₱${Number(n || 0).toLocaleString("en-PH", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;

  const mmddyyyy = (iso) => {
    if (!iso) return "--/--/----";
    const [y, m, d] = String(iso).slice(0, 10).split("-");
    return `${m}/${d}/${y}`;
  };

  function toMins(hhmm) {
    const [h, m] = String(hhmm).split(":").map(Number);
    return h * 60 + m;
  }

  function format12h(hhmm) {
    if (!hhmm) return "";
    const total = toMins(hhmm);
    const h24 = Math.floor(total / 60) % 24;
    const mins = total % 60;
    const period = h24 >= 12 ? "PM" : "AM";
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return `${h12}:${String(mins).padStart(2, "0")} ${period}`;
  }

  function toast(msg, variant = "primary") {
    const container = document.getElementById("toast-container");
    const el = document.createElement("div");
    el.className = `toast align-items-center text-bg-${variant} border-0 shadow`;
    el.innerHTML = `<div class="d-flex"><div class="toast-body fw-semibold">${esc(msg)}</div><button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button></div>`;
    container.appendChild(el);
    const bs = new bootstrap.Toast(el, { delay: 3500 });
    bs.show();
    el.addEventListener("hidden.bs.toast", () => el.remove());
  }

  async function api(url, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const headers = { ...(options.headers || {}) };
    if (method !== "GET" && state.csrfToken) {
      headers["X-CSRF-Token"] = state.csrfToken;
    }
    if (options.body && !(options.body instanceof FormData) && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(url, {
      ...options,
      method,
      headers,
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  async function initCsrf() {
    const data = await api("/api/auth/csrf");
    state.csrfToken = data.csrfToken;
  }

  function applyLanguage(lang) {
    state.lang = lang === "fil" ? "fil" : "en";
    const dict = window.I18N[state.lang];
    document.querySelectorAll("[data-i18n]").forEach((node) => {
      const key = node.dataset.i18n;
      if (dict[key]) node.textContent = dict[key];
    });
    document.querySelectorAll("[data-lang]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.lang === state.lang);
    });
    const mobileLangLabel = document.getElementById("mobile-lang-label");
    if (mobileLangLabel) mobileLangLabel.textContent = state.lang.toUpperCase();
  }

  function saveRecentRef(ref, email) {
    try {
      const prev = JSON.parse(localStorage.getItem(RECENT_REFS_KEY) || "[]");
      const next = [ref, ...prev.filter((r) => r !== ref)].slice(0, 15);
      localStorage.setItem(RECENT_REFS_KEY, JSON.stringify(next));
      if (email) localStorage.setItem(LAST_EMAIL_KEY, email);
    } catch {
      // Ignore
    }
  }

  function getRecentRefs() {
    try {
      return JSON.parse(localStorage.getItem(RECENT_REFS_KEY) || "[]");
    } catch {
      return [];
    }
  }

  function bookingTypeBadge(type, playerCount) {
    if (type === "open_play") return `<span class="badge bg-info text-dark">Open Play (${playerCount}/16)</span>`;
    return `<span class="badge bg-court-blue">Fixed Time</span>`;
  }

  // ==================== STAFF AUTH UI ====================
  function updateAuthUI() {
    const isStaff = Boolean(state.user && (state.user.role === "admin" || state.user.role === "manager"));
    document.getElementById("auth-guest-controls")?.classList.toggle("d-none", isStaff);
    document.getElementById("auth-user-controls")?.classList.toggle("d-none", !isStaff);
    document.getElementById("mobile-auth-guest")?.classList.toggle("d-none", isStaff);
    document.getElementById("mobile-auth-user")?.classList.toggle("d-none", !isStaff);

    const accBtn = document.getElementById("btn-nav-account-menu");
    const roleShort = document.getElementById("nav-account-role-short");
    accBtn?.classList.toggle("is-staff", isStaff);
    const shortRoleLabel = isStaff ? (state.user.role === "manager" ? "Mgmt" : "Admin") : "Staff";
    if (roleShort) {
      roleShort.classList.toggle("d-none", !isStaff);
      if (isStaff) roleShort.textContent = shortRoleLabel;
    }

    const mobileAccBtn = document.getElementById("btn-mobile-account-menu");
    const mobileAccLabel = document.getElementById("mobile-account-label");
    mobileAccBtn?.classList.toggle("is-staff-active", isStaff);
    if (mobileAccLabel) mobileAccLabel.textContent = shortRoleLabel;

    if (isStaff) {
      const nameEl = document.getElementById("nav-user-name");
      const roleEl = document.getElementById("nav-user-role");
      if (nameEl) nameEl.textContent = state.user.full_name;
      if (roleEl) roleEl.textContent = state.user.role;
      const mNameEl = document.getElementById("mobile-user-name");
      const mRoleEl = document.getElementById("mobile-user-role");
      if (mNameEl) mNameEl.textContent = state.user.full_name;
      if (mRoleEl) mRoleEl.textContent = state.user.role;
    }
  }

  async function checkSession() {
    try {
      const data = await api("/api/auth/me");
      state.user = data.user;
    } catch {
      state.user = null;
    }
    updateAuthUI();
    if (state.user) await loadAdminPortal();
  }

  // ==================== CALENDAR & TIME AVAILABILITY ====================
  async function loadAnnouncements() {
    try {
      const data = await api("/api/notifications/announcements");
      const items = data.announcements || [];
      const countEl = document.getElementById("nav-advisory-count");
      const mobileCountEl = document.getElementById("mobile-advisory-count");
      const modalBody = document.getElementById("advisories-modal-body");

      [countEl, mobileCountEl].forEach((el) => {
        if (el) {
          el.textContent = String(items.length);
          el.classList.toggle("d-none", items.length === 0);
        }
      });

      if (modalBody) {
        if (items.length === 0) {
          modalBody.innerHTML = `<div class="text-center text-muted py-4 small">No active advisories at the moment.</div>`;
        } else {
          modalBody.innerHTML = items
            .map(
              (a) => `
              <div class="border rounded-3 p-3 mb-2 bg-light">
                <div class="d-flex justify-content-between align-items-center gap-2 mb-1">
                  <span class="badge bg-pickle-green text-uppercase">${esc(a.category || "Advisory")}</span>
                </div>
                <div class="fw-bold text-court-blue small mb-1">${esc(a.title)}</div>
                <div class="small text-muted">${esc(a.body)}</div>
              </div>
            `
            )
            .join("");
        }
      }
    } catch {
      // Ignore
    }
  }

  async function loadAppSettings() {
    try {
      const data = await api("/api/settings");
      const s = data.settings;
      if (!s) return;
      state.settings = s;

      document.title = `${s.app_name} — Court Booking & Management (PH)`;
      document.getElementById("brand-app-name").textContent = s.app_name;
      document.getElementById("brand-subtitle").textContent = s.brand_subtitle;
      const introAboutName = document.getElementById("intro-about-name");
      const introInlineName = document.getElementById("intro-about-inline-name");
      const introAddress = document.getElementById("intro-club-address");
      if (introAboutName && s.app_name) introAboutName.textContent = s.app_name;
      if (introInlineName && s.app_name) introInlineName.textContent = s.app_name;
      if (introAddress && s.club_address) introAddress.textContent = s.club_address;
      syncModeUI();

      // Apply max advance booking date
      const dt = new Date(`${state.dateISO}T00:00:00+08:00`);
      const nowManila = new Date(new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" }) + "T00:00:00+08:00");
      nowManila.setDate(nowManila.getDate() + Number(s.advance_booking_days || 30));
      document.getElementById("calendar-date-input").max = nowManila.toISOString().slice(0, 10);

      // Update enabled payment methods dropdown
      const enabled = s.enabled_payment_methods_list || ["GCash", "Maya", "Bank Transfer", "Cash Payment", "Pay at Venue"];
      const paySel = document.getElementById("booking-payment-method");
      const currentVal = paySel.value;
      paySel.innerHTML = enabled.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join("");
      if (enabled.includes(currentVal)) paySel.value = currentVal;

      // Populate Admin Web App Settings form
      document.getElementById("set-app-name").value = s.app_name;
      document.getElementById("set-brand-subtitle").value = s.brand_subtitle;
      document.getElementById("set-hero-title").value = s.hero_title;
      document.getElementById("set-hero-subtitle").value = s.hero_subtitle;
      document.getElementById("set-club-phone").value = s.club_phone || "";
      document.getElementById("set-club-email").value = s.club_email || "";
      document.getElementById("set-club-address").value = s.club_address || "";
      document.getElementById("set-cutoff-hours").value = s.cancellation_cutoff_hours;
      document.getElementById("set-advance-days").value = s.advance_booking_days;
      document.getElementById("set-op-max").value = s.open_play_max_players;
      document.getElementById("set-default-lang").value = s.default_language || "en";
      document.getElementById("set-gcash-name").value = s.gcash_account_name || "";
      document.getElementById("set-gcash-number").value = s.gcash_number || "";
      document.getElementById("set-maya-name").value = s.maya_account_name || "";
      document.getElementById("set-maya-number").value = s.maya_number || "";
      document.getElementById("set-bank-details").value = s.bank_account_details || "";

      document.querySelectorAll('#set-payment-methods input[type="checkbox"]').forEach((cb) => {
        cb.checked = enabled.includes(cb.value);
      });

      PAYMENT_QR_SLOTS.forEach(({ method, settingKey }) => {
        if (!state.pendingQrFiles[method] && !state.removedQrMethods.has(method)) {
          const url = s[settingKey] || "";
          renderAdminPaymentQrPreview(method, url, url ? "Saved" : "None");
        }
      });
    } catch {
      // Ignore
    }
  }

  function renderAdminPaymentQrPreview(method, srcUrl, statusText) {
    const imgEl = document.getElementById(`set-${method}-qr-preview`);
    const emptyEl = document.getElementById(`set-${method}-qr-empty`);
    const badgeEl = document.getElementById(`set-${method}-qr-badge`);
    const removeBtn = document.getElementById(`btn-remove-${method}-qr`);
    if (!imgEl || !emptyEl || !badgeEl || !removeBtn) return;

    const hasImage = Boolean(srcUrl);
    imgEl.src = srcUrl || "";
    imgEl.classList.toggle("d-none", !hasImage);
    emptyEl.classList.toggle("d-none", hasImage);
    removeBtn.classList.toggle("d-none", !hasImage);
    badgeEl.textContent = statusText || (hasImage ? "Saved" : "None");
    badgeEl.className = `badge ${
      statusText === "Pending Save" || statusText === "Will Remove"
        ? "text-bg-warning"
        : hasImage
        ? "text-bg-success"
        : "text-bg-secondary"
    }`;
  }

  async function loadPaymentInstructions() {
    try {
      const data = await api("/api/payments/instructions");
      state.paymentMethods = data.methods || {};
      updatePaymentHint();
    } catch {
      // Ignore
    }
  }

  function resolvePaymentQrUrl(method, info, amount = 0, ref = "") {
    if (info?.qrImageUrl) return info.qrImageUrl;
    if (!MOBILE_BANKING_METHODS.has(method)) return "";
    const params = new URLSearchParams({ method });
    if (Number(amount) > 0) params.set("amount", Number(amount).toFixed(2));
    if (ref) params.set("ref", ref);
    return `/api/payments/qr?${params.toString()}`;
  }

  function updatePaymentHint() {
    const method = document.getElementById("booking-payment-method").value;
    const info = state.paymentMethods[method];
    const hint = document.getElementById("payment-method-hint");
    if (!info) {
      hint.innerHTML = "";
      return;
    }
    const nextStepNote = MOBILE_BANKING_METHODS.has(method)
      ? `<div class="text-muted mt-1" style="font-size:0.74rem;"><i class="bi bi-qr-code me-1"></i>Payment QR code &amp; proof upload will open right after you confirm.</div>`
      : "";
    hint.innerHTML = `<strong class="text-court-blue">${esc(info.accountName)}</strong><div class="text-muted">${esc(info.accountNumber)}</div>${nextStepNote}`;
  }

  function syncModeUI() {
    const isOpenPlay = state.bookingType === "open_play";
    const onHomeTab = document.getElementById("tab-home")?.classList.contains("active") === true;
    const onBookTab = document.getElementById("tab-book")?.classList.contains("active") === true;
    const onDashTab = document.getElementById("tab-dashboard")?.classList.contains("active") === true;
    const onAdminTab = document.getElementById("tab-admin")?.classList.contains("active") === true;
    document.querySelectorAll("[data-mode-toggle]").forEach((btn) => {
      const matches = btn.dataset.modeToggle === state.bookingType;
      btn.classList.toggle("active", matches && onBookTab);
    });
    document.getElementById("nav-home-tab")?.classList.toggle("active", onHomeTab);
    document.getElementById("mobile-home-tab")?.classList.toggle("active", onHomeTab);
    document.getElementById("mobile-dashboard-tab")?.classList.toggle("active", onDashTab);
    document.getElementById("mobile-nav-admin-item")?.classList.toggle("active", onAdminTab);
    document.getElementById("nav-center-pill")?.classList.toggle("d-none", onHomeTab);
    document.getElementById("mobile-primary-bar")?.classList.toggle("d-none", onHomeTab);
    document.getElementById("btn-home-reservations")?.classList.toggle("d-none", !onHomeTab);
    document.getElementById("nav-utility-group")?.classList.toggle("ms-lg-auto", onHomeTab);
    const hiddenSel = document.getElementById("calendar-booking-type");
    if (hiddenSel) hiddenSel.value = state.bookingType;

    const dotEl = document.getElementById("mode-banner-dot");
    const titleEl = document.getElementById("hero-title-el");
    const subEl = document.getElementById("hero-sub-el");
    const legendBar = document.getElementById("booking-legend-bar");
    if (dotEl) dotEl.classList.toggle("mode-openplay", isOpenPlay);
    if (legendBar) legendBar.classList.toggle("d-none", isOpenPlay);
    if (titleEl) {
      titleEl.textContent = isOpenPlay
        ? "Open Play Batch Sessions"
        : "Private Court Reservations";
    }
    if (subEl) {
      subEl.textContent = isOpenPlay
        ? "Choose an Open Play batch below to view spots left and join."
        : "Tap available hourly slots to reserve a court.";
    }
  }

  function renderDateStrip() {
    const strip = document.getElementById("date-strip-container");
    if (!strip) return;
    const todayISO = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
    const base = new Date(`${todayISO}T00:00:00+08:00`);
    const maxDays = Math.min(14, Math.max(7, Number(state.settings?.advance_booking_days || 14)));
    const cards = [];

    for (let i = 0; i < maxDays; i += 1) {
      const d = new Date(base);
      d.setDate(base.getDate() + i);
      const iso = d.toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
      const dow = d.getDay();
      const shortWeekday = d.toLocaleDateString("en-US", { weekday: "short", timeZone: "Asia/Manila" }).toUpperCase();
      const topLabel =
        i === 0 ? "TODAY" : i === 1 ? "TOMORROW" : dow === 0 || dow === 6 ? "WEEKEND" : shortWeekday;
      const mainLabel = d.toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        timeZone: "Asia/Manila",
      });

      cards.push(`
        <button type="button" class="date-card-btn ${iso === state.dateISO ? "active" : ""}" data-date-card="${iso}">
          <div class="date-card-top">${topLabel}</div>
          <div class="date-card-main">${mainLabel}</div>
        </button>
      `);
    }
    strip.innerHTML = cards.join("");
  }

  function updateFloatingBookingBar() {
    const bar = document.getElementById("floating-booking-bar");
    if (!bar) return;
    const bookPaneActive = document.getElementById("tab-book")?.classList.contains("active");
    const modalOpen = bookingModalEl?.classList.contains("show");
    if (!bookPaneActive || modalOpen || !state.selectedSlot || !state.selectedSlot.endTime || state.selectedSlot.batchId) {
      bar.classList.add("d-none");
      return;
    }
    const hrs = Number(state.selectedSlot.hoursCount || 0);
    document.getElementById("float-court-name").textContent = state.selectedSlot.courtName;
    document.getElementById("float-time-range").textContent = `${format12h(state.selectedSlot.startTime)} – ${format12h(state.selectedSlot.endTime)}`;
    document.getElementById("float-hours-meta").textContent =
      state.bookingType === "open_play"
        ? `${hrs} hr${hrs === 1 ? "" : "s"} • Open Play (${state.selectedSlot.playerCount}p) • Tap more hours or Book Now`
        : `${hrs} hr${hrs === 1 ? "" : "s"} selected • Tap consecutive hours to extend or Book Now`;
    document.getElementById("float-total-amount").textContent = php(state.selectedSlot.totalAmount);
    bar.classList.remove("d-none");
  }

  async function loadCalendar() {
    renderDateStrip();
    syncModeUI();
    const data = await api(`/api/courts/availability/overview?date=${encodeURIComponent(state.dateISO)}`);
    state.calendars = data.calendars || [];
    const c1 = state.calendars.find((c) => c.court?.court_code === "C1")?.court;
    const c2 = state.calendars.find((c) => c.court?.court_code === "C2")?.court;
    const c1RateEl = document.getElementById("intro-c1-rate");
    const c2RateEl = document.getElementById("intro-c2-rate");
    if (c1 && c1RateEl) c1RateEl.textContent = `${php(c1.hourly_rate)}/hr • Open Play ${php(c1.open_play_rate)}/p`;
    if (c2 && c2RateEl) c2RateEl.textContent = `${php(c2.hourly_rate)}/hr • Open Play ${php(c2.open_play_rate)}/p`;
    if (state.adminCourtsCache.length === 0 && state.calendars.length > 0) {
      populateAdminCourtSelectors(state.calendars.map((c) => c.court));
    }
    renderCalendar();
    updateFloatingBookingBar();
  }

  function isSlotSelectableForMode(slot, bookingType = state.bookingType) {
    if (bookingType === "open_play") {
      return slot.status === "available" || (slot.status === "open_play" && Number(slot.openPlayRemaining || 0) > 0);
    }
    return slot.status === "available";
  }

  function getContiguousEndOptions(courtCal, startTime, bookingType = state.bookingType) {
    const slots = courtCal.slots || [];
    const startIdx = slots.findIndex((s) => s.start === startTime);
    if (startIdx < 0) return [];
    const ends = [];
    for (let i = startIdx; i < slots.length; i += 1) {
      if (!isSlotSelectableForMode(slots[i], bookingType)) break;
      ends.push(slots[i].end);
    }
    return ends;
  }

  function getOpenPlayRangeStats(courtCal, startTime, endTime) {
    const maxCap = Math.min(
      MAX_OPEN_PLAY,
      Number(state.settings?.open_play_max_players || MAX_OPEN_PLAY),
      Number(courtCal?.court?.open_play_capacity || MAX_OPEN_PLAY)
    );
    const slots = courtCal?.slots || [];
    const rangeSlots = slots.filter(
      (s) => s.start >= startTime && (!endTime || s.start < endTime)
    );
    let minRemaining = maxCap;
    const byBooking = new Map();

    for (const s of rangeSlots) {
      const rem =
        s.status === "open_play"
          ? Number(s.openPlayRemaining || 0)
          : s.status === "available"
          ? Number(s.openPlayCapacity || maxCap)
          : 0;
      if (rem < minRemaining) minRemaining = rem;

      for (const r of s.openPlayRoster || []) {
        if (!byBooking.has(r.bookingReference)) {
          byBooking.set(r.bookingReference, r);
        }
      }
    }

    return {
      maxCapacity: maxCap,
      minRemaining: Math.max(0, minRemaining),
      participants: Array.from(byBooking.values()),
    };
  }

  async function refreshSelectionQuote() {
    if (!state.selectedSlot) {
      renderSelectionSummary();
      return;
    }

    const courtCal = state.calendars.find((c) => Number(c.court.id) === Number(state.selectedSlot.courtId));
    if (!courtCal) return;

    if (state.selectedSlot.batchId) {
      const batch = (courtCal.openPlayBatches || []).find(
        (b) => Number(b.id) === Number(state.selectedSlot.batchId)
      );
      if (!batch || batch.status !== "open") {
        state.selectedSlot = null;
        renderCalendar();
        renderSelectionSummary();
        return;
      }
      const playerInput = document.getElementById("sel-player-count");
      const allowedMax = Math.max(1, Math.min(MAX_OPEN_PLAY, Number(batch.spotsLeft || 1)));
      playerInput.max = allowedMax;
      const playerCount = Math.min(allowedMax, Math.max(1, Number(playerInput.value || 1)));
      playerInput.value = playerCount;

      state.selectedSlot.playerCount = playerCount;
      state.selectedSlot.startTime = batch.startTime;
      state.selectedSlot.endTime = batch.endTime;
      state.selectedSlot.hoursCount = batch.hoursCount;
      state.selectedSlot.pricePerPerson = batch.pricePerPerson;
      state.selectedSlot.totalAmount = Number((Number(batch.pricePerPerson) * playerCount).toFixed(2));

      renderCalendar();
      renderSelectionSummary();
      updatePaymentHint();
      updateFloatingBookingBar();
      return;
    }

    const validEnds = getContiguousEndOptions(courtCal, state.selectedSlot.startTime, state.bookingType);
    if (validEnds.length === 0) {
      state.selectedSlot = null;
      renderCalendar();
      renderSelectionSummary();
      return;
    }

    if (!state.selectedSlot.endTime || !validEnds.includes(state.selectedSlot.endTime)) {
      state.selectedSlot.endTime = validEnds[1] || validEnds[0];
    }

    const playerInput = document.getElementById("sel-player-count");
    let playerCount = 1;
    if (state.bookingType === "open_play") {
      const stats = getOpenPlayRangeStats(courtCal, state.selectedSlot.startTime, state.selectedSlot.endTime);
      const allowedMax = Math.max(1, Math.min(MAX_OPEN_PLAY, stats.minRemaining));
      playerInput.max = allowedMax;
      playerCount = Math.min(allowedMax, Math.max(1, Number(playerInput.value || 1)));
      playerInput.value = playerCount;
    }
    state.selectedSlot.playerCount = playerCount;

    try {
      const q = await api(
        `/api/courts/${state.selectedSlot.courtId}/quote?date=${encodeURIComponent(state.dateISO)}&startTime=${encodeURIComponent(state.selectedSlot.startTime)}&endTime=${encodeURIComponent(state.selectedSlot.endTime)}&bookingType=${encodeURIComponent(state.bookingType)}&playerCount=${playerCount}`
      );
      state.selectedSlot.hoursCount = q.hoursCount;
      state.selectedSlot.totalAmount = q.totalAmount;
    } catch (err) {
      toast(err.message, "danger");
    }

    renderCalendar();
    renderSelectionSummary();
    updatePaymentHint();
    updateFloatingBookingBar();
  }

  function evaluateMatrixHourCell(cal, hourStart, bookingType) {
    const slots = cal.slots || [];
    if (!cal.isOpen || slots.length === 0) {
      return { status: "closed", label: "Close", title: "Court closed today", disabled: true, endTime: null };
    }
    const hourMin = toMins(hourStart);
    const halfStart = `${String(Math.floor((hourMin + 30) / 60)).padStart(2, "0")}:${String((hourMin + 30) % 60).padStart(2, "0")}`;
    const s1 = slots.find((s) => s.start === hourStart);
    const s2 = slots.find((s) => s.start === halfStart);
    const endTime = s2 ? s2.end : s1 ? s1.end : null;

    if (!s1 || !s2) {
      return { status: "closed", label: "Close", title: "Outside operating hours", disabled: true, endTime };
    }
    if (s1.status === "closed" || s2.status === "closed") {
      return { status: "closed", label: "Close", title: "Closed (Operating Schedule)", disabled: true, endTime };
    }
    if (s1.status === "past" || s2.status === "past") {
      return { status: "past", label: "Past", title: "Past time slot", disabled: true, endTime };
    }
    if (s1.status === "blocked" || s2.status === "blocked") {
      return { status: "blocked", label: "Blocked", title: s1.statusDetail || s2.statusDetail, disabled: true, endTime };
    }
    if (s1.status === "reserved" || s2.status === "reserved") {
      const fullOp = s1.openPlayBooked >= s1.openPlayCapacity && s1.openPlayBooked > 0;
      return {
        status: "reserved",
        label: fullOp ? `Full (${s1.openPlayBooked}/16)` : "Booked",
        title: s1.statusDetail,
        disabled: true,
        endTime,
      };
    }
    if (s1.status === "pending" || s2.status === "pending") {
      return { status: "pending", label: "Pending", title: s1.statusDetail, disabled: true, endTime };
    }

    if (s1.status === "open_play" || s2.status === "open_play") {
      const booked = Math.max(Number(s1.openPlayBooked || 0), Number(s2.openPlayBooked || 0));
      const rem1 = s1.status === "open_play" ? Number(s1.openPlayRemaining || 0) : cal.court.open_play_capacity;
      const rem2 = s2.status === "open_play" ? Number(s2.openPlayRemaining || 0) : cal.court.open_play_capacity;
      const remaining = Math.min(rem1, rem2);
      const opPrice = Number(s1.openPlaySlotPrice || 0) + Number(s2.openPlaySlotPrice || 0);
      const rosterNames = Array.from(
        new Set([...(s1.openPlayRoster || []), ...(s2.openPlayRoster || [])].map((r) => `${r.customerName} (${r.playerCount}p)`))
      ).join(", ");

      if (bookingType !== "open_play") {
        const batchBadge = s1.openPlayBatch?.batchName || s2.openPlayBatch?.batchName;
        const cap = Number(s1.openPlayBatch?.maxPlayers || cal.court.open_play_capacity || 16);
        return {
          status: "open_play",
          label: batchBadge ? `${batchBadge} (${booked}/${cap})` : `Open Play (${booked}/${cap})`,
          title: `${batchBadge ? `${batchBadge} scheduled` : "Open Play in progress"}${rosterNames ? ` (${rosterNames})` : ""}. Switch to Open Play mode to join.`,
          disabled: true,
          endTime,
        };
      }
      if (remaining <= 0) {
        return { status: "reserved", label: `Full (${booked}/16)`, title: rosterNames, disabled: true, endTime };
      }
      return {
        status: "open_play",
        label: `${php(opPrice)}/p • ${booked}/${cal.court.open_play_capacity} Joined`,
        title: `Tap to join Open Play (${remaining} spots left). Joined: ${rosterNames}`,
        disabled: false,
        endTime,
      };
    }

    if (bookingType === "open_play") {
      const opPrice = Number(s1.openPlaySlotPrice || 0) + Number(s2.openPlaySlotPrice || 0);
      return {
        status: "available",
        label: `${php(opPrice)}/p`,
        title: `Open Play available (${php(opPrice)} per player / hr, max ${cal.court.open_play_capacity})`,
        disabled: false,
        endTime,
      };
    }

    const rentalPrice = Number(s1.slotPrice || 0) + Number(s2.slotPrice || 0);
    return {
      status: "available",
      label: php(rentalPrice),
      title: `${s1.pricingLabel} (${php(rentalPrice)}/hr)`,
      disabled: false,
      endTime,
    };
  }

  function renderOpenPlayBatchCards(visibleCalendars) {
    const container = document.getElementById("courts-calendar-container");
    const batches = visibleCalendars.flatMap((cal) =>
      (cal.openPlayBatches || []).map((b) => ({ ...b, court: cal.court }))
    );

    if (batches.length === 0) {
      container.innerHTML = `
        <div class="card border-0 shadow-sm p-5 text-center">
          <div class="fs-2 text-muted mb-2"><i class="bi bi-calendar-x"></i></div>
          <h3 class="h6 fw-bold text-court-blue mb-1">No Open Play Batches Scheduled for ${mmddyyyy(state.dateISO)}</h3>
          <p class="small text-muted mb-3">Admins can configure Open Play schedule hours &amp; batch sessions under <strong>Admin &rarr; Courts &amp; Schedules</strong>.</p>
          <div>
            <button type="button" class="btn btn-sm btn-court rounded-pill px-4" data-mode-toggle="court_rental">
              <i class="bi bi-grid me-1"></i> View Private Court Rental Slots
            </button>
          </div>
        </div>
      `;
      container.querySelector('[data-mode-toggle="court_rental"]')?.addEventListener("click", () => {
        state.bookingType = "court_rental";
        state.selectedSlot = null;
        syncModeUI();
        renderCalendar();
        updateFloatingBookingBar();
      });
      return;
    }

    const cardsHtml = batches
      .map((b) => {
        const pct = Math.min(100, Math.round((Number(b.joinedPlayers || 0) / Number(b.maxPlayers || 16)) * 100));
        const isFull = b.status === "full" || b.spotsLeft <= 0;
        const isJoinable = b.status === "open" && b.spotsLeft > 0;
        const confirmed = (b.participants || []).filter(
          (p) => p.bookingStatus === "Confirmed" || p.bookingStatus === "Completed"
        );
        const pending = (b.participants || []).filter((p) => p.bookingStatus === "Pending");

        const spotsText =
          b.status === "closed" || b.status === "blocked" || b.status === "past" || b.status === "reserved"
            ? b.statusReason || b.status
            : isFull
            ? `Session Full (${b.maxPlayers}/${b.maxPlayers})`
            : `${b.spotsLeft} of ${b.maxPlayers} spots left`;

        const confirmedHtml =
          confirmed.length > 0
            ? confirmed
                .map(
                  (p) =>
                    `<span class="op-player-pill"><span class="op-dot-confirmed"></span>${esc(p.customerName)}${p.playerCount > 1 ? ` (${p.playerCount})` : ""}</span>`
                )
                .join("")
            : `<span class="small text-muted">No confirmed players yet — be the first to join!</span>`;

        const pendingHtml =
          pending.length > 0
            ? `<div class="mt-2">
                <div class="op-players-label mb-1">Awaiting Verification (${b.pendingPlayersCount})</div>
                <div class="d-flex flex-wrap gap-1">
                  ${pending
                    .map(
                      (p) =>
                        `<span class="op-player-pill"><span class="op-dot-pending"></span>${esc(p.customerName)}${p.playerCount > 1 ? ` (${p.playerCount})` : ""}</span>`
                    )
                    .join("")}
                </div>
              </div>`
            : "";

        let btnLabel = `Join ${b.batchName}`;
        let btnClass = "btn-pickle";
        if (b.status === "past") {
          btnLabel = "Session Ended";
          btnClass = "btn-secondary";
        } else if (b.status === "closed" || b.status === "blocked" || b.status === "reserved") {
          btnLabel = b.status === "reserved" ? "Court Reserved" : "Unavailable";
          btnClass = "btn-secondary";
        } else if (isFull) {
          btnLabel = `Full (${b.maxPlayers}/${b.maxPlayers})`;
          btnClass = "btn-danger";
        }

        return `
          <div class="col-12 col-lg-6">
            <div class="card op-batch-card shadow-sm h-100">
              <div class="card-body p-3 p-md-4 d-flex flex-column justify-content-between gap-3">
                <div>
                  <div class="d-flex justify-content-between align-items-start gap-3 mb-2">
                    <div>
                      <h2 class="h5 fw-800 text-court-blue mb-1">${esc(b.batchName)} <span class="text-muted fw-semibold">(${esc(b.courtName)})</span></h2>
                      <div class="d-flex flex-wrap align-items-center gap-2">
                        <span class="op-batch-chip">
                          <i class="bi bi-clock"></i>
                          <span class="mono">${esc(b.label12h)} – ${esc(b.endLabel12h)}</span>
                          <span>&bull;</span>
                          <span>${esc(b.courtName)}</span>
                        </span>
                        ${b.skillLevel ? `<span class="badge bg-primary-subtle text-court-blue rounded-pill">${esc(b.skillLevel)}</span>` : ""}
                      </div>
                    </div>
                    <div class="op-batch-price-pill">
                      <div class="op-price-cur">PHP</div>
                      <div class="op-price-val">${Number(b.pricePerPerson).toFixed(0)}</div>
                      <div class="op-price-unit">per person</div>
                    </div>
                  </div>

                  <div class="mt-3">
                    <div class="op-batch-progress mb-1">
                      <div class="op-batch-progress-bar h-100 ${isFull ? "is-full" : ""}" style="width: ${pct}%;"></div>
                    </div>
                    <div class="d-flex justify-content-between align-items-center small">
                      <span class="text-muted">${b.joinedPlayers} joined (${b.hoursCount} hrs)</span>
                      <span class="fw-bold ${isFull || !isJoinable ? "text-danger" : "text-pickle-green"}">${esc(spotsText)}</span>
                    </div>
                  </div>

                  <div class="mt-3">
                    <div class="op-players-label mb-1">Confirmed Players (${b.confirmedPlayersCount})</div>
                    <div class="d-flex flex-wrap gap-1">
                      ${confirmedHtml}
                    </div>
                    ${pendingHtml}
                  </div>
                </div>

                <button
                  type="button"
                  class="btn ${btnClass} op-join-btn w-100"
                  data-action="join-openplay-batch"
                  data-court-id="${b.courtId}"
                  data-batch-id="${b.id}"
                  ${isJoinable ? "" : "disabled"}
                >
                  ${esc(btnLabel)}
                </button>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    container.innerHTML = `<div class="row g-3">${cardsHtml}</div>`;
  }

  function renderCalendar() {
    const container = document.getElementById("courts-calendar-container");
    const visible = state.calendars.filter(
      (c) => state.envFilter === "all" || c.court.environment === state.envFilter
    );

    if (visible.length === 0) {
      container.innerHTML = `<div class="card border-0 shadow-sm p-5 text-center text-muted">No courts match this filter.</div>`;
      return;
    }

    if (state.bookingType === "open_play") {
      renderOpenPlayBatchCards(visible);
      return;
    }

    const headerCols = visible
      .map((cal) => {
        const c = cal.court;
        const rateSub =
          state.bookingType === "open_play"
            ? `${c.environment} • ${php(c.open_play_rate)}/player/hr (Max ${c.open_play_capacity})`
            : `${c.environment} ${c.surface} • ${php(c.hourly_rate)}/hr`;
        return `
          <th class="text-start">
            <div class="fw-800">${esc(c.name)} ${!c.is_active ? '<span class="badge text-bg-secondary ms-1">Off</span>' : ""}</div>
            <div class="matrix-court-sub">${esc(rateSub)}</div>
          </th>
        `;
      })
      .join("");

    // Render hourly rows 4:00 AM -> 1:00 AM (04:00 .. 25:00)
    const rowsHtml = [];
    for (let h = 4; h <= 25; h += 1) {
      const hStart = `${String(h).padStart(2, "0")}:00`;
      const cellsHtml = visible
        .map((cal) => {
          const cell = evaluateMatrixHourCell(cal, hStart, state.bookingType);
          const isSelectedCourt =
            state.selectedSlot && Number(state.selectedSlot.courtId) === Number(cal.court.id);
          const inSelected =
            isSelectedCourt &&
            state.selectedSlot.startTime &&
            state.selectedSlot.endTime &&
            hStart >= state.selectedSlot.startTime &&
            hStart < state.selectedSlot.endTime;

          let cls = "matrix-slot-btn";
          if (cell.status === "open_play") cls += " slot-openplay";
          else if (cell.status === "pending") cls += " slot-pending";
          else if (cell.status === "reserved") cls += " slot-reserved";
          else if (cell.status === "blocked") cls += " slot-blocked";
          else if (cell.status === "closed" || cell.status === "past") cls += " slot-closed";

          let btnLabel = cell.label;
          if (inSelected) {
            cls += " slot-selected";
            btnLabel = `✓ Selected (${cell.label}) — Tap to Book`;
          }

          return `
            <td>
              <button
                type="button"
                class="${cls}"
                ${cell.disabled && !inSelected ? "disabled" : ""}
                data-action="pick-hour-cell"
                data-court-id="${cal.court.id}"
                data-court-name="${esc(cal.court.name)}"
                data-start="${hStart}"
                data-end="${cell.endTime || ""}"
                title="${esc(cell.title)}"
              >
                ${esc(btnLabel)}
              </button>
            </td>
          `;
        })
        .join("");

      rowsHtml.push(`
        <tr>
          <td class="matrix-time-cell mono">${esc(format12h(hStart))}</td>
          ${cellsHtml}
        </tr>
      `);
    }

    container.innerHTML = `
      <div class="matrix-card shadow-sm">
        <div class="table-responsive">
          <table class="table matrix-table align-middle">
            <thead>
              <tr>
                <th class="matrix-time-col">TIME</th>
                ${headerCols}
              </tr>
            </thead>
            <tbody>
              ${rowsHtml.join("")}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderSelectionSummary() {
    if (!state.selectedSlot) return;

    const courtCal = state.calendars.find((c) => Number(c.court.id) === Number(state.selectedSlot.courtId));
    const slots = courtCal?.slots || [];
    const batch = state.selectedSlot.batchId
      ? (courtCal?.openPlayBatches || []).find((b) => Number(b.id) === Number(state.selectedSlot.batchId))
      : null;

    const modeBadge = document.getElementById("sel-mode-badge");
    modeBadge.textContent = batch
      ? "Open Play Batch"
      : state.bookingType === "open_play"
      ? "Open Play (Per Player)"
      : "Fixed Time";

    document.getElementById("sel-court-name").textContent = state.selectedSlot.courtName;
    document.getElementById("sel-date-label").textContent = mmddyyyy(state.dateISO);

    const batchBanner = document.getElementById("sel-batch-banner");
    if (batchBanner) {
      if (batch) {
        batchBanner.classList.remove("d-none");
        batchBanner.innerHTML = `<i class="bi bi-people-fill me-1 text-pickle-green"></i>${esc(batch.batchName)} &bull; ${php(batch.pricePerPerson)} per person`;
      } else {
        batchBanner.classList.add("d-none");
        batchBanner.innerHTML = "";
      }
    }

    const startSel = document.getElementById("sel-time-start");
    const endSel = document.getElementById("sel-time-end");

    if (batch) {
      startSel.innerHTML = `<option value="${batch.startTime}" selected>${esc(batch.label12h)}</option>`;
      endSel.innerHTML = `<option value="${batch.endTime}" selected>${esc(batch.endLabel12h)}</option>`;
      startSel.disabled = true;
      endSel.disabled = true;
    } else {
      startSel.disabled = false;
      endSel.disabled = false;
      const openSlots = slots.filter((s) => isSlotSelectableForMode(s, state.bookingType));
      startSel.innerHTML = openSlots
        .map(
          (s) =>
            `<option value="${s.start}" ${s.start === state.selectedSlot.startTime ? "selected" : ""}>${esc(s.label12h)}</option>`
        )
        .join("");

      const validEnds = courtCal ? getContiguousEndOptions(courtCal, state.selectedSlot.startTime, state.bookingType) : [];
      endSel.innerHTML = validEnds
        .map(
          (eTime) =>
            `<option value="${eTime}" ${eTime === state.selectedSlot.endTime ? "selected" : ""}>${esc(format12h(eTime))}</option>`
        )
        .join("");
    }

    const playersGroup = document.getElementById("sel-players-group");
    const playersLabel = document.getElementById("sel-players-label");
    const rosterBox = document.getElementById("sel-op-roster-box");
    playersGroup.classList.toggle("d-none", state.bookingType !== "open_play" && !batch);
    if (playersLabel) {
      playersLabel.textContent = batch
        ? `Number of Players (${batch.batchName} • Max ${batch.maxPlayers})`
        : "Number of Players (Open Play • Max 16)";
    }
    if (batch) {
      document.getElementById("sel-op-remaining").textContent =
        `${php(batch.pricePerPerson)} per person • ${batch.spotsLeft} of ${batch.maxPlayers} spot(s) left`;
      if (rosterBox) {
        if ((batch.participants || []).length > 0) {
          rosterBox.classList.remove("d-none");
          rosterBox.innerHTML = `<strong class="text-court-blue">Players Joined in ${esc(batch.batchName)}:</strong> ${batch.participants
            .map((p) => `${esc(p.customerName)} (${p.playerCount}p)`)
            .join(", ")}`;
        } else {
          rosterBox.classList.add("d-none");
          rosterBox.innerHTML = "";
        }
      }
    } else if (state.bookingType === "open_play" && courtCal) {
      const stats = getOpenPlayRangeStats(courtCal, state.selectedSlot.startTime, state.selectedSlot.endTime);
      document.getElementById("sel-op-remaining").textContent =
        `${php(courtCal.court.open_play_rate)}/player/hr • ${stats.minRemaining} of ${stats.maxCapacity} spot(s) left`;
      if (rosterBox) {
        if (stats.participants.length > 0) {
          rosterBox.classList.remove("d-none");
          rosterBox.innerHTML = `<strong class="text-court-blue">Open Play Customers Joined:</strong> ${stats.participants
            .map((p) => `${esc(p.customerName)} (${p.playerCount}p)`)
            .join(", ")}`;
        } else {
          rosterBox.classList.add("d-none");
          rosterBox.innerHTML = "";
        }
      }
    } else if (rosterBox) {
      rosterBox.classList.add("d-none");
      rosterBox.innerHTML = "";
    }

    const hrs = Number(state.selectedSlot.hoursCount || 0);
    document.getElementById("sel-hours-count").textContent = `${hrs} ${hrs === 1 ? "hour" : "hours"}`;
    document.getElementById("sel-total-price").textContent = php(state.selectedSlot.totalAmount);
  }

  function openTimeAvailabilityOverview() {
    const head = document.getElementById("avail-matrix-head");
    const body = document.getElementById("avail-matrix-body");
    const cals = state.calendars;
    if (cals.length === 0) return;

    head.innerHTML = `<tr><th>Time (${mmddyyyy(state.dateISO)})</th>${cals.map((c) => `<th>${esc(c.court.name)}</th>`).join("")}</tr>`;

    // Build hourly rows from 04:00 (4:00 AM) to 25:00 (1:00 AM)
    const rowsHtml = [];
    for (let h = 4; h <= 25; h += 1) {
      const hhmm = `${String(h).padStart(2, "0")}:00`;
      const cols = cals
        .map((c) => {
          if (!c.isOpen) return `<td class="text-muted bg-light">Close</td>`;
          const s = c.slots.find((sl) => sl.start === hhmm);
          if (!s || s.status === "closed") return `<td class="text-muted bg-light">Close</td>`;
          if (s.status === "past") return `<td class="text-muted bg-light">Past</td>`;
          if (s.status === "blocked") return `<td class="text-danger bg-light">Blocked</td>`;
          if (s.status === "open_play") {
            return `<td class="text-primary fw-semibold">Open Play (${s.openPlayBooked}/${s.openPlayCapacity})</td>`;
          }
          if (s.status === "reserved" || s.status === "pending") {
            return `<td class="text-danger fw-semibold">${esc(s.status === "pending" ? "Pending" : "Reserved")}</td>`;
          }
          return `<td class="text-success fw-semibold">Open</td>`;
        })
        .join("");
      rowsHtml.push(`<tr><td class="mono fw-bold">${format12h(hhmm)}</td>${cols}</tr>`);
    }
    body.innerHTML = rowsHtml.join("");
    timeAvailabilityModal.show();
  }

  function renderOpenPlayParticipantsHtml(participants) {
    if (!participants || participants.length === 0) return "";
    return `
      <div class="small bg-light border rounded p-2 mt-2">
        <div class="fw-bold text-court-blue mb-1"><i class="bi bi-people me-1"></i>Open Play Customers Booked:</div>
        <div class="d-flex flex-wrap gap-1">
          ${participants
            .map(
              (p) =>
                `<span class="badge roster-pill-badge bg-info-subtle text-dark border fw-normal">${esc(p.customer_name)} (${p.player_count}p &bull; ${esc(format12h(p.start_time))}–${esc(format12h(p.end_time))})</span>`
            )
            .join("")}
        </div>
      </div>
    `;
  }

  function getTodayManilaISO() {
    return state.serverTodayISO || new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
  }

  function bookingStatusDisplay(bookingStatus, paymentStatus) {
    if (bookingStatus === "Confirmed" || bookingStatus === "Completed" || paymentStatus === "Paid") {
      return { text: "Booked", cls: "text-bg-success" };
    }
    if (bookingStatus === "Pending") {
      if (paymentStatus === "Awaiting Verification") {
        return { text: "Awaiting Verification", cls: "text-bg-info" };
      }
      return { text: "Pending (Upload Proof)", cls: "text-bg-warning" };
    }
    if (bookingStatus === "Cancelled" || bookingStatus === "Rejected") {
      return { text: bookingStatus, cls: "text-bg-danger" };
    }
    return { text: bookingStatus || "Pending", cls: "text-bg-secondary" };
  }

  function isActiveScheduleStatus(item) {
    if (!item) return false;
    return (
      item.booking_status === "Pending" ||
      item.booking_status === "Confirmed" ||
      item.booking_status === "Completed" ||
      item.payment_status === "Paid"
    );
  }

  function updateMyBookingsBadge() {
    const badge = document.getElementById("nav-booked-count");
    const mobileBadge = document.getElementById("mobile-booked-count");
    const homeBadge = document.getElementById("home-booked-count");
    const heroBadge = document.getElementById("hero-booked-count");
    if (!badge && !mobileBadge && !homeBadge && !heroBadge) return;
    // Merge server-wide public schedule with any local/searched bookings so every device counts accurately
    const byKey = new Map();
    for (const item of state.publicBookedSchedule || []) {
      if (isActiveScheduleStatus(item)) {
        const key = item.id ? `id:${item.id}` : `ref:${item.booking_reference}`;
        byKey.set(key, item);
      }
    }
    for (const item of state.lookupBookings || []) {
      if (isActiveScheduleStatus(item)) {
        const key = item.id ? `id:${item.id}` : `ref:${item.booking_reference}`;
        if (!byKey.has(key)) byKey.set(key, item);
      }
    }
    const activeItems = Array.from(byKey.values());
    const bookedCount = activeItems.filter(
      (b) => b.booking_status === "Confirmed" || b.booking_status === "Completed" || b.payment_status === "Paid"
    ).length;
    const pendingCount = activeItems.filter((b) => b.booking_status === "Pending" && b.payment_status !== "Paid").length;
    const totalCount = activeItems.length;
    const titleStr = `${totalCount} active reservation${totalCount === 1 ? "" : "s"} (${bookedCount} Booked${pendingCount > 0 ? ` • ${pendingCount} Pending` : ""})`;

    [badge, mobileBadge, homeBadge, heroBadge].forEach((el) => {
      if (!el) return;
      el.textContent = String(totalCount);
      el.classList.toggle("badge-zero", totalCount === 0);
      el.title = titleStr;
    });
  }

  function getViewHash(paneId, bookingType = state.bookingType) {
    if (paneId === "tab-dashboard") return "#reservations";
    if (paneId === "tab-admin") return "#admin";
    if (paneId === "tab-book") return bookingType === "open_play" ? "#open-play" : "#court-rental";
    return "#home";
  }

  function parseViewFromHash(hashStr) {
    const h = String(hashStr || "").toLowerCase();
    if (h === "#court-rental") return { paneId: "tab-book", bookingType: "court_rental" };
    if (h === "#open-play") return { paneId: "tab-book", bookingType: "open_play" };
    if (h === "#reservations") return { paneId: "tab-dashboard", bookingType: state.bookingType };
    if (h === "#admin") return { paneId: "tab-admin", bookingType: state.bookingType };
    return { paneId: "tab-home", bookingType: state.bookingType };
  }

  function pushViewHistory(paneId, bookingType = state.bookingType) {
    const nextHash = getViewHash(paneId, bookingType);
    const cur = history.state;
    if (cur && cur.paneId === paneId && (paneId !== "tab-book" || cur.bookingType === bookingType)) {
      return;
    }
    try {
      history.pushState({ paneId, bookingType }, "", nextHash);
    } catch {
      // Ignore history API restrictions
    }
  }

  function switchMainTab(targetPaneId, options = {}) {
    const map = [
      { paneId: "tab-home", navId: "nav-home-tab" },
      { paneId: "tab-book", navId: "nav-book-tab" },
      { paneId: "tab-dashboard", navId: "nav-dashboard-tab" },
      { paneId: "tab-admin", navId: "nav-admin-tab" },
    ];
    for (const item of map) {
      const isTarget = item.paneId === targetPaneId;
      const paneEl = document.getElementById(item.paneId);
      const navEl = document.getElementById(item.navId);
      if (paneEl) {
        paneEl.classList.toggle("active", isTarget);
        paneEl.classList.toggle("show", isTarget);
      }
      if (navEl) {
        navEl.classList.toggle("active", isTarget);
        navEl.setAttribute("aria-selected", isTarget ? "true" : "false");
      }
    }
    const mainNav = document.getElementById("mainNavbar");
    if (mainNav && mainNav.classList.contains("show")) {
      bootstrap.Collapse.getOrCreateInstance(mainNav).hide();
    }
    if (!options.skipHistory) {
      pushViewHistory(targetPaneId, options.bookingType || state.bookingType);
    }
    syncModeUI();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function goToIntroHomeTab() {
    switchMainTab("tab-home");
    document.getElementById("floating-booking-bar")?.classList.add("d-none");
  }

  function goToHomeBookTab() {
    switchMainTab("tab-book");
    updateFloatingBookingBar();
    loadCalendar();
    loadPublicBookedSchedule();
  }

  function goToMyBookingsPage() {
    switchMainTab("tab-dashboard");
    document.getElementById("floating-booking-bar")?.classList.add("d-none");
    loadGuestLookup();
    loadPublicBookedSchedule();
  }

  // ==================== RECEIPT / PAYMENT PROOF MODAL ====================
  function openBookingReceiptModal(booking, payment, gatewaySession = null) {
    const info = gatewaySession?.instructions || state.paymentMethods[payment.payment_method] || {};
    const stepsHtml = (info.steps || []).map((st) => `<li>${esc(st)}</li>`).join("");
    const modalQrSrc = resolvePaymentQrUrl(
      payment.payment_method,
      info,
      booking.total_amount,
      payment.reference_number
    );

    const statusBadge = bookingStatusDisplay(booking.booking_status, payment.payment_status);
    const canUploadProof =
      payment.payment_status === "Pending" || payment.payment_status === "Awaiting Verification";
    const canCancelFromModal =
      booking.booking_status === "Pending" && payment.payment_status === "Pending";

    const schedText = `${format12h(booking.start_time)} – ${format12h(booking.end_time)} (${booking.hours_count} hr${Number(booking.hours_count) === 1 ? "" : "s"})`;

    document.getElementById("receipt-modal-body").innerHTML = `
      <div class="row g-3 align-items-center border-bottom pb-3 mb-3">
        <div class="col-md-8">
          <div class="small text-uppercase text-muted fw-bold">${esc(state.settings?.app_name || "BORONGAN PICKLE YARD")}</div>
          <h4 class="fw-800 text-court-blue mono mb-1">${esc(booking.booking_reference)}</h4>
          <div class="small d-flex flex-wrap gap-1 align-items-center">
            ${bookingTypeBadge(booking.booking_type, booking.player_count)}
            <span class="badge ${statusBadge.cls}">${esc(statusBadge.text)}</span>
            <span class="badge text-bg-secondary">${esc(payment.payment_status)}</span>
            ${payment.receipt_number ? `<span class="badge text-bg-dark mono">OR: ${esc(payment.receipt_number)}</span>` : ""}
          </div>
        </div>
        <div class="col-md-4 text-center">
          ${booking.qr_code_data ? `<img src="${booking.qr_code_data}" alt="Court Pass QR" class="img-fluid border rounded p-1" style="max-width:120px;" />` : ""}
          <div class="text-muted" style="font-size: 0.7rem;">Scan at Reception</div>
        </div>
      </div>

      <div class="row g-2 small mb-3">
        <div class="col-6"><strong>Player:</strong> ${esc(booking.customer_name || "")}</div>
        <div class="col-6"><strong>Contact:</strong> ${esc(booking.customer_contact || "")}</div>
        <div class="col-12"><strong>Address:</strong> ${esc(booking.customer_address || "")}</div>
        <div class="col-6"><strong>Court:</strong> ${esc(booking.court_name || "")}</div>
        <div class="col-6"><strong>Date:</strong> ${mmddyyyy(booking.booking_date)}</div>
        <div class="col-12"><strong>Schedule &amp; Hours:</strong> <span class="mono fw-bold">${esc(schedText)}</span></div>
        <div class="col-6"><strong>Payment Method:</strong> ${esc(payment.payment_method)}</div>
        <div class="col-6"><strong>Total Amount:</strong> <strong class="text-pickle-green">${php(booking.total_amount)}</strong></div>
        <div class="col-12"><strong>Payment Ref:</strong> <span class="mono">${esc(payment.reference_number)}</span></div>
      </div>

      ${renderOpenPlayParticipantsHtml(booking.open_play_participants)}

      ${
        stepsHtml
          ? `<div class="alert alert-light border small mb-3">
              <div class="row g-3 align-items-center">
                <div class="${modalQrSrc ? "col-md-8" : "col-12"}">
                  <div class="fw-bold text-court-blue mb-1">${esc(payment.payment_method)} Instructions (${esc(info.accountNumber || "")})</div>
                  <ol class="mb-0 ps-3">${stepsHtml}</ol>
                </div>
                ${
                  modalQrSrc
                    ? `<div class="col-md-4 text-center">
                        <a href="${esc(modalQrSrc)}" target="_blank" rel="noopener" title="Open full-size QR code">
                          <img src="${esc(modalQrSrc)}" alt="${esc(payment.payment_method)} QR Code" class="img-fluid rounded border bg-white p-1" style="max-width:155px; max-height:155px; object-fit:contain;" />
                        </a>
                        <div class="text-muted mt-1" style="font-size:0.72rem;">Scan ${esc(payment.payment_method)} QR</div>
                      </div>`
                    : ""
                }
              </div>
            </div>`
          : ""
      }

      ${
        canUploadProof
          ? `<form id="upload-proof-form" class="border rounded-3 p-3 bg-light no-print">
              <div class="fw-bold small text-court-blue mb-1">Upload Proof of Payment Image (Required to Mark as Booked)</div>
              <div class="small text-muted mb-2">Attach a screenshot/photo of your receipt (PNG, JPG, or WEBP). Your slot stays <strong>Pending</strong> until an admin verifies your uploaded proof image.</div>
              <div class="row g-2 align-items-center">
                <div class="col-md-5"><input type="text" class="form-control form-control-sm" id="proof-tx-id" placeholder="Reference / Trace # (optional)" /></div>
                <div class="col-md-5"><input type="file" class="form-control form-control-sm" id="proof-file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" required /></div>
                <div class="col-md-2"><button class="btn btn-pickle btn-sm w-100" type="submit">Upload</button></div>
              </div>
              <div class="mt-2 d-none text-center" id="proof-preview-wrap">
                <img id="proof-preview-img" src="" alt="Proof Preview" class="img-fluid rounded border bg-white p-1" style="max-height: 130px;" />
              </div>
            </form>`
          : ""
      }

      ${
        canCancelFromModal
          ? `<div class="d-flex justify-content-between align-items-center mt-3 pt-2 border-top no-print">
              <span class="small text-muted">Changed your mind before paying?</span>
              <button type="button" class="btn btn-sm btn-outline-danger" id="btn-modal-cancel-booking">
                <i class="bi bi-x-circle me-1"></i> Cancel Reservation
              </button>
            </div>`
          : ""
      }
    `;

    const modalCancelBtn = document.getElementById("btn-modal-cancel-booking");
    if (modalCancelBtn) {
      modalCancelBtn.addEventListener("click", async () => {
        try {
          const data = await api(`/api/bookings/${booking.id}/cancel`, {
            method: "POST",
            body: JSON.stringify({
              reason: "Cancelled by customer before payment",
              bookingReference: booking.booking_reference,
              verifyContactOrEmail: booking.customer_email,
            }),
          });
          receiptModal.hide();
          toast(data.message || "Reservation cancelled and slot released.", "warning");
          await Promise.all([loadGuestLookup(), loadPublicBookedSchedule(), loadPublicOpenPlayRoster(), loadCalendar()]);
          if (state.user) await loadAdminPortal();
        } catch (err) {
          toast(err.message, "danger");
        }
      });
    }

    const proofForm = document.getElementById("upload-proof-form");
    if (proofForm) {
      const fileInputEl = document.getElementById("proof-file");
      const previewWrap = document.getElementById("proof-preview-wrap");
      const previewImg = document.getElementById("proof-preview-img");
      if (fileInputEl && previewWrap && previewImg) {
        fileInputEl.addEventListener("change", () => {
          const f = fileInputEl.files[0];
          if (!f) {
            previewWrap.classList.add("d-none");
            return;
          }
          const reader = new FileReader();
          reader.onload = () => {
            previewImg.src = reader.result;
            previewWrap.classList.remove("d-none");
          };
          reader.readAsDataURL(f);
        });
      }

      proofForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const fd = new FormData();
          const tx = document.getElementById("proof-tx-id").value.trim();
          const fileInput = document.getElementById("proof-file");
          if (!fileInput.files[0]) {
            toast("Please attach a proof of payment image (PNG, JPG, or WEBP).", "warning");
            return;
          }
          fd.append("bookingReference", booking.booking_reference);
          if (tx) fd.append("transactionId", tx);
          fd.append("proof", fileInput.files[0]);

          await api(`/api/payments/${payment.id}/proof`, { method: "POST", body: fd });
          toast("Proof image uploaded! Admin will verify to mark your booking as Booked.", "success");
          receiptModal.hide();
          await Promise.all([loadGuestLookup(), loadPublicBookedSchedule(), loadPublicOpenPlayRoster(), loadCalendar()]);
          if (state.user) await loadAdminPortal();
        } catch (err) {
          toast(err.message, "danger");
        }
      });
    }

    receiptModal.show();
  }

  async function loadPublicBookedSchedule() {
    try {
      const data = await api("/api/bookings/public-schedule");
      if (data.todayISO) state.serverTodayISO = data.todayISO;
      state.publicBookedSchedule = data.bookedSchedule || [];
      updateMyBookingsBadge();
      renderPublicBookedSchedule();
    } catch {
      // Ignore
    }
  }

  function renderPublicBookedSchedule() {
    const list = document.getElementById("public-booked-list");
    if (!list) return;
    const todayISO = getTodayManilaISO();

    const filtered = (state.publicBookedSchedule || []).filter((item) => {
      if (state.bookingsFilter === "upcoming") {
        if (item.booking_status !== "Pending" || item.booking_date < todayISO) return false;
      } else {
        const isPendingOrBooked =
          item.booking_status === "Pending" ||
          item.booking_status === "Confirmed" ||
          item.booking_status === "Completed" ||
          item.payment_status === "Paid";
        if (!isPendingOrBooked) return false;
      }
      if (state.publicModeFilter !== "all" && item.booking_type !== state.publicModeFilter) return false;
      if (state.publicQuery) {
        const q = state.publicQuery;
        const qId = q.replace(/^#/, "");
        const refMatch = String(item.booking_reference || "").toLowerCase().includes(q);
        const idMatch = /^\d+$/.test(qId) && String(item.id) === qId;
        const metaMatch = `${item.court_name} ${item.batch_name || ""} ${item.booking_date}`.toLowerCase().includes(q);
        if (!refMatch && !idMatch && !metaMatch) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      list.innerHTML = `
        <div class="col-12">
          <div class="text-center py-4 px-3 bg-white border rounded-4">
            <div class="mybookings-empty-icon mx-auto mb-2">
              <i class="bi bi-calendar4"></i>
            </div>
            <div class="fw-bold text-court-blue small mb-1">No booked schedules found</div>
            <div class="text-muted small mb-3">Book a court or join Open Play to get started!</div>
            <button type="button" class="btn btn-sm btn-pickle rounded-pill px-4 fw-bold" data-action="go-home-book">
              Book Now
            </button>
          </div>
        </div>
      `;
      list.querySelector('[data-action="go-home-book"]')?.addEventListener("click", goToHomeBookTab);
      return;
    }

    list.innerHTML = filtered
      .map((item) => {
        const isOpenPlay = item.booking_type === "open_play";
        const modeLabel = isOpenPlay
          ? `<span class="badge bg-info text-dark">Open Play${item.batch_name ? ` • ${esc(item.batch_name)}` : ""} (${item.player_count}p)</span>`
          : `<span class="badge bg-court-blue">Court Rental</span>`;
        const timeRange = `${format12h(item.start_time)} – ${format12h(item.end_time)} (${item.hours_count} hr${Number(item.hours_count) === 1 ? "" : "s"})`;
        const stBadge = bookingStatusDisplay(item.booking_status, item.payment_status);
        return `
          <div class="col-12">
            <div class="card border-0 shadow-sm mybookings-card">
              <div class="card-body py-2 px-3 d-flex flex-wrap justify-content-between align-items-center gap-2">
                <div>
                  <div class="d-flex flex-wrap align-items-center gap-2 mb-1">
                    ${item.booking_reference ? `<span class="mono small fw-bold text-court-blue">${esc(item.booking_reference)}</span>` : ""}
                    <span class="fw-bold text-court-blue">${esc(item.court_name)}</span>
                    ${modeLabel}
                  </div>
                  <div class="small text-muted">
                    <i class="bi bi-calendar-event me-1"></i><strong>${mmddyyyy(item.booking_date)}</strong>
                    &bull; <span class="mono fw-semibold text-court-blue">${esc(timeRange)}</span>
                  </div>
                </div>
                <span class="badge ${stBadge.cls} rounded-pill px-3 py-1">${esc(stBadge.text)}</span>
              </div>
            </div>
          </div>
        `;
      })
      .join("");
  }

  async function loadPublicOpenPlayRoster() {
    try {
      const data = await api("/api/bookings/open-play");
      state.publicOpenPlay = data.openPlayBookings || [];
      renderPublicOpenPlayRoster();
    } catch {
      // Ignore
    }
  }

  function renderPublicOpenPlayRoster() {
    const tbody = document.getElementById("public-openplay-tbody");
    if (!tbody) return;
    if (!state.publicOpenPlay || state.publicOpenPlay.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted py-4">No upcoming Open Play bookings yet. Go back to Courts and select Open Play mode to be first!</td></tr>`;
      return;
    }

    const nowManila = new Date();
    const todayISO = nowManila.toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
    const nowHM = nowManila.toLocaleTimeString("en-GB", {
      timeZone: "Asia/Manila",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    });
    const nowMins = toMins(nowHM);

    tbody.innerHTML = state.publicOpenPlay
      .map((op) => {
        const isPast =
          op.booking_date < todayISO ||
          (op.booking_date === todayISO && toMins(op.start_time) < nowMins - 30);
        return `
      <tr>
        <td>
          <div class="fw-bold text-court-blue">${esc(op.customer_name)}</div>
          <div class="text-muted mono" style="font-size:0.72rem;">${esc(op.booking_reference)}</div>
        </td>
        <td>
          <span class="fw-semibold">${esc(op.court_name)}</span>
          <span class="badge bg-primary-subtle text-court-blue ms-1">${esc(op.environment || "")}</span>
        </td>
        <td>
          <div>${mmddyyyy(op.booking_date)}</div>
          <div class="mono fw-semibold text-court-blue">${esc(format12h(op.start_time))} – ${esc(format12h(op.end_time))}</div>
        </td>
        <td><span class="badge bg-info text-dark">${op.player_count} / ${op.max_capacity} players</span></td>
        <td><span class="badge ${op.booking_status === "Confirmed" ? "text-bg-success" : "text-bg-warning"}">${esc(op.booking_status === "Confirmed" ? "Booked" : op.booking_status)}</span></td>
        <td class="text-end">
          ${
            isPast
              ? `<button type="button" class="btn btn-sm btn-outline-secondary" disabled title="This schedule has already passed">Ended / Past</button>`
              : `<button
                  type="button"
                  class="btn btn-sm btn-outline-success"
                  data-action="join-openplay-slot"
                  data-court-id="${op.court_id}"
                  data-date="${esc(op.booking_date)}"
                  data-start="${esc(op.start_time)}"
                >
                  <i class="bi bi-plus-circle me-1"></i>Join / Book
                </button>`
          }
        </td>
      </tr>
    `;
      })
      .join("");
  }

  // ==================== GUEST RESERVATIONS LOOKUP ====================
  async function loadGuestLookup(customQuery = null) {
    const query = customQuery !== null ? customQuery : document.getElementById("lookup-query-input").value.trim();
    const refs = getRecentRefs();
    const qs = query
      ? `query=${encodeURIComponent(query)}`
      : refs.length > 0
      ? `refs=${encodeURIComponent(refs.join(","))}`
      : "";

    if (!qs) {
      state.lookupBookings = [];
      state.lookupPayments = [];
      updateMyBookingsBadge();
      renderCustomerBookings();
      renderCustomerPayments();
      return;
    }

    try {
      const [bData, pData] = await Promise.all([
        api(`/api/bookings/lookup?${qs}`),
        api(`/api/payments/lookup?${qs}`),
      ]);
      state.lookupBookings = bData.bookings || [];
      state.lookupPayments = pData.payments || [];
      updateMyBookingsBadge();

      const emailHint =
        (state.lookupBookings[0] && state.lookupBookings[0].customer_email) ||
        localStorage.getItem(LAST_EMAIL_KEY) ||
        "";
      if (emailHint) {
        const nData = await api(`/api/notifications/lookup?email=${encodeURIComponent(emailHint)}`);
        state.lookupNotifications = nData.notifications || [];
      }

      renderCustomerBookings();
      renderCustomerPayments();
      renderCustomerNotifications();
    } catch (err) {
      console.error(err);
    }
  }

  function renderCustomerBookings() {
    const list = document.getElementById("customer-bookings-list");
    if (!list) return;
    const todayISO = getTodayManilaISO();

    const filtered =
      state.bookingsFilter === "upcoming"
        ? state.lookupBookings.filter(
            (b) =>
              b.booking_date >= todayISO &&
              b.booking_status === "Pending" &&
              (Boolean(state.publicQuery) || state.publicModeFilter === "all" || b.booking_type === state.publicModeFilter)
          )
        : state.lookupBookings.filter(
            (b) =>
              (Boolean(state.publicQuery) || isActiveScheduleStatus(b)) &&
              (Boolean(state.publicQuery) || state.publicModeFilter === "all" || b.booking_type === state.publicModeFilter)
          );

    if (filtered.length === 0) {
      list.innerHTML = "";
      list.classList.add("d-none");
      return;
    }
    list.classList.remove("d-none");

    list.innerHTML = filtered
      .map((b) => {
        const isActive = b.booking_status === "Pending" || b.booking_status === "Confirmed";
        const schedStr = `${format12h(b.start_time)} – ${format12h(b.end_time)} (${b.hours_count} hrs)`;
        const stBadge = bookingStatusDisplay(b.booking_status, b.payment_status);
        const typeBadgeHtml =
          b.booking_type === "open_play"
            ? `<span class="badge bg-info text-dark">Open Play${b.batch_name ? ` • ${esc(b.batch_name)}` : ""} (${b.player_count || 1}p)</span>`
            : bookingTypeBadge(b.booking_type, b.player_count);

        return `
        <div class="col-12">
          <div class="card border-0 shadow-sm mybookings-card">
            <div class="card-body p-3">
              <div class="d-flex justify-content-between align-items-start gap-2 mb-2">
                <div>
                  <div class="d-flex flex-wrap gap-1 align-items-center mb-1">
                    <span class="mono fw-bold text-court-blue">${esc(b.booking_reference)}</span>
                    ${typeBadgeHtml}
                    <span class="badge ${stBadge.cls}">${esc(stBadge.text)}</span>
                  </div>
                  <div class="fw-bold text-court-blue">${esc(b.court_name)}</div>
                  <div class="small text-muted">${mmddyyyy(b.booking_date)} &bull; <span class="mono fw-semibold">${esc(schedStr)}</span></div>
                </div>
                <div class="text-end">
                  <div class="fw-800 text-pickle-green">${php(b.total_amount)}</div>
                  <div class="small text-muted">${esc(b.payment_method || "")}</div>
                </div>
              </div>
              <div class="d-flex flex-wrap gap-2 pt-2 border-top">
                <button class="btn btn-sm btn-pickle rounded-pill px-3" data-action="view-pass" data-booking-id="${b.id}">
                  <i class="bi bi-qr-code me-1"></i>${b.payment_status === "Paid" ? "Receipt & Pass" : "Pass & Pay"}
                </button>
                ${
                  isActive
                    ? `<button class="btn btn-sm btn-outline-secondary rounded-pill px-3" data-action="open-reschedule" data-booking-id="${b.id}">Reschedule</button>
                       <button class="btn btn-sm btn-outline-danger rounded-pill px-3" data-action="cancel-my-booking" data-booking-id="${b.id}">Cancel</button>`
                    : ""
                }
              </div>
            </div>
          </div>
        </div>`;
      })
      .join("");
  }

  function renderCustomerPayments() {
    const tbody = document.getElementById("customer-payments-tbody");
    if (!tbody) return;
    tbody.innerHTML = state.lookupPayments
      .map(
        (p) => `
      <tr>
        <td class="mono fw-bold small">${esc(p.reference_number)}</td>
        <td class="small">${esc(p.booking_reference)} (${mmddyyyy(p.booking_date)})</td>
        <td class="small">${esc(p.payment_method)}</td>
        <td class="fw-bold small">${php(p.amount)}</td>
        <td><span class="badge text-bg-info">${esc(p.payment_status)}</span></td>
        <td class="text-end">
          <button class="btn btn-sm btn-outline-primary" data-action="open-payment-receipt" data-payment-id="${p.id}">
            ${p.payment_status === "Paid" ? "Electronic Receipt" : "Pay / Upload Proof"}
          </button>
        </td>
      </tr>
    `
      )
      .join("");
  }

  function renderCustomerNotifications() {
    const list = document.getElementById("customer-notifications-list");
    if (!list) return;
    if (state.lookupNotifications.length === 0) {
      list.innerHTML = `<li class="list-group-item text-center text-muted py-4 small">No notifications for this email yet.</li>`;
      return;
    }
    list.innerHTML = state.lookupNotifications
      .map(
        (n) => `
      <li class="list-group-item ${n.is_read ? "" : "bg-light"}">
        <div class="fw-bold small">${esc(n.title)} <span class="badge bg-secondary-subtle text-dark ms-1">${esc(n.channel)}</span></div>
        <div class="small text-muted">${esc(n.message)}</div>
      </li>
    `
      )
      .join("");
  }

  // ==================== ADMIN PORTAL & TIME AVAILABILITY MANAGER ====================
  function populateScheduleDropdowns() {
    const hourOpts = [];
    for (let h = 4; h <= 26; h += 1) {
      const hhmm = `${String(h).padStart(2, "0")}:00`;
      hourOpts.push(`<option value="${hhmm}">${format12h(hhmm)}</option>`);
    }
    document.getElementById("sched-open-time").innerHTML = hourOpts.join("");
    document.getElementById("sched-close-time").innerHTML = hourOpts.join("");

    const breakOpts = `<option value="">None (No Break)</option>${hourOpts.join("")}`;
    document.getElementById("sched-break-start").innerHTML = breakOpts;
    document.getElementById("sched-break-end").innerHTML = breakOpts;

    const halfHourOpts = [];
    for (let m = 4 * 60; m <= 26 * 60; m += 30) {
      const hhmm = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
      halfHourOpts.push(`<option value="${hhmm}">${format12h(hhmm)}</option>`);
    }
    const batchStartEl = document.getElementById("batch-start-time");
    const batchEndEl = document.getElementById("batch-end-time");
    if (batchStartEl && batchEndEl) {
      batchStartEl.innerHTML = halfHourOpts.slice(0, -1).join("");
      batchEndEl.innerHTML = halfHourOpts.slice(1).join("");
      batchStartEl.value = "17:00";
      batchEndEl.value = "21:00";
    }
    const editBatchStartEl = document.getElementById("edit-batch-start-time");
    const editBatchEndEl = document.getElementById("edit-batch-end-time");
    if (editBatchStartEl && editBatchEndEl) {
      editBatchStartEl.innerHTML = halfHourOpts.slice(0, -1).join("");
      editBatchEndEl.innerHTML = halfHourOpts.slice(1).join("");
    }
  }

  function renderScheduleHoursMatrix() {
    const openMin = toMins(document.getElementById("sched-open-time").value || "04:00");
    const closeMin = toMins(document.getElementById("sched-close-time").value || "26:00");
    const brkStart = document.getElementById("sched-break-start").value;
    const brkEnd = document.getElementById("sched-break-end").value;
    const bStartMin = brkStart ? toMins(brkStart) : null;
    const bEndMin = brkEnd ? toMins(brkEnd) : null;

    const matrix = document.getElementById("sched-hours-matrix");
    const buttons = [];
    for (let m = openMin; m < closeMin; m += 60) {
      const hhmm = `${String(Math.floor(m / 60)).padStart(2, "0")}:00`;
      const isBreak = bStartMin !== null && bEndMin !== null && m >= bStartMin && m < bEndMin;
      const isClosed = isBreak || state.adminClosedHoursSet.has(hhmm);

      buttons.push(`
        <button
          type="button"
          class="cal-slot ${isClosed ? "slot-closed" : ""}"
          data-sched-toggle-hour="${hhmm}"
          ${isBreak ? 'title="Closed inside midday break window"' : ""}
        >
          <span class="slot-time-mono">${format12h(hhmm)}</span>
          <span>${isClosed ? "Close" : "Open"}</span>
        </button>
      `);
    }
    matrix.innerHTML = buttons.join("");
  }

  function loadSelectedCourtScheduleIntoForm() {
    const courtId = Number(document.getElementById("sched-court-select").value);
    const dayVal = document.getElementById("sched-day-select").value;
    const court = state.adminCourtsCache.find((c) => Number(c.id) === courtId);
    if (!court || !court.schedules || court.schedules.length === 0) return;

    const dow = dayVal === "all" ? 0 : Number(dayVal);
    const sched = court.schedules.find((s) => Number(s.day_of_week) === dow) || court.schedules[0];

    document.getElementById("sched-open-time").value = sched.open_time || "04:00";
    document.getElementById("sched-close-time").value = sched.close_time || "26:00";
    document.getElementById("sched-break-start").value = sched.break_start || "";
    document.getElementById("sched-break-end").value = sched.break_end || "";
    document.getElementById("sched-is-open").value = String(Boolean(sched.is_open));

    state.adminClosedHoursSet = new Set(
      String(sched.closed_hours || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    );
    renderScheduleHoursMatrix();
  }

  const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

  function formatBatchScheduleLabel(b) {
    if (b.specific_date) return mmddyyyy(b.specific_date);
    if (b.day_of_week !== null && b.day_of_week !== undefined && b.day_of_week !== "") {
      return DAY_NAMES[Number(b.day_of_week)] || "Weekly";
    }
    return "Every Day";
  }

  function renderAdminBatches(batches) {
    const tbody = document.getElementById("adm-batches-tbody");
    if (!tbody) return;
    if (!batches || batches.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="text-center text-muted py-3">No Open Play batches configured yet. Add one above!</td></tr>`;
      return;
    }
    tbody.innerHTML = batches
      .map(
        (b) => `
      <tr>
        <td>
          <div class="fw-bold text-court-blue">${esc(b.batch_name)}</div>
          <div class="text-muted" style="font-size:0.72rem;">${esc(b.skill_level || "All Levels")}</div>
        </td>
        <td><span class="badge bg-primary-subtle text-court-blue">${esc(b.court_code)}</span> ${esc(b.court_name)}</td>
        <td>${esc(formatBatchScheduleLabel(b))}</td>
        <td class="mono fw-semibold">${esc(b.label12h)} – ${esc(b.endLabel12h)}</td>
        <td class="fw-bold text-pickle-green">${php(b.price_per_person)}/p</td>
        <td>${b.max_players}</td>
        <td><span class="badge ${b.is_active ? "text-bg-success" : "text-bg-secondary"}">${b.is_active ? "Active" : "Paused"}</span></td>
        <td class="text-end text-nowrap">
          <button type="button" class="btn btn-sm btn-outline-primary" data-adm-edit-batch="${b.id}">Edit</button>
          <button type="button" class="btn btn-sm btn-outline-warning" data-adm-toggle-batch="${b.id}" data-active="${!b.is_active}">${b.is_active ? "Pause" : "Activate"}</button>
          <button type="button" class="btn btn-sm btn-outline-danger" data-adm-del-batch="${b.id}">Delete</button>
        </td>
      </tr>
    `
      )
      .join("");
  }

  function resetAdminBatchForm() {
    const form = document.getElementById("adm-batch-form");
    if (!form) return;
    form.reset();
    document.getElementById("batch-id").value = "";
    document.getElementById("batch-day-select").value = "all";
    document.getElementById("batch-specific-date-wrap").classList.add("d-none");
    document.getElementById("batch-start-time").value = "17:00";
    document.getElementById("batch-end-time").value = "21:00";
    document.getElementById("batch-price").value = "100";
    document.getElementById("batch-max-players").value = "16";
    document.getElementById("batch-skill-level").value = "All Levels";
    document.getElementById("btn-batch-cancel-edit").classList.add("d-none");
    document.getElementById("btn-batch-submit").innerHTML = `<i class="bi bi-plus-circle me-1"></i> Save Batch`;
  }

  function populateAdminCourtSelectors(courts) {
    if (!courts || courts.length === 0) return;
    const courtOptionsHtml = courts
      .map((c) => `<option value="${c.id}">${esc(c.court_code)} — ${esc(c.name)}</option>`)
      .join("");

    ["sched-court-select", "batch-court-id", "edit-batch-court-id", "blk-court"].forEach((id) => {
      const sel = document.getElementById(id);
      if (!sel) return;
      const prev = sel.value;
      sel.innerHTML = courtOptionsHtml;
      if (prev && courts.some((c) => String(c.id) === prev)) {
        sel.value = prev;
      } else {
        sel.value = String(courts[0].id);
      }
    });
  }

  async function loadAdminPortal() {
    if (!state.user || (state.user.role !== "admin" && state.user.role !== "manager")) return;
    try {
      const settled = await Promise.allSettled([
        api("/api/admin/overview"),
        api(`/api/admin/bookings?search=${encodeURIComponent(document.getElementById("adm-booking-search").value)}&status=${document.getElementById("adm-booking-status").value}`),
        api("/api/admin/payments"),
        api("/api/courts?includeInactive=true"),
        api("/api/admin/open-play-batches"),
        api("/api/admin/pricing-rules"),
        api("/api/admin/blocked-schedules"),
        api("/api/admin/customers"),
        api("/api/admin/reports"),
        api("/api/admin/audit-logs"),
      ]);

      const val = (idx, fallback) => (settled[idx].status === "fulfilled" ? settled[idx].value : fallback);
      const ov = val(0, null);
      const bks = val(1, { bookings: [] });
      const pays = val(2, { payments: [] });
      const crts = val(3, { courts: state.calendars.map((c) => c.court) });
      const batchesRes = val(4, { batches: [] });
      const rules = val(5, { pricingRules: [] });
      const blks = val(6, { blockedSchedules: [] });
      const custs = val(7, { customers: [] });
      const reps = val(8, null);
      const logs = val(9, { auditLogs: [] });

      if (ov?.metrics) {
        const m = ov.metrics;
        const dateEl = document.getElementById("adm-overview-date-label");
        if (dateEl && ov.todayDate) dateEl.textContent = `(${mmddyyyy(ov.todayDate)})`;
        document.getElementById("kpi-total-bookings").textContent = m.todayBookings ?? 0;
        document.getElementById("kpi-today-bookings").textContent = m.todayConfirmed ?? 0;
        document.getElementById("kpi-revenue").textContent = php(m.todayRevenue ?? 0);
        document.getElementById("kpi-pending-payments").textContent = m.todayPendingPayments ?? 0;
        document.getElementById("kpi-active-courts").textContent = m.availableCourts ?? 0;
        document.getElementById("kpi-cancelled").textContent = m.todayCancelled ?? 0;
      }

      state.adminCourtsCache = crts.courts || [];
      state.adminBatchesCache = batchesRes.batches || [];
      const searchStr = document.getElementById("adm-booking-search")?.value?.trim() || "";
      const statusStr = document.getElementById("adm-booking-status")?.value || "all";
      if (!searchStr && (statusStr === "all" || statusStr === "Confirmed")) {
        state.adminConfirmedRentalsCache = (bks.bookings || []).filter(
          (b) => b.booking_type === "court_rental" && b.booking_status === "Confirmed"
        );
        checkCourtRentalTimesUp();
      } else {
        refreshConfirmedRentalsForAlarm();
      }
      renderAdminBookings(bks.bookings || []);
      renderAdminPayments(pays.payments || []);
      renderAdminCourts(state.adminCourtsCache);
      renderAdminBatches(state.adminBatchesCache);
      renderAdminPricingAndBlocks(rules.pricingRules || [], blks.blockedSchedules || [], state.adminCourtsCache);
      renderAdminCustomers(custs.customers || []);
      if (reps) renderAdminReports(reps);
      renderAdminAudit(logs.auditLogs || []);

      populateAdminCourtSelectors(state.adminCourtsCache);
      loadSelectedCourtScheduleIntoForm();
    } catch (err) {
      console.error("Admin load error:", err);
    }
  }

  function renderAdminBookings(bookings) {
    document.getElementById("adm-bookings-tbody").innerHTML = bookings
      .map((b) => {
        const sched = `${format12h(b.start_time)}–${format12h(b.end_time)} (${b.hours_count}h)`;
        return `
      <tr>
        <td class="mono fw-bold">${esc(b.booking_reference)}<div>${bookingTypeBadge(b.booking_type, b.player_count)}</div></td>
        <td>
          <strong>${esc(b.customer_name)}</strong> • ${esc(b.customer_contact)}
          <div class="text-muted" style="font-size:0.72rem">${esc(b.customer_address)} • ${esc(b.customer_email)}</div>
        </td>
        <td>${esc(b.court_code)} • ${mmddyyyy(b.booking_date)} <span class="mono">${esc(sched)}</span></td>
        <td class="fw-bold">${php(b.total_amount)}</td>
        <td><span class="badge ${b.booking_status === "Confirmed" ? "text-bg-success" : "text-bg-primary"}">${esc(b.booking_status === "Confirmed" ? "Booked" : b.booking_status)}</span> <span class="badge text-bg-secondary">${esc(b.payment_status || "")}</span></td>
        <td class="text-end text-nowrap">
          <button class="btn btn-sm btn-outline-success" data-adm-booking-status="Confirmed" data-id="${b.id}">Approve</button>
          ${b.booking_status === "Confirmed" ? `<button class="btn btn-sm btn-outline-primary" data-adm-booking-status="Completed" data-id="${b.id}">Complete</button>` : ""}
          <button class="btn btn-sm btn-outline-warning" data-adm-booking-status="Rejected" data-id="${b.id}">Reject</button>
          <button class="btn btn-sm btn-outline-danger" data-adm-booking-status="Cancelled" data-id="${b.id}">Cancel</button>
        </td>
      </tr>
    `;
      })
      .join("");
  }

  function renderAdminPayments(payments) {
    document.getElementById("adm-payments-tbody").innerHTML = payments
      .map((p) => {
        const hasProof = Boolean(p.proofs && p.proofs.length > 0);
        return `
      <tr>
        <td class="mono fw-bold">${esc(p.reference_number)}</td>
        <td>${esc(p.booking_reference)}<div class="text-muted" style="font-size:0.72rem">${esc(p.payer_name)} (${esc(p.payer_contact)})</div></td>
        <td>${esc(p.payment_method)}</td>
        <td class="fw-bold">${php(p.amount)}</td>
        <td><span class="badge text-bg-info">${esc(p.payment_status)}</span></td>
        <td>${
          hasProof
            ? `<a href="/api/payments/proof-file/${encodeURIComponent(p.proofs[0].file_name)}" target="_blank" class="btn btn-sm btn-link p-0">View Proof Image</a>`
            : `<span class="text-muted">${esc(p.gateway_transaction_id || "No proof image")}</span>`
        }</td>
        <td class="text-end text-nowrap">
          <button
            class="btn btn-sm btn-success"
            data-adm-pay="Paid"
            data-id="${p.id}"
            ${!hasProof && p.payment_status !== "Paid" ? 'disabled title="Requires customer proof of payment image first"' : ""}
          >Verify Paid (Mark Booked)</button>
          <button class="btn btn-sm btn-outline-primary" data-adm-cash="${p.id}">Cash Paid</button>
          <button class="btn btn-sm btn-outline-danger" data-adm-pay="Rejected" data-id="${p.id}">Reject</button>
          <button class="btn btn-sm btn-outline-secondary" data-adm-pay="Refunded" data-id="${p.id}">Refund</button>
        </td>
      </tr>
    `;
      })
      .join("");
  }

  function renderAdminCourts(courts) {
    document.getElementById("adm-courts-tbody").innerHTML = courts
      .map(
        (c) => `
      <tr>
        <td class="mono fw-bold">${esc(c.court_code)}</td>
        <td class="fw-semibold">${esc(c.name)}</td>
        <td>${esc(c.environment)} / ${esc(c.surface)}</td>
        <td class="fw-bold">${php(c.hourly_rate)}/hr<div class="text-muted fw-normal" style="font-size:0.72rem;">Open Play: ${php(c.open_play_rate)}/p/hr</div></td>
        <td><span class="badge ${c.is_active ? "text-bg-success" : "text-bg-secondary"}">${c.is_active ? "Enabled" : "Disabled"}</span></td>
        <td class="text-end text-nowrap">
          <button class="btn btn-sm btn-outline-primary" data-adm-edit-court="${c.id}">Edit</button>
          <button class="btn btn-sm btn-outline-warning" data-adm-toggle-court="${c.id}" data-active="${!c.is_active}">${c.is_active ? "Disable" : "Enable"}</button>
          <button class="btn btn-sm btn-outline-danger" data-adm-del-court="${c.id}">Delete</button>
        </td>
      </tr>
    `
      )
      .join("");
  }

  function renderAdminPricingAndBlocks(rules, blocks, courts) {
    document.getElementById("adm-pricing-list").innerHTML = rules
      .map(
        (r) => `
      <li class="list-group-item d-flex justify-content-between align-items-center">
        <span><strong>${esc(r.rule_name)}</strong> (${esc(r.rule_type)}) — x${r.multiplier} ${r.specific_date ? mmddyyyy(r.specific_date) : ""}</span>
        <button class="btn btn-sm btn-outline-danger" data-del-rule="${r.id}"><i class="bi bi-trash"></i></button>
      </li>
    `
      )
      .join("");

    document.getElementById("blk-court").innerHTML = courts
      .map((c) => `<option value="${c.id}">${esc(c.court_code)} — ${esc(c.name)}</option>`)
      .join("");

    document.getElementById("adm-blocks-list").innerHTML = blocks
      .map(
        (b) => `
      <li class="list-group-item d-flex justify-content-between align-items-center">
        <span><strong>${esc(b.court_code)}</strong> ${mmddyyyy(b.block_date)} ${format12h(b.start_time)}–${format12h(b.end_time)} (${esc(b.reason)})</span>
        <button class="btn btn-sm btn-outline-danger" data-del-block="${b.id}">Unblock</button>
      </li>
    `
      )
      .join("");
  }

  function renderAdminCustomers(customers) {
    document.getElementById("adm-customers-tbody").innerHTML = customers
      .map(
        (c) => `
      <tr>
        <td class="fw-semibold">${esc(c.customer_name)}</td>
        <td>${esc(c.customer_address)}</td>
        <td class="mono">${esc(c.customer_contact)}</td>
        <td>${esc(c.customer_email)}</td>
        <td>${c.booking_count} / ${php(c.total_spent)}</td>
        <td>${mmddyyyy(c.last_booking_date)}</td>
      </tr>
    `
      )
      .join("");
  }

  function renderAdminReports(rep) {
    document.getElementById("rep-daily").textContent = php(rep.revenue.daily);
    document.getElementById("rep-weekly").textContent = php(rep.revenue.weekly);
    document.getElementById("rep-monthly").textContent = php(rep.revenue.monthly);
    document.getElementById("rep-annual").textContent = php(rep.revenue.annual);

    const bp = rep.bookingsByPeriod || {};
    document.getElementById("rep-bookings-daily").textContent = bp.daily ?? 0;
    document.getElementById("rep-bookings-weekly").textContent = bp.weekly ?? 0;
    document.getElementById("rep-bookings-monthly").textContent = bp.monthly ?? 0;
    document.getElementById("rep-bookings-annual").textContent = bp.annual ?? 0;

    document.getElementById("rep-utilization-list").innerHTML = (rep.courtUtilization || [])
      .map(
        (u) => `
      <div>
        <div class="d-flex justify-content-between small fw-semibold">
          <span>${esc(u.courtName)}</span>
          <span>${u.bookedHours} hrs (${u.utilizationPct}%)</span>
        </div>
        <div class="progress" style="height: 8px;"><div class="progress-bar bg-pickle-green" style="width:${u.utilizationPct}%"></div></div>
      </div>
    `
      )
      .join("");

    const bStats = Object.entries(rep.bookingStatistics || {})
      .map(([k, v]) => `<span class="badge text-bg-light border me-1 mb-1">${esc(k)}: <strong>${v}</strong></span>`)
      .join("");
    const pStats = Object.entries(rep.paymentByMethod || {})
      .map(([k, v]) => `<div class="d-flex justify-content-between border-bottom py-1"><span>${esc(k)}</span><strong>${php(v)}</strong></div>`)
      .join("");
    document.getElementById("rep-stats-breakdown").innerHTML = `<div class="mb-3">${bStats}</div>${pStats || '<div class="text-muted">No paid transactions yet.</div>'}`;
  }

  function renderAdminAudit(logs) {
    document.getElementById("adm-audit-list").innerHTML = logs
      .map(
        (l) => `
      <li class="list-group-item d-flex justify-content-between gap-2">
        <div><span class="badge text-bg-dark me-1">${esc(l.action)}</span> ${esc(l.details)}</div>
        <span class="text-muted text-nowrap">${esc(l.full_name || "Guest / System")}</span>
      </li>
    `
      )
      .join("");
  }

  // ==================== EVENT LISTENERS ====================
  function bindEvents() {
    populateScheduleDropdowns();

    const dateInput = document.getElementById("calendar-date-input");
    dateInput.min = state.dateISO;
    dateInput.value = state.dateISO;
    document.getElementById("blk-date").value = state.dateISO;

    dateInput.addEventListener("change", (e) => {
      if (!e.target.value) return;
      state.dateISO = e.target.value;
      state.selectedSlot = null;
      loadCalendar();
    });

    document.getElementById("date-strip-container").addEventListener("click", (e) => {
      const card = e.target.closest("[data-date-card]");
      if (!card) return;
      state.dateISO = card.dataset.dateCard;
      dateInput.value = state.dateISO;
      state.selectedSlot = null;
      loadCalendar();
    });

    document.querySelectorAll("[data-mode-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextMode = btn.dataset.modeToggle;
        const modeChanged = state.bookingType !== nextMode;
        const onBookTab = document.getElementById("tab-book")?.classList.contains("active");

        if (modeChanged) {
          state.bookingType = nextMode;
          if (state.selectedSlot?.batchId || state.bookingType === "open_play") {
            state.selectedSlot = null;
          }
        }

        if (!onBookTab) {
          switchMainTab("tab-book", { bookingType: nextMode });
        } else if (modeChanged) {
          pushViewHistory("tab-book", nextMode);
        }

        syncModeUI();
        if (state.selectedSlot && modeChanged) {
          refreshSelectionQuote();
        } else {
          renderCalendar();
          updateFloatingBookingBar();
        }
      });
    });

    document.getElementById("calendar-booking-type").addEventListener("change", (e) => {
      state.bookingType = e.target.value;
      syncModeUI();
      if (state.selectedSlot) {
        refreshSelectionQuote();
      } else {
        renderCalendar();
        updateFloatingBookingBar();
      }
    });

    document.getElementById("calendar-env-select").addEventListener("change", (e) => {
      state.envFilter = e.target.value;
      renderCalendar();
    });

    const triggerManualRefresh = async () => {
      const btn = document.getElementById("btn-refresh-calendar");
      const mBtn = document.getElementById("btn-mobile-refresh");
      btn?.classList.add("is-spinning");
      mBtn?.classList.add("is-spinning");
      try {
        await Promise.all([
          loadAnnouncements(),
          loadCalendar(),
          loadPublicBookedSchedule(),
          loadGuestLookup(),
          state.user ? loadAdminPortal() : Promise.resolve(),
        ]);
        toast("Schedule & reservations refreshed.", "info");
      } finally {
        setTimeout(() => {
          btn?.classList.remove("is-spinning");
          mBtn?.classList.remove("is-spinning");
        }, 350);
      }
    };
    document.getElementById("btn-refresh-calendar")?.addEventListener("click", triggerManualRefresh);
    document.getElementById("btn-mobile-refresh")?.addEventListener("click", triggerManualRefresh);
    document.getElementById("btn-view-time-availability")?.addEventListener("click", openTimeAvailabilityOverview);
    document.getElementById("booking-payment-method").addEventListener("change", updatePaymentHint);

    document.querySelectorAll("[data-lang]").forEach((btn) => {
      btn.addEventListener("click", () => applyLanguage(btn.dataset.lang));
    });
    document.getElementById("btn-mobile-lang")?.addEventListener("click", () => {
      applyLanguage(state.lang === "en" ? "fil" : "en");
    });

    document.getElementById("courts-calendar-container").addEventListener("click", async (e) => {
      const batchBtn = e.target.closest('button[data-action="join-openplay-batch"]');
      if (batchBtn) {
        const courtId = Number(batchBtn.dataset.courtId);
        const batchId = Number(batchBtn.dataset.batchId);
        const courtCal = state.calendars.find((c) => Number(c.court.id) === courtId);
        const batch = (courtCal?.openPlayBatches || []).find((b) => Number(b.id) === batchId);
        if (!courtCal || !batch || batch.status !== "open") return;

        document.getElementById("sel-player-count").value = "1";
        state.selectedSlot = {
          batchId: batch.id,
          batchName: batch.batchName,
          pricePerPerson: batch.pricePerPerson,
          courtId: courtCal.court.id,
          courtName: courtCal.court.name,
          startTime: batch.startTime,
          endTime: batch.endTime,
          hoursCount: batch.hoursCount,
          totalAmount: Number(batch.pricePerPerson),
          playerCount: 1,
        };
        await refreshSelectionQuote();
        bookingModal.show();
        return;
      }

      const btn = e.target.closest('button[data-action="pick-hour-cell"]');
      if (!btn) return;
      const courtId = Number(btn.dataset.courtId);
      const courtName = btn.dataset.courtName;
      const clickedStart = btn.dataset.start;
      const clickedEnd = btn.dataset.end;
      const courtCal = state.calendars.find((c) => Number(c.court.id) === courtId);

      // Tapping an already-selected hour opens the Reservation Calculator popup immediately
      if (
        state.selectedSlot &&
        Number(state.selectedSlot.courtId) === courtId &&
        clickedStart >= state.selectedSlot.startTime &&
        clickedStart < state.selectedSlot.endTime
      ) {
        bookingModal.show();
        return;
      }

      // Tapping the next consecutive hour extends the active session seamlessly
      if (
        state.selectedSlot &&
        Number(state.selectedSlot.courtId) === courtId &&
        clickedStart === state.selectedSlot.endTime &&
        clickedEnd
      ) {
        const validEnds = getContiguousEndOptions(courtCal, state.selectedSlot.startTime, state.bookingType);
        if (validEnds.includes(clickedEnd)) {
          state.selectedSlot.endTime = clickedEnd;
          await refreshSelectionQuote();
          return;
        }
      }

      state.selectedSlot = {
        courtId,
        courtName,
        startTime: clickedStart,
        endTime: clickedEnd || null,
        hoursCount: 0,
        totalAmount: 0,
        playerCount: Number(document.getElementById("sel-player-count").value || 1),
      };
      await refreshSelectionQuote();
    });

    document.getElementById("btn-float-proceed").addEventListener("click", () => {
      if (state.selectedSlot) bookingModal.show();
    });

    document.getElementById("btn-float-clear").addEventListener("click", () => {
      clearGuestBookingDraft(false);
    });

    document.getElementById("sel-time-start").addEventListener("change", (e) => {
      if (!state.selectedSlot) return;
      state.selectedSlot.startTime = e.target.value;
      state.selectedSlot.endTime = null;
      refreshSelectionQuote();
    });

    document.getElementById("sel-time-end").addEventListener("change", (e) => {
      if (!state.selectedSlot) return;
      state.selectedSlot.endTime = e.target.value;
      refreshSelectionQuote();
    });

    document.getElementById("sel-player-count").addEventListener("input", () => {
      if (state.selectedSlot && state.bookingType === "open_play") {
        refreshSelectionQuote();
      }
    });

    function clearGuestBookingDraft(showFeedback = false) {
      const bookingForm = document.getElementById("guest-booking-form");
      state.selectedSlot = null;
      bookingForm.classList.remove("was-validated");
      ["cust-name", "cust-address", "cust-contact", "cust-email", "booking-notes-input"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) {
          el.value = "";
          el.setCustomValidity("");
        }
      });
      const playerInput = document.getElementById("sel-player-count");
      if (playerInput) playerInput.value = "1";
      const batchBanner = document.getElementById("sel-batch-banner");
      if (batchBanner) batchBanner.classList.add("d-none");
      ["sel-time-start", "sel-time-end"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.disabled = false;
      });
      renderCalendar();
      renderSelectionSummary();
      updatePaymentHint();
      updateFloatingBookingBar();
      if (showFeedback) {
        toast("Booking cancelled. Unfinished details were cleared and not saved.", "info");
      }
    }

    document.getElementById("btn-cancel-booking").addEventListener("click", () => {
      clearGuestBookingDraft(true);
      bookingModal.hide();
    });

    bookingModalEl.addEventListener("show.bs.modal", () => {
      document.getElementById("floating-booking-bar")?.classList.add("d-none");
    });

    bookingModalEl.addEventListener("hidden.bs.modal", () => {
      if (pendingReceiptAfterHide) {
        const next = pendingReceiptAfterHide;
        pendingReceiptAfterHide = null;
        openBookingReceiptModal(next.booking, next.payment, next.gatewaySession);
        return;
      }
      if (state.selectedSlot) {
        clearGuestBookingDraft(false);
      }
    });

    // Direct Guest Reservation Submit
    const bookingForm = document.getElementById("guest-booking-form");
    bookingForm.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.tagName === "INPUT") {
        e.preventDefault();
      }
    });

    bookingForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const nameEl = document.getElementById("cust-name");
      const addrEl = document.getElementById("cust-address");
      const contactEl = document.getElementById("cust-contact");
      const emailEl = document.getElementById("cust-email");

      const nameVal = nameEl.value.trim();
      const addrVal = addrEl.value.trim();
      const contactClean = contactEl.value.replace(/[\s-]/g, "");
      const emailVal = emailEl.value.trim();

      nameEl.setCustomValidity(nameVal.length >= 2 ? "" : "Please enter your full name.");
      addrEl.setCustomValidity(addrVal.length >= 3 ? "" : "Please enter your complete address.");
      contactEl.setCustomValidity(
        PH_MOBILE_REGEX.test(contactClean) ? "" : "Enter a valid PH mobile number (e.g. 0917 555 1234 or +639175551234)."
      );
      emailEl.setCustomValidity(emailVal.includes("@") ? "" : "Please enter a valid email address.");

      if (!bookingForm.checkValidity()) {
        bookingForm.classList.add("was-validated");
        toast("Please finish all required details before submitting. Nothing was saved yet.", "warning");
        return;
      }
      if (!state.selectedSlot || !state.selectedSlot.startTime || !state.selectedSlot.endTime) {
        toast("Please select both Time Start and Time End first.", "warning");
        return;
      }

      try {
        const res = await api("/api/bookings", {
          method: "POST",
          body: JSON.stringify({
            customerName: nameVal,
            customerAddress: addrVal,
            customerContact: contactEl.value.trim(),
            customerEmail: emailVal,
            courtId: state.selectedSlot.courtId,
            bookingType: state.bookingType,
            batchId: state.selectedSlot.batchId || undefined,
            bookingDate: state.dateISO,
            startTime: state.selectedSlot.startTime,
            endTime: state.selectedSlot.endTime,
            playerCount:
              state.bookingType === "open_play"
                ? Number(document.getElementById("sel-player-count").value || 1)
                : 1,
            paymentMethod: document.getElementById("booking-payment-method").value,
            notes: document.getElementById("booking-notes-input").value.trim(),
          }),
        });

        saveRecentRef(res.booking.booking_reference, res.booking.customer_email);
        toast(`Reservation ${res.booking.booking_reference} submitted!`, "success");
        state.selectedSlot = null;
        bookingForm.classList.remove("was-validated");
        document.getElementById("booking-notes-input").value = "";
        renderSelectionSummary();
        updatePaymentHint();
        updateFloatingBookingBar();
        pendingReceiptAfterHide = {
          booking: res.booking,
          payment: res.payment,
          gatewaySession: res.gatewaySession,
        };
        bookingModal.hide();
        await Promise.all([loadCalendar(), loadGuestLookup(""), loadPublicBookedSchedule(), loadPublicOpenPlayRoster()]);
        if (state.user) await loadAdminPortal();
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.querySelectorAll('[data-action="go-home-book"]').forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.preventDefault();
        goToHomeBookTab();
      });
    });

    document.querySelectorAll('[data-action="go-intro-home"]').forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.preventDefault();
        goToIntroHomeTab();
      });
    });

    document.getElementById("nav-home-tab")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      goToIntroHomeTab();
    });
    document.getElementById("mobile-home-tab")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      goToIntroHomeTab();
    });

    document.querySelectorAll("[data-copy-target]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const targetEl = document.getElementById(btn.dataset.copyTarget);
        const text = targetEl?.textContent?.trim();
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          toast(`Copied: ${text}`, "info");
        } catch {
          toast("Copy not supported on this browser.", "warning");
        }
      });
    });

    document.getElementById("nav-dashboard-tab")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      goToMyBookingsPage();
    });
    document.getElementById("btn-home-reservations")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      goToMyBookingsPage();
    });
    document.getElementById("btn-hero-reservations")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      goToMyBookingsPage();
    });
    document.getElementById("mobile-dashboard-tab")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      goToMyBookingsPage();
    });

    document.getElementById("nav-admin-tab")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      switchMainTab("tab-admin");
      document.getElementById("floating-booking-bar")?.classList.add("d-none");
      loadAdminPortal();
    });
    document.getElementById("mobile-nav-admin-item")?.addEventListener("click", (ev) => {
      ev.preventDefault();
      switchMainTab("tab-admin");
      document.getElementById("floating-booking-bar")?.classList.add("d-none");
      loadAdminPortal();
    });

    // Guest Lookup Form & Upcoming / All Filter
    document.getElementById("lookup-query-input")?.addEventListener("input", (e) => {
      state.publicQuery = e.target.value.trim().toLowerCase();
      renderPublicBookedSchedule();
      if (!state.publicQuery) {
        loadGuestLookup("");
      }
    });
    document.getElementById("lookup-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const q = document.getElementById("lookup-query-input").value.trim();
      state.publicQuery = q.toLowerCase();
      renderPublicBookedSchedule();
      await loadGuestLookup();
      if (q && state.lookupBookings.length > 0 && state.bookingsFilter === "upcoming") {
        const todayISO = getTodayManilaISO();
        const hasUpcoming = state.lookupBookings.some(
          (b) => b.booking_date >= todayISO && b.booking_status === "Pending"
        );
        if (!hasUpcoming) {
          state.bookingsFilter = "all";
          document.querySelectorAll("[data-bookings-filter]").forEach((el) => {
            el.classList.toggle("active", el.dataset.bookingsFilter === "all");
          });
          renderCustomerBookings();
          renderPublicBookedSchedule();
        }
      }
    });
    document.querySelectorAll("[data-bookings-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.bookingsFilter = btn.dataset.bookingsFilter === "all" ? "all" : "upcoming";
        document.querySelectorAll("[data-bookings-filter]").forEach((el) => {
          el.classList.toggle("active", el.dataset.bookingsFilter === state.bookingsFilter);
        });
        renderCustomerBookings();
        renderPublicBookedSchedule();
      });
    });
    document.querySelectorAll("[data-public-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.publicModeFilter = btn.dataset.publicMode || "all";
        document.querySelectorAll("[data-public-mode]").forEach((el) => {
          el.classList.toggle("active", el.dataset.publicMode === state.publicModeFilter);
        });
        renderCustomerBookings();
        renderPublicBookedSchedule();
      });
    });
    document.getElementById("btn-lookup-recent")?.addEventListener("click", () => {
      document.getElementById("lookup-query-input").value = "";
      loadGuestLookup("");
    });
    document.getElementById("btn-refresh-public-op")?.addEventListener("click", loadPublicOpenPlayRoster);
    document.getElementById("public-openplay-tbody")?.addEventListener("click", async (e) => {
      const joinBtn = e.target.closest('button[data-action="join-openplay-slot"]');
      if (!joinBtn) return;

      state.bookingType = "open_play";
      state.dateISO = joinBtn.dataset.date;
      document.getElementById("calendar-booking-type").value = "open_play";
      document.getElementById("calendar-date-input").value = state.dateISO;
      goToHomeBookTab();
      await loadCalendar();
      const courtCal = state.calendars.find((c) => Number(c.court.id) === Number(joinBtn.dataset.courtId));
      const matchingBatch = (courtCal?.openPlayBatches || []).find(
        (b) => b.status === "open" && b.startTime <= joinBtn.dataset.start && b.endTime > joinBtn.dataset.start
      );
      if (courtCal && matchingBatch) {
        document.getElementById("sel-player-count").value = "1";
        state.selectedSlot = {
          batchId: matchingBatch.id,
          batchName: matchingBatch.batchName,
          pricePerPerson: matchingBatch.pricePerPerson,
          courtId: courtCal.court.id,
          courtName: courtCal.court.name,
          startTime: matchingBatch.startTime,
          endTime: matchingBatch.endTime,
          hoursCount: matchingBatch.hoursCount,
          totalAmount: Number(matchingBatch.pricePerPerson),
          playerCount: 1,
        };
        syncModeUI();
        await refreshSelectionQuote();
        if (state.selectedSlot) bookingModal.show();
        return;
      }
      const targetSlot = courtCal?.slots?.find((s) => s.start === joinBtn.dataset.start);
      if (courtCal && targetSlot && isSlotSelectableForMode(targetSlot, "open_play")) {
        state.selectedSlot = {
          courtId: courtCal.court.id,
          courtName: courtCal.court.name,
          startTime: targetSlot.start,
          endTime: null,
          hoursCount: 0,
          totalAmount: 0,
          playerCount: 1,
        };
        syncModeUI();
        await refreshSelectionQuote();
        if (state.selectedSlot) bookingModal.show();
      } else if (targetSlot?.status === "past") {
        toast(`That Open Play time (${format12h(targetSlot.start)}) has already passed — pick an upcoming Open slot.`, "warning");
      } else if (targetSlot?.status === "closed" || targetSlot?.status === "blocked") {
        toast(`That slot is ${targetSlot.status} — pick another Open slot.`, "warning");
      } else {
        toast("That Open Play session is already full (16/16) or unavailable — pick another Open slot.", "warning");
      }
    });

    // Staff Auth Modal & Account Dropdown (Desktop & Mobile)
    document.getElementById("btn-open-auth")?.addEventListener("click", () => authModal.show());
    document.getElementById("btn-mobile-open-auth")?.addEventListener("click", () => authModal.show());
    const openAdminFromMenu = () => {
      switchMainTab("tab-admin");
      document.getElementById("floating-booking-bar")?.classList.add("d-none");
      loadAdminPortal();
    };
    document.getElementById("btn-menu-admin-portal")?.addEventListener("click", openAdminFromMenu);
    document.getElementById("btn-mobile-menu-admin")?.addEventListener("click", openAdminFromMenu);

    // Admin / Management QR Scanner Helpers & Handlers
    function stopQrCamera() {
      if (qrScanRafId) {
        cancelAnimationFrame(qrScanRafId);
        qrScanRafId = null;
      }
      if (qrCameraStream) {
        qrCameraStream.getTracks().forEach((t) => t.stop());
        qrCameraStream = null;
      }
      const videoEl = document.getElementById("qr-video-preview");
      if (videoEl) {
        videoEl.srcObject = null;
        videoEl.classList.add("d-none");
      }
      document.getElementById("qr-reticle")?.classList.add("d-none");
      document.getElementById("qr-camera-placeholder")?.classList.remove("d-none");
      document.getElementById("btn-qr-start-cam")?.classList.remove("d-none");
      document.getElementById("btn-qr-stop-cam")?.classList.add("d-none");
    }

    function resetQrScannerPanel() {
      const input = document.getElementById("qr-scan-manual-input");
      if (input) input.value = "";
      const fileInput = document.getElementById("qr-scan-file-input");
      if (fileInput) fileInput.value = "";
      const resBox = document.getElementById("qr-scan-result");
      if (resBox) {
        resBox.className =
          "border rounded-4 p-3 h-100 bg-light d-flex flex-column justify-content-center align-items-center text-center";
        resBox.innerHTML = `
          <i class="bi bi-qr-code fs-1 text-muted mb-2"></i>
          <div class="fw-bold text-court-blue small mb-1">Ready to Confirm Schedule</div>
          <div class="text-muted small">Scan a customer's QR pass or enter their booking reference to verify schedule, payment proof, and check-in.</div>
        `;
      }
    }

    function renderQrScanResult(data) {
      const box = document.getElementById("qr-scan-result");
      if (!box) return;
      const b = data.booking;
      const proofs = data.proofs || [];
      const val = data.validation || {};
      const stBadge = bookingStatusDisplay(b.booking_status, b.payment_status);
      const sched = `${format12h(b.start_time)} – ${format12h(b.end_time)} (${b.hours_count} hr${Number(b.hours_count) === 1 ? "" : "s"})`;
      const isCancelledOrRejected = b.booking_status === "Cancelled" || b.booking_status === "Rejected";

      let bannerCls = "bg-success-subtle text-success border-success-subtle";
      let bannerText = "VERIFIED BOOKED SCHEDULE";
      if (b.booking_status === "Completed") {
        bannerCls = "bg-primary-subtle text-primary border-primary-subtle";
        bannerText = "CHECKED IN • COMPLETED";
      } else if (isCancelledOrRejected) {
        bannerCls = "bg-danger-subtle text-danger border-danger-subtle";
        bannerText = `${String(b.booking_status).toUpperCase()} RESERVATION`;
      } else if (b.booking_status === "Pending") {
        bannerCls = val.hasProof
          ? "bg-info-subtle text-info-emphasis border-info-subtle"
          : "bg-warning-subtle text-warning-emphasis border-warning-subtle";
        bannerText = val.hasProof ? "AWAITING VERIFICATION (PROOF READY)" : "PENDING PAYMENT";
      }

      const proofHtml =
        proofs.length > 0
          ? `<div class="d-flex align-items-center gap-2 p-2 bg-white border rounded-3 mb-2">
               <a href="/api/payments/proof-file/${encodeURIComponent(proofs[0].file_name)}" target="_blank" title="Open full proof image">
                 <img src="/api/payments/proof-file/${encodeURIComponent(proofs[0].file_name)}" alt="Proof" class="qr-proof-thumb" />
               </a>
               <div class="small">
                 <div class="fw-bold text-court-blue">Payment Proof Attached</div>
                 <a href="/api/payments/proof-file/${encodeURIComponent(proofs[0].file_name)}" target="_blank" class="small">View full image</a>
               </div>
             </div>`
          : "";

      let actionButtons = "";
      if (!isCancelledOrRejected) {
        if (b.booking_status === "Pending") {
          if (val.hasProof) {
            actionButtons += `<button type="button" class="btn btn-sm btn-pickle fw-bold flex-grow-1" data-qr-confirm="confirm_booked" data-booking-id="${b.id}">
              <i class="bi bi-check-circle me-1"></i>Confirm &amp; Mark Booked
            </button>`;
          }
          if (b.payment_status !== "Paid") {
            actionButtons += `<button type="button" class="btn btn-sm ${val.hasProof ? "btn-outline-success" : "btn-pickle fw-bold"} flex-grow-1" data-qr-confirm="confirm_cash" data-booking-id="${b.id}">
              <i class="bi bi-cash-coin me-1"></i>Confirm Cash Paid &amp; Book
            </button>`;
          }
        } else if (b.booking_status === "Confirmed") {
          actionButtons += `<button type="button" class="btn btn-sm btn-pickle fw-bold flex-grow-1" data-qr-confirm="check_in_complete" data-booking-id="${b.id}">
            <i class="bi bi-patch-check me-1"></i>Confirm Check-In (Complete)
          </button>`;
        }
      }

      box.className = "border rounded-4 p-3 h-100 bg-white d-flex flex-column justify-content-between text-start";
      box.innerHTML = `
        <div>
          <div class="border rounded-3 px-2 py-1 text-center fw-800 small mb-2 ${bannerCls}">${bannerText}</div>
          ${val.qrMismatch ? `<div class="alert alert-warning py-1 px-2 small mb-2"><i class="bi bi-exclamation-triangle me-1"></i>QR differs from updated schedule: ${esc(val.mismatchReason)}</div>` : ""}
          ${val.isPastDate ? `<div class="alert alert-danger py-1 px-2 small mb-2"><i class="bi bi-calendar-x me-1"></i>Warning: Reservation date (${mmddyyyy(b.booking_date)}) is in the past.</div>` : ""}
          <div class="d-flex justify-content-between align-items-start gap-2 mb-2">
            <div>
              <div class="mono fw-800 text-court-blue">${esc(b.booking_reference)}</div>
              <div class="d-flex flex-wrap gap-1 mt-1">
                ${b.booking_type === "open_play"
                  ? `<span class="badge bg-info text-dark">Open Play${b.batch_name ? ` • ${esc(b.batch_name)}` : ""} (${b.player_count}p)</span>`
                  : `<span class="badge bg-court-blue">Court Rental</span>`}
                <span class="badge ${stBadge.cls}">${esc(stBadge.text)}</span>
                ${val.isToday ? `<span class="badge text-bg-dark">TODAY</span>` : ""}
              </div>
            </div>
            <div class="text-end">
              <div class="fw-800 text-pickle-green">${php(b.total_amount)}</div>
              <div class="small text-muted">${esc(b.payment_method || "")}</div>
            </div>
          </div>

          <div class="small bg-light border rounded-3 p-2 mb-2">
            <div><strong>Player:</strong> ${esc(b.customer_name)} &bull; ${esc(b.customer_contact)}</div>
            <div><strong>Court:</strong> ${esc(b.court_name)} (${esc(b.court_code)})</div>
            <div><strong>Schedule:</strong> ${mmddyyyy(b.booking_date)} &bull; <span class="mono fw-bold text-court-blue">${esc(sched)}</span></div>
            ${b.receipt_number ? `<div><strong>Official Receipt:</strong> <span class="mono">${esc(b.receipt_number)}</span></div>` : ""}
          </div>
          ${proofHtml}
        </div>
        <div class="d-flex flex-wrap gap-2 pt-2 border-top">
          ${actionButtons}
          <button type="button" class="btn btn-sm btn-outline-secondary" id="btn-qr-scan-next">
            <i class="bi bi-arrow-repeat me-1"></i>Scan Next
          </button>
        </div>
      `;
    }

    async function lookupAdminQrPayload(rawPayload) {
      const payload = String(rawPayload || "").trim();
      if (!payload) return;
      const input = document.getElementById("qr-scan-manual-input");
      if (input) input.value = payload;
      const box = document.getElementById("qr-scan-result");
      if (box) {
        box.className = "border rounded-4 p-3 h-100 bg-light d-flex flex-column justify-content-center align-items-center text-center";
        box.innerHTML = `<div class="spinner-border spinner-border-sm text-pickle-green mb-2"></div><div class="small text-muted">Checking reservation...</div>`;
      }
      try {
        const data = await api("/api/admin/bookings/scan-qr", {
          method: "POST",
          body: JSON.stringify({ qrPayload: payload }),
        });
        renderQrScanResult(data);
        toast(`Loaded ${data.booking.booking_reference}`, "success");
      } catch (err) {
        if (box) {
          box.className = "border rounded-4 p-3 h-100 bg-light d-flex flex-column justify-content-center align-items-center text-center";
          box.innerHTML = `
            <i class="bi bi-x-circle fs-1 text-danger mb-2"></i>
            <div class="fw-bold text-danger small mb-1">QR Verification Failed</div>
            <div class="text-muted small mb-2">${esc(err.message)}</div>
            <button type="button" class="btn btn-sm btn-outline-secondary" id="btn-qr-scan-next">Try Again</button>
          `;
        }
        toast(err.message, "danger");
      }
    }

    async function decodeQrFromCanvas(canvas, ctx, attemptBoth = false) {
      if ("BarcodeDetector" in window) {
        try {
          const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
          const codes = await detector.detect(canvas);
          if (codes && codes.length > 0 && codes[0].rawValue) {
            return codes[0].rawValue;
          }
        } catch {
          // Fall back to jsQR
        }
      }
      if (typeof window.jsQR === "function") {
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const decoded = window.jsQR(imgData.data, canvas.width, canvas.height, {
          inversionAttempts: attemptBoth ? "attemptBoth" : "dontInvert",
        });
        if (decoded && decoded.data) return decoded.data;
      }
      return null;
    }

    async function startQrCamera() {
      const msgEl = document.getElementById("qr-camera-status-msg");
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        const txt = "Live camera requires HTTPS or localhost. Use 'Photo / Upload QR' below on mobile Wi-Fi.";
        if (msgEl) msgEl.textContent = txt;
        toast(txt, "warning");
        return;
      }
      stopQrCamera();
      try {
        qrCameraStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        const videoEl = document.getElementById("qr-video-preview");
        videoEl.srcObject = qrCameraStream;
        await videoEl.play();
        videoEl.classList.remove("d-none");
        document.getElementById("qr-reticle")?.classList.remove("d-none");
        document.getElementById("qr-camera-placeholder")?.classList.add("d-none");
        document.getElementById("btn-qr-start-cam")?.classList.add("d-none");
        document.getElementById("btn-qr-stop-cam")?.classList.remove("d-none");

        const canvas = document.getElementById("qr-decode-canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true });

        const tick = async (ts) => {
          if (!qrCameraStream) return;
          if (ts - qrLastScanTick >= 160 && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
            qrLastScanTick = ts;
            const scale = Math.min(1, 640 / videoEl.videoWidth);
            canvas.width = Math.round(videoEl.videoWidth * scale);
            canvas.height = Math.round(videoEl.videoHeight * scale);
            ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
            const found = await decodeQrFromCanvas(canvas, ctx, false);
            if (found) {
              stopQrCamera();
              await lookupAdminQrPayload(found);
              return;
            }
          }
          qrScanRafId = requestAnimationFrame(tick);
        };
        qrScanRafId = requestAnimationFrame(tick);
      } catch (err) {
        const txt = `Camera unavailable (${err.message}). Use 'Photo / Upload QR' or enter ref below.`;
        if (msgEl) msgEl.textContent = txt;
        toast(txt, "warning");
      }
    }

    const openQrScannerModal = () => {
      if (!state.user || (state.user.role !== "admin" && state.user.role !== "manager")) {
        toast("Please sign in with an Admin or Management account first.", "warning");
        return;
      }
      resetQrScannerPanel();
      qrScannerModal?.show();
    };

    document.getElementById("btn-open-qr-scanner")?.addEventListener("click", openQrScannerModal);
    document.getElementById("btn-menu-scan-qr")?.addEventListener("click", openQrScannerModal);
    document.getElementById("btn-mobile-menu-scan-qr")?.addEventListener("click", openQrScannerModal);

    qrScannerModalEl?.addEventListener("shown.bs.modal", () => {
      document.getElementById("qr-scan-manual-input")?.focus();
    });
    qrScannerModalEl?.addEventListener("hidden.bs.modal", stopQrCamera);

    document.getElementById("btn-qr-start-cam")?.addEventListener("click", startQrCamera);
    document.getElementById("btn-qr-stop-cam")?.addEventListener("click", stopQrCamera);

    document.getElementById("qr-scan-file-input")?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      stopQrCamera();
      const imgUrl = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = imgUrl;
        });
        const canvas = document.getElementById("qr-decode-canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        const maxSide = 1100;
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const found = await decodeQrFromCanvas(canvas, ctx, true);
        if (!found) {
          toast("No QR code detected in that image. Try zooming closer or typing the booking ref.", "warning");
          return;
        }
        await lookupAdminQrPayload(found);
      } catch {
        toast("Could not read QR image.", "danger");
      } finally {
        URL.revokeObjectURL(imgUrl);
        e.target.value = "";
      }
    });

    document.getElementById("qr-scan-manual-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      await lookupAdminQrPayload(document.getElementById("qr-scan-manual-input")?.value);
    });

    document.getElementById("qr-scan-result")?.addEventListener("click", async (e) => {
      if (e.target.closest("#btn-qr-scan-next")) {
        resetQrScannerPanel();
        document.getElementById("qr-scan-manual-input")?.focus();
        return;
      }
      const btn = e.target.closest("[data-qr-confirm]");
      if (!btn) return;
      const actionType = btn.dataset.qrConfirm;
      const bookingId = Number(btn.dataset.bookingId);
      const isCash = actionType === "confirm_cash";
      const mode = actionType === "check_in_complete" ? "check_in_complete" : "confirm_booked";
      btn.disabled = true;
      try {
        const res = await api(`/api/admin/bookings/${bookingId}/qr-confirm`, {
          method: "POST",
          body: JSON.stringify({ mode, cashPaid: isCash }),
        });
        toast(res.message, "success");
        await lookupAdminQrPayload(res.booking.booking_reference);
        await Promise.all([
          loadAdminPortal(),
          loadPublicBookedSchedule(),
          loadGuestLookup(),
          loadPublicOpenPlayRoster(),
          loadCalendar(),
        ]);
      } catch (err) {
        btn.disabled = false;
        toast(err.message, "danger");
      }
    });

    document.getElementById("btn-toggle-login-pw")?.addEventListener("click", () => {
      const pwEl = document.getElementById("login-password");
      const btnIcon = document.querySelector("#btn-toggle-login-pw i");
      if (!pwEl) return;
      const show = pwEl.type === "password";
      pwEl.type = show ? "text" : "password";
      if (btnIcon) btnIcon.className = show ? "bi bi-eye-slash" : "bi bi-eye";
    });

    authModalEl?.addEventListener("hidden.bs.modal", () => {
      const pwEl = document.getElementById("login-password");
      if (pwEl) {
        pwEl.value = "";
        pwEl.type = "password";
      }
      const btnIcon = document.querySelector("#btn-toggle-login-pw i");
      if (btnIcon) btnIcon.className = "bi bi-eye";
    });

    const openChangePwModal = () => {
      if (!state.user) return;
      document.getElementById("change-password-form")?.reset();
      const nameEl = document.getElementById("cp-full-name");
      const emailEl = document.getElementById("cp-email");
      const mobileEl = document.getElementById("cp-mobile");
      if (nameEl) nameEl.value = state.user.full_name || "";
      if (emailEl) emailEl.value = state.user.email || "";
      if (mobileEl) mobileEl.value = state.user.mobile_number || "";
      changePwModal?.show();
    };
    document.getElementById("btn-menu-change-pw")?.addEventListener("click", openChangePwModal);
    document.getElementById("btn-mobile-menu-change-pw")?.addEventListener("click", openChangePwModal);

    document.getElementById("change-password-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fullName = document.getElementById("cp-full-name").value.trim();
      const email = document.getElementById("cp-email").value.trim().toLowerCase();
      const mobileNumber = document.getElementById("cp-mobile").value.trim();
      const currentPassword = document.getElementById("cp-current-pw").value;
      const newPassword = document.getElementById("cp-new-pw").value;
      const confirmPassword = document.getElementById("cp-confirm-pw").value;
      const emailChanged = email !== String(state.user?.email || "").toLowerCase();

      if ((newPassword || emailChanged) && !currentPassword) {
        toast("Enter your current password to change your login email or password.", "warning");
        return;
      }
      if (newPassword) {
        if (newPassword.length < 8) {
          toast("New password must be at least 8 characters.", "warning");
          return;
        }
        if (newPassword !== confirmPassword) {
          toast("New password and confirmation do not match.", "warning");
          return;
        }
      }
      try {
        const res = await api("/api/auth/profile", {
          method: "PUT",
          body: JSON.stringify({
            fullName,
            email,
            mobileNumber,
            preferredLanguage: state.user.preferred_language || "en",
            currentPassword,
            newPassword,
          }),
        });
        state.user = res.user;
        updateAuthUI();
        changePwModal?.hide();
        toast(res.message || "Staff account settings updated!", "success");
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.getElementById("login-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const data = await api("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({
            email: document.getElementById("login-email").value,
            password: document.getElementById("login-password").value,
          }),
        });
        state.user = data.user;
        document.getElementById("login-password").value = "";
        authModal.hide();
        updateAuthUI();
        toast(`Signed in as ${data.user.full_name} (${data.user.role}).`, "success");
        await loadAdminPortal();
        switchMainTab("tab-admin");
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    const handleStaffLogout = async () => {
      await api("/api/auth/logout", { method: "POST" });
      state.user = null;
      state.adminConfirmedRentalsCache = [];
      stopTimesUpAlarmLoop();
      updateAuthUI();
      goToHomeBookTab();
      toast("Staff signed out.", "info");
    };
    document.getElementById("btn-logout")?.addEventListener("click", handleStaffLogout);
    document.getElementById("btn-mobile-logout")?.addEventListener("click", handleStaffLogout);

    document.getElementById("btn-enable-push")?.addEventListener("click", async () => {
      if (!("Notification" in window)) {
        toast("Browser push notifications are not supported here.", "warning");
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        toast("Notification permission was not granted.", "warning");
        return;
      }
      if ("serviceWorker" in navigator) {
        await navigator.serviceWorker.register("/firebase-messaging-sw.js");
      }
      toast("Browser push notifications enabled!", "success");
    });

    // Guest Booking Actions
    document.getElementById("customer-bookings-list").addEventListener("click", async (e) => {
      const passBtn = e.target.closest('button[data-action="view-pass"]');
      if (passBtn) {
        const b = state.lookupBookings.find((x) => Number(x.id) === Number(passBtn.dataset.bookingId));
        const p = state.lookupPayments.find((x) => Number(x.booking_id) === Number(b.id));
        if (b && p) openBookingReceiptModal(b, p);
        return;
      }

      const reschedBtn = e.target.closest('button[data-action="open-reschedule"]');
      if (reschedBtn) {
        const b = state.lookupBookings.find((x) => Number(x.id) === Number(reschedBtn.dataset.bookingId));
        if (!b) return;
        document.getElementById("resched-booking-id").value = b.id;
        document.getElementById("resched-booking-ref").value = b.booking_reference;
        document.getElementById("resched-verify-contact").value = b.customer_email;
        document.getElementById("resched-court").innerHTML = state.calendars
          .map((c) => `<option value="${c.court.id}" ${Number(c.court.id) === Number(b.court_id) ? "selected" : ""}>${esc(c.court.name)}</option>`)
          .join("");
        document.getElementById("resched-date").value = b.booking_date;
        document.getElementById("resched-time").value = b.start_time;
        document.getElementById("resched-end-time").value = b.end_time;
        rescheduleModal.show();
        return;
      }

      const cancelBtn = e.target.closest('button[data-action="cancel-my-booking"]');
      if (cancelBtn) {
        const b = state.lookupBookings.find((x) => Number(x.id) === Number(cancelBtn.dataset.bookingId));
        if (!b) return;
        try {
          const data = await api(`/api/bookings/${b.id}/cancel`, {
            method: "POST",
            body: JSON.stringify({
              reason: "Cancelled by customer",
              bookingReference: b.booking_reference,
              verifyContactOrEmail: b.customer_email,
            }),
          });
          toast(data.message, "warning");
          await Promise.all([loadGuestLookup(), loadPublicBookedSchedule(), loadPublicOpenPlayRoster(), loadCalendar()]);
        } catch (err) {
          toast(err.message, "danger");
        }
      }
    });

    document.getElementById("reschedule-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const id = document.getElementById("resched-booking-id").value;
        const data = await api(`/api/bookings/${id}/reschedule`, {
          method: "POST",
          body: JSON.stringify({
            courtId: Number(document.getElementById("resched-court").value),
            bookingDate: document.getElementById("resched-date").value,
            startTime: document.getElementById("resched-time").value,
            endTime: document.getElementById("resched-end-time").value,
            bookingReference: document.getElementById("resched-booking-ref").value,
            verifyContactOrEmail: document.getElementById("resched-verify-contact").value,
          }),
        });
        rescheduleModal.hide();
        toast(data.message, "success");
        await Promise.all([loadGuestLookup(), loadPublicBookedSchedule(), loadCalendar()]);
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.getElementById("customer-payments-tbody")?.addEventListener("click", (e) => {
      const btn = e.target.closest('button[data-action="open-payment-receipt"]');
      if (!btn) return;
      const p = state.lookupPayments.find((x) => Number(x.id) === Number(btn.dataset.paymentId));
      const b = state.lookupBookings.find((x) => Number(x.id) === Number(p?.booking_id));
      if (b && p) openBookingReceiptModal(b, p);
    });

    document.getElementById("btn-print-receipt").addEventListener("click", () => window.print());

    // Admin Time Availability Events
    document.getElementById("sched-court-select").addEventListener("change", loadSelectedCourtScheduleIntoForm);
    document.getElementById("sched-day-select").addEventListener("change", loadSelectedCourtScheduleIntoForm);
    ["sched-open-time", "sched-close-time", "sched-break-start", "sched-break-end"].forEach((id) => {
      document.getElementById(id).addEventListener("change", renderScheduleHoursMatrix);
    });

    document.getElementById("sched-hours-matrix").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-sched-toggle-hour]");
      if (!btn) return;
      const h = btn.dataset.schedToggleHour;
      if (state.adminClosedHoursSet.has(h)) state.adminClosedHoursSet.delete(h);
      else state.adminClosedHoursSet.add(h);
      renderScheduleHoursMatrix();
    });

    document.getElementById("adm-schedule-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const courtId = Number(document.getElementById("sched-court-select").value);
      try {
        const res = await api(`/api/admin/courts/${courtId}/schedule`, {
          method: "PUT",
          body: JSON.stringify({
            dayOfWeek: document.getElementById("sched-day-select").value,
            openTime: document.getElementById("sched-open-time").value,
            closeTime: document.getElementById("sched-close-time").value,
            breakStart: document.getElementById("sched-break-start").value || null,
            breakEnd: document.getElementById("sched-break-end").value || null,
            isOpen: document.getElementById("sched-is-open").value === "true",
            closedHours: Array.from(state.adminClosedHoursSet),
          }),
        });
        toast(res.message, "success");
        await loadAdminPortal();
        await loadCalendar();
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    // Admin Open Play Schedule & Batch Sessions Events
    document.getElementById("batch-day-select")?.addEventListener("change", (e) => {
      const wrap = document.getElementById("batch-specific-date-wrap");
      const dateEl = document.getElementById("batch-specific-date");
      const isDateMode = e.target.value === "date";
      wrap.classList.toggle("d-none", !isDateMode);
      dateEl.required = isDateMode;
      if (isDateMode && !dateEl.value) dateEl.value = state.dateISO;
    });

    document.getElementById("btn-batch-cancel-edit")?.addEventListener("click", resetAdminBatchForm);

    document.getElementById("adm-batch-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = document.getElementById("batch-id").value;
      const dayVal = document.getElementById("batch-day-select").value;
      const payload = {
        courtId: Number(document.getElementById("batch-court-id").value),
        batchName: document.getElementById("batch-name").value.trim(),
        dayOfWeek: dayVal === "date" ? null : dayVal,
        specificDate: dayVal === "date" ? document.getElementById("batch-specific-date").value : null,
        startTime: document.getElementById("batch-start-time").value,
        endTime: document.getElementById("batch-end-time").value,
        pricePerPerson: Number(document.getElementById("batch-price").value),
        maxPlayers: Number(document.getElementById("batch-max-players").value),
        skillLevel: document.getElementById("batch-skill-level").value,
      };
      try {
        const res = id
          ? await api(`/api/admin/open-play-batches/${id}`, { method: "PUT", body: JSON.stringify(payload) })
          : await api("/api/admin/open-play-batches", { method: "POST", body: JSON.stringify(payload) });
        resetAdminBatchForm();
        toast(res.message || "Open Play batch saved.", "success");
        await Promise.all([loadAdminPortal(), loadCalendar()]);
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.getElementById("edit-batch-day-select")?.addEventListener("change", (e) => {
      const wrap = document.getElementById("edit-batch-specific-date-wrap");
      const dateEl = document.getElementById("edit-batch-specific-date");
      const isDateMode = e.target.value === "date";
      wrap.classList.toggle("d-none", !isDateMode);
      dateEl.required = isDateMode;
      if (isDateMode && !dateEl.value) dateEl.value = state.dateISO;
    });

    document.getElementById("adm-edit-batch-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = document.getElementById("edit-batch-id").value;
      const dayVal = document.getElementById("edit-batch-day-select").value;
      const payload = {
        courtId: Number(document.getElementById("edit-batch-court-id").value),
        batchName: document.getElementById("edit-batch-name").value.trim(),
        dayOfWeek: dayVal === "date" ? null : dayVal,
        specificDate: dayVal === "date" ? document.getElementById("edit-batch-specific-date").value : null,
        startTime: document.getElementById("edit-batch-start-time").value,
        endTime: document.getElementById("edit-batch-end-time").value,
        pricePerPerson: Number(document.getElementById("edit-batch-price").value),
        maxPlayers: Number(document.getElementById("edit-batch-max-players").value),
        skillLevel: document.getElementById("edit-batch-skill-level").value,
      };
      try {
        const res = await api(`/api/admin/open-play-batches/${id}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        adminBatchModal.hide();
        toast(res.message || "Open Play batch updated.", "success");
        await Promise.all([loadAdminPortal(), loadCalendar()]);
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.getElementById("adm-batches-tbody")?.addEventListener("click", async (e) => {
      const editBtn = e.target.closest("[data-adm-edit-batch]");
      if (editBtn) {
        const b = state.adminBatchesCache.find((x) => Number(x.id) === Number(editBtn.dataset.admEditBatch));
        if (!b) return;
        if (state.adminCourtsCache.length === 0) {
          const crts = await api("/api/courts?includeInactive=true");
          state.adminCourtsCache = crts.courts || [];
        }
        populateAdminCourtSelectors(state.adminCourtsCache);
        document.getElementById("edit-batch-id").value = b.id;
        document.getElementById("edit-batch-court-id").value = String(b.court_id);
        document.getElementById("edit-batch-name").value = b.batch_name;
        if (b.specific_date) {
          document.getElementById("edit-batch-day-select").value = "date";
          document.getElementById("edit-batch-specific-date-wrap").classList.remove("d-none");
          document.getElementById("edit-batch-specific-date").value = b.specific_date;
          document.getElementById("edit-batch-specific-date").required = true;
        } else {
          document.getElementById("edit-batch-day-select").value =
            b.day_of_week !== null && b.day_of_week !== undefined ? String(b.day_of_week) : "all";
          document.getElementById("edit-batch-specific-date-wrap").classList.add("d-none");
          document.getElementById("edit-batch-specific-date").required = false;
        }
        document.getElementById("edit-batch-start-time").value = b.start_time;
        document.getElementById("edit-batch-end-time").value = b.end_time;
        document.getElementById("edit-batch-price").value = b.price_per_person;
        document.getElementById("edit-batch-max-players").value = b.max_players;
        document.getElementById("edit-batch-skill-level").value = b.skill_level || "All Levels";
        adminBatchModal.show();
        return;
      }

      const toggleBtn = e.target.closest("[data-adm-toggle-batch]");
      if (toggleBtn) {
        try {
          await api(`/api/admin/open-play-batches/${toggleBtn.dataset.admToggleBatch}`, {
            method: "PUT",
            body: JSON.stringify({ isActive: toggleBtn.dataset.active === "true" }),
          });
          await Promise.all([loadAdminPortal(), loadCalendar()]);
        } catch (err) {
          toast(err.message, "danger");
        }
        return;
      }

      const delBtn = e.target.closest("[data-adm-del-batch]");
      if (delBtn) {
        try {
          const res = await api(`/api/admin/open-play-batches/${delBtn.dataset.admDelBatch}`, {
            method: "DELETE",
          });
          toast(res.message || "Batch deleted.", "info");
          await Promise.all([loadAdminPortal(), loadCalendar()]);
        } catch (err) {
          toast(err.message, "danger");
        }
      }
    });

    // Admin Bookings / Payments / Courts / Promos
    document.getElementById("adm-booking-search").addEventListener("input", loadAdminPortal);
    document.getElementById("adm-booking-status").addEventListener("change", loadAdminPortal);

    document.getElementById("adm-bookings-tbody").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-adm-booking-status]");
      if (!btn) return;
      try {
        await api(`/api/admin/bookings/${btn.dataset.id}/status`, {
          method: "PUT",
          body: JSON.stringify({ status: btn.dataset.admBookingStatus }),
        });
        toast(`Booking updated to ${btn.dataset.admBookingStatus}.`, "success");
        await Promise.all([loadAdminPortal(), loadPublicBookedSchedule(), loadPublicOpenPlayRoster(), loadCalendar()]);
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.getElementById("adm-payments-tbody").addEventListener("click", async (e) => {
      const payBtn = e.target.closest("[data-adm-pay]");
      if (payBtn) {
        try {
          const data = await api(`/api/admin/payments/${payBtn.dataset.id}/verify`, {
            method: "POST",
            body: JSON.stringify({ status: payBtn.dataset.admPay }),
          });
          toast(data.message, "success");
          await Promise.all([loadAdminPortal(), loadGuestLookup(), loadPublicBookedSchedule(), loadPublicOpenPlayRoster(), loadCalendar()]);
        } catch (err) {
          toast(err.message, "danger");
        }
        return;
      }
      const cashBtn = e.target.closest("[data-adm-cash]");
      if (cashBtn) {
        try {
          const data = await api("/api/admin/payments/cash", {
            method: "POST",
            body: JSON.stringify({ paymentId: Number(cashBtn.dataset.admCash) }),
          });
          toast(data.message, "success");
          await Promise.all([loadAdminPortal(), loadGuestLookup(), loadPublicBookedSchedule(), loadPublicOpenPlayRoster(), loadCalendar()]);
        } catch (err) {
          toast(err.message, "danger");
        }
      }
    });

    document.getElementById("btn-adm-add-court").addEventListener("click", () => {
      document.getElementById("adm-court-modal-title").textContent = "Add Pickleball Court";
      document.getElementById("adm-court-form").reset();
      document.getElementById("adm-court-id").value = "";
      adminCourtModal.show();
    });

    document.getElementById("adm-courts-tbody").addEventListener("click", async (e) => {
      const editBtn = e.target.closest("[data-adm-edit-court]");
      if (editBtn) {
        const res = await api("/api/courts?includeInactive=true");
        const c = res.courts.find((x) => Number(x.id) === Number(editBtn.dataset.admEditCourt));
        if (!c) return;
        document.getElementById("adm-court-modal-title").textContent = `Edit ${c.court_code}`;
        document.getElementById("adm-court-id").value = c.id;
        document.getElementById("adm-court-code").value = c.court_code;
        document.getElementById("adm-court-name").value = c.name;
        document.getElementById("adm-court-env").value = c.environment;
        document.getElementById("adm-court-rate").value = c.hourly_rate;
        document.getElementById("adm-court-op-rate").value = c.open_play_rate || 150;
        document.getElementById("adm-court-surface").value = c.surface;
        document.getElementById("adm-court-desc").value = c.description;
        adminCourtModal.show();
        return;
      }

      const toggleBtn = e.target.closest("[data-adm-toggle-court]");
      if (toggleBtn) {
        await api(`/api/admin/courts/${toggleBtn.dataset.admToggleCourt}`, {
          method: "PUT",
          body: JSON.stringify({ isActive: toggleBtn.dataset.active === "true" }),
        });
        await loadAdminPortal();
        await loadCalendar();
        return;
      }

      const delBtn = e.target.closest("[data-adm-del-court]");
      if (delBtn) {
        const data = await api(`/api/admin/courts/${delBtn.dataset.admDelCourt}`, { method: "DELETE" });
        toast(data.message, "info");
        await loadAdminPortal();
        await loadCalendar();
      }
    });

    document.getElementById("adm-court-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = document.getElementById("adm-court-id").value;
      const payload = {
        courtCode: document.getElementById("adm-court-code").value,
        name: document.getElementById("adm-court-name").value,
        environment: document.getElementById("adm-court-env").value,
        hourlyRate: Number(document.getElementById("adm-court-rate").value),
        openPlayRate: Number(document.getElementById("adm-court-op-rate").value || 150),
        openPlayCapacity: MAX_OPEN_PLAY,
        surface: document.getElementById("adm-court-surface").value,
        description: document.getElementById("adm-court-desc").value,
      };
      try {
        if (id) {
          await api(`/api/admin/courts/${id}`, { method: "PUT", body: JSON.stringify(payload) });
        } else {
          await api("/api/admin/courts", { method: "POST", body: JSON.stringify(payload) });
        }
        adminCourtModal.hide();
        toast("Court saved.", "success");
        await loadAdminPortal();
        await loadCalendar();
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.getElementById("adm-pricing-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/admin/pricing-rules", {
          method: "POST",
          body: JSON.stringify({
            ruleName: document.getElementById("rule-name").value,
            ruleType: document.getElementById("rule-type").value,
            multiplier: Number(document.getElementById("rule-mult").value),
            specificDate: document.getElementById("rule-date").value || null,
            startTime: document.getElementById("rule-start").value || null,
            endTime: document.getElementById("rule-end").value || null,
          }),
        });
        e.target.reset();
        toast("Pricing rule added.", "success");
        await loadAdminPortal();
        await loadCalendar();
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.getElementById("adm-pricing-list").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-del-rule]");
      if (!btn) return;
      await api(`/api/admin/pricing-rules/${btn.dataset.delRule}`, { method: "DELETE" });
      await loadAdminPortal();
      await loadCalendar();
    });

    document.getElementById("adm-block-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/admin/blocked-schedules", {
          method: "POST",
          body: JSON.stringify({
            courtId: Number(document.getElementById("blk-court").value),
            blockDate: document.getElementById("blk-date").value,
            startTime: document.getElementById("blk-start").value,
            endTime: document.getElementById("blk-end").value,
            reason: document.getElementById("blk-reason").value,
          }),
        });
        document.getElementById("blk-reason").value = "";
        toast("Schedule blocked.", "warning");
        await loadAdminPortal();
        await loadCalendar();
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.getElementById("adm-blocks-list").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-del-block]");
      if (!btn) return;
      await api(`/api/admin/blocked-schedules/${btn.dataset.delBlock}`, { method: "DELETE" });
      await loadAdminPortal();
      await loadCalendar();
    });

    document.getElementById("adm-announcement-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await api("/api/admin/announcements", {
          method: "POST",
          body: JSON.stringify({
            title: document.getElementById("ann-title").value,
            category: document.getElementById("ann-category").value,
            body: document.getElementById("ann-body").value,
          }),
        });
        e.target.reset();
        toast(`Published & notified ${res.recipientsCount} recipients!`, "success");
        await loadAnnouncements();
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.getElementById("btn-send-reminders").addEventListener("click", async () => {
      const data = await api("/api/admin/reminders/send", { method: "POST" });
      toast(data.message, "success");
    });

    PAYMENT_QR_SLOTS.forEach(({ method }) => {
      const fileInput = document.getElementById(`set-${method}-qr-file`);
      const removeBtn = document.getElementById(`btn-remove-${method}-qr`);

      if (fileInput) {
        fileInput.addEventListener("change", (e) => {
          const file = e.target.files[0];
          if (!file) return;
          state.pendingQrFiles[method] = file;
          state.removedQrMethods.delete(method);
          const reader = new FileReader();
          reader.onload = () => {
            renderAdminPaymentQrPreview(method, reader.result, "Pending Save");
          };
          reader.readAsDataURL(file);
        });
      }

      if (removeBtn) {
        removeBtn.addEventListener("click", () => {
          delete state.pendingQrFiles[method];
          if (fileInput) fileInput.value = "";
          state.removedQrMethods.add(method);
          renderAdminPaymentQrPreview(method, "", "Will Remove");
        });
      }
    });

    document.getElementById("adm-settings-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const enabledMethods = Array.from(
        document.querySelectorAll('#set-payment-methods input[type="checkbox"]:checked')
      ).map((cb) => cb.value);

      if (enabledMethods.length === 0) {
        toast("Please keep at least one payment method enabled.", "warning");
        return;
      }

      try {
        for (const { method } of PAYMENT_QR_SLOTS) {
          const file = state.pendingQrFiles[method];
          if (!file) continue;
          const fd = new FormData();
          fd.append("method", method);
          fd.append("qrImage", file);
          await api("/api/admin/settings/payment-qr", { method: "POST", body: fd });
          delete state.pendingQrFiles[method];
          const inputEl = document.getElementById(`set-${method}-qr-file`);
          if (inputEl) inputEl.value = "";
        }

        const settingsPayload = {
          app_name: document.getElementById("set-app-name").value.trim(),
          brand_subtitle: document.getElementById("set-brand-subtitle").value.trim(),
          hero_title: document.getElementById("set-hero-title").value.trim(),
          hero_subtitle: document.getElementById("set-hero-subtitle").value.trim(),
          club_phone: document.getElementById("set-club-phone").value.trim(),
          club_email: document.getElementById("set-club-email").value.trim(),
          club_address: document.getElementById("set-club-address").value.trim(),
          cancellation_cutoff_hours: Number(document.getElementById("set-cutoff-hours").value),
          advance_booking_days: Number(document.getElementById("set-advance-days").value),
          open_play_max_players: Number(document.getElementById("set-op-max").value),
          default_language: document.getElementById("set-default-lang").value,
          gcash_account_name: document.getElementById("set-gcash-name").value.trim(),
          gcash_number: document.getElementById("set-gcash-number").value.trim(),
          maya_account_name: document.getElementById("set-maya-name").value.trim(),
          maya_number: document.getElementById("set-maya-number").value.trim(),
          bank_account_details: document.getElementById("set-bank-details").value.trim(),
          enabled_payment_methods: enabledMethods,
        };

        for (const { method, settingKey } of PAYMENT_QR_SLOTS) {
          if (state.removedQrMethods.has(method)) {
            settingsPayload[settingKey] = "";
          }
        }

        const res = await api("/api/admin/settings", {
          method: "PUT",
          body: JSON.stringify(settingsPayload),
        });
        state.removedQrMethods.clear();
        toast(res.message, "success");
        await Promise.all([loadAppSettings(), loadPaymentInstructions(), loadAdminPortal()]);
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    document.getElementById("btn-db-backup").addEventListener("click", () => {
      window.location.href = "/api/admin/backup";
    });

    document.getElementById("input-db-restore").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const json = JSON.parse(await file.text());
        const res = await api("/api/admin/restore", {
          method: "POST",
          body: JSON.stringify(json),
        });
        toast(`${res.message} (${res.summary.courts} courts, ${res.summary.bookings} bookings)`, "success");
        await loadAdminPortal();
      } catch (err) {
        toast(err.message, "danger");
      }
    });

    // Court Rental Time's Up Alarm Controls
    const unlockAlarmAudio = () => {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        if (!alarmAudioCtx) alarmAudioCtx = new AudioCtx();
        if (alarmAudioCtx.state === "suspended") {
          alarmAudioCtx.resume().catch(() => {});
        }
        return alarmAudioCtx;
      } catch {
        return null;
      }
    };
    document.addEventListener("pointerdown", unlockAlarmAudio, { once: true });
    document.addEventListener("keydown", unlockAlarmAudio, { once: true });

    document.getElementById("btn-test-timesup-alarm")?.addEventListener("click", () => {
      unlockAlarmAudio();
      playTimesUpAlarmChime();
      toast("Court Time's Up alarm sound enabled & tested.", "info");
    });

    const dismissActiveTimesUp = () => {
      stopTimesUpAlarmLoop();
      if (activeTimesUpRentals.length > 0) {
        const dismissed = getDismissedTimesUpSet();
        activeTimesUpRentals.forEach((b) => dismissed.add(timesUpRentalKey(b)));
        saveDismissedTimesUpSet(dismissed);
      }
      activeTimesUpRentals = [];
      timesUpModal?.hide();
    };

    document.getElementById("btn-timesup-dismiss")?.addEventListener("click", dismissActiveTimesUp);
    document.getElementById("btn-timesup-close-x")?.addEventListener("click", dismissActiveTimesUp);
    timesUpModalEl?.addEventListener("hidden.bs.modal", stopTimesUpAlarmLoop);

    document.getElementById("timesup-modal-list")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-timesup-complete]");
      if (!btn) return;
      const bookingId = Number(btn.dataset.timesupComplete);
      btn.disabled = true;
      try {
        await api(`/api/admin/bookings/${bookingId}/status`, {
          method: "PUT",
          body: JSON.stringify({ status: "Completed" }),
        });
        toast("Court rental marked Completed.", "success");
        const completed = activeTimesUpRentals.find((x) => Number(x.id) === bookingId);
        if (completed) {
          const dismissed = getDismissedTimesUpSet();
          dismissed.add(timesUpRentalKey(completed));
          saveDismissedTimesUpSet(dismissed);
        }
        activeTimesUpRentals = activeTimesUpRentals.filter((x) => Number(x.id) !== bookingId);
        if (activeTimesUpRentals.length === 0) {
          stopTimesUpAlarmLoop();
          timesUpModal?.hide();
        } else {
          renderTimesUpModalList(activeTimesUpRentals);
        }
        await Promise.all([loadAdminPortal(), loadPublicBookedSchedule(), loadCalendar()]);
      } catch (err) {
        btn.disabled = false;
        toast(err.message, "danger");
      }
    });
  }

  function timesUpRentalKey(b) {
    return `${b.id}__${b.booking_date}__${b.end_time}`;
  }

  function getDismissedTimesUpSet() {
    try {
      const arr = JSON.parse(localStorage.getItem(TIMESUP_DISMISSED_KEY) || "[]");
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  }

  function saveDismissedTimesUpSet(setObj) {
    try {
      localStorage.setItem(TIMESUP_DISMISSED_KEY, JSON.stringify(Array.from(setObj).slice(-60)));
    } catch {
      // Ignore storage failures
    }
  }

  function getBookingEndEpochMs(bookingDateISO, endTimeStr) {
    if (!bookingDateISO || !endTimeStr) return null;
    const baseMs = Date.parse(`${String(bookingDateISO).slice(0, 10)}T00:00:00+08:00`);
    if (Number.isNaN(baseMs)) return null;
    const [hh, mm] = String(endTimeStr).split(":").map(Number);
    if (Number.isNaN(hh) || Number.isNaN(mm)) return null;
    return baseMs + (hh * 60 + mm) * 60 * 1000;
  }

  function playTimesUpAlarmChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!alarmAudioCtx) alarmAudioCtx = new AudioCtx();
      if (alarmAudioCtx.state === "suspended") {
        alarmAudioCtx.resume().catch(() => {});
      }
      const notes = [880, 1046.5, 880, 1174.66];
      const now = alarmAudioCtx.currentTime;
      notes.forEach((freq, idx) => {
        const osc = alarmAudioCtx.createOscillator();
        const gain = alarmAudioCtx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(freq, now + idx * 0.17);
        gain.gain.setValueAtTime(0.001, now + idx * 0.17);
        gain.gain.exponentialRampToValueAtTime(0.28, now + idx * 0.17 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.17 + 0.15);
        osc.connect(gain);
        gain.connect(alarmAudioCtx.destination);
        osc.start(now + idx * 0.17);
        osc.stop(now + idx * 0.17 + 0.16);
      });
    } catch {
      // Ignore WebAudio restrictions before user interaction
    }
  }

  function startTimesUpAlarmLoop() {
    stopTimesUpAlarmLoop();
    playTimesUpAlarmChime();
    alarmLoopTimer = setInterval(playTimesUpAlarmChime, 3500);
  }

  function stopTimesUpAlarmLoop() {
    if (alarmLoopTimer) {
      clearInterval(alarmLoopTimer);
      alarmLoopTimer = null;
    }
  }

  function renderTimesUpModalList(rentals) {
    const listEl = document.getElementById("timesup-modal-list");
    if (!listEl) return;
    listEl.innerHTML = rentals
      .map((b) => {
        const sched = `${format12h(b.start_time)} – ${format12h(b.end_time)} (${b.hours_count} hr${Number(b.hours_count) === 1 ? "" : "s"})`;
        return `
          <div class="timesup-booking-card p-3">
            <div class="d-flex justify-content-between align-items-start gap-2 mb-1">
              <div>
                <span class="mono fw-800 text-danger">${esc(b.booking_reference)}</span>
                <span class="badge bg-court-blue ms-1">${esc(b.court_name)} (${esc(b.court_code)})</span>
              </div>
              <span class="badge text-bg-danger text-uppercase">Time's Up</span>
            </div>
            <div class="small mb-2">
              <div><strong>Customer:</strong> ${esc(b.customer_name)} &bull; ${esc(b.customer_contact)}</div>
              <div><strong>Schedule:</strong> ${mmddyyyy(b.booking_date)} &bull; <span class="mono fw-bold text-court-blue">${esc(sched)}</span></div>
              <div><strong>Amount:</strong> <span class="fw-bold text-pickle-green">${php(b.total_amount)}</span> <span class="badge bg-success-subtle text-success ms-1">${esc(b.payment_status || "Paid")}</span></div>
            </div>
            <button type="button" class="btn btn-sm btn-pickle rounded-pill px-3 fw-bold w-100" data-timesup-complete="${b.id}">
              <i class="bi bi-check2-circle me-1"></i>Stop Alarm &amp; Mark Completed
            </button>
          </div>
        `;
      })
      .join("");
  }

  function checkCourtRentalTimesUp() {
    if (!state.user || (state.user.role !== "admin" && state.user.role !== "manager")) return;
    const nowMs = Date.now();
    const maxWindowMs = 4 * 60 * 60 * 1000;
    const dismissed = getDismissedTimesUpSet();

    const ended = (state.adminConfirmedRentalsCache || []).filter((b) => {
      if (b.booking_type !== "court_rental" || b.booking_status !== "Confirmed") return false;
      if (dismissed.has(timesUpRentalKey(b))) return false;
      const endMs = getBookingEndEpochMs(b.booking_date, b.end_time);
      if (!endMs) return false;
      return nowMs >= endMs && nowMs - endMs <= maxWindowMs;
    });

    if (ended.length === 0) return;
    const newKeys = ended.map(timesUpRentalKey).sort().join("|");
    const prevKeys = activeTimesUpRentals.map(timesUpRentalKey).sort().join("|");
    if (newKeys === prevKeys && timesUpModalEl?.classList.contains("show")) return;

    activeTimesUpRentals = ended;
    renderTimesUpModalList(ended);
    if (!timesUpModalEl?.classList.contains("show")) {
      timesUpModal?.show();
    }
    startTimesUpAlarmLoop();
  }

  async function refreshConfirmedRentalsForAlarm() {
    if (!state.user || (state.user.role !== "admin" && state.user.role !== "manager")) return;
    try {
      const data = await api("/api/admin/bookings?status=Confirmed");
      state.adminConfirmedRentalsCache = (data.bookings || []).filter(
        (b) => b.booking_type === "court_rental" && b.booking_status === "Confirmed"
      );
      checkCourtRentalTimesUp();
    } catch {
      // Ignore background poll error
    }
  }

  async function init() {
    await initCsrf();
    bindEvents();

    const initialView = parseViewFromHash(window.location.hash);
    if (initialView.paneId === "tab-book" && initialView.bookingType) {
      state.bookingType = initialView.bookingType;
    }

    await loadAppSettings();
    if (state.settings?.default_language) {
      applyLanguage(state.settings.default_language);
    }
    await Promise.all([
      loadAnnouncements(),
      loadPaymentInstructions(),
      loadCalendar(),
      loadGuestLookup(""),
      loadPublicBookedSchedule(),
      loadPublicOpenPlayRoster(),
    ]);
    await checkSession();
    refreshConfirmedRentalsForAlarm();

    const startPane =
      initialView.paneId === "tab-admin" && !state.user ? "tab-home" : initialView.paneId;
    try {
      history.replaceState(
        { paneId: startPane, bookingType: state.bookingType },
        "",
        getViewHash(startPane, state.bookingType)
      );
    } catch {
      // Ignore history API restrictions
    }
    if (startPane !== "tab-home") {
      switchMainTab(startPane, { skipHistory: true });
      if (startPane === "tab-book") updateFloatingBookingBar();
      if (startPane === "tab-dashboard") document.getElementById("floating-booking-bar")?.classList.add("d-none");
    }

    window.addEventListener("popstate", (ev) => {
      document.querySelectorAll(".modal.show").forEach((m) => {
        if (m.id !== "timesUpModal") {
          bootstrap.Modal.getInstance(m)?.hide();
        }
      });
      const target = ev.state?.paneId ? ev.state : parseViewFromHash(window.location.hash);
      let nextPane = target.paneId || "tab-home";
      if (nextPane === "tab-admin" && !state.user) nextPane = "tab-home";

      if (nextPane === "tab-book" && target.bookingType && state.bookingType !== target.bookingType) {
        state.bookingType = target.bookingType;
        state.selectedSlot = null;
      }

      switchMainTab(nextPane, { skipHistory: true });
      if (nextPane === "tab-home") {
        document.getElementById("floating-booking-bar")?.classList.add("d-none");
      } else if (nextPane === "tab-book") {
        renderCalendar();
        updateFloatingBookingBar();
      } else if (nextPane === "tab-dashboard") {
        document.getElementById("floating-booking-bar")?.classList.add("d-none");
        loadGuestLookup();
        loadPublicBookedSchedule();
      } else if (nextPane === "tab-admin") {
        document.getElementById("floating-booking-bar")?.classList.add("d-none");
        loadAdminPortal();
      }
    });

    // Keep schedule & reservation badge counts synchronized across devices
    const syncAcrossDevices = () => {
      if (document.hidden || bookingModalEl?.classList.contains("show")) return;
      loadAnnouncements();
      loadPublicBookedSchedule();
      loadCalendar();
      if (document.getElementById("tab-dashboard")?.classList.contains("active")) {
        loadGuestLookup();
      }
      if (state.user && (state.user.role === "admin" || state.user.role === "manager")) {
        refreshConfirmedRentalsForAlarm();
      }
    };
    window.addEventListener("focus", syncAcrossDevices);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) syncAcrossDevices();
    });
    setInterval(syncAcrossDevices, 20000);
    setInterval(checkCourtRentalTimesUp, 5000);
  }

  init();
})();
