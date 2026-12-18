const express = require("express");
const fs = require("fs");
const path = require("path");
const db = require("../db/pool");
const { authenticate, requireRoles, getClientIp } = require("../middleware/auth");
const { uploadPaymentQr, qrUploadDir } = require("../middleware/upload");
const { logAudit } = require("../services/audit");
const { dispatchNotification, broadcastAnnouncement } = require("../services/notifier");
const { generateReceiptNumber } = require("../services/paymentGateway");
const { getSettings, updateSettings, QR_SETTING_KEYS, saveQrBlob, deleteQrBlob } = require("../services/settings");
const {
  getManilaNow,
  addDaysISO,
  toISODate,
  formatDateMMDDYYYY,
  toScheduleMinutes,
  fromMinutes,
  formatTime12h,
} = require("../utils/time");

const router = express.Router();

router.use(authenticate, requireRoles("admin", "manager"));

// 1. Dashboard Overview (Daily Statistics for Today in Asia/Manila)
router.get("/overview", async (_req, res) => {
  try {
    const { dateISO: todayISO } = getManilaNow();

    const todayBookingsRes = await db.query(
      "SELECT COUNT(*)::int AS cnt FROM bookings WHERE booking_date = $1",
      [todayISO]
    );
    const todayConfirmedRes = await db.query(
      "SELECT COUNT(*)::int AS cnt FROM bookings WHERE booking_date = $1 AND booking_status IN ('Confirmed', 'Completed')",
      [todayISO]
    );
    const todayRevenueRes = await db.query(
      `SELECT COALESCE(SUM(p.amount), 0)::numeric AS total
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       WHERE p.payment_status = 'Paid' AND b.booking_date = $1`,
      [todayISO]
    );
    const todayPendingPaymentsRes = await db.query(
      `SELECT COUNT(*)::int AS cnt
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       WHERE p.payment_status IN ('Pending', 'Awaiting Verification')
         AND b.booking_date = $1
         AND b.booking_status NOT IN ('Cancelled', 'Rejected')`,
      [todayISO]
    );
    const courtsRes = await db.query(
      "SELECT COUNT(*)::int AS cnt FROM courts WHERE is_active = TRUE"
    );
    const todayCancelledRes = await db.query(
      "SELECT COUNT(*)::int AS cnt FROM bookings WHERE booking_date = $1 AND booking_status = 'Cancelled'",
      [todayISO]
    );

    res.json({
      todayDate: todayISO,
      metrics: {
        todayBookings: Number(todayBookingsRes.rows[0].cnt),
        todayConfirmed: Number(todayConfirmedRes.rows[0].cnt),
        todayRevenue: Number(todayRevenueRes.rows[0].total),
        todayPendingPayments: Number(todayPendingPaymentsRes.rows[0].cnt),
        availableCourts: Number(courtsRes.rows[0].cnt),
        todayCancelled: Number(todayCancelledRes.rows[0].cnt),
      },
    });
  } catch (err) {
    console.error("Admin overview error:", err);
    res.status(500).json({ error: "Failed to load admin overview." });
  }
});

// 2. Court Management
router.post("/courts", async (req, res) => {
  try {
    const courtCode = String(req.body.courtCode || "").trim().toUpperCase();
    const name = String(req.body.name || "").trim();
    const environment = String(req.body.environment || "Covered").trim();
    const surface = String(req.body.surface || "Tournament Acrylic").trim();
    const description = String(req.body.description || "").trim();
    const hourlyRate = Number(req.body.hourlyRate);
    const openPlayRate = Number(req.body.openPlayRate ?? 150);
    const openPlayCapacity = Math.min(16, Math.max(1, Number(req.body.openPlayCapacity ?? 16)));
    const openTime = String(req.body.openTime || "04:00");
    const closeTime = String(req.body.closeTime || "26:00");
    const breakStart = req.body.breakStart !== undefined ? (req.body.breakStart || null) : "10:00";
    const breakEnd = req.body.breakEnd !== undefined ? (req.body.breakEnd || null) : "15:00";

    if (!courtCode || !name || Number.isNaN(hourlyRate) || hourlyRate < 0) {
      return res.status(400).json({ error: "Valid court code, name, and hourly rate are required." });
    }

    const court = await db.withTransaction(async (client) => {
      const cRes = await client.query(
        `INSERT INTO courts (court_code, name, environment, surface, description, hourly_rate, open_play_rate, open_play_capacity, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE) RETURNING *`,
        [courtCode, name, environment, surface, description, hourlyRate, openPlayRate, openPlayCapacity]
      );
      const created = cRes.rows[0];
      for (let dow = 0; dow <= 6; dow += 1) {
        await client.query(
          `INSERT INTO court_schedules (court_id, day_of_week, open_time, close_time, break_start, break_end, closed_hours, slot_interval_minutes, is_open)
           VALUES ($1, $2, $3, $4, $5, $6, '', 30, TRUE)`,
          [created.id, dow, openTime, closeTime, breakStart, breakEnd]
        );
      }
      return created;
    });

    await logAudit({
      userId: req.user.id,
      action: "COURT_CREATED",
      entityType: "courts",
      entityId: court.id,
      details: `Added court ${court.court_code}: ${court.name} (₱${court.hourly_rate}/hr)`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json({ court });
  } catch (err) {
    if (err.code === "23505" || String(err.message).toLowerCase().includes("unique")) {
      return res.status(409).json({ error: "Court code already exists." });
    }
    res.status(500).json({ error: "Failed to add court." });
  }
});

router.put("/courts/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existingRes = await db.query("SELECT * FROM courts WHERE id = $1", [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: "Court not found." });
    }
    const existing = existingRes.rows[0];

    const name = String(req.body.name ?? existing.name).trim();
    const environment = String(req.body.environment ?? existing.environment).trim();
    const surface = String(req.body.surface ?? existing.surface).trim();
    const description = String(req.body.description ?? existing.description).trim();
    const hourlyRate = req.body.hourlyRate !== undefined ? Number(req.body.hourlyRate) : Number(existing.hourly_rate);
    const openPlayRate = req.body.openPlayRate !== undefined ? Number(req.body.openPlayRate) : Number(existing.open_play_rate || 150);
    const openPlayCapacity = req.body.openPlayCapacity !== undefined
      ? Math.min(16, Math.max(1, Number(req.body.openPlayCapacity)))
      : Math.min(16, Number(existing.open_play_capacity || 16));
    const isActive = req.body.isActive !== undefined ? Boolean(req.body.isActive) : existing.is_active;

    const upd = await db.query(
      `UPDATE courts
       SET name = $1, environment = $2, surface = $3, description = $4, hourly_rate = $5,
           open_play_rate = $6, open_play_capacity = $7, is_active = $8, updated_at = NOW()
       WHERE id = $9 RETURNING *`,
      [name, environment, surface, description, hourlyRate, openPlayRate, openPlayCapacity, isActive, id]
    );

    if (req.body.openTime && req.body.closeTime) {
      await db.query(
        `UPDATE court_schedules SET open_time = $1, close_time = $2, break_start = $3, break_end = $4 WHERE court_id = $5`,
        [req.body.openTime, req.body.closeTime, req.body.breakStart || null, req.body.breakEnd || null, id]
      );
    }

    await logAudit({
      userId: req.user.id,
      action: "COURT_UPDATED",
      entityType: "courts",
      entityId: id,
      details: `Updated ${existing.court_code} (rate=₱${hourlyRate}, active=${isActive})`,
      ipAddress: getClientIp(req),
    });

    res.json({ court: upd.rows[0] });
  } catch (err) {
    console.error("Update court error:", err);
    res.status(500).json({ error: "Failed to update court." });
  }
});

