# Changelog 16/12/2026 — Sửa 3 lỗi mức Vừa sau đợt E2E 15–16/12 (BE)

Nguồn: bảng tổng hợp lỗi đợt E2E 15–16/12 (M01, M13, M21) và bảng soát lại 16/12. Phần giao diện ở changelog
cùng ngày của FE. Không migration, không biến môi trường mới.

## M21 — KCS chuyền kiểm ghi mảnh lỗi được khi tắt công tắc quét (cấu hình bản chính)
- Trước: màn ghi mảnh lỗi chuyền kiểm (làm 08/12 cho chế độ công tắc `CK_DG_QR_ENABLED` tắt) bắt buộc ảnh, nhưng cổng tải tệp chỉ
  cho KCS chuyền kiểm tải khi công tắc bật (403 "Tài khoản công nhân xưởng không tải file lên được"), và QLSX không tạo được tổ KCS
  chuyền kiểm khi công tắc tắt (400 "Tổ KCS chuyền kiểm chưa bật"). Ở bản chính không có cách nào ghi mảnh lỗi chuyền kiểm.
- `POST /uploads/image`: tài khoản tổ KCS chuyền kiểm luôn tải được ảnh. `POST /uploads/document`: KCS chuyền kiểm chỉ khi bật công
  tắc (như trước - màn KCS không dùng tài liệu). Công nhân chuyền kiểm chỉ khi bật công tắc (không đổi); tài khoản chỉ có vai công
  nhân xưởng khác vẫn 403. Kiểm loại tệp / cỡ tệp không đổi.
- `POST /floor/workers`, `PATCH /floor/workers/:id`: tạo / đổi sang tổ KCS chuyền kiểm không cần công tắc (không gắn kho thành phẩm,
  bỏ qua `fgWarehouseCode` nếu gửi kèm). Tạo điểm chuyền kiểm / khu đóng gói vẫn theo công tắc (không đổi).

## M01 — Số đỏ "Lệnh sản xuất mới" của KHSX
- `GET /me/work-queue` khoá `khsxProductionRejected`: chỉ đếm dòng SKU bị trả / từ chối CÒN nằm trong lệnh (đúng các dòng màn hiện).
  Trước đếm cả dòng đã rời lệnh về Tối ưu cắt sắt nên số đỏ treo mãi trong khi màn rỗng.

## M13 — Tin "đổi xưởng: chuyển hàng đang giữ" mang kho nguồn
- `WORKSHOP_MOVE_NEEDED`: link thêm `params.kho` = mã kho đang giữ hàng (tin mới; tin cũ giữ link cũ). FE dùng để nhắc đổi kho đang làm.

## Kiểm
- tsc (2 lỗi cũ `prisma/seed-*`), nest build, eslint, prettier; jest các bộ liên quan (gồm 4 tệp test tái hiện `*-repro.spec.ts`,
  đỏ trên code cũ đúng lý do) đạt; `--findRelatedTests` các tệp đổi đạt.
- DB test: `test:integration -- chuyen-kiem-dong-goi-qr` 5 / 5, `test:e2e -- ck-dg-ghi-ten-quyen` 27 / 27 (sửa kỳ vọng theo luật mới
  và sửa phần dọn tài khoản test để lại).
- App thử local (cờ tắt): KCS chuyền kiểm tải ảnh 201, thiếu tệp 400, tải tài liệu 403; công nhân chuyền kiểm 403.
- QA soát độc lập: đạt có điều kiện (đã xử lý: dọn dữ liệu test, thu hẹp cổng tài liệu, chú thích cũ).

## Sau deploy
- Không có việc riêng. QLSX có thể tạo tài khoản tổ KCS chuyền kiểm ở màn công nhân xưởng để KCS ghi mảnh lỗi.
