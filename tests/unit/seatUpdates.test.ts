import { seatRevision, seatsChanged, waitForSeatChange } from '../../src/shared/seatUpdates';

describe('seat map notifications', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('only wakes the correct screening and releases closed connections', async () => {
    const client = new AbortController();
    const other = new AbortController();
    const done = jest.fn();
    const cancelled = jest.fn();
    const first = waitForSeatChange('first', 0, 'viewer', client.signal).then(done);
    const second = waitForSeatChange('second', 0, 'viewer', other.signal).then(cancelled);
    seatsChanged('first');
    await first;
    expect(done).toHaveBeenCalledTimes(1);
    expect(cancelled).not.toHaveBeenCalled();
    other.abort();
    await second;
    expect(jest.getTimerCount()).toBe(0);
    await waitForSeatChange('first', 0, 'viewer', client.signal);
    expect(seatRevision('first')).toBe(1);
  });

  it('bounds simultaneous reads and refreshes on expiry without a notification', async () => {
    const clients = Array.from({ length: 16 }, () => new AbortController());
    const reads = clients.map(c => waitForSeatChange('third', 0, 'viewer', c.signal));
    expect(() => waitForSeatChange('third', 0, 'viewer', clients[0].signal)).toThrow();
    clients[0].abort();
    reads.push(waitForSeatChange('third', 0, 'viewer', clients[1].signal));
    jest.advanceTimersByTime(19000);
    await Promise.all(reads);
    expect(jest.getTimerCount()).toBe(0);
  });
});