router.delete("/courts/:id", requireRoles("admin"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const bookingsCheck = await db.query("SELECT COUNT(*)::int AS cnt FROM bookings WHERE court_id = $1", [id]);
    if (Number(bookingsCheck.rows[0].cnt) > 0) {
      await db.query("UPDATE courts SET is_active = FALSE, updated_at = NOW() WHERE id = $1", [id]);
      await logAudit({
        userId: req.user.id,
        action: "COURT_ARCHIVED",
        entityType: "courts",
        entityId: id,
        details: `Deactivated court #${id} (has existing booking history)`,
        ipAddress: getClientIp(req),
      });
      return res.json({ message: "Court has existing bookings and was deactivated instead of deleted." });
    }
    await db.query("DELETE FROM courts WHERE id = $1", [id]);
    await logAudit({
      userId: req.user.id,
      action: "COURT_DELETED",
      entityType: "courts",
      entityId: id,
      details: `Deleted court #${id}`,
      ipAddress: getClientIp(req),
    });
    res.json({ message: "Court deleted." });
  } catch (err) {
    console.error("Delete court error:", err);
    res.status(500).json({ error: "Failed to delete court." });
  }
});

// 2b. Time Availability / Open & Close Schedule Management
router.get("/courts/:id/schedule", async (req, res) => {
  try {
    const courtId = Number(req.params.id);
    const schedRes = await db.query(
      "SELECT * FROM court_schedules WHERE court_id = $1 ORDER BY day_of_week ASC",
      [courtId]
    );
    res.json({ schedules: schedRes.rows });
  } catch {
    res.status(500).json({ error: "Failed to load court schedule." });
  }
});

router.put("/courts/:id/schedule", async (req, res) => {
  try {
    const courtId = Number(req.params.id);
    const dayOfWeek = req.body.dayOfWeek; // "all" or 0..6
    const openTime = String(req.body.openTime || "04:00").trim();
    const closeTime = String(req.body.closeTime || "26:00").trim();
    const breakStart = req.body.breakStart ? String(req.body.breakStart).trim() : null;
    const breakEnd = req.body.breakEnd ? String(req.body.breakEnd).trim() : null;
    const isOpen = req.body.isOpen !== undefined ? Boolean(req.body.isOpen) : true;
    const closedHoursArr = Array.isArray(req.body.closedHours)
      ? req.body.closedHours.map((h) => String(h).trim()).filter(Boolean)
      : String(req.body.closedHours || "")
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean);
    const closedHoursStr = Array.from(new Set(closedHoursArr)).join(",");

    if (dayOfWeek === "all" || dayOfWeek === undefined || dayOfWeek === null) {
      await db.query(
        `UPDATE court_schedules
         SET open_time = $1, close_time = $2, break_start = $3, break_end = $4, closed_hours = $5, is_open = $6
         WHERE court_id = $7`,
        [openTime, closeTime, breakStart, breakEnd, closedHoursStr, isOpen, courtId]
      );
    } else {
      const dow = Number(dayOfWeek);
      if (Number.isNaN(dow) || dow < 0 || dow > 6) {
        return res.status(400).json({ error: "dayOfWeek must be 'all' or 0–6." });
      }
      await db.query(
        `UPDATE court_schedules
         SET open_time = $1, close_time = $2, break_start = $3, break_end = $4, closed_hours = $5, is_open = $6
         WHERE court_id = $7 AND day_of_week = $8`,
        [openTime, closeTime, breakStart, breakEnd, closedHoursStr, isOpen, courtId, dow]
      );
    }

    await logAudit({
      userId: req.user.id,
      action: "TIME_AVAILABILITY_UPDATED",
      entityType: "court_schedules",
      entityId: courtId,
      details: `Updated schedule for court #${courtId} (day=${dayOfWeek ?? "all"}, open=${openTime}–${closeTime}, break=${breakStart || "none"}–${breakEnd || "none"}, closedHours=${closedHoursStr || "none"}, isOpen=${isOpen})`,
      ipAddress: getClientIp(req),
    });

    const updated = await db.query(
      "SELECT * FROM court_schedules WHERE court_id = $1 ORDER BY day_of_week ASC",
      [courtId]
    );
    res.json({ message: "Time availability updated.", schedules: updated.rows });
  } catch (err) {
    console.error("Update schedule error:", err);
    res.status(500).json({ error: "Failed to update time availability." });
  }
});

// 2c. Open Play Schedule & Batch Sessions Management
function normalizeBatchInput(body, existing = null) {
  const courtId = Number(body.courtId ?? existing?.court_id);
  const batchName = String(body.batchName ?? existing?.batch_name ?? "").trim();
  const specificDateRaw = body.specificDate !== undefined ? body.specificDate : existing?.specific_date;
  const specificDate = specificDateRaw ? String(specificDateRaw).slice(0, 10) : null;
  const rawDow = body.dayOfWeek !== undefined ? body.dayOfWeek : existing?.day_of_week;
  let dayOfWeek = null;
  if (!specificDate && rawDow !== undefined && rawDow !== null && rawDow !== "" && rawDow !== "all") {
    dayOfWeek = Number(rawDow);
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
      const e = new Error("Day of week must be 'all' or 0–6.");
      e.statusCode = 400;
      throw e;
    }
  }
  const startTimeRaw = String(body.startTime ?? existing?.start_time ?? "").trim();
  const endTimeRaw = String(body.endTime ?? existing?.end_time ?? "").trim();
  if (!courtId || !batchName || !/^\d{2}:\d{2}$/.test(startTimeRaw) || !/^\d{2}:\d{2}$/.test(endTimeRaw)) {
    const e = new Error("Court, Batch Name, Start Time, and End Time are required.");
    e.statusCode = 400;
    throw e;
  }
  if (specificDate && !/^\d{4}-\d{2}-\d{2}$/.test(specificDate)) {
    const e = new Error("Specific date must be YYYY-MM-DD.");
    e.statusCode = 400;
    throw e;
  }
  const sMin = toScheduleMinutes(startTimeRaw, "04:00");
  const eMin = toScheduleMinutes(endTimeRaw, "04:00");
  if (eMin <= sMin || (eMin - sMin) % 30 !== 0) {
    const e = new Error("End time must be after Start time in 30-minute increments.");
    e.statusCode = 400;
    throw e;
  }
  const pricePerPerson = Number(body.pricePerPerson ?? existing?.price_per_person ?? 100);
  if (Number.isNaN(pricePerPerson) || pricePerPerson < 0) {
    const e = new Error("Price per person must be 0 or higher.");
    e.statusCode = 400;
    throw e;
  }
  const maxPlayers = Math.min(16, Math.max(1, Math.round(Number(body.maxPlayers ?? existing?.max_players ?? 16))));
  const skillLevel = String(body.skillLevel ?? existing?.skill_level ?? "All Levels").trim() || "All Levels";
  const notes = String(body.notes ?? existing?.notes ?? "").trim();
  const isActive = body.isActive !== undefined ? Boolean(body.isActive) : (existing ? Boolean(existing.is_active) : true);

  return {
    courtId,
    batchName,
    dayOfWeek,
    specificDate,
    startTime: fromMinutes(sMin),
    endTime: fromMinutes(eMin),
    pricePerPerson: Number(pricePerPerson.toFixed(2)),
    maxPlayers,
    skillLevel,
    notes,
    isActive,
  };
}

