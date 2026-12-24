import type { Server as HttpServer } from 'http';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { env } from '../config/env';
import prisma from '../config/prisma';

export const SHOWTIME_ROOM_PREFIX = 'showtime:';
const MAX_ROOMS_PER_SOCKET = 5;
const MAX_SHOWTIME_ID_LENGTH = 64;

export interface SeatStatusDelta {
  MaGheSuatChieu: string;
  TrangThai: string;
  ThoiGianGiuGhe: Date | null;
}

export interface SeatUpdatedPayload {
  MaSuatChieu: string;
  serverTime: string;
  seats: SeatStatusDelta[];
}

type AckFn = (response: { ok: boolean; room?: string; error?: string }) => void;

let ioInstance: SocketIOServer | null = null;

export const getShowtimeRoomName = (maSuatChieu: string): string =>
  `${SHOWTIME_ROOM_PREFIX}${maSuatChieu}`;

const normalizeShowtimeId = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SHOWTIME_ID_LENGTH) return null;
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) return null;
  return trimmed;
};

const getJoinedShowtimeRooms = (socket: Socket): string[] =>
  Array.from(socket.rooms).filter((room) => room.startsWith(SHOWTIME_ROOM_PREFIX));

const handleJoinShowtime = (socket: Socket, rawShowtimeId: unknown, ack?: AckFn): void => {
  const showtimeId = normalizeShowtimeId(rawShowtimeId);
  if (!showtimeId) {
    ack?.({ ok: false, error: 'Mã suất chiếu không hợp lệ.' });
    return;
  }

  const targetRoom = getShowtimeRoomName(showtimeId);
  const currentRooms = getJoinedShowtimeRooms(socket);

  if (!currentRooms.includes(targetRoom) && currentRooms.length >= MAX_ROOMS_PER_SOCKET) {
    // Rời room cũ nhất để tránh 1 socket tích lũy vô hạn room khi đổi suất liên tục
    const oldestRoom = currentRooms[0];
    if (oldestRoom) {
      void socket.leave(oldestRoom);
    }
  }

  void socket.join(targetRoom);
  ack?.({ ok: true, room: targetRoom });
};

const handleLeaveShowtime = (socket: Socket, rawShowtimeId: unknown, ack?: AckFn): void => {
  const showtimeId = normalizeShowtimeId(rawShowtimeId);
  if (!showtimeId) {
    ack?.({ ok: false, error: 'Mã suất chiếu không hợp lệ.' });
    return;
  }

  const targetRoom = getShowtimeRoomName(showtimeId);
  void socket.leave(targetRoom);
  ack?.({ ok: true, room: targetRoom });
};

/**
 * Gắn Socket.IO server vào HTTP server để đồng bộ trạng thái ghế theo room suất chiếu.
 */
export const initSeatRealtime = (httpServer: HttpServer): SocketIOServer => {
  if (ioInstance) {
    return ioInstance;
  }

  const corsOrigins = env.isDevelopment()
    ? '*'
    : process.env.ALLOWED_ORIGINS?.split(',').map((origin) => origin.trim()).filter(Boolean);

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: corsOrigins,
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });

  io.on('connection', (socket) => {
    socket.on('showtime:join', (maSuatChieu: unknown, ack?: AckFn) => {
      handleJoinShowtime(socket, maSuatChieu, ack);
    });

    socket.on('showtime:leave', (maSuatChieu: unknown, ack?: AckFn) => {
      handleLeaveShowtime(socket, maSuatChieu, ack);
    });
  });

  ioInstance = io;
  return io;
};

/**
 * Đóng Socket.IO server an toàn khi shutdown hoặc kết thúc test.
 */
export const closeSeatRealtime = async (): Promise<void> => {
  if (!ioInstance) return;
  const io = ioInstance;
  ioInstance = null;
  await new Promise<void>((resolve) => {
    io.close(() => resolve());
  });
};

export const getSeatRealtimeServer = (): SocketIOServer | null => ioInstance;

export const getActiveShowtimeRoomCount = (maSuatChieu: string): number => {
  if (!ioInstance) return 0;
  return ioInstance.sockets.adapter.rooms.get(getShowtimeRoomName(maSuatChieu))?.size ?? 0;
};

/**
 * Phát delta trạng thái ghế đã commit tới các client đang mở sơ đồ ghế của suất chiếu.
 * Tự động no-op khi Socket chưa bật hoặc không có client nào trong room.
 */
