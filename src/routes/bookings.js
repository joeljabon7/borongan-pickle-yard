const express = require("express");
const crypto = require("crypto");
const QRCode = require("qrcode");
const db = require("../db/pool");
const env = require("../config/env");
const { optionalAuth, getClientIp } = require("../middleware/auth");
const { buildTimeRangeSlots } = require("../services/pricing");
const { getSettings } = require("../services/settings");
const { batchAppliesToDate } = require("../services/openPlayBatches");
const { dispatchNotification } = require("../services/notifier");
const { logAudit } = require("../services/audit");
const {
  generatePaymentReference,
  createGatewayCheckoutSession,
} = require("../services/paymentGateway");
const {
  getManilaNow,
  addDaysISO,
  getDayOfWeekManila,
  toMinutes,
  toScheduleMinutes,
  fromMinutes,
  formatTime12h,
  toISODate,
  formatDateMMDDYYYY,
  isValidPHMobile,
  normalizePHMobile,
  toManilaEpochMs,
  rangesOverlap,
} = require("../utils/time");

const router = express.Router();

const ALLOWED_METHODS = new Set([
  "GCash",
  "Maya",
  "Bank Transfer",
  "Cash Payment",
  "Pay at Venue",
]);

const ALLOWED_BOOKING_TYPES = new Set(["court_rental", "open_play"]);
const MAX_OPEN_PLAY_PLAYERS = 16;

function hoursUntilBooking(bookingDate, startTime) {
  const startMs = toManilaEpochMs(bookingDate, startTime);
  const { dateObj: nowManila } = getManilaNow();
  return (startMs - nowManila.getTime()) / (1000 * 3600);
}

function authorizeGuestOrStaff(req, booking) {
  if (req.user && (req.user.role === "admin" || req.user.role === "manager")) {
    return true;
  }
  const ref = String(req.body.bookingReference || "").trim().toUpperCase();
  const contactOrEmail = String(req.body.verifyContactOrEmail || "").trim().toLowerCase();
  if (!ref || ref !== booking.booking_reference.toUpperCase()) return false;
  if (!contactOrEmail) return false;
  const normPhone = normalizePHMobile(contactOrEmail);
  return (
    (booking.customer_email && contactOrEmail === booking.customer_email.toLowerCase()) ||
    normPhone === booking.customer_contact ||
    contactOrEmail === booking.customer_contact.toLowerCase()
  );
}

