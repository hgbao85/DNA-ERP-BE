# 22/12/2026 - 7 quy định Quản lý chốt sau đợt rà soát 18/12

Quản lý trả lời "Đồng ý" cả 7 câu ngày 21/12/2026. Có 2 migration, không đổi dữ liệu: `20261222090000_lsx_dung_lai_khi_lam_lai` (đổi chỉ mục) và `20261222150000_phieu_chuyen_kho_thanh_pham` (thêm 3 cột, 2 giá trị enum, nới ràng buộc loại dịch chuyển ô).

| Câu | Quy định | Chỗ sửa |
|---|---|---|
| 1 | Làm lại SKU đã huỷ thì dòng mới giữ đúng số LSX cũ, kể cả số đã dùng. Lệnh đã huỷ hiện thêm "(đã huỷ)" trên màn hình khi số đó có dòng sống dùng lại. | `order-cancellation.service.ts`, `production-invoices.service.ts` (`assertLsxNotTaken`), `lenh-codes.service.ts`, `schema.prisma` |
| 2 | KCS chuyền kiểm ghi lỗi nhiều lần được, nhưng tổng đã ghi + lần này vượt số mảnh chờ nhập đạt thì phải xác nhận (`confirmOver`), không thì 409. Một lần ghi vượt số chờ vẫn bị chặn 400. | `kcs-ck-defects.service.ts` |
| 3 | Đoạn cắt bù được giao tiếp cho Hàn. Phiếu giao đoạn vốn chỉ chặn theo tồn kho Phôi nên không phải sửa. | - |
| 4 | Hàng đóng gói của SKU huỷ chuyển được sang dòng tạm dừng / chưa Bắt đầu, không chuyển sang dòng đã Kết thúc. Khác kho Thành phẩm thì phần mềm lập phiếu chuyển kho (xem dưới). | `cancelled-goods.service.ts`, `packed-transfer.service.ts` |
| 5 | Lệnh xưởng gia công ngoài (Phú Tài) không hiện ở tổ Hàn và không báo Hàn được. Tổ Sơn vẫn thấy. | `floor-stage.service.ts`, `production-batches.service.ts` |
| 6 | QLSX gắn xưởng chỉ mở chặn giao nhận cho lệnh xưởng mình; Admin và QLSX không gắn xưởng mở được mọi lệnh. Bảng theo dõi trả thêm `canOverride`. | `stage-handover.service.ts` |
| 7 | "Huỷ sửa lại" chỉ huỷ bản sửa của phần mình (định mức mảnh hoặc chi tiết), phần kia giữ nguyên. Admin huỷ cả mã. | `skus.service.ts`, `bom-revisions.service.ts` |

## Ràng buộc số LSX

Trước: `lsxCode` duy nhất trên mọi dòng. Nay: duy nhất trong các dòng chưa huỷ (`production_invoice_items_lsxCode_live_key`, WHERE "cancelledAt" IS NULL). Số của dòng đã huỷ chỉ dòng làm lại của đúng dòng đơn hàng đó dùng lại được.

## Phiếu chuyển hàng đã đóng gói giữa 2 kho Thành phẩm

- KHSX chuyển sang dòng ở kho khác: tạo `CancelledGoodsTransfer` có `slipCode` (CK-<kho giao>-NNN, chung dãy số với phiếu chuyển kho thường), `sentQty`, trạng thái PENDING. Kho giao trừ ngay, kể cả tồn theo ô; dòng nhận chưa cộng.
- Thủ kho nhận xác nhận (`POST packed-transfers/:id/receive`): bắt buộc ảnh phiếu đã ký, nhận thiếu phải có lý do. Lúc này mới tạo `PackagingRecord` cho dòng nhận; phần thiếu về lại kho giao. Nhận 0 = huỷ phiếu.
- KHSX huỷ được khi phiếu còn chờ (`POST packed-transfers/:id/cancel`); số phiếu không cấp lại.
- Hàng đang chuyển giữ chỗ ở dòng nhận: chuyển thêm và đóng gói thêm đều trừ phần này.
- Gán tồn đầu kỳ / hàng "chưa rõ PO" vào dòng nhận cũng trừ phần đang chuyển tới.
- Bật CK_DG_QR: bộ nhận từ SKU đã huỷ (`transferId`) không so với "số bộ đã qua KCS chuyền kiểm" của lệnh nhận. Trước đây lệnh nhận bị chặn đóng đúng số bộ cuối bằng số đã nhận (có từ 26/11 với chuyển cùng kho).
- Dòng nhận bị huỷ trong lúc chờ: vẫn nhận được, hàng thành hàng của SKU đã huỷ ở kho đó.

## Giới hạn

- Phiếu này chỉ dùng cho hàng đóng gói của SKU đã huỷ, chưa dùng cho hàng của lệnh đang chạy.
- Phần nhận thiếu tính về "chưa cất ô" của kho giao, thủ kho giao tự cất lại.
