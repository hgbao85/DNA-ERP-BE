# 22/12/2026 — Admin làm thay Kinh doanh và Kế hoạch SX (tạo đơn hàng, tạo lệnh sản xuất)

Quản lý xưởng yêu cầu tài khoản Admin tạo được đơn hàng và lệnh sản xuất ngay trên tài khoản của mình (không phải đổi sang tài khoản
Kinh doanh / KHSX) để khi cần thì vào sửa nhanh. Trước đây Admin chỉ xem được ở *Module nghiệp vụ*.

Không có migration, không có biến môi trường mới. FE đi kèm: `D:\DNA-ERP` `docs/changelog-2026-12-22-admin-lam-thay-kinh-doanh-khsx.md`.

## Nghiệp vụ đã chốt (22/12)

- Chỉ vai Admin (mọi tài khoản vai Admin), không mở cho vai nào khác, không có công tắc theo từng tài khoản.
- Admin làm phần của Kinh doanh (đơn hàng) và phần của KHSX (tạo lệnh từ phương án cắt, số LSX, kho thành phẩm, gửi Sếp, trả lệnh về,
  sửa mốc, đổi xưởng, đề nghị huỷ SKU) bằng đúng màn có sẵn.
- **Tính cắt sắt vẫn chỉ QLSX**: Admin không bấm Tính / xoá / huỷ lượt tính.
- **Giám đốc vẫn duyệt** lệnh Admin gửi (giữ chỗ tồn và đề xuất mua vẫn sinh lúc Giám đốc duyệt).
- Không gửi thêm tin khi Admin làm thay; nhật ký hoạt động ghi tài khoản Admin.

## Thay đổi

| Route | Trước | Nay |
|---|---|---|
| `POST /production-invoices/merge` (tạo lệnh gộp) | KHSX | KHSX + Admin |
| `POST /production-invoices/items/:itemId/claim-solo` (cắt riêng 1 SKU) | KHSX | KHSX + Admin |
| `POST /production-invoices/:id/khsx-send-to-boss-batch` (Gửi Sếp) | KHSX | KHSX + Admin |
| `POST /production-invoices/:id/khsx-return` (Trả lệnh về) | KHSX | KHSX + Admin |
| `POST /cutting-batch-solves/:id/rework-for-workshop` (chọn xưởng, tính lại theo xưởng) | KHSX | KHSX + Admin |
| `POST /cutting-batch-solves/:id/return` (Trả lại phương án cho QLSX) | KHSX | KHSX + Admin |

Giữ nguyên: `POST /cutting-batch-solve`, `DELETE /cutting-batch-solves/:id`, `POST /cutting-batch-solves/:id/cancel` (chỉ QLSX);
duyệt / từ chối lệnh (chỉ Giám đốc); 4 route luồng cũ gửi Sếp / từ chối của QLSX (gắn tổ QLSX). Các route đơn hàng, mốc, số LSX, đổi
xưởng, "Đã kiểm", đề nghị huỷ SKU đã cho Admin từ trước. Không sửa service: các chỗ kiểm vai trong service đã cho Admin sẵn; Admin
không gắn xưởng nên thấy và thao tác mọi lệnh.

**Link tin tính cắt:** 4 tin gửi "người tính" của một lượt (`CUTTING_SOLVE_DONE`, `CUTTING_SOLVE_FAILED`, `CUTTING_DRAFT_CANCELLED`,
`CUTTING_DRAFT_RETURNED`) giữ link chính *Xưởng › Tối ưu cắt sắt* và thêm link thay thế *Kế hoạch SX › Tối ưu cắt sắt (Phương án chờ
tạo lệnh)* (`notification-types.ts`, hằng `cuttingSolverLink`). Lý do: bấm *Tính lại theo xưởng* thì người bấm (KHSX hoặc Admin) thành
người tính của lượt mới; trước đây KHSX bấm tin này chỉ rơi về trang mặc định của Kế hoạch SX, Admin rơi về Quản trị. QLSX và
Giám đốc vẫn mở link chính như cũ. Tiêu đề `CUTTING_DRAFT_RETURNED` đổi từ "KHSX trả lại phương án cắt" thành "Phương án cắt bị trả
lại" (Admin cũng trả lại được).

## Ai nhận tin khi Admin thao tác

- *Tính lại theo xưởng*: tin tính xong / chưa dùng được về Admin; tin "phương án chờ tạo lệnh" vẫn tới mọi KHSX (tự đóng khi có lệnh).
- *Gửi Sếp*: Giám đốc nhận tin chờ duyệt như KHSX gửi. Giám đốc duyệt / trả lại: KHSX + QLSX nhận như cũ (Admin không nhận).
- *Trả lại* phương án: QLSX đã tính nhận tin như KHSX trả lại.

## Kiểm tra

- Test đơn vị mới (viết trước, đỏ trên code cũ 11 ca, nay xanh 31/31): `production-invoices.admin-lam-thay.spec.ts`,
  `cutting-proposals.admin-lam-thay.spec.ts`, `notification-types.admin-lam-thay.spec.ts`. Spec thông báo + controller liên quan
  27 suite / 374 test xanh. `tsc` chỉ còn 2 lỗi cũ ở `prisma/seed-*`; `nest build` sạch.
