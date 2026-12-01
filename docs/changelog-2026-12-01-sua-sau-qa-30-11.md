# 01/12/2026 - Sửa sau đợt QA toàn hệ thống 30/11 (phía BE)

Nguồn: quản lý trả lời file 8 câu hỏi sau đợt QA giao diện 30/11 (file trả lời chỉ ở máy, không commit). Câu 5 (KCS tự thêm lý do lỗi) đã có từ 28/11; câu 6 (tồn đoạn âm) làm ở buổi kiểm kê đầu kỳ ngày bật tồn
đoạn, không sửa code. Câu 7 (Giám đốc chỉ xem) chỉ đổi FE. Không migration, không đổi schema.

## 1. Màn quét máy cắt / Uốn / Dập: thêm số đoạn dư theo phương án (câu 1)
- Context màn quét (`floor-scan.service.ts`) trả thêm `planSurplus` (>= 0) ở `materials[].segments[]` và
  `materials[].segments[].byOrder[]`, lấy từ tiến độ Phôi (đoạn dư theo phương án đã duyệt, đã nằm trong `maxNow`, không nằm trong
  `required`). Không đổi cách tính `maxNow`, không đổi câu chặn. FE dùng để ghi "theo phương án N".

## 2. Hộp Giám đốc duyệt huỷ lệnh: số đoạn "KCS đạt" là số đạt thật (câu 2, lỗi L-04)
- Trước: dòng "Cắt sắt ... (KCS đạt)" lấy số công nhân đã báo của đợt đã chấm, không trừ đoạn lỗi (vd báo 5, KCS 4 đạt 1 lỗi vẫn ghi 5).
- Nay: `snapshotWip` lưu thêm `cutFailed` (lỗi + KCS ghi thiếu theo cỡ, từ `qc_review_segments` của các đợt cắt thuộc lệnh SKU);
  `impact()` dùng `buildCutImpactRows` (file mới `order-cancellation.util.ts`): "(KCS đạt)" = đã báo - lỗi - thiếu; thêm dòng
  "<cỡ> - lỗi" và "<cỡ> - KCS ghi thiếu"; mỗi dòng có `kind` `OK | PENDING | FAILED`. Đợt đang cắt / chờ KCS giữ số báo.
- Đề nghị đã duyệt trước bản này (snapshot không có `cutFailed`) hiện như cũ, không tính bù. Đợt cắt cũ không gắn lệnh không gán được lỗi.
- Phôi / Hàn / Sơn / vật tư thành phẩm giữ nguyên lần này.

## 3. Sales biết dòng đơn từng bị huỷ lệnh (câu 3)
- `GET /sales-orders` và `GET /sales-orders/:id`: mỗi `items[]` thêm `cancelHistory` = các lần huỷ lệnh ĐÃ DUYỆT của dòng
  `{ requestId, lenhCode, cancelledAt, reason, decisionNote, quantity }`, mới nhất trước, rỗng nếu chưa từng huỷ. Một truy vấn cho cả
  trang (không N+1). Các endpoint trả một dòng (thêm / sửa) trả `cancelHistory: []`.
- Loại thông báo mới `PO_CANCELLED_SALES` gửi vai Sales khi Giám đốc duyệt huỷ (đơn bán không lưu người tạo nên gửi cả nhóm), gồm
  lệnh, SKU, số lượng, lý do KHSX, ghi chú Giám đốc; link tới màn đơn hàng. Chống trùng theo đề nghị huỷ. Kèm realtime `SALES_ORDER`.
- Biết trước: dòng bị huỷ lệnh 2 lần liên tiếp có thể hiện mã PI thay cho số lệnh ở lần đầu (hiếm).

## 4. Xuất sắt trong phôi: tồn các chiều dài khác + câu chặn rõ hơn (câu 4, phần làm ngay; lỗi L-02)
- `GET /production-invoices/:id/steel-issue-plan`: mỗi dòng thêm `otherStock` = tồn kho Phôi (đúng kho xưởng làm lệnh) ở các chiều dài
  KHÁC chiều dài phương án (gồm cả `bestStockLengthMm`), qty > 0, tăng dần; bỏ chiều dài không hợp lệ; rỗng khi vật tư không có phương án.
  Cột "Tồn kho" = 0 khi cây phương án chưa có trong kho là ĐÚNG (không đổi cách tính).
- Câu 400 khi xuất lệch chiều dài: "Phương án cắt đã duyệt dùng cây X mm - kho chưa xuất cây Y mm cho lệnh này. Muốn cắt tạm bằng cây đang
  có thì báo người lập kế hoạch tính lại phương án cho cây đó." Luật chặn GIỮ NGUYÊN: quản lý chọn "xưởng có khi cắt tạm bằng cây đang có,
  phần mềm tính lại phương án trước khi xuất" nhưng chưa chốt ai được quyết - làm sau.

## Kiểm tra
- jest các module đụng (floor, steel-issues, notifications, production-invoices, sales-orders): 60 bộ / 1.836 test đạt; tsc chỉ 2 lỗi cũ
  ở `prisma/seed-*.ts`; eslint sạch các file đổi.
- Thử trên bản sao production (app thử cổng 3003): xem mục nghiệm thu trong báo cáo của Lead.
