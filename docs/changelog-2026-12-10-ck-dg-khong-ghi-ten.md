# Changelog 10/12/2026 — Chuyền kiểm / đóng gói không ghi tên công nhân (BE)

Quản lý xưởng chốt 09/12: chuyền kiểm / đóng gói KHÔNG ghi tên công nhân; thủ kho thành phẩm nhập số như đang chạy, số dùng tính
lương chia cho cả tổ. Phần "thủ kho nhập thay, ghi tên công nhân CK / ĐG" (09/12, công tắc theo kho thành phẩm, mặc định tắt) giữ
code và dữ liệu nhưng không cho bật nữa. Phần giao diện ở changelog cùng tên của FE. Không migration, không biến môi trường mới.

## Đổi
- `PATCH /warehouses/:id/stats-entry` với `{ "enabled": true }` → 400 "Chuyền kiểm / đóng gói không ghi tên công nhân (chốt 09/12) -
  không bật nhập thay theo kho thành phẩm". Thứ tự kiểm giữ: kho không có → 404, không phải kho thành phẩm → 400, rồi mới chặn bật.
- `{ "enabled": false }` như cũ: tắt kho đang bật (ghi người, giờ, nhật ký); kho đang tắt thì không đổi gì.
- Logic ghi tên khi kho bật (chọn công nhân, kiểm tổ / kho, "Lần nhập gần đây" có người làm) không đổi, chỉ ngủ yên.

## Kiểm
- tsc (2 lỗi cũ prisma/seed-*), nest build, eslint, prettier; jest `--findRelatedTests warehouses.service.ts` 2 bộ / 16 ca đạt.
- `test/ck-dg-ghi-ten-quyen.e2e-spec.ts` sửa theo luật mới (bật → 400, DB và nhật ký không đổi; tắt kho lỡ bật → 200 + 1 dòng
  nhật ký); các ca test logic ghi tên đặt công tắc thẳng trong DB. Chạy trên DB test: 27/27 đạt. Tích hợp `ck-dg-ghi-ten-so-tong`
  + `chuyen-kiem-dong-goi-qr`: 2 bộ / 11 ca đạt.
- Xem trên app thử (bản sao dữ liệu bản demo): Admin › Quản lý kho không còn công tắc; kho lỡ bật hiện dòng báo + nút Tắt, bấm Tắt
  thì hết; QLSX "Thêm công nhân" chỉ còn tổ Phôi / Hàn / Sơn; 375 px không tràn ngang, console sạch.
