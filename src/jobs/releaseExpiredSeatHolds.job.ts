import { seatHoldOperations } from '../modules/showtime';

const { releaseExpiredHolds } = seatHoldOperations;

let intervalId: NodeJS.Timeout | null = null;
let isRunning = false;
let activeRunPromise: Promise<number> | null = null;

/**
 * Executes hold release task
 */
export const runReleaseExpiredSeatHolds = async (): Promise<number> => {
  if (isRunning) {
    return 0;
  }

  isRunning = true;
  const runPromise = (async () => {
    try {
      const now = new Date();
      const result = await releaseExpiredHolds(now);

      if (result.count > 0 && process.env.NODE_ENV === 'development') {
        console.log(`[Job] Đã giải phóng ${result.count} ghế hết hạn giữ.`);
      }
      return result.count;
    } catch (error) {
      console.error('[Job] Lỗi giải phóng ghế hết hạn giữ:', error);
      return 0;
    } finally {
      isRunning = false;
      activeRunPromise = null;
    }
  })();

  activeRunPromise = runPromise;
  return runPromise;
};

/**
 * Starts the 1-minute interval job to release expired seat holds
 */
export const startReleaseExpiredSeatHoldsJob = (): void => {
  if (intervalId) return;

  // Run immediately on boot to handle startup checks
  void runReleaseExpiredSeatHolds();

  // Schedule to run every 1 minute (60,000 ms)
  intervalId = setInterval(() => {
    void runReleaseExpiredSeatHolds();
  }, 60000);

  if (process.env.NODE_ENV === 'development') {
    console.log('⏰ [Job] Đã kích hoạt job giải phóng ghế hết hạn giữ (chu kỳ 1 phút).');
  }
};

/**
 * Stops the job and waits for any in-flight run to finish (useful for tests or graceful shutdown)
 */
export const stopReleaseExpiredSeatHoldsJob = async (): Promise<void> => {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }

  if (activeRunPromise) {
    await activeRunPromise;
  }
};
