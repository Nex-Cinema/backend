# NexCinema Pre-Defense Hardening (P0 + P1) — Design Specification

**Date:** 2026-12-25  
**Scope:** Backend ([Nex-Cinema/backend](file:///home/intern-pgdat/Documents/Cinema/backend)) + Frontend ([Nex-Cinema/NexCinema-FE](file:///home/intern-pgdat/Documents/Cinema/NexCinema-FE))  
**Delivery Model:** 1 coordinated PR pair (1 BE PR + 1 FE PR) with focused commits per NC group.

---

## 1. Intent & Goals

Harden the existing two-role (`ADMIN` and `CUSTOMER`) cinema booking and operations flows so demo scenarios before the thesis defense have zero core data-integrity bugs, race conditions, or UI deadlocks.

### Goals (In Scope — P0 + P1)
- **NC-01 (P0):** Fix QR check-in falsely rejecting valid tickets that have a separate duplicate-payment refund.
- **NC-02 (P0):** Protect showtimes with valid bookings, active pending bookings, or active seat holds from schedule/room/price/status mutations; reflect locks clearly in Admin UI.
- **NC-03 (P0):** Eliminate showtime scheduling race conditions by locking `phong_chieu` inside the write transaction and validating conflicts on create, update, and re-enable (`KhaDung: false -> true`).
- **NC-04 (P1/P0):** Fix revenue reporting timezone (`Asia/Ho_Chi_Minh`, `+07:00`), prevent double-counting tickets/revenue on duplicate payments, and expose separate collected / refunded / pending-refund totals.
- **NC-05 (P1):** Enforce movie release window (`NgayKhoiChieu <= NgayChieu <= NgayKetThuc`, no early screenings) on showtime create/update and movie date updates, and block creating/enabling showtimes for rooms with zero active seats.
- **NC-06 (P1):** Block changing movie `ThoiLuong` while the movie has active ongoing or future showtimes.
- **NC-07 (P1):** Separate historical ticket-reference counting from active/valid booking counting so error messages and delete guards are accurate and never break FK integrity.
- **NC-09 (P1):** Enrich QR check-in response and Admin Check-in UI with movie title, room, showtime, seat labels, and guest count (`SucChua`), keeping single-QR group check-in.
- **NC-10 (P1):** Fix `axiosClient.js` refresh-token queue leaks/hangs when refresh omits `accessToken` or `refreshToken` is absent, guaranteeing bounded retries and clean queue rejection.
- **NC-11 (P1):** Allow customers to resume or cancel unexpired `CHO_THANH_TOAN` bookings directly from `/profile` using the existing `MaPhieuDat`, and clearly display expired / late-payment refund states.
- **NC-12 (P1):** Add lightweight in-memory rate limiting for auth/OTP/seat-hold endpoints, make OTP consumption + password update + refresh-token revocation atomic in one transaction, and verify `taiKhoan.KhaDung` in `authMiddleware`.

### Non-Goals / Deferred
- **NC-08 (P2):** Occupancy rate split for `BAO_TRI` / `SucChua` — deferred.
- **NC-13 (P2):** Bulk showtime cancellation workflow — deferred.
- No new roles (`STAFF`), multi-branch, F&B, vouchers, loyalty points, inter-showtime buffer gaps, per-seat QR codes, or new infrastructure dependencies (no Redis client, no `express-rate-limit` package).

### Global Constraints
- Preserve existing API response envelopes (`{ success, message, data, pagination? }`) and role guards (`ADMIN`, `CUSTOMER`).
- Respect backend module boundaries (`src/modules/<capability>/index.ts` exports only; `src/shared` has no business-module imports).
- Respect frontend conventions (`AGENTS.md`: no hardcoded hex colors in new JSX, use `axiosClient`, `lucide-react`, `react-hot-toast`, pass `npm run lint` with zero errors).
- Preserve all existing passing tests and add TDD regression tests covering every NC item.

---

## 2. Approaches Considered & Decisions

| Area | Approaches Considered | Selected Approach & Rationale |
|---|---|---|
| **Delivery structure** | (A) 1 coordinated PR pair (BE + FE) with per-NC commits; (B) 3 sequential PR waves | **(A)** Keeps cross-repo contract changes (NC-02, NC-04, NC-09, NC-11) atomic and reviewable while separating concerns cleanly by commit. |
| **NC-02 & NC-07 (Expired/cancelled history)** | (A) Lock edits only for active bookings/holds, while still blocking room change & physical delete when any `chi_tiet_dat_ve` exists; (B) Lock all edits whenever any `chi_tiet_dat_ve` exists | **(A)** Prevents broken FKs and protects active customers without permanently freezing a showtime whose only interaction was an abandoned checkout. |
| **NC-04 (Revenue definition)** | (A) `TongDoanhThu` = valid ticket revenue only (excluding refunded & duplicate-pending-refund rows), plus `TongTienDaThu`, `TongTienDaHoan`, `TongTienChoHoan`; (B) `TongDoanhThu` = gross collected | **(A)** Matches dashboard copy (*"Doanh thu còn hiệu lực"*) and guarantees duplicate payments never inflate revenue or ticket counts, while keeping full backward compatibility. |
| **NC-05 (Release window)** | (A) Strict `NgayKhoiChieu <= NgayChieu <= NgayKetThuc` on both showtimes and movie date updates + room must have active seats; (B) Allow early screenings; (C) Showtime-only check | **(A)** Enforces consistent schedule invariants from both Admin screens. |
| **NC-06 (Movie duration)** | (A) Block `ThoiLuong` change while movie has active ongoing/future showtimes; (B) Lock forever once any booking exists; (C) Re-check overlaps dynamically | **(A)** Simplest invariant preventing silent schedule overlaps or check-in window shifts without locking unused/past catalog records. |
| **NC-11 (Payment interruption recovery)** | (A) Resume/cancel unexpired `CHO_THANH_TOAN` bookings in `/profile` reusing `MaPhieuDat`; (B) Also persist `Payment` screen state in `sessionStorage`; (C) Test-only audit | **(A)** Uses existing backend idempotency & booking history without fragile client-side checkout state duplication. |
| **NC-12 (Rate limiting)** | (A) Lightweight in-memory fixed-window middleware (zero new deps); (B) Install `express-rate-limit`; (C) Use Redis | **(A)** Zero external dependency risk for single-instance thesis demo and deterministic unit testing. |

---

## 3. Detailed Design per NC

### 3.1. NC-01 & NC-09 — Admission Check-in Accuracy & Rich Result (`BE + FE`)
- **Eligibility rule (NC-01):**
  - Keep `PhieuDatVe.KhaDung === true`, `TrangThai === 'DA_THANH_TOAN'`, `DaCheckIn === false`.
  - A booking is eligible to check in if and only if it has **at least one** `GiaoDich` where `KhaDung === true`, `TrangThai === 'THANH_CONG'`, AND that transaction has **no** active/completed refund (`LichSuHoanTiens` with `KhaDung === true` and `TrangThai in ['CHO_XU_LY', 'DA_HOAN']`).
  - Therefore, a duplicate payment transaction with a pending/completed refund does **not** block check-in as long as another clean `THANH_CONG` transaction pays for the booking. Conversely, if the booking is `CHO_HOAN_TIEN`, `DA_HUY`, or its only `THANH_CONG` transaction has an active/completed refund, check-in is rejected.
  - Apply the exact same `some: { TrangThai: 'THANH_CONG', KhaDung: true, LichSuHoanTiens: { none: { KhaDung: true, TrangThai: { in: ['CHO_XU_LY', 'DA_HOAN'] } } } }` condition in both `admission.service.ts` and `markBookingCheckedIn` (`admission.repository.ts`) so concurrent refund/check-in remains atomic.
- **Rich check-in response (NC-09):**
  - Include `Ghe` (with `ViTriDay`, `ViTriCot`, `DoRongCot`, `SucChua`) and `SuatChieu.PhongChieu` (`TenPhong`) in `findBookingForCheckIn`.
  - Keep existing response keys (`MaPhieuDat`, `DaCheckIn`, `ThoiGianCheckIn`, `SoLuongGhe`) and add:
    - `SoNguoi`: sum of `Math.max(1, detail.GheSuatChieu.Ghe.SucChua)`
    - `DanhSachGhe`: sorted seat labels (`formatSeatLabel(...)`)
    - `Phim`: `{ TenPhim }`
    - `PhongChieu`: `{ TenPhong }`
    - `SuatChieu`: `{ NgayChieu, GioChieu }`
  - In `NexCinema-FE/src/pages/Admin/CheckIn.jsx`, display movie title, room, showtime date/time, seat list, guest count (`SoNguoi`), seat count (`SoLuongGhe`), booking ID, and check-in timestamp in the success banner.

### 3.2. NC-02, NC-03, NC-05, NC-06, NC-07 — Showtime & Movie Scheduling Integrity (`BE + FE`)
- **Booking/history helper separation (NC-07):**
  - In `suatchieu.repository.ts`, split ticket counting into explicit functions (accepting optional `tx`):
    - `countTicketHistoryForShowtime(maSuatChieu, tx?)`: counts all `chiTietDatVe` referencing this showtime (protects FK & historical records).
    - `countActiveBookingsOrHoldsForShowtime(maSuatChieu, now, tx?)`: returns `{ activeTicketCount, activeHoldCount }` where:
      - `activeTicketCount` = `chiTietDatVe` whose `PhieuDatVe` is `KhaDung: true` and (`TrangThai in ['DA_THANH_TOAN', 'CHO_HOAN_TIEN']` OR (`TrangThai === 'CHO_THANH_TOAN'` and (`HetHanLuc === null` OR `HetHanLuc > now`))).
      - `activeHoldCount` = `gheSuatChieu` where `MaSuatChieu`, `TrangThai === 'DANG_GIU'`, and `ThoiGianGiuGhe >= now`.
  - Retain `countSoldTickets` only as a deprecated alias or update all callers + tests cleanly (check callers across repo during planning).
  - `deleteSuatChieuService`: inside transaction (after locking the showtime/room), release expired holds first; reject with distinct clear message if active bookings/holds exist (*"Không thể xóa suất chiếu đang có vé đặt hoặc ghế đang được giữ"*) vs historical-only records (*"Không thể xóa suất chiếu đã có lịch sử đặt vé; vui lòng tạm khóa thay vì xóa"*).
- **Showtime edit protection (NC-02):**
  - Inside `updateSuatChieuService` transaction (after locking room(s) and releasing expired holds):
    - Compute `hasActiveCommitments = activeTicketCount > 0 || activeHoldCount > 0` and `hasTicketHistory = historyCount > 0`.
    - Detect changes to `MaPhim`, `MaPhong`, `MaLoaiNgay`, `GiaVeGoc`, `NgayChieu`, `GioChieu`, and disabling (`KhaDung === false` when `existingSc.KhaDung === true`).
    - If `hasActiveCommitments` and **any** of those fields change (including `NgayChieu`, `GioChieu`, or disabling `KhaDung`) → throw `BadRequestError` with a clear Vietnamese message.
    - If `!hasActiveCommitments && hasTicketHistory` and `MaPhong` changes → throw `BadRequestError` (cannot delete `ghe_suat_chieu` referenced by historical `chi_tiet_dat_ve`). Changing price, schedule, or disabling `KhaDung` IS allowed!
  - Expose lightweight lock metadata in Admin `GET /suat-chieu` (`SoVeHieuLuc`, `SoGheDangGiu`, `CoLichSuDatVe`, or `DaDat` accurately reflecting active tickets/holds) so `ShowtimeModal.jsx` and `Showtimes.jsx` disable locked inputs and explain why, while backend remains the authority.
- **Concurrent scheduling lock (NC-03):**
  - Add `lockRoomsForSchedulingTx(tx, roomIds: string[])`: deduplicates and sorts `roomIds` ascending, then runs `SELECT MaPhong FROM phong_chieu WHERE MaPhong IN (...) ORDER BY MaPhong ASC FOR UPDATE`.
  - Move `checkConflict(..., tx)` (with `findOverlappingShowtimes(..., tx)`) **inside** `prisma.$transaction` immediately after locking the room(s).
  - Run `checkConflict` on:
    1. `createSuatChieuService` (when `KhaDung !== false`).
    2. `updateSuatChieuService` whenever effective `KhaDung === true` AND any of `NgayChieu`, `GioChieu`, `MaPhong`, `MaPhim`, or `KhaDung` (`false -> true`) changed.
  - Note: in `findOverlappingShowtimes`, also select `Phim.TenPhim` (currently missing from `select`, causing `undefined` in the error message!).
- **Release window & room-seat guard (NC-05):**
  - Compare calendar dates in UTC date-only format (`YYYY-MM-DD`, matching Prisma `@db.Date` storage):
    - Showtime `NgayChieu` must satisfy `phim.NgayKhoiChieu <= NgayChieu` and (if `phim.NgayKetThuc` is set) `NgayChieu <= phim.NgayKetThuc`.
    - Check on `createSuatChieuService` and `updateSuatChieuService` (whenever `MaPhim`, `NgayChieu`, or re-enabling `KhaDung` applies).
    - In `phim.service.ts` (`capNhatPhim`): when `NgayKhoiChieu` or `NgayKetThuc` changes, verify no active (`KhaDung: true`) showtime of that movie falls outside the new window; if any does, throw `BadRequestError`.
  - Room active seats check: in `createSuatChieuService` (and when changing `MaPhong` or re-enabling `KhaDung` in `updateSuatChieuService`), verify `activeSeats.length > 0` (`Ghe.KhaDung = true` and `LoaiGhe.KhaDung = true`); otherwise throw `BadRequestError('Phòng chiếu chưa có ghế hoạt động, không thể mở suất chiếu')`.
- **Movie duration guard (NC-06):**
  - In `phim.service.ts` (`capNhatPhim`): when `input.ThoiLuong !== undefined && input.ThoiLuong !== existing.ThoiLuong`, check if the movie has any active (`KhaDung: true`) showtime that is ongoing or in the future (`showtimeEnd > now` using `combineShowtimeDateTime` + `existing.ThoiLuong`). If yes, throw `BadRequestError('Không thể thay đổi thời lượng khi phim đang có suất chiếu hoạt động hoặc sắp chiếu.')`.

### 3.3. NC-04 — Revenue Reporting Timezone & De-duplication (`BE + FE`)
- **Vietnam calendar range (`Asia/Ho_Chi_Minh`, UTC+7):**
  - Add helper `getVietnamDateRange(tuNgay?: string, denNgay?: string)` producing half-open UTC boundaries:
    - `gte = new Date(`${tuNgay}T00:00:00.000+07:00`)`
    - `lt = nextDayStart` (`new Date(`${denNgay}T00:00:00.000+07:00`) + 24h`)
  - Apply to `NgayGiaoDich` in `getDoanhThuStats` and also fix daily grouping in `NexCinema-FE/src/services/admin/statsService.js` (replace `toISOString().substring(0, 10)` UTC slicing with `Asia/Ho_Chi_Minh` date formatting via `cinemaDay()`).
- **De-duplicated metrics & transparent refund breakdown:**
  - Query `giaoDich` within the Vietnam date range (`KhaDung: true`, `TrangThai in ['THANH_CONG', 'DA_HOAN_TIEN']`) including `LichSuHoanTiens` (`KhaDung: true`) and `PhieuDatVe` + `ChiTietDatVes`.
  - Classify each transaction:
    - `TongTienDaThu`: sum of `SoTien` across transactions with `TrangThai === 'THANH_CONG'` or `TrangThai === 'DA_HOAN_TIEN'` (gross collected in period).
    - `TongTienDaHoan`: sum of `SoTienHoan` from `LichSuHoanTien` with `TrangThai === 'DA_HOAN'` (filtered by `NgayHoanTien` / `NgayCapNhat` within period, or tied to the queried transactions — mark exact filter convention clearly in response & UI).
      - *Builder call:* To stay consistent with single-period transaction reporting without schema changes, compute `TongTienDaHoan` and `TongTienChoHoan` from `LichSuHoanTien` (`KhaDung: true`, `TrangThai = 'DA_HOAN'` / `'CHO_XU_LY'`) on the period's transactions (or filtered by `NgayTao`/`NgayCapNhat` in VN range — let's use VN range on `LichSuHoanTien` so refunds processed/requested in the period always appear accurately, and document the period definition right on the dashboard!).
    - Valid ticket revenue (`TongDoanhThu`, `DoanhThuTheoPhim`, `DoanhThuTheoPhuongThuc`, `SoVeBanRa`):
      - Only count bookings (`PhieuDatVe`) with `KhaDung: true` and `TrangThai === 'DA_THANH_TOAN'`.
      - For each unique `MaPhieuDat` counted **at most once**, pick its **one** clean `THANH_CONG` transaction (no `CHO_XU_LY` or `DA_HOAN` refund). Add `PhieuDatVe.TongTien` (or sum of `ChiTietDatVes.GiaVe`) once to `TongDoanhThu` and `DoanhThuTheoPhuongThuc[cleanTx.PhuongThuc]`, and iterate `ChiTietDatVes` **once** for `DoanhThuTheoPhim` and `SoVeBanRa`.
      - Duplicate `THANH_CONG` transactions on the same booking (which carry a `CHO_XU_LY` or `DA_HOAN` refund) are counted in `TongTienDaThu` and `TongTienChoHoan`/`TongTienDaHoan`, NEVER double-counted in `TongDoanhThu` or `SoVeBanRa`.
  - Update `NexCinema-FE/src/pages/Admin/Stats.jsx` (and/or `dashboardService.js`) to surface the clear metric labels/subtitles (and optional secondary breakdown without cluttering the 4 KPI cards).

### 3.4. NC-10 & NC-11 — Frontend Auth Refresh Resilience & Payment Recovery (`BE + FE`)
- **NC-10 (`NexCinema-FE/src/api/axiosClient.js`):**
  - Track retry cleanly (`originalRequest._retry = true` and skip refresh on `/auth/refresh-token` itself to prevent infinite recursion).
  - Ensure **every** exit path when `isRefreshing` is set (missing `refreshToken`, HTTP 200 without `newAccessToken`, network error, or 401 on refresh) executes in `try / finally`:
    1. Rejects all queued promises via `processQueue(err, null)`.
    2. Resets `isRefreshing = false`.
    3. Clears auth localStorage keys and redirects to `/login` (only once, avoiding redirect loops if already on `/login`).
  - Add unit tests in `NexCinema-FE/tests/` covering missing `accessToken` in refresh response, missing `refreshToken`, and concurrent 401 requests flushing cleanly.
- **NC-11 (Payment interruption recovery in `/profile`):**
  - **Backend (`lichsu.service.ts`):** include `HetHanLuc: p.HetHanLuc` in both `getLichSuGiaoDich` items and `getChiTietLichSu` response, plus `MaSuatChieu` / `PaymentMethod` (latest `GiaoDich.PhuongThuc`).
  - **Frontend (`Profile/BookingCard.jsx`, `Profile/index.jsx`, `Profile/BookingDetailModal.jsx`):**
    - For bookings with `TrangThai === 'CHO_THANH_TOAN'`:
      - If unexpired (`HetHanLuc` in the future and remaining TTL >= `MIN_PAYMENT_TTL_SECONDS`): show **"Tiếp tục thanh toán"** (reusing the existing `MaPhieuDat` to open PayOS modal or redirect to VNPay URL according to the booking's `PhuongThuc` / available gateway — never creating a duplicate booking!) and **"Hủy đơn chờ"** (calling `POST /dat-ve/:maPhieuDat/huy` without requiring bank refund info).
      - If expired (`HetHanLuc <= now` or `TrangThai === 'HET_HAN'`): show clear expired notice and disable payment resume.
      - If a booking has a `LichSuHoanTien` (`CHO_XU_LY` / `DA_HOAN`) while status is `HET_HAN` / `DA_HUY` (late-payment auto-refund): display a clear badge/notice linking to the Refunds tab.

### 3.5. NC-12 — Basic Security Hardening (`BE`)
- **In-memory rate limiter (`backend/src/middlewares/rateLimit.middleware.ts`):**
  - Pure TypeScript fixed-window limiter keyed by `clientIp` (+ optional normalized email/account key for auth/OTP/hold), using a `Map<string, { count: number; resetAt: number }>` with periodic expired-entry pruning (`.unref()` timer so Jest/Node exits cleanly) and `Retry-After` header + HTTP `429` JSON envelope `{ success: false, message }`.
  - Bypassed only when `process.env.NODE_ENV === 'test' && process.env.ENABLE_RATE_LIMIT_IN_TEST !== 'true'` so existing tests never flake while dedicated rate-limit unit/integration tests exercise it directly.
  - Apply sensible defaults:
    - `POST /auth/login`: 10 req / 15 min per IP+identifier
    - `POST /auth/forgot-password`: 5 req / 15 min per IP+email
    - `POST /auth/verify-reset-otp` & `POST /auth/reset-password`: 10 req / 15 min per IP+email
    - `POST /dat-ve/giu-ghe`: 30 req / 1 min per account/IP
- **Atomic OTP consumption & password reset (`auth.service.ts`, `otp.repository.ts`):**
  - Move conditional OTP consumption (`tx.passwordResetOtp.updateMany({ where: { MaOtp, DaSuDung: false, HetHanLuc: { gt: now }, SoLanThu: { lt: MAX_PASSWORD_RESET_OTP_ATTEMPTS } }, data: { DaSuDung: true } })`, checking `count === 1`), password update, and refresh-token revocation into a **single `prisma.$transaction`**.
  - Hash `MatKhauMoi` *before* opening the transaction (CPU work outside DB lock), then atomically consume OTP + update password + revoke tokens. If two concurrent reset requests arrive with the same OTP, exactly one gets `count === 1` and the other receives `BadRequestError`; if password update fails, the OTP update rolls back cleanly.
- **Active account guard in `authMiddleware` (`backend/src/middlewares/auth.middleware.ts`):**
  - Make `authMiddleware` `async`: after `verifyAccessToken(token)`, query `prisma.taiKhoan.findUnique({ where: { MaTaiKhoan: decoded.maTaiKhoan }, select: { KhaDung: true, VaiTro: true } })`.
  - If account does not exist or `!account.KhaDung` → forward `UnauthorizedError('Tài khoản đã bị vô hiệu hóa')` immediately so deactivated accounts cannot use previously issued access tokens.
  - Note: in unit tests that mock `auth.middleware`, existing mocks continue working; in integration tests or direct middleware tests, real DB accounts or mocked `prisma.taiKhoan.findUnique` are verified.

---

## 4. Verification Strategy

- **Backend:** `npx tsc --noEmit` + Jest unit tests (new & existing) + integration/concurrency checks where applicable (NC-01, NC-02, NC-03 concurrent scheduling, NC-04 VN timezone & duplicate payment, NC-05, NC-06, NC-07, NC-09, NC-12 rate-limit / concurrent OTP / locked account).
- **Frontend:** `npm run lint` (0 errors) + Node unit tests (`axiosClient` refresh queue NC-10, `CheckIn` display NC-09, `Profile` pending-payment recovery NC-11, existing suite) + browser verification of Admin Showtime locks, Admin Check-in result banner, Admin Stats, and Customer Profile pending-booking recovery.
