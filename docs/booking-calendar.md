# Lời mời xem phim qua email

Một đơn online có thể có nhiều ghế. Sau khi NexCinema xác nhận thanh toán PayOS hoặc VNPay, khách nhận một lời mời cho cả đơn tại địa chỉ trong hồ sơ. Thư ghi tên phim, giờ Việt Nam, thời lượng, phòng và ghế. Mã QR vào rạp chỉ nằm trong ứng dụng.

Khách chọn **Có** (Yes) để nhận lịch. Nếu ứng dụng thư không hiện nút, khách có thể mở `NexCinema.ics`. Thao tác trên lịch chỉ thay đổi lịch cá nhân. Khách vẫn cần yêu cầu hoàn vé trong NexCinema. Khi rạp duyệt hoàn và hủy vé đã gửi thư, hệ thống gửi bản hủy của chính sự kiện đó.

Biên nhận PDF và QR vào rạp được gửi trong một [thư riêng](booking-receipts.md). Khách có thể chia sẻ thư mời lịch mà không chuyển tiếp mã vào rạp.

## Cài đặt

1. Cập nhật schema MySQL trước khi chạy bản backend mới. Lịch sử vé cần cả hai bảng `thu_moi_lich` và `thu_bien_nhan`. Xem [trình tự cập nhật](booking-receipts.md) khi nâng cấp qua cả hai phiên bản.
   - Với cơ sở dữ liệu đã quản lý đầy đủ lịch sử Prisma, kiểm tra `npx prisma migrate status` rồi chạy `npx prisma migrate deploy`.
   - Với bản cục bộ dùng `db push` và đã có schema ngay trước thay đổi này, kiểm tra chênh lệch. Nếu chỉ thiếu bảng mới, áp dụng đúng một lần bằng `npx prisma db execute --schema prisma/schema.prisma --file prisma/migrations/20261226133000_booking_calendar_invites/migration.sql`.
   - Với cơ sở dữ liệu phát triển trống, dùng `npx prisma db push`. Các migration cũ trong kho bắt đầu từ một schema đã tồn tại.
2. Cấu hình biến môi trường **trên backend** bằng thông tin do nhà cung cấp SMTP cấp. Dùng địa chỉ gửi đã xác thực có thể nhận thư trả lời lịch. Ví dụ sau dùng tên miền minh họa.

```dotenv
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=cinema@example.com
SMTP_PASS=
SMTP_FROM="NexCinema <cinema@example.com>"
BOOKING_CALENDAR_EMAIL_ENABLED=true
```

3. Đặt `SMTP_PASS` trong kho bí mật của máy chủ hoặc `.env` riêng. Cổng 587 yêu cầu STARTTLS, cổng 465 dùng `SMTP_SECURE=true`. Địa chỉ `SMTP_FROM` là người tổ chức và phải trùng địa chỉ thực tế mà máy chủ gửi đi. Duy trì địa chỉ này tới khi các suất đã đặt kết thúc để gửi được bản hủy. Với Gmail, xem [hướng dẫn về tài khoản hỗ trợ mật khẩu ứng dụng](https://support.google.com/accounts/answer/185833?hl=vi) và [xác thực tên miền gửi thư](https://support.google.com/a/answer/81126?hl=vi).
4. Chạy `npm run prisma:generate` và `npm run build`, sau đó khởi động lại backend. Tác vụ gửi thư chạy cùng tiến trình máy chủ. Giao diện không cần khóa SMTP hay quyền đọc lịch của khách.

Thiếu thông tin SMTP hoặc đặt `BOOKING_CALENDAR_EMAIL_ENABLED=false` sẽ ngừng tạo và gửi thư mời mới. Bản hủy của một thư đã gửi vẫn được ghi nhận để xử lý khi bật lại. Hệ thống bỏ qua đơn thanh toán mô phỏng, đơn tại quầy, ghế đang giữ, giao dịch thất bại, thanh toán trễ bị từ chối và các đơn đã xác nhận từ trước khi bật tính năng. Khi dùng cổng sandbox, hãy cấu hình hộp thư thử nghiệm hoặc tắt cả hai loại thư qua `BOOKING_CALENDAR_EMAIL_ENABLED=false` và `BOOKING_RECEIPT_EMAIL_ENABLED=false`.

## Kiểm tra và vận hành

- Kiểm tra bằng hai địa chỉ khác nhau cho người gửi và tài khoản khách thử nghiệm. Sau khi thanh toán, mở email bằng tài khoản khách. Kiểm tra giờ, phòng, ghế và phản hồi **Có**. [Cài đặt lời mời của từng người](https://support.google.com/calendar/answer/13159188?hl=vi) quyết định cách Google hiển thị sự kiện. Người gửi mới có thể cần được xác nhận.
- Thư có phần `text/calendar` và tệp `.ics` theo [hướng dẫn của Nodemailer](https://nodemailer.com/message/calendar-events). Lời mời dùng `METHOD:REQUEST`, `RSVP=TRUE` và `SEQUENCE:0`. Khi hủy, `METHOD:CANCEL` giữ nguyên `UID`, người gửi và người nhận, với `SEQUENCE:1`. Đây là [lời mời iCalendar](https://developers.google.com/workspace/calendar/api/concepts/inviting-attendees-to-events). Hệ thống không đọc phản hồi của Google.
- Giao dịch thanh toán ghi một hàng cho mỗi phiếu. Tiến trình kiểm tra mỗi 5 giây, tối đa 5 thư một lượt. Khi SMTP lỗi, lần thử tiếp theo cách lần trước 1, 5, 15 rồi 60 phút. Hàng có `ThuLaiLuc` trống đã dừng xử lý. `DaMoiLuc` và `DaHuyLuc` ghi thời điểm SMTP nhận thư. Nếu tiến trình chết sau khi SMTP nhận thư nhưng trước khi ghi kết quả, lần thử lại dùng cùng mã thư và mã sự kiện.
- Nếu khách đổi email trước khi gửi, thư mời cũ được bỏ qua. Bản hủy luôn về địa chỉ đã nhận lời mời. API vé chỉ trả `LoiMoiLich.UID` và `LoiMoiLich.TrangThai` cho khách sở hữu vé. Tệp tải tay dùng cùng mã và không kèm địa chỉ người nhận.
- Chạy `npm test -- bookingCalendar booking-calendar paymentConfirmation` trên cơ sở dữ liệu MySQL thử nghiệm theo cấu hình `.env.test`. Các bài kiểm tra tạo và xóa dữ liệu mẫu.
