import { Prisma } from '@prisma/client';
import { BadRequestError } from '../../../utils/errors';

/**
 * Locks payment transactions and booking header in global lock order:
 * giao_dich (ordered ASC) -> phieu_dat_ve.
 */
export const lockRefundBookingScopeTx = async (
  tx: Prisma.TransactionClient,
  maPhieuDat: string,
): Promise<void> => {
  await tx.$queryRaw`
    SELECT MaGiaoDich
    FROM giao_dich
    WHERE MaPhieuDat = ${maPhieuDat}
    ORDER BY MaGiaoDich ASC
    FOR UPDATE
  `;
  await tx.$queryRaw`
    SELECT MaPhieuDat
    FROM phieu_dat_ve
    WHERE MaPhieuDat = ${maPhieuDat}
    FOR UPDATE
  `;
};

/**
 * Checks whether another successful transaction still pays for the same booking
 * (double-payment scenario where refunding one row must not cancel the valid ticket).
 */
export const hasOtherSuccessfulTransactionTx = async (
  tx: Prisma.TransactionClient,
  maPhieuDat: string,
  excludeMaGiaoDich: string,
): Promise<boolean> => {
  const other = await tx.giaoDich.findFirst({
    where: {
      MaPhieuDat: maPhieuDat,
      MaGiaoDich: { not: excludeMaGiaoDich },
      TrangThai: 'THANH_CONG',
      KhaDung: true,
    },
    select: { MaGiaoDich: true },
  });
  return Boolean(other);
};

/**
 * Serialize refund entry points on the same transaction row.
 * Normal customer refunds require `PhieuDatVe.DaCheckIn === false`.
 * Duplicate-payment or late-payment refunds may bypass the check-in guard so
 * genuinely overpaid/unfulfilled money can always be refunded.
 */
export const claimRefundTransaction = async (
  tx: Prisma.TransactionClient,
  id: string,
  options?: { allowCheckedInForDuplicateOrLate?: boolean },
) => {
  const result = await tx.giaoDich.updateMany({
    where: {
      MaGiaoDich: id,
      TrangThai: 'THANH_CONG',
      KhaDung: true,
      ...(options?.allowCheckedInForDuplicateOrLate
        ? {}
        : { PhieuDatVe: { is: { DaCheckIn: false } } }),
    },
    data: { TrangThai: 'DA_HOAN_TIEN' },
  });
  if (result.count !== 1) {
    throw new BadRequestError('Giao dịch không ở trạng thái thành công, vé đã check-in hoặc đã được hoàn tiền');
  }
};
