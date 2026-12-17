// Timezone & Slot Utilities configured for Asia/Manila (UTC+8) and MM/DD/YYYY

function getManilaNow() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(now);

  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const dateISO = `${map.year}-${map.month}-${map.day}`;
  const timeHM = `${map.hour}:${map.minute}`;
  return { dateISO, timeHM, dateObj: new Date(`${dateISO}T${timeHM}:00+08:00`) };
}

function addDaysISO(isoDate, days) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function toISODate(val) {
  if (!val) return "";
  if (val instanceof Date) {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(val);
  }
  return String(val).slice(0, 10);
}

function formatDateMMDDYYYY(isoDate) {
  if (!isoDate) return "";
  const str = toISODate(isoDate);
  const [y, m, d] = str.split("-");
  return `${m}/${d}/${y}`;
}

function toMinutes(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return h * 60 + m;
}

/**
 * Converts a time string into schedule-linear minutes relative to openTime (e.g. 04:00).
 * Times like 00:00, 01:00, 02:00 are treated as 24:00, 25:00, 26:00 when < openTime.
 */
function toScheduleMinutes(hhmm, openTime = "04:00") {
  let mins = toMinutes(hhmm);
  const openMins = toMinutes(openTime);
  if (mins < openMins) {
    mins += 24 * 60;
  }
  return mins;
}

function fromMinutes(totalMins) {
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function formatTime12h(hhmm) {
  if (!hhmm) return "";
  const total = toMinutes(hhmm);
  const h24 = Math.floor(total / 60) % 24;
  const mins = total % 60;
  const period = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(mins).padStart(2, "0")} ${period}`;
}

function getDayOfWeekManila(isoDate) {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function generateIntervalSlots(openTime, closeTime, intervalMinutes = 30, breakStart = null, breakEnd = null) {
  const startMin = toMinutes(openTime);
  const endMin = toScheduleMinutes(closeTime, openTime);
  const bStart = breakStart ? toScheduleMinutes(breakStart, openTime) : null;
  const bEnd = breakEnd ? toScheduleMinutes(breakEnd, openTime) : null;

  const slots = [];
  for (let m = startMin; m + intervalMinutes <= endMin; m += intervalMinutes) {
    const isClosedBreak = bStart !== null && bEnd !== null && m >= bStart && m < bEnd;
    slots.push({
      start: fromMinutes(m),
      end: fromMinutes(m + intervalMinutes),
      isClosedBreak,
    });
  }
  return slots;
}

function isValidPHMobile(mobile) {
  return /^\+639\d{9}$/.test(String(mobile || "").trim());
}

function normalizePHMobile(mobile) {
  const cleaned = String(mobile || "").replace(/[\s\-()]/g, "");
  if (/^09\d{9}$/.test(cleaned)) return `+63${cleaned.slice(1)}`;
  if (/^639\d{9}$/.test(cleaned)) return `+${cleaned}`;
  return cleaned;
}

function toManilaEpochMs(isoDate, hhmm) {
  const baseDate = toISODate(isoDate);
  const [rawH, rawM] = String(hhmm).split(":").map(Number);
  const extraDays = Math.floor(rawH / 24);
  const h24 = rawH % 24;
  const targetDate = extraDays > 0 ? addDaysISO(baseDate, extraDays) : baseDate;
  const timePart = `${String(h24).padStart(2, "0")}:${String(rawM || 0).padStart(2, "0")}:00`;
  return new Date(`${targetDate}T${timePart}+08:00`).getTime();
}

function rangesOverlap(aStart, aEnd, bStart, bEnd, openTime = "04:00") {
  const aS = toScheduleMinutes(aStart, openTime);
  const aE = toScheduleMinutes(aEnd, openTime);
  const bS = toScheduleMinutes(bStart, openTime);
  const bE = toScheduleMinutes(bEnd, openTime);
  return aS < bE && aE > bS;
}

module.exports = {
  getManilaNow,
  addDaysISO,
  toISODate,
  formatDateMMDDYYYY,
  toMinutes,
  toScheduleMinutes,
  fromMinutes,
  formatTime12h,
  getDayOfWeekManila,
  generateIntervalSlots,
  isValidPHMobile,
  normalizePHMobile,
  toManilaEpochMs,
  rangesOverlap,
};