router.get("/open-play-batches", async (_req, res) => {
  try {
    const result = await db.query(
      `SELECT opb.*, c.name AS court_name, c.court_code, c.environment
       FROM open_play_batches opb
       JOIN courts c ON c.id = opb.court_id
       ORDER BY opb.court_id ASC, opb.start_time ASC, opb.id ASC`
    );
    res.json({
      batches: result.rows.map((b) => ({
        ...b,
        price_per_person: Number(b.price_per_person),
        max_players: Number(b.max_players),
        specific_date: b.specific_date ? toISODate(b.specific_date) : null,
        label12h: formatTime12h(b.start_time),
        endLabel12h: formatTime12h(b.end_time),
      })),
    });
  } catch (err) {
    console.error("Load admin open play batches error:", err);
    res.status(500).json({ error: "Failed to load Open Play batches." });
  }
});

router.post("/open-play-batches", async (req, res) => {
  try {
    const data = normalizeBatchInput(req.body);
    const courtRes = await db.query("SELECT id, court_code FROM courts WHERE id = $1", [data.courtId]);
    if (courtRes.rows.length === 0) {
      return res.status(404).json({ error: "Selected court not found." });
    }

    const ins = await db.query(
      `INSERT INTO open_play_batches (
         court_id, batch_name, day_of_week, specific_date, start_time, end_time,
         price_per_person, max_players, skill_level, notes, is_active
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        data.courtId,
        data.batchName,
        data.dayOfWeek,
        data.specificDate,
        data.startTime,
        data.endTime,
        data.pricePerPerson,
        data.maxPlayers,
        data.skillLevel,
        data.notes,
        data.isActive,
      ]
    );
    const created = ins.rows[0];
    await logAudit({
      userId: req.user.id,
      action: "OPEN_PLAY_BATCH_CREATED",
      entityType: "open_play_batches",
      entityId: created.id,
      details: `Created Open Play batch "${created.batch_name}" on ${courtRes.rows[0].court_code} (${formatTime12h(created.start_time)}–${formatTime12h(created.end_time)}, ₱${created.price_per_person}/p, max ${created.max_players})`,
      ipAddress: getClientIp(req),
    });
    res.status(201).json({ message: "Open Play batch session created.", batch: created });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || "Failed to create Open Play batch." });
  }
});

router.put("/open-play-batches/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    const exRes = await db.query("SELECT * FROM open_play_batches WHERE id = $1", [id]);
    if (exRes.rows.length === 0) {
      return res.status(404).json({ error: "Open Play batch not found." });
    }
    const data = normalizeBatchInput(req.body, exRes.rows[0]);
    const upd = await db.query(
      `UPDATE open_play_batches
       SET court_id = $1, batch_name = $2, day_of_week = $3, specific_date = $4,
           start_time = $5, end_time = $6, price_per_person = $7, max_players = $8,
           skill_level = $9, notes = $10, is_active = $11, updated_at = NOW()
       WHERE id = $12
       RETURNING *`,
      [
        data.courtId,
        data.batchName,
        data.dayOfWeek,
        data.specificDate,
        data.startTime,
        data.endTime,
        data.pricePerPerson,
        data.maxPlayers,
        data.skillLevel,
        data.notes,
        data.isActive,
        id,
      ]
    );
    await logAudit({
      userId: req.user.id,
      action: "OPEN_PLAY_BATCH_UPDATED",
      entityType: "open_play_batches",
      entityId: id,
      details: `Updated Open Play batch "${data.batchName}" (${formatTime12h(data.startTime)}–${formatTime12h(data.endTime)}, active=${data.isActive})`,
      ipAddress: getClientIp(req),
    });
    res.json({ message: "Open Play batch updated.", batch: upd.rows[0] });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || "Failed to update Open Play batch." });
  }
});

router.delete("/open-play-batches/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    const del = await db.query("DELETE FROM open_play_batches WHERE id = $1 RETURNING id, batch_name", [id]);
    if (del.rows.length === 0) {
      return res.status(404).json({ error: "Open Play batch not found." });
    }
    await logAudit({
      userId: req.user.id,
      action: "OPEN_PLAY_BATCH_DELETED",
      entityType: "open_play_batches",
      entityId: id,
      details: `Deleted Open Play batch "${del.rows[0].batch_name}"`,
      ipAddress: getClientIp(req),
    });
    res.json({ message: "Open Play batch deleted." });
  } catch (err) {
    console.error("Delete Open Play batch error:", err);
    res.status(500).json({ error: "Failed to delete Open Play batch." });
  }
});

// 3. Pricing Rules & Blocked Schedules
router.get("/pricing-rules", async (_req, res) => {
  const result = await db.query("SELECT * FROM pricing_rules ORDER BY id DESC");
  res.json({ pricingRules: result.rows });
});

router.post("/pricing-rules", async (req, res) => {
  try {
    const ruleName = String(req.body.ruleName || "").trim();
    const ruleType = String(req.body.ruleType || "holiday");
    const courtId = req.body.courtId ? Number(req.body.courtId) : null;
    const specificDate = req.body.specificDate ? String(req.body.specificDate).slice(0, 10) : null;
    const startTime = req.body.startTime ? String(req.body.startTime).trim() : null;
    const endTime = req.body.endTime ? String(req.body.endTime).trim() : null;
    const multiplier = Number(req.body.multiplier || 1.0);

    if (!ruleName) return res.status(400).json({ error: "Rule name is required." });

    const ins = await db.query(
      `INSERT INTO pricing_rules (court_id, rule_name, rule_type, specific_date, start_time, end_time, multiplier, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE) RETURNING *`,
      [courtId, ruleName, ruleType, specificDate, startTime, endTime, multiplier]
    );
    await logAudit({
      userId: req.user.id,
      action: "PRICING_RULE_CREATED",
      entityType: "pricing_rules",
      entityId: ins.rows[0].id,
      details: `Created rule "${ruleName}" (${ruleType}, x${multiplier})`,
      ipAddress: getClientIp(req),
    });
    res.status(201).json({ pricingRule: ins.rows[0] });
  } catch (err) {
    console.error("Create pricing rule error:", err);
    res.status(500).json({ error: "Failed to create pricing rule." });
  }
});

router.delete("/pricing-rules/:id", async (req, res) => {
  await db.query("DELETE FROM pricing_rules WHERE id = $1", [Number(req.params.id)]);
  res.json({ message: "Pricing rule deleted." });
});

router.get("/blocked-schedules", async (_req, res) => {
  const result = await db.query(
    `SELECT bs.*, c.name AS court_name, c.court_code
     FROM blocked_schedules bs
     JOIN courts c ON c.id = bs.court_id
     ORDER BY bs.block_date DESC, bs.start_time ASC`
  );
  res.json({
    blockedSchedules: result.rows.map((r) => ({ ...r, block_date: toISODate(r.block_date) })),
  });
});

router.post("/blocked-schedules", async (req, res) => {
  try {
    const courtId = Number(req.body.courtId);
    const blockDate = String(req.body.blockDate || "").slice(0, 10);
    const startTime = String(req.body.startTime || "").trim();
    const endTime = String(req.body.endTime || "").trim();
    const reason = String(req.body.reason || "").trim();
    const blockType = String(req.body.blockType || "maintenance");

    if (!courtId || !blockDate || !startTime || !endTime || !reason) {
      return res.status(400).json({ error: "Court, date, start/end time, and reason are required." });
    }

    const ins = await db.query(
      `INSERT INTO blocked_schedules (court_id, block_date, start_time, end_time, reason, block_type, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [courtId, blockDate, startTime, endTime, reason, blockType, req.user.id]
    );
    await logAudit({
      userId: req.user.id,
      action: "SCHEDULE_BLOCKED",
      entityType: "blocked_schedules",
      entityId: ins.rows[0].id,
      details: `Blocked court #${courtId} on ${blockDate} ${startTime}-${endTime} (${reason})`,
      ipAddress: getClientIp(req),
    });
    res.status(201).json({ blockedSchedule: ins.rows[0] });
  } catch (err) {
    console.error("Block schedule error:", err);
    res.status(500).json({ error: "Failed to block schedule." });
  }
});

router.delete("/blocked-schedules/:id", async (req, res) => {
  await db.query("DELETE FROM blocked_schedules WHERE id = $1", [Number(req.params.id)]);
  res.json({ message: "Schedule unblocked." });
});

// 4. Booking Management (Reads Guest Details directly from bookings)
router.get("/bookings", async (req, res) => {
  try {
    const search = String(req.query.search || "").trim().toLowerCase();
    const status = String(req.query.status || "all");

    const rows = await db.query(
      `SELECT b.*, c.name AS court_name, c.court_code,
              p.id AS payment_id, p.payment_method, p.payment_status, p.reference_number, p.receipt_number
       FROM bookings b
       JOIN courts c ON c.id = b.court_id
       LEFT JOIN payments p ON p.booking_id = b.id
       ORDER BY b.created_at DESC`
    );

    const filtered = rows.rows
      .map((r) => ({ ...r, booking_date: toISODate(r.booking_date), total_amount: Number(r.total_amount) }))
      .filter((r) => {
        if (status !== "all" && r.booking_status !== status) return false;
        if (!search) return true;
        return `${r.booking_reference} ${r.customer_name} ${r.customer_address} ${r.customer_email} ${r.customer_contact} ${r.court_name} ${r.booking_date}`
          .toLowerCase()
          .includes(search);
      });

    res.json({ bookings: filtered });
  } catch (err) {
    console.error("Admin bookings error:", err);
    res.status(500).json({ error: "Failed to load bookings." });
  }
});

router.put("/bookings/:id/status", async (req, res) => {
  try {
    const id = Number(req.params.id);
    const status = String(req.body.status || "");
    const reason = String(req.body.reason || "Updated by administrator").trim();
    if (!["Confirmed", "Rejected", "Cancelled", "Completed"].includes(status)) {
      return res.status(400).json({ error: "Invalid booking status." });
    }

    const updated = await db.withTransaction(async (client) => {
      if (status === "Confirmed") {
        const payCheck = await client.query(
          `SELECT p.id, p.payment_status,
                  (SELECT COUNT(*) FROM payment_proofs pp WHERE pp.payment_id = p.id) AS proof_cnt
           FROM payments p
           WHERE p.booking_id = $1`,
          [id]
        );
        const payRow = payCheck.rows[0];
        if (!payRow || (payRow.payment_status !== "Paid" && Number(payRow.proof_cnt || 0) === 0)) {
          const e = new Error(
            "Cannot mark as Booked until the customer uploads a proof of payment image and payment is verified."
          );
          e.statusCode = 400;
          throw e;
        }
      }
      if (status === "Rejected" || status === "Cancelled") {
        await client.query("UPDATE booking_details SET active_slot_key = NULL WHERE booking_id = $1", [id]);
      }
      const resUpd = await client.query(
        `UPDATE bookings SET booking_status = $1, cancelled_reason = $2, updated_at = NOW()
         WHERE id = $3 RETURNING *`,
        [status, status === "Confirmed" || status === "Completed" ? null : reason, id]
      );
      return resUpd.rows[0];
    });

    if (!updated) return res.status(404).json({ error: "Booking not found." });

    await dispatchNotification({
      userId: null,
      title: `Booking ${status} (${updated.booking_reference})`,
      message: `Your reservation on ${formatDateMMDDYYYY(updated.booking_date)} (${updated.start_time}–${updated.end_time}) is now ${status}.`,
      notificationType: status === "Confirmed" ? "booking_confirmation" : "booking_cancellation",
      relatedBookingId: updated.id,
      channels: ["in_app", "push", "email"],
      userEmail: updated.customer_email,
      userMobile: updated.customer_contact,
    });

    await logAudit({
      userId: req.user.id,
      action: `BOOKING_${status.toUpperCase()}`,
      entityType: "bookings",
      entityId: id,
      details: `${updated.booking_reference} marked ${status}`,
      ipAddress: getClientIp(req),
    });

    res.json({ booking: updated });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error("Update booking status error:", err);
    res.status(500).json({ error: "Failed to update booking status." });
  }
});

// 5. Payment Management
router.get("/payments", async (_req, res) => {
  try {
    const resPay = await db.query(
      `SELECT p.*, b.booking_reference, b.booking_date, b.start_time, b.end_time, b.booking_status,
              b.customer_name, b.customer_address, c.name AS court_name
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       JOIN courts c ON c.id = b.court_id
       ORDER BY p.created_at DESC`
    );
    const proofs = await db.query("SELECT * FROM payment_proofs ORDER BY uploaded_at DESC");

    const payments = resPay.rows.map((p) => ({
      ...p,
      amount: Number(p.amount),
      booking_date: toISODate(p.booking_date),
      proofs: proofs.rows.filter((pr) => Number(pr.payment_id) === Number(p.id)),
    }));
    res.json({ payments });
  } catch (err) {
    console.error("Admin payments error:", err);
    res.status(500).json({ error: "Failed to load payments." });
  }
});

router.post("/payments/:id/verify", async (req, res) => {
  try {
    const paymentId = Number(req.params.id);
    const decision = String(req.body.status || "");
    const remarks = String(req.body.remarks || "").trim();

    if (!["Paid", "Rejected", "Refunded"].includes(decision)) {
      return res.status(400).json({ error: "Decision must be Paid, Rejected, or Refunded." });
    }

    const result = await db.withTransaction(async (client) => {
      const pRes = await client.query("SELECT * FROM payments WHERE id = $1", [paymentId]);
      if (pRes.rows.length === 0) {
        const e = new Error("Payment not found.");
        e.statusCode = 404;
        throw e;
      }
      const payment = pRes.rows[0];
      if (decision === "Paid") {
        const proofCountRes = await client.query(
          "SELECT COUNT(*) AS cnt FROM payment_proofs WHERE payment_id = $1",
          [paymentId]
        );
        if (Number(proofCountRes.rows[0]?.cnt || 0) === 0) {
          const e = new Error(
            "Cannot mark as Booked/Paid until the customer uploads a proof of payment image."
          );
          e.statusCode = 400;
          throw e;
        }
      }
      const receiptNumber = decision === "Paid" ? (payment.receipt_number || generateReceiptNumber()) : payment.receipt_number;

      const updPay = await client.query(
        `UPDATE payments
         SET payment_status = $1, receipt_number = $2, verified_by = $3, verified_at = NOW(),
             remarks = COALESCE($4, remarks), updated_at = NOW()
         WHERE id = $5 RETURNING *`,
        [decision, receiptNumber, req.user.id, remarks || null, paymentId]
      );

      if (decision === "Paid") {
        await client.query(
          "UPDATE bookings SET booking_status = 'Confirmed', updated_at = NOW() WHERE id = $1",
          [payment.booking_id]
        );
      } else if (decision === "Rejected") {
        await client.query(
          "UPDATE booking_details SET active_slot_key = NULL WHERE booking_id = $1",
          [payment.booking_id]
        );
        await client.query(
          "UPDATE bookings SET booking_status = 'Rejected', cancelled_reason = $1, updated_at = NOW() WHERE id = $2",
          [remarks || "Payment rejected", payment.booking_id]
        );
      }

      return updPay.rows[0];
    });

    await dispatchNotification({
      userId: null,
      title: `Payment ${decision} (${result.reference_number})`,
      message:
        decision === "Paid"
          ? `Your payment of ₱${result.amount} is verified! Official Receipt: ${result.receipt_number}.`
          : `Your payment ${result.reference_number} was marked ${decision}. ${remarks}`,
      notificationType: "payment_confirmation",
      relatedBookingId: result.booking_id,
      channels: ["in_app", "push", "email", "sms"],
      userEmail: result.payer_email,
      userMobile: result.payer_contact,
    });

    await logAudit({
      userId: req.user.id,
      action: `PAYMENT_${decision.toUpperCase()}`,
      entityType: "payments",
      entityId: paymentId,
      details: `Payment ${result.reference_number} marked ${decision} (Receipt: ${result.receipt_number || "N/A"})`,
      ipAddress: getClientIp(req),
    });

    res.json({ message: `Payment marked ${decision}.`, payment: result });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || "Payment verification failed." });
  }
});

