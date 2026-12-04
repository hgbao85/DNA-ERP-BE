# Changelog 04/12/2026 — Sửa lỗi thông báo mức Cao (BE)

Nguồn: rà số đỏ menu + thông báo chuông 04/12 (local, chỉ đọc). Sửa 4 lỗi mức Cao. Không migration, không biến môi trường mới. Phần
giao diện ở changelog cùng ngày của FE.

## Lỗi
- **P1 - Số đỏ Mua hàng:** khoá `purchaserPending` đếm MỌI dòng mua NEW / QUOTING / SUBMITTED / REJECTED của MỌI người mua, trong khi
  số đỏ đặt ở tab "Theo dõi mua hàng" (chỉ hiện dòng đang mua của mình). Số đỏ rất lớn mà bấm vào không có gì.
- **M7 / M8 - Số đỏ Spec Sắt / Spec Phụ kiện luôn 0:** điều kiện `origin: { not: 'PRODUCTION_CONFIRM' }` trên cột `PlanForm.origin`
  (nullable). SQL `<>` loại luôn dòng NULL, mà SKU thường đều có origin NULL.
- **C1 - 4 loại "cần xử lý" không bao giờ đóng:** PURCHASE_DEMAND_DROPPED, PURCHASE_ORDER_QTY_RESET,
  PURCHASE_RECEIVE_WAREHOUSE_CHANGED, PO_CANCEL_REPLAN_KEPT. Không có chỗ nào gọi resolve, chuông "Cần xử lý" đầy mãi.
- **C2 - KCS chuyền kiểm (màn /floor) không có chuông:** sửa ở FE (màn tự tải lại khi có đợt mới); BE không đổi.

## Thay đổi
- `work-queue.service.ts`:
  - `purchaserPending` = số ĐỀ XUẤT (status khác PURCHASED) có ít nhất 1 dòng chờ duyệt mà vật tư gán cho chính người gọi hoặc chưa gán
    ai. Khớp "N chờ xử lý" của tab "Lệnh mua vật tư" (FE chuyển số đỏ sang tab này).
  - Spec Sắt / Spec Phụ kiện: `OR [origin null, origin khác PRODUCTION_CONFIRM]`.
- `NotificationsService`:
  - `resolveByDedupeKey(type, dedupeKey, tx?)`: đóng đúng 1 thông báo theo khoá gộp.
  - `manualResolve(id, userId)` + route `POST /notifications/:id/resolve` (quyền xem thông báo): người nhận đóng tay 4 loại ở C1
    (`notification-manual-resolve.ts`). Đóng cho mọi người nhận của thông báo, ghi nhật ký, báo realtime. Gọi lại khi đã đóng vẫn 200.
    Loại khác: 400 "Thông báo này tự đóng khi việc xong, không đóng tay được". Không phải người nhận / không có: 404 "Không tìm thấy
    thông báo".
  - Danh sách thông báo có thêm `manualResolvable`.
- Tự đóng (sau commit, lỗi chỉ ghi log, không làm hỏng thao tác chính):
  - Số mua bị đặt lại (lệnh, vật tư): người mua sửa số mua dòng đó; Giám đốc ký dòng đó sang "Đang mua"; huỷ cả lệnh.
  - Nhu cầu giảm dưới số đã ký (lệnh, vật tư): lần tính lại sau không còn giảm (đọc 1 lần các thông báo đang mở của lệnh, chỉ đóng
    vật tư có thông báo); làm phiếu thay thế có dòng vật tư đó; đề xuất chứa dòng sang PURCHASED; huỷ cả lệnh.
  - Đổi xưởng, dòng mua đổi nơi nhận: thêm khoá gộp theo lệnh (đổi xưởng nhiều lần còn 1 thông báo, nội dung mới nhất); đóng khi lệnh
    hết dòng mua chưa PURCHASED hoặc huỷ cả lệnh.
  - Giữ phương án cắt cũ sau huỷ SKU: duyệt phương án cắt mới cho lệnh (gồm đường tự duyệt khi huỷ SKU); huỷ cả lệnh.
- `eventFromPlan` (tính lại dòng mua) luôn trả sự kiện của vật tư (trước: không có gì thì null) để lượt tính lại "nhu cầu tăng lại" tới
  được bước đóng thông báo.

## Kiểm
- Test mới chạm DB test: `test/integration/thong-bao-cao-0412.integration.spec.ts` (37 ca: số đỏ Mua hàng 2 người mua, Spec 7 ca × 2
  nhóm, đóng theo khoá, đóng tay, tự đóng khi sửa số mua / Giám đốc ký / đề xuất PURCHASED / lệnh hết dòng mua). Trên code cũ 24 đỏ,
  13 xanh (ca chặn và hành vi vốn đúng); sau sửa 37/37.
- Test HTTP mới `test/thong-bao-dong-tay.e2e-spec.ts` (9 ca: 200, gọi lại 200, 400, 404, 401, đọc lại DB). Code cũ 9 đỏ; sau sửa 9/9.
- Unit: 28 bộ / 819 ca (spec cạnh file đổi + 3 spec mua hàng của lệnh) đều đạt. Tích hợp `n1-nhom1` 13/13.
- `tsc` (chỉ 2 lỗi cũ ở `prisma/seed-*.ts`), `nest build`, eslint, prettier sạch; file LF.
- Thử trên app local (bản sao dữ liệu):
  - người mua thấy số đỏ ở "Lệnh mua vật tư" bằng đúng "N chờ xử lý"; "Theo dõi mua hàng" hết số đỏ;
  - Spec Sắt có số đỏ đúng bằng số SKU bị trả + chưa nộp (trước là 0);
  - bấm "Đã xử lý" trên thông báo "số mua bị đặt lại" thì dòng rời tab "Cần xử lý", số chuông giảm 1; khổ 375 px gọn, console sạch.
- Chưa thử trên app: màn KCS chuyền kiểm tự tải lại (bản sao local tắt chuyền kiểm QR). Đọc code: gateway realtime nhận token của tài
  khoản PIN, thông báo đợt mới gửi đúng tài khoản KCS chuyền kiểm.

## Ghi chú deploy
- Deploy BE trước hoặc cùng FE. FE cũ chạy được với BE mới (bỏ qua `manualResolvable`); FE mới với BE cũ thì không có nút "Đã xử lý" và
  số đỏ Mua hàng vẫn là số cũ (nay nằm ở tab "Lệnh mua vật tư").
- Thông báo cũ của 4 loại đang mở trên dữ liệu thật KHÔNG tự đóng ngay khi deploy (chỉ đóng khi có sự kiện mới). Người nhận bấm "Đã xử
  lý" để dọn, hoặc Admin đóng bằng SQL sau khi đếm chỉ đọc.
