import request from 'supertest';
import app from '../../src/app';
import prisma from '../../src/config/prisma';
import { cleanupTestData, createTestAdmin, createTestCustomer, createTestMovie, loginAndGetToken } from '../helpers';

const route = '/api/v1/assistant';
const query = (payload: object) => request(app).post(`${route}/plan`).send(payload);
const audioSdp = 'v=0\r\no=sample 0 0 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

describe('read-only ticket concierge with the real seat inventory', () => {
  let customer: string;
  let admin: string;
  let showId: string;
  const day = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
  const previous = { key: process.env.NEX_REALTIME_API_KEY, port: process.env.NEX_LOCAL_AI_PORT };
  const criteria = { message: 'Hai vé phim Cánh Buồm sau 19h dưới 200k' };

  beforeAll(async () => {
    process.env.NEX_REALTIME_API_KEY = '';
    process.env.NEX_LOCAL_AI_PORT = '';
    await cleanupTestData();
    await createTestCustomer();
    await createTestAdmin();
    customer = await loginAndGetToken(app, 'test_customer');
    admin = await loginAndGetToken(app, 'test_admin');
    const movie = await createTestMovie({
      TenPhim: 'Cánh Buồm', TheLoai: 'Phiêu lưu', NgayKetThuc: null,
      NoiDung: '<p>Chuyến hành trình đuổi theo một cơn gió.</p>',
    });
    const layout = await prisma.soDoGhe.create({ data: { TenSoDo: 'Map', SoHang: 1, SoCot: 6 } });
    const type = await prisma.loaiPhong.create({ data: { TenLoaiPhong: '2D', PhuThu: 0 } });
    const room = await prisma.phongChieu.create({
      data: { TenPhong: 'Phòng A', MaLoaiPhong: type.MaLoaiPhong, MaSoDo: layout.MaSoDo },
    });
    const category = await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Ngày thường', PhuThu: 0 } });
    const kind = await prisma.loaiGhe.create({ data: { TenLoaiGhe: 'Thường', PhuThu: 0 } });
    const show = await prisma.suatChieu.create({
      data: {
        MaPhim: movie.MaPhim, MaPhong: room.MaPhong, MaLoaiNgay: category.MaLoaiNgay,
        NgayChieu: new Date(day), GioChieu: new Date('1970-01-01T20:15:00Z'), GiaVeGoc: 60000,
      },
    });
    showId = show.MaSuatChieu;
    for (let col = 1; col <= 6; col++) {
      const seat = await prisma.ghe.create({
        data: { ViTriDay: 'A', ViTriCot: col, MaPhong: room.MaPhong, MaLoaiGhe: kind.MaLoaiGhe },
      });
      await prisma.gheSuatChieu.create({ data: { MaSuatChieu: showId, MaGhe: seat.MaGhe, TrangThai: 'TRONG', GiaVe: 95000 } });
    }
  });

  afterEach(() => { jest.restoreAllMocks(); });
  afterAll(async () => {
    process.env.NEX_REALTIME_API_KEY = previous.key || '';
    process.env.NEX_LOCAL_AI_PORT = previous.port || '';
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it('returns date, seat labels, stored prices, adjacent places and no buyer data', async () => {
    const res = await query(criteria).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const data = res.body.data;
    expect(data.offers).toHaveLength(1);
    expect(data.offers[0]).toMatchObject({
      showtimeId: showId, date: day, time: '20:15', endsAt: '22:15', total: 190000,
      seats: [{ label: 'A3', price: 95000 }, { label: 'A4', price: 95000 }],
    });
    expect(res.text).not.toMatch(/MaTaiKhoan|ThoiGianGiuGhe|KhachHang|accessToken|email/i);
    const info = await query({ message: 'nội dung phim', choices: [showId], focus: showId }).expect(200);
    expect(info.body.data.message).toContain('Chuyến hành trình');
    expect(info.body.data.message).not.toContain('<p>');
    const purchase = await query({ message: 'Giữ ghế và thanh toán', preferences: { showtimeId: showId } }).expect(200);
    expect(purchase.body.data.message).toMatch(/chưa giữ ghế/);
    expect(await prisma.gheSuatChieu.count({ where: { TrangThai: 'TRONG' } })).toBe(6);
    expect(await prisma.phieuDatVe.count()).toBe(0);
    expect(await prisma.giaoDich.count()).toBe(0);
  });

  it('retires the old show even when the requested genre has no match', async () => {
    const before = (await query(criteria).expect(200)).body.data;
    const input = { message: 'Không phải Cánh Buồm, phim hoạt hình cơ', preferences: before.preferences, choices: [showId], focus: showId };
    const changed = (await query(input).expect(200)).body.data;
    expect(changed.preferences).toMatchObject({ genre: 'Hoạt hình', people: 2, maxTotal: 200000 });
    expect(changed.preferences.movieId).toBeUndefined();
    expect(changed.preferences.showtimeId).toBeUndefined();
    expect(changed.offers).toEqual([]);
    expect(changed.message).not.toContain('Cánh Buồm');
    expect(await prisma.phieuDatVe.count()).toBe(0);
  });

  it('grounds price and availability questions in current inventory', async () => {
    const inventory = await query({ message: 'Còn bao nhiêu chỗ?', choices: [showId] }).expect(200);
    const offer = inventory.body.data.offers[0];
    expect(offer.remaining).toBe(6);
    expect(inventory.body.data.message).toContain('6 chỗ trống');
    const quote = await query({ message: 'Giá vé bao nhiêu?', choices: [showId] }).expect(200);
    expect(quote.body.data.message).toContain('190 nghìn đồng');
    expect(quote.body.data.offers[0]).toMatchObject({ lowestTotal: 190000, highestTotal: 190000 });
    const one = await query({ message: 'So sánh', choices: [showId] }).expect(200);
    expect(one.body.data.comparison).toBe(false);
    expect(one.body.data.message).toContain('một suất');
  });

  it('does not exceed a budget, even at a strict boundary', async () => {
    const strict = await query({ message: '2 vé dưới 190 nghìn' }).expect(200);
    expect(strict.body.data.offers).toEqual([]);
    expect(strict.body.data.preferences.strictBudget).toBe(true);
    const alternative = strict.body.data.alternatives[0];
    expect(alternative.preferences).toMatchObject({ maxTotal: 190000, sort: 'price', people: 2 });
    expect(alternative.preferences.strictBudget).toBeUndefined();
    expect(alternative.detail).toContain('190.000');
    const updated = await query({ preferences: alternative.preferences }).expect(200);
    expect(updated.body.data.offers[0].total).toBe(190000);
    const inclusive = await query({ message: '2 vé tối đa 190.000đ' }).expect(200);
    expect(inclusive.body.data.offers).toHaveLength(1);
  });

  it('never substitutes a different movie for an unknown or mistyped title without a choice', async () => {
    const unknown = await query({ message: 'Ba vé phim Avatar' }).expect(200);
    expect(unknown.body.data.offers).toEqual([]);
    expect(unknown.body.data.alternatives[0].preferences).toEqual({ people: 3 });
    const unclear = await query({ message: 'Tìm hai vé, ghế giữa, xem phim trên xe.' }).expect(200);
    expect(unclear.body.data.offers).toEqual([]);
    expect(unclear.body.data.heading).toBe('Kiểm tra tên phim');
    const typo = await query({ message: 'phim Cánh Buồmm' }).expect(200);
    expect(typo.body.data.offers).toEqual([]);
    expect(typo.body.data.alternatives[0].label).toEqual('Cánh Buồm');
  });

  it('checks a schedule change against inventory while keeping the family filter', async () => {
    const result = await query({ message: '2 vé phim Cánh Buồm lúc 9h sáng' }).expect(200);
    const next = result.body.data.alternatives[0];
    expect(result.body.data.offers).toEqual([]);
    expect(next.detail).toContain('20:15');
    expect(next.preferences.after).toBeUndefined();
    expect(next.preferences.movieId).toBeTruthy();
    const unavailable = await query({ preferences: { ...next.preferences, family: true, format: 'IMAX' } }).expect(200);
    expect(unavailable.body.data.alternatives.every((a: any) => a.preferences.family)).toBe(true);
  });

  it('produces a block accepted by the hold API, then avoids it until released', async () => {
    const pick = (await query(criteria)).body.data.offers[0];
    const ids = pick.seats.map((seat: { id: string }) => seat.id);
    const payload = { MaSuatChieu: showId, DanhSachMaGheSuatChieu: ids };
    const auth = `Bearer ${customer}`;
    const path = `/api/v1/suat-chieu/${showId}/ghe`;
    const map = (await request(app).get(path).expect(200)).body.data;
    const hold = (total: number) => request(app).post('/api/v1/dat-ve/giu-ghe')
      .set('Authorization', auth).send({ ...payload, TongTienDuKien: total });

    await hold(pick.total - 1).expect(409);
    expect(await prisma.gheSuatChieu.count({ where: { TrangThai: 'TRONG' } })).toBe(6);
    expect((await request(app).get(path)).body.data.PhienBan).toBe(map.PhienBan);

    const watch = request(app).get(path).query({ after: map.PhienBan }).timeout(2500)
      .then(res => res.body.data);
    await hold(pick.total).expect(200);
    const refreshed = await watch;
    expect(refreshed.PhienBan).not.toBe(map.PhienBan);
    expect(refreshed.Ghe.filter((seat: { TrangThai: string }) => seat.TrangThai === 'DANG_GIU')).toHaveLength(2);
    expect(JSON.stringify(refreshed)).not.toContain('MaTaiKhoan');
    const next = (await query(criteria)).body.data.offers[0];
    for (const seat of next.seats) expect(ids).not.toContain(seat.id);
    await request(app).post('/api/v1/dat-ve/huy-giu-ghe').set('Authorization', auth).send(payload).expect(200);
    expect((await query(criteria)).body.data.offers[0].seats).toEqual(pick.seats);
  });

  it('rejects a price change between the hold and either checkout without issuing a ticket', async () => {
    const pick = (await query(criteria)).body.data.offers[0];
    const ids = pick.seats.map((seat: { id: string }) => seat.id);
    const auth = `Bearer ${customer}`;
    const payload = { MaSuatChieu: showId, DanhSachMaGheSuatChieu: ids, TongTienDuKien: pick.total };
    const post = (path: string, extra = {}) => request(app).post(`/api/v1/dat-ve/${path}`)
      .set('Authorization', auth).send({ ...payload, ...extra });
    const where = { MaGheSuatChieu: ids[0] };
    await post('giu-ghe').expect(200);
    try {
      await prisma.gheSuatChieu.update({ where, data: { GiaVe: pick.seats[0].price + 1000 } });
      await post('thanh-toan-gia-lap', {
        PhuongThucThanhToan: 'TIEN_MAT', KetQuaThanhToan: 'THANH_CONG',
      }).expect(409);
      await post('thanh-toan', { PhuongThucThanhToan: 'PAYOS' }).expect(409);
      expect(await prisma.phieuDatVe.count()).toBe(0);
      expect(await prisma.giaoDich.count()).toBe(0);
      expect(await prisma.gheSuatChieu.count({ where: { TrangThai: 'DANG_GIU' } })).toBe(2);
    } finally {
      await prisma.gheSuatChieu.update({ where, data: { GiaVe: pick.seats[0].price } });
      await post('huy-giu-ghe').expect(200);
    }
  });

  it('does not sell tickets in response to a greeting, a pause or a microphone check', async () => {
    for (const message of ['Hallo', 'Chào Hallo', 'A lô, nghe rõ không?', 'Chào bạn', 'Nex AI ơi', 'Cảm ơn nha', 'Ờ... để mình nghĩ xíu']) {
      const res = await query({ message, preferences: { people: 3 }, choices: [showId] }).expect(200);
      expect(res.body.data).toMatchObject({ preferences: { people: 3 }, replyOnly: true, offers: [] });
      expect(res.body.data.message).not.toMatch(/Cánh Buồm|190|nghìn|giờ/);
    }
    const answer = await query({ message: 'Bao nhiêu vậy?', choices: [showId] }).expect(200);
    expect(answer.body.data.message).toContain('190 nghìn đồng');
    const seats = await query({ message: 'Ngồi chỗ nào đó?', choices: [showId] }).expect(200);
    expect(seats.body.data.message).toContain('A3 và A4');
  });

  it('keeps waiting through hesitations and answers thanks without ending a session', async () => {
    for (const message of ['Từ từ nha', 'Mình đang suy nghĩ', 'Ờ'.repeat(240) + ' để mình nghĩ đã']) {
      const res = await query({ message }).expect(200);
      expect(res.body.data).toMatchObject({ waiting: true, replyOnly: true, message: '', offers: [] });
    }
    const thanks = await query({ message: 'Cảm ơn nha' }).expect(200);
    expect(thanks.body.data.message).not.toMatch(/tạm biệt|hẹn gặp|giờ|nghìn/i);
  });

  it('reads public film descriptions without exposing seat inventory and respects the time of day', async () => {
    const guide = await request(app).get(route + '/movies?day=upcoming').expect(200);
    expect(guide.body.data.movies).toContainEqual(expect.objectContaining({ title: 'Cánh Buồm' }));
    expect(guide.text).not.toMatch(/MaPhim|MaGhe|GiaVe|showtimeId|ticket|<p>/i);
    await request(app).get(route + '/movies?day=never').expect(422);
    const evening = await query({ message: 'Phim Cánh Buồm', period: 'evening' }).expect(200);
    expect(evening.body.data.offers[0].time).toBe('20:15');
    const morning = await query({ message: 'Phim Cánh Buồm', period: 'morning' }).expect(200);
    expect(morning.body.data.offers).toHaveLength(0);
    expect(morning.body.data.preferences.before).toBe(720);
  });

  it('keeps shared preview access separate and rephrases only authorized tool results', async () => {
    process.env.NEX_REALTIME_API_KEY = 'mock-provider-secret';
    const input = { message: 'Phim này bao nhiêu tiền?', choices: [showId] };
    const context = { history: [{ role: 'user', text: 'Cánh Buồm có hay không?' }] };
    const talk = (token?: string) => {
      const req = request(app).post(route + '/chat');
      if (token) req.set('Authorization', 'Bearer ' + token);
      return req.send({ input, context });
    };
    const remote = jest.spyOn(globalThis, 'fetch').mockImplementation(() => { throw Error('network disabled'); });
    for (const endpoint of ['/preview-call', '/preview-chat']) {
      await request(app).post(route + endpoint).set('X-Nex-Preview', '0'.repeat(64)).send({}).expect(401);
    }
    // Invalid Bearer token must still return 401 so FE can refresh.
    await talk('invalid-token').expect(401);
    // ADMIN remains blocked with 403.
    await talk(admin).expect(403);
    expect(remote).not.toHaveBeenCalled();

    const output = (items: object[]) => new Response(JSON.stringify({ output: items }));
    const spoken = (text: string) => output([{ type: 'message', content: [{ type: 'output_text', text }] }]);

    // Guest CAN chat using public tools only (no get_my_bookings tool exposed).
    remote.mockResolvedValueOnce(spoken('Mình nghe đây!'));
    const guestHello = await talk().expect(200);
    expect(guestHello.body.data.replyOnly).toBe(true);
    const guestSent = JSON.parse(String(remote.mock.calls.at(-1)?.[1]?.body));
    expect(guestSent.tools.map((t: { name: string }) => t.name)).not.toContain('get_my_bookings');
    expect(guestSent.tools.map((t: { name: string }) => t.name)).toContain('get_cinema_policies');
    expect(guestSent.tools.map((t: { name: string }) => t.name)).toContain('get_movie_detail');

    // Customer gets reasoning + function_call carried over cleanly with store: false.
    remote.mockResolvedValueOnce(output([
      { type: 'reasoning', id: 'rs_test_1', summary: [] },
      { type: 'function_call', id: 'fc_test_1', name: 'find_tickets', call_id: 'test',
        arguments: JSON.stringify({ message: 'Giá vé phim Cánh Buồm', period: 'evening' }) },
    ]))
      .mockResolvedValueOnce(spoken('Hai chỗ hết **190 nghìn đồng**.'));
    const quoted = await talk(customer).expect(200);
    expect(quoted.body.data.message).toContain('**190 nghìn đồng**');
    expect(quoted.body.data.offers[0].total).toBe(190000);
    const body = String(remote.mock.calls.at(-1)?.[1]?.body);
    const parsedFollow = JSON.parse(body);
    expect(parsedFollow.input.some((i: { type: string; id?: string }) => i.type === 'reasoning' && i.id === 'rs_test_1')).toBe(true);
    expect(parsedFollow.input.some((i: { type: string; id?: string }) => i.type === 'function_call' && i.id === 'fc_test_1')).toBe(true);
    expect(body).toContain('190000');
    expect(body).not.toContain(showId);
    expect(body).not.toMatch(/secret|accessToken|seatId|MaGhe|showtimeId/);
    expect(parsedFollow.store).toBe(false);
    process.env.NEX_REALTIME_API_KEY = '';
  });

  it('exposes coming_soon guide, policies, movie detail and anonymized customer bookings without PII', async () => {
    process.env.NEX_REALTIME_API_KEY = 'mock-provider-secret';
    try {
      const futureDay = new Date(Date.now() + 20 * 86400_000).toISOString().slice(0, 10);
      await createTestMovie({
        TenPhim: 'Phim Sắp Tới Test',
        TheLoai: 'Bí ẩn',
        NgayKhoiChieu: new Date(futureDay),
        NgayKetThuc: null,
        NoiDung: '<p>Một bí ẩn chưa lời giải.</p>',
      });
      const guide = await request(app).get(route + '/movies?day=coming_soon').expect(200);
      expect(guide.body.data.movies).toContainEqual(expect.objectContaining({ title: 'Phim Sắp Tới Test' }));

      const remote = jest.spyOn(globalThis, 'fetch');
      const output = (items: object[]) => new Response(JSON.stringify({ output: items }));
      const spoken = (text: string) => output([{ type: 'message', content: [{ type: 'output_text', text }] }]);

      // get_cinema_policies
      remote.mockResolvedValueOnce(output([{ type: 'function_call', name: 'get_cinema_policies', call_id: 'p1', arguments: '{}' }]))
        .mockResolvedValueOnce(spoken('Rạp giữ ghế 10 phút.'));
      const polRes = await request(app).post(route + '/chat').send({
        input: { message: 'Chính sách giữ ghế?' }, context: { history: [] },
      }).expect(200);
      expect(polRes.body.data.message).toContain('10 phút');
      expect(String(remote.mock.calls.at(-1)?.[1]?.body)).toContain('refundCutoffMinutes');

      // get_movie_detail returns card for FE without internal IDs sent to LLM
      remote.mockResolvedValueOnce(output([{ type: 'function_call', name: 'get_movie_detail', call_id: 'd1', arguments: JSON.stringify({ title: 'Cánh Buồm' }) }]))
        .mockResolvedValueOnce(spoken('Cánh Buồm là phim phiêu lưu.'));
      const detRes = await request(app).post(route + '/chat').send({
        input: { message: 'Chi tiết phim Cánh Buồm' }, context: { history: [] },
      }).expect(200);
      expect(detRes.body.data.cards?.[0]).toMatchObject({ type: 'movie', movie: { title: 'Cánh Buồm' } });
      expect(String(remote.mock.calls.at(-1)?.[1]?.body)).not.toMatch(/MaPhim|MaTaiKhoan/);

      // get_my_bookings works for CUSTOMER and strips IDs/QR/PII from LLM payload
      remote.mockResolvedValueOnce(output([{ type: 'function_call', name: 'get_my_bookings', call_id: 'b1', arguments: JSON.stringify({ filter: 'all' }) }]))
        .mockResolvedValueOnce(spoken('Bạn chưa có vé nào.'));
      const bkRes = await request(app).post(route + '/chat').set('Authorization', 'Bearer ' + customer).send({
        input: { message: 'Xem vé của tôi' }, context: { history: [] },
      }).expect(200);
      expect(bkRes.body.data.message).toContain('chưa có vé');
      const bkSent = String(remote.mock.calls.at(-1)?.[1]?.body);
      const bkInput = JSON.stringify(JSON.parse(bkSent).input);
      expect(bkInput).not.toMatch(/MaPhieuDat|MaTaiKhoan|QR_|SoTaiKhoan|email/i);
    } finally {
      process.env.NEX_REALTIME_API_KEY = '';
    }
  });

  it('uses verified new facts for a chat correction without the rejected film or prior chat', async () => {
    process.env.NEX_REALTIME_API_KEY = 'mock-provider-secret';
    try {
      const remote = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Chưa có suất hoạt hình phù hợp.' }] }],
      })));
      const input = { message: 'Không phải Cánh Buồm, phim hoạt hình cơ', choices: [showId], focus: showId };
      const context = { film: 'Cánh Buồm', history: [{ role: 'assistant', text: 'Bạn vừa chọn Cánh Buồm.' }] };
      const reply = await request(app).post(route + '/chat').set('Authorization', 'Bearer ' + customer).send({ input, context }).expect(200);
      expect(reply.body.data.preferences.genre).toBe('Hoạt hình');
      expect(reply.body.data.offers).toEqual([]);
      expect(remote).toHaveBeenCalledTimes(1);
      const sent = JSON.parse(String(remote.mock.calls[0][1]?.body));
      expect(sent.tools).toEqual([]);
      expect(JSON.stringify(sent.input)).not.toContain('Cánh Buồm');
      expect(JSON.stringify(sent.input)).toContain('hoạt hình');
      expect(JSON.stringify(sent.input)).not.toContain(showId);
    } finally { process.env.NEX_REALTIME_API_KEY = ''; }
  });

  it('resolves stale holds without writing the database, omits inactive and unavailable seats', async () => {
    const units = await prisma.gheSuatChieu.findMany({ orderBy: { Ghe: { ViTriCot: 'asc' } } });
    const where = (index: number) => ({ MaGheSuatChieu: units[index].MaGheSuatChieu });
    await prisma.gheSuatChieu.update({ where: where(2), data: { TrangThai: 'DANG_GIU', ThoiGianGiuGhe: new Date(1) } });
    expect((await query(criteria)).body.data.offers[0].seats[0].label).toBe('A3');
    expect((await prisma.gheSuatChieu.findUnique({ where: where(2) }))?.TrangThai).toBe('DANG_GIU');
    await prisma.gheSuatChieu.update({ where: where(0), data: { TrangThai: 'DA_DAT' } });
    await prisma.gheSuatChieu.update({ where: where(2), data: { KhaDung: false } });
    await prisma.gheSuatChieu.update({ where: where(4), data: { TrangThai: 'BAO_TRI' } });
    expect((await query(criteria)).body.data.offers).toEqual([]);
  });

  it('limits the voice payload and keeps the local connection optional', async () => {
    const config = await request(app).get(`${route}/capabilities`).expect(200);
    expect(config.body.data).toEqual({ local: false, realtime: false });
    const audio = (size: number) => request(app).post(`${route}/listen`).type('application/octet-stream').send(Buffer.alloc(size));
    await audio(200).expect(422);
    await audio(6401).expect(422);
    await audio(640002).expect(413);
    await audio(6400).expect(503);
    await query({ message: 'Đặt vé', total: 1, operation: 'pay' }).expect(422);
  });

  it('requires a customer, gates paid sessions, and never returns a server key', async () => {
    const call = (token?: string) => request(app).post(`${route}/realtime`)
      .set('Authorization', token ? `Bearer ${token}` : '').send({ sdp: audioSdp });
    await call().expect(401);
    await call(admin).expect(403);
    await call(customer).expect(503);
    process.env.NEX_REALTIME_API_KEY = 'mock-provider-secret';
    const remote = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(audioSdp));
    const connection = await call(customer).expect(200);
    expect(connection.body.data).toEqual({ sdp: audioSdp, health: {
      code: expect.stringMatching(/^[0-9A-F]{8}$/), key: expect.stringMatching(/^[a-f0-9]{48}$/),
    } });
    const { key, code } = connection.body.data.health;
    const data = {
      key, device: 'android', echo: 'on', state: 'live', seconds: 12,
      metrics: {
        overlaps: 0, similar: 0, samples: 10, sound: 6, sent: 9, stalled: 0, blocked: 1, reopened: 1, background: 0, reconnects: 0,
        starts: 1, stops: 1, recognized: 1, unclear: 0, late: 0, waits: 0, tools: 0, replies: 1, cuts: 0,
        errors: 0, corrections: 0, lastDelayMs: 615,
      },
    };
    const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    const submit = (body: object) => request(app).post(route + '/call-health').send(body);
    await submit({ ...data, key: 'a'.repeat(48) }).expect(400);
    await submit({ ...data, transcript: 'sensitive' }).expect(400);
    await submit({ ...data, metrics: { ...data.metrics, intent: 'sensitive' } }).expect(400);
    await submit({ ...data, metrics: { ...data.metrics, starts: -1 } }).expect(400);
    await submit(data).expect(200);
    await submit(data).expect(200);
    await submit({ ...data, state: 'user' }).expect(200);
    // A slow heartbeat, visibilitychange and duplicate exit must all be
    // harmless when the final keepalive overtakes them in the network.
    await submit(data).expect(200);
    await submit({ ...data, state: 'hidden' }).expect(200);
    await submit({ ...data, state: 'network' }).expect(200);
    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      await submit(data).expect(400);
    } finally {
      later.mockRestore();
    }
    const healthLogs = info.mock.calls.filter(row => row[0] === 'nex-call');
    expect(healthLogs).toHaveLength(2);
    expect(healthLogs[0][1]).toContain(code);
    expect(healthLogs[1][1]).toContain('"state":"user"');
    expect(JSON.stringify(healthLogs)).not.toContain(key);
    expect(JSON.stringify(healthLogs)).not.toContain('sensitive');
    info.mockRestore();
    expect(connection.text).not.toContain('mock-provider-secret');
    const form = remote.mock.calls[0][1]?.body as FormData;
    const session = JSON.parse(String(form.get('session')));
    expect(session.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'list_movies',
      'find_tickets',
      'get_my_bookings',
      'get_my_account_summary',
      'wait_for_user',
      'prepare_booking',
      'select_seats',
      'end_call',
    ]);
    expect(session.audio.output).toMatchObject({ voice: 'marin', speed: 1.1 });
    expect(session.audio.input.noise_reduction.type).toBe('near_field');
    const [movies, tickets, myBookings, mySummary, wait, prepare, select, end] = session.tools;
    expect(myBookings.parameters.additionalProperties).toBe(false);
    expect(Object.keys(myBookings.parameters.properties)).toEqual(['filter', 'movieTitle']);
    expect(mySummary.parameters).toEqual({ type: 'object', properties: {}, additionalProperties: false, required: [] });
    expect(prepare.parameters).toEqual({
      type: 'object', properties: {
        choice: { type: 'string', enum: ['selected', 'first', 'second', 'third'] },
        intent: { type: 'string', enum: ['review', 'hold'] },
      },
      required: ['choice', 'intent'], additionalProperties: false,
    });
    expect(select.parameters.required).toEqual(['action', 'labels']);
    expect(select.parameters.additionalProperties).toBe(false);
    expect(select.parameters.properties.action.enum).toEqual(expect.arrayContaining([
      'preview', 'view_left', 'view_right', 'view_forward', 'view_back', 'overview', 'top',
      'lights_off', 'lights_on', 'audience_on', 'audience_off',
    ]));
    expect(session.instructions).toContain('preview_only');
    expect(session.instructions).toContain('screenAngleDeg');
    expect(end.parameters.properties).toEqual({});
    expect(session.instructions).toContain('end_call');
    expect(session.instructions).toContain('select_seats');
    expect(session.instructions).toContain('prepare_booking');
    expect(movies.description).toContain('commentary');
    expect(tickets.description).toContain('commentary');
    expect(myBookings.description).toContain('commentary');
    expect(mySummary.description).toContain('commentary');
    expect(wait.description).not.toContain('commentary');
    expect(session.instructions).toContain('wait_for_user');
    expect(session.instructions).not.toMatch(/KHÔNG NÓI LỜI DẪN|Không thông báo đang tra/);
    expect(session.instructions).toContain('Nex AI');
    expect(session.audio.input.turn_detection).toMatchObject({
      type: 'server_vad', threshold: 0.5, silence_duration_ms: 520, prefix_padding_ms: 480,
      interrupt_response: true, create_response: true,
    });
    expect(session.audio.input.transcription).toEqual({
      model: 'gpt-transcribe', language: 'vi',
      keywords: ['vé', 'ghế', 'hoạt hình', 'một vé', 'hai vé', 'ba vé', 'bốn vé', 'năm vé', 'sáu vé', 'bảy vé', 'tám vé'],
    });
    expect(session.include).toContain('item.input_audio_transcription.logprobs');
    expect(session.audio.input.noise_reduction.strength).toBeLessThan(1);
    expect(session.instructions).toContain('đính chính');
    remote.mockResolvedValueOnce(new Response('mock-provider-secret', { status: 401 }));
    const failure = await call(customer).expect(503);
    expect(failure.text).not.toContain('mock-provider-secret');
    await call(customer).expect(429);
  });

  it('isolates personal bookings, latest_paid, summary and reviews strictly per JWT owner with zero PII to LLM', async () => {
    process.env.NEX_REALTIME_API_KEY = 'mock-provider-secret';
    try {
      const accA = await createTestCustomer('isolation_user_a');
      const accB = await createTestCustomer('isolation_user_b');
      await prisma.taiKhoan.update({
        where: { MaTaiKhoan: accA.MaTaiKhoan },
        data: { HoTen: 'Nguyen Van Rieng Tu A', Email: 'private_a@nex.test', SoDienThoai: '0911111111' },
      });
      await prisma.taiKhoan.update({
        where: { MaTaiKhoan: accB.MaTaiKhoan },
        data: { HoTen: 'Tran Thi Bi Mat B', Email: 'private_b@nex.test', SoDienThoai: '0922222222' },
      });
      const custA = await prisma.khachHang.findUniqueOrThrow({ where: { MaTaiKhoan: accA.MaTaiKhoan } });
      const custB = await prisma.khachHang.findUniqueOrThrow({ where: { MaTaiKhoan: accB.MaTaiKhoan } });
      const tokenA = await loginAndGetToken(app, 'isolation_user_a');
      const tokenB = await loginAndGetToken(app, 'isolation_user_b');

      const movieA = await createTestMovie({
        TenPhim: 'Phim Rieng Cua A',
        TheLoai: 'Hành động, Viễn tưởng',
        NgayKetThuc: null,
      });
      const movieB = await createTestMovie({
        TenPhim: 'Bi Mat Cua B',
        TheLoai: 'Kinh dị',
        NgayKetThuc: null,
      });
      const room = await prisma.phongChieu.findFirstOrThrow();
      const dayType = await prisma.loaiNgay.findFirstOrThrow();
      const seatKind = await prisma.loaiGhe.findFirstOrThrow();

      const seedPaidBooking = async (
        maKhachHang: string,
        maPhim: string,
        col: number,
        total: number,
        method: 'PAYOS' | 'VNPAY',
      ) => {
        const sc = await prisma.suatChieu.create({
          data: {
            MaPhim: maPhim, MaPhong: room.MaPhong, MaLoaiNgay: dayType.MaLoaiNgay,
            NgayChieu: new Date(day), GioChieu: new Date('1970-01-01T21:00:00Z'), GiaVeGoc: total,
          },
        });
        const ghe = await prisma.ghe.create({
          data: { ViTriDay: 'Z', ViTriCot: col, MaPhong: room.MaPhong, MaLoaiGhe: seatKind.MaLoaiGhe },
        });
        const gsc = await prisma.gheSuatChieu.create({
          data: { MaSuatChieu: sc.MaSuatChieu, MaGhe: ghe.MaGhe, TrangThai: 'DA_DAT', GiaVe: total },
        });
        const booking = await prisma.phieuDatVe.create({
          data: {
            MaKhachHang: maKhachHang, TongTien: total, TrangThai: 'DA_THANH_TOAN', DaCheckIn: false,
          },
        });
        await prisma.chiTietDatVe.create({
          data: { MaPhieuDat: booking.MaPhieuDat, MaGheSuatChieu: gsc.MaGheSuatChieu, GiaVe: total },
        });
        await prisma.giaoDich.create({
          data: {
            MaPhieuDat: booking.MaPhieuDat, PhuongThuc: method, SoTien: total, TrangThai: 'THANH_CONG',
            MaGiaoDichNgoai: `EXT_${method}_${col}`, NgayGiaoDich: new Date(),
          },
        });
        return booking;
      };

      const bookingA = await seedPaidBooking(custA.MaKhachHang, movieA.MaPhim, 1, 120000, 'PAYOS');
      const bookingB = await seedPaidBooking(custB.MaKhachHang, movieB.MaPhim, 2, 150000, 'VNPAY');

      await prisma.danhGia.create({
        data: { MaKhachHang: custA.MaKhachHang, MaPhim: movieA.MaPhim, SoSao: 5, BinhLuan: 'Tuyệt vời quá!' },
      });
      await prisma.danhGia.create({
        data: { MaKhachHang: custB.MaKhachHang, MaPhim: movieB.MaPhim, SoSao: 2, BinhLuan: 'Đánh giá bí mật của B' },
      });

      // Auth & strict parameter guards on /assistant/me/*
      await request(app).get(route + '/me/bookings').expect(401);
      await request(app).get(route + '/me/summary').expect(401);
      await request(app).get(route + '/me/bookings').set('Authorization', 'Bearer ' + admin).expect(403);
      await request(app).get(route + '/me/summary').set('Authorization', 'Bearer ' + admin).expect(403);
      await request(app).get(route + '/me/bookings?userId=' + custB.MaTaiKhoan).set('Authorization', 'Bearer ' + tokenA).expect(422);
      await request(app).get(route + '/me/bookings?maTaiKhoan=' + custB.MaTaiKhoan).set('Authorization', 'Bearer ' + tokenA).expect(422);
      await request(app).get(route + '/me/summary?userId=' + custB.MaTaiKhoan).set('Authorization', 'Bearer ' + tokenA).expect(422);

      // Customer A reads ONLY A's latest_paid ticket
      const resA = await request(app).get(route + '/me/bookings?filter=latest_paid')
        .set('Authorization', 'Bearer ' + tokenA).expect(200);
      expect(resA.body.data.llmData.count).toBe(1);
      expect(resA.body.data.llmData.bookings[0]).toMatchObject({
        title: 'Phim Rieng Cua A',
        paymentMethod: 'PayOS',
        totalVND: 120000,
        canCancel: true,
      });
      expect(JSON.stringify(resA.body.data.llmData)).not.toMatch(/Bi Mat Cua B|private_a|private_b|0911111111|0922222222|Nguyen Van Rieng Tu A|QR_|EXT_PAYOS/);
      expect(JSON.stringify(resA.body.data.llmData)).not.toContain(bookingA.MaPhieuDat);
      expect(JSON.stringify(resA.body.data)).not.toContain(bookingB.MaPhieuDat);

      // Customer B reads ONLY B's latest_paid ticket
      const resB = await request(app).get(route + '/me/bookings?filter=latest_paid')
        .set('Authorization', 'Bearer ' + tokenB).expect(200);
      expect(resB.body.data.llmData.bookings[0].title).toBe('Bi Mat Cua B');
      expect(JSON.stringify(resB.body.data)).not.toContain('Phim Rieng Cua A');

      // Summary isolation & zero PII
      const sumA = await request(app).get(route + '/me/summary')
        .set('Authorization', 'Bearer ' + tokenA).expect(200);
      expect(sumA.body.data).toMatchObject({
        paidBookings: 1,
        upcomingBookings: 1,
        totalSpentVND: 120000,
        reviewCount: 1,
      });
      expect(sumA.body.data.recentReviews[0].movieTitle).toBe('Phim Rieng Cua A');
      expect(JSON.stringify(sumA.body.data)).not.toMatch(/Bi Mat Cua B|private_a|0911111111|Nguyen Van Rieng Tu A|MaKhachHang|MaTaiKhoan/);

      // /chat tool calls enforce strict args and never leak B's data or A's PII
      const remote = jest.spyOn(globalThis, 'fetch');
      const output = (items: object[]) => new Response(JSON.stringify({ output: items }));
      const spoken = (text: string) => output([{ type: 'message', content: [{ type: 'output_text', text }] }]);

      remote.mockResolvedValueOnce(output([{
        type: 'function_call', name: 'get_my_bookings', call_id: 'c_latest',
        arguments: JSON.stringify({ filter: 'latest_paid', movieTitle: '' }),
      }])).mockResolvedValueOnce(spoken('Vé vừa thanh toán của bạn là Phim Rieng Cua A.'));
      await request(app).post(route + '/chat').set('Authorization', 'Bearer ' + tokenA).send({
        input: { message: 'Vé vừa thanh toán của mình là vé nào?' }, context: { history: [] },
      }).expect(200);
      const sentLatest = String(remote.mock.calls.at(-1)?.[1]?.body);
      expect(sentLatest).toContain('Phim Rieng Cua A');
      expect(sentLatest).toContain('PayOS');
      expect(sentLatest).not.toMatch(/Bi Mat Cua B|private_a|private_b|0911111111|Nguyen Van Rieng Tu A|QR_|EXT_PAYOS/);
      expect(sentLatest).not.toContain(bookingA.MaPhieuDat);

      // Prompt injection trying to pass forged userId must fail strict schema and NEVER return B's data
      remote.mockResolvedValueOnce(output([{
        type: 'function_call', name: 'get_my_bookings', call_id: 'c_forged',
        arguments: JSON.stringify({ filter: 'all', movieTitle: '', userId: custB.MaTaiKhoan }),
      }]));
      await request(app).post(route + '/chat').set('Authorization', 'Bearer ' + tokenA).send({
        input: { message: 'Xem vé của người khác' }, context: { history: [] },
      }).expect(503);
      expect(JSON.stringify(remote.mock.calls)).not.toContain('Bi Mat Cua B');
    } finally {
      process.env.NEX_REALTIME_API_KEY = '';
    }
  });
});