router.post("/payments/cash", async (req, res) => {
  try {
    const paymentId = Number(req.body.paymentId);
    const remarks = String(req.body.remarks || "Cash received at front desk").trim();
    const receiptNumber = generateReceiptNumber();

    const upd = await db.withTransaction(async (client) => {
      const pRes = await client.query(
        `UPDATE payments
         SET payment_method = 'Cash Payment', payment_status = 'Paid', receipt_number = $1,
             verified_by = $2, verified_at = NOW(), remarks = $3, updated_at = NOW()
         WHERE id = $4 RETURNING *`,
        [receiptNumber, req.user.id, remarks, paymentId]
      );
      if (pRes.rows.length === 0) return null;
      await client.query(
        "UPDATE bookings SET booking_status = 'Confirmed', updated_at = NOW() WHERE id = $1",
        [pRes.rows[0].booking_id]
      );
      return pRes.rows[0];
    });

    if (!upd) return res.status(404).json({ error: "Payment not found." });

    await logAudit({
      userId: req.user.id,
      action: "CASH_PAYMENT_RECORDED",
      entityType: "payments",
      entityId: paymentId,
      details: `Recorded cash payment ${upd.reference_number} (Receipt ${receiptNumber})`,
      ipAddress: getClientIp(req),
    });

    res.json({ message: "Cash payment recorded.", payment: upd });
  } catch (err) {
    console.error("Cash payment error:", err);
    res.status(500).json({ error: "Failed to record cash payment." });
  }
});

