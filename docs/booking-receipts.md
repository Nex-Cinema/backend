# Vé QR và biên nhận thanh toán

Khi khách thanh toán online thành công qua PayOS hoặc VNPay, NexCinema gửi hai thư riêng đến email tài khoản.

- **Vé xem phim** chứa QR ngay trong thư và một bản PDF khổ A5. Khách có thể mở PDF khi ứng dụng email chặn hình ảnh. Cả nhóm dùng chung mã. Giữ riêng tư cả thư và tệp PDF.
- **Lời mời lịch** chứa tệp `.ics`. [Nodemailer khuyến nghị giữ cấu trúc thư lịch đơn giản](https://nodemailer.com/message/calendar-events) để ứng dụng email nhận diện đúng nút phản hồi. Thư này không chứa mã QR hoặc mã đặt vé.

Biên nhận ghi phim, giờ Việt Nam, phòng, từng ghế, số khách, giá tại thời điểm đặt, tổng đã thu, phương thức, thời điểm thanh toán và mã giao dịch. Một ghế đôi là một dòng với hai chỗ. Biên nhận không thay thế hóa đơn GTGT.

## Khách hàng và quản trị viên

- Khách có thể **Tải biên nhận** ở trang xác nhận và trong **Vé của tôi**. Đơn cũ đủ điều kiện vẫn tải được ngay cả khi SMTP tắt. Sau khi soát vé hoặc suất đã kết thúc, bản tải mới giữ thông tin thanh toán và bỏ QR.
- Tại quầy, sau khi thu tiền mặt hoặc nhận xác nhận PayOS, admin chọn **In biên nhận** hoặc **Tải PDF**. Trong hộp thoại in, chọn giấy 80 mm, lề nhỏ và tắt đầu trang, chân trang của trình duyệt. Mục **Giao dịch** cho phép in lại đơn tại quầy đã thanh toán.
- Hệ thống không gửi email cho khách vãng lai tại quầy và không phát biên nhận thanh toán cho đơn giả lập, đang giữ ghế, thanh toán lỗi, chờ hoàn tiền hoặc đã hủy. Đơn đã hoàn không thể soát vé bằng mã trong bản PDF cũ.

## Cài đặt và nâng cấp

Chạy `npm ci` trong backend. Phông Be Vietnam Pro được nhúng vào PDF từ gói npm. Máy chủ không cần trình duyệt hoặc tải phông qua mạng khi xuất biên nhận.

Nâng cấp schema trước khi chạy phiên bản mới, kể cả khi đã tắt SMTP.

- Với dự án đã quản lý đầy đủ lịch sử migration, kiểm tra `npx prisma migrate status` rồi chạy `npx prisma migrate deploy`.
- Với cơ sở dữ liệu cục bộ được dựng bằng `db push`, kiểm tra chênh lệch bằng `npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script`. Nếu chỉ thiếu các bảng gửi thư, chạy đúng lệnh của từng bảng bị thiếu. Không chạy lại bảng đã tồn tại.
- Với cơ sở dữ liệu phát triển mới, trống, dùng `npx prisma db push`. Các migration lịch sử trong kho bắt đầu từ schema đã có sẵn.

```bash
# Bảng thu_moi_lich
npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261226133000_booking_calendar_invites/migration.sql
# Bảng thu_bien_nhan
npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261226234500_booking_receipt_mail/migration.sql
```

Chạy `npm run prisma:generate`, `npm run build` và khởi động lại backend. Cài đặt [SMTP](booking-calendar.md) chỉ nằm trên máy chủ. Hai cờ sau mặc định bật khi có cấu hình hợp lệ. Đặt cả hai thành `false` trên môi trường thử nghiệm nếu không dùng hộp thư cục bộ.

```dotenv
BOOKING_RECEIPT_EMAIL_ENABLED=true
BOOKING_CALENDAR_EMAIL_ENABLED=true
```

Mỗi hàng `thu_bien_nhan` thuộc một đơn vừa được xác nhận. Không gửi bù cho các đơn đã thanh toán trước khi cài đặt. Tác vụ nền chạy mỗi 5 giây với mã thư ổn định và lịch thử lại độc lập sau 1, 5, 15, 60 phút. Máy chủ kiểm tra lại hiệu lực đơn, trạng thái giao dịch và email trước khi gửi. Nếu khách đổi địa chỉ, hệ thống bỏ thư chưa gửi. `DaGuiLuc` là thời điểm SMTP chấp nhận thư. Máy chủ không lưu tệp PDF hay ảnh QR vào ổ đĩa.

## API

Các API yêu cầu đăng nhập và trả `Cache-Control: private, no-store`.

| Phương thức và đường dẫn | Phạm vi | Kết quả |
|---|---|---|
| `GET /api/v1/lich-su-giao-dich/:maPhieuDat/bien-nhan` | Khách sở hữu đơn | PDF |
| `GET /api/v1/admin/ban-ve-tai-quay/:maPhieuDat/bien-nhan` | Admin, đơn tại quầy | PDF |
| `GET /api/v1/admin/ban-ve-tai-quay/:maPhieuDat/bien-nhan?format=print` | Admin, đơn tại quầy | Dữ liệu in gồm mã soát vé còn hiệu lực |

Trường `TrangThaiGuiBienNhan` trên lịch sử và chi tiết vé có giá trị `CHO_GUI`, `DA_GUI`, `KHONG_GUI` hoặc `null` nếu không có yêu cầu gửi thư. Giữ mã vé và nội dung phản hồi riêng tư. Không đưa chúng vào nhật ký, lịch hoặc URL công khai.

Chạy `npm test -- bookingReceipt paymentConfirmation counterSale bookingCalendar` với cơ sở dữ liệu thử nghiệm riêng. Các bài kiểm tra xóa dữ liệu mẫu giữa các lần chạy.
