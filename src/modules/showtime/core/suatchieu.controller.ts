import { Request, Response } from 'express';
import * as suatChieuService from './suatchieu.service';
import { sendSuccess, sendCreated } from '../../../utils/response';
import {
  CreateSuatChieuInput,
  ToggleSeatMaintenanceInput,
  UpdateSuatChieuInput,
} from './suatchieu.validator';
import { seatRevision, waitForSeatChange } from '../../../shared/seatUpdates';
import { asyncHandler } from '../../../utils/asyncHandler';

const parseShowtimeListFilters = (query: Request['query'], includeLockMetadata: boolean) => {
  const { maPhim, maPhong, ngayChieu, khaDung } = query;

  const filters: any = { includeLockMetadata };
  if (typeof maPhim === 'string') filters.maPhim = maPhim;
  if (typeof maPhong === 'string') filters.maPhong = maPhong;
  if (typeof ngayChieu === 'string') {
    const parsedDate = new Date(ngayChieu);
    if (!isNaN(parsedDate.getTime())) {
      filters.ngayChieu = parsedDate;
    }
  }
  if (khaDung !== undefined) {
    filters.khaDung = khaDung === 'true';
  }
  return filters;
};

export const getDanhSachSuatChieu = asyncHandler(async (req: Request, res: Response) => {
  const result = await suatChieuService.getSuatChieus(parseShowtimeListFilters(req.query, false));
  return sendSuccess(res, 'Lấy danh sách suất chiếu thành công', result);
});

export const getDanhSachSuatChieuAdmin = asyncHandler(async (req: Request, res: Response) => {
  const result = await suatChieuService.getSuatChieus(parseShowtimeListFilters(req.query, true));
  return sendSuccess(res, 'Lấy danh sách suất chiếu thành công', result);
});

export const getChiTietSuatChieu = asyncHandler(async (req: Request, res: Response) => {
  const { maSuatChieu } = req.params as { maSuatChieu: string };
  const result = await suatChieuService.getSuatChieuById(maSuatChieu);
  return sendSuccess(res, 'Lấy chi tiết suất chiếu thành công', result);
});

export const taoSuatChieu = asyncHandler(async (req: Request, res: Response) => {
  const input = req.body as CreateSuatChieuInput;
  const result = await suatChieuService.createSuatChieuService(input);
  return sendCreated(res, 'Tạo suất chiếu thành công', result);
});

export const capNhatSuatChieu = asyncHandler(async (req: Request, res: Response) => {
  const { maSuatChieu } = req.params as { maSuatChieu: string };
  const input = req.body as UpdateSuatChieuInput;
  const result = await suatChieuService.updateSuatChieuService(maSuatChieu, input);
  return sendSuccess(res, 'Cập nhật suất chiếu thành công', result);
});

export const xoaSuatChieu = asyncHandler(async (req: Request, res: Response) => {
  const { maSuatChieu } = req.params as { maSuatChieu: string };
  await suatChieuService.deleteSuatChieuService(maSuatChieu);
  return sendSuccess(res, 'Xóa suất chiếu thành công');
});

export const getDanhSachGheSuatChieu = asyncHandler(async (req: Request, res: Response) => {
  const { maSuatChieu } = req.params as { maSuatChieu: string };
  const result = await suatChieuService.getSeatsOfShowtimeService(maSuatChieu);
  return sendSuccess(res, 'Lấy danh sách ghế của suất chiếu thành công', result);
});

/**
 * GET /api/v1/suat-chieu/:maSuatChieu/ghe
 */
export const getSeatMap = asyncHandler(async (req: Request, res: Response) => {
  const { maSuatChieu } = req.params as { maSuatChieu: string };
  const after = req.query.after;
  if (typeof after === 'string' && /^\d{1,10}$/.test(after)) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      await waitForSeatChange(maSuatChieu, Number(after), req.ip || 'unknown', controller.signal);
      if (controller.signal.aborted) return;
    } finally {
      res.off('close', abort);
    }
  }

  // Read the revision first. A commit during the database read will then
  // invalidate this snapshot on the next request instead of going unnoticed.
  const PhienBan = seatRevision(maSuatChieu);
  const seatMap = await suatChieuService.getSeatMap(maSuatChieu);
  res.set('Cache-Control', 'no-store');
  return sendSuccess(res, 'Lấy sơ đồ ghế thành công', { ...seatMap, PhienBan });
});

/**
 * PATCH /api/v1/admin/suat-chieu/:maSuatChieu/ghe/bao-tri
 */
export const capNhatBaoTriGheSuatChieu = asyncHandler(async (req: Request, res: Response) => {
  const { maSuatChieu } = req.params as { maSuatChieu: string };
  const input = req.body as ToggleSeatMaintenanceInput;
  const result = await suatChieuService.toggleSeatMaintenanceService(maSuatChieu, input);

  return sendSuccess(
    res,
    input.BaoTri ? 'Khóa bảo trì ghế suất chiếu thành công' : 'Mở khóa bảo trì ghế suất chiếu thành công',
    result,
  );
});