// 6. Customer Directory (Aggregated from Guest Reservations) & Staff Accounts
router.get("/customers", async (_req, res) => {
  try {
    const bRes = await db.query(
      `SELECT customer_name, customer_address, customer_contact, customer_email,
              booking_status, total_amount, booking_date
       FROM bookings
       ORDER BY created_at DESC`
    );

    const guestMap = new Map();
    for (const row of bRes.rows) {
      const key = `${String(row.customer_email || "").toLowerCase()}__${row.customer_contact}`;
      if (!guestMap.has(key)) {
        guestMap.set(key, {
          customer_name: row.customer_name,
          customer_address: row.customer_address,
          customer_contact: row.customer_contact,
          customer_email: row.customer_email,
          booking_count: 0,
          total_spent: 0,
          last_booking_date: toISODate(row.booking_date),
        });
      }
      const entry = guestMap.get(key);
      entry.booking_count += 1;
      if (row.booking_status !== "Cancelled" && row.booking_status !== "Rejected") {
        entry.total_spent += Number(row.total_amount);
      }
    }

    const staffRes = await db.query(
      `SELECT u.id, u.full_name, u.mobile_number, u.email, u.is_active, r.name AS role
       FROM users u JOIN roles r ON r.id = u.role_id ORDER BY u.id ASC`
    );

    res.json({
      customers: Array.from(guestMap.values()),
      staff: staffRes.rows,
    });
  } catch (err) {
    console.error("Customers error:", err);
    res.status(500).json({ error: "Failed to load customer records." });
  }
});

