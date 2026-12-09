# Changelog 09/12/2026 — Tinh gọn luồng thống kê nhập thay (BE)

Sau review trải nghiệm trên bản sao dữ liệu bản demo. Phần giao diện ở changelog cùng tên của FE. Xây trên
`changelog-2026-12-09-sua-sau-review-thong-ke-nhap.md`. Không migration, không biến môi trường mới.

## Công nhân có xưởng ngay khi tạo
- `POST /floor/workers` nhận `workshopId`. QLSX gắn xưởng: bỏ trống = xưởng của QLSX, gửi xưởng khác → 403 "Chỉ tạo công nhân cho
  xưởng của bạn". QLSX không gắn xưởng: tổ Phôi / Hàn / Sơn bắt buộc chọn ("Chọn xưởng của công nhân"); chuyền kiểm / đóng gói / KCS
  chuyền kiểm tuỳ chọn. Xưởng không có / ngừng hoạt động → 400. Route công nhân vẫn chỉ QLSX (Admin gắn xưởng công nhân ở màn Người
  dùng như cũ).
- `PATCH /floor/workers/:id` nhận `workshopId` (null = bỏ xưởng); QLSX gắn xưởng chỉ đặt về xưởng mình ("Chỉ đặt công nhân về xưởng
  của bạn"). Đổi xưởng thật thì đăng xuất công nhân trên mọi máy (như đổi tổ).
- `GET /floor/workers` (và kết quả tạo / sửa / đặt lại mật khẩu / mở khoá) có `workshopId`, `workshopName`.
- Mới `GET /floor/entry/workers/unassigned-count?stage=` → `{ count }`: số công nhân đang hoạt động của tổ chưa gắn xưởng (quyền như
  mục Nhập sản lượng).

## Trạng thái sắt trong màn nhập
- Ngữ cảnh máy (`GET /floor/entry/workstations/:id/context`, `GET /floor/scan/:token`): mỗi loại sắt `pi.materials[i]` có thêm
  `receiveState` (`NOT_ISSUED` chưa xuất / `TO_RECEIVE` đã xuất chờ nhận / `RECEIVED` đã nhận) và `toReceiveIssueIds` (lô chờ nhận).

## Chuyền kiểm / đóng gói không còn ngõ cụt
- Thủ kho thành phẩm luôn nhập tay được chuyền kiểm / đóng gói, kể cả khi bật `CK_DG_QR_ENABLED` (bỏ chặn theo quyết định 25/11 câu 12a,
  vì từ 09/12 công nhân mọi tổ không còn quét QR).
- `POST /ck-dg/scan/:token/transfer-check` và `.../packing` (công nhân quét báo) → 403 "Công nhân không tự báo nữa - thủ kho thành
  phẩm nhập ở màn kho". Phần KCS chuyền kiểm chấm đợt (`/ck-dg/kcs/*`) giữ nguyên.

## Kiểm
- tsc (2 lỗi cũ prisma/seed-*), nest build, eslint, prettier; jest các bộ liên quan đạt.
- `test:integration` 37 bộ / 450 ca đạt (mới `tinh-gon-ux.integration.spec.ts` 14 ca: tạo / đổi xưởng công nhân + thu hồi phiên, đếm
  chưa gắn xưởng + quyền, `receiveState` ở cả 2 đường ngữ cảnh máy); `test:e2e` 12 bộ / 279 ca đạt. Sửa test cũ theo luật mới: nhập tay
  chuyền kiểm / đóng gói khi bật cờ không còn bị chặn (vẫn theo trần "Hiện có" / "đã qua chuyền kiểm"), 2 route công nhân quét báo → 403.
- Nhập tay chuyền kiểm của thủ kho ghi thẳng vào kết quả chuyền kiểm, nên khi bật cờ, đóng gói phía sau vẫn tính được số bộ đã qua.
