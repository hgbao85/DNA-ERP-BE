# 31/12/2026 - Kết thúc lệnh gia công ngoài chen lúc xuất sắt làm sai tồn

## Lỗi

- KHSX bấm Kết thúc lệnh ở xưởng gia công ngoài đúng lúc thủ kho xác nhận phiếu xuất sắt: tồn 10 thành -4, cả hai bên đều báo thành công.
- Cùng nguyên nhân: kho còn sắt của lệnh khác thì tồn không âm nhưng trừ lố sang phần của lệnh đó.
- Nguyên nhân: bước Kết thúc đọc số còn giữ và số tồn mà không khoá trước, nên trừ theo số đã cũ.

## Đã sửa

- Bước Kết thúc khoá lệnh, đọc lại số còn giữ, khoá từng ô tồn rồi mới đọc tồn và trừ (`outsource-batches.service.ts`).
- Phiếu xuất sắt đang ghi thì Kết thúc chờ xong. Kết thúc chạy trước thì phiếu tới sau bị báo lệnh không còn giữ đủ sắt.
- Lệnh vừa được đổi về xưởng khác thì Kết thúc bị chặn, không trừ sắt ở kho xưởng cũ nữa.
- Lệnh giữ hai chiều dài của cùng loại sắt mà hàng đang về: không còn chờ chéo nhau rồi báo lỗi hệ thống.
- Không có ai bấm chen: kết quả như cũ. Không đổi màn hình, không đổi API.

## Deploy

- Không có migration, không có biến môi trường mới.