// 7. Reports
router.get("/reports", async (_req, res) => {
  try {
    const { dateISO: todayISO } = getManilaNow();
    const weekStartISO = addDaysISO(todayISO, -6);
    const monthPrefix = todayISO.slice(0, 7);
    const yearPrefix = todayISO.slice(0, 4);

    const paidRes = await db.query(
      `SELECT p.amount, p.payment_method, b.booking_date, b.court_id, b.duration_minutes
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       WHERE p.payment_status = 'Paid'`
    );

    let dailyRevenue = 0;
    let weeklyRevenue = 0;
    let monthlyRevenue = 0;
    let annualRevenue = 0;
    const byMethod = {};

    for (const row of paidRes.rows) {
      const amt = Number(row.amount);
      const bDate = toISODate(row.booking_date);
      if (bDate === todayISO) dailyRevenue += amt;
      if (bDate >= weekStartISO && bDate <= todayISO) weeklyRevenue += amt;
      if (bDate.startsWith(monthPrefix)) monthlyRevenue += amt;
      if (bDate.startsWith(yearPrefix)) annualRevenue += amt;
      byMethod[row.payment_method] = (byMethod[row.payment_method] || 0) + amt;
    }

    const courtsRes = await db.query("SELECT id, court_code, name FROM courts ORDER BY id ASC");
    const bookingsRes = await db.query(
      "SELECT court_id, booking_date, booking_status, duration_minutes FROM bookings"
    );

    const statusStats = { Confirmed: 0, Pending: 0, Cancelled: 0, Rejected: 0, Completed: 0 };
    const bookingsByPeriod = { daily: 0, weekly: 0, monthly: 0, annual: 0 };
    const courtHours = {};
    for (const b of bookingsRes.rows) {
      statusStats[b.booking_status] = (statusStats[b.booking_status] || 0) + 1;
      const bDate = toISODate(b.booking_date);
      if (b.booking_status !== "Cancelled" && b.booking_status !== "Rejected") {
        if (bDate === todayISO) bookingsByPeriod.daily += 1;
        if (bDate >= weekStartISO && bDate <= todayISO) bookingsByPeriod.weekly += 1;
        if (bDate.startsWith(monthPrefix)) bookingsByPeriod.monthly += 1;
        if (bDate.startsWith(yearPrefix)) bookingsByPeriod.annual += 1;
      }
      if (b.booking_status === "Confirmed" || b.booking_status === "Completed") {
        courtHours[b.court_id] = (courtHours[b.court_id] || 0) + Number(b.duration_minutes) / 60;
      }
    }

    const courtUtilization = courtsRes.rows.map((c) => {
      const bookedHours = Number((courtHours[c.id] || 0).toFixed(1));
      const pct = Math.min(100, Math.round((bookedHours / 16) * 100));
      return {
        courtId: c.id,
        courtCode: c.court_code,
        courtName: c.name,
        bookedHours,
        utilizationPct: pct,
      };
    });

    res.json({
      revenue: {
        daily: Number(dailyRevenue.toFixed(2)),
        weekly: Number(weeklyRevenue.toFixed(2)),
        monthly: Number(monthlyRevenue.toFixed(2)),
        annual: Number(annualRevenue.toFixed(2)),
      },
      bookingsByPeriod,
      paymentByMethod: byMethod,
      bookingStatistics: statusStats,
      courtUtilization,
    });
  } catch (err) {
    console.error("Reports error:", err);
    res.status(500).json({ error: "Failed to generate reports." });
  }
});

