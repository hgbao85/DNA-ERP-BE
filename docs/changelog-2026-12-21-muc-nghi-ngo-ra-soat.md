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

## Bổ sung tối 21/12: N2 + N3 (ghi chú rà soát kho sắt / phiếu xuất)

- **N2 — `StockReservationsService.drainPoolBestEffort`:** sau khi khoá từng dòng giữ chỗ giờ đọc thêm `status` như `drainPool`; dòng vừa bị nhả (lượt tính lại / huỷ lệnh chen giữa) coi như còn 0, không cộng `consumedQty` vào. Chỉ ảnh hưởng sổ phụ giữ chỗ, tồn thật không đổi.
- **N3 — lập phiếu XK có nhiều dòng cùng (kho, vật tư):** kiểm tồn lúc lập của dòng đóng gói / phụ kiện giờ trừ phần cùng (kho, vật tư) đã nằm ở dòng trên của chính phiếu (cách dòng sắt vẫn làm). Trước đây mỗi dòng kiểm riêng nên lập được phiếu tổng vượt tồn, đến lúc xác nhận mới 409 cả phiếu. Câu báo ghi rõ "đã có N ở dòng trên của phiếu này". Trần định mức thì đã cộng dồn từ trước (`assertSlipQuotasInTx`).
- Test: thêm 1 ca `drainPoolBestEffort` (dòng RELEASED bị bỏ qua), 1 ca lập phiếu 3 dòng đóng gói, 1 ca `AccessoryIssuesService.assertStockForSlip`. Đã thử sống trên bản sao: N3 - VTK-352 khả dụng 1, phiếu 2 dòng 1+1 báo 409 "đã có 1 ở dòng trên", 1 dòng thì lập được; N2 - nhả giữ chỗ 139 đúng lúc xác nhận phiếu đóng gói: xác nhận chờ khoá ~6,8s, xuất xong, dòng đã nhả giữ consumedQty 0 (đối chứng không chen giữa thì rút 1).
