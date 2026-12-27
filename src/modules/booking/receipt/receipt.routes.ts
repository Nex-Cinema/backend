import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler';
import { sendSuccess } from '../../../utils/response';
import { NotFoundError } from '../../../utils/errors';
import { validate } from '../../../middlewares/validate.middleware';
import { maPhieuDatParamSchema } from '../history/lichsu.validator';
import { loadReceipt, receiptFilename, type ReceiptScope } from './receipt.service';
import { renderReceipt } from './receiptPdf';

// Both routers inherit the existing CUSTOMER / ADMIN guards before this handler.
function download(scopeFor: (req: Request) => ReceiptScope) {
  return asyncHandler(async (req: Request, res: Response) => {
    const scope = scopeFor(req);
    res.set('Cache-Control', 'private, no-store');
    const receipt = await loadReceipt(req.params.maPhieuDat as string, scope);
    if (!receipt || receipt === 'defer') {
      throw new NotFoundError('Không có biên nhận hợp lệ cho vé này.');
    }
    if (scope.kind === 'counter' && req.query.format === 'print') {
      return sendSuccess(res, 'Biên nhận tại quầy', receipt);
    }
    const pdf = await renderReceipt(receipt);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${receiptFilename(receipt)}"`,
      'X-Content-Type-Options': 'nosniff',
    });
    return res.status(200).send(pdf);
  });
}

export const downloadCustomerReceipt = download(req => ({ kind: 'customer', accountId: req.user!.maTaiKhoan }));
export const counterReceiptRouter = Router();
counterReceiptRouter.get('/:maPhieuDat/bien-nhan',
  validate(maPhieuDatParamSchema, 'params'),
  download(() => ({ kind: 'counter' })),
);
