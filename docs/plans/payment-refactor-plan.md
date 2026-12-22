# Payment & Refund Module Refactor — Spec & Multi-PR Plan

> **Dự án:** NexCinema Backend (`https://github.com/Nex-Cinema/backend`)  
> **Nền codebase:** `main` tại commit `7d662f8` (kiến trúc **feature-based** theo `ARCHITECTURE.md`, chỉ còn 2 actor **`ADMIN`** và **`CUSTOMER`**, đã bỏ `STAFF`)  
> **Nhánh tích hợp chung:** `refactor/booking-payment`  
> **Nguyên tắc:** Chia nhỏ thành các PR độc lập, dễ review; **không dồn 1 PR**. Mọi import chéo sang `booking` **bắt buộc** đi qua `src/modules/booking` (`index.ts`) theo `tests/architecture/module-boundaries.test.ts`.

---

## Tổng quan lộ trình PR (Tổng cộng 10 PR)

```text
main (7d662f8)
  └── refactor/booking-payment  (nhánh tích hợp chung)
        ├── PR 0   : chore/foundation-schema-contract        (Foundation chung — merge đầu tiên)
        ├── PR B1  : feat/booking-pr1-locking-expiry         (Booking — khóa FOR UPDATE & job hết hạn)
        ├── PR B2  : feat/booking-pr2-reservation-idempotency(Booking — idempotency, hủy vé & giá vé)
        ├── PR B3  : feat/booking-pr3-domain-contract        (Booking — BookingDomainService & admission)
        ├── PR B4  : feat/booking-pr4-tests                  (Booking — concurrency & integration tests)
        ├── PR P1  : feat/payment-pr1-idempotent-links       (Payment — link PayOS/VNPay idempotent)
        ├── PR P2  : feat/payment-pr2-confirmation-late-payment (Payment — confirm & Late Payment)
        ├── PR P3  : feat/payment-pr3-vnpay-reconcile        (Payment — return URL, querydr & đối soát)
        └── PR P4  : feat/payment-pr4-refund-and-tests       (Payment — refund CHO_HOAN_TIEN & tests)
  ──▶ PR Final     : refactor/booking-payment ──▶ main       (Sau khi toàn bộ test & review xanh)
```

- **Số PR thuộc module Payment & Refund:** **4 PR (`PR P1 → PR P4`)** + làm chung `PR 0`.
- **Thứ tự phụ thuộc:**
  - `PR P1` bắt đầu ngay sau `PR 0` (song song với `PR B1`, `PR B2`).
  - `PR P2` và `PR P4` tích hợp trực tiếp `bookingDomainService` từ `PR B3` (nếu làm trước khi `PR B3` merge thì bám đúng interface `IBookingDomainService` ở `PR 0`).
  - `PR P3` bám vào `processPaymentConfirmation` từ `PR P2`.

---

## Những gì ĐÃ CÓ trên `main` (`7d662f8`) — Không làm trùng

- **Quản lý bật/tắt cổng thanh toán (`billing/gateway`):** Đã có `CauHinhCongThanhToan` và `assertPaymentGatewayAvailable('PAYOS' | 'VNPAY')` tại `src/modules/billing/gateway/paymentGateway.service.ts` — giữ nguyên.
- **PayOS bán vé tại quầy (`counter-sale`):** Đã có `createCounterPayosLink` và `checkPaymentStatus(..., allowCounterSale = true)` trong `src/modules/billing/payment/payment.service.ts`.
- **VNPay `vnp_ExpireDate` & Callback URL:** Đã có `vnp_ExpireDate` và `env.VNPAY_CALLBACK_URL || ${env.BACKEND_PUBLIC_URL}${env.API_PREFIX}/payment/vnpay/return` (chỉ cần kiểm tra/hoàn thiện redirect sang frontend).
- **Serialize refund claim:** Đã có `src/modules/billing/refund/refundSettlement.ts` (`claimRefundTransaction`, `cancelRefundedBooking`) từ commit `e721636` — sẽ nâng cấp để tương thích `CHO_HOAN_TIEN` và Late Payment (`HET_HAN`/`DA_HUY`).
- **Đã bỏ `STAFF`:** Mọi nghiệp vụ quản trị hoàn tiền/giao dịch/bán vé quầy đều thuộc `ADMIN`.

