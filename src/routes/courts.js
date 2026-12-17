const express = require("express");
const db = require("../db/pool");
const { getSettings } = require("../services/settings");
const {
  getManilaNow,
  generateIntervalSlots,
  getDayOfWeekManila,
  toMinutes,
  toScheduleMinutes,
  formatTime12h,
  rangesOverlap,
} = require("../utils/time");
const { calculateSlotPrice, buildTimeRangeSlots } = require("../services/pricing");
const { getOpenPlayBatchesForDate } = require("../services/openPlayBatches");

const router = express.Router();

function parseClosedHoursSet(closedHoursStr) {
  return new Set(
    String(closedHoursStr || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function getHourPrefix(hhmm) {
  const [h] = String(hhmm).split(":");
  return `${h.padStart(2, "0")}:00`;
}

async function buildCourtCalendar(court, dateISO, rules, settingsMaxOpenPlay = 16) {
  const dow = getDayOfWeekManila(dateISO);
  const schedRes = await db.query(
    "SELECT * FROM court_schedules WHERE court_id = $1 AND day_of_week = $2",
    [court.id, dow]
  );
  const sched = schedRes.rows[0];
  const openPlayCapacity = Math.min(
    16,
    Number(settingsMaxOpenPlay || 16),
    Number(court.open_play_capacity || 16)
  );

  if (!court.is_active || !sched || !sched.is_open) {
    return {
      court: {
        ...court,
        hourly_rate: Number(court.hourly_rate),
        open_play_rate: Number(court.open_play_rate || 150),
        open_play_capacity: openPlayCapacity,
      },
      date: dateISO,
      isOpen: false,
      openTime: sched?.open_time || "04:00",
      closeTime: sched?.close_time || "26:00",
      breakStart: sched?.break_start || null,
      breakEnd: sched?.break_end || null,
      closedHours: parseClosedHoursSet(sched?.closed_hours),
      openPlayBookings: [],
      openPlayBatches: [],
      slots: [],
    };
  }

  const openTime = sched.open_time || "04:00";
  const closedHoursSet = parseClosedHoursSet(sched.closed_hours);
  const rawSlots = generateIntervalSlots(
    openTime,
    sched.close_time || "26:00",
    30,
    sched.break_start || null,
    sched.break_end || null
  );

  // Fetch active bookings on this court & date (including Open Play customer names & payment verification state)
  const bookedRes = await db.query(
    `SELECT bd.slot_start, bd.active_slot_key, b.id AS booking_id, b.booking_status,
            b.booking_reference, b.booking_type, b.player_count, b.customer_name,
            b.start_time AS booking_start_time, b.end_time AS booking_end_time,
            p.payment_status
     FROM booking_details bd
     JOIN bookings b ON b.id = bd.booking_id
     LEFT JOIN payments p ON p.booking_id = b.id
     WHERE bd.court_id = $1 AND bd.slot_date = $2`,
    [court.id, dateISO]
  );

  const slotBookingsMap = new Map();
  const openPlayBookingsMap = new Map();
  for (const row of bookedRes.rows) {
    if (row.active_slot_key === null || row.active_slot_key === undefined) continue;
    if (!slotBookingsMap.has(row.slot_start)) slotBookingsMap.set(row.slot_start, []);
    slotBookingsMap.get(row.slot_start).push(row);

    if (row.booking_type === "open_play" && !openPlayBookingsMap.has(row.booking_id)) {
      openPlayBookingsMap.set(row.booking_id, {
        bookingId: Number(row.booking_id),
        bookingReference: row.booking_reference,
        customerName: row.customer_name,
        playerCount: Number(row.player_count || 1),
        bookingStatus: row.booking_status,
        startTime: row.booking_start_time,
        endTime: row.booking_end_time,
      });
    }
  }

  const blockedRes = await db.query(
    `SELECT start_time, end_time, reason, block_type
     FROM blocked_schedules
     WHERE court_id = $1 AND block_date = $2`,
    [court.id, dateISO]
  );

  const openPlayBatches = await getOpenPlayBatchesForDate({
    court,
    dateISO,
    sched,
    settingsMaxOpenPlay,
    blockedRows: blockedRes.rows,
  });

  const { dateISO: todayISO, timeHM: nowHM } = getManilaNow();
  const isToday = dateISO === todayISO;
  const nowMins = toMinutes(nowHM);

  const slots = rawSlots.map((slot) => {
    const slotMin = toScheduleMinutes(slot.start, openTime);
    const hourKey = getHourPrefix(slot.start);
    const isHourClosed = slot.isClosedBreak || closedHoursSet.has(hourKey) || closedHoursSet.has(slot.start);

    const blocked = blockedRes.rows.find(
      (b) =>
        slotMin >= toScheduleMinutes(b.start_time, openTime) &&
        slotMin < toScheduleMinutes(b.end_time, openTime)
    );
    const entries = slotBookingsMap.get(slot.start) || [];
    const matchingBatch = openPlayBatches.find((batch) =>
      rangesOverlap(slot.start, slot.end, batch.startTime, batch.endTime, openTime)
    );
    const { slotPrice, openPlaySlotPrice, pricingLabel } = calculateSlotPrice(
      court,
      dateISO,
      slot.start,
      rules,
      30,
      openTime
    );

    let status = "available";
    let statusDetail = pricingLabel;
    let openPlayBooked = 0;
    let openPlayRemaining = openPlayCapacity;
    let openPlayRoster = [];
    let openPlayBatch = null;

    if (isHourClosed) {
      status = "closed";
      statusDetail = "Closed (Operating Schedule)";
      openPlayRemaining = 0;
    } else if (isToday && slotMin < nowMins - 30) {
      status = "past";
      statusDetail = "Past time slot";
      openPlayRemaining = 0;
    } else if (blocked) {
      status = "blocked";
      statusDetail = `${blocked.block_type}: ${blocked.reason}`;
      openPlayRemaining = 0;
    } else if (entries.length > 0) {
      const rentalEntry = entries.find((e) => e.booking_type !== "open_play");
      if (rentalEntry) {
        const isVerifiedBooked = rentalEntry.booking_status === "Confirmed" || rentalEntry.booking_status === "Completed";
        status = isVerifiedBooked ? "reserved" : "pending";
        statusDetail = isVerifiedBooked
          ? `Booked (${rentalEntry.booking_reference})`
          : rentalEntry.payment_status === "Awaiting Verification"
          ? `Proof Uploaded • Awaiting Verification (${rentalEntry.booking_reference})`
          : `Pending Proof of Payment (${rentalEntry.booking_reference})`;
        openPlayRemaining = 0;
      } else {
        const effectiveCap = matchingBatch ? matchingBatch.maxPlayers : openPlayCapacity;
        openPlayBooked = entries.reduce((sum, e) => sum + Number(e.player_count || 0), 0);
        openPlayRemaining = Math.max(0, effectiveCap - openPlayBooked);
        openPlayRoster = entries.map((e) => ({
          bookingId: Number(e.booking_id),
          bookingReference: e.booking_reference,
          customerName: e.customer_name,
          playerCount: Number(e.player_count || 1),
          bookingStatus: e.booking_status,
        }));
        const rosterNames = openPlayRoster.map((r) => `${r.customerName} (${r.playerCount})`).join(", ");
        if (matchingBatch) {
          openPlayBatch = {
            id: matchingBatch.id,
            batchName: matchingBatch.batchName,
            pricePerPerson: matchingBatch.pricePerPerson,
            maxPlayers: matchingBatch.maxPlayers,
          };
        }
        if (openPlayRemaining > 0) {
          status = "open_play";
          statusDetail = matchingBatch
            ? `${matchingBatch.batchName} ${openPlayBooked}/${effectiveCap} (${openPlayRemaining} left) • Players: ${rosterNames}`
            : `Open Play ${openPlayBooked}/${effectiveCap} (${openPlayRemaining} left) • Players: ${rosterNames}`;
        } else {
          status = "reserved";
          statusDetail = matchingBatch
            ? `${matchingBatch.batchName} Full (${effectiveCap}/${effectiveCap}) • Players: ${rosterNames}`
            : `Open Play Full (${effectiveCap}/${effectiveCap}) • Players: ${rosterNames}`;
        }
      }
    } else if (matchingBatch) {
      status = "open_play";
      openPlayBooked = matchingBatch.joinedPlayers;
      openPlayRemaining = matchingBatch.spotsLeft;
      openPlayBatch = {
        id: matchingBatch.id,
        batchName: matchingBatch.batchName,
        pricePerPerson: matchingBatch.pricePerPerson,
        maxPlayers: matchingBatch.maxPlayers,
      };
      statusDetail = `Scheduled ${matchingBatch.batchName} (${matchingBatch.label12h}–${matchingBatch.endLabel12h}, ₱${matchingBatch.pricePerPerson}/person)`;
    }

    return {
      start: slot.start,
      end: slot.end,
      label12h: formatTime12h(slot.start),
      endLabel12h: formatTime12h(slot.end),
      status,
      statusDetail,
      slotPrice,
      openPlaySlotPrice,
      pricingLabel,
      openPlayBooked,
      openPlayCapacity: matchingBatch ? matchingBatch.maxPlayers : openPlayCapacity,
      openPlayRemaining,
      openPlayRoster,
      openPlayBatch,
    };
  });

  const openPlayBookings = Array.from(openPlayBookingsMap.values()).sort((a, b) =>
    a.startTime.localeCompare(b.startTime)
  );

  return {
    court: {
      ...court,
      hourly_rate: Number(court.hourly_rate),
      open_play_rate: Number(court.open_play_rate || 150),
      open_play_capacity: openPlayCapacity,
    },
    date: dateISO,
    isOpen: true,
    openTime,
    closeTime: sched.close_time,
    breakStart: sched.break_start,
    breakEnd: sched.break_end,
    closedHours: Array.from(closedHoursSet),
    openPlayBookings,
    openPlayBatches,
    slots,
  };
}

router.get("/", async (req, res) => {
  try {
    const includeInactive = req.query.includeInactive === "true";
    const sql = includeInactive
      ? "SELECT * FROM courts ORDER BY id ASC"
      : "SELECT * FROM courts WHERE is_active = TRUE ORDER BY id ASC";
    const courtsRes = await db.query(sql);
    const schedRes = await db.query("SELECT * FROM court_schedules ORDER BY court_id, day_of_week");

    const courts = courtsRes.rows.map((c) => ({
      ...c,
      hourly_rate: Number(c.hourly_rate),
      open_play_rate: Number(c.open_play_rate || 150),
      open_play_capacity: Math.min(16, Number(c.open_play_capacity || 16)),
      schedules: schedRes.rows.filter((s) => Number(s.court_id) === Number(c.id)),
    }));
    res.json({ courts });
  } catch (err) {
    console.error("Get courts error:", err);
    res.status(500).json({ error: "Failed to load courts." });
  }
});

router.get("/pricing-rules", async (_req, res) => {
  try {
    const rules = await db.query("SELECT * FROM pricing_rules WHERE is_active = TRUE ORDER BY id ASC");
    const announcements = await db.query(
      "SELECT * FROM announcements WHERE is_published = TRUE ORDER BY created_at DESC LIMIT 10"
    );
    res.json({ pricingRules: rules.rows, announcements: announcements.rows });
  } catch {
    res.status(500).json({ error: "Failed to load pricing rules." });
  }
});

router.get("/open-play-batches", async (req, res) => {
  try {
    const dateISO = String(req.query.date || getManilaNow().dateISO).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) {
      return res.status(400).json({ error: "Valid date (YYYY-MM-DD) is required." });
    }
    const dow = getDayOfWeekManila(dateISO);
    const courtsRes = await db.query("SELECT * FROM courts WHERE is_active = TRUE ORDER BY id ASC");
    const settings = await getSettings();

    const batches = [];
    for (const court of courtsRes.rows) {
      const schedRes = await db.query(
        "SELECT * FROM court_schedules WHERE court_id = $1 AND day_of_week = $2",
        [court.id, dow]
      );
      const courtBatches = await getOpenPlayBatchesForDate({
        court,
        dateISO,
        sched: schedRes.rows[0],
        settingsMaxOpenPlay: settings.open_play_max_players,
      });
      batches.push(...courtBatches);
    }
    res.json({ date: dateISO, batches });
  } catch (err) {
    console.error("Open play batches error:", err);
    res.status(500).json({ error: "Failed to load Open Play batches." });
  }
});

router.get("/availability/overview", async (req, res) => {
  try {
    const dateISO = String(req.query.date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) {
      return res.status(400).json({ error: "Valid date (YYYY-MM-DD) is required." });
    }

    const courtsRes = await db.query("SELECT * FROM courts ORDER BY id ASC");
    const rulesRes = await db.query("SELECT * FROM pricing_rules WHERE is_active = TRUE");
    const settings = await getSettings();

    const calendars = [];
    for (const court of courtsRes.rows) {
      calendars.push(await buildCourtCalendar(court, dateISO, rulesRes.rows, settings.open_play_max_players));
    }

    res.json({ date: dateISO, calendars });
  } catch (err) {
    console.error("Availability overview error:", err);
    res.status(500).json({ error: "Failed to compute court availability." });
  }
});

router.get("/:courtId/quote", async (req, res) => {
  try {
    const courtId = Number(req.params.courtId);
    const dateISO = String(req.query.date || "").slice(0, 10);
    const startTime = String(req.query.startTime || "").trim();
    const endTime = String(req.query.endTime || "").trim();
    const bookingType = String(req.query.bookingType || "court_rental");
    const rawPlayers = Math.max(1, Number(req.query.playerCount || 1));
    const playerCount = bookingType === "open_play" ? Math.min(16, rawPlayers) : rawPlayers;

    const courtRes = await db.query("SELECT * FROM courts WHERE id = $1", [courtId]);
    if (courtRes.rows.length === 0) return res.status(404).json({ error: "Court not found." });
    const court = courtRes.rows[0];

    const dow = getDayOfWeekManila(dateISO);
    const schedRes = await db.query(
      "SELECT * FROM court_schedules WHERE court_id = $1 AND day_of_week = $2",
      [courtId, dow]
    );
    const openTime = schedRes.rows[0]?.open_time || "04:00";
    const rulesRes = await db.query("SELECT * FROM pricing_rules WHERE is_active = TRUE");

    const quote = buildTimeRangeSlots({
      court,
      dateISO,
      startTime,
      endTime,
      rules: rulesRes.rows,
      bookingType,
      playerCount,
      openTime,
    });

    res.json(quote);
  } catch (err) {
    res.status(400).json({ error: err.message || "Invalid time range." });
  }
});

router.get("/:courtId/availability", async (req, res) => {
  try {
    const courtId = Number(req.params.courtId);
    const dateISO = String(req.query.date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) {
      return res.status(400).json({ error: "Valid date (YYYY-MM-DD) is required." });
    }

    const courtRes = await db.query("SELECT * FROM courts WHERE id = $1", [courtId]);
    if (courtRes.rows.length === 0) {
      return res.status(404).json({ error: "Court not found." });
    }

    const rulesRes = await db.query("SELECT * FROM pricing_rules WHERE is_active = TRUE");
    const settings = await getSettings();
    const calendar = await buildCourtCalendar(
      courtRes.rows[0],
      dateISO,
      rulesRes.rows,
      settings.open_play_max_players
    );
    res.json(calendar);
  } catch (err) {
    console.error("Court availability error:", err);
    res.status(500).json({ error: "Failed to load court availability." });
  }
});

module.exports = router;
