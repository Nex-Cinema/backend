import { Prisma } from '@prisma/client';
import prisma from '../../../config/prisma';
import { payOS } from '../../../utils/payos.util';
import { env } from '../../../config/env';
import { BadRequestError, NotFoundError } from '../../../utils/errors';
import { identityQueries } from '../../identity';
import { bookingDomainService, type IBookingDomainService } from '../../booking';
import { emitSeatStatusChangedByBooking } from '../../../realtime';
import { assertPaymentGatewayAvailable } from '../gateway/paymentGateway.service';
import {
  formatVNPayDateGmt7,
  generateVNPaySecureHash,
  normalizeIp,
  queryVnpayTransaction,
  sortVNPayParams,
  stringifyVNPayParams,
  verifyVNPaySignature,
} from '../../../utils/vnpay.util';
import * as paymentRepository from './payment.repository';

const { findCustomerByAccountId } = identityQueries;

export interface ProcessPaymentConfirmationParams {
  maGiaoDich: string;
  isSuccess: boolean;
  maTaiKhoan?: string | null;
  now?: Date;
  bookingDomainService?: IBookingDomainService;
}

export type ProcessPaymentConfirmationResult =
  | { outcome: 'CONFIRMED'; alreadyProcessed: false; maGiaoDich: string; maPhieuDat: string }
  | { outcome: 'FAILED'; alreadyProcessed: false; maGiaoDich: string; maPhieuDat: string }
  | { outcome: 'ALREADY_PROCESSED'; alreadyProcessed: true; maGiaoDich: string; maPhieuDat: string }
  | {
      outcome: 'LATE_PAYMENT_REFUND_CREATED';
      alreadyProcessed: false;
      maGiaoDich: string;
      maPhieuDat: string;
      refundCreated: boolean;
      reason:
        | 'TRANSACTION_ALREADY_FAILED'
        | 'BOOKING_ALREADY_CONFIRMED'
        | 'BOOKING_NOT_PENDING'
        | 'SEAT_NO_LONGER_HELD';
    };

/**
 * Unified, idempotent payment settlement used by PayOS webhook, PayOS status poll,
 * VNPay IPN, and (in PR P3) VNPay querydr reconciliation.
 * Always locks giao_dich -> phieu_dat_ve -> ghe_suat_chieu to match global lock order.
 */
