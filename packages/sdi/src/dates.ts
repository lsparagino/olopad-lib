// Dates: "YYYY-MM-DD" days, and zone-less wall-clock times read in a time zone.

import { DateTime, IANAZone } from 'luxon';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "2026-10-31": a real calendar day. */
export function isRealDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = DAY.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d;
}

const WALL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;

/**
 * Epoch milliseconds of a zone-less wall-clock time ("2026-10-02T17:30:00[.ffffff]") in `tz`.
 *
 * DST handling:
 *  - a time inside a spring-forward gap is shifted forward by the gap (02:30 → 03:30 CEST);
 *  - an ambiguous time in a fall-back overlap resolves to the earlier instant (the DST offset).
 * Worked out from the offsets before and after the wall time, not by luxon: luxon guesses an
 * ambiguous time's offset from the current one, so the overlap gave the earlier instant in summer
 * and the later one in winter. Fractional seconds beyond milliseconds are truncated. Throws on
 * malformed input.
 */
export function zonedWallTimeToEpoch(isoLocal: string, tz: string): number {
  const m = WALL_TIME.exec(isoLocal);
  if (!m) throw new Error(`Not a zone-less wall-clock time: ${JSON.stringify(isoLocal)}`);
  if (!IANAZone.isValidZone(tz)) throw new Error(`Unknown time zone: ${tz}`);
  const [, y, mo, d, h, mi, s, frac] = m;
  const parts = {
    year: Number(y),
    month: Number(mo),
    day: Number(d),
    hour: Number(h),
    minute: Number(mi),
    second: Number(s ?? '0'),
    millisecond: frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0,
  };
  const dt = DateTime.fromObject(parts, { zone: tz });
  if (!dt.isValid) throw new Error(`Invalid wall-clock time ${isoLocal}: ${dt.invalidExplanation ?? dt.invalidReason}`);
  // luxon normalises out-of-range values (e.g. Feb 30) instead of rejecting them; refuse those.
  // In a DST gap the hour legitimately moves, so only the calendar date is compared.
  if (dt.year !== parts.year || dt.month !== parts.month || dt.day !== parts.day) {
    throw new Error(`Invalid calendar date: ${isoLocal}`);
  }
  // The wall time read as UTC, less the zone's offset: each offset in force around it (transitions
  // are months apart) that gives back that offset is a match; the earlier one in an overlap, and
  // none in a gap, where the offset before it moves the time forward by the gap.
  const zone = IANAZone.create(tz);
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond);
  const offsets = [zone.offset(wall - DAY_MS), zone.offset(wall + DAY_MS)];
  const matches = offsets.map((o) => wall - o * MINUTE_MS).filter((t) => wall - zone.offset(t) * MINUTE_MS === t);
  return matches.length ? Math.min(...matches) : wall - offsets[0]! * MINUTE_MS;
}
