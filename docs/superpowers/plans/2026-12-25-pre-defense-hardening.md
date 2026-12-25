# NexCinema Pre-Defense Hardening (P0 + P1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden all P0 and P1 operational, booking, reporting, security, and frontend resilience gaps identified in the pre-defense review (NC-01 through NC-07, NC-09 through NC-12) across `backend` and `NexCinema-FE`.

**Architecture:** Preserve the existing feature-based modular backend (`src/modules/<capability>`) and React/Vite frontend (`src/pages`, `src/components`, `src/utils`). Enforce every business invariant atomically inside Prisma transactions on the backend (row-level locking, conditional updates, Vietnam UTC+7 boundaries) and mirror clear guardrails and recovery affordances on the frontend without adding new npm packages or schema migrations.

**Tech Stack:** Node.js 22, Express, TypeScript, Prisma ORM (MySQL 8.4), Jest, React 19, Vite 8, TailwindCSS 4, Axios, `node:test`.

**Spec:** `backend/docs/superpowers/specs/2026-12-25-pre-defense-hardening-design.md`

## Global Constraints

- Scope: NC-01, NC-02, NC-03, NC-04, NC-05, NC-06, NC-07, NC-09, NC-10, NC-11, NC-12 only; NC-08 and NC-13 are out of scope.
- Do NOT install new npm packages or change `prisma/schema.prisma`.
- Preserve existing API envelopes (`{ success, message, data, pagination? }`) and role guards (`ADMIN`, `CUSTOMER`).
- Respect backend module boundary rules (`tests/architecture/module-boundaries.test.ts`).
- Respect frontend conventions (`NexCinema-FE/AGENTS.md`: no hardcoded hex colors in new JSX, use `axiosClient`, `lucide-react`, `react-hot-toast`, zero ESLint errors).
- Use `-c user.name="Phan Gia Dat"` on `git commit`.
- Do NOT push branches or open PRs.

## Review Focus

1. **Duplicate-payment check-in race (NC-01):** Booking with 2 `THANH_CONG` transactions (one with `CHO_XU_LY`/`DA_HOAN` refund, one clean) must check in successfully; booking whose only `THANH_CONG` tx has `CHO_XU_LY`/`DA_HOAN` refund must be rejected in both service and repository `updateMany`.
2. **Showtime re-enable & room-swap deadlock (NC-02, NC-03):** Re-enabling `KhaDung: false -> true` must re-run conflict check and release-window/active-seats checks under `FOR UPDATE` room lock; changing `MaPhong` must lock both old and new room IDs in sorted ascending order.
3. **Midnight Vietnam boundary on revenue & daily chart (NC-04):** A transaction at `2026-12-25T00:05:00+07:00` (`2026-12-24T17:05:00Z`) must fall into `2026-12-25` in both `getDoanhThuStats` and FE `statsService.js`.
4. **Refresh-token missing `accessToken` with queued requests (NC-10):** Two concurrent 401 requests when `/auth/refresh-token` returns HTTP 200 without `accessToken` must both reject cleanly and reset `isRefreshing = false`.
5. **Concurrent OTP reset & locked account token (NC-12):** Two concurrent `resetPassword` calls with the same valid OTP must allow at most one to succeed, and a deactivated account (`KhaDung: false`) must immediately receive `401` on protected routes.

---

### Task 1: Admission Check-in Duplicate-Payment Fix & Rich Result (BE — NC-01, NC-09)
- [ ] Write failing unit tests in `backend/tests/unit/admission-timezone-and-settings.test.ts`
- [ ] Verify RED
- [ ] Implement updates in `admission.repository.ts` and `admission.service.ts`
- [ ] Verify GREEN (`admission-timezone-and-settings.test.ts`, `booking-pr3-domain-contract.test.ts`)
- [ ] Commit

### Task 2: Showtime Scheduling Locks, Protections, Release Window & History Separation (BE — NC-02, NC-03, NC-05, NC-07)
- [ ] Write failing unit tests in `backend/tests/unit/showtime-scheduling-hardening.test.ts`
- [ ] Verify RED
- [ ] Implement updates in `suatchieu.repository.ts` and `suatchieu.service.ts`
- [ ] Verify GREEN (`showtime-scheduling-hardening.test.ts`, `seat-maintenance-bao-tri.test.ts`)
- [ ] Commit

### Task 3: Movie Release Window & Duration Guards (BE — NC-05, NC-06)
- [ ] Write failing unit tests in `backend/tests/unit/movie-update-guards.test.ts`
- [ ] Verify RED
- [ ] Implement guards in `phim.service.ts`
- [ ] Verify GREEN (`movie-update-guards.test.ts`)
- [ ] Commit

### Task 4: Revenue Reporting Timezone & De-duplication + History Expiry Fields (BE — NC-04, NC-11)
- [ ] Write failing unit tests in `backend/tests/unit/reporting-and-history-hardening.test.ts`
- [ ] Verify RED
- [ ] Implement updates in `thongke.service.ts` and `lichsu.service.ts`
- [ ] Verify GREEN (`reporting-and-history-hardening.test.ts`)
- [ ] Commit

### Task 5: Security Hardening — Rate Limit, Atomic OTP Reset & Active Account Middleware (BE — NC-12)
- [ ] Write failing unit tests in `backend/tests/unit/security-hardening.test.ts`
- [ ] Verify RED
- [ ] Create `rateLimit.middleware.ts`; update `auth.middleware.ts`, `auth.routes.ts`, `datve.routes.ts`, `otp.repository.ts`, `auth.service.ts`
- [ ] Verify GREEN (`npx tsc --noEmit` + `tests/unit/` + `tests/architecture/`)
- [ ] Commit

### Task 6: Admin Frontend — Showtime Lock UX, VN Stats Timezone, Rich Check-in Banner (FE — NC-02, NC-04, NC-09)
- [ ] Write failing unit tests in `NexCinema-FE/tests/admin-hardening.test.mjs`
- [ ] Verify RED
- [ ] Update `showtimeService.js`, `Showtimes.jsx`, `ShowtimeModal.jsx`, `statsService.js`, `Stats.jsx`, `CheckIn.jsx`
- [ ] Verify GREEN (`npm run lint` + admin tests)
- [ ] Commit

### Task 7: Client Frontend — Axios Refresh Queue Safety & Profile Pending Payment Recovery (FE — NC-10, NC-11)
- [ ] Write failing unit tests in `NexCinema-FE/tests/auth-refresh-and-recovery.test.mjs`
- [ ] Verify RED
- [ ] Update `axiosClient.js`, `refundLifecycleHelper.js`, `BookingCard.jsx`, `BookingHistoryTab.jsx`, `BookingDetailModal.jsx`, `Profile/index.jsx`
- [ ] Verify GREEN (`npm run lint` + all FE tests)
- [ ] Commit

### Final Verification & Whole-Branch Code Review
- [ ] Run full BE & FE verification suites (including `npm run build` on FE and integration tests if DB available)
- [ ] Dispatch fresh read-only code reviewer subagent on `backend` (`f31f75f..HEAD`) and `NexCinema-FE` (`b39c991..HEAD`)
- [ ] Re-grade findings, execute ONE TDD fix pass for Critical/Important issues, re-run suites
- [ ] Clean up `.superpowers/sdd/2026-12-25-pre-defense-hardening` and report local summary (NO push, NO PR)
