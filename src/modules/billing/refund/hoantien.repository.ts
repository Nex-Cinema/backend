import { Prisma } from '@prisma/client';
import prisma from '../../../config/prisma';
import { BadRequestError, NotFoundError } from '../../../utils/errors';
import { bookingDomainService } from '../../booking';
import { emitSeatStatusChangedByBooking } from '../../../realtime';
import {
  claimRefundTransaction,
  hasOtherSuccessfulTransactionTx,
  lockRefundBookingScopeTx,
} from './refundSettlement';

/**
 * Atomically transitions a paid customer booking to CHO_HOAN_TIEN via
 * BookingDomainService and creates a pending refund history record.
 * Rejected (TU_CHOI) requests do not block re-submission.
 */
export const createCustomerRefundRequest = async (params: {
  maPhieuDat: string;
  maKhachHang: string;
  lyDo: string;
  bankInfo: { TenNganHang: string; SoTaiKhoan: string; TenChuTaiKhoan: string };
  now: Date;
}) => {
  return prisma.$transaction(
    async (tx) => {
      await lockRefundBookingScopeTx(tx, params.maPhieuDat);

      const booking = await tx.phieuDatVe.findFirst({
        where: {
          MaPhieuDat: params.maPhieuDat,
          MaKhachHang: params.maKhachHang,
          KhaDung: true,
        },
        select: { MaPhieuDat: true },
      });
      if (!booking) {
        throw new NotFoundError(`Không tìm thấy phiếu đặt vé với mã: ${params.maPhieuDat}`);
      }

      const existing = await tx.lichSuHoanTien.findFirst({
        where: {
          GiaoDich: { MaPhieuDat: params.maPhieuDat },
          TrangThai: { in: ['CHO_XU_LY', 'DA_HOAN'] },
          KhaDung: true,
        },
      });
      if (existing) {
        throw new BadRequestError('Đã tồn tại yêu cầu hoàn tiền đang chờ xử lý cho phiếu đặt vé này.');
      }

      const { tongTien } = await bookingDomainService.markBookingPendingRefund(tx, {
        maPhieuDat: params.maPhieuDat,
        maKhachHang: params.maKhachHang,
        now: params.now,
      });

      const successfulTx = await tx.giaoDich.findFirst({
        where: {
          MaPhieuDat: params.maPhieuDat,
          TrangThai: 'THANH_CONG',
          KhaDung: true,
        },
        orderBy: { NgayTao: 'desc' },
      });
      if (!successfulTx) {
        throw new BadRequestError('Không tìm thấy giao dịch thanh toán thành công cho phiếu đặt vé này.');
      }

      return tx.lichSuHoanTien.create({
        data: {
          MaGiaoDich: successfulTx.MaGiaoDich,
          SoTienHoan: tongTien,
          LyDo: params.lyDo,
          TrangThai: 'CHO_XU_LY',
          NgayHoanTien: null,
          KhaDung: true,
          TenNganHang: params.bankInfo.TenNganHang,
          SoTaiKhoan: params.bankInfo.SoTaiKhoan,
          TenChuTaiKhoan: params.bankInfo.TenChuTaiKhoan,
        },
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
};

/**
 * Retrieve paginated refund requests for a specific customer
 */
export const findRefundRequestsByCustomer = async (
  maKhachHang: string,
  skip: number,
  limit: number,
) => {
  return prisma.lichSuHoanTien.findMany({
    where: {
      GiaoDich: {
        PhieuDatVe: {
          MaKhachHang: maKhachHang,
          KhaDung: true,
        },
      },
      KhaDung: true,
    },
    skip,
    take: limit,
    orderBy: {
      NgayTao: 'desc',
    },
    include: {
      GiaoDich: {
        include: {
          PhieuDatVe: {
            include: {
              ChiTietDatVes: {
                include: {
                  GheSuatChieu: {
                    include: {
                      SuatChieu: {
                        include: {
                          Phim: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
};

/**
 * Count total refund requests for a customer
 */
export const countRefundRequestsByCustomer = async (maKhachHang: string) => {
  return prisma.lichSuHoanTien.count({
    where: {
      GiaoDich: {
        PhieuDatVe: {
          MaKhachHang: maKhachHang,
          KhaDung: true,
        },
      },
      KhaDung: true,
    },
  });
};

/**
 * Retrieve paginated and filtered refund requests for ADMIN
 */
export const findRefundRequestsAdmin = async (
  skip: number,
  limit: number,
  trangThai?: any,
  keyword?: string,
) => {
  const where: any = { KhaDung: true };

  if (trangThai) {
    where.TrangThai = trangThai;
  }

  if (keyword) {
    const keywordTrimmed = keyword.trim();
    where.OR = [
      { MaHoanTien: { contains: keywordTrimmed } },
      { LyDo: { contains: keywordTrimmed } },
      {
        GiaoDich: {
          OR: [
            { MaGiaoDich: { contains: keywordTrimmed } },
            { MaGiaoDichNgoai: { contains: keywordTrimmed } },
            {
              PhieuDatVe: {
                OR: [
                  { MaPhieuDat: { contains: keywordTrimmed } },
                  {
                    KhachHang: {
                      TaiKhoan: {
                        OR: [
                          { HoTen: { contains: keywordTrimmed } },
                          { Email: { contains: keywordTrimmed } },
                          { SoDienThoai: { contains: keywordTrimmed } },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    ];
  }

  return prisma.lichSuHoanTien.findMany({
    where,
    skip,
    take: limit,
    orderBy: {
      NgayTao: 'desc',
    },
    include: {
      GiaoDich: {
        include: {
          PhieuDatVe: {
            include: {
              KhachHang: {
                include: {
                  TaiKhoan: {
                    select: {
                      MaTaiKhoan: true,
                      HoTen: true,
                      Email: true,
                      SoDienThoai: true,
                    },
                  },
                },
              },
              ChiTietDatVes: {
                include: {
                  GheSuatChieu: {
                    include: {
                      Ghe: true,
                      SuatChieu: {
                        include: {
                          Phim: true,
                          PhongChieu: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
};

/**
 * Count total refund requests matching filters for ADMIN
 */
export const countRefundRequestsAdmin = async (
  trangThai?: any,
  keyword?: string,
) => {
  const where: any = { KhaDung: true };

  if (trangThai) {
    where.TrangThai = trangThai;
  }

  if (keyword) {
    const keywordTrimmed = keyword.trim();
    where.OR = [
      { MaHoanTien: { contains: keywordTrimmed } },
      { LyDo: { contains: keywordTrimmed } },
      {
        GiaoDich: {
          OR: [
            { MaGiaoDich: { contains: keywordTrimmed } },
            { MaGiaoDichNgoai: { contains: keywordTrimmed } },
            {
              PhieuDatVe: {
                OR: [
                  { MaPhieuDat: { contains: keywordTrimmed } },
                  {
                    KhachHang: {
                      TaiKhoan: {
                        OR: [
                          { HoTen: { contains: keywordTrimmed } },
                          { Email: { contains: keywordTrimmed } },
                          { SoDienThoai: { contains: keywordTrimmed } },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    ];
  }

  return prisma.lichSuHoanTien.count({
    where,
  });
};

/**
 * Find a specific refund request by ID with full nested include for ADMIN
 */
export const findRefundRequestByIdAdmin = async (maHoanTien: string) => {
  return prisma.lichSuHoanTien.findFirst({
    where: {
      MaHoanTien: maHoanTien,
      KhaDung: true,
    },
    include: {
      GiaoDich: {
        include: {
          PhieuDatVe: {
            include: {
              KhachHang: {
                include: {
                  TaiKhoan: {
                    select: {
                      MaTaiKhoan: true,
                      HoTen: true,
                      Email: true,
                      SoDienThoai: true,
                    },
                  },
                },
              },
              ChiTietDatVes: {
                include: {
                  GheSuatChieu: {
                    include: {
                      Ghe: true,
                      SuatChieu: {
                        include: {
                          Phim: true,
                          PhongChieu: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
};

/**
 * Approve a pending refund request in a transaction respecting global lock order.
 * - Normal refund (`CHO_HOAN_TIEN`): claims tx, marks DA_HOAN, cancels booking & releases seats safely.
 * - Late payment (`HET_HAN` / `DA_HUY`): claims tx & marks DA_HOAN; leaves booking/seats untouched.
 * - Double payment (another `THANH_CONG` tx exists): claims duplicate tx & marks DA_HOAN; preserves valid ticket.
 */
export const approveRefundRequest = async (maHoanTien: string) => {
  const { record, maPhieuDatToBroadcast } = await prisma.$transaction(
    async (tx) => {
      const stub = await tx.lichSuHoanTien.findFirst({
        where: { MaHoanTien: maHoanTien, KhaDung: true },
        select: {
          MaHoanTien: true,
          MaGiaoDich: true,
          GiaoDich: { select: { MaPhieuDat: true } },
        },
      });
      if (!stub) throw new NotFoundError('Không tìm thấy yêu cầu hoàn tiền');

      await lockRefundBookingScopeTx(tx, stub.GiaoDich.MaPhieuDat);

      const refund = await tx.lichSuHoanTien.findFirst({
        where: { MaHoanTien: maHoanTien, KhaDung: true },
        include: {
          GiaoDich: {
            include: { PhieuDatVe: true },
          },
        },
      });
      if (!refund) throw new NotFoundError('Không tìm thấy yêu cầu hoàn tiền');
      if (refund.TrangThai !== 'CHO_XU_LY') throw new BadRequestError('Yêu cầu hoàn tiền đã được xử lý');
      if (refund.SoTienHoan.lte(0) || refund.SoTienHoan.gt(refund.GiaoDich.SoTien)) {
        throw new BadRequestError('Số tiền hoàn không hợp lệ');
      }

      const isDuplicatePayment = await hasOtherSuccessfulTransactionTx(
        tx,
        refund.GiaoDich.MaPhieuDat,
        refund.MaGiaoDich,
      );
      const isLatePayment =
        refund.GiaoDich.PhieuDatVe.TrangThai === 'HET_HAN'
        || refund.GiaoDich.PhieuDatVe.TrangThai === 'DA_HUY';

      await claimRefundTransaction(tx, refund.MaGiaoDich, {
        allowCheckedInForDuplicateOrLate: isDuplicatePayment || isLatePayment,
      });

      const claimed = await tx.lichSuHoanTien.updateMany({
        where: { MaHoanTien: maHoanTien, TrangThai: 'CHO_XU_LY', KhaDung: true },
        data: {
          TrangThai: 'DA_HOAN',
          NgayHoanTien: new Date(),
        },
      });
      if (claimed.count !== 1) throw new BadRequestError('Yêu cầu hoàn tiền đã được xử lý');

      if (!isDuplicatePayment) {
        await bookingDomainService.finalizeBookingRefundApproved(tx, {
          maPhieuDat: refund.GiaoDich.MaPhieuDat,
          allowFromPaid: false,
        });
      }

      const updatedRecord = await tx.lichSuHoanTien.findUniqueOrThrow({ where: { MaHoanTien: maHoanTien } });
      return {
        record: updatedRecord,
        maPhieuDatToBroadcast: !isDuplicatePayment ? refund.GiaoDich.MaPhieuDat : null,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );

  if (maPhieuDatToBroadcast) {
    void emitSeatStatusChangedByBooking(maPhieuDatToBroadcast);
  }

  return record;
};

/**
 * Reject a pending refund request, persisting `LyDoTuChoi` and restoring a
 * `CHO_HOAN_TIEN` booking back to `DA_THANH_TOAN` (leaving `HET_HAN`/`DA_HUY` untouched).
 */
export const rejectRefundRequest = async (maHoanTien: string, lyDoTuChoi: string) => {
  return prisma.$transaction(
    async (tx) => {
      const stub = await tx.lichSuHoanTien.findFirst({
        where: { MaHoanTien: maHoanTien, KhaDung: true },
        select: {
          MaHoanTien: true,
          GiaoDich: { select: { MaPhieuDat: true } },
        },
      });
      if (!stub) throw new NotFoundError('Không tìm thấy yêu cầu hoàn tiền');

      await lockRefundBookingScopeTx(tx, stub.GiaoDich.MaPhieuDat);

      const result = await tx.lichSuHoanTien.updateMany({
        where: { MaHoanTien: maHoanTien, TrangThai: 'CHO_XU_LY', KhaDung: true },
        data: {
          TrangThai: 'TU_CHOI',
          LyDoTuChoi: lyDoTuChoi,
        },
      });
      if (result.count !== 1) throw new BadRequestError('Yêu cầu hoàn tiền đã được xử lý');

      const booking = await tx.phieuDatVe.findUnique({
        where: { MaPhieuDat: stub.GiaoDich.MaPhieuDat },
        select: { MaPhieuDat: true, TrangThai: true },
      });
      if (booking?.TrangThai === 'CHO_HOAN_TIEN') {
        await bookingDomainService.restoreBookingFromRejectedRefund(tx, {
          maPhieuDat: booking.MaPhieuDat,
        });
      }

      return tx.lichSuHoanTien.findUniqueOrThrow({ where: { MaHoanTien: maHoanTien } });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
};
