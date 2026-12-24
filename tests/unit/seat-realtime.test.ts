import http from 'http';
import prisma from '../../src/config/prisma';
import {
  closeSeatRealtime,
  emitSeatStatusChanged,
  emitSeatStatusChangedByBooking,
  emitSeatStatusChangedByIds,
  getActiveShowtimeRoomCount,
  getShowtimeRoomName,
  initSeatRealtime,
} from '../../src/realtime';

describe('seatRealtime service', () => {
  afterEach(async () => {
    await closeSeatRealtime();
    jest.restoreAllMocks();
  });

  it('safely no-ops when Socket.IO server is not initialized', async () => {
    const findManySpy = jest.spyOn(prisma.gheSuatChieu, 'findMany');
    emitSeatStatusChanged('showtime-1', ['seat-1']);
    await emitSeatStatusChangedByBooking('booking-1');

    expect(getActiveShowtimeRoomCount('showtime-1')).toBe(0);
    expect(findManySpy).not.toHaveBeenCalled();
  });

  it('skips DB query when no clients are joined in the showtime room', () => {
    const httpServer = http.createServer();
    initSeatRealtime(httpServer);

    const findManySpy = jest.spyOn(prisma.gheSuatChieu, 'findMany');
    emitSeatStatusChanged('showtime-empty', ['seat-1', 'seat-2']);

    expect(getActiveShowtimeRoomCount('showtime-empty')).toBe(0);
    expect(findManySpy).not.toHaveBeenCalled();
  });

  it('broadcasts sanitized seat delta to active showtime room after commit', async () => {
    const httpServer = http.createServer();
    const io = initSeatRealtime(httpServer);
    const roomName = getShowtimeRoomName('showtime-1');

    // Simulate one active socket subscribed to showtime:showtime-1
    io.sockets.adapter.rooms.set(roomName, new Set(['socket-1']));
    const emitSpy = jest.fn();
    jest.spyOn(io, 'to').mockReturnValue({ emit: emitSpy } as any);

    const expiry = new Date('2026-12-24T10:10:00.000Z');
    const findManySpy = jest.spyOn(prisma.gheSuatChieu, 'findMany').mockResolvedValue([
      {
        MaGheSuatChieu: 'seat-1',
        TrangThai: 'DANG_GIU',
        ThoiGianGiuGhe: expiry,
      } as any,
    ]);

    emitSeatStatusChanged('showtime-1', ['seat-1', 'seat-1']);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(findManySpy).toHaveBeenCalledWith({
      where: {
        MaSuatChieu: 'showtime-1',
        MaGheSuatChieu: { in: ['seat-1'] },
      },
      select: {
        MaGheSuatChieu: true,
        TrangThai: true,
        ThoiGianGiuGhe: true,
        KhaDung: true,
        Ghe: {
          select: {
            KhaDung: true,
            LoaiGhe: { select: { KhaDung: true } },
          },
        },
      },
    });
    expect(emitSpy).toHaveBeenCalledWith(
      'seat:updated',
      expect.objectContaining({
        MaSuatChieu: 'showtime-1',
        seats: [
          {
            MaGheSuatChieu: 'seat-1',
            TrangThai: 'DANG_GIU',
            ThoiGianGiuGhe: expiry,
          },
        ],
      }),
    );
  });

  it('groups booking seat updates by showtime when emitting by booking', async () => {
    const httpServer = http.createServer();
    const io = initSeatRealtime(httpServer);
    const roomName = getShowtimeRoomName('showtime-9');

    io.sockets.adapter.rooms.set(roomName, new Set(['socket-9']));
    Object.defineProperty(io.engine, 'clientsCount', { value: 1, configurable: true });
    const emitSpy = jest.fn();
    jest.spyOn(io, 'to').mockReturnValue({ emit: emitSpy } as any);

    jest.spyOn(prisma.chiTietDatVe, 'findMany').mockResolvedValue([
      {
        MaGheSuatChieu: 'seat-a1',
        GheSuatChieu: { MaSuatChieu: 'showtime-9' },
      } as any,
      {
        MaGheSuatChieu: 'seat-a2',
        GheSuatChieu: { MaSuatChieu: 'showtime-9' },
      } as any,
    ]);
    jest.spyOn(prisma.gheSuatChieu, 'findMany').mockResolvedValue([
      { MaGheSuatChieu: 'seat-a1', TrangThai: 'DA_DAT', ThoiGianGiuGhe: null } as any,
      { MaGheSuatChieu: 'seat-a2', TrangThai: 'DA_DAT', ThoiGianGiuGhe: null } as any,
    ]);

    await emitSeatStatusChangedByBooking('booking-9');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(emitSpy).toHaveBeenCalledWith(
      'seat:updated',
      expect.objectContaining({
        MaSuatChieu: 'showtime-9',
        seats: [
          { MaGheSuatChieu: 'seat-a1', TrangThai: 'DA_DAT', ThoiGianGiuGhe: null },
          { MaGheSuatChieu: 'seat-a2', TrangThai: 'DA_DAT', ThoiGianGiuGhe: null },
        ],
      }),
    );
  });

  it('groups expired seat releases by showtime when emitting by seat IDs', async () => {
    const httpServer = http.createServer();
    const io = initSeatRealtime(httpServer);
    const roomName = getShowtimeRoomName('showtime-exp');

    io.sockets.adapter.rooms.set(roomName, new Set(['socket-exp']));
    Object.defineProperty(io.engine, 'clientsCount', { value: 1, configurable: true });
    const emitSpy = jest.fn();
    jest.spyOn(io, 'to').mockReturnValue({ emit: emitSpy } as any);

    jest.spyOn(prisma.gheSuatChieu, 'findMany').mockResolvedValue([
      { MaGheSuatChieu: 'seat-e1', MaSuatChieu: 'showtime-exp', TrangThai: 'TRONG', ThoiGianGiuGhe: null } as any,
      { MaGheSuatChieu: 'seat-e2', MaSuatChieu: 'showtime-other', TrangThai: 'TRONG', ThoiGianGiuGhe: null } as any,
    ]);

    await emitSeatStatusChangedByIds(['seat-e1', 'seat-e2']);

    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy).toHaveBeenCalledWith(
      'seat:updated',
      expect.objectContaining({
        MaSuatChieu: 'showtime-exp',
        seats: [{ MaGheSuatChieu: 'seat-e1', TrangThai: 'TRONG', ThoiGianGiuGhe: null }],
      }),
    );
  });

  it('normalizes locked seats (KhaDung=false) to BAO_TRI with null expiry', async () => {
    const httpServer = http.createServer();
    const io = initSeatRealtime(httpServer);
    const roomName = getShowtimeRoomName('showtime-lock');

    io.sockets.adapter.rooms.set(roomName, new Set(['socket-lock']));
    Object.defineProperty(io.engine, 'clientsCount', { value: 1, configurable: true });
    const emitSpy = jest.fn();
    jest.spyOn(io, 'to').mockReturnValue({ emit: emitSpy } as any);

    jest.spyOn(prisma.gheSuatChieu, 'findMany').mockResolvedValue([
      {
        MaGheSuatChieu: 'seat-l1',
        MaSuatChieu: 'showtime-lock',
        TrangThai: 'TRONG',
        ThoiGianGiuGhe: new Date('2026-12-24T10:10:00.000Z'),
        KhaDung: false,
        Ghe: { KhaDung: true, LoaiGhe: { KhaDung: true } },
      } as any,
      {
        MaGheSuatChieu: 'seat-l2',
        MaSuatChieu: 'showtime-lock',
        TrangThai: 'TRONG',
        ThoiGianGiuGhe: null,
        KhaDung: true,
        Ghe: { KhaDung: false, LoaiGhe: { KhaDung: true } },
      } as any,
      {
        MaGheSuatChieu: 'seat-l3',
        MaSuatChieu: 'showtime-lock',
        TrangThai: 'TRONG',
        ThoiGianGiuGhe: null,
        KhaDung: true,
        Ghe: { KhaDung: true, LoaiGhe: { KhaDung: false } },
      } as any,
    ]);

    await emitSeatStatusChangedByIds(['seat-l1', 'seat-l2', 'seat-l3']);

    expect(emitSpy).toHaveBeenCalledWith(
      'seat:updated',
      expect.objectContaining({
        MaSuatChieu: 'showtime-lock',
        seats: [
          { MaGheSuatChieu: 'seat-l1', TrangThai: 'BAO_TRI', ThoiGianGiuGhe: null },
          { MaGheSuatChieu: 'seat-l2', TrangThai: 'BAO_TRI', ThoiGianGiuGhe: null },
          { MaGheSuatChieu: 'seat-l3', TrangThai: 'BAO_TRI', ThoiGianGiuGhe: null },
        ],
      }),
    );
  });

  it('skips DB queries in emitSeatStatusChangedByBooking/Ids when no clients are connected', async () => {
    const httpServer = http.createServer();
    initSeatRealtime(httpServer);

    const chiTietSpy = jest.spyOn(prisma.chiTietDatVe, 'findMany');
    const gheSpy = jest.spyOn(prisma.gheSuatChieu, 'findMany');

    await emitSeatStatusChangedByBooking('booking-empty');
    await emitSeatStatusChangedByIds(['seat-empty']);

    expect(chiTietSpy).not.toHaveBeenCalled();
    expect(gheSpy).not.toHaveBeenCalled();
  });
});
