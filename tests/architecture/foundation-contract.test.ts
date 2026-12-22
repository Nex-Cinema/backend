import { TrangThaiPhieuDatVe } from '@prisma/client';
import {
  MAX_SEATS_PER_BOOKING,
  REFUND_CUTOFF_MINUTES,
} from '../../src/shared/booking.constants';
import type {
  ConfirmBookingResult,
  IBookingDomainService,
} from '../../src/modules/booking';

describe('PR 0 foundation contract', () => {
  it('defines shared booking constants with agreed values', () => {
    expect(MAX_SEATS_PER_BOOKING).toBe(8);
    expect(REFUND_CUTOFF_MINUTES).toBe(60);
  });

  it('exposes VNPAY_API_URL with a valid default URL', async () => {
    const previousEnv = {
      DATABASE_URL: process.env.DATABASE_URL,
      ACCESS_TOKEN_SECRET: process.env.ACCESS_TOKEN_SECRET,
      REFRESH_TOKEN_SECRET: process.env.REFRESH_TOKEN_SECRET,
      VNPAY_API_URL: process.env.VNPAY_API_URL,
    };

    jest.resetModules();
    process.env.DATABASE_URL ??= 'mysql://root:pass@localhost:3306/nex_cinema_admin_test';
    process.env.ACCESS_TOKEN_SECRET ??= 'test-access-secret';
    process.env.REFRESH_TOKEN_SECRET ??= 'test-refresh-secret';
    delete process.env.VNPAY_API_URL;

    try {
      const { env } = await import('../../src/config/env');
      expect(env.VNPAY_API_URL).toMatch(/^https?:\/\//);
      expect(env.VNPAY_API_URL).toContain('transaction');
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      jest.resetModules();
    }
  });

  it('includes CHO_HOAN_TIEN in TrangThaiPhieuDatVe enum', () => {
    expect(TrangThaiPhieuDatVe.CHO_HOAN_TIEN).toBe('CHO_HOAN_TIEN');
  });

  it('exports IBookingDomainService and ConfirmBookingResult from booking root', () => {
    const mockContract: IBookingDomainService = {
      confirmBookingFromPayment: async (): Promise<ConfirmBookingResult> => ({
        outcome: 'CONFIRMED',
        seatIds: ['seat-1'],
      }),
      failBookingFromPayment: async () => undefined,
      markBookingPendingRefund: async () => ({
        maPhieuDat: 'booking-1',
        tongTien: 100000,
      }),
      finalizeBookingRefundApproved: async () => undefined,
      restoreBookingFromRejectedRefund: async () => undefined,
    };

    expect(typeof mockContract.confirmBookingFromPayment).toBe('function');
    expect(typeof mockContract.failBookingFromPayment).toBe('function');
    expect(typeof mockContract.markBookingPendingRefund).toBe('function');
    expect(typeof mockContract.finalizeBookingRefundApproved).toBe('function');
    expect(typeof mockContract.restoreBookingFromRejectedRefund).toBe('function');
  });
});
