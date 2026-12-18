# Changelog 18/12/2026 — Sửa 2 lỗi mức Vừa sau đợt chạy thử E2E 17/12 (BE)

Đợt chạy thử E2E toàn hệ thống trên giao diện 17/12 (2 luồng song song trên bản sao dữ liệu bản thử) tìm ra 2 lỗi mức Vừa. Cả 2 có test
tái hiện chạy đỏ trước khi sửa; lỗi 2 có thêm review độc lập và test tích hợp trên DB thật. Phần FE xem changelog FE cùng ngày.
Không migration, không biến môi trường mới.

## Lỗi 2 — Tạm dừng 1 SKU của lệnh gộp mà xưởng vẫn ghi được cho SKU đó

**Triệu chứng:** QLSX tạm dừng riêng 1 SKU của lệnh gộp (SKU khác còn chạy). Màn *Nhập sản lượng* báo "chưa nhập được" nhưng bấm Lưu
vẫn lưu; báo mảnh, xuất vật tư, chuyền kiểm, đóng gói cho SKU đó cũng làm được.

**Nguyên nhân:** mọi cổng ở `src/common/utils/floor-gate.util.ts` chỉ xét cấp lệnh: còn 1 SKU đang chạy là cho qua. Lý do ghi trong code
("Phôi cắt chung cả lệnh, không tách được theo SKU") đã cũ — mỗi đợt cắt gắn đúng 1 SKU từ 21/09/2026 (`CutBundle.productionOrderId`).

**Luật (người dùng chốt 18/12):**
- Việc ghi MỚI gắn 1 SKU chỉ làm được khi chính SKU đó đang chạy (`floorStage = ACTIVE`). Chưa Bắt đầu / Tạm dừng / đã Kết thúc → 409,
  kể cả khi SKU khác cùng lệnh đang chạy. Cổng cấp lệnh giữ nguyên (lệnh không còn SKU nào chạy → chặn mọi thứ như cũ).
- Nguyên tắc: chặn việc MỚI, cho HOÀN TẤT việc đã phát sinh trước khi dừng.
  - Bị chặn: báo sản lượng (cắt, công đoạn sau cắt, mảnh Hàn / Sơn / gỗ), lập phiếu xuất vật tư mới (Hàn, Sơn, phụ kiện, bao bì, theo định
    mức), xuất đan, chuyền kiểm, đóng gói (cả quét QR), lắp ráp; nhập bù sản lượng của người thống kê (QLSX bấm "Tiếp tục" tạm rồi nhập).
  - Vẫn làm được: KCS chấm / gửi KCS phần đã báo (kể cả "báo cắt xong" của đợt đã cắt), KCS ghi lỗi chuyền kiểm, ký nhận phiếu vật tư đã
    xuất, xác nhận phiếu xuất gộp đã lập trước khi dừng, nhập đan về, Phú Tài nhập khung, trả / nhận lại vật tư, xuất / nhận sắt theo lệnh,
    công thức chân nhôm theo lệnh. SKU đã huỷ được "cắt tiếp" vẫn cắt như cũ.
- Câu 409 (dùng mã SKU và số LSX, không lộ id):
  - `SKU <mã> của lệnh <LSX> đang tạm dừng - QLSX bấm "Tiếp tục" rồi mới làm được.`
  - `SKU <mã> của lệnh <LSX> chưa được QLSX bấm "Bắt đầu" - chưa làm được.`
  - `SKU <mã> của lệnh <LSX> đã "Kết thúc" - không ghi thêm được.`

**Sửa:**
- `floor-gate.util.ts`:
  - `assertItemPiHasActiveFloor`, `assertOrderPiHasActiveFloor`, `assertItemPiHasActiveFloorLocked` mặc định kiểm thêm chính SKU; tuỳ chọn
    `{ skuGate: false }` cho chỗ gọi thuộc diện miễn.
  - Hàm mới `assertOrderSkuRunning`, `assertOrderSkuRunningLocked`, `assertItemSkuRunning`; `assertPiHasActiveFloorLocked` thêm
    `{ skuOrderId }`.
  - Bản có khoá đọc trạng thái SKU trên chính dòng vừa `FOR UPDATE` (QLSX bấm Tạm dừng đúng lúc không lọt lần ghi).
  - Đường bình thường chỉ đọc `floorStage`; khi bị chặn mới đọc mã SKU / số LSX để ghép câu.
