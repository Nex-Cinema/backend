import { TrangThaiGheSuatChieu } from '@prisma/client';
import { BadRequestError } from '../../../utils/errors';
import { formatSeatLabel } from '../../../utils/seatPricing';

export interface RowSeatSnapshot {
  maGheSuatChieu: string;
  viTriDay: string;
  viTriCot: number;
  doRongCot: number;
  khaDung: boolean;
  trangThai: TrangThaiGheSuatChieu;
  maTaiKhoanGiu: string | null;
  thoiGianGiuGhe: Date | null;
}

export interface SeatGapValidationOptions {
  selectedSeatIds: string[];
  maTaiKhoan: string;
  now: Date;
  treatOtherOwnHoldsAsAvailable?: boolean;
}

type SeatOccupancy = 'SELECTED' | 'OCCUPIED' | 'AVAILABLE';

const groupSeatsByRow = (seats: RowSeatSnapshot[]): Map<string, RowSeatSnapshot[]> => {
  const grouped = new Map<string, RowSeatSnapshot[]>();
  for (const seat of seats) {
    const existing = grouped.get(seat.viTriDay);
    if (existing) {
      existing.push(seat);
    } else {
      grouped.set(seat.viTriDay, [seat]);
    }
  }
  return grouped;
};

const splitRowIntoContiguousSegments = (rowSeats: RowSeatSnapshot[]): RowSeatSnapshot[][] => {
  const sorted = [...rowSeats].sort((a, b) => a.viTriCot - b.viTriCot);
  const segments: RowSeatSnapshot[][] = [];
  let current: RowSeatSnapshot[] = [];

  for (const seat of sorted) {
    if (!seat.khaDung || seat.trangThai === TrangThaiGheSuatChieu.BAO_TRI) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      continue;
    }

    const prev = current[current.length - 1];
    if (!prev || seat.viTriCot === prev.viTriCot + prev.doRongCot) {
      current.push(seat);
    } else {
      segments.push(current);
      current = [seat];
    }
  }

  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
};

const classifySeatState = (
  seat: RowSeatSnapshot,
  selectedSet: Set<string>,
  options: SeatGapValidationOptions,
): SeatOccupancy => {
  if (selectedSet.has(seat.maGheSuatChieu)) {
    return 'SELECTED';
  }
  if (seat.trangThai === TrangThaiGheSuatChieu.DA_DAT) {
    return 'OCCUPIED';
  }
  if (
    seat.trangThai === TrangThaiGheSuatChieu.DANG_GIU
    && seat.thoiGianGiuGhe
    && seat.thoiGianGiuGhe >= options.now
  ) {
    if (options.treatOtherOwnHoldsAsAvailable && seat.maTaiKhoanGiu === options.maTaiKhoan) {
      return 'AVAILABLE';
    }
    return 'OCCUPIED';
  }
  return 'AVAILABLE';
};

const assertNotMiddleOrEdgeSingleGap = (
  segment: RowSeatSnapshot[],
  states: SeatOccupancy[],
  gapIndex: number,
): void => {
  const seat = segment[gapIndex];
  if (seat.doRongCot !== 1) {
    return;
  }

  const touchesLeftSelected = gapIndex > 0 && states[gapIndex - 1] === 'SELECTED';
  const touchesRightSelected = gapIndex + 1 < states.length && states[gapIndex + 1] === 'SELECTED';
  if (!touchesLeftSelected && !touchesRightSelected) {
    return;
  }

  const seatLabel = formatSeatLabel(seat.viTriDay, seat.viTriCot, seat.doRongCot);
  const isAtSegmentEdge = gapIndex === 0 || gapIndex === states.length - 1;
  if (isAtSegmentEdge) {
    throw new BadRequestError(
      `Không thể chọn ghế vì sẽ để trống ghế lẻ ${seatLabel} sát mép hàng.`,
    );
  }

  throw new BadRequestError(
    `Không thể chọn ghế vì sẽ để trống ghế lẻ ${seatLabel} ở giữa.`,
  );
};

const assertSegmentHasNoSingleSeatGap = (
  segment: RowSeatSnapshot[],
  selectedSet: Set<string>,
  options: SeatGapValidationOptions,
): void => {
  const states = segment.map((seat) => classifySeatState(seat, selectedSet, options));
  let index = 0;

  while (index < states.length) {
    if (states[index] !== 'AVAILABLE') {
      index += 1;
      continue;
    }

    const start = index;
    while (index + 1 < states.length && states[index + 1] === 'AVAILABLE') {
      index += 1;
    }

    if (start === index) {
      assertNotMiddleOrEdgeSingleGap(segment, states, start);
    }
    index += 1;
  }
};

/**
 * Validates the cinema Seat Gap Rule across every affected row segment:
 * rejects selections that leave an isolated single normal seat (DoRongCot = 1)
 * between selected/occupied seats or next to a row/aisle edge.
 */
export const validateNoSingleSeatGap = (
  rowSeats: RowSeatSnapshot[],
  options: SeatGapValidationOptions,
): void => {
  const selectedSet = new Set(options.selectedSeatIds);
  const rows = groupSeatsByRow(rowSeats);

  for (const seatsInRow of rows.values()) {
    const segments = splitRowIntoContiguousSegments(seatsInRow);
    for (const segment of segments) {
      assertSegmentHasNoSingleSeatGap(segment, selectedSet, options);
    }
  }
};
