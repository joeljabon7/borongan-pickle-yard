const db = require("../db/pool");
const {
  getManilaNow,
  getDayOfWeekManila,
  toISODate,
  toScheduleMinutes,
  formatTime12h,
  toManilaEpochMs,
  rangesOverlap,
} = require("../utils/time");

function batchAppliesToDate(batch, dateISO, dow = getDayOfWeekManila(dateISO)) {
  if (!batch || !batch.is_active) return false;
  if (batch.specific_date) {
    return toISODate(batch.specific_date) === dateISO;
  }
  if (batch.day_of_week === null || batch.day_of_week === undefined || batch.day_of_week === "") {
    return true;
  }
  return Number(batch.day_of_week) === Number(dow);
}

function buildScheduleClosedCheck(sched, openTime) {
  const closedSet = new Set(
    String(sched?.closed_hours || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const bStart = sched?.break_start ? toScheduleMinutes(sched.break_start, openTime) : null;
  const bEnd = sched?.break_end ? toScheduleMinutes(sched.break_end, openTime) : null;
  const schedOpen = sched ? toScheduleMinutes(sched.open_time || "04:00", openTime) : 0;
  const schedClose = sched ? toScheduleMinutes(sched.close_time || "26:00", openTime) : 0;

  return (startTime, endTime) => {
    if (!sched || !sched.is_open) return "Court closed on this day";
    const sMin = toScheduleMinutes(startTime, openTime);
    const eMin = toScheduleMinutes(endTime, openTime);
    if (sMin < schedOpen || eMin > schedClose) return "Outside operating hours";
    if (bStart !== null && bEnd !== null && sMin < bEnd && eMin > bStart) {
      return `Closed during break (${formatTime12h(sched.break_start)} – ${formatTime12h(sched.break_end)})`;
    }
    for (let m = sMin; m < eMin; m += 30) {
      const h = Math.floor(m / 60);
      const min = m % 60;
      const slotStr = `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
      const hourStr = `${String(h).padStart(2, "0")}:00`;
      if (closedSet.has(hourStr) || closedSet.has(slotStr)) {
        return `Closed at ${formatTime12h(slotStr)}`;
      }
    }
    return null;
  };
}

async function getOpenPlayBatchesForDate({
  court,
  dateISO,
  sched,
  settingsMaxOpenPlay = 16,
  client = db,
  bookingsRows = null,
  blockedRows = null,
}) {
  const dow = getDayOfWeekManila(dateISO);
  const openTime = sched?.open_time || "04:00";

  const batchRes = await client.query(
    `SELECT * FROM open_play_batches
     WHERE court_id = $1 AND is_active = TRUE
     ORDER BY start_time ASC, id ASC`,
    [court.id]
  );
  const applicable = batchRes.rows.filter((b) => batchAppliesToDate(b, dateISO, dow));
  if (applicable.length === 0) return [];

  let activeBookings = bookingsRows;
  if (!activeBookings) {
    const bRes = await client.query(
      `SELECT b.id, b.booking_reference, b.customer_name, b.player_count, b.booking_type,
              b.booking_status, b.start_time, b.end_time, b.open_play_batch_id,
              p.payment_status
       FROM bookings b
       LEFT JOIN payments p ON p.booking_id = b.id
       WHERE b.court_id = $1 AND b.booking_date = $2
         AND b.booking_status IN ('Pending', 'Confirmed', 'Completed')
       ORDER BY b.id ASC`,
      [court.id, dateISO]
    );
    activeBookings = bRes.rows;
  }

  let blocks = blockedRows;
  if (!blocks) {
    const blkRes = await client.query(
      `SELECT start_time, end_time, reason, block_type
       FROM blocked_schedules
       WHERE court_id = $1 AND block_date = $2`,
      [court.id, dateISO]
    );
    blocks = blkRes.rows;
  }

  const checkClosed = buildScheduleClosedCheck(sched, openTime);
  const { dateObj: nowManila } = getManilaNow();
  const nowMs = nowManila.getTime();
  const capCeiling = Math.min(16, Number(settingsMaxOpenPlay || 16), Number(court.open_play_capacity || 16));

  return applicable
    .map((b) => {
      const startMin = toScheduleMinutes(b.start_time, openTime);
      const endMin = toScheduleMinutes(b.end_time, openTime);
      const durationMinutes = Math.max(30, endMin - startMin);
      const hoursCount = Number((durationMinutes / 60).toFixed(2));
      const maxPlayers = Math.min(capCeiling, Math.max(1, Number(b.max_players || 16)));

      const overlappingRentals = activeBookings.filter(
        (bk) =>
          bk.booking_type !== "open_play" &&
          rangesOverlap(bk.start_time, bk.end_time, b.start_time, b.end_time, openTime)
      );

      const batchParticipants = activeBookings.filter((bk) => {
        if (bk.booking_type !== "open_play") return false;
        if (bk.open_play_batch_id !== null && bk.open_play_batch_id !== undefined) {
          return Number(bk.open_play_batch_id) === Number(b.id);
        }
        return rangesOverlap(bk.start_time, bk.end_time, b.start_time, b.end_time, openTime);
      });

      const joinedPlayers = batchParticipants.reduce((sum, p) => sum + Number(p.player_count || 0), 0);
      const confirmedPlayersCount = batchParticipants
        .filter(
          (p) =>
            p.booking_status === "Confirmed" ||
            p.booking_status === "Completed" ||
            p.payment_status === "Paid"
        )
        .reduce((sum, p) => sum + Number(p.player_count || 0), 0);
      const pendingPlayersCount = Math.max(0, joinedPlayers - confirmedPlayersCount);
      const spotsLeft = Math.max(0, maxPlayers - joinedPlayers);

      const closedReason = !court.is_active ? "Court is inactive" : checkClosed(b.start_time, b.end_time);
      const blockedHit = blocks.find((blk) =>
        rangesOverlap(blk.start_time, blk.end_time, b.start_time, b.end_time, openTime)
      );
      const endMs = toManilaEpochMs(dateISO, b.end_time);
      const isPast = endMs <= nowMs;

      let status = "open";
      let statusReason = "";
      if (closedReason) {
        status = "closed";
        statusReason = closedReason;
      } else if (blockedHit) {
        status = "blocked";
        statusReason = `${blockedHit.block_type}: ${blockedHit.reason}`;
      } else if (isPast) {
        status = "past";
        statusReason = "Session already ended";
      } else if (overlappingRentals.length > 0) {
        status = "reserved";
        statusReason = `Reserved for private Court Rental (${overlappingRentals[0].booking_reference})`;
      } else if (spotsLeft <= 0) {
        status = "full";
        statusReason = "Batch is full";
      }

      return {
        id: Number(b.id),
        courtId: Number(b.court_id),
        courtName: court.name,
        courtCode: court.court_code,
        environment: court.environment,
        batchName: b.batch_name,
        dayOfWeek: b.day_of_week !== null && b.day_of_week !== undefined ? Number(b.day_of_week) : null,
        specificDate: b.specific_date ? toISODate(b.specific_date) : null,
        startTime: b.start_time,
        endTime: b.end_time,
        label12h: formatTime12h(b.start_time),
        endLabel12h: formatTime12h(b.end_time),
        durationMinutes,
        hoursCount,
        pricePerPerson: Number(b.price_per_person),
        maxPlayers,
        joinedPlayers,
        confirmedPlayersCount,
        pendingPlayersCount,
        spotsLeft,
        skillLevel: b.skill_level || "All Levels",
        notes: b.notes || "",
        status,
        statusReason,
        participants: batchParticipants.map((p) => ({
          bookingId: Number(p.id),
          bookingReference: p.booking_reference,
          customerName: p.customer_name,
          playerCount: Number(p.player_count || 1),
          bookingStatus: p.booking_status,
          paymentStatus: p.payment_status || "Pending",
        })),
      };
    })
    .sort((a, b) => toScheduleMinutes(a.startTime, openTime) - toScheduleMinutes(b.startTime, openTime));
}

module.exports = {
  batchAppliesToDate,
  getOpenPlayBatchesForDate,
};
