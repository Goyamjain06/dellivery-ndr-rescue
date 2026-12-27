/** All delivery dates are IST calendar dates (the TMS validates re-attempts in IST). */
const IST_OFFSET_MS = 330 * 60_000;

export type Clock = () => Date;
export const systemClock: Clock = () => new Date();

/** YYYY-MM-DD of `d` in IST. */
export function istDate(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday, for a YYYY-MM-DD calendar date. */
export function weekday(isoDate: string): number {
  return new Date(`${isoDate}T00:00:00Z`).getUTCDay();
}

export function diffDays(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

/** Hour of day in IST. */
export function istHour(d: Date): number {
  return new Date(d.getTime() + IST_OFFSET_MS).getUTCHours();
}

export const MAX_REATTEMPT_DAYS_AHEAD = 3;

/** Valid re-attempt dates: today to 3 days ahead, never Sunday (brief + TMS rule). */
export function validReattemptDates(now: Date): string[] {
  const today = istDate(now);
  const out: string[] = [];
  for (let i = 0; i <= MAX_REATTEMPT_DAYS_AHEAD; i++) {
    const d = addDays(today, i);
    if (weekday(d) !== 0) out.push(d);
  }
  return out;
}

export function isValidReattemptDate(date: string, now: Date): boolean {
  return validReattemptDates(now).includes(date);
}
