function zonedParts(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: value("year"),
    month: value("month"),
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
    second: value("second"),
  };
}

function zonedOffsetMs(instant: number, timeZone: string) {
  const parts = zonedParts(instant, timeZone);
  const representedAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return representedAsUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * 把 YYYY-MM-DD 表示的指定时区自然日，换算成真实 UTC 时间戳。
 * 数据库 DATETIME 不带时区，不能直接 new Date(...) 与浏览器本地日期比较。
 */
export function zonedDayBoundary(dateOnly: string, timeZone: string, endOfDay = false) {
  const [year, month, day] = dateOnly.split("-").map(Number);
  const wallClock = endOfDay
    ? Date.UTC(year, month - 1, day, 23, 59, 59, 999)
    : Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const firstGuess = wallClock - zonedOffsetMs(wallClock, timeZone);
  return wallClock - zonedOffsetMs(firstGuess, timeZone);
}