function validateOperatingAndBreak(sched, slots, startMin, endMin, openTime) {
  const schedOpen = toScheduleMinutes(sched.open_time, openTime);
  const schedClose = toScheduleMinutes(sched.close_time, openTime);
  if (!sched.is_open || startMin < schedOpen || endMin > schedClose) {
    const e = new Error("Requested time falls outside court operating hours.");
    e.statusCode = 400;
    throw e;
  }
  if (sched.break_start && sched.break_end) {
    const bStart = toScheduleMinutes(sched.break_start, openTime);
    const bEnd = toScheduleMinutes(sched.break_end, openTime);
    if (startMin < bEnd && endMin > bStart) {
      const e = new Error(
        `Court is closed during break (${formatTime12h(sched.break_start)} – ${formatTime12h(sched.break_end)}).`
      );
      e.statusCode = 400;
      throw e;
    }
  }
  const closedSet = new Set(
    String(sched.closed_hours || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  for (const s of slots) {
    const hourKey = `${s.slotStart.split(":")[0].padStart(2, "0")}:00`;
    if (closedSet.has(hourKey) || closedSet.has(s.slotStart)) {
      const e = new Error(`Court is closed at ${formatTime12h(s.slotStart)} per operating schedule.`);
      e.statusCode = 400;
      throw e;
    }
  }
}

async function checkSlotConflictsAndCapacity(
  client,
  { court, dateISO, slots, bookingType, playerCount, openTime, maxOpenPlay = 16, excludeBookingId = null }
) {
  const blockedRes = await client.query(
    "SELECT * FROM blocked_schedules WHERE court_id = $1 AND block_date = $2",
    [court.id, dateISO]
  );
  const cap = Math.min(16, Number(maxOpenPlay || 16), Number(court.open_play_capacity || 16));

  for (const s of slots) {
    const sMin = toScheduleMinutes(s.slotStart, openTime);
    const hit = blockedRes.rows.find(
      (b) =>
        sMin >= toScheduleMinutes(b.start_time, openTime) &&
        sMin < toScheduleMinutes(b.end_time, openTime)
    );
    if (hit) {
      const e = new Error(`Slot ${formatTime12h(s.slotStart)} is blocked (${hit.reason}).`);
      e.statusCode = 409;
      throw e;
    }

    const existingDetails = await client.query(
      `SELECT bd.booking_id, bd.active_slot_key, b.booking_type, b.player_count, b.booking_reference
       FROM booking_details bd
       JOIN bookings b ON b.id = bd.booking_id
       WHERE bd.court_id = $1 AND bd.slot_date = $2 AND bd.slot_start = $3`,
      [court.id, dateISO, s.slotStart]
    );

    const activeRows = existingDetails.rows.filter(
      (r) =>
        r.active_slot_key !== null &&
        r.active_slot_key !== undefined &&
        (!excludeBookingId || Number(r.booking_id) !== Number(excludeBookingId))
    );

    if (activeRows.length > 0) {
      if (bookingType !== "open_play") {
        const hitRow = activeRows[0];
        const e = new Error(
          `Time slot ${formatTime12h(s.slotStart)}–${formatTime12h(s.slotEnd)} is already reserved (${hitRow.booking_reference}).`
        );
        e.statusCode = 409;
        throw e;
      }

      const exclusiveHit = activeRows.find((r) => r.booking_type !== "open_play");
      if (exclusiveHit) {
        const e = new Error(
          `Time slot ${formatTime12h(s.slotStart)}–${formatTime12h(s.slotEnd)} is already reserved for private Court Rental (${exclusiveHit.booking_reference}).`
        );
        e.statusCode = 409;
        throw e;
      }

      const bookedPlayers = activeRows.reduce((sum, r) => sum + Number(r.player_count || 0), 0);
      if (bookedPlayers + playerCount > cap) {
        const remaining = Math.max(0, cap - bookedPlayers);
        const e = new Error(
          `Time slot ${formatTime12h(s.slotStart)}–${formatTime12h(s.slotEnd)} only has ${remaining} Open Play spot(s) remaining (Max ${cap} players).`
        );
        e.statusCode = 409;
        throw e;
      }
    }
  }
}

async function attachOpenPlayParticipants(rows) {
  const openPlayBookings = rows.filter((b) => b.booking_type === "open_play");
  if (openPlayBookings.length === 0) return rows;

  const participantMap = new Map();
  for (const b of openPlayBookings) {
    const dateISO = toISODate(b.booking_date);
    const key = `${b.court_id}__${dateISO}`;
    if (!participantMap.has(key)) {
      const pRes = await db.query(
        `SELECT DISTINCT b.id, b.booking_reference, b.customer_name, b.player_count,
                b.start_time, b.end_time, b.booking_status
         FROM booking_details bd
         JOIN bookings b ON b.id = bd.booking_id
         WHERE bd.court_id = $1 AND bd.slot_date = $2
           AND bd.active_slot_key IS NOT NULL
           AND b.booking_type = 'open_play'
         ORDER BY b.start_time ASC, b.id ASC`,
        [b.court_id, dateISO]
      );
      participantMap.set(key, pRes.rows);
    }
  }

  return rows.map((b) => {
    if (b.booking_type !== "open_play") return b;
    const key = `${b.court_id}__${toISODate(b.booking_date)}`;
    const allForDay = participantMap.get(key) || [];
    const overlapping = allForDay.filter((p) => p.start_time < b.end_time && p.end_time > b.start_time);
    return {
      ...b,
      open_play_participants: overlapping.map((p) => ({
        booking_reference: p.booking_reference,
        customer_name: p.customer_name,
        player_count: Number(p.player_count || 1),
        start_time: p.start_time,
        end_time: p.end_time,
        booking_status: p.booking_status,
      })),
    };
  });
}

router.get("/public-schedule", async (_req, res) => {
  try {
    const rowsRes = await db.query(
      `SELECT b.id, b.booking_reference, b.booking_type, b.court_id, b.booking_date,
              b.start_time, b.end_time, b.hours_count, b.player_count,
              b.booking_status, b.open_play_batch_id,
              p.payment_status,
              c.name AS court_name, c.court_code, c.environment,
              opb.batch_name
       FROM bookings b
       JOIN courts c ON c.id = b.court_id
       LEFT JOIN payments p ON p.booking_id = b.id
       LEFT JOIN open_play_batches opb ON opb.id = b.open_play_batch_id
       WHERE b.booking_status IN ('Pending', 'Confirmed', 'Completed')
       ORDER BY b.booking_date ASC, b.start_time ASC, b.id ASC`
    );

    const schedule = rowsRes.rows.map((r) => {
      const isBooked =
        r.booking_status === "Confirmed" ||
        r.booking_status === "Completed" ||
        r.payment_status === "Paid";
      const displayStatus = isBooked
        ? "Booked"
        : r.payment_status === "Awaiting Verification"
        ? "Awaiting Verification"
        : "Pending";
      return {
        id: Number(r.id),
        booking_reference: r.booking_reference,
        booking_type: r.booking_type,
        court_id: Number(r.court_id),
        court_name: r.court_name,
        court_code: r.court_code,
        environment: r.environment,
        batch_name: r.batch_name || null,
        booking_date: toISODate(r.booking_date),
        start_time: r.start_time,
        end_time: r.end_time,
        hours_count: Number(r.hours_count || 0),
        player_count: Number(r.player_count || 1),
        booking_status: r.booking_status,
        payment_status: r.payment_status || "Pending",
        status: displayStatus,
      };
    });

    res.json({ bookedSchedule: schedule, todayISO: getManilaNow().dateISO });
  } catch (err) {
    console.error("Public booked schedule error:", err);
    res.status(500).json({ error: "Failed to load booked schedule." });
  }
});

router.get("/open-play", async (req, res) => {
  try {
    const settings = await getSettings();
    const { dateISO: todayISO } = getManilaNow();
    const filterDate = req.query.date ? String(req.query.date).slice(0, 10) : null;

    const rowsRes = await db.query(
      `SELECT b.id, b.booking_reference, b.customer_name, b.court_id, b.booking_date,
              b.start_time, b.end_time, b.hours_count, b.player_count, b.booking_status,
              c.name AS court_name, c.court_code, c.environment, c.open_play_rate, c.open_play_capacity
       FROM bookings b
       JOIN courts c ON c.id = b.court_id
       WHERE b.booking_type = 'open_play'
         AND b.booking_status IN ('Pending', 'Confirmed', 'Completed')
         AND b.booking_date >= $1
       ORDER BY b.booking_date ASC, b.start_time ASC, b.id ASC`,
      [todayISO]
    );

    const maxCapSetting = Math.min(16, Number(settings.open_play_max_players || 16));
    const filtered = rowsRes.rows
      .map((r) => ({
        booking_reference: r.booking_reference,
        customer_name: r.customer_name,
        court_id: Number(r.court_id),
        court_name: r.court_name,
        court_code: r.court_code,
        environment: r.environment,
        booking_date: toISODate(r.booking_date),
        start_time: r.start_time,
        end_time: r.end_time,
        hours_count: Number(r.hours_count || 0),
        player_count: Number(r.player_count || 1),
        booking_status: r.booking_status,
        open_play_rate: Number(r.open_play_rate || 150),
        max_capacity: Math.min(maxCapSetting, Number(r.open_play_capacity || 16)),
      }))
      .filter((r) => !filterDate || r.booking_date === filterDate);

    res.json({ openPlayBookings: filtered });
  } catch (err) {
    console.error("Public open play roster error:", err);
    res.status(500).json({ error: "Failed to load Open Play players." });
  }
});

router.get("/lookup", async (req, res) => {
  try {
    const queryStr = String(req.query.query || "").trim();
    const refsParam = String(req.query.refs || "").trim();

    if (!queryStr && !refsParam) {
      return res.json({ bookings: [] });
    }

    const resBookings = await db.query(
      `SELECT b.*, c.name AS court_name, c.court_code, c.environment, c.hourly_rate, c.open_play_rate,
              p.id AS payment_id, p.payment_method, p.payment_status, p.reference_number, p.receipt_number,
              opb.batch_name
       FROM bookings b
       JOIN courts c ON c.id = b.court_id
       LEFT JOIN payments p ON p.booking_id = b.id
       LEFT JOIN open_play_batches opb ON opb.id = b.open_play_batch_id
       ORDER BY b.booking_date DESC, b.start_time DESC, b.id DESC`
    );

    const refSet = new Set(
      refsParam
        .split(",")
        .map((r) => r.trim().toUpperCase())
        .filter(Boolean)
    );
    const qLower = queryStr.toLowerCase();
    const qNumericId = /^#?\d+$/.test(qLower) ? Number(qLower.replace(/^#/, "")) : null;
    const qNormPhone = normalizePHMobile(queryStr);

    const matched = resBookings.rows.filter((b) => {
      if (queryStr) {
        const bRef = String(b.booking_reference || "").toLowerCase();
        const pRef = String(b.reference_number || "").toLowerCase();
        return (
          bRef === qLower ||
          pRef === qLower ||
          (qNumericId !== null && Number(b.id) === qNumericId) ||
          (qLower.length >= 4 && !qLower.includes("@") && (bRef.endsWith(qLower) || pRef.endsWith(qLower))) ||
          (b.customer_email && b.customer_email.toLowerCase() === qLower) ||
          b.customer_contact === qNormPhone ||
          b.customer_contact.toLowerCase() === qLower
        );
      }
      return refSet.has(b.booking_reference.toUpperCase());
    });

    const bookingsBase = matched.map((b) => ({
      ...b,
      booking_date: toISODate(b.booking_date),
      hours_count: Number(b.hours_count || 0),
      total_amount: Number(b.total_amount || 0),
    }));
    const bookings = await attachOpenPlayParticipants(bookingsBase);

    res.json({ bookings });
  } catch (err) {
    console.error("Booking lookup error:", err);
    res.status(500).json({ error: "Failed to look up bookings." });
  }
});

// Direct Guest Reservation: Court Rental (Time Start -> End) & Open Play (Max 16 Players)
router.post("/", optionalAuth, async (req, res) => {
  try {
    const customerName = String(req.body.customerName || "").trim();
    const customerAddress = String(req.body.customerAddress || "").trim();
    const customerContact = normalizePHMobile(req.body.customerContact);
    const customerEmail = String(req.body.customerEmail || "").trim().toLowerCase();

    const courtId = Number(req.body.courtId);
    const bookingType = String(req.body.bookingType || "court_rental").trim();
    const batchId = req.body.batchId ? Number(req.body.batchId) : null;
    const bookingDate = String(req.body.bookingDate || "").slice(0, 10);
    const startTime = String(req.body.startTime || "").trim();
    const endTime = String(req.body.endTime || "").trim();
    const playerCount = Number(req.body.playerCount || 1);
    const paymentMethod = String(req.body.paymentMethod || "GCash").trim();
    const notes = String(req.body.notes || "").trim();

    if (customerName.length < 2) return res.status(400).json({ error: "Please enter your full Name." });
    if (customerAddress.length < 4) return res.status(400).json({ error: "Please enter your Address." });
    if (!isValidPHMobile(customerContact)) {
      return res.status(400).json({ error: "Contact No. must be a valid Philippine mobile number (+639XXXXXXXXX or 09XXXXXXXXX)." });
    }
    if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      return res.status(400).json({ error: "Please enter a valid Email address." });
    }
    if (!ALLOWED_BOOKING_TYPES.has(bookingType)) {
      return res.status(400).json({ error: "Invalid booking mode. Choose Court Rental or Open Play." });
    }
    if (batchId && bookingType !== "open_play") {
      return res.status(400).json({ error: "Batch sessions are only available for Open Play bookings." });
    }
    const settings = await getSettings();
    const maxOpenPlay = settings.open_play_max_players || MAX_OPEN_PLAY_PLAYERS;

    if (bookingType === "open_play" && (!Number.isInteger(playerCount) || playerCount < 1 || playerCount > maxOpenPlay)) {
      return res.status(400).json({ error: `Open Play player count must be between 1 and ${maxOpenPlay}.` });
    }
    if (!courtId || !/^\d{4}-\d{2}-\d{2}$/.test(bookingDate) || (!batchId && (!/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime)))) {
      return res.status(400).json({ error: "Court, booking date, Time Start, and Time End are required." });
    }
    if (!ALLOWED_METHODS.has(paymentMethod) || !settings.enabled_payment_methods_list.includes(paymentMethod)) {
      return res.status(400).json({ error: `Payment method "${paymentMethod}" is currently disabled or invalid.` });
    }

    const { dateISO: todayISO, timeHM: nowHM, dateObj: nowManila } = getManilaNow();
    const maxBookingDate = addDaysISO(todayISO, settings.advance_booking_days);
    if (bookingDate < todayISO) {
      return res.status(400).json({ error: "Cannot book a past date (Asia/Manila)." });
    }
    if (bookingDate > maxBookingDate) {
      return res.status(400).json({ error: `Advance bookings are limited to ${settings.advance_booking_days} days ahead.` });
    }

    const finalPlayerCount = bookingType === "open_play" ? playerCount : Math.max(1, Number.isFinite(playerCount) ? playerCount : 1);

    const result = await db.withTransaction(async (client) => {
      const courtRes = await client.query("SELECT * FROM courts WHERE id = $1", [courtId]);
      if (courtRes.rows.length === 0 || !courtRes.rows[0].is_active) {
        const e = new Error("Selected court is unavailable or disabled.");
        e.statusCode = 400;
        throw e;
      }
      const court = courtRes.rows[0];

      const dow = getDayOfWeekManila(bookingDate);
      const schedRes = await client.query(
        "SELECT * FROM court_schedules WHERE court_id = $1 AND day_of_week = $2",
        [courtId, dow]
      );
      const sched = schedRes.rows[0];
      if (!sched || !sched.is_open) {
        const e = new Error("Court is closed on the selected day.");
        e.statusCode = 400;
        throw e;
      }

      const openTime = sched.open_time || "04:00";
      const batchRowsRes = await client.query(
        `SELECT * FROM open_play_batches WHERE court_id = $1 AND is_active = TRUE`,
        [courtId]
      );
      const activeBatches = batchRowsRes.rows.filter((b) => batchAppliesToDate(b, bookingDate, dow));

      let selectedBatch = null;
      let effectiveStart = startTime;
      let effectiveEnd = endTime;
      let effectiveMaxOpenPlay = maxOpenPlay;

      if (batchId) {
        selectedBatch = activeBatches.find((b) => Number(b.id) === batchId);
        if (!selectedBatch) {
          const e = new Error("Selected Open Play batch session is not available on this court or date.");
          e.statusCode = 400;
          throw e;
        }
        effectiveStart = selectedBatch.start_time;
        effectiveEnd = selectedBatch.end_time;
        effectiveMaxOpenPlay = Math.min(maxOpenPlay, Number(selectedBatch.max_players || 16), Number(court.open_play_capacity || 16));
        if (finalPlayerCount > effectiveMaxOpenPlay) {
          const e = new Error(`Batch "${selectedBatch.batch_name}" allows up to ${effectiveMaxOpenPlay} players max.`);
          e.statusCode = 400;
          throw e;
        }
        if (toManilaEpochMs(bookingDate, effectiveEnd) <= nowManila.getTime()) {
          const e = new Error("This Open Play batch session has already ended.");
          e.statusCode = 400;
          throw e;
        }
      } else {
        const startMin = toScheduleMinutes(effectiveStart, openTime);
        if (bookingDate === todayISO && startMin < toMinutes(nowHM) - 30) {
          const e = new Error(`Cannot book a past time slot (current Manila time is ${formatTime12h(nowHM)}). Choose an upcoming slot or tomorrow's date.`);
          e.statusCode = 400;
          throw e;
        }
        if (bookingType === "court_rental") {
          const overlapBatch = activeBatches.find((b) =>
            rangesOverlap(effectiveStart, effectiveEnd, b.start_time, b.end_time, openTime)
          );
          if (overlapBatch) {
            const e = new Error(
              `Requested time overlaps scheduled Open Play (${overlapBatch.batch_name}: ${formatTime12h(overlapBatch.start_time)}–${formatTime12h(overlapBatch.end_time)}). Switch to Open Play mode to join.`
            );
            e.statusCode = 409;
            throw e;
          }
        } else {
          const overlapBatch = activeBatches.find((b) =>
            rangesOverlap(effectiveStart, effectiveEnd, b.start_time, b.end_time, openTime)
          );
          if (overlapBatch) {
            effectiveMaxOpenPlay = Math.min(maxOpenPlay, Number(overlapBatch.max_players || 16), Number(court.open_play_capacity || 16));
          }
        }
      }

      const rulesRes = await client.query("SELECT * FROM pricing_rules WHERE is_active = TRUE");
      const bookingRef = `PKL-${bookingDate.slice(0, 4)}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

      const built = buildTimeRangeSlots({
        court,
        dateISO: bookingDate,
        startTime: effectiveStart,
        endTime: effectiveEnd,
        rules: rulesRes.rows,
        bookingType,
        playerCount: finalPlayerCount,
        bookingIdTag: bookingRef,
        openTime,
      });

      if (selectedBatch) {
        const batchTotal = Number((Number(selectedBatch.price_per_person) * finalPlayerCount).toFixed(2));
        const perSlot = Number((batchTotal / built.slots.length).toFixed(2));
        built.totalAmount = batchTotal;
        built.slots = built.slots.map((s) => ({
          ...s,
          slotPrice: perSlot,
          pricingLabel: `${selectedBatch.batch_name} (${finalPlayerCount}p @ ₱${Number(selectedBatch.price_per_person).toFixed(2)}/p)`,
        }));
      }

      validateOperatingAndBreak(
        sched,
        built.slots,
        toScheduleMinutes(built.startTime, openTime),
        toScheduleMinutes(built.endTime, openTime),
        openTime
      );

      await checkSlotConflictsAndCapacity(client, {
        court,
        dateISO: bookingDate,
        slots: built.slots,
        bookingType,
        playerCount: finalPlayerCount,
        openTime,
        maxOpenPlay: effectiveMaxOpenPlay,
      });

      const qrCodeData = await QRCode.toDataURL(
        `${bookingRef}|${court.court_code}|${bookingDate}|${built.startTime}-${built.endTime}|${customerName}`
      );

      const bRes = await client.query(
        `INSERT INTO bookings (
           booking_reference, user_id, customer_name, customer_address, customer_contact, customer_email,
           court_id, booking_type, open_play_batch_id, booking_date, start_time, end_time, duration_minutes, hours_count,
           player_count, booking_status, total_amount, notes, qr_code_data
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'Pending', $16, $17, $18)
         RETURNING *`,
        [
          bookingRef,
          req.user ? req.user.id : null,
          customerName,
          customerAddress,
          customerContact,
          customerEmail,
          courtId,
          bookingType,
          selectedBatch ? selectedBatch.id : null,
          bookingDate,
          built.startTime,
          built.endTime,
          built.durationMinutes,
          built.hoursCount,
          finalPlayerCount,
          built.totalAmount,
          notes,
          qrCodeData,
        ]
      );
      const booking = bRes.rows[0];

      for (const s of built.slots) {
        try {
          await client.query(
            `INSERT INTO booking_details (booking_id, court_id, slot_date, slot_start, slot_end, slot_price, pricing_label, active_slot_key)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [booking.id, courtId, bookingDate, s.slotStart, s.slotEnd, s.slotPrice, s.pricingLabel, s.activeSlotKey]
          );
        } catch (err) {
          if (err.code === "23505" || String(err.message).toLowerCase().includes("unique")) {
            const conflictErr = new Error(`Time slot ${formatTime12h(s.slotStart)}–${formatTime12h(s.slotEnd)} is already reserved.`);
            conflictErr.statusCode = 409;
            throw conflictErr;
          }
          throw err;
        }
      }

      const paymentRef = generatePaymentReference();
      const pRes = await client.query(
        `INSERT INTO payments (booking_id, user_id, payer_name, payer_contact, payer_email, payment_method, payment_status, amount, reference_number, gateway_provider)
         VALUES ($1, $2, $3, $4, $5, $6, 'Pending', $7, $8, $9)
         RETURNING *`,
        [
          booking.id,
          req.user ? req.user.id : null,
          customerName,
          customerContact,
          customerEmail,
          paymentMethod,
          built.totalAmount,
          paymentRef,
          env.paymentProvider,
        ]
      );
      const payment = pRes.rows[0];

      const gatewaySession = await createGatewayCheckoutSession({
        referenceNumber: paymentRef,
        amount: built.totalAmount,
        method: paymentMethod,
        bookingReference: bookingRef,
        settings,
      });

      return { booking, payment, court, slots: built.slots, gatewaySession };
    });

    const summaryLabel = `${result.booking.hours_count} hr(s) (${formatTime12h(result.booking.start_time)}–${formatTime12h(result.booking.end_time)}) = ₱${result.booking.total_amount}`;

    await dispatchNotification({
      userId: req.user ? req.user.id : null,
      title: `Reservation Created (${result.booking.booking_reference})`,
      message: `${result.court.name} on ${formatDateMMDDYYYY(bookingDate)} • ${summaryLabel}. Ref: ${result.payment.reference_number}.`,
      notificationType: "booking_confirmation",
      relatedBookingId: result.booking.id,
      channels: ["in_app", "push", "email", "sms"],
      userEmail: customerEmail,
      userMobile: customerContact,
    });

    await logAudit({
      userId: req.user ? req.user.id : null,
      action: "BOOKING_CREATED",
      entityType: "bookings",
      entityId: result.booking.id,
      details: `${result.booking.booking_reference} [${bookingType}] by ${customerName} (${summaryLabel})`,
      ipAddress: getClientIp(req),
    });

    const [enrichedBooking] = await attachOpenPlayParticipants([
      {
        ...result.booking,
        court_name: result.court.name,
        booking_date: toISODate(result.booking.booking_date),
        hours_count: Number(result.booking.hours_count),
        total_amount: Number(result.booking.total_amount),
      },
    ]);

    res.status(201).json({
      message: "Reservation submitted successfully!",
      booking: enrichedBooking,
      payment: result.payment,
      slots: result.slots,
      gatewaySession: result.gatewaySession,
    });
  } catch (err) {
    const status = err.statusCode || 500;
    if (status >= 500) console.error("Create booking error:", err);
    res.status(status).json({ error: err.message || "Failed to create booking." });
  }
});