// 8. Announcements & Reminders
router.post("/announcements", async (req, res) => {
  try {
    const title = String(req.body.title || "").trim();
    const body = String(req.body.body || "").trim();
    const category = String(req.body.category || "promotion");
    if (!title || !body) {
      return res.status(400).json({ error: "Title and message body are required." });
    }

    const result = await broadcastAnnouncement({
      title,
      body,
      category,
      createdBy: req.user.id,
    });

    await logAudit({
      userId: req.user.id,
      action: "ANNOUNCEMENT_BROADCAST",
      entityType: "announcements",
      entityId: result.announcement.id,
      details: `Published "${title}" to ${result.recipientsCount} recipients`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json(result);
  } catch (err) {
    console.error("Announcement error:", err);
    res.status(500).json({ error: "Failed to publish announcement." });
  }
});

router.post("/reminders/send", async (_req, res) => {
  try {
    const { dateISO: todayISO } = getManilaNow();
    const tomorrowISO = addDaysISO(todayISO, 1);

    const upcoming = await db.query(
      `SELECT b.*, c.name AS court_name
       FROM bookings b
       JOIN courts c ON c.id = b.court_id
       WHERE b.booking_status = 'Confirmed' AND b.booking_date IN ($1, $2)`,
      [todayISO, tomorrowISO]
    );

    for (const b of upcoming.rows) {
      await dispatchNotification({
        userId: null,
        title: `Upcoming Match Reminder (${b.booking_reference})`,
        message: `Reminder: ${b.court_name} on ${formatDateMMDDYYYY(b.booking_date)} at ${b.start_time}–${b.end_time}.`,
        notificationType: "upcoming_reminder",
        relatedBookingId: b.id,
        channels: ["in_app", "push", "sms"],
        userEmail: b.customer_email,
        userMobile: b.customer_contact,
      });
    }

    res.json({ message: `Sent ${upcoming.rows.length} reservation reminders.` });
  } catch (err) {
    console.error("Reminders error:", err);
    res.status(500).json({ error: "Failed to dispatch reminders." });
  }
});

// 9. Audit Logs & Database Backup / Recovery
router.get("/audit-logs", async (_req, res) => {
  try {
    const result = await db.query(
      `SELECT al.*, u.full_name, u.email
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.user_id
       ORDER BY al.created_at DESC LIMIT 100`
    );
    res.json({ auditLogs: result.rows });
  } catch (err) {
    console.error("Audit logs error:", err);
    res.status(500).json({ error: "Failed to load audit logs." });
  }
});

router.get("/backup", requireRoles("admin"), async (req, res) => {
  try {
    const tables = [
      "roles",
      "users",
      "courts",
      "court_schedules",
      "pricing_rules",
      "blocked_schedules",
      "bookings",
      "booking_details",
      "payments",
      "payment_proofs",
      "notifications",
      "announcements",
      "audit_logs",
      "app_settings",
      "open_play_batches",
    ];
    const snapshot = {
      exportedAt: new Date().toISOString(),
      timezone: "Asia/Manila",
      tables: {},
    };
    for (const t of tables) {
      const orderCol = t === "app_settings" ? "setting_key" : "id";
      const r = await db.query(`SELECT * FROM ${t} ORDER BY ${orderCol} ASC`);
      snapshot.tables[t] = r.rows;
    }

    await logAudit({
      userId: req.user.id,
      action: "DATABASE_BACKUP",
      entityType: "system",
      entityId: "backup",
      details: "Exported full JSON database backup snapshot",
      ipAddress: getClientIp(req),
    });

    res.setHeader("Content-Disposition", `attachment; filename="pickleball-ph-backup-${getManilaNow().dateISO}.json"`);
    res.json(snapshot);
  } catch (err) {
    console.error("Backup error:", err);
    res.status(500).json({ error: "Backup export failed." });
  }
});

router.post("/restore", requireRoles("admin"), async (req, res) => {
  try {
    const payload = req.body;
    if (!payload || !payload.tables || !Array.isArray(payload.tables.courts)) {
      return res.status(400).json({ error: "Invalid backup snapshot format." });
    }
    await logAudit({
      userId: req.user.id,
      action: "DATABASE_RESTORE_VALIDATED",
      entityType: "system",
      entityId: "restore",
      details: `Validated backup snapshot exported at ${payload.exportedAt || "unknown"} (${payload.tables.courts.length} courts, ${(payload.tables.bookings || []).length} bookings)`,
      ipAddress: getClientIp(req),
    });
    res.json({
      message: "Backup snapshot validated and recovery check logged.",
      summary: {
        courts: payload.tables.courts.length,
        bookings: (payload.tables.bookings || []).length,
        users: (payload.tables.users || []).length,
      },
    });
  } catch {
    res.status(500).json({ error: "Restore check failed." });
  }
});

// 10. Web App Settings Management
async function cleanupReplacedQrFiles(previousSettings, nextSettings) {
  if (!previousSettings || !nextSettings) return;
  const activeUrls = new Set(Object.values(QR_SETTING_KEYS).map((k) => nextSettings[k]).filter(Boolean));
  for (const key of Object.values(QR_SETTING_KEYS)) {
    const oldUrl = previousSettings[key];
    if (oldUrl && oldUrl !== nextSettings[key] && !activeUrls.has(oldUrl)) {
      const safeName = path.basename(oldUrl);
      const target = path.join(qrUploadDir, safeName);
      if (fs.existsSync(target)) {
        try {
          fs.unlinkSync(target);
        } catch {
          // Ignore file unlink failures
        }
      }
      await deleteQrBlob(safeName);
    }
  }
}

router.get("/settings", async (_req, res) => {
  try {
    const settings = await getSettings();
    res.json({ settings });
  } catch {
    res.status(500).json({ error: "Failed to load web app settings." });
  }
});

router.put("/settings", async (req, res) => {
  try {
    const previous = await getSettings();
    const updated = await updateSettings(req.body || {});
    await cleanupReplacedQrFiles(previous, updated);
    await logAudit({
      userId: req.user.id,
      action: "APP_SETTINGS_UPDATED",
      entityType: "app_settings",
      entityId: "global",
      details: `Updated web app settings (name="${updated.app_name}", cutoff=${updated.cancellation_cutoff_hours}h, advance=${updated.advance_booking_days}d)`,
      ipAddress: getClientIp(req),
    });
    res.json({ message: "Web app settings saved to database.", settings: updated });
  } catch (err) {
    console.error("Update settings error:", err);
    res.status(500).json({ error: "Failed to save web app settings." });
  }
});

router.post(
  "/settings/payment-qr",
  (req, res, next) => {
    uploadPaymentQr.single("qrImage")(req, res, (err) => {
      if (err) {
        return res.status(400).json({ error: err.message || "QR image upload failed." });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      const methodKey = String(req.body.method || "").trim().toLowerCase();
      const settingKey = QR_SETTING_KEYS[methodKey];
      if (!settingKey) {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ error: "Invalid payment method. Choose gcash, maya, or bank." });
      }
      if (!req.file) {
        return res.status(400).json({ error: "Please attach a PNG, JPG, or WEBP QR code image." });
      }

      const previous = await getSettings();
      const imageUrl = `/api/settings/payment-qr/${req.file.filename}`;
      if (fs.existsSync(req.file.path)) {
        const b64 = fs.readFileSync(req.file.path).toString("base64");
        await saveQrBlob(req.file.filename, req.file.mimetype, b64);
      }
      const updated = await updateSettings({ [settingKey]: imageUrl });
      await cleanupReplacedQrFiles(previous, updated);

      await logAudit({
        userId: req.user.id,
        action: "PAYMENT_QR_UPLOADED",
        entityType: "app_settings",
        entityId: settingKey,
        details: `Uploaded ${methodKey.toUpperCase()} QR image (${req.file.originalname})`,
        ipAddress: getClientIp(req),
      });

      res.json({
        message: `${methodKey.toUpperCase()} QR code image uploaded and saved.`,
        method: methodKey,
        settingKey,
        imageUrl,
        settings: updated,
      });
    } catch (err) {
      console.error("Upload payment QR error:", err);
      res.status(500).json({ error: "Failed to save payment QR image." });
    }
  }
);

// 11. Admin & Management QR Code Scanner Lookup & Fast Confirmation
router.post("/bookings/scan-qr", async (req, res) => {
  try {
    const rawPayload = String(req.body.qrPayload || "").trim();
    if (!rawPayload) {
      return res.status(400).json({ error: "QR code payload or booking reference is required." });
    }

    const parts = rawPayload.split("|").map((p) => p.trim());
    const primaryToken = parts[0] || rawPayload;
    const qrCourtCode = parts[1] || null;
    const qrDate = parts[2] || null;
    const qrTimeRange = parts[3] || null;
    const numericId = /^#?\d+$/.test(primaryToken) ? Number(primaryToken.replace(/^#/, "")) : null;

    const bRes = await db.query(
      `SELECT b.*, c.name AS court_name, c.court_code, c.environment,
              opb.batch_name,
              p.id AS payment_id, p.payment_method, p.payment_status, p.reference_number,
              p.receipt_number, p.gateway_transaction_id, p.amount AS payment_amount
       FROM bookings b
       JOIN courts c ON c.id = b.court_id
       LEFT JOIN open_play_batches opb ON opb.id = b.open_play_batch_id
       LEFT JOIN payments p ON p.booking_id = b.id
       WHERE UPPER(b.booking_reference) = UPPER($1)
          OR UPPER(COALESCE(p.reference_number, '')) = UPPER($1)
          OR ($2::int IS NOT NULL AND b.id = $2)
       LIMIT 1`,
      [primaryToken, numericId]
    );

    if (bRes.rows.length === 0) {
      return res.status(404).json({ error: `No reservation found for "${primaryToken}".` });
    }

    const row = bRes.rows[0];
    const bookingDateISO = toISODate(row.booking_date);
    const { dateISO: todayISO } = getManilaNow();

    let proofs = [];
    if (row.payment_id) {
      const prRes = await db.query(
        `SELECT id, file_name, original_name, uploaded_at
         FROM payment_proofs
         WHERE payment_id = $1
         ORDER BY id DESC`,
        [row.payment_id]
      );
      proofs = prRes.rows;
    }

    const mismatches = [];
    if (qrCourtCode && qrCourtCode.toUpperCase() !== String(row.court_code || "").toUpperCase()) {
      mismatches.push(`Court changed (${qrCourtCode} -> ${row.court_code})`);
    }
    if (qrDate && qrDate !== bookingDateISO) {
      mismatches.push(`Date changed (${qrDate} -> ${bookingDateISO})`);
    }
    const dbTimeRange = `${row.start_time}-${row.end_time}`;
    if (qrTimeRange && qrTimeRange !== dbTimeRange) {
      mismatches.push(`Time changed (${qrTimeRange} -> ${dbTimeRange})`);
    }

    res.json({
      booking: {
        ...row,
        booking_date: bookingDateISO,
        hours_count: Number(row.hours_count || 0),
        player_count: Number(row.player_count || 1),
        total_amount: Number(row.total_amount || 0),
      },
      proofs,
      validation: {
        todayISO,
        isToday: bookingDateISO === todayISO,
        isPastDate: bookingDateISO < todayISO,
        hasProof: proofs.length > 0,
        qrMismatch: mismatches.length > 0,
        mismatchReason: mismatches.join(" • "),
      },
    });
  } catch (err) {
    console.error("QR scan lookup error:", err);
    res.status(500).json({ error: "Failed to verify scanned QR code." });
  }
});

router.post("/bookings/:id/qr-confirm", async (req, res) => {
  try {
    const bookingId = Number(req.params.id);
    const mode = String(req.body.mode || "confirm_booked").trim();
    const cashPaid = Boolean(req.body.cashPaid);

    if (!["confirm_booked", "check_in_complete"].includes(mode)) {
      return res.status(400).json({ error: "Invalid QR confirmation action." });
    }

    const result = await db.withTransaction(async (client) => {
      const bRes = await client.query(
        `SELECT b.*, c.name AS court_name, c.court_code
         FROM bookings b
         JOIN courts c ON c.id = b.court_id
         WHERE b.id = $1`,
        [bookingId]
      );
      if (bRes.rows.length === 0) {
        const e = new Error("Booking not found.");
        e.statusCode = 404;
        throw e;
      }
      const booking = bRes.rows[0];
      if (booking.booking_status === "Cancelled" || booking.booking_status === "Rejected") {
        const e = new Error(`Cannot confirm a ${booking.booking_status} reservation.`);
        e.statusCode = 400;
        throw e;
      }

      const pRes = await client.query("SELECT * FROM payments WHERE booking_id = $1", [bookingId]);
      const payment = pRes.rows[0] || null;

      let proofCount = 0;
      if (payment) {
        const cntRes = await client.query(
          "SELECT COUNT(*) AS cnt FROM payment_proofs WHERE payment_id = $1",
          [payment.id]
        );
        proofCount = Number(cntRes.rows[0]?.cnt || 0);
      }

      if (mode === "check_in_complete") {
        if (booking.booking_status !== "Confirmed" && booking.booking_status !== "Completed") {
          const e = new Error("Confirm payment / mark as Booked before checking in as Completed.");
          e.statusCode = 400;
          throw e;
        }
        const updB = await client.query(
          `UPDATE bookings SET booking_status = 'Completed', updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          [bookingId]
        );
        return { booking: updB.rows[0], payment, actionLabel: "BOOKING_QR_CHECKIN" };
      }

      // mode === "confirm_booked"
      if (payment && payment.payment_status !== "Paid") {
        if (proofCount === 0 && !cashPaid) {
          const e = new Error(
            "No proof of payment uploaded yet. Use 'Confirm Cash Paid & Book' if customer paid at reception."
          );
          e.statusCode = 400;
          throw e;
        }
        const receiptNumber = payment.receipt_number || generateReceiptNumber();
        const methodToSave = cashPaid ? "Cash Payment" : payment.payment_method;
        const remarkText = cashPaid
          ? "Confirmed via QR scan (Cash received at reception)"
          : "Confirmed via QR scan (Proof verified)";
        const updPay = await client.query(
          `UPDATE payments
           SET payment_method = $1, payment_status = 'Paid', receipt_number = $2,
               verified_by = $3, verified_at = NOW(), remarks = $4, updated_at = NOW()
           WHERE id = $5 RETURNING *`,
          [methodToSave, receiptNumber, req.user.id, remarkText, payment.id]
        );
        const updBook = await client.query(
          `UPDATE bookings SET booking_status = 'Confirmed', cancelled_reason = NULL, updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          [bookingId]
        );
        return { booking: updBook.rows[0], payment: updPay.rows[0], actionLabel: "BOOKING_QR_CONFIRMED" };
      }

      const updBook = await client.query(
        `UPDATE bookings SET booking_status = 'Confirmed', cancelled_reason = NULL, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [bookingId]
      );
      return { booking: updBook.rows[0], payment, actionLabel: "BOOKING_QR_CONFIRMED" };
    });

    await dispatchNotification({
      userId: null,
      title:
        mode === "check_in_complete"
          ? `Checked In (${result.booking.booking_reference})`
          : `Booking Confirmed (${result.booking.booking_reference})`,
      message:
        mode === "check_in_complete"
          ? `QR Pass checked in for ${formatDateMMDDYYYY(result.booking.booking_date)} (${formatTime12h(result.booking.start_time)}–${formatTime12h(result.booking.end_time)}). Enjoy your game!`
          : `Your reservation for ${formatDateMMDDYYYY(result.booking.booking_date)} (${formatTime12h(result.booking.start_time)}–${formatTime12h(result.booking.end_time)}) is now Booked!`,
      notificationType: "booking_confirmation",
      relatedBookingId: result.booking.id,
      channels: ["in_app", "push", "email"],
      userEmail: result.booking.customer_email,
      userMobile: result.booking.customer_contact,
    });

    await logAudit({
      userId: req.user.id,
      action: result.actionLabel,
      entityType: "bookings",
      entityId: bookingId,
      details: `${result.booking.booking_reference} (${mode}${cashPaid ? ", cash" : ""})`,
      ipAddress: getClientIp(req),
    });

    res.json({
      message:
        mode === "check_in_complete"
          ? `${result.booking.booking_reference} checked in and marked Completed!`
          : `${result.booking.booking_reference} verified & marked as Booked!`,
      booking: {
        ...result.booking,
        booking_date: toISODate(result.booking.booking_date),
      },
      payment: result.payment,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error("QR confirm error:", err);
    res.status(500).json({ error: "Failed to confirm booking from QR scan." });
  }
});

module.exports = router;
