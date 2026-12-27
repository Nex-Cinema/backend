import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { formatCinemaDateTime } from '../../../utils/showtimeDateTime';
import { money, receiptCode, type Receipt } from './receipt.service';

const regular = require.resolve('@expo-google-fonts/be-vietnam-pro/400Regular/BeVietnamPro_400Regular.ttf');
const bold = require.resolve('@expo-google-fonts/be-vietnam-pro/700Bold/BeVietnamPro_700Bold.ttf');
const ink = '#171717';
const muted = '#535359';
const red = '#c31021';
const rule = '#dadadd';
const left = 26;
const right = 394;
const width = right - left;
const perPage = 8;

export const renderAdmissionQr = (payload: string) =>
  QRCode.toBuffer(payload, { errorCorrectionLevel: 'M', margin: 4, scale: 10, type: 'png' });

function drawPage(
  doc: PDFKit.PDFDocument, r: Receipt, page: number, pages: number, qr: Buffer | null,
): void {
  doc.addPage({ size: 'A5', margin: 0 });
  const rows = r.seats.slice(page * perPage, (page + 1) * perPage);
  const last = page === pages - 1;
  const line = (y: number) => doc.moveTo(left, y).lineTo(right, y).lineWidth(0.65).stroke(rule);
  const text = (value: string, x: number, y: number, size: number, w: number, strong = false,
    color = ink, align: 'left' | 'right' = 'left', lines = 1) => {
    doc.font(strong ? 'Bold' : 'Regular').fontSize(size).fillColor(color);
    const clean = value.normalize('NFC').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    doc.text(clean, x, y, { width: w, height: doc.currentLineHeight(true) * lines + 0.2, ellipsis: true, align });
  };

  // The perforated N is drawn in the document so it stays sharp in grayscale and at print size.
  doc.save().translate(left, 22);
  doc.roundedRect(0, 0, 29, 25, 4).fill('#d71920');
  doc.circle(0, 12.5, 3).circle(29, 12.5, 3).fill('white');
  doc.path('M7 20 L7 5 L11 5 L18 13 L18 5 L22 5 L22 20 L18 20 L11 12 L11 20 Z').fill('white');
  doc.restore();
  text('NexCinema', left + 36, 24, 16, 125, true);
  text('BIÊN NHẬN THANH TOÁN', 196, 20, 10, 198, true, ink, 'right');
  text(`#${receiptCode(r)}   ·   ${r.channel === 'TAI_QUAY' ? 'Tại quầy' : 'Trực tuyến'}`,
    196, 36, 9, 198, false, muted, 'right');
  line(62);

  const [time, day] = formatCinemaDateTime(r.start).split(' ');
  doc.font('Bold').fontSize(21);
  const titleSize = doc.widthOfString(r.title) > width * 1.85 ? 15 : 21;
  text(r.title, left, 74, titleSize, width, true, ink, 'left', 2);
  text('SUẤT CHIẾU', left, 134, 8, 150, true, muted);
  text('PHÒNG CHIẾU', 191, 134, 8, 137, true, muted);
  text('SỐ KHÁCH', 329, 134, 8, 65, true, muted, 'right');
  text(`${time}  ·  ${day}`, left, 147, 12, 159, true);
  text(r.room, 191, 147, 11, 139, true);
  text(`${r.seats.reduce((sum, s) => sum + s.guests, 0)} người`, 330, 147, 11, 64, true, ink, 'right');

  doc.roundedRect(left, 177, width, 24, 4).fill('#f1f1f2');
  text('Ghế', left + 9, 182, 9, 130, true, muted);
  text('Số chỗ', 167, 182, 9, 75, true, muted, 'right');
  text('Giá vé', 250, 182, 9, 135, true, muted, 'right');
  const rowHeight = Math.min(27, 144 / rows.length);
  rows.forEach((seat, index) => {
    const y = 201 + index * rowHeight;
    const baseline = y + (rowHeight - 13) / 2;
    text(seat.label, left + 9, baseline, 10, 127, true);
    text(String(seat.guests), 167, baseline, 10, 75, false, ink, 'right');
    text(money(seat.amount), 247, baseline, 10, 138, false, ink, 'right');
    line(y + rowHeight);
  });

  if (last) {
    const y = 205 + rows.length * rowHeight;
    text('Tổng đã thanh toán', left, y + 7, 11, 175, true);
    text(money(r.amount), 194, y + 3, 17, 200, true, red, 'right');
    const meta = Math.max(314, y + 36);
    text('Phương thức', left, meta, 9, 130, false, muted);
    text(r.method, 161, meta, 9, 233, true, ink, 'right');
    text('Thanh toán lúc', left, meta + 15, 9, 130, false, muted);
    text(`${formatCinemaDateTime(r.paidAt)}  (GMT+7)`, 161, meta + 15, 9, 233, false, ink, 'right');
    text('Mã giao dịch', left, meta + 30, 9, 110, false, muted);
    text(r.paymentId, 125, meta + 30, 8.5, 269, false, ink, 'right');

    doc.save().dash(3, { space: 3 }).lineWidth(0.8).moveTo(left, 444).lineTo(right, 444).stroke('#aaaaae').restore();
    if (qr) {
      doc.image(qr, right - 116, 449, { width: 116, height: 116 });
      text('VÉ VÀO RẠP', left, 461, 9, 215, true, red);
      text(r.seats.length > perPage ? `${r.seats.length} vé · ${r.room}` : r.seats.map(s => s.label).join(', '),
        left, 479, 15, 244, true, ink, 'left', 2);
      text('Xuất trình mã QR này cho cả nhóm. Vui lòng giữ mã riêng tư.',
        left, 524, 9, 212, false, muted, 'left', 3);
    } else {
      text(r.admission === 'used' ? 'Đã soát vé' : r.admission === 'ended' ? 'Suất chiếu đã kết thúc' : 'Vé không còn hiệu lực',
        left, 477, 15, width, true);
      text('Biên nhận được lưu để đối chiếu thanh toán.', left, 506, 10, width, false, muted);
    }
  } else {
    text('Danh sách ghế tiếp tục ở trang sau.', left, 374, 10, width, false, muted);
    text('Tổng tiền và thông tin vé ở trang cuối.', left, 391, 10, width, false, muted);
  }
  line(567);
  text('Biên nhận này không thay thế hóa đơn GTGT.', left, 574, 8, 295, false, muted);
  text(`${page + 1} / ${pages}`, 326, 574, 8, 68, false, muted, 'right');
}

export async function renderReceipt(receipt: Receipt, image?: Buffer): Promise<Buffer> {
  const qr = receipt.qr ? image ?? await renderAdmissionQr(receipt.qr) : null;
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      autoFirstPage: false,
      info: { Title: `Biên nhận NexCinema #${receiptCode(receipt)}`, Author: 'NexCinema' },
    });
    const chunks: Buffer[] = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.once('error', reject);
    doc.once('end', () => resolve(Buffer.concat(chunks)));
    doc.registerFont('Regular', regular).registerFont('Bold', bold);
    const pages = Math.ceil(receipt.seats.length / perPage);
    for (let i = 0; i < pages; i++) drawPage(doc, receipt, i, pages, qr);
    doc.end();
  });
}