export const processPaymentConfirmation = async (
  params: ProcessPaymentConfirmationParams,
): Promise<ProcessPaymentConfirmationResult> => {
  const domainService = params.bookingDomainService ?? bookingDomainService;
  const now = params.now ?? new Date();

  const result: ProcessPaymentConfirmationResult = await prisma.$transaction(
    async (tx) => {
      const stub = await tx.giaoDich.findUnique({
        where: { MaGiaoDich: params.maGiaoDich },
        select: { MaGiaoDich: true, MaPhieuDat: true },
      });
      if (!stub) {
        return {
          outcome: 'ALREADY_PROCESSED',
          alreadyProcessed: true,
          maGiaoDich: params.maGiaoDich,
          maPhieuDat: '',
        };
      }

      await paymentRepository.lockBookingTransactionsTx(tx, stub.MaPhieuDat);

      const currentTx = await tx.giaoDich.findUnique({
        where: { MaGiaoDich: params.maGiaoDich },
        include: {
          PhieuDatVe: {
            include: {
              KhachHang: true,
            },
          },
        },
      });
      if (!currentTx || !currentTx.KhaDung) {
        return {
          outcome: 'ALREADY_PROCESSED',
          alreadyProcessed: true,
          maGiaoDich: params.maGiaoDich,
          maPhieuDat: stub.MaPhieuDat,
        };
      }

      if (currentTx.TrangThai === 'THANH_CONG' || currentTx.TrangThai === 'DA_HOAN_TIEN') {
        return {
          outcome: 'ALREADY_PROCESSED',
          alreadyProcessed: true,
          maGiaoDich: currentTx.MaGiaoDich,
          maPhieuDat: currentTx.MaPhieuDat,
        };
      }

      if (currentTx.TrangThai === 'THAT_BAI' && !params.isSuccess) {
        return {
          outcome: 'ALREADY_PROCESSED',
          alreadyProcessed: true,
          maGiaoDich: currentTx.MaGiaoDich,
          maPhieuDat: currentTx.MaPhieuDat,
        };
      }

      if (params.isSuccess) {
        const previousStatus = currentTx.TrangThai;

        await tx.giaoDich.update({
          where: { MaGiaoDich: currentTx.MaGiaoDich },
          data: {
            TrangThai: 'THANH_CONG',
            NgayGiaoDich: now,
          },
        });

        if (previousStatus === 'THAT_BAI') {
          const refund = await paymentRepository.createAutoRefundIfMissingTx(tx, {
            maGiaoDich: currentTx.MaGiaoDich,
            soTienHoan: currentTx.SoTien,
            lyDo: 'Thanh toán thành công sau khi giao dịch hết hạn/bị hủy - cần hoàn tiền thủ công',
          });
          return {
            outcome: 'LATE_PAYMENT_REFUND_CREATED',
            alreadyProcessed: false,
            maGiaoDich: currentTx.MaGiaoDich,
            maPhieuDat: currentTx.MaPhieuDat,
            refundCreated: refund.created,
            reason: 'TRANSACTION_ALREADY_FAILED',
          };
        }

        const effectiveAccountId =
          params.maTaiKhoan ?? currentTx.PhieuDatVe.KhachHang?.MaTaiKhoan ?? null;
        const confirmResult = await domainService.confirmBookingFromPayment(tx, {
          maGiaoDich: currentTx.MaGiaoDich,
          maPhieuDat: currentTx.MaPhieuDat,
          maTaiKhoan: effectiveAccountId,
          now,
        });

        if (confirmResult.outcome === 'CONFIRMED') {
          return {
            outcome: 'CONFIRMED',
            alreadyProcessed: false,
            maGiaoDich: currentTx.MaGiaoDich,
            maPhieuDat: currentTx.MaPhieuDat,
          };
        }

        if (confirmResult.outcome === 'ALREADY_CONFIRMED') {
          const refund = await paymentRepository.createAutoRefundIfMissingTx(tx, {
            maGiaoDich: currentTx.MaGiaoDich,
            soTienHoan: currentTx.SoTien,
            lyDo: 'Thanh toán trùng cho phiếu đặt vé đã được thanh toán - cần hoàn tiền thủ công',
          });
          return {
            outcome: 'LATE_PAYMENT_REFUND_CREATED',
            alreadyProcessed: false,
            maGiaoDich: currentTx.MaGiaoDich,
            maPhieuDat: currentTx.MaPhieuDat,
            refundCreated: refund.created,
            reason: 'BOOKING_ALREADY_CONFIRMED',
          };
        }

        const refund = await paymentRepository.createAutoRefundIfMissingTx(tx, {
          maGiaoDich: currentTx.MaGiaoDich,
          soTienHoan: currentTx.SoTien,
          lyDo: 'Thanh toán quá hạn giữ ghế - cần hoàn tiền thủ công',
        });
        return {
          outcome: 'LATE_PAYMENT_REFUND_CREATED',
          alreadyProcessed: false,
          maGiaoDich: currentTx.MaGiaoDich,
          maPhieuDat: currentTx.MaPhieuDat,
          refundCreated: refund.created,
          reason: confirmResult.reason,
        };
      }

      // Failure path for CHO_XU_LY
      await tx.giaoDich.update({
        where: { MaGiaoDich: currentTx.MaGiaoDich },
        data: { TrangThai: 'THAT_BAI' },
      });

      const effectiveAccountId =
        params.maTaiKhoan ?? currentTx.PhieuDatVe.KhachHang?.MaTaiKhoan ?? null;
      await domainService.failBookingFromPayment(tx, {
        maPhieuDat: currentTx.MaPhieuDat,
        maTaiKhoan: effectiveAccountId,
      });

      return {
        outcome: 'FAILED',
        alreadyProcessed: false,
        maGiaoDich: currentTx.MaGiaoDich,
        maPhieuDat: currentTx.MaPhieuDat,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );

  if (!result.alreadyProcessed && (result.outcome === 'CONFIRMED' || result.outcome === 'FAILED')) {
    void emitSeatStatusChangedByBooking(result.maPhieuDat);
  }

  return result;
};

const cancelStalePayosLinks = async (orderCodes: number[]): Promise<void> => {
  for (const orderCode of orderCodes) {
    try {
      await payOS.paymentRequests.cancel(orderCode);
    } catch (error) {
      console.warn(`[PayOS] Không thể hủy link cũ orderCode=${orderCode}:`, error);
    }
  }
};

const executePayosLinkFlow = async (
  maPhieuDat: string,
  scope: paymentRepository.ReservePaymentScope,
) => {
  await assertPaymentGatewayAvailable('PAYOS');

  // Phase 1: reserve attempt inside a short locked transaction
  const reservation = await paymentRepository.reservePaymentAttemptTx(
    maPhieuDat,
    'PAYOS',
    scope,
  );

  if (reservation.action === 'REUSE') {
    return {
      checkoutUrl: reservation.transaction.PaymentUrl!,
      qrCode: reservation.transaction.QrCode || null,
      orderCode: Number(reservation.transaction.MaGiaoDichNgoai),
      maGiaoDich: reservation.transaction.MaGiaoDich,
      maPhieuDat: reservation.booking.MaPhieuDat,
      amount: Number(reservation.booking.TongTien),
      expiresAt: reservation.transaction.HetHanLuc
        ? Math.floor(reservation.transaction.HetHanLuc.getTime() / 1000)
        : null,
    };
  }

  // Phase 2: call external gateway outside DB transaction
  await cancelStalePayosLinks(reservation.stalePayosOrderCodes);

  const orderCode = Number(reservation.transaction.MaGiaoDichNgoai);
  const amount = Number(reservation.booking.TongTien);
  const expiredAtUnix = Math.floor(reservation.expiresAt.getTime() / 1000);

  let payosResponse;
  try {
    payosResponse = await payOS.paymentRequests.create({
      orderCode,
      amount,
      description: `DAT VE PHIM ${reservation.booking.MaPhieuDat.substring(0, 8)}`.toUpperCase(),
      cancelUrl: env.PAYOS_CANCEL_URL,
      returnUrl: env.PAYOS_RETURN_URL,
      expiredAt: expiredAtUnix,
      items: reservation.booking.ChiTietDatVes.map((detail) => ({
        name: `Ghe ${detail.MaGheSuatChieu.substring(0, 8)}`.toUpperCase(),
        quantity: 1,
        price: Number(detail.GiaVe),
      })),
    });
  } catch (error) {
    try {
      await paymentRepository.markPaymentAttemptFailed(reservation.transaction.MaGiaoDich);
    } catch (cleanupError) {
      console.error(
        `[PayOS] Không thể cập nhật THAT_BAI cho giao dịch ${reservation.transaction.MaGiaoDich}:`,
        cleanupError,
      );
    }
    throw error;
  }

  // Phase 3: persist issued link details on the reserved pending transaction
  const effectiveExpiresAt = payosResponse.expiredAt
    ? new Date(payosResponse.expiredAt * 1000)
    : reservation.expiresAt;

  await paymentRepository.savePaymentLinkDetails(reservation.transaction.MaGiaoDich, {
    paymentUrl: payosResponse.checkoutUrl,
    qrCode: payosResponse.qrCode || null,
    expiresAt: effectiveExpiresAt,
  });

  return {
    checkoutUrl: payosResponse.checkoutUrl,
    qrCode: payosResponse.qrCode || null,
    orderCode: payosResponse.orderCode,
    maGiaoDich: reservation.transaction.MaGiaoDich,
    maPhieuDat: reservation.booking.MaPhieuDat,
    amount: payosResponse.amount,
    expiresAt: payosResponse.expiredAt || expiredAtUnix,
  };
};

/**
 * Creates (or reuses an active) PayOS payment link for a pending booking.
 */
export const createPayosLink = async (maPhieuDat: string, maTaiKhoan: string) => {
  await assertPaymentGatewayAvailable('PAYOS');
  const customer = await findCustomerByAccountId(maTaiKhoan);
  if (!customer) {
    throw new BadRequestError('Tài khoản không phải là khách hàng hợp lệ.');
  }

  return executePayosLinkFlow(maPhieuDat, {
    type: 'CUSTOMER',
    maKhachHang: customer.MaKhachHang,
    maTaiKhoan,
  });
};

export const createCounterPayosLink = async (maPhieuDat: string, adminAccountId: string) =>
  executePayosLinkFlow(maPhieuDat, {
    type: 'COUNTER',
    adminAccountId,
  });

/**
 * Handles Webhook callbacks from PayOS.
 */
export const handleWebhook = async (webhookBody: any) => {
  if (!webhookBody || !webhookBody.signature || !webhookBody.data) {
    throw new BadRequestError('Webhook payload không hợp lệ.');
  }

  // 1. Verify webhook signature
  let verifiedData;
  try {
    verifiedData = await payOS.webhooks.verify(webhookBody);
  } catch (error) {
    throw new BadRequestError('Chữ ký webhook không hợp lệ.');
  }

  const orderCode = verifiedData.orderCode;

  // Handle test confirmation webhook
  if (verifiedData.description === 'confirm-webhook' || orderCode === 123) {
    return { success: true, message: 'Webhook confirm event success' };
  }

  // 2. Find transaction in our DB
  const transaction = await paymentRepository.findPayosTransactionByOrderCode(orderCode.toString());

  if (!transaction) {
    console.warn(`[PayOS Webhook] Không tìm thấy giao dịch cho orderCode: ${orderCode}`);
    return { success: true, message: 'Transaction not found, acknowledged' };
  }

  // 3. Verify webhook amount against stored transaction amount
  if (!paymentRepository.isAmountMatchingVnd(Number(verifiedData.amount), transaction.SoTien)) {
    console.warn(
      `[PayOS Webhook] Lệch số tiền cho orderCode=${orderCode}: nhận=${verifiedData.amount}, mong đợi=${transaction.SoTien}`,
    );
    throw new BadRequestError('Số tiền thanh toán không khớp với giao dịch.');
  }

  const isPaid = verifiedData.code === '00';
  const result = await processPaymentConfirmation({
    maGiaoDich: transaction.MaGiaoDich,
    isSuccess: isPaid,
  });

  return {
    success: true,
    message: result.alreadyProcessed ? 'Transaction already processed' : 'Processed successfully',
    outcome: result.outcome,
  };
};

/**
 * Checks transaction status and polls PayOS API for synchronization if pending.
 */
export const checkPaymentStatus = async (maGiaoDich: string, maTaiKhoan: string, allowCounterSale = false) => {
  const customer = allowCounterSale ? null : await findCustomerByAccountId(maTaiKhoan);
  if (!allowCounterSale && !customer) throw new BadRequestError('Tài khoản không phải là khách hàng hợp lệ.');

  const transaction = await paymentRepository.findTransactionForStatusLookup(maGiaoDich, 'PAYOS');
  if (!transaction) {
    throw new NotFoundError('Không tìm thấy giao dịch.');
  }

  const canView = allowCounterSale
    ? transaction.PhieuDatVe.KenhDat === 'TAI_QUAY'
    : transaction.PhieuDatVe.KhachHang?.MaTaiKhoan === maTaiKhoan;
  if (!canView) {
    throw new BadRequestError('Bạn không có quyền xem thông tin giao dịch này.');
  }

  // Poll PayOS API for updates if status is CHO_XU_LY
  if (transaction.TrangThai === 'CHO_XU_LY' && transaction.MaGiaoDichNgoai) {
    try {
      const orderCode = Number(transaction.MaGiaoDichNgoai);
      const payosLink = await payOS.paymentRequests.get(orderCode);

      if (payosLink.status === 'PAID') {
        const paidAmount = Number(
          (payosLink as { amountPaid?: number; amount?: number }).amountPaid ?? payosLink.amount,
        );
        if (!paymentRepository.isAmountMatchingVnd(paidAmount, transaction.SoTien)) {
          console.warn(
            `[PayOS Poll] Lệch số tiền cho orderCode=${orderCode}: nhận=${paidAmount}, mong đợi=${transaction.SoTien}`,
          );
        } else {
          await processPaymentConfirmation({
            maGiaoDich: transaction.MaGiaoDich,
            isSuccess: true,
            maTaiKhoan: allowCounterSale ? null : maTaiKhoan,
          });
        }
      } else if (['CANCELLED', 'EXPIRED', 'FAILED'].includes(payosLink.status)) {
        await processPaymentConfirmation({
          maGiaoDich: transaction.MaGiaoDich,
          isSuccess: false,
          maTaiKhoan: allowCounterSale ? null : maTaiKhoan,
        });
      }
    } catch (err) {
      console.error('[Sync Status checkPaymentStatus] Lỗi khi đồng bộ từ PayOS API:', err);
    }
  }

  const latest = await paymentRepository.findTransactionStatusSnapshot(transaction.MaGiaoDich);
  const current = latest ?? transaction;

  return {
    maGiaoDich: current.MaGiaoDich,
    maPhieuDat: current.MaPhieuDat,
    trangThaiGiaoDich: current.TrangThai,
    trangThaiPhieuDatVe: current.PhieuDatVe.TrangThai,
    phuongThuc: current.PhuongThuc,
    soTien: Number(current.SoTien),
    ngayGiaoDich: current.NgayGiaoDich,
    orderCode: current.MaGiaoDichNgoai ? Number(current.MaGiaoDichNgoai) : null,
  };
};

/**
 * Creates (or reuses an active) signed VNPay Sandbox payment URL for a pending booking.
 */
export const createVnpayLink = async (
  maPhieuDat: string,
  maTaiKhoan: string,
  clientIp: string,
) => {
  await assertPaymentGatewayAvailable('VNPAY');
  const customer = await findCustomerByAccountId(maTaiKhoan);
  if (!customer) {
    throw new BadRequestError('Tài khoản không phải là khách hàng hợp lệ.');
  }

  // Phase 1: reserve attempt inside a short locked transaction
  const reservation = await paymentRepository.reservePaymentAttemptTx(
    maPhieuDat,
    'VNPAY',
    {
      type: 'CUSTOMER',
      maKhachHang: customer.MaKhachHang,
      maTaiKhoan,
    },
  );

  if (reservation.action === 'REUSE') {
    return {
      paymentUrl: reservation.transaction.PaymentUrl!,
      vnpTxnRef: reservation.transaction.MaGiaoDichNgoai!,
      maGiaoDich: reservation.transaction.MaGiaoDich,
      maPhieuDat: reservation.booking.MaPhieuDat,
      amount: Number(reservation.booking.TongTien),
      expiresAt: reservation.transaction.HetHanLuc!,
    };
  }

  // Phase 2: cancel any superseded PayOS links and sign VNPay URL outside DB transaction
  await cancelStalePayosLinks(reservation.stalePayosOrderCodes);

  const transactionReference = reservation.transaction.MaGiaoDichNgoai!;
  const now = new Date();
  const vnpayParams: Record<string, string> = {
    vnp_Version: '2.1.0',
    vnp_Command: 'pay',
    vnp_TmnCode: env.VNPAY_TMN_CODE,
    vnp_Amount: Math.round(Number(reservation.booking.TongTien) * 100).toString(),
    vnp_CreateDate: formatVNPayDateGmt7(now),
    vnp_ExpireDate: formatVNPayDateGmt7(reservation.expiresAt),
    vnp_CurrCode: 'VND',
    vnp_IpAddr: normalizeIp(clientIp),
    vnp_Locale: 'vn',
    vnp_OrderInfo: `Thanh toan phieu dat ve ${maPhieuDat}`.substring(0, 100),
    vnp_OrderType: 'other',
    vnp_ReturnUrl: env.VNPAY_CALLBACK_URL
      || `${env.BACKEND_PUBLIC_URL}${env.API_PREFIX}/payment/vnpay/return`,
    vnp_TxnRef: transactionReference,
  };
  const sortedParams = sortVNPayParams(vnpayParams);
  sortedParams.vnp_SecureHash = generateVNPaySecureHash(vnpayParams, env.VNPAY_HASH_SECRET);
  const paymentUrl = `${env.VNPAY_PAYMENT_URL}?${stringifyVNPayParams(sortedParams)}`;

  // Phase 3: persist signed URL and expiration
  await paymentRepository.savePaymentLinkDetails(reservation.transaction.MaGiaoDich, {
    paymentUrl,
    qrCode: null,
    expiresAt: reservation.expiresAt,
  });

  return {
    paymentUrl,
    vnpTxnRef: transactionReference,
    maGiaoDich: reservation.transaction.MaGiaoDich,
    maPhieuDat,
    amount: Number(reservation.booking.TongTien),
    expiresAt: reservation.expiresAt,
  };
};

/**
 * Applies an authenticated VNPay IPN notification exactly once.
 */
export const handleVnpayIpn = async (queryParams: Record<string, unknown>) => {
  if (!verifyVNPaySignature(queryParams, env.VNPAY_HASH_SECRET)) {
    return { RspCode: '97', Message: 'Invalid signature' };
  }

  const transactionReference = typeof queryParams.vnp_TxnRef === 'string'
    ? queryParams.vnp_TxnRef
    : '';
  const receivedAmount = typeof queryParams.vnp_Amount === 'string'
    ? Number(queryParams.vnp_Amount)
    : Number.NaN;
  if (!transactionReference || !Number.isFinite(receivedAmount)) {
    return { RspCode: '99', Message: 'Input required data missing' };
  }

  const transaction = await paymentRepository.findVnpayTransactionByReference(transactionReference);
  if (!transaction) return { RspCode: '01', Message: 'Order not found' };

  if (!paymentRepository.isVnpayAmountMatching(receivedAmount, transaction.SoTien)) {
    return { RspCode: '04', Message: 'Invalid amount' };
  }

  const isSuccess = queryParams.vnp_ResponseCode === '00'
    && queryParams.vnp_TransactionStatus === '00';
  const result = await processPaymentConfirmation({
    maGiaoDich: transaction.MaGiaoDich,
    isSuccess,
  });

  if (result.alreadyProcessed) {
    return { RspCode: '02', Message: 'Order already confirmed' };
  }

  return { RspCode: '00', Message: 'Confirm Success' };
};

const syncVnpayTransactionWithGateway = async (
  transaction: {
    MaGiaoDich: string;
    MaGiaoDichNgoai: string | null;
    SoTien: Prisma.Decimal;
    NgayTao: Date;
  },
  clientIp: string,
  maTaiKhoan: string | null,
): Promise<{
  gatewayStatus: string;
  confirmation: ProcessPaymentConfirmationResult | null;
}> => {
  const queryRes = await queryVnpayTransaction({
    txnRef: transaction.MaGiaoDichNgoai!,
    transactionDate: transaction.NgayTao,
    orderInfo: `Truy van giao dich ${transaction.MaGiaoDichNgoai}`,
    ipAddr: clientIp,
    tmnCode: env.VNPAY_TMN_CODE,
    hashSecret: env.VNPAY_HASH_SECRET,
    apiUrl: env.VNPAY_API_URL,
  });

  if (queryRes.vnp_ResponseCode !== '00') {
    return {
      gatewayStatus: `RESPONSE_${queryRes.vnp_ResponseCode ?? 'UNKNOWN'}`,
      confirmation: null,
    };
  }

  const txStatus = queryRes.vnp_TransactionStatus ?? '';
  if (txStatus === '00') {
    if (!paymentRepository.isVnpayAmountMatching(Number(queryRes.vnp_Amount), transaction.SoTien)) {
      console.warn(
        `[VNPay querydr] Lệch số tiền cho txnRef=${transaction.MaGiaoDichNgoai}: nhận=${queryRes.vnp_Amount}, mong đợi=${Math.round(Number(transaction.SoTien) * 100)}`,
      );
      return { gatewayStatus: 'AMOUNT_MISMATCH', confirmation: null };
    }

    const confirmation = await processPaymentConfirmation({
      maGiaoDich: transaction.MaGiaoDich,
      isSuccess: true,
      maTaiKhoan,
    });
    return { gatewayStatus: '00', confirmation };
  }

  if (txStatus === '01' || txStatus === '') {
    return { gatewayStatus: txStatus || 'PENDING', confirmation: null };
  }

  const confirmation = await processPaymentConfirmation({
    maGiaoDich: transaction.MaGiaoDich,
    isSuccess: false,
    maTaiKhoan,
  });
  return { gatewayStatus: txStatus, confirmation };
};

export const checkVnpayStatus = async (
  maGiaoDich: string,
  maTaiKhoan: string,
  clientIp = '127.0.0.1',
) => {
  const customer = await findCustomerByAccountId(maTaiKhoan);
  if (!customer) {
    throw new BadRequestError('Tài khoản không phải là khách hàng hợp lệ.');
  }

  const transaction = await paymentRepository.findTransactionForStatusLookup(maGiaoDich, 'VNPAY');
  if (!transaction) throw new NotFoundError('Không tìm thấy giao dịch VNPay.');
  if (transaction.PhieuDatVe.KhachHang?.MaTaiKhoan !== maTaiKhoan) {
    throw new BadRequestError('Bạn không có quyền xem thông tin giao dịch này.');
  }

  if (transaction.TrangThai === 'CHO_XU_LY' && transaction.MaGiaoDichNgoai) {
    try {
      await syncVnpayTransactionWithGateway(transaction, clientIp, maTaiKhoan);
    } catch (err) {
      console.error('[Sync Status checkVnpayStatus] Lỗi khi đồng bộ từ VNPay querydr:', err);
    }
  }

  const latest = await paymentRepository.findTransactionStatusSnapshot(transaction.MaGiaoDich);
  const current = latest ?? transaction;

  return {
    status: current.TrangThai,
    bookingStatus: current.PhieuDatVe.TrangThai,
    amount: Number(current.SoTien),
    maGiaoDich: current.MaGiaoDich,
    maPhieuDat: current.MaPhieuDat,
  };
};

/**
 * Admin reconciliation against PayOS or VNPay for pending (`CHO_XU_LY`)
 * or failed (`THAT_BAI`, late-payment recovery) online transactions.
 */
export const reconcileTransaction = async (maGiaoDich: string, clientIp = '127.0.0.1') => {
  const transaction = await paymentRepository.findTransactionByIdForReconcile(maGiaoDich);
  if (!transaction) {
    throw new NotFoundError('Không tìm thấy giao dịch.');
  }

  if (transaction.PhuongThuc !== 'PAYOS' && transaction.PhuongThuc !== 'VNPAY') {
    throw new BadRequestError('Chỉ hỗ trợ đối soát giao dịch trực tuyến PayOS hoặc VNPay.');
  }

  const previousStatus = transaction.TrangThai;
  if (previousStatus === 'THANH_CONG' || previousStatus === 'DA_HOAN_TIEN') {
    return {
      maGiaoDich: transaction.MaGiaoDich,
      maPhieuDat: transaction.MaPhieuDat,
      phuongThuc: transaction.PhuongThuc,
      previousStatus,
      currentStatus: previousStatus,
      bookingStatus: transaction.PhieuDatVe.TrangThai,
      gatewayStatus: 'SKIPPED_FINALIZED',
      reconciled: false,
      outcome: 'ALREADY_PROCESSED' as const,
    };
  }

  if (!transaction.MaGiaoDichNgoai) {
    throw new BadRequestError('Giao dịch chưa có mã tham chiếu cổng thanh toán để đối soát.');
  }

  let gatewayStatus = 'UNKNOWN';
  let confirmation: ProcessPaymentConfirmationResult | null = null;

  if (transaction.PhuongThuc === 'PAYOS') {
    const payosLink = await payOS.paymentRequests.get(Number(transaction.MaGiaoDichNgoai));
    gatewayStatus = payosLink.status;

    if (payosLink.status === 'PAID') {
      const paidAmount = Number(
        (payosLink as { amountPaid?: number; amount?: number }).amountPaid ?? payosLink.amount,
      );
      if (!paymentRepository.isAmountMatchingVnd(paidAmount, transaction.SoTien)) {
        throw new BadRequestError('Số tiền từ PayOS không khớp với giao dịch.');
      }
      confirmation = await processPaymentConfirmation({
        maGiaoDich: transaction.MaGiaoDich,
        isSuccess: true,
      });
    } else if (['CANCELLED', 'EXPIRED', 'FAILED'].includes(payosLink.status)) {
      confirmation = await processPaymentConfirmation({
        maGiaoDich: transaction.MaGiaoDich,
        isSuccess: false,
      });
    }
  } else {
    const syncResult = await syncVnpayTransactionWithGateway(transaction, clientIp, null);
    gatewayStatus = syncResult.gatewayStatus;
    if (gatewayStatus === 'AMOUNT_MISMATCH') {
      throw new BadRequestError('Số tiền từ VNPay không khớp với giao dịch.');
    }
    confirmation = syncResult.confirmation;
  }

  const latest = await paymentRepository.findTransactionStatusSnapshot(transaction.MaGiaoDich);
  const current = latest ?? transaction;

  return {
    maGiaoDich: current.MaGiaoDich,
    maPhieuDat: current.MaPhieuDat,
    phuongThuc: current.PhuongThuc,
    previousStatus,
    currentStatus: current.TrangThai,
    bookingStatus: current.PhieuDatVe.TrangThai,
    gatewayStatus,
    reconciled: Boolean(confirmation && !confirmation.alreadyProcessed),
    outcome: confirmation?.outcome ?? 'UNCHANGED',
  };
};

export const checkCounterPayosStatus = (maGiaoDich: string) =>
  checkPaymentStatus(maGiaoDich, '', true);
