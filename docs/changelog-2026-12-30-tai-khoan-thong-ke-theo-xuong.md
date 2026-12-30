# Changelog 30/12/2026 — Khoá tài khoản thống kê theo xưởng (BE)

Mỗi xưởng dùng một tài khoản thống kê riêng, chỉ được nhập số của xưởng mình. Phần kiểm lúc nhập (`/floor/entry`, nhập bảng cắt, tin KCS chấm
lỗi) đã có sẵn theo `users.workshopId`, nhưng trước đây không có đường nào gán xưởng cho tài khoản thống kê nên ai cũng nhập được mọi xưởng.

- `PATCH /users/:id` (chỉ Admin): `workshopId` nhận thêm tài khoản có tổ nhập thay (`statsStages`); `null` = mọi xưởng. Chưa có tổ thì 400.
  Bỏ hết tổ thì bỏ luôn xưởng. QLSX / KCS vẫn gắn xưởng ở `mfg-attributes`.
- `PATCH /users/:id/mfg-attributes`: form sửa chung gửi `workshopId: null` không còn xoá xưởng của tài khoản thống kê (mất xưởng là nhập được mọi
  xưởng mà không ai biết).
- Tài khoản thống kê đã gắn xưởng cũng chỉ xem được lệnh của xưởng đó, xưởng gửi sơn nhờ và xưởng gia công ngoài mà nó cấp hàng, như QLSX gắn xưởng.
- Người thống kê kiêm hoặc chuyển sang vai cả công ty (Sếp, KHSX, Sales, Mua hàng...) thì xưởng chỉ còn khoá phần nhập sản lượng, không thu hẹp
  danh sách lệnh họ xem (`WorkshopScopeService`). QLSX / KCS không đổi.
- Không có migration, không có biến môi trường mới.
