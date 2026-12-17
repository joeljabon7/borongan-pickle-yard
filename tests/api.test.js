const assert = require("assert");
const fs = require("fs");
const path = require("path");
const http = require("http");

// Use an isolated real SQLite file on disk for tests so we verify real DB persistence without touching production data
const testDbPath = path.join(__dirname, "test-pickleball.db");
for (const suffix of ["", "-wal", "-shm"]) {
  if (fs.existsSync(testDbPath + suffix)) fs.unlinkSync(testDbPath + suffix);
}
process.env.DB_MODE = "sqlite";
process.env.SQLITE_PATH = testDbPath;

const { ensureSchemaAndSeed } = require("../src/db/init");
const { createApp } = require("../src/server");
const { getManilaNow, addDaysISO } = require("../src/utils/time");

function parseCookies(setCookieHeaders = []) {
  const jar = {};
  for (const h of setCookieHeaders) {
    const [pair] = h.split(";");
    const idx = pair.indexOf("=");
    if (idx > 0) {
      jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    }
  }
  return jar;
}

async function runTests() {
  const dbMode = await ensureSchemaAndSeed();
  assert.ok(dbMode.startsWith("sqlite:"), `Expected real sqlite mode, got ${dbMode}`);
  assert.ok(fs.existsSync(testDbPath), "Real SQLite database file must exist on disk");

  const app = createApp();
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const cookieJar = {};
  let csrfToken = "";

  async function req(urlPath, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const headers = { ...(options.headers || {}) };
    const cookieStr = Object.entries(cookieJar)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    if (cookieStr) headers.Cookie = cookieStr;
    if (method !== "GET" && !options.skipCsrf && csrfToken) {
      headers["X-CSRF-Token"] = csrfToken;
    }
    if (options.body && !(options.body instanceof FormData) && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { ...options, method, headers });
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    Object.assign(cookieJar, parseCookies(setCookies));
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  try {
    console.log("1. Testing /api/health, /api/settings & CSRF...");
    const health = await req("/api/health");
    assert.strictEqual(health.status, 200);
    assert.ok(health.data.dbMode.startsWith("sqlite:"));

    const settingsRes = await req("/api/settings");
    assert.strictEqual(settingsRes.status, 200);
    assert.strictEqual(settingsRes.data.settings.app_name, "BORONGAN PICKLE YARD");

    const blockedPost = await req("/api/bookings", {
      method: "POST",
      skipCsrf: true,
      body: JSON.stringify({}),
    });
    assert.strictEqual(blockedPost.status, 403);

    const csrfRes = await req("/api/auth/csrf");
    csrfToken = csrfRes.data.csrfToken;
    const tomorrow = addDaysISO(getManilaNow().dateISO, 1);

    console.log("2. Testing Time Start -> Time End hours count & amount calculation (04:00-06:30 = 2.5 hrs, no 16-player cap on court_rental)...");
    const bookFixed = await req("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Carlo Borongan",
        customerAddress: "Brgy. Songco, Borongan City",
        customerContact: "09178889999",
        customerEmail: "carlo@example.ph",
        courtId: 1,
        bookingType: "court_rental",
        bookingDate: tomorrow,
        startTime: "04:00",
        endTime: "06:30",
        playerCount: 20,
        paymentMethod: "GCash",
      }),
    });
    assert.strictEqual(bookFixed.status, 201);
    assert.strictEqual(bookFixed.data.booking.hours_count, 2.5);
    assert.strictEqual(bookFixed.data.slots.length, 5);

    console.log("3. Testing Open Play Per-Hour pricing with max 16 players...");
    const opOver16 = await req("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Big Group",
        customerAddress: "Borongan",
        customerContact: "09171112222",
        customerEmail: "big@example.ph",
        courtId: 2,
        bookingType: "open_play",
        bookingDate: tomorrow,
        startTime: "07:00",
        endTime: "09:00",
        playerCount: 17,
        paymentMethod: "GCash",
      }),
    });
    assert.strictEqual(opOver16.status, 400);

    const quote1 = await req(`/api/courts/2/quote?date=${tomorrow}&startTime=07:00&endTime=09:00&bookingType=open_play&playerCount=1`);
    const quote10 = await req(`/api/courts/2/quote?date=${tomorrow}&startTime=07:00&endTime=09:00&bookingType=open_play&playerCount=10`);
    assert.ok(quote10.data.totalAmount > quote1.data.totalAmount);
    assert.strictEqual(quote10.data.totalAmount, Number((quote1.data.perPlayerTotal * 10).toFixed(2)));

    const op10 = await req("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Maria OpenPlay",
        customerAddress: "Borongan",
        customerContact: "09172223333",
        customerEmail: "maria.op@example.ph",
        courtId: 2,
        bookingType: "open_play",
        bookingDate: tomorrow,
        startTime: "07:00",
        endTime: "09:00",
        playerCount: 10,
        paymentMethod: "GCash",
      }),
    });
    assert.strictEqual(op10.status, 201);

    const op6 = await req("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Jose OpenPlay",
        customerAddress: "Borongan",
        customerContact: "09174445555",
        customerEmail: "jose.op@example.ph",
        courtId: 2,
        bookingType: "open_play",
        bookingDate: tomorrow,
        startTime: "07:00",
        endTime: "09:00",
        playerCount: 6,
        paymentMethod: "Maya",
      }),
    });
    assert.strictEqual(op6.status, 201);

    // Verify customer names in Open Play are visible on court overview AND reservation lookup
    const ovCheck = await req(`/api/courts/availability/overview?date=${tomorrow}`);
    const court2Cal = ovCheck.data.calendars.find((c) => Number(c.court.id) === 2);
    const rosterNames = (court2Cal.openPlayBookings || []).map((x) => x.customerName);
    assert.ok(rosterNames.includes("Maria OpenPlay") && rosterNames.includes("Jose OpenPlay"));

    const lookupOp = await req(`/api/bookings/lookup?query=${encodeURIComponent(op6.data.booking.booking_reference)}`);
    assert.strictEqual(lookupOp.status, 200);
    const participantNames = (lookupOp.data.bookings[0].open_play_participants || []).map((p) => p.customer_name);
    assert.ok(participantNames.includes("Maria OpenPlay") && participantNames.includes("Jose OpenPlay"));

    // Public Open Play board visible to any site visitor (must not expose email/contact/address)
    const publicOp = await req(`/api/bookings/open-play?date=${tomorrow}`);
    assert.strictEqual(publicOp.status, 200);
    const pubNames = (publicOp.data.openPlayBookings || []).map((x) => x.customer_name);
    assert.ok(pubNames.includes("Maria OpenPlay") && pubNames.includes("Jose OpenPlay"));
    assert.strictEqual(publicOp.data.openPlayBookings[0].customer_email, undefined);
    assert.strictEqual(publicOp.data.openPlayBookings[0].customer_contact, undefined);

    // Total is already 10 + 6 = 16, so joining with 1 more player must fail (409)
    const overlapOp = await req("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Overlap Group",
        customerAddress: "Borongan",
        customerContact: "09176667777",
        customerEmail: "extra@example.ph",
        courtId: 2,
        bookingType: "open_play",
        bookingDate: tomorrow,
        startTime: "07:30",
        endTime: "08:30",
        playerCount: 1,
        paymentMethod: "Maya",
      }),
    });
    assert.strictEqual(overlapOp.status, 409);

    console.log("4. Testing Staff Admin Login, Time Availability & Web App Settings update...");
    const adminLogin = await req("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "admin@ejjpickleball.ph", password: "Admin@1234" }),
    });
    assert.strictEqual(adminLogin.status, 200);

    const updSettings = await req("/api/admin/settings", {
      method: "PUT",
      body: JSON.stringify({
        app_name: "BORONGAN PICKLE YARD PRO",
        cancellation_cutoff_hours: 6,
        advance_booking_days: 45,
        gcash_number: "+63 917 888 0000",
        enabled_payment_methods: ["GCash", "Maya", "Pay at Venue"],
      }),
    });
    assert.strictEqual(updSettings.status, 200);
    assert.strictEqual(updSettings.data.settings.app_name, "BORONGAN PICKLE YARD PRO");
    assert.strictEqual(updSettings.data.settings.cancellation_cutoff_hours, 6);

    const payInstr = await req("/api/payments/instructions");
    assert.strictEqual(payInstr.status, 200);
    assert.strictEqual(payInstr.data.methods.GCash.accountNumber, "+63 917 888 0000");

    // Auto-generated payment QR PNG fallback when selecting mobile banking payment
    const qrFallbackRes = await fetch(`${baseUrl}/api/payments/qr?method=GCash&amount=500.00`);
    assert.strictEqual(qrFallbackRes.status, 200);
    assert.ok((qrFallbackRes.headers.get("content-type") || "").includes("image/png"));

    // Upload a GCash QR PNG image and verify public retrieval + cleanup on removal
    const samplePng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const qrForm = new FormData();
    qrForm.append("method", "gcash");
    qrForm.append("qrImage", new Blob([samplePng], { type: "image/png" }), "gcash-qr.png");
    const uploadQrRes = await req("/api/admin/settings/payment-qr", {
      method: "POST",
      body: qrForm,
    });
    assert.strictEqual(uploadQrRes.status, 200);
    assert.ok(uploadQrRes.data.imageUrl.startsWith("/api/settings/payment-qr/"));

    const payInstrWithQr = await req("/api/payments/instructions");
    assert.strictEqual(payInstrWithQr.data.methods.GCash.qrImageUrl, uploadQrRes.data.imageUrl);

    const qrFetch = await fetch(`${baseUrl}${uploadQrRes.data.imageUrl}`);
    assert.strictEqual(qrFetch.status, 200);
    assert.ok((qrFetch.headers.get("content-type") || "").includes("image/png"));

    const removeQrRes = await req("/api/admin/settings", {
      method: "PUT",
      body: JSON.stringify({ gcash_qr_image: "" }),
    });
    assert.strictEqual(removeQrRes.status, 200);
    assert.strictEqual(removeQrRes.data.settings.gcash_qr_image, "");

    const qrAfterRemove = await fetch(`${baseUrl}${uploadQrRes.data.imageUrl}`);
    assert.strictEqual(qrAfterRemove.status, 404);

    // Disabled Cash Payment must be rejected by bookings validation
    const disabledMethod = await req("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Cash Tester",
        customerAddress: "Borongan",
        customerContact: "09173334444",
        customerEmail: "cash@example.ph",
        courtId: 1,
        bookingType: "court_rental",
        bookingDate: tomorrow,
        startTime: "16:00",
        endTime: "17:00",
        paymentMethod: "Cash Payment",
      }),
    });
    assert.strictEqual(disabledMethod.status, 400);

    const updSched = await req("/api/admin/courts/1/schedule", {
      method: "PUT",
      body: JSON.stringify({
        dayOfWeek: "all",
        openTime: "04:00",
        closeTime: "26:00",
        breakStart: "10:00",
        breakEnd: "15:00",
        isOpen: true,
        closedHours: ["20:00"],
      }),
    });
    assert.strictEqual(updSched.status, 200);

    const calAfter = await req(`/api/courts/1/availability?date=${tomorrow}`);
    const slot20 = calAfter.data.slots.find((s) => s.start === "20:00");
    assert.strictEqual(slot20.status, "closed");

    console.log("5. Testing Proof-of-Payment Image Required -> Admin Verify (Mark as Booked), Reports & 14-table Backup...");
    // Cannot mark Paid / Booked before customer uploads a proof of payment image
    const verifyWithoutProof = await req(`/api/admin/payments/${bookFixed.data.payment.id}/verify`, {
      method: "POST",
      body: JSON.stringify({ status: "Paid", remarks: "Premature verify" }),
    });
    assert.strictEqual(verifyWithoutProof.status, 400);

    // Proof endpoint requires an actual image file
    const proofTextOnly = new FormData();
    proofTextOnly.append("bookingReference", bookFixed.data.booking.booking_reference);
    proofTextOnly.append("transactionId", "GCASH-123456");
    const proofFail = await req(`/api/payments/${bookFixed.data.payment.id}/proof`, {
      method: "POST",
      body: proofTextOnly,
    });
    assert.strictEqual(proofFail.status, 400);

    // Customer uploads PNG proof of payment image
    const proofImgForm = new FormData();
    proofImgForm.append("bookingReference", bookFixed.data.booking.booking_reference);
    proofImgForm.append("transactionId", "GCASH-123456");
    proofImgForm.append("proof", new Blob([samplePng], { type: "image/png" }), "gcash-proof.png");
    const proofOk = await req(`/api/payments/${bookFixed.data.payment.id}/proof`, {
      method: "POST",
      body: proofImgForm,
    });
    assert.strictEqual(proofOk.status, 200);
    assert.strictEqual(proofOk.data.payment.payment_status, "Awaiting Verification");

    // Verify proof image survives local disk cleanup (Render ephemeral disk DB fallback)
    const admPaysCheck = await req("/api/admin/payments");
    const uploadedPay = (admPaysCheck.data.payments || []).find((p) => Number(p.id) === Number(bookFixed.data.payment.id));
    const proofFileName = uploadedPay?.proofs?.[0]?.file_name;
    assert.ok(proofFileName, "Expected uploaded proof file_name");
    const diskProofPath = path.join(__dirname, "../uploads/proofs", proofFileName);
    if (fs.existsSync(diskProofPath)) fs.unlinkSync(diskProofPath);
    const proofCookieStr = Object.entries(cookieJar)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    const proofFetchRes = await fetch(`${baseUrl}/api/payments/proof-file/${encodeURIComponent(proofFileName)}`, {
      headers: proofCookieStr ? { Cookie: proofCookieStr } : {},
    });
    assert.strictEqual(proofFetchRes.status, 200);
    assert.ok(String(proofFetchRes.headers.get("content-type") || "").includes("image/png"));

    // Slot remains pending until admin verifies payment
    const calPending = await req(`/api/courts/1/availability?date=${tomorrow}`);
    const slot04Before = calPending.data.slots.find((s) => s.start === "04:00");
    assert.strictEqual(slot04Before.status, "pending");

    // Now Admin verifies payment -> marked Paid + Confirmed (Booked)
    const verifyPay = await req(`/api/admin/payments/${bookFixed.data.payment.id}/verify`, {
      method: "POST",
      body: JSON.stringify({ status: "Paid", remarks: "Verified GCash" }),
    });
    assert.strictEqual(verifyPay.status, 200);
    assert.ok(verifyPay.data.payment.receipt_number.startsWith("OR-"));

    const calBooked = await req(`/api/courts/1/availability?date=${tomorrow}`);
    const slot04After = calBooked.data.slots.find((s) => s.start === "04:00");
    assert.strictEqual(slot04After.status, "reserved");
    assert.ok(slot04After.statusDetail.startsWith("Booked"));

    // Public schedule visible to all customers (Pending & Booked; date, time, court, mode only — zero PII)
    const pubSched = await req("/api/bookings/public-schedule");
    assert.strictEqual(pubSched.status, 200);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(pubSched.data.todayISO));
    assert.ok(Array.isArray(pubSched.data.bookedSchedule) && pubSched.data.bookedSchedule.length >= 2);
    assert.ok(pubSched.data.bookedSchedule.some((x) => x.status === "Booked"));
    assert.ok(pubSched.data.bookedSchedule.some((x) => x.status === "Pending"));
    const samplePub = pubSched.data.bookedSchedule.find((x) => x.status === "Booked");
    assert.strictEqual(samplePub.status, "Booked");
    assert.ok(samplePub.booking_reference);
    assert.strictEqual(samplePub.customer_name, undefined);
    assert.strictEqual(samplePub.customer_email, undefined);
    assert.strictEqual(samplePub.customer_contact, undefined);
    assert.strictEqual(samplePub.total_amount, undefined);

    // Search by Payment Reference and Numeric Reservation ID
    const lookupByPayRef = await req(`/api/bookings/lookup?query=${encodeURIComponent(bookFixed.data.payment.reference_number)}`);
    assert.strictEqual(lookupByPayRef.status, 200);
    assert.strictEqual(lookupByPayRef.data.bookings[0].booking_reference, bookFixed.data.booking.booking_reference);

    const lookupById = await req(`/api/bookings/lookup?query=${encodeURIComponent("#" + bookFixed.data.booking.id)}`);
    assert.strictEqual(lookupById.status, 200);
    assert.strictEqual(lookupById.data.bookings[0].booking_reference, bookFixed.data.booking.booking_reference);

    // Admin QR Scan & Fast Check-In / Confirmation
    const qrPayloadStr = `${bookFixed.data.booking.booking_reference}|C1|${tomorrow}|04:00-06:30|Juan Dela Cruz`;
    const scanVerified = await req("/api/admin/bookings/scan-qr", {
      method: "POST",
      body: JSON.stringify({ qrPayload: qrPayloadStr }),
    });
    assert.strictEqual(scanVerified.status, 200);
    assert.strictEqual(scanVerified.data.booking.booking_reference, bookFixed.data.booking.booking_reference);
    assert.strictEqual(scanVerified.data.validation.qrMismatch, false);

    const qrCheckin = await req(`/api/admin/bookings/${bookFixed.data.booking.id}/qr-confirm`, {
      method: "POST",
      body: JSON.stringify({ mode: "check_in_complete" }),
    });
    assert.strictEqual(qrCheckin.status, 200);
    assert.strictEqual(qrCheckin.data.booking.booking_status, "Completed");

    // Pending booking confirmed directly via QR Scan (Cash Paid at Reception)
    const scanOp = await req("/api/admin/bookings/scan-qr", {
      method: "POST",
      body: JSON.stringify({ qrPayload: op10.data.booking.booking_reference }),
    });
    assert.strictEqual(scanOp.status, 200);
    assert.strictEqual(scanOp.data.booking.booking_status, "Pending");

    const qrCashConfirm = await req(`/api/admin/bookings/${op10.data.booking.id}/qr-confirm`, {
      method: "POST",
      body: JSON.stringify({ mode: "confirm_booked", cashPaid: true }),
    });
    assert.strictEqual(qrCashConfirm.status, 200);
    assert.strictEqual(qrCashConfirm.data.booking.booking_status, "Confirmed");
    assert.strictEqual(qrCashConfirm.data.payment.payment_status, "Paid");

    const overview = await req("/api/admin/overview");
    assert.strictEqual(overview.status, 200);
    assert.strictEqual(typeof overview.data.metrics.todayBookings, "number");
    assert.strictEqual(typeof overview.data.metrics.todayRevenue, "number");

    const reports = await req("/api/admin/reports");
    assert.strictEqual(reports.status, 200);
    assert.ok(reports.data.revenue.annual > 0);
    assert.strictEqual(typeof reports.data.bookingsByPeriod.weekly, "number");

    const backup = await req("/api/admin/backup");
    assert.strictEqual(backup.status, 200);
    assert.strictEqual(Object.keys(backup.data.tables).length, 15);
    assert.ok(Array.isArray(backup.data.tables.app_settings));
    assert.ok(Array.isArray(backup.data.tables.open_play_batches));

    console.log("6. Testing Open Play Schedule Hours & Batch Sessions (Admin CRUD, Join Batch, Spots Left, Court Rental Protection)...");
    const dayAfter = addDaysISO(tomorrow, 1);

    // Default seeded batches (Batch 1: 5PM-9PM, Batch 2: 9PM-1AM) must exist
    const seededBatchesRes = await req(`/api/courts/open-play-batches?date=${dayAfter}`);
    assert.strictEqual(seededBatchesRes.status, 200);
    assert.ok(seededBatchesRes.data.batches.length >= 2);
    const lateBatch = seededBatchesRes.data.batches.find((b) => b.startTime === "21:00" && b.endTime === "25:00");
    assert.ok(lateBatch, "Expected seeded 9PM-1AM (21:00-25:00) Batch 2 Open Play");

    // Admin creates a new Open Play batch on Court 1 (15:00-17:00, ₱120/person, max 12)
    const createBatch = await req("/api/admin/open-play-batches", {
      method: "POST",
      body: JSON.stringify({
        courtId: 1,
        batchName: "Afternoon Open Play Batch",
        dayOfWeek: "all",
        startTime: "15:00",
        endTime: "17:00",
        pricePerPerson: 120,
        maxPlayers: 12,
        skillLevel: "All Levels",
      }),
    });
    assert.strictEqual(createBatch.status, 201);
    const batchId = createBatch.data.batch.id;

    // Court Rental overlapping the scheduled Open Play batch must be rejected (409)
    const blockedRental = await req("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Private Blocker",
        customerAddress: "Borongan",
        customerContact: "09175550001",
        customerEmail: "private@example.ph",
        courtId: 1,
        bookingType: "court_rental",
        bookingDate: dayAfter,
        startTime: "15:00",
        endTime: "16:00",
        paymentMethod: "GCash",
      }),
    });
    assert.strictEqual(blockedRental.status, 409);

    // Join the batch with 3 players -> total must be 3 * ₱120 = ₱360
    const joinBatch = await req("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Pert Batch Player",
        customerAddress: "Borongan City",
        customerContact: "09175550002",
        customerEmail: "pert@example.ph",
        courtId: 1,
        bookingType: "open_play",
        batchId,
        bookingDate: dayAfter,
        playerCount: 3,
        paymentMethod: "GCash",
      }),
    });
    assert.strictEqual(joinBatch.status, 201);
    assert.strictEqual(Number(joinBatch.data.booking.total_amount), 360);
    assert.strictEqual(joinBatch.data.booking.start_time, "15:00");
    assert.strictEqual(joinBatch.data.booking.end_time, "17:00");
    assert.strictEqual(Number(joinBatch.data.booking.open_play_batch_id), batchId);

    // Verify spots left dropped from 12 to 9 and participant is visible
    const afterJoinRes = await req(`/api/courts/open-play-batches?date=${dayAfter}`);
    const updatedBatch = afterJoinRes.data.batches.find((b) => b.id === batchId);
    assert.strictEqual(updatedBatch.joinedPlayers, 3);
    assert.strictEqual(updatedBatch.spotsLeft, 9);
    assert.ok(updatedBatch.participants.some((p) => p.customerName === "Pert Batch Player"));

    // Joining with 10 more players (3 + 10 > 12) must fail with 409
    const overCapJoin = await req("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Overflow Squad",
        customerAddress: "Borongan City",
        customerContact: "09175550003",
        customerEmail: "overflow@example.ph",
        courtId: 1,
        bookingType: "open_play",
        batchId,
        bookingDate: dayAfter,
        playerCount: 10,
        paymentMethod: "Maya",
      }),
    });
    assert.strictEqual(overCapJoin.status, 409);

    // Join late-night Batch 2 (21:00-25:00) and cancel it to verify 25:00 cutoff handling works cleanly
    const joinLate = await req("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Night Owl",
        customerAddress: "Borongan City",
        customerContact: "09175550004",
        customerEmail: "night@example.ph",
        courtId: lateBatch.courtId,
        bookingType: "open_play",
        batchId: lateBatch.id,
        bookingDate: dayAfter,
        playerCount: 2,
        paymentMethod: "GCash",
      }),
    });
    assert.strictEqual(joinLate.status, 201);
    const cancelLate = await req(`/api/bookings/${joinLate.data.booking.id}/cancel`, {
      method: "POST",
      body: JSON.stringify({
        reason: "Testing late batch cancel",
        bookingReference: joinLate.data.booking.booking_reference,
        verifyContactOrEmail: "night@example.ph",
      }),
    });
    assert.strictEqual(cancelLate.status, 200);

    // Admin changes batch court from 1 to 2, then pauses & deletes custom batch
    const moveBatchCourt = await req(`/api/admin/open-play-batches/${batchId}`, {
      method: "PUT",
      body: JSON.stringify({ courtId: 2 }),
    });
    assert.strictEqual(moveBatchCourt.status, 200);
    assert.strictEqual(Number(moveBatchCourt.data.batch.court_id), 2);

    const pauseBatch = await req(`/api/admin/open-play-batches/${batchId}`, {
      method: "PUT",
      body: JSON.stringify({ isActive: false }),
    });
    assert.strictEqual(pauseBatch.status, 200);
    const delBatch = await req(`/api/admin/open-play-batches/${batchId}`, { method: "DELETE" });
    assert.strictEqual(delBatch.status, 200);

    console.log("7. Testing Admin Login Security (No Exposed Demo Credentials, Password Change Check & Brute-Force Lockout)...");
    const homeHtmlRes = await fetch(`${baseUrl}/`);
    const homeHtml = await homeHtmlRes.text();
    assert.strictEqual(homeHtml.includes("data-demo-login"), false);
    assert.strictEqual(homeHtml.includes("Admin@1234"), false);
    assert.strictEqual(homeHtml.includes("Manager@1234"), false);

    // Changing password must reject wrong currentPassword
    const wrongCurrentPw = await req("/api/auth/profile", {
      method: "PUT",
      body: JSON.stringify({
        fullName: "Club Administrator",
        mobileNumber: "+639171000001",
        currentPassword: "WrongPassword99",
        newPassword: "NewStrongPass@2026",
      }),
    });
    assert.strictEqual(wrongCurrentPw.status, 401);

    // Changing email & password succeeds with valid currentPassword
    const validPwChange = await req("/api/auth/profile", {
      method: "PUT",
      body: JSON.stringify({
        fullName: "Club Administrator",
        email: "joeljabon7@gmail.com",
        mobileNumber: "+639171000001",
        currentPassword: "Admin@1234",
        newPassword: "NewStrongPass@2026",
      }),
    });
    assert.strictEqual(validPwChange.status, 200);
    assert.strictEqual(validPwChange.data.user.email, "joeljabon7@gmail.com");

    // Brute-force lockout after 5 failed attempts
    for (let i = 0; i < 5; i += 1) {
      const badTry = await req("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: "joeljabon7@gmail.com", password: "BadAttemptPassword" }),
      });
      assert.strictEqual(badTry.status, 401);
    }
    const lockedTry = await req("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "joeljabon7@gmail.com", password: "NewStrongPass@2026" }),
    });
    assert.strictEqual(lockedTry.status, 429);

    console.log("ALL 7 REAL SQLITE DATABASE & SECURITY TESTS PASSED!");
  } finally {
    server.close();
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