---

## Phần 0 — PR 0 Shared Foundation & Contract (`chore/foundation-schema-contract`)

Merge vào `refactor/booking-payment` **đầu tiên** trước khi 2 người tách nhánh `PR B1` và `PR P1`.

### 0.1 Thay đổi `prisma/schema.prisma` (1 migration duy nhất)

1. **Enum `TrangThaiPhieuDatVe` — thêm `CHO_HOAN_TIEN`:**
   ```prisma
   enum TrangThaiPhieuDatVe {
     CHO_THANH_TOAN
     DA_THANH_TOAN
     CHO_HOAN_TIEN
     DA_HUY
     HET_HAN
   }
   ```
2. **Model `PhieuDatVe`:**
   - Thêm `HetHanLuc DateTime?`
   - Thêm `IdempotencyKey String? @unique @db.VarChar(100)`
   - Thêm `@@index([TrangThai, HetHanLuc])`
3. **Model `GheSuatChieu`:**
   - Thêm `@@unique([MaSuatChieu, MaGhe])`
   - Thêm `@@index([TrangThai, ThoiGianGiuGhe])`
   - Thêm `@@index([MaTaiKhoanGiu])`
4. **Model `GiaoDich`:**
   - Thêm `PaymentUrl String? @db.Text`
   - Thêm `QrCode String? @db.Text`
   - Thêm `HetHanLuc DateTime?`
   - Thêm `@@unique([PhuongThuc, MaGiaoDichNgoai])`
   - Thêm `@@index([MaGiaoDichNgoai])`
5. **Model `LichSuHoanTien`:**
   - Thêm `LyDoTuChoi String? @db.Text`

### 0.2 Constants & Env dùng chung
- `src/shared/booking.constants.ts`: `MAX_SEATS_PER_BOOKING = 8`, `REFUND_CUTOFF_MINUTES = 60`.
- `src/config/env.ts` & `.env.example`:
  - Giữ nguyên `VNPAY_FRONTEND_RETURN_URL` (URL trang kết quả thanh toán trên Frontend, đã có sẵn trong `src/config/env.ts`).
  - `VNPAY_API_URL` (URL VNPay `querydr` API).

### 0.3 Shared Contract — `src/modules/booking/bookingDomain.types.ts` (export qua `src/modules/booking/index.ts`)

```ts
import type { Prisma } from '@prisma/client';

export type ConfirmBookingResult =
  | { outcome: 'CONFIRMED'; seatIds: string[] }
  | { outcome: 'ALREADY_CONFIRMED' }
  | { outcome: 'LATE_PAYMENT_CONFLICT'; reason: 'BOOKING_NOT_PENDING' | 'SEAT_NO_LONGER_HELD' };

export interface IBookingDomainService {
  confirmBookingFromPayment(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; maTaiKhoan: string | null; now: Date },
  ): Promise<ConfirmBookingResult>;

  failBookingFromPayment(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; maTaiKhoan: string | null },
  ): Promise<void>;

  markBookingPendingRefund(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; maKhachHang: string; now: Date },
  ): Promise<{ maPhieuDat: string; tongTien: number }>;

  finalizeBookingRefundApproved(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string; allowFromPaid?: boolean },
  ): Promise<void>;

  restoreBookingFromRejectedRefund(
    tx: Prisma.TransactionClient,
    params: { maPhieuDat: string },
  ): Promise<void>;
}
```

---

## Phần 1 — Phạm vi & Ranh giới sở hữu file (Payment & Refund)

