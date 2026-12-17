const {
  getDayOfWeekManila,
  toScheduleMinutes,
  fromMinutes,
  toISODate,
} = require("../utils/time");

function ruleMatchesTime(rule, slotStart, openTime = "04:00") {
  if (!rule.start_time || !rule.end_time) return true;
  const s = toScheduleMinutes(slotStart, openTime);
  const rs = toScheduleMinutes(rule.start_time, openTime);
  const re = toScheduleMinutes(rule.end_time, openTime);
  return s >= rs && s < re;
}

function resolveMatchingPricing(court, dateISO, slotStart, rules, openTime = "04:00") {
  const dow = getDayOfWeekManila(dateISO);
  const isWeekend = dow === 0 || dow === 6;

  const matching = rules.filter((r) => {
    if (!r.is_active) return false;
    if (r.court_id !== null && r.court_id !== undefined && Number(r.court_id) !== Number(court.id)) {
      return false;
    }
    if (r.rule_type === "holiday" || r.rule_type === "special_event") {
      const ruleDate = r.specific_date ? toISODate(r.specific_date) : null;
      return ruleDate === dateISO && ruleMatchesTime(r, slotStart, openTime);
    }
    if (r.rule_type === "weekend") {
      return isWeekend && ruleMatchesTime(r, slotStart, openTime);
    }
    if (r.rule_type === "weekday") {
      return !isWeekend && ruleMatchesTime(r, slotStart, openTime);
    }
    if (r.rule_type === "peak") {
      return ruleMatchesTime(r, slotStart, openTime);
    }
    return false;
  });

  if (matching.length === 0) {
    return { multiplier: 1.0, fixedHourlyRate: null, pricingLabel: "Standard Rate" };
  }

  const fixedRule = matching.find((r) => r.fixed_hourly_rate !== null && r.fixed_hourly_rate !== undefined);
  if (fixedRule) {
    return {
      multiplier: 1.0,
      fixedHourlyRate: Number(fixedRule.fixed_hourly_rate),
      pricingLabel: fixedRule.rule_name,
    };
  }

  const dayRules = matching.filter((r) => r.rule_type !== "peak");
  const peakRules = matching.filter((r) => r.rule_type === "peak");

  let multiplier = 1.0;
  const labels = [];

  if (dayRules.length > 0) {
    dayRules.sort((a, b) => Number(b.multiplier) - Number(a.multiplier));
    multiplier *= Number(dayRules[0].multiplier);
    labels.push(dayRules[0].rule_name);
  }

  if (peakRules.length > 0) {
    peakRules.sort((a, b) => Number(b.multiplier) - Number(a.multiplier));
    multiplier *= Number(peakRules[0].multiplier);
    labels.push(peakRules[0].rule_name);
  }

  return {
    multiplier,
    fixedHourlyRate: null,
    pricingLabel: labels.join(" + ") || "Standard Rate",
  };
}

function calculateSlotPrice(court, dateISO, slotStart, rules, intervalMinutes = 30, openTime = "04:00") {
  const baseHourly = Number(court.hourly_rate);
  const openPlayBase = Number(court.open_play_rate || 150);
  const fraction = intervalMinutes / 60;
  const { multiplier, fixedHourlyRate, pricingLabel } = resolveMatchingPricing(
    court,
    dateISO,
    slotStart,
    rules,
    openTime
  );

  const slotPrice =
    fixedHourlyRate !== null
      ? Number((fixedHourlyRate * fraction).toFixed(2))
      : Number((baseHourly * multiplier * fraction).toFixed(2));

  const openPlaySlotPrice = Number((openPlayBase * multiplier * fraction).toFixed(2));

  return {
    slotPrice,
    openPlaySlotPrice,
    pricingLabel,
  };
}

/**
 * Builds 30-min atomic slots between startTime and endTime.
 * - court_rental: Fixed per-hour court pricing.
 * - open_play: Per-player per-hour pricing (open_play_rate * playerCount * hours, shared up to 16 players).
 */
function buildTimeRangeSlots({
  court,
  dateISO,
  startTime,
  endTime,
  rules,
  bookingType = "court_rental",
  playerCount = 1,
  bookingIdTag = "",
  openTime = "04:00",
}) {
  const startMin = toScheduleMinutes(startTime, openTime);
  const endMin = toScheduleMinutes(endTime, openTime);
  const durationMinutes = endMin - startMin;

  if (durationMinutes <= 0 || durationMinutes % 30 !== 0) {
    throw new Error("End time must be after Start time in 30-minute or 1-hour increments.");
  }

  const hoursCount = Number((durationMinutes / 60).toFixed(2));
  const slots = [];
  let total = 0;
  let perPlayerTotal = 0;

  for (let m = startMin; m < endMin; m += 30) {
    const sStart = fromMinutes(m);
    const sEnd = fromMinutes(m + 30);
    const calc = calculateSlotPrice(court, dateISO, sStart, rules, 30, openTime);

    let slotPrice;
    let pricingLabel;
    let activeSlotKey;

    if (bookingType === "open_play") {
      const pCount = Math.max(1, Number(playerCount || 1));
      perPlayerTotal += calc.openPlaySlotPrice;
      slotPrice = Number((calc.openPlaySlotPrice * pCount).toFixed(2));
      pricingLabel = `Open Play (${pCount} player${pCount === 1 ? "" : "s"}) • ${calc.pricingLabel}`;
      activeSlotKey = bookingIdTag
        ? `${court.id}__${dateISO}__${sStart}__${bookingIdTag}`
        : `${court.id}__${dateISO}__${sStart}`;
    } else {
      slotPrice = calc.slotPrice;
      perPlayerTotal += calc.slotPrice;
      pricingLabel = calc.pricingLabel;
      activeSlotKey = `${court.id}__${dateISO}__${sStart}`;
    }

    total += slotPrice;
    slots.push({
      slotStart: sStart,
      slotEnd: sEnd,
      slotPrice,
      pricingLabel,
      activeSlotKey,
    });
  }

  return {
    slots,
    startTime: fromMinutes(startMin),
    endTime: fromMinutes(endMin),
    durationMinutes,
    hoursCount,
    perPlayerTotal: Number(perPlayerTotal.toFixed(2)),
    totalAmount: Number(total.toFixed(2)),
  };
}

module.exports = {
  calculateSlotPrice,
  buildTimeRangeSlots,
};
