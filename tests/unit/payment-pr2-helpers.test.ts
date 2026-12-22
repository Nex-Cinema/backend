import { Prisma } from '@prisma/client';
import {
  isAmountMatchingVnd,
  isVnpayAmountMatching,
} from '../../src/modules/billing/payment/payment.repository';

describe('PR P2 payment amount guards', () => {
  describe('isAmountMatchingVnd', () => {
    it('matches equal integer numbers and Prisma.Decimal values', () => {
      expect(isAmountMatchingVnd(75000, 75000)).toBe(true);
      expect(isAmountMatchingVnd(75000, new Prisma.Decimal('75000.00'))).toBe(true);
      expect(isAmountMatchingVnd(120000.4, new Prisma.Decimal('120000'))).toBe(true);
    });

    it('rejects mismatches, NaN, Infinity, and negative/wrong values', () => {
      expect(isAmountMatchingVnd(74999, 75000)).toBe(false);
      expect(isAmountMatchingVnd(75001, new Prisma.Decimal('75000.00'))).toBe(false);
      expect(isAmountMatchingVnd(Number.NaN, 75000)).toBe(false);
      expect(isAmountMatchingVnd(Number.POSITIVE_INFINITY, 75000)).toBe(false);
      expect(isAmountMatchingVnd(-75000, 75000)).toBe(false);
    });
  });

  describe('isVnpayAmountMatching', () => {
    it('matches VNPay amount scaled by 100 for numbers and Prisma.Decimal values', () => {
      expect(isVnpayAmountMatching(7500000, 75000)).toBe(true);
      expect(isVnpayAmountMatching(7500000, new Prisma.Decimal('75000.00'))).toBe(true);
      expect(isVnpayAmountMatching(15050000, new Prisma.Decimal('150500.00'))).toBe(true);
    });

    it('rejects unscaled amounts, mismatches, NaN, Infinity, and negative values', () => {
      expect(isVnpayAmountMatching(75000, 75000)).toBe(false);
      expect(isVnpayAmountMatching(7500001, new Prisma.Decimal('75000.00'))).toBe(false);
      expect(isVnpayAmountMatching(Number.NaN, 75000)).toBe(false);
      expect(isVnpayAmountMatching(Number.POSITIVE_INFINITY, 75000)).toBe(false);
      expect(isVnpayAmountMatching(-7500000, 75000)).toBe(false);
    });
  });
});