### Files ĐƯỢC PHÉP sửa / tạo
- `src/modules/billing/payment/payment.repository.ts` *(mới)*
- `src/modules/billing/payment/payment.validator.ts` *(mới)*
- `src/modules/billing/payment/payment.routes.ts`
- `src/modules/billing/payment/payment.controller.ts`
- `src/modules/billing/payment/payment.service.ts`
- `src/utils/payos.util.ts`, `src/utils/vnpay.util.ts`
- `src/modules/billing/refund/hoantien.routes.ts`, `hoantien.admin.routes.ts`, `hoantien.controller.ts`, `hoantien.service.ts`, `hoantien.repository.ts`, `hoantien.validator.ts`, `refundSettlement.ts`
- `src/modules/billing/transaction/giaodich.routes.ts`, `giaodich.controller.ts`, `giaodich.service.ts`, `giaodich.validator.ts`
- `tests/integration/payment.test.ts` *(mới)*, `adminRefund.test.ts`, `giaodich.test.ts`, `lichsu-review-refund.test.ts`

### Files KHÔNG ĐƯỢC đụng
- `src/modules/booking/*` *(chỉ import qua `../../booking`)*
- `src/modules/showtime/*`
- `src/modules/admission/*`
- `src/jobs/releaseExpiredSeatHolds.job.ts`, `src/server.ts`

---

## Phần 2 — Đặc tả kỹ thuật (Payment & Refund Spec trên nền `7d662f8`)

### 2.1 State Lifecycle (TO-BE)

```mermaid
stateDiagram-v2
    [*] --> CHO_XU_LY : Online checkout / Counter PAYOS / Switch provider
    [*] --> THANH_CONG : Counter TIEN_MAT / Dev simulated
    CHO_XU_LY --> THANH_CONG : Webhook / IPN / Poll / querydr (signature + amount OK)
    CHO_XU_LY --> THAT_BAI : Fail / Expired / Switch provider / Cancel
    THAT_BAI --> THANH_CONG : Late payment thật về sau khi hết hạn (+ auto LichSuHoanTien CHO_XU_LY)
    THANH_CONG --> DA_HOAN_TIEN : Admin approve refund / Admin direct refund
    DA_HOAN_TIEN --> [*]
```

```mermaid
stateDiagram-v2
    [*] --> CHO_XU_LY : Customer yeuCauHoanTien / Late payment auto-refund
    [*] --> DA_HOAN : Admin direct refund
    CHO_XU_LY --> DA_HOAN : Admin duyệt (GiaoDich -> DA_HOAN_TIEN, Booking -> DA_HUY, ghế -> TRONG)
    CHO_XU_LY --> TU_CHOI : Admin từ chối (Booking -> DA_THANH_TOAN nếu CHO_HOAN_TIEN, lưu LyDoTuChoi)
    DA_HOAN --> [*]
    TU_CHOI --> [*]
```

### 2.2 Tạo link thanh toán Idempotent (Customer PayOS, Counter PayOS, VNPay)
- **Không bao giờ ghi đè `MaGiaoDichNgoai`** trên bản ghi `GiaoDich` đang có link.
- Kiểm tra `GiaoDich (CHO_XU_LY)` hiện tại:
  1. **Cùng cổng + đã có `PaymentUrl` + `HetHanLuc > now`:** trả lại chính link/QR/mã cũ (Idempotent).
  2. **Cùng cổng + `MaGiaoDichNgoai === null`:** sinh mã duy nhất (retry nếu `P2002` từ `@@unique([PhuongThuc, MaGiaoDichNgoai])`), tạo link, lưu `MaGiaoDichNgoai`, `PaymentUrl`, `QrCode`, `HetHanLuc`.
  3. **Khác cổng (`PAYOS ↔ VNPAY`) hoặc link cũ hết hạn nhưng booking còn hạn:** hủy link PayOS cũ (best-effort `payOS.paymentRequests.cancel`), conditional update `GiaoDich` cũ → `THAT_BAI`, **tạo bản ghi `GiaoDich` mới** `CHO_XU_LY`.
- **Truyền thời hạn xuống cổng:**
  - **PayOS:** truyền `expiredAt: Math.floor(expiresAt.getTime() / 1000)` cho cả `createPayosLink` lẫn `createCounterPayosLink` (lấy `min(booking.HetHanLuc, min(ThoiGianGiuGhe))`).
  - **VNPay:** giữ `vnp_ExpireDate` chuẩn múi giờ GMT+7 (`Asia/Ho_Chi_Minh`).

