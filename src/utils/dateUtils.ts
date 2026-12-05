export function getLocalDateString(date: Date = new Date()): string {
  return date.toLocaleDateString('en-CA');
}

export function getLocalDayTimestampBounds(dateStr: string): {
  startIso: string;
  endIso: string;
} {
  const parts = String(dateStr || '').split('-').map(Number);
  const now = new Date();
  const year = Number.isFinite(parts[0]) && parts[0] > 1900 ? parts[0] : now.getFullYear();
  const month =
    Number.isFinite(parts[1]) && parts[1] >= 1 && parts[1] <= 12
      ? parts[1] - 1
      : now.getMonth();
  const day =
    Number.isFinite(parts[2]) && parts[2] >= 1 && parts[2] <= 31 ? parts[2] : now.getDate();

  const start = new Date(year, month, day, 0, 0, 0, 0);
  const end = new Date(year, month, day, 23, 59, 59, 999);

  return {
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  };
}
