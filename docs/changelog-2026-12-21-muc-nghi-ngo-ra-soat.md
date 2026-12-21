# 21/12/2026 — Các mục "nghi ngờ" trong rà soát 18/12

## Đã kiểm, không phải lỗi thật

- **Sếp duyệt lệnh không gộp mà có từ 2 SKU** (fe-plan-admin N1): không xảy ra được. Mọi đường tạo lệnh không gộp đều cho đúng 1 SKU:
  - `claimSolo`;
  - `skus.service` tạo PI kèm 1 dòng;
  - 152 lệnh nhập bằng script 14/12 (mỗi SKU 1 lệnh);
  - `POST /production-invoices` tạo lệnh rỗng.

  Không có route nào gắn thêm dòng vào lệnh đã có. Bản sao cũng không có lệnh nào như vậy. Không sửa.
- **Phần dư đoạn lúc tính nháp không được giữ** (be-cutting-segments N2): đúng nghiệp vụ 08/12 (chỉ giữ lúc Sếp duyệt). Chỉ cần thử sống khi bật `SEGMENT_STOCK_ENABLED`.

## Đã sửa

### FE: Gửi Sếp theo nhiều nhóm kho bị lỗi giữa chừng (fe-plan-admin N2)

- `LenhSXPage`: lỗi ở nhóm sau thì báo rõ "Đã gửi Sếp: N SKU về kho X. Lỗi ở nhóm kho Y: …". Trước đây chỉ có câu chung "Lỗi gửi Sếp duyệt".
- Nhánh QLSX gửi Sếp đọc PI mới nhất. Trước đây dùng bản chụp lúc mở hộp, nên bấm gửi lại sẽ gửi lại nhóm đã gửi, BE trả 409 "không còn SKU nào đang chờ QLSX" và dừng trước nhóm còn lại. Nhánh KHSX vốn đã đọc PI mới nhất.

### BE: Xuất đan cho SKU vừa huỷ (be-steel-stock N1)

- Lỗi cũ: phiếu XK dòng mảnh đan / vật tư kèm chỉ kiểm "SKU đã huỷ" lúc chuẩn bị (ngoài transaction).
- `IssueSlipsService.confirm`: trong transaction, khoá dòng lệnh SX (`production_orders FOR UPDATE`, đúng dòng mà lượt duyệt huỷ khoá) rồi đọc lại trạng thái lệnh và `cancelledAt` của SKU. Huỷ rồi thì 409, không ghi gì.

### BE: Đổi xưởng kéo đoạn của lệnh khác (be-cutting-segments N1, chỉ khi bật tồn đoạn)

- Lỗi cũ: `transferOrderHoldings` kẹp phần chuyển theo tồn ô, không trừ phần các lệnh khác đang giữ cùng ô.
- Giờ lệnh đổi xưởng chỉ mang đi `min(còn giữ, tồn ô − Σ phần lệnh khác đang giữ)`, phần thiếu thì nhả. "Lệnh khác" gồm cả phần giữ cho phương án tính trước (`productionInvoiceId` NULL), có nhánh riêng vì Prisma `not` làm rơi NULL.

### BE: So cỡ cây bỏ sót phương án neo PI (be-cutting-segments N3)

- Lỗi cũ: `findConflictingStockLengthReason` với phương án neo lệnh SX dùng `NOT { productionOrderId: X }`, làm rơi phương án neo PI (`productionOrderId` NULL).
- Giờ viết rõ `OR [productionOrderId NULL, productionOrderId ≠ X]`.
