import { TrangThaiPhieuDatVe } from '@prisma/client';
import {
  MAX_SEATS_PER_BOOKING,
  REFUND_CUTOFF_MINUTES,
} from '../../src/shared/booking.constants';
import { env } from '../../src/config/env';

describe('PR 0 foundation contract', () => {
  it('defines shared booking constants with agreed values', () => {
    expect(MAX_SEATS_PER_BOOKING).toBe(8);
    expect(REFUND_CUTOFF_MINUTES).toBe(60);
  });

  it('exposes VNPAY_API_URL with a valid default URL', () => {
    expect(env.VNPAY_API_URL).toMatch(/^https?:\/\//);
    expect(env.VNPAY_API_URL).toContain('transaction');
  });

  it('includes CHO_HOAN_TIEN in TrangThaiPhieuDatVe enum', () => {
    expect(TrangThaiPhieuDatVe.CHO_HOAN_TIEN).toBe('CHO_HOAN_TIEN');
  });
});
