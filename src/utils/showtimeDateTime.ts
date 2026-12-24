export const CINEMA_TIMEZONE_OFFSET_HOURS = 7;
export const CINEMA_TIMEZONE_OFFSET_MS = CINEMA_TIMEZONE_OFFSET_HOURS * 60 * 60 * 1000;

/**
 * Combines Prisma/MySQL DATE and TIME values interpreted as Vietnam cinema
 * wall-clock time (UTC+7) into an absolute UTC Date instant.
 * MySQL TIME is represented by Prisma as a 1970 Date, so only its UTC clock
 * fields are meaningful.
 */
export const combineShowtimeDateTime = (dateValue: Date, timeValue: Date): Date =>
  new Date(
    Date.UTC(
      dateValue.getUTCFullYear(),
      dateValue.getUTCMonth(),
      dateValue.getUTCDate(),
      timeValue.getUTCHours(),
      timeValue.getUTCMinutes(),
      timeValue.getUTCSeconds(),
      timeValue.getUTCMilliseconds(),
    ) - CINEMA_TIMEZONE_OFFSET_MS,
  );

/**
 * Converts a real UTC instant into a Date whose UTC date/clock fields represent
 * the corresponding Vietnam cinema wall-clock time (UTC+7), matching how
 * NgayChieu (DATE) and GioChieu (TIME) are persisted in MySQL.
 */
export const toCinemaWallClockDate = (instant: Date): Date =>
  new Date(instant.getTime() + CINEMA_TIMEZONE_OFFSET_MS);