- Chỗ gọi: `steel-issues` (báo cắt — khoá dòng SKU SAU khi khoá các đợt cắt để không thành vòng khoá với "huỷ lần báo cắt" và "báo công
  đoạn"; công đoạn chi tiết), `production-batches`, `material-issues`, `material-yield-issues`, `accessory-issues`, `packaging-issues`,
  `weaving-issues`, `issue-slips` (xác nhận phiếu gộp truyền miễn), `production-batches/outsource-batches` (nhập khung — miễn),
  `qc-reviews` (miễn), `ck-dg-qr` (chuyền kiểm / đóng gói), `production-invoices` (chuyền kiểm, đóng gói nhập tay),
  `assembly-records` (lắp ráp).
- `ck-dg-qr/kcs-ck-defects.service.ts`: danh sách SKU để KCS ghi lỗi chuyền kiểm lấy cả SKU đang tạm dừng (trước chỉ SKU đang chạy).
- Chú thích luật 2 tầng ở đầu `floor-gate.util.ts` và ở `production-orders.service.ts` `pauseFloor`.

**Test:** `floor-gate.sku-pause.repro.spec.ts` (tái hiện, gồm ca đọc trạng thái sau khoá), `floor/sku-gate.qa.spec.ts` (8 đường miễn,
9 đường chặn), ca mới trong spec của các service; test tích hợp `test/integration/sku-pause-race.integration.spec.ts` (tạm dừng đúng
lúc đang báo cắt — 2 giao dịch thật song song, kèm ca đối chứng bản không khoá).

**Còn biết, chưa sửa (Thấp, có từ trước):** đường chuyền kiểm / đóng gói / lắp ráp / xuất đan kiểm cổng ngoài giao dịch (tạm dừng đúng
khoảnh khắc vẫn có thể lọt 1 lần ghi); quét QR chuyền kiểm / đóng gói của SKU tạm dừng trả câu cũ "lệnh này không báo được ở điểm này
(… tạm dừng …)" vì bộ lọc điểm chặn trước.

## Lỗi 1 — SKU "Mở lại để sửa" (đợt 2 BE): bảng thay đổi so với bản đang dùng + tin rút bản sửa

**Triệu chứng:** KHSX / Giám đốc duyệt bản sửa định mức mà không thấy đổi gì so với bản đang dùng; định mức huỷ sửa lại lúc đang chờ
Giám đốc thì việc chờ duyệt tự biến mất, không ai được báo. (Phần hiển thị "Đã được duyệt" sai ở màn định mức sửa ở FE.)

**Sửa:**
- `GET /skus/:id` thêm `reopenDiff` (chỉ ở chi tiết; `null` khi không sửa lại): so bản đang dùng (ACTIVE) với bản sửa (DRAFT) bằng chính
  bộ đọc định mức của màn định mức (`reconstructQuotaBatch` thêm tham số ép bản), trả các dòng thêm / bỏ / đổi số của nhánh mảnh (mảnh,
  sắt theo chiều dài + công đoạn, dây / đinh / tán / nút / chân nhôm / gỗ, quy đổi) và nhánh chi tiết (Sơn, Phụ kiện, Bao bì, Nệm).
  DTO mới `dto/sku-reopen-diff.dto.ts`.
- Tin mới `SKU_REOPEN_CANCELLED` (Thông tin): huỷ sửa lại lúc chờ Giám đốc → Giám đốc + KHSX; lúc còn ở bước KHSX duyệt → KHSX; chưa gửi
  ai → không tin. Link về Tổng hợp chờ duyệt, KHSX mở về Kế hoạch SX › Duyệt SKU. `cancelReopen(id, actorUserId)` (controller truyền
  người bấm).
- Chưa đưa vào bảng thay đổi: số bộ / cont, kích thước thùng (nằm trên sản phẩm, không thuộc bản định mức); cờ Cần Hàn / Sơn / Gỗ / Đan
  của mảnh, tick tuỳ chọn màu dây / nệm (không phải số lượng).

**Test:** `skus.reopen-cancel-diff.repro.spec.ts` (tái hiện), ca mới trong `skus.service.spec.ts` (diff mảnh / chi tiết, thêm / bỏ,
người nhận tin theo từng giai đoạn).

## Ghi chú deploy
- Không migration, không biến môi trường mới. Deploy BE + FE cùng lúc (FE dùng trường `reopenDiff` mới; BE cũ thì khối thay đổi ghi
  "Chưa có thông tin thay đổi").
