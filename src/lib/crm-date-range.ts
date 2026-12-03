export const CRM_DATE_TIME_ZONE = "Asia/Shanghai";

export function dateInTimeZone(value: Date, timeZone = CRM_DATE_TIME_ZONE) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value);
}

export function subtractCalendarMonth(dateOnly: string) {
  const [year, month, day] = dateOnly.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 2, 1));
  const targetYear = target.getUTCFullYear();
  const targetMonth = target.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return `${targetYear}-${String(targetMonth).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
}

/** 北京时间最近一个自然月，起止日期均包含。 */
export function recentCrmMonthRange(now = new Date()) {
  const to = dateInTimeZone(now);
  return { from: subtractCalendarMonth(to), to };
}
