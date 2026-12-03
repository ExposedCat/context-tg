export function padDatePart(value: number): string {
  return String(value).padStart(2, "0");
}

/** Local time as `YYYY-MM-DD HH:MM:SS`, like SQLite's `datetime('now', 'localtime')`. */
export function formatLocalDateTime(date = new Date()): string {
  return `${formatLocalDateMinute(date)}:${padDatePart(date.getSeconds())}`;
}

export function formatLocalDateMinute(date = new Date()): string {
  const year = date.getFullYear();
  const month = padDatePart(date.getMonth() + 1);
  const day = padDatePart(date.getDate());
  const hours = padDatePart(date.getHours());
  const minutes = padDatePart(date.getMinutes());

  return `${year}-${month}-${day} ${hours}:${minutes}`;
}
