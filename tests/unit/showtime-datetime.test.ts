import {
  CINEMA_TIMEZONE_OFFSET_HOURS,
  CINEMA_TIMEZONE_OFFSET_MS,
  combineShowtimeDateTime,
  formatCinemaDateTime,
  toCinemaWallClockDate,
} from '../../src/utils/showtimeDateTime';

describe('showtimeDateTime (Vietnam cinema UTC+7 convention)', () => {
  it('interprets MySQL DATE + TIME as Vietnam wall-clock time (+07:00)', () => {
    const ngayChieu = new Date('2026-12-24T00:00:00.000Z');
    const gioChieu = new Date('1970-01-01T19:00:00.000Z');

    const startInstant = combineShowtimeDateTime(ngayChieu, gioChieu);
    expect(CINEMA_TIMEZONE_OFFSET_HOURS).toBe(7);
    expect(CINEMA_TIMEZONE_OFFSET_MS).toBe(7 * 60 * 60 * 1000);
    expect(startInstant.toISOString()).toBe('2026-12-24T12:00:00.000Z');
  });

  it('rolls back across midnight UTC for early-morning Vietnam showtimes', () => {
    const ngayChieu = new Date('2026-12-25T00:00:00.000Z');
    const gioChieu = new Date('1970-01-01T00:30:00.000Z');

    const startInstant = combineShowtimeDateTime(ngayChieu, gioChieu);
    expect(startInstant.toISOString()).toBe('2026-12-24T17:30:00.000Z');
  });

  it('round-trips UTC instants through toCinemaWallClockDate across day boundaries', () => {
    const instant = new Date('2026-12-24T18:15:30.000Z'); // 2026-12-25 01:15:30 +07:00
    const wallClock = toCinemaWallClockDate(instant);

    expect(wallClock.toISOString()).toBe('2026-12-25T01:15:30.000Z');
    expect(combineShowtimeDateTime(wallClock, wallClock).toISOString()).toBe(instant.toISOString());
  });

  it('formats UTC instants as Vietnam cinema wall-clock time for messages', () => {
    expect(formatCinemaDateTime(new Date('2026-12-24T12:00:00.000Z'))).toBe('19:00 24/12/2026');
    expect(formatCinemaDateTime(new Date('2026-12-24T17:30:00.000Z'))).toBe('00:30 25/12/2026');
  });
});
