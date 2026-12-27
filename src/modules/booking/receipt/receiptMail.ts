import type { SendMailOptions } from 'nodemailer';
import { formatCinemaDateTime } from '../../../utils/showtimeDateTime';
import { money, receiptCode, receiptFilename, type Receipt } from './receipt.service';
import { renderAdmissionQr, renderReceipt } from './receiptPdf';

const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The admission credential belongs only in this private message. A guest can
// forward the separate iCalendar invitation without giving away the ticket.
export async function buildReceiptMail(
  receipt: Receipt, sender: string, recipient: string,
): Promise<SendMailOptions> {
  const title = oneLine(receipt.title);
  const seats = receipt.seats.map(seat => oneLine(seat.label)).join(', ');
  const room = oneLine(receipt.room);
  const when = formatCinemaDateTime(receipt.start);
  const paid = money(receipt.amount);
  const qr = receipt.qr ? await renderAdmissionQr(receipt.qr) : undefined;
  const pdf = await renderReceipt(receipt, qr);
  const cid = `ticket.${receipt.paymentId}@nexcinema.local`;
  const subject = `${qr ? 'Vé xem phim' : 'Biên nhận'} · ${title} · ${when}`;
  const instructions = qr
    ? 'Xuất trình mã QR này cho cả nhóm. Nếu ảnh không hiển thị, hãy mở biên nhận PDF đính kèm. Vui lòng giữ mã riêng tư.'
    : 'Biên nhận PDF đính kèm dùng để đối chiếu thanh toán. Vé này không còn dùng để vào rạp.';
  const text = [
    `NexCinema · ${subject} (giờ Việt Nam)`, `${room} · Ghế ${seats}`,
    `Đã thanh toán ${paid} qua ${receipt.method}`, instructions,
  ].join('\n');
  const html = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>NexCinema · ${escapeHtml(subject)}</title></head>
<body style="margin:0;background:#f5f5f6;color:#171717;font:16px/1.5 Arial,sans-serif">
  <div style="max-width:480px;margin:0 auto;padding:22px 14px">
    <div style="background:white;border:1px solid #e4e4e7;border-radius:18px;overflow:hidden;overflow-wrap:anywhere">
      <div style="padding:18px 24px;background:#18181b;color:white;font-weight:bold;font-size:20px"><span style="color:#ff5265">Nex</span>Cinema</div>
      <div style="padding:22px 24px">
        <div style="font-size:13px;font-weight:bold;letter-spacing:1px;color:#bc1228">ĐÃ THANH TOÁN · #${receiptCode(receipt)}</div>
        <h1 style="margin:8px 0 16px;font-size:25px;line-height:1.3">${escapeHtml(title)}</h1>
        <strong>${when}</strong> <span style="color:#52525b;font-size:14px">(giờ Việt Nam)</span>
        <div>${escapeHtml(room)} · Ghế <strong>${escapeHtml(seats)}</strong></div>
        <div style="margin-top:14px;color:#52525b">${escapeHtml(receipt.method)} · <strong style="color:#171717">${paid}</strong></div>
      </div>
      <div style="text-align:center;padding:16px 24px 24px;border-top:1px dashed #c4c4c8">
        ${qr ? `<img src="cid:${cid}" alt="Mã QR vào rạp cho cả nhóm" width="216" height="216" style="background:#fff;max-width:100%;height:auto;display:block;margin:0 auto">` : ''}
        <p style="margin:6px auto 0;max-width:340px;color:#52525b;font-size:14px">${instructions}</p>
      </div>
    </div>
  </div>
</body></html>`;
  return {
    from: { name: 'NexCinema', address: sender },
    to: recipient,
    messageId: `<${receipt.paymentId}.receipt@${sender.split('@')[1]}>`,
    subject, text, html,
    attachments: [
      ...(qr ? [{ cid, filename: 'NexCinema-QR.png', content: qr, contentType: 'image/png' }] : []),
      { filename: receiptFilename(receipt), content: pdf, contentType: 'application/pdf' },
    ],
  };
}