### 2.3 Xác nhận thanh toán tập trung (`processPaymentConfirmation`)
Dùng chung cho **PayOS Webhook**, **PayOS Status Poll**, **VNPay IPN**, và **VNPay `querydr` Reconciliation**:
1. **Xác thực ngoài transaction:**
   - **PayOS Webhook:** `payOS.webhooks.verify` + **bắt buộc check `Number(verifiedData.amount) === Number(transaction.SoTien)`**.
   - **PayOS Poll:** check `payosLink.status === 'PAID' && Number(payosLink.amountPaid) === Number(transaction.SoTien)`.
   - **VNPay IPN:** `verifyVNPaySignature` (`RspCode: '97'`) + check `vnp_Amount` (`RspCode: '04'`) + `isSuccess = (vnp_ResponseCode === '00' && vnp_TransactionStatus === '00')`.
2. **Trong `prisma.$transaction`:**
   - Lock dòng `GiaoDich` (`SELECT ... FROM giao_dich WHERE MaGiaoDich = ? FOR UPDATE`).
   - Nếu `THANH_CONG` hoặc `DA_HOAN_TIEN` → trả idempotent (`alreadyProcessed: true`; VNPay `RspCode: '02'`).
   - Nếu `isSuccess === true`:
     - Ghi nhận `previousStatus = currentTx.TrangThai`.
     - Update `GiaoDich → THANH_CONG`, `NgayGiaoDich = now`.
     - Nếu `previousStatus === 'CHO_XU_LY'`: gọi `bookingDomainService.confirmBookingFromPayment(tx, { maPhieuDat, maTaiKhoan, now })`.
       - Nếu `LATE_PAYMENT_CONFLICT` → giữ `GiaoDich = THANH_CONG`, **không đụng ghế**, tự tạo `LichSuHoanTien (CHO_XU_LY)` (nếu chưa có) với lý do `"Thanh toán quá hạn giữ ghế - cần hoàn tiền thủ công"`.
     - Nếu `previousStatus === 'THAT_BAI'` (webhook đến trễ sau khi job/cancel đã đóng giao dịch): **không** gọi confirm đè booking cũ, tự tạo `LichSuHoanTien (CHO_XU_LY)` với lý do `"Thanh toán thành công sau khi giao dịch hết hạn/bị hủy - cần hoàn tiền thủ công"`.
   - Nếu `isSuccess === false` và `previousStatus === 'CHO_XU_LY'`:
     - Update `GiaoDich → THAT_BAI`.
     - Gọi `bookingDomainService.failBookingFromPayment(tx, { maPhieuDat, maTaiKhoan })`.

### 2.4 VNPay Return URL & `querydr` Reconciliation
- `GET /api/v1/payment/vnpay/return`: verify chữ ký để lấy `status=success|failed` và redirect sang `env.VNPAY_FRONTEND_RETURN_URL` (chỉ phục vụ UI, không update DB).
- Thêm `queryVnpayTransaction` trong `src/utils/vnpay.util.ts` theo spec VNPay v2.1.0 (`vnp_Command: 'querydr'`, HMAC-SHA512 nối bằng `|`, verify `vnp_SecureHash` của response).
- Tích hợp vào `checkVnpayStatus` khi `GiaoDich === CHO_XU_LY` + thêm endpoint Admin `POST /api/v1/admin/giao-dich/:maGiaoDich/doi-soat` cho cả **PayOS** và **VNPay**.

### 2.5 Hợp nhất & chuẩn hóa Refund (`hoantien`, `refundSettlement.ts`, `giaodich`)
- **Customer gửi yêu cầu hoàn tiền (`POST /api/v1/hoan-tien/yeu-cau`):**
  - Trong `prisma.$transaction`: gọi `bookingDomainService.markBookingPendingRefund` (`DA_THANH_TOAN → CHO_HOAN_TIEN`, check `DaCheckIn === false`, `>= T - 60m`), kiểm tra chưa có `LichSuHoanTien (CHO_XU_LY | DA_HOAN)`, tạo `LichSuHoanTien (CHO_XU_LY)`.
