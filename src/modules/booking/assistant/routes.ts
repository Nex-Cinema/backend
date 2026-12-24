import { raw, Router, type ErrorRequestHandler, type RequestHandler } from 'express';
import { Role } from '@prisma/client';
import { z } from 'zod';
import { authMiddleware } from '../../../middlewares/auth.middleware';
import { requireRoles } from '../../../middlewares/role.middleware';
import { validate } from '../../../middlewares/validate.middleware';
import { asyncHandler } from '../../../utils/asyncHandler';
import { sendError, sendSuccess } from '../../../utils/response';
import { planSchema, type PlanInput } from './contract';
import { planVisit } from './planner';
import { localReady, transcribe, narrate } from './inference';
import { chat, chatSchema } from './chat';
import { cinemaGuide } from './conversation';
import { privatePreview, requirePreview } from './preview';
import { reportHealth } from './health';
import { createCall, realtimeEnabled } from './realtime';

const router = Router();

// Bounded process-local limiter. Production installations with multiple replicas
// should also set a shared quota on the ingress, especially for billed sessions.
const limit = (max: number): RequestHandler => {
  const entries = new Map<string, { count: number; until: number }>();
  return (req, res, next) => {
    const key = req.user?.maTaiKhoan || req.ip || 'unknown';
    const now = Date.now();
    let entry = entries.get(key);
    if (!entry || now >= entry.until) {
      if (entries.size >= 4096) {
        for (const [id, item] of entries) if (item.until <= now) entries.delete(id);
      }
      entry = { count: 0, until: now + 60_000 };
      if (entries.size < 4096 || entries.has(key)) entries.set(key, entry);
      else entry.count = max;
    }
    if (++entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.until - now) / 1000)));
      sendError(res, 'Bạn chờ một chút rồi thử lại nhé.', 429);
      return;
    }
    next();
  };
};

router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.get('/capabilities', limit(60), asyncHandler(async (_req, res) =>
  sendSuccess(res, 'Tùy chọn trợ lý', {
    local: await localReady(), realtime: realtimeEnabled(),
    ...(privatePreview(_req) && realtimeEnabled() && { privateVoice: true }),
  })));

router.get('/movies', limit(30), asyncHandler(async (req, res) => {
  const day = req.query.day;
  if (day !== 'today' && day !== 'tomorrow' && day !== 'upcoming') return sendError(res, 'Ngày chiếu chưa hợp lệ.', 422);
  return sendSuccess(res, 'Phim tại rạp', await cinemaGuide(day));
}));

router.post('/plan', limit(45), validate(planSchema), asyncHandler(async (req, res) => {
  const input: PlanInput = req.body;
  const plan = await planVisit(input);
  const audio = input.narrate && plan.message ? await narrate(plan.message) : undefined;
  return sendSuccess(res, 'Gợi ý đặt vé', { ...plan, audio });
}));

router.post('/listen', limit(18), raw({ type: 'application/octet-stream', limit: 640000, inflate: false }),
  asyncHandler(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length < 6400 || req.body.length % 2) {
      return sendError(res, 'Đoạn ghi âm chưa hợp lệ.', 422);
    }
    return sendSuccess(res, 'Nhận dạng tiếng Việt', { text: await transcribe(req.body) });
  }));

const discuss = [validate(chatSchema), asyncHandler(async (req, res) => {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const response = await chat(req.body, controller.signal);
  return sendSuccess(res, 'Nex AI', response);
})];
router.post('/chat', authMiddleware, requireRoles(Role.CUSTOMER), limit(18), ...discuss);
router.post('/preview-chat', requirePreview, limit(18), ...discuss);

const startCall = [
  validate(z.object({ sdp: z.string().min(40).max(64_000).startsWith('v=0').includes('m=audio') }).strict()),
  asyncHandler(async (req, res) => sendSuccess(res, 'Kết nối giọng nói', await createCall(req.body.sdp))),
];
router.post('/realtime', authMiddleware, requireRoles(Role.CUSTOMER), limit(3), ...startCall);
router.post('/preview-call', requirePreview, limit(3), ...startCall);

// A capability is issued only by a successful authenticated call. It can
// write counters for that one call, never read them or open another session.
router.post('/call-health', limit(60), (req, res) => {
  if (!reportHealth(req.body)) return sendError(res, 'Báo cáo không hợp lệ.', 400);
  return sendSuccess(res, 'Đã nhận');
});

// Express raw parser errors can include details of the input. Keep them local
// and return a short predictable error instead of handing them to the logger.
const audioError: ErrorRequestHandler = (error, req, res, next) => {
  if (req.path === '/listen' && [400, 413, 415].includes(error?.status)) {
    sendError(res, 'Đoạn ghi âm chưa hợp lệ hoặc quá dài.', error.status);
    return;
  }
  next(error);
};
router.use(audioError);

export default router;
