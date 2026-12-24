import { AppError } from '../utils/errors';

// Revision notifications contain neither seat ids nor customer information.
// The actual seat map is always reread from the database after a notification
// or timeout (including natural hold expiry and writes on other API workers).
type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();
const revisions = new Map<string, number>();
const byAddress = new Map<string, number>();
let pending = 0;
const WAIT_MS = 18_000;

export const hasSeatWaiters = () => pending > 0;

export const seatRevision = (showId: string) => revisions.get(showId) || 0;

export const seatsChanged = (showId: string) => {
  const revision = seatRevision(showId) + 1;
  revisions.delete(showId);
  if (revisions.size >= 4096) revisions.delete(revisions.keys().next().value!);
  revisions.set(showId, revision);
  listeners.get(showId)?.forEach(wake => wake());
};

export const waitForSeatChange = (showId: string, after: number, address: string, signal: AbortSignal) => {
  if (signal.aborted || after !== seatRevision(showId)) return Promise.resolve();
  if (pending >= 500 || (byAddress.get(address) || 0) >= 16) {
    throw new AppError('Đã có nhiều kết nối. Vui lòng thử lại sau.', 429);
  }

  return new Promise<void>(resolve => {
    const bucket = listeners.get(showId) || new Set<Listener>();
    const wake = () => {
      if (!bucket.delete(wake)) return;
      if (!bucket.size) listeners.delete(showId);
      signal.removeEventListener('abort', wake);
      clearTimeout(timer);
      pending--;
      const count = (byAddress.get(address) || 1) - 1;
      if (count) byAddress.set(address, count);
      else byAddress.delete(address);
      resolve();
    };
    const timer = setTimeout(wake, WAIT_MS);
    bucket.add(wake);
    listeners.set(showId, bucket);
    pending++;
    byAddress.set(address, (byAddress.get(address) || 0) + 1);
    signal.addEventListener('abort', wake, { once: true });
  });
};