- **Admin duyệt hoàn tiền (`PATCH /api/v1/admin/hoan-tien/:maHoanTien/duyet`):**
  - Conditional update `LichSuHoanTien (WHERE TrangThai: 'CHO_XU_LY') → DA_HOAN`, `NgayHoanTien = now`.
  - Conditional update `GiaoDich (WHERE TrangThai: 'THANH_CONG') → DA_HOAN_TIEN` (kế thừa/cập nhật `claimRefundTransaction` — cho phép hoàn tiền cả đơn Late Payment đã `HET_HAN`/`DA_HUY`).
  - Nếu `PhieuDatVe` đang `CHO_HOAN_TIEN` (hoặc `DA_THANH_TOAN`): gọi `bookingDomainService.finalizeBookingRefundApproved` (`→ DA_HUY`, nhả ghế `DA_DAT` không đè đặt chỗ mới).
  - Nếu `PhieuDatVe` đã `HET_HAN`/`DA_HUY` (Late Payment): bỏ qua đổi trạng thái booking / nhả ghế để tuyệt đối không đè ghế người khác.
- **Admin từ chối hoàn tiền (`PATCH /api/v1/admin/hoan-tien/:maHoanTien/tu-choi`):**
  - Conditional update `LichSuHoanTien (WHERE TrangThai: 'CHO_XU_LY') → TU_CHOI`, lưu `LyDoTuChoi` (tùy chọn).
  - Nếu `PhieuDatVe.TrangThai === 'CHO_HOAN_TIEN'`: gọi `bookingDomainService.restoreBookingFromRejectedRefund` (`CHO_HOAN_TIEN → DA_THANH_TOAN`).
- **Admin hoàn tiền trực tiếp (`POST /api/v1/admin/giao-dich/:maGiaoDich/hoan-tien`) & hủy đơn (`PATCH /api/v1/admin/giao-dich/phieu-dat/:maPhieuDat/huy`):**
  - Dùng chung `claimRefundTransaction` + `bookingDomainService.finalizeBookingRefundApproved(tx, { maPhieuDat, allowFromPaid: true })`.
  - Sửa `giaodich.service.ts:huyPhieuDatVe`: khi nhả ghế phải xóa sạch `ThoiGianGiuGhe: null, MaTaiKhoanGiu: null` và không nhả nhầm ghế đang thuộc booking active khác.

---

## Phần 3 — Kế hoạch chia 4 PR cho Payment & Refund (PR P1 → PR P4)

Mỗi PR tách từ `refactor/booking-payment` và mở PR **vào `refactor/booking-payment`**:

### PR P1 — `feat/payment-pr1-idempotent-links`
- **Phạm vi:** Tách repository & Zod validator cho Payment, chuẩn hóa tạo link idempotent (Customer PayOS + Counter PayOS + VNPay).
- **Files:** `src/modules/billing/payment/payment.repository.ts` *(mới)*, `payment.validator.ts` *(mới)*, `payment.routes.ts`, `payment.controller.ts`, `payment.service.ts`, `src/utils/payos.util.ts`.
- **Acceptance Criteria:**
  - Mọi `/payment/*/create` validate UUID qua Zod.
  - Không bao giờ ghi đè `MaGiaoDichNgoai`; gọi lại cùng cổng trả link/QR cũ; đổi cổng cancel PayOS cũ, fail `GiaoDich` cũ, tạo `GiaoDich` mới.
  - Truyền `expiredAt` cho PayOS (cả Customer và Counter).

### PR P2 — `feat/payment-pr2-confirmation-late-payment`
- **Phạm vi:** Cài đặt `processPaymentConfirmation` thống nhất cho PayOS Webhook, PayOS Poll và VNPay IPN.
- **Files:** `src/modules/billing/payment/payment.service.ts`, `payment.repository.ts`.
- **Acceptance Criteria:**
  - Xác minh `amount` / `amountPaid` cho **cả PayOS lẫn VNPay**.
  - Lock `GiaoDich` (`FOR UPDATE`) trong transaction; gọi `bookingDomainService` qua root `../../booking`.
  - Xử lý cả 2 kịch bản Late Payment (`LATE_PAYMENT_CONFLICT` và `previousStatus === 'THAT_BAI'`) → giữ `GiaoDich = THANH_CONG`, không đè ghế, tự mở `LichSuHoanTien (CHO_XU_LY)`.
  - Duplicate webhook/IPN hoàn toàn idempotent.