router.post("/:id/reschedule", optionalAuth, async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    const newDate = String(req.body.bookingDate || "").slice(0, 10);
    const newStart = String(req.body.startTime || "").trim();
    const newEnd = req.body.endTime ? String(req.body.endTime).trim() : null;
    const newCourtId = req.body.courtId ? Number(req.body.courtId) : null;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate) || !/^\d{2}:\d{2}$/.test(newStart)) {
      return res.status(400).json({ error: "New booking date and start time are required." });
    }

    const isStaff = req.user && (req.user.role === "admin" || req.user.role === "manager");
    const settings = await getSettings();
    const cutoffHours = settings.cancellation_cutoff_hours;

    const updated = await db.withTransaction(async (client) => {
      const bRes = await client.query("SELECT * FROM bookings WHERE id = $1", [bookingId]);
      if (bRes.rows.length === 0) {
        const e = new Error("Booking not found.");
        e.statusCode = 404;
        throw e;
      }
      const booking = bRes.rows[0];

      if (!authorizeGuestOrStaff(req, booking)) {
        const e = new Error("Provide matching Booking Reference and Contact/Email to reschedule.");
        e.statusCode = 403;
        throw e;
      }
      if (booking.booking_status === "Cancelled" || booking.booking_status === "Rejected") {
        const e = new Error("Cancelled or rejected bookings cannot be rescheduled.");
        e.statusCode = 400;
        throw e;
      }
      if (!isStaff && hoursUntilBooking(booking.booking_date, booking.start_time) < cutoffHours) {
        const e = new Error(`Rescheduling must be done at least ${cutoffHours} hours before play.`);
        e.statusCode = 400;
        throw e;
      }

      const targetCourtId = newCourtId || booking.court_id;
      const courtRes = await client.query("SELECT * FROM courts WHERE id = $1", [targetCourtId]);
      if (courtRes.rows.length === 0 || !courtRes.rows[0].is_active) {
        const e = new Error("Target court is unavailable.");
        e.statusCode = 400;
        throw e;
      }
      const court = courtRes.rows[0];

      const dow = getDayOfWeekManila(newDate);
      const schedRes = await client.query(
        "SELECT * FROM court_schedules WHERE court_id = $1 AND day_of_week = $2",
        [targetCourtId, dow]
      );
      const sched = schedRes.rows[0];
      const openTime = sched?.open_time || "04:00";

      const resolvedEnd = newEnd || fromMinutes(toScheduleMinutes(newStart, openTime) + (booking.duration_minutes || 60));
      const rulesRes = await client.query("SELECT * FROM pricing_rules WHERE is_active = TRUE");
      const built = buildTimeRangeSlots({
        court,
        dateISO: newDate,
        startTime: newStart,
        endTime: resolvedEnd,
        rules: rulesRes.rows,
        bookingType: booking.booking_type,
        playerCount: booking.player_count,
        bookingIdTag: booking.booking_reference,
        openTime,
      });

      validateOperatingAndBreak(
        sched,
        built.slots,
        toScheduleMinutes(built.startTime, openTime),
        toScheduleMinutes(built.endTime, openTime),
        openTime
      );

      if (booking.booking_type === "court_rental") {
        const batchRowsRes = await client.query(
          "SELECT * FROM open_play_batches WHERE court_id = $1 AND is_active = TRUE",
          [targetCourtId]
        );
        const overlapBatch = batchRowsRes.rows
          .filter((b) => batchAppliesToDate(b, newDate, dow))
          .find((b) => rangesOverlap(built.startTime, built.endTime, b.start_time, b.end_time, openTime));
        if (overlapBatch) {
          const e = new Error(
            `Cannot reschedule to a scheduled Open Play window (${overlapBatch.batch_name}: ${formatTime12h(overlapBatch.start_time)}–${formatTime12h(overlapBatch.end_time)}).`
          );
          e.statusCode = 409;
          throw e;
        }
      }

      await checkSlotConflictsAndCapacity(client, {
        court,
        dateISO: newDate,
        slots: built.slots,
        bookingType: booking.booking_type,
        playerCount: booking.player_count,
        openTime,
        maxOpenPlay: settings.open_play_max_players,
        excludeBookingId: booking.id,
      });

      await client.query("DELETE FROM booking_details WHERE booking_id = $1", [booking.id]);
      for (const s of built.slots) {
        await client.query(
          `INSERT INTO booking_details (booking_id, court_id, slot_date, slot_start, slot_end, slot_price, pricing_label, active_slot_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [booking.id, targetCourtId, newDate, s.slotStart, s.slotEnd, s.slotPrice, s.pricingLabel, s.activeSlotKey]
        );
      }

      const newQr = await QRCode.toDataURL(
        `${booking.booking_reference}|${court.court_code}|${newDate}|${built.startTime}-${built.endTime}|${booking.customer_name}`
      );
      const updRes = await client.query(
        `UPDATE bookings
         SET court_id = $1, booking_date = $2, start_time = $3, end_time = $4,
             duration_minutes = $5, hours_count = $6, total_amount = $7, qr_code_data = $8, updated_at = NOW()
         WHERE id = $9
         RETURNING *`,
        [
          targetCourtId,
          newDate,
          built.startTime,
          built.endTime,
          built.durationMinutes,
          built.hoursCount,
          built.totalAmount,
          newQr,
          booking.id,
        ]
      );
      await client.query("UPDATE payments SET amount = $1, updated_at = NOW() WHERE booking_id = $2", [
        built.totalAmount,
        booking.id,
      ]);

      return { booking: updRes.rows[0], court };
    });

    await dispatchNotification({
      userId: null,
      title: `Schedule Changed (${updated.booking.booking_reference})`,
      message: `Your reservation moved to ${updated.court.name} on ${formatDateMMDDYYYY(newDate)} ${formatTime12h(updated.booking.start_time)}–${formatTime12h(updated.booking.end_time)}.`,
      notificationType: "schedule_change",
      relatedBookingId: updated.booking.id,
      channels: ["in_app", "push", "email"],
      userEmail: updated.booking.customer_email,
      userMobile: updated.booking.customer_contact,
    });

    await logAudit({
      userId: req.user ? req.user.id : null,
      action: "BOOKING_RESCHEDULED",
      entityType: "bookings",
      entityId: updated.booking.id,
      details: `Rescheduled ${updated.booking.booking_reference} to ${updated.court.court_code} ${newDate} ${updated.booking.start_time}-${updated.booking.end_time}`,
      ipAddress: getClientIp(req),
    });

    res.json({ message: "Booking rescheduled successfully.", booking: updated.booking });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || "Failed to reschedule booking." });
  }
});

router.post("/:id/cancel", optionalAuth, async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    const reason = String(req.body.reason || "Cancelled by customer").trim();
    const isStaff = req.user && (req.user.role === "admin" || req.user.role === "manager");
    const settings = await getSettings();
    const cutoffHours = settings.cancellation_cutoff_hours;

    const cancelled = await db.withTransaction(async (client) => {
      const bRes = await client.query("SELECT * FROM bookings WHERE id = $1", [bookingId]);
      if (bRes.rows.length === 0) {
        const e = new Error("Booking not found.");
        e.statusCode = 404;
        throw e;
      }
      const booking = bRes.rows[0];

      if (!authorizeGuestOrStaff(req, booking)) {
        const e = new Error("Provide matching Booking Reference and Contact/Email to cancel.");
        e.statusCode = 403;
        throw e;
      }
      if (booking.booking_status === "Cancelled") {
        const e = new Error("Booking is already cancelled.");
        e.statusCode = 400;
        throw e;
      }
      const payRes = await client.query(
        "SELECT payment_status FROM payments WHERE booking_id = $1 LIMIT 1",
        [booking.id]
      );
      const payStatus = payRes.rows[0]?.payment_status || "Pending";
      const createdAtMs = booking.created_at ? new Date(booking.created_at).getTime() : 0;
      const withinUnpaidGraceWindow =
        booking.booking_status === "Pending" &&
        payStatus === "Pending" &&
        createdAtMs > 0 &&
        Date.now() - createdAtMs <= 15 * 60 * 1000;

      if (!isStaff && !withinUnpaidGraceWindow && hoursUntilBooking(booking.booking_date, booking.start_time) < cutoffHours) {
        const e = new Error(`Cancellations must be made at least ${cutoffHours} hours before play.`);
        e.statusCode = 400;
        throw e;
      }

      await client.query(
        "UPDATE booking_details SET active_slot_key = NULL WHERE booking_id = $1",
        [booking.id]
      );

      const updRes = await client.query(
        `UPDATE bookings SET booking_status = 'Cancelled', cancelled_reason = $1, updated_at = NOW()
         WHERE id = $2 RETURNING *`,
        [reason, booking.id]
      );

      await client.query(
        `UPDATE payments
         SET payment_status = CASE WHEN payment_status = 'Paid' THEN 'Refunded' ELSE payment_status END,
             remarks = COALESCE(remarks, '') || ' | Booking cancelled',
             updated_at = NOW()
         WHERE booking_id = $1`,
        [booking.id]
      );

      return updRes.rows[0];
    });

    await dispatchNotification({
      userId: null,
      title: `Booking Cancelled (${cancelled.booking_reference})`,
      message: `Your reservation on ${formatDateMMDDYYYY(cancelled.booking_date)} (${formatTime12h(cancelled.start_time)}) was cancelled. Slots released.`,
      notificationType: "booking_cancellation",
      relatedBookingId: cancelled.id,
      channels: ["in_app", "push", "email", "sms"],
      userEmail: cancelled.customer_email,
      userMobile: cancelled.customer_contact,
    });

    await logAudit({
      userId: req.user ? req.user.id : null,
      action: "BOOKING_CANCELLED",
      entityType: "bookings",
      entityId: cancelled.id,
      details: `Cancelled ${cancelled.booking_reference}: ${reason}`,
      ipAddress: getClientIp(req),
    });

    res.json({ message: "Booking cancelled and time slots released.", booking: cancelled });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || "Failed to cancel booking." });
  }
});

module.exports = router;
