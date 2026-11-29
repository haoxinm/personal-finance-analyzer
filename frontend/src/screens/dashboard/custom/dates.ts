import type { IsoRange } from "../period-comparison";

export function localToday(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The last `days` days up to and including `today`. */
export function lastDays(days: number, today: string): IsoRange {
  const [y, m, d] = today.split("-").map(Number);
  const end = Date.UTC(y!, m! - 1, d);
  return { from: new Date(end - (days - 1) * 86_400_000).toISOString().slice(0, 10), to: today };
}