### PR P3 — `feat/payment-pr3-vnpay-reconcile`
- **Phạm vi:** Hoàn thiện VNPay Return URL, bổ sung `querydr` và endpoint đối soát Admin.
- **Files:** `src/utils/vnpay.util.ts`, `src/modules/billing/payment/payment.controller.ts`, `payment.service.ts`, `src/modules/billing/transaction/giaodich.routes.ts`, `giaodich.controller.ts`, `giaodich.service.ts`.
- **Acceptance Criteria:**
  - `vnpayReturn` redirect đúng về `env.VNPAY_FRONTEND_RETURN_URL` (không update DB).
  - `queryVnpayTransaction` ký HMAC-SHA512 và xác minh chữ ký response.
  - `checkVnpayStatus` và `POST /api/v1/admin/giao-dich/:maGiaoDich/doi-soat` đồng bộ được giao dịch PayOS/VNPay bị mất webhook/IPN.

### PR P4 — `feat/payment-pr4-refund-and-tests`
- **Phạm vi:** Chuẩn hóa toàn bộ Refund với `CHO_HOAN_TIEN` + full integration test matrix cho Payment & Refund.
- **Files:** `src/modules/billing/refund/*`, `src/modules/billing/transaction/giaodich.service.ts`, `tests/integration/payment.test.ts` *(mới)*, `tests/integration/adminRefund.test.ts`, `tests/integration/giaodich.test.ts`, `tests/integration/lichsu-review-refund.test.ts`.
- **Test cases bắt buộc:**
  1. Tạo link PayOS / VNPay 2 lần cùng cổng → trả cùng `orderCode` / `vnpTxnRef` / `PaymentUrl`.
  2. Đổi cổng `PAYOS ↔ VNPAY` → `GiaoDich` cũ `THAT_BAI`, tạo `GiaoDich` mới `CHO_XU_LY`.
  3. PayOS webhook sai `amount` → bị chặn, `GiaoDich` giữ `CHO_XU_LY`.
  4. VNPay IPN sai chữ ký (`97`), sai số tiền (`04`), gửi lặp 3 lần (`02`).
  5. Late Payment cả 2 nhánh (`HET_HAN` khi tx còn `CHO_XU_LY` & khi tx đã `THAT_BAI`) → `GiaoDich = THANH_CONG`, ghế không bị đè, tự mở `LichSuHoanTien (CHO_XU_LY)`.
  6. Counter PayOS link + webhook xác nhận đơn `TAI_QUAY`.
  7. VNPay Return redirect đúng `VNPAY_FRONTEND_RETURN_URL` & `querydr` đồng bộ thành công.
  8. Refund full lifecycle: `DA_THANH_TOAN → CHO_HOAN_TIEN`, reject → `DA_THANH_TOAN` (có `LyDoTuChoi`), approve → `DA_HUY` + `DA_HOAN_TIEN` + nhả ghế an toàn; 2 Admin duyệt song song → đúng 1 thành công; duyệt hoàn tiền đơn Late Payment không làm lỗi/đè ghế người khác.

---

## Phần 4 — Checklist kiểm thử & nghiệm thu (Payment PR P1 → P4)

- [ ] `tests/architecture/module-boundaries.test.ts` xanh 100% (chỉ import `booking` qua `../../booking`)?
- [ ] Không còn chỗ nào ghi đè `MaGiaoDichNgoai` trên `GiaoDich` đã phát hành link?
- [ ] PayOS (Webhook + Poll) và VNPay (IPN + `querydr`) đều xác minh cả chữ ký **và** `amount`?
- [ ] Không có webhook thành công nào bị nuốt khi `GiaoDich` đã `THAT_BAI` hoặc `PhieuDatVe` đã `HET_HAN`?
- [ ] Refund approve/reject/direct đều dùng conditional update chống race condition và giữ đúng invariant ghế?
- [ ] `npm run build` và `npm test` xanh 100%?