- Test HTTP `test/admin-lam-thay-quyen.e2e-spec.ts` (cổng vai từng route × vai) chạy trên DB test 23/12: **35/35 xanh**. Admin và
  KHSX qua cổng vai 6 route; Kinh doanh, thủ kho, Giám đốc bị chặn tạo lệnh / gửi Sếp (403 câu tiếng Việt); tính / xoá / huỷ lượt tính
  cắt: Admin và KHSX 403, QLSX qua; duyệt / từ chối lệnh: Admin 403; Admin tạo đơn hàng qua cổng vai. Tài khoản thử đã dọn hết.
  Chạy lại: `npm run test:e2e -- --runTestsByPath test/admin-lam-thay-quyen.e2e-spec.ts`.
- Nghiệm thu trên bản sao dữ liệu: xem mục dưới.

## Review và nghiệm thu

- **QA review độc lập (đọc code):** không có đường nào để Admin lách bước Giám đốc duyệt hay tự tính cắt; không mở thêm gì cho vai khác. Bắt
  được 1 lỗi Vừa ở FE: Admin không thấy khung "Đã kiểm" vì danh sách lệnh cần kiểm lại không được tải khi là Admin. Đã sửa trước khi
  nghiệm thu xong.
- **QA nghiệm thu trên bản sao dữ liệu** (BE + FE chạy thật, đúng tài khoản Admin, desktop + 375 px, giao diện tối): **đạt 14/14 tiêu chí**
  và ca phụ "Đã kiểm".
  - Tạo / sửa / huỷ dòng đơn; tạo lệnh gộp và cắt riêng; Tính lại theo xưởng; số LSX, kho thành phẩm, Gửi Sếp.
  - Giám đốc duyệt ra giữ chỗ tồn + đề xuất mua cùng loại lệnh KHSX gửi; trả lại thì KHSX + QLSX nhận tin.
  - Admin gọi 4 route duyệt / từ chối và 3 route tính cắt: 403. Vai khác gọi 6 route mới mở: 403.
  - Đồng thời KHSX + Admin tạo lệnh cùng một phương án: 1 thành công, 1 nhận 409 câu tiếng Việt, không lệnh trùng.
  - 272 lời gọi API trên các màn Bán hàng / Kế hoạch SX của Admin đều 200, console sạch. F5 giữ chỗ, đăng nhập lại vào Quản trị.
  - Hồi quy Giám đốc, KHSX, QLSX, Kinh doanh: như cũ.
- Lỗi có từ trước QA ghi lại (không do việc này, chưa sửa): đổi xưởng rồi "Đã kiểm" không báo trước khi phương án đang dùng cây lẻ của kho
  Phôi xưởng cũ (Giám đốc duyệt mới nhận 409, câu lỗi lộ mã kho); tin gửi Giám đốc ghi "QLSX đã gửi" dù người gửi là KHSX / Admin; câu 403
  kèm mã vai tiếng Anh; câu 409 gộp trùng hiện số dòng nội bộ; "Trả lại" phương án không có dòng trong Nhật ký hoạt động.
- Báo cáo đầy đủ, ảnh, hướng dẫn test tay: `.claude/bao-cao/admin-tao-don-lenh-2026-12-22/` (chỉ ở máy).

## Deploy

Không migration, không biến môi trường. Deploy BE và FE cùng lúc (FE mở phân hệ cho Admin; BE mở route). Deploy lệch: FE trước thì
Admin thấy nút nhưng bị 403 ở tạo lệnh / gửi Sếp; BE trước thì không ai thấy gì khác.

- Tin tính cắt phát TRƯỚC deploy lưu link cũ (không có link thay thế): KHSX / Admin bấm tin cũ vẫn rơi về trang mặc định; tự hết khi tin cũ
  đóng.
- **Không gán cùng lúc vai Admin và Giám đốc cho một tài khoản**: tài khoản đó sẽ tự tạo lệnh, gửi và tự duyệt qua API (giao diện coi là
  Admin nên không có nút duyệt). Dữ liệu 22/12 (bản sao): 2 tài khoản Admin, mỗi tài khoản chỉ 1 vai.

## Còn để ngỏ (có từ trước, không thuộc việc này)

Sau *Tính lại theo xưởng*, người tính của lượt mới là người bấm (KHSX hoặc Admin), không còn là QLSX. Nên lượt đó tính hỏng, bị *Trả lại*
hoặc tự huỷ thì tin về KHSX / Admin (người bấm *Trả lại* còn tự nhận tin của mình), QLSX không biết dù chỉ QLSX tính lại được. Chú thích
trong `reworkForWorkshop` ghi "báo QLSX tính lại" nhưng code không phát tin. Chưa sửa - cần chốt ai nhận (QLSX tính gốc hay mọi QLSX).

Thiết kế: `.claude/bao-cao/admin-tao-don-lenh-2026-12-22/thiet-ke.md` (chỉ ở máy).
