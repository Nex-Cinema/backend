import {
  Prisma,
  TrangThaiPhieuDatVe,
  TrangThaiGiaoDich,
  TrangThaiHoanTien,
  PhieuDatVe,
  GiaoDich,
} from '@prisma/client';
import prisma from '../../../config/prisma';
import { PhieuDatQueryInput, HoanTienInput } from './giaodich.validator';
import { NotFoundError, BadRequestError } from '../../../utils/errors';
import { bookingDomainService } from '../../booking';
import { emitSeatStatusChangedByBooking } from '../../../realtime';
import {
  claimRefundTransaction,
  hasOtherSuccessfulTransactionTx,
  lockRefundBookingScopeTx,
} from '../refund/refundSettlement';
import { reconcileTransaction } from '../payment/payment.service';

export const getDanhSachPhieuDatVe = async (
  query: PhieuDatQueryInput,
): Promise<{
  items: any[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}> => {
  const { page, limit, trangThai, search } = query;
  const skip = (page - 1) * limit;

  const where: any = {};

  if (trangThai) {
    where.TrangThai = trangThai;
  }

  if (search) {
    where.OR = [
      { MaPhieuDat: { contains: search } },
      { TenKhachHangTaiQuay: { contains: search } },
      { SoDienThoaiTaiQuay: { contains: search } },
      {
        KhachHang: {
          TaiKhoan: {
            OR: [
              { HoTen: { contains: search } },
              { TenDangNhap: { contains: search } },
              { Email: { contains: search } },
              { SoDienThoai: { contains: search } },
            ],
          },
        },
      },
    ];
  }

  const [items, total] = await Promise.all([
    prisma.phieuDatVe.findMany({
      where,
      include: {
        KhachHang: {
          include: {
            TaiKhoan: {
              select: {
                HoTen: true,
                Email: true,
                SoDienThoai: true,
                TenDangNhap: true,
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
                    Phim: {
                      select: {
                        TenPhim: true,
                      },
                    },
                    PhongChieu: {
                      select: {
                        TenPhong: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        GiaoDichs: true,
      },
      orderBy: { NgayTao: 'desc' },
      skip,
      take: limit,
    }),
    prisma.phieuDatVe.count({ where }),
  ]);

  const totalPages = Math.ceil(total / limit);

  return {
    items,
    page,
    limit,
    total,
    totalPages,
  };
};

export const getChiTietPhieuDatVe = async (maPhieuDat: string): Promise<any> => {
  const phieuDat = await prisma.phieuDatVe.findUnique({
    where: { MaPhieuDat: maPhieuDat },
    include: {
      KhachHang: {
        include: {
          TaiKhoan: {
            select: {
              HoTen: true,
              Email: true,
              SoDienThoai: true,
              TenDangNhap: true,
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
      GiaoDichs: {
        include: {
          LichSuHoanTiens: true,
        },
      },
    },
  });

  if (!phieuDat) {
    throw new NotFoundError('Không tìm thấy phiếu đặt vé');
  }

  return phieuDat;
};

export const huyPhieuDatVe = async (maPhieuDat: string): Promise<PhieuDatVe> => {
  const { phieuDat, shouldBroadcast } = await prisma.$transaction(
    async (tx) => {
      await lockRefundBookingScopeTx(tx, maPhieuDat);

      const currentBooking = await tx.phieuDatVe.findUnique({
        where: { MaPhieuDat: maPhieuDat },
      });
      if (!currentBooking) {
        throw new NotFoundError('Không tìm thấy phiếu đặt vé');
      }

      if (currentBooking.TrangThai === TrangThaiPhieuDatVe.DA_HUY) {
        return { phieuDat: currentBooking, shouldBroadcast: false };
      }

      if (currentBooking.DaCheckIn) {
        throw new BadRequestError('Vé đã check-in nên không thể hủy');
      }

      if (
        currentBooking.TrangThai === TrangThaiPhieuDatVe.DA_THANH_TOAN
        || currentBooking.TrangThai === TrangThaiPhieuDatVe.CHO_HOAN_TIEN
      ) {
        throw new BadRequestError(
          'Phiếu đặt vé đã thanh toán hoặc đang chờ hoàn tiền. Vui lòng sử dụng chức năng hoàn tiền.',
        );
      }

      if (currentBooking.TrangThai === TrangThaiPhieuDatVe.HET_HAN) {
        throw new BadRequestError('Phiếu đặt vé đã hết hạn.');
      }

      // Fail pending/processing transactions before closing the pending booking.
      await tx.giaoDich.updateMany({
        where: {
          MaPhieuDat: maPhieuDat,
          TrangThai: { in: [TrangThaiGiaoDich.CHO_XU_LY] },
        },
        data: { TrangThai: TrangThaiGiaoDich.THAT_BAI },
      });

      await bookingDomainService.failBookingFromPayment(tx, {
        maPhieuDat,
        maTaiKhoan: null,
      });

      const updatedBooking = await tx.phieuDatVe.findUniqueOrThrow({
        where: { MaPhieuDat: maPhieuDat },
      });
      return { phieuDat: updatedBooking, shouldBroadcast: true };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );

  if (shouldBroadcast) {
    void emitSeatStatusChangedByBooking(maPhieuDat);
  }

  return phieuDat;
};

export const hoanTienGiaoDich = async (
  maGiaoDich: string,
  input: HoanTienInput,
): Promise<GiaoDich> => {
  const { record, maPhieuDatToBroadcast } = await prisma.$transaction(
    async (tx) => {
      const stub = await tx.giaoDich.findUnique({
        where: { MaGiaoDich: maGiaoDich },
        select: { MaGiaoDich: true, MaPhieuDat: true },
      });
      if (!stub) {
        throw new NotFoundError('Không tìm thấy giao dịch');
      }

      await lockRefundBookingScopeTx(tx, stub.MaPhieuDat);

      const giaoDich = await tx.giaoDich.findUnique({
        where: { MaGiaoDich: maGiaoDich },
        include: { PhieuDatVe: true },
      });
      if (!giaoDich) {
        throw new NotFoundError('Không tìm thấy giao dịch');
      }

      if (giaoDich.TrangThai !== TrangThaiGiaoDich.THANH_CONG) {
        throw new BadRequestError('Giao dịch không ở trạng thái thành công');
      }

      const transactionAmount = Number(giaoDich.SoTien);
      if (input.SoTienHoan > transactionAmount) {
        throw new BadRequestError('Số tiền hoàn vượt quá số tiền giao dịch');
      }

      const pending = await tx.lichSuHoanTien.findFirst({
        where: { MaGiaoDich: maGiaoDich, TrangThai: 'CHO_XU_LY', KhaDung: true },
      });
      if (pending) throw new BadRequestError('Vui lòng xử lý yêu cầu hoàn tiền đang chờ duyệt');

      const isDuplicatePayment = await hasOtherSuccessfulTransactionTx(
        tx,
        giaoDich.MaPhieuDat,
        maGiaoDich,
      );
      const isLatePayment =
        giaoDich.PhieuDatVe.TrangThai === TrangThaiPhieuDatVe.HET_HAN
        || giaoDich.PhieuDatVe.TrangThai === TrangThaiPhieuDatVe.DA_HUY;

      if (!isDuplicatePayment && !isLatePayment && giaoDich.PhieuDatVe.DaCheckIn) {
        throw new BadRequestError('Vé đã check-in nên không thể hoàn tiền');
      }

      await claimRefundTransaction(tx, maGiaoDich, {
        allowCheckedInForDuplicateOrLate: isDuplicatePayment || isLatePayment,
      });

      await tx.lichSuHoanTien.create({
        data: {
          MaGiaoDich: maGiaoDich,
          SoTienHoan: input.SoTienHoan,
          LyDo: input.LyDo,
          TrangThai: TrangThaiHoanTien.DA_HOAN,
          NgayHoanTien: new Date(),
          KhaDung: true,
        },
      });

      if (!isDuplicatePayment) {
        await bookingDomainService.finalizeBookingRefundApproved(tx, {
          maPhieuDat: giaoDich.MaPhieuDat,
          allowFromPaid: true,
        });
      }

      const updatedTx = await tx.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: maGiaoDich } });
      return {
        record: updatedTx,
        maPhieuDatToBroadcast: !isDuplicatePayment ? giaoDich.MaPhieuDat : null,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );

  if (maPhieuDatToBroadcast) {
    void emitSeatStatusChangedByBooking(maPhieuDatToBroadcast);
  }

  return record;
};

export const doiSoatGiaoDich = async (maGiaoDich: string, clientIp = '127.0.0.1') =>
  reconcileTransaction(maGiaoDich, clientIp);
