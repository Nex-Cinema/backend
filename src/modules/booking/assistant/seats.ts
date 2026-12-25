import type { TicketSeat, TicketShow } from '../../showtime';
import { BadRequestError } from '../../../utils/errors';
import { formatSeatLabel } from '../../../utils/seatPricing';
import { validateNoSingleSeatGap, type RowSeatSnapshot } from '../reservation/seatGap';
import { normalize, type Preferences } from './contract';

const permits = (unit: TicketSeat, seat: Preferences['seat']) => {
  if (unit.status !== 'TRONG') return false;
  if (!seat) return true;
  if (seat === 'double') return unit.capacity === 2;
  if (unit.capacity !== 1) return false;
  const type = normalize(unit.type);
  return seat === 'vip' ? type.includes('vip') : /thuong|standard|regular/.test(type);
};

// Share the same validation as the actual seat hold. Current live holds are
// treated as occupied regardless of who owns them. The advisory search writes nothing.
const snapshot = (unit: TicketSeat): RowSeatSnapshot => ({
  maGheSuatChieu: unit.id, viTriDay: unit.row, viTriCot: unit.column, doRongCot: unit.width,
  khaDung: unit.status !== 'BAO_TRI', trangThai: unit.status === 'DANG_GIU' ? 'DA_DAT' : unit.status,
  maTaiKhoanGiu: null, thoiGianGiuGhe: null,
});

type Pick = { seats: TicketSeat[]; total: number; distance: number };

export const suggestSeats = (show: TicketShow, inventory: TicketSeat[], criteria: Preferences, now: Date) => {
  const people = criteria.people ?? 2;
  const rows = new Map<string, TicketSeat[]>();
  for (const unit of inventory) {
    if (!rows.has(unit.row)) rows.set(unit.row, []);
    rows.get(unit.row)!.push(unit);
  }
  const ordered = [...rows.entries()].sort(([a], [b]) => a.length - b.length || a.localeCompare(b));
  const options: Pick[] = [];
  for (const [index, [, row]] of ordered.entries()) {
    if (criteria.row && row[0]?.row.toUpperCase() !== criteria.row) continue;
    row.sort((a, b) => a.column - b.column);
    const rowSeats = row.map(snapshot);
    for (let start = 0; start < row.length; start++) {
      const seats: TicketSeat[] = [];
      let capacity = 0;
      for (let i = start; i < row.length && capacity < people; i++) {
        const unit = row[i];
        if (!permits(unit, criteria.seat)) break;
        if (i > start && row[i - 1].column + row[i - 1].width !== unit.column) break;
        seats.push(unit);
        capacity += unit.capacity;
      }
      if (capacity !== people) continue;
      // Couples occupy both columns. E3 and E4 may refer to one booking unit.
      if (criteria.places && !criteria.places.every(place => seats.some(seat => {
        const rowName = seat.row.toUpperCase();
        const column = Number(place.slice(rowName.length));
        return place.startsWith(rowName) && seat.column <= column && column < seat.column + seat.width;
      }))) continue;
      const total = seats.reduce((sum, item) => sum + item.price, 0);
      if (criteria.maxTotal && (total > criteria.maxTotal || (criteria.strictBudget && total === criteria.maxTotal))) continue;
      try {
        validateNoSingleSeatGap(rowSeats, { selectedSeatIds: seats.map(s => s.id), maTaiKhoan: '', now });
      } catch (error) {
        if (error instanceof BadRequestError) continue;
        throw error;
      }
      const end = seats[seats.length - 1];
      const lastColumn = end.column + end.width - 1;
      const side = Math.abs((seats[0].column + lastColumn - show.columns - 1) / show.columns);
      const depth = (index + 0.5) / Math.max(ordered.length, 1);
      const target = criteria.position === 'back' ? 1 : criteria.position === 'front' ? 0 : 0.55;
      const previous = row[start - 1];
      const next = row[start + seats.length];
      const byAisle = !previous || previous.column + previous.width < seats[0].column || !next || next.column > lastColumn + 1;
      const horizontal = criteria.position === 'aisle' ? (byAisle ? 0 : 2) : side;
      const doublePenalty = !criteria.seat && seats.some(unit => unit.capacity > 1) ? 0.15 : 0;
      const depthWeight = criteria.position === 'back' || criteria.position === 'front' ? 2.5 : 1;
      options.push({ seats, total, distance: horizontal + Math.abs(depth - target) * depthWeight + doublePenalty });
    }
  }
  const best = options.sort((a, b) => (criteria.sort === 'price' && a.total - b.total)
    || a.distance - b.distance || a.total - b.total)[0];
  if (!best) return null;
  const selected = new Set(best.seats.map(unit => unit.id));
  return {
    total: best.total,
    // Capacity counts people. A two-person seat is a single billable unit.
    remaining: inventory.reduce((sum, seat) => sum + (seat.status === 'TRONG' ? seat.capacity : 0), 0),
    lowestTotal: options.reduce((min, group) => Math.min(min, group.total), best.total),
    highestTotal: options.reduce((max, group) => Math.max(max, group.total), best.total),
    seats: best.seats.map(unit => ({
      id: unit.id, label: formatSeatLabel(unit.row, unit.column, unit.width),
      type: unit.type, capacity: unit.capacity, price: unit.price,
    })),
    // Lightweight spatial preview. Only the proposed seats carry IDs.
    layout: {
      columns: show.columns,
      rows: ordered.map(([name, row]) => ({
        name, units: row.map(s => [s.column, s.width, selected.has(s.id) ? 2 : s.status === 'TRONG' ? 1 : 0]),
      })),
    },
  };
};
