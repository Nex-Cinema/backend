# Booking Module Refactor — Spec & Multi-PR Plan

> **Dự án:** NexCinema Backend (`https://github.com/Nex-Cinema/backend`)  
> **Nền codebase:** `main` tại commit `7d662f8` (kiến trúc **feature-based** theo `ARCHITECTURE.md`, chỉ còn 2 actor **`ADMIN`** và **`CUSTOMER`**, đã bỏ `STAFF`)  
> **Nhánh tích hợp chung:** `refactor/booking-payment`  
> **Nguyên tắc:** Chia nhỏ thành các PR độc lập, dễ review; **không dồn 1 PR**. Mọi import chéo giữa các capability **bắt buộc** đi qua `src/modules/<capability>/index.ts` (được kiểm tra tự động bởi `tests/architecture/module-boundaries.test.ts`).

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

- **Số PR thuộc module Booking:** **4 PR (`PR B1 → PR B4`)** + làm chung `PR 0`.
- **Thứ tự phụ thuộc:** `PR 0` merge trước → `PR B1 → B2 → B3 → B4` làm tuần tự trên nhánh mới tách từ `refactor/booking-payment` (mỗi PR mở nhắm vào `refactor/booking-payment`).
- **Điểm mở khóa cho Payment:** `PR P2` và `PR P4` gọi `bookingDomainService` từ `PR B3` (trong lúc chưa merge `PR B3`, phía Payment có thể lập trình dựa theo interface `IBookingDomainService` đã có từ `PR 0`).

---

## Những gì ĐÃ CÓ trên `main` (`7d662f8`) — Không làm trùng

- **Loại bỏ `STAFF`:** Chỉ còn `Role.ADMIN` và `Role.CUSTOMER`. Không còn `NhanVien`, `CaLamViec`, `ChiTietCaLamViec`.
- **Check-in cấp Booking:** `DaCheckIn` và `ThoiGianCheckIn` đã nằm trên **`PhieuDatVe`** (không còn trên `ChiTietDatVe`), xử lý tại `src/modules/admission/check-in/admission.service.ts` bằng QR `QR_<MaPhieuDat>`.
- **Ghế đôi & định giá:** `Ghe` có `DoRongCot`, `SucChua`; helper chung tại `src/utils/seatPricing.ts` (`calculateSeatPrice`, `formatSeatLabel`).
- **Chuẩn hóa UTC datetime:** Đã có `combineShowtimeDateTime` tại `src/utils/showtimeDateTime.ts`.
- **Cấu hình runtime:** `CauHinhVanHanh` (`ThoiGianGiuGhePhut`) tại `src/modules/operational-settings/` — **giữ nguyên**, không hardcode đè thời gian giữ ghế bằng constant tĩnh.
- **Bán vé tại quầy cho Admin:** `KenhDat` (`TRUC_TUYEN | TAI_QUAY`), `MaKhachHang` nullable, `TenKhachHangTaiQuay`, `SoDienThoaiTaiQuay` tại `src/modules/booking/counter-sale/counterSale.service.ts`.
- **Kiểm tra biên module:** `tests/architecture/module-boundaries.test.ts` chặn import xuyên module không qua `index.ts`.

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

### 0.2 Constants dùng chung — `src/shared/booking.constants.ts`

```ts
export const MAX_SEATS_PER_BOOKING = 8;
export const REFUND_CUTOFF_MINUTES = 60;
```
*(Ghi chú: Thời gian giữ ghế/thanh toán vẫn đọc runtime từ `operationalSettings.get().ThoiGianGiuGhePhut` — không hardcode đè. Cửa sổ check-in sớm đã có `CHECK_IN_EARLY_MINUTES` tại `src/modules/admission/check-in/admission.constants.ts`.)*

### 0.3 Shared Contract — `src/modules/booking/bookingDomain.types.ts` (export qua `src/modules/booking/index.ts`)

Để tuân thủ `tests/architecture/module-boundaries.test.ts`, module `billing` chỉ import type/service này qua `../../booking`:

