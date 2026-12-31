# 31/12/2026 - Xuất hàng khi một dòng đơn tách nhiều lệnh

## Lỗi

- Dòng đơn 100 bộ tách 60 + 40: xuất hết 60 thì 40 bộ sau báo "chỉ còn 0 bộ", dù đã đóng gói đủ. Xếp cả hai lệnh vào một booking cũng bị chặn.
- Nguyên nhân: số đã đóng gói đếm theo từng lệnh, số đã xuất lại đếm theo cả dòng đơn.

## Đã sửa

- Hàng sẵn của một lệnh = đã đóng gói − đã xuất qua booking của chính lệnh đó. Màn hình và bước xác nhận xuất dùng chung một cách tính (`booking-ready.util.ts`).
- Dòng đơn từng xuất ngoài booking (nút "Xuất giao" cũ): số đó không ghi của lệnh nào nên trừ vào lệnh tạo trước, hết mới sang lệnh sau. Tổng xuất không vượt tổng đã đóng gói.
- Câu báo khi bị chặn ghi thêm số lệnh, vì một booking có thể có hai dòng cùng mã hàng.
- Màn xếp hàng của Sales, màn xuất hàng của kho, tin nhắc thiếu hàng và hướng dẫn trong app ghi rõ số nào của lệnh, số nào của cả đơn.
- Dòng đơn chỉ có một lệnh: kết quả như cũ.

## Chưa đổi

- Sales vẫn xếp được cho một lệnh nhiều hơn số bộ của lệnh đó, miễn không vượt số còn lại của dòng đơn. Phần vượt không xuất được cho tới khi sửa booking.
- Booking xếp trước khi dòng đơn bị tách vẫn giữ toàn bộ số ở lệnh gốc, phải sửa lại booking.

## Deploy

- Không có migration, không có biến môi trường mới. API không đổi trường nào.
