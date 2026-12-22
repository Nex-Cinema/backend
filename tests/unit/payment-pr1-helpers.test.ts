import { formatVNPayDateGmt7 } from '../../src/utils/vnpay.util';
import {
  createPaymentLinkBodySchema,
  paymentStatusParamSchema,
} from '../../src/modules/billing/payment/payment.validator';
import {
  hasSufficientPaymentTtl,
  MIN_PAYMENT_LINK_TTL_SECONDS,
  resolveBookingExpiresAt,
} from '../../src/modules/billing/payment/payment.repository';

describe('PR P1 payment helpers & validators', () => {
  describe('formatVNPayDateGmt7', () => {
    it('formats UTC midnight as 07:00:00 in GMT+7', () => {
      expect(formatVNPayDateGmt7(new Date('2026-06-15T00:00:00.000Z'))).toBe('20260615070000');
    });

    it('rolls over to the next day in GMT+7 when UTC is late evening', () => {
      expect(formatVNPayDateGmt7(new Date('2026-06-15T18:30:45.000Z'))).toBe('20260616013045');
    });

    it('rolls over year boundary accurately in GMT+7', () => {
      expect(formatVNPayDateGmt7(new Date('2026-12-31T20:00:00.000Z'))).toBe('20270101030000');
    });
  });

  describe('createPaymentLinkBodySchema', () => {
    it('accepts a valid UUID MaPhieuDat', () => {
      const validUuid = '550e8400-e29b-41d4-a716-446655440000';
      expect(createPaymentLinkBodySchema.safeParse({ MaPhieuDat: validUuid }).success).toBe(true);
    });

    it('rejects missing, empty, or non-UUID MaPhieuDat', () => {
      expect(createPaymentLinkBodySchema.safeParse({}).success).toBe(false);
      expect(createPaymentLinkBodySchema.safeParse({ MaPhieuDat: '' }).success).toBe(false);
      expect(createPaymentLinkBodySchema.safeParse({ MaPhieuDat: 'not-a-uuid' }).success).toBe(false);
    });
  });

  describe('paymentStatusParamSchema', () => {
    it('accepts UUID and PayOS numeric orderCode strings', () => {
      expect(
        paymentStatusParamSchema.safeParse({ maGiaoDich: '550e8400-e29b-41d4-a716-446655440000' }).success,
      ).toBe(true);
      expect(
        paymentStatusParamSchema.safeParse({ maGiaoDich: '1734567890123' }).success,
      ).toBe(true);
    });

    it('rejects empty or whitespace-only maGiaoDich', () => {
      expect(paymentStatusParamSchema.safeParse({ maGiaoDich: '' }).success).toBe(false);
      expect(paymentStatusParamSchema.safeParse({ maGiaoDich: '   ' }).success).toBe(false);
    });
  });

  describe('resolveBookingExpiresAt', () => {
    const t1 = new Date('2026-06-15T10:00:00.000Z');
    const t2 = new Date('2026-06-15T10:05:00.000Z');
    const t3 = new Date('2026-06-15T10:10:00.000Z');

    it('uses the earliest seat expiry when booking.HetHanLuc is null', () => {
      expect(resolveBookingExpiresAt(null, [t3, t2, null])).toEqual(t2);
    });

    it('uses booking.HetHanLuc when it is earlier than all seat holds', () => {
      expect(resolveBookingExpiresAt(t1, [t2, t3])).toEqual(t1);
    });

    it('uses the earliest seat hold when it is earlier than booking.HetHanLuc', () => {
      expect(resolveBookingExpiresAt(t3, [t2, t1])).toEqual(t1);
    });

    it('returns null when no valid expiry dates exist', () => {
      expect(resolveBookingExpiresAt(null, [null, undefined])).toBeNull();
      expect(resolveBookingExpiresAt(undefined, [])).toBeNull();
    });
  });

  describe('hasSufficientPaymentTtl', () => {
    const now = new Date('2026-06-15T10:00:00.000Z');

    it('uses 30 seconds as the minimum TTL threshold', () => {
      expect(MIN_PAYMENT_LINK_TTL_SECONDS).toBe(30);
    });

    it('returns true at or above 30 seconds remaining', () => {
      expect(hasSufficientPaymentTtl(new Date(now.getTime() + 30_000), now)).toBe(true);
      expect(hasSufficientPaymentTtl(new Date(now.getTime() + 120_000), now)).toBe(true);
    });

    it('returns false below 30 seconds or already expired', () => {
      expect(hasSufficientPaymentTtl(new Date(now.getTime() + 29_999), now)).toBe(false);
      expect(hasSufficientPaymentTtl(new Date(now.getTime() - 1_000), now)).toBe(false);
    });
  });
});