```ts
import type { Prisma } from '@prisma/client';

export type ConfirmBookingResult =
  | { outcome: 'CONFIRMED'; seatIds: string[] }
  | { outcome: 'ALREADY_CONFIRMED' }
  | { outcome: 'LATE_PAYMENT_CONFLICT'; reason: 'BOOKING_NOT_PENDING' | 'SEAT_NO_LONGER_HELD' };

export interface IBookingDomainService {
  /** Hỗ trợ cả đơn TRUC_TUYEN (Customer) và TAI_QUAY (Admin counter-sale). */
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

### 0.4 Biến môi trường mới — `src/config/env.ts` & `.env.example`
- Giữ nguyên `VNPAY_FRONTEND_RETURN_URL` và `VNPAY_CALLBACK_URL` (đã tồn tại sẵn trong `src/config/env.ts` và `payment.controller.ts`).
- Thêm `VNPAY_API_URL` cho VNPay `querydr` reconciliation.

---

## Phần 1 — Phạm vi & Ranh giới sở hữu file (Booking)

### Files ĐƯỢC PHÉP sửa / tạo
- `src/modules/showtime/core/ghesuatchieu.repository.ts` *(và export qua `src/modules/showtime/index.ts` nếu thêm function)*
- `src/modules/booking/index.ts`
- `src/modules/booking/bookingDomain.types.ts` *(tạo ở PR 0)*
- `src/modules/booking/bookingDomain.service.ts` *(mới)*
- `src/modules/booking/reservation/datve.routes.ts`, `datve.controller.ts`, `datve.service.ts`, `datve.repository.ts`, `datve.validator.ts`
- `src/modules/booking/counter-sale/counterSale.service.ts`
- `src/modules/admission/check-in/admission.service.ts` *(chặn check-in khi `CHO_HOAN_TIEN`)*
- `src/jobs/releaseExpiredSeatHolds.job.ts`
- `src/server.ts` *(gọi `stopReleaseExpiredSeatHoldsJob()` trong graceful shutdown)*
- `tests/integration/bookingConcurrency.test.ts` *(mới)*, `datve.test.ts`, `counterSale.test.ts`, `admission.test.ts`

### Files KHÔNG ĐƯỢC đụng
- Toàn bộ `src/modules/billing/*` (`payment`, `refund`, `transaction`, `gateway`, `counter-sale` HTTP routes)
- `src/utils/payos.util.ts`, `src/utils/vnpay.util.ts`

---

## Phần 2 — Đặc tả kỹ thuật (Booking Spec trên nền `7d662f8`)

### 2.1 State Lifecycle (TO-BE)

```mermaid
stateDiagram-v2
    [*] --> TRONG : Admin tạo SuatChieu
    TRONG --> DANG_GIU : giuGhe / counterSale PAYOS (TTL từ CauHinhVanHanh)
    TRONG --> DA_DAT : counterSale TIEN_MAT
    DANG_GIU --> DANG_GIU : Gia hạn giữ ghế (cùng owner)
    DANG_GIU --> TRONG : huyGiuGhe / Hết hạn / Payment fail / Hủy đơn (kiểm tra owner!)
    DANG_GIU --> DA_DAT : confirmBookingFromPayment (check owner + DANG_GIU!)
    DA_DAT --> TRONG : finalizeBookingRefundApproved (không đè đặt chỗ mới!)
```

```mermaid
stateDiagram-v2
    [*] --> CHO_THANH_TOAN : Online PAYOS/VNPAY hoặc Counter PAYOS
    [*] --> DA_THANH_TOAN : Counter TIEN_MAT / Dev simulated
    CHO_THANH_TOAN --> DA_THANH_TOAN : confirmBookingFromPayment (CONFIRMED)
    CHO_THANH_TOAN --> DA_HUY : failBookingFromPayment / hủy đơn / huyGiuGhe
    CHO_THANH_TOAN --> HET_HAN : releaseExpiredHoldsAndBookings (HetHanLuc < now)
    DA_THANH_TOAN --> CHO_HOAN_TIEN : markBookingPendingRefund (DaCheckIn=false, >= T-60m)
    CHO_HOAN_TIEN --> DA_HUY : finalizeBookingRefundApproved (ghế -> TRONG)
    CHO_HOAN_TIEN --> DA_THANH_TOAN : restoreBookingFromRejectedRefund (giữ DA_DAT)
    DA_THANH_TOAN --> DA_HUY : finalizeBookingRefundApproved (allowFromPaid = true)
    DA_HUY --> [*]
    HET_HAN --> [*]
```

### 2.2 Quy tắc cốt lõi
1. **Pessimistic Locking (`FOR UPDATE` sort `ASC`):** Mọi transaction mutate nhiều `GheSuatChieu` phải deduplicate và `sort()` tăng dần `MaGheSuatChieu` trước khi chạy `SELECT ... FOR UPDATE` để triệt tiêu deadlock.
2. **Single Source of Truth cho giá vé:** Đọc trực tiếp `GheSuatChieu.GiaVe` (bằng `Prisma.Decimal`/integer VND) tại `datve.service.ts` và `counterSale.service.ts`, thay vì cộng lại `GiaVeGoc + 3 PhuThu` bằng JS `Number`.
3. **Giới hạn ghế:** `1 <= DanhSachMaGheSuatChieu.length <= MAX_SEATS_PER_BOOKING (8)` và không trùng lặp ở Zod.
4. **Hủy giữ ghế & hủy đơn đồng bộ:**
   - `huyGiuGhe`: nếu ghế đang gắn với `PhieuDatVe (CHO_THANH_TOAN)` của chính user → chuyển đơn đó `DA_HUY` và `GiaoDich (CHO_XU_LY)` → `THAT_BAI` trong cùng transaction trước khi nhả ghế về `TRONG`.
   - `huyPhieuDatVe` (`CHO_THANH_TOAN`): conditional update `PhieuDatVe → DA_HUY`, fail `GiaoDich (CHO_XU_LY) → THAT_BAI`, và chỉ nhả ghế `WHERE TrangThai = 'DANG_GIU' AND MaTaiKhoanGiu = maTaiKhoan`.
   - `huyPhieuDatVe` (`DA_THANH_TOAN`): dùng `bookingDomainService.markBookingPendingRefund` (`DA_THANH_TOAN → CHO_HOAN_TIEN`, check `DaCheckIn === false` và `>= T - 60m`) thay vì chuyển thẳng `DA_HUY` như code hiện tại.
5. **Online checkout (`POST /api/v1/dat-ve/thanh-toan`):**
   - Bỏ `TIEN_MAT` khỏi `realPaymentSchema` (chỉ nhận `PAYOS | VNPAY`).
   - Hỗ trợ header `Idempotency-Key` (lưu trên `PhieuDatVe.IdempotencyKey`).
   - Nếu không có `Idempotency-Key` nhưng user đã có đúng 1 đơn `CHO_THANH_TOAN` khớp **100% tập ghế** và `HetHanLuc > now` → trả lại đơn cũ (idempotent). Nếu trùng một phần ghế → `409 Conflict`.
   - Lưu `PhieuDatVe.HetHanLuc` và `GiaoDich.HetHanLuc` khớp với `ThoiGianGiuGhe` (theo `operationalSettings.ThoiGianGiuGhePhut`), trả `HetHanLuc` trong response.
   - Chặn `/dat-ve/thanh-toan-gia-lap` trả `403` khi `env.isProduction()`.
6. **Thống nhất `releaseExpiredHoldsAndBookings` & Job:**
   - Thay đoạn `updateMany` tự nhả ghế trong `counterSale.service.ts` (dòng 40–47) bằng gọi `seatHoldOperations.releaseExpiredHolds(now, input.MaSuatChieu, tx)`.
   - `releaseExpiredHolds` quét cả ghế `DANG_GIU (ThoiGianGiuGhe < now)` **VÀ** `PhieuDatVe (CHO_THANH_TOAN, HetHanLuc < now)`, luôn chạy trong transaction, luôn kèm điều kiện `TrangThai = 'DANG_GIU' AND ThoiGianGiuGhe < now` khi nhả ghế.
   - `releaseExpiredSeatHolds.job.ts`: thêm cờ `isRunning` chống chạy chồng; gọi `stopReleaseExpiredSeatHoldsJob()` trong `src/server.ts`.
7. **Hỗ trợ cả đơn `TAI_QUAY` (Admin Counter Sale) trong `BookingDomainService`:**
   - `confirmBookingFromPayment`: với đơn `TAI_QUAY` (`MaKhachHang === null`), kiểm tra ghế đang `DANG_GIU` và khớp `maTaiKhoan` (nếu caller truyền `adminAccountId`) hoặc đang gắn với chính booking đó qua `ChiTietDatVe`; chỉ đổi `DA_DAT` khi toàn bộ ghế vẫn `DANG_GIU` hợp lệ, nếu không trả `LATE_PAYMENT_CONFLICT`.
   - Giữ hook `emitSeatStatusChanged(maSuatChieu, seatIds)` (no-op) gọi **sau khi** transaction commit — sẵn sàng cho WebSocket Realtime Seat Map sau này.
8. **`admission.service.ts`:**
   - Bổ sung nhánh kiểm tra tường minh `if (booking.TrangThai === 'CHO_HOAN_TIEN') throw new BadRequestError('Vé đang chờ duyệt hoàn tiền')`.

---

## Phần 3 — Kế hoạch chia 4 PR cho Booking (PR B1 → PR B4)

Mỗi PR tách từ `refactor/booking-payment` và mở PR **vào `refactor/booking-payment`**:

### PR B1 — `feat/booking-pr1-locking-expiry`
- **Phạm vi:** Locking chuẩn, dọn hết hạn đồng bộ, job safety và `counterSale.service.ts`.
- **Files:** `src/modules/showtime/core/ghesuatchieu.repository.ts`, `src/modules/showtime/index.ts`, `src/jobs/releaseExpiredSeatHolds.job.ts`, `src/server.ts`, `src/modules/booking/counter-sale/counterSale.service.ts`.
- **Acceptance Criteria:**
  - `holdSeats` và `cancelHeldSeats` sort `seatIds` (`ASC`) + `SELECT ... FOR UPDATE`.
  - `releaseExpiredHolds` luôn chạy trong transaction, quét cả `PhieuDatVe.HetHanLuc < now` lẫn `GheSuatChieu.ThoiGianGiuGhe < now`, kèm ownership/expiry condition khi nhả ghế.
  - `counterSale.service.ts` bỏ `updateMany` tự nhả ghế, dùng `releaseExpiredHolds` qua root `../../showtime`, dùng `GheSuatChieu.GiaVe`, lưu `HetHanLuc` cho đơn `PAYOS`.
  - `releaseExpiredSeatHolds.job.ts` có `isRunning` guard; `server.ts` gọi `stopReleaseExpiredSeatHoldsJob()` khi shutdown.

### PR B2 — `feat/booking-pr2-reservation-idempotency`
- **Phạm vi:** Toàn bộ flow Customer Reservation (`giuGhe`, `huyGiuGhe`, `thanhToan`, `huyPhieuDatVe`, chặn `TIEN_MAT`/simulated).
- **Files:** `src/modules/booking/reservation/datve.validator.ts`, `datve.routes.ts`, `datve.controller.ts`, `datve.service.ts`, `datve.repository.ts`.
- **Acceptance Criteria:**
  - Giới hạn `MAX_SEATS_PER_BOOKING = 8` ở Zod; bỏ `TIEN_MAT` khỏi `realPaymentSchema`.
  - Chặn `/dat-ve/thanh-toan-gia-lap` trả `403` khi `NODE_ENV === 'production'`.
  - `thanhToan` hỗ trợ `Idempotency-Key`, tái sử dụng đơn `CHO_THANH_TOAN` khi khớp 100% tập ghế còn hạn, trả `409` khi trùng một phần, tính giá từ `GheSuatChieu.GiaVe`, lưu & trả `HetHanLuc`.
  - `huyGiuGhe` tự hủy đơn `CHO_THANH_TOAN` + fail `GiaoDich (CHO_XU_LY)` liên quan.
  - `huyPhieuDatVe` (`CHO_THANH_TOAN`): fail `GiaoDich (CHO_XU_LY)` và nhả ghế có điều kiện owner.

### PR B3 — `feat/booking-pr3-domain-contract`
- **Phạm vi:** Implement `IBookingDomainService`, nối `huyPhieuDatVe` (`DA_THANH_TOAN`), và cập nhật `admission.service.ts`.
- **Files:** `src/modules/booking/bookingDomain.service.ts` *(mới)*, `src/modules/booking/index.ts`, `src/modules/booking/reservation/datve.service.ts`, `src/modules/admission/check-in/admission.service.ts`.
- **Acceptance Criteria:**
  - Implement đủ 5 methods theo `IBookingDomainService` (hỗ trợ cả `TRUC_TUYEN` và `TAI_QUAY`).
  - `markBookingPendingRefund` chuyển `DA_THANH_TOAN → CHO_HOAN_TIEN`, check `DaCheckIn === false` và `>= T - 60m`.
  - `finalizeBookingRefundApproved` chỉ nhả ghế `DA_DAT` không còn booking active khác (giữ invariant từ `refundSettlement.ts`).
  - `restoreBookingFromRejectedRefund` chuyển `CHO_HOAN_TIEN → DA_THANH_TOAN`.
  - Export `bookingDomainService` qua `src/modules/booking/index.ts`.
  - `emitSeatStatusChanged` chỉ gọi sau khi transaction commit.
  - `admission.service.ts` từ chối check-in rõ ràng khi `TrangThai === 'CHO_HOAN_TIEN'`.

### PR B4 — `feat/booking-pr4-tests`
- **Phạm vi:** Regression, concurrency & architecture tests.
- **Files:** `tests/integration/bookingConcurrency.test.ts` *(mới)*, `tests/integration/datve.test.ts`, `tests/integration/counterSale.test.ts`, `tests/integration/admission.test.ts`.
- **Test cases bắt buộc:**
  1. 2 user giữ cùng 1 ghế song song → đúng 1 thành công, 1 thất bại.
  2. 2 user giữ chéo `[A1, A2]` và `[A2, A1]` → không deadlock, đúng 1 thành công.
  3. Double-click `POST /dat-ve/thanh-toan` (có & không `Idempotency-Key`) → chỉ 1 `PhieuDatVe (CHO_THANH_TOAN)`.
  4. Trùng một phần tập ghế với đơn `CHO_THANH_TOAN` khác → `409 Conflict`.
  5. Giữ > 8 ghế → `422`; gửi `TIEN_MAT` ở `/dat-ve/thanh-toan` → `422`.
  6. `huyGiuGhe` khi đã tạo `PhieuDatVe (CHO_THANH_TOAN)` → ghế `TRONG`, booking `DA_HUY`, tx `THAT_BAI`.
  7. Job hết hạn & `counterSale` → đồng bộ `HET_HAN`/`THAT_BAI`/`TRONG`, không đè ghế user khác.
  8. `confirmBookingFromPayment` trả `CONFIRMED`, `ALREADY_CONFIRMED`, `LATE_PAYMENT_CONFLICT`.
  9. `markBookingPendingRefund` chặn khi `DaCheckIn = true` hoặc `< 60 phút` trước giờ chiếu.
  10. `admission` check-in từ chối vé `CHO_HOAN_TIEN`.

---

## Phần 4 — PR Review Checklist (Booking PR B1 → B4)

- [ ] `tests/architecture/module-boundaries.test.ts` xanh 100% (không import xuyên capability bỏ qua `index.ts`)?
- [ ] Mọi `SELECT ... FOR UPDATE` trên nhiều ghế đều `sort()` tăng dần?
- [ ] Mọi release ghế đều có điều kiện `TrangThai` + owner / `ThoiGianGiuGhe < now`?
- [ ] `counterSale.service.ts` không còn tự nhả ghế thủ công hay cộng lại 4 tầng giá?
- [ ] Không sửa bất kỳ file nào trong `src/modules/billing/*`?
- [ ] `emitSeatStatusChanged` chỉ gọi sau khi transaction commit?
- [ ] `npm run build` và `npm test` xanh 100%?