export const emitSeatStatusChanged = (
  maSuatChieu: string,
  seatIds: string[],
): void => {
  if (!ioInstance || !maSuatChieu || seatIds.length === 0) {
    return;
  }

  const uniqueSeatIds = Array.from(new Set(seatIds));
  const roomName = getShowtimeRoomName(maSuatChieu);
  const activeCount = ioInstance.sockets.adapter.rooms.get(roomName)?.size ?? 0;
  if (activeCount === 0) {
    return;
  }

  void (async () => {
    try {
      const seats = await prisma.gheSuatChieu.findMany({
        where: {
          MaSuatChieu: maSuatChieu,
          MaGheSuatChieu: { in: uniqueSeatIds },
        },
        select: {
          MaGheSuatChieu: true,
          TrangThai: true,
          ThoiGianGiuGhe: true,
        },
      });

      if (seats.length === 0 || !ioInstance) return;

      const payload: SeatUpdatedPayload = {
        MaSuatChieu: maSuatChieu,
        serverTime: new Date().toISOString(),
        seats,
      };
      ioInstance.to(roomName).emit('seat:updated', payload);
    } catch (error) {
      console.error('[Realtime] Không thể phát cập nhật trạng thái ghế:', error);
    }
  })();
};

/**
 * Tra cứu các ghế thuộc một phiếu đặt vé (sau khi transaction đã commit) để phát realtime.
 */
export const emitSeatStatusChangedByBooking = async (maPhieuDat: string): Promise<void> => {
  if (!ioInstance || !maPhieuDat) {
    return;
  }

  try {
    const details = await prisma.chiTietDatVe.findMany({
      where: { MaPhieuDat: maPhieuDat, KhaDung: true },
      select: {
        MaGheSuatChieu: true,
        GheSuatChieu: { select: { MaSuatChieu: true } },
      },
    });

    const grouped = new Map<string, string[]>();
    for (const detail of details) {
      const maSuatChieu = detail.GheSuatChieu?.MaSuatChieu;
      if (!maSuatChieu) continue;
      const list = grouped.get(maSuatChieu) ?? [];
      list.push(detail.MaGheSuatChieu);
      grouped.set(maSuatChieu, list);
    }

    for (const [maSuatChieu, seatIds] of grouped.entries()) {
      emitSeatStatusChanged(maSuatChieu, seatIds);
    }
  } catch (error) {
    console.error('[Realtime] Không thể phát cập nhật ghế theo phiếu đặt:', error);
  }
};

/**
 * Phát cập nhật trạng thái cho danh sách MaGheSuatChieu (tự gom nhóm theo suất chiếu).
 * Dùng cho luồng nhả ghế hết hạn toàn cục.
 */
export const emitSeatStatusChangedByIds = async (seatIds: string[]): Promise<void> => {
  if (!ioInstance || seatIds.length === 0) {
    return;
  }

  try {
    const uniqueSeatIds = Array.from(new Set(seatIds));
    const rows = await prisma.gheSuatChieu.findMany({
      where: { MaGheSuatChieu: { in: uniqueSeatIds } },
      select: {
        MaGheSuatChieu: true,
        MaSuatChieu: true,
        TrangThai: true,
        ThoiGianGiuGhe: true,
      },
    });

    const grouped = new Map<string, SeatStatusDelta[]>();
    for (const row of rows) {
      const list = grouped.get(row.MaSuatChieu) ?? [];
      list.push({
        MaGheSuatChieu: row.MaGheSuatChieu,
        TrangThai: row.TrangThai,
        ThoiGianGiuGhe: row.ThoiGianGiuGhe,
      });
      grouped.set(row.MaSuatChieu, list);
    }

    for (const [maSuatChieu, seats] of grouped.entries()) {
      const roomName = getShowtimeRoomName(maSuatChieu);
      if ((ioInstance.sockets.adapter.rooms.get(roomName)?.size ?? 0) === 0) {
        continue;
      }
      ioInstance.to(roomName).emit('seat:updated', {
        MaSuatChieu: maSuatChieu,
        serverTime: new Date().toISOString(),
        seats,
      } satisfies SeatUpdatedPayload);
    }
  } catch (error) {
    console.error('[Realtime] Không thể phát cập nhật ghế hết hạn:', error);
  }
};
