# Changelog 18/12/2026 — Thống kê báo "Sơn xong" pallet thay công nhân (BE)

Lỗi mức Cao (C1) tìm ra khi rà soát toàn bộ ngày 18/12. Đã thử sống trên bản sao dữ liệu với tài khoản thống kê thật. Phần FE xem
changelog FE cùng ngày. Không có migration, không có biến môi trường mới.

## Lỗi — Mảnh có đan ở tổ Sơn không báo được bằng đường nào

**Triệu chứng:** khi bật pallet Sơn (`PALLET_SON_ENABLED`), mảnh có đan đứng ở 0 tại tổ Sơn. Pallet không bao giờ thành "Sơn xong", nên
xuất đan và chuyền kiểm của SKU có đan bị kẹt theo.
- Công nhân quét tem pallet bấm "Sơn xong" → 403 "Xưởng … đã chuyển sang thống kê nhập sản lượng".
- Người thống kê nhập thay ở điểm sơn → 400 "Mảnh có đan báo Sơn bằng cách quét tem pallet…".

**Nguyên nhân:**
- Migration `20261209100100_thong_ke_moi_xuong` bật thống kê nhập ở mọi xưởng, và `workshops.service.ts` cấm tắt lại.
- Hai đường pallet (`paintPallet`, `paintPalletDirect`) chặn công nhân khi xưởng bật thống kê.
- Đường nhập thay chặn mảnh có đan (`assertNotPalletPiece`, chốt 25/11: mảnh có đan chỉ báo qua pallet).
- Hai luật đúng riêng lẻ nhưng gộp lại thì không còn đường nào.

**Sửa:** giữ cả hai luật, thêm đường cho người thống kê báo pallet thay công nhân.
- `GET /floor/entry/workstations/:id/pallets?productionOrderId=&pieceId=`: danh sách pallet Chờ sơn của đúng lệnh + mảnh, ở kho Sơn thuộc
  xưởng của điểm sơn. Công tắc pallet tắt thì trả `[]`.
- `POST /floor/entry/workstations/:id/pallets/:palletId/paint` (Idempotency-Key bắt buộc), thân `{ workerId, qty?, shortReason? }`:
  - Kiểm như nhập thay ở điểm sơn: quyền tổ Sơn (`statsStages` hoặc Admin), phạm vi xưởng, công tắc thống kê xưởng, công nhân đúng tổ +
    xưởng, gửi lại cùng khoá trả kết quả cũ.
  - Ghi như đường công nhân (`FloorScanService.paintPalletForStats`): kiểm pallet, kiểm lệnh báo Sơn được, ghi đợt Sơn và đánh dấu pallet
    trong cùng transaction, báo thiếu thì gửi tin.
  - Người nhập = người thống kê, người làm = công nhân (`paintedWorkerId`), số vào đợt cả tổ.
  - Pallet ở kho Sơn của xưởng khác → 409.
- `pallets.service.ts`: tên "người sơn" trên tab Pallet của thủ kho Sơn lấy người làm (`paintedWorkerId`) trước, rồi mới tới người nhập.
  Pallet công nhân tự báo trước đây vẫn hiện như cũ.

**Test:** 4 test mới trong `floor-scan.thong-ke.qa.spec.ts`, cập nhật danh sách route ở `floor-entry.controller.spec.ts`. Toàn bộ test BE qua.

**Thử sống** (bản sao, tài khoản thống kê thật):
- "Sơn xong" và "Báo thiếu" ghi đúng; lý do có dấu lưu đúng.
- Gửi lại cùng khoá không cộng lần 2; báo lần 2 bị 409.
- Bị chặn đúng: báo vượt trần, pallet xưởng khác, tài khoản xưởng khác, tài khoản không có quyền, thiếu công nhân, thiếu khoá.
- Công nhân tự báo vẫn bị 403.
