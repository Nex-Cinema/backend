import http from 'http';
import request from 'supertest';
import { io as createClient, type Socket as ClientSocket } from 'socket.io-client';
import { GioiHanTuoi, TrangThaiGheSuatChieu } from '@prisma/client';
import app from '../../src/app';
import prisma from '../../src/config/prisma';
import { closeSeatRealtime, initSeatRealtime, type SeatUpdatedPayload } from '../../src/realtime';
import {
  cleanupTestData,
  createTestAdmin,
  createTestCustomer,
  loginAndGetToken,
} from '../helpers';

const waitForNextSeatEvent = (socket: ClientSocket, timeoutMs = 4000): Promise<SeatUpdatedPayload> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('seat:updated', onEvent);
      reject(new Error('Timed out waiting for seat:updated event'));
    }, timeoutMs);

    const onEvent = (payload: SeatUpdatedPayload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once('seat:updated', onEvent);
  });

describe('Socket.IO Realtime Seat Map Integration', () => {
  let httpServer: http.Server;
  let baseUrl: string;
  let clientSocket: ClientSocket;
  let adminToken: string;
  let customerAToken: string;
  let customerBToken: string;
  let showtimeId: string;
  let seatIds: string[];

  beforeAll(async () => {
    await cleanupTestData();

    await createTestAdmin('rt_admin');
    await createTestCustomer('rt_cust_a');
    await createTestCustomer('rt_cust_b');

    adminToken = await loginAndGetToken(app, 'rt_admin');
    customerAToken = await loginAndGetToken(app, 'rt_cust_a');
    customerBToken = await loginAndGetToken(app, 'rt_cust_b');

    const movie = await prisma.phim.create({
      data: {
        TenPhim: 'Realtime Test Movie',
        ThoiLuong: 120,
        TheLoai: 'Hành động',
        NgayKhoiChieu: new Date('2026-01-01'),
        GioiHanTuoi: GioiHanTuoi.P,
        Trailer: 'https://youtube.com/watch?v=test',
      },
    });
    const soDo = await prisma.soDoGhe.create({
      data: { TenSoDo: 'RT 1x3', SoHang: 1, SoCot: 3 },
    });
    const loaiPhong = await prisma.loaiPhong.create({
      data: { TenLoaiPhong: 'RT 2D', PhuThu: 0 },
    });
    const phong = await prisma.phongChieu.create({
      data: { TenPhong: 'Phòng RT', MaLoaiPhong: loaiPhong.MaLoaiPhong, MaSoDo: soDo.MaSoDo },
    });
    const loaiGhe = await prisma.loaiGhe.create({
      data: { TenLoaiGhe: 'Thường', PhuThu: 0 },
    });
    const loaiNgay = await prisma.loaiNgay.create({
      data: { TenLoaiNgay: 'Thường', PhuThu: 0 },
    });

    const ghes = await Promise.all(
      [1, 2, 3].map((col) =>
        prisma.ghe.create({
          data: { ViTriDay: 'A', ViTriCot: col, MaPhong: phong.MaPhong, MaLoaiGhe: loaiGhe.MaLoaiGhe },
        }),
      ),
    );

    const futureDate = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    const showtime = await prisma.suatChieu.create({
      data: {
        MaPhim: movie.MaPhim,
        MaPhong: phong.MaPhong,
        MaLoaiNgay: loaiNgay.MaLoaiNgay,
        NgayChieu: futureDate,
        GioChieu: new Date('1970-01-01T14:00:00Z'),
        GiaVeGoc: 75000,
      },
    });
    showtimeId = showtime.MaSuatChieu;

    const gscRows = await Promise.all(
      ghes.map((ghe) =>
        prisma.gheSuatChieu.create({
          data: {
            MaSuatChieu: showtimeId,
            MaGhe: ghe.MaGhe,
            TrangThai: TrangThaiGheSuatChieu.TRONG,
            GiaVe: 75000,
          },
        }),
      ),
    );
    seatIds = gscRows.map((row) => row.MaGheSuatChieu);

    httpServer = http.createServer(app);
    initSeatRealtime(httpServer);

    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const address = httpServer.address();
        if (address && typeof address === 'object') {
          baseUrl = `http://127.0.0.1:${address.port}`;
        }
        resolve();
      });
    });

    clientSocket = createClient(baseUrl, { transports: ['websocket'] });
    await new Promise<void>((resolve, reject) => {
      clientSocket.once('connect', () => {
        clientSocket.emit('showtime:join', showtimeId, (ack: { ok: boolean }) => {
          if (ack?.ok) resolve();
          else reject(new Error('Failed to join showtime room'));
        });
      });
      clientSocket.once('connect_error', reject);
    });
  });

  afterAll(async () => {
    clientSocket?.disconnect();
    await closeSeatRealtime();
    if (httpServer?.listening) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it('broadcasts DANG_GIU on hold, skips emit on conflict rollback, and broadcasts TRONG on cancel', async () => {
    const holdPromise = waitForNextSeatEvent(clientSocket);
    const holdRes = await request(app)
      .post('/api/v1/dat-ve/giu-ghe')
      .set('Authorization', `Bearer ${customerAToken}`)
      .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [seatIds[0]] });
    expect(holdRes.status).toBe(200);

    const holdEvent = await holdPromise;
    expect(holdEvent.MaSuatChieu).toBe(showtimeId);
    expect(holdEvent.seats).toHaveLength(1);
    expect(holdEvent.seats[0]).toMatchObject({
      MaGheSuatChieu: seatIds[0],
      TrangThai: 'DANG_GIU',
    });
    expect(holdEvent.seats[0]).not.toHaveProperty('MaTaiKhoanGiu');

    // Conflicting hold by Customer B must fail and must NOT emit seat:updated
    let unexpectedEmit = false;
    const listener = () => {
      unexpectedEmit = true;
    };
    clientSocket.on('seat:updated', listener);

    const conflictRes = await request(app)
      .post('/api/v1/dat-ve/giu-ghe')
      .set('Authorization', `Bearer ${customerBToken}`)
      .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [seatIds[0]] });
    expect(conflictRes.status).toBe(400);

    await new Promise((resolve) => setTimeout(resolve, 120));
    clientSocket.off('seat:updated', listener);
    expect(unexpectedEmit).toBe(false);

    // Release hold by Customer A
    const cancelPromise = waitForNextSeatEvent(clientSocket);
    const cancelRes = await request(app)
      .post('/api/v1/dat-ve/huy-giu-ghe')
      .set('Authorization', `Bearer ${customerAToken}`)
      .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [seatIds[0]] });
    expect(cancelRes.status).toBe(200);

    const cancelEvent = await cancelPromise;
    expect(cancelEvent.seats[0]).toMatchObject({
      MaGheSuatChieu: seatIds[0],
      TrangThai: 'TRONG',
      ThoiGianGiuGhe: null,
    });
  });

  it('broadcasts BAO_TRI when admin toggles seat maintenance', async () => {
    const maintenancePromise = waitForNextSeatEvent(clientSocket);
    const res = await request(app)
      .patch(`/api/v1/admin/suat-chieu/${showtimeId}/ghe/bao-tri`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ DanhSachMaGheSuatChieu: [seatIds[1]], BaoTri: true });
    expect(res.status).toBe(200);

    const event = await maintenancePromise;
    expect(event.seats[0]).toMatchObject({
      MaGheSuatChieu: seatIds[1],
      TrangThai: 'BAO_TRI',
    });
  });
});
