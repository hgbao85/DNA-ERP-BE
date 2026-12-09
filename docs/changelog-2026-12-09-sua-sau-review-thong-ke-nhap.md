# Changelog 09/12/2026 — Sửa sau review gói thống kê nhập thay công nhân (BE)

Xây trên gói 2 (`changelog-2026-12-08-thong-ke-nhap-thay.md`, `changelog-2026-12-09-ck-dg-ghi-ten-bo-quet-qr.md`). Phần giao diện ở
changelog cùng tên của FE. Không migration, không biến môi trường mới.

## "Sản lượng của tôi" có cả số nhập tay
- `GET /floor/my-output` gộp thêm lần nhập tay của người thống kê cho công nhân: pat theo lệnh / mảnh vật tư thành phẩm
  (`kind: 'PIECE_STEP'`, id `PSB:<id>`) và chân nhôm / pat / chốt theo công thức (`kind: 'MATERIAL_YIELD'`, id `MYB:<id>`,
  `lines[].material { code, name, unit }`, `pool: 'TON_CHUNG'` với chốt / pat tồn chung). Trạng thái KCS theo nhóm gửi KCS của lần nhập.
- `GET /floor/my-stats` `doneByKind` có thêm mục cho 2 loại này (tên mảnh / vật tư + công đoạn, đơn vị của vật tư).

## Màn KCS nhẹ hơn
- `GET /floor/review` phần đợt / nhóm / lô CẢ TỔ đã chốt (`closedTeam`): mỗi loại chỉ lấy 60 mục mới nhất trong 30 ngày.

## Chặn chỗ hở
- `POST /auth/pin-setup` (công nhân tự đặt PIN lần đầu) luôn trả 403 "Đặt PIN lần đầu đã bỏ - báo QLSX đặt mật khẩu"; không đổi gì
  trong DB. Mật khẩu công nhân do QLSX đặt.
- Nhận sắt của người thống kê (`POST /floor/entry/steel-issues/:id/receive`): số cây phải từ 1 ("Số cây nhận phải từ 1"); bỏ trống =
  nhận đủ như cũ.
- Nhập tay của người thống kê (`/floor/entry/manual/*`: lưu đợt lô Phôi, pat theo lệnh, chân nhôm, chốt / pat tồn chung) bắt buộc mã
  chống gửi trùng ("Thiếu mã chống gửi trùng - tải lại trang rồi nhập lại"); gửi lại cùng mã mà khác công nhân / số / công đoạn → 422
  "Mã gửi này đã dùng cho một lần nhập khác".

## Kiểm tra dữ liệu
- Mục "lần báo thiếu người làm" soát thêm 2 bảng nhập tay (`piece_step_batches`, `material_yield_step_batches`), có cột "Bảng".

## Việc trên bản demo (Admin làm, không phải code)
Bản demo hiện đã bật thống kê nhập ở cả 2 xưởng nhưng chưa ai nhập được:
1. Gán "tổ nhập thay" (Người dùng › Nhập thay) cho tài khoản thống kê: thủ kho gộp Phôi – Hàn → Phôi + Hàn; thống kê Sơn → Sơn.
2. Gắn xưởng cho tài khoản công nhân (Kiểm tra dữ liệu › "công nhân chưa gắn xưởng" liệt kê đủ).
3. Admin nhập thay được ngay ở Quản trị › Nhập sản lượng (không cần tự gán tổ) — xem changelog FE.

## Kiểm
- tsc (2 lỗi cũ prisma/seed-*), nest build, eslint, prettier; jest 65 bộ / 1.396 test liên quan; `test:integration` 36 bộ / 436 ca và
  `test:e2e` 12 bộ / 278 ca đều đạt (chạy tích hợp trước e2e trên cùng DB test).
- Test cũ sửa theo: e2e nhận sắt 0 / −1 cây (400), thêm ca pin-setup 403; tích hợp thêm ca thiếu mã / cùng mã khác nội dung, ca "Sản lượng
  của tôi" có dòng nhập tay. 3 test tích hợp đỏ từ trước được sửa: câu chặn cắt vượt sắt (đổi ở đợt 2 ngày 07/12), câu kiểm kê "kho Phôi
  hoặc kho Hàn", test vị trí kho dọn vai tự tạo (trước đây làm bộ e2e chạy sau bị 403). Script tải `test/load/floor-load.mjs` tạo công
  nhân bằng mật khẩu thay vì đặt PIN.
