# Changelog 09/12/2026 — Chuyền kiểm / đóng gói ghi tên công nhân + bỏ quét QR của công nhân (BE)

Nguồn: người dùng chốt 09/12 (làm trước theo đề xuất, chờ quản lý xưởng xác nhận file hỏi 4 câu): thủ kho thành phẩm nhập chuyền kiểm /
đóng gói THAY công nhân và ghi tên người làm, giống thống kê Phôi / Hàn / Sơn; công nhân mọi tổ KHÔNG quét QR nữa, đăng nhập web bằng
mật khẩu QLSX đặt, chỉ xem số của mình; mọi xưởng dùng thống kê nhập ngay; nhận sắt do người thống kê làm trên web. Phần giao diện ở
changelog cùng tên của FE. Xây trên gói 2 đợt 1 (thống kê nhập thay, 08/12, chưa commit).

## Dữ liệu (2 bản thay đổi)
- `20261209100000_ck_dg_ghi_ten`: công tắc theo kho thành phẩm (`warehouses.statsEntryEnabled` + người / giờ đổi, mặc định TẮT); NGƯỜI
  LÀM của lần chuyền kiểm / đóng gói (`transfer_check_results.workerId`, `packaging_records.workerId`; `checkedById` / `packedById` giữ
  nghĩa NGƯỜI NHẬP). Dữ liệu cũ để trống (trước nay thủ kho nhập, không biết người làm).
- `20261209100100_thong_ke_moi_xuong`: mọi xưởng bật thống kê nhập (`workshops.statsEntryEnabled` mặc định true + bật hết). Chạy lại vô hại.

## Thủ kho thành phẩm nhập thay công nhân chuyền kiểm / đóng gói
- `POST /production-invoices/:id/items/:itemId/transfer-check` và `.../packaging` nhận `workerId`. Kho đã bật: bắt chọn (400 "Chọn
  công nhân đã làm"); công nhân phải là tài khoản công nhân đúng tổ (Chuyền kiểm / Đóng gói) của đúng kho, còn hoạt động (đã khoá → 400
  "Công nhân <Tên> đã bị khoá"; sai tổ / kho → 400 "<Tên> không thuộc tổ … của <kho>"). Kho tắt: tuỳ chọn, có thì kiểm rồi lưu. Quyền
  nhập, chặn "Hiện có", chặn số đóng, khoá đồng thời giữ như cũ; kiểm công nhân SAU kiểm quyền.
- `GET /production-invoices/:id/items/:itemId/fg-workers?kind=TRANSFER_CHECK|PACKAGING`: công tắc + danh sách công nhân chọn được.
- `GET /production-invoices/fg-entry/recent?kind=&limit=`: lần nhập gần đây (người làm, nhập bởi) theo kho của thủ kho; Admin mọi kho.
- `PATCH /warehouses/:id/stats-entry` (chỉ Admin): bật / tắt theo kho thành phẩm, ghi nhật ký; kho không phải thành phẩm → 400.
- Luồng quét QR chuyền kiểm / đóng gói (đang tắt) ghi người làm = công nhân báo (để đợt sau KCS chuyền kiểm chấm không mất người làm).

## Tài khoản công nhân — đăng nhập web bằng mật khẩu
- `POST /floor/workers`: bắt `password` (tối thiểu 8 ký tự); không còn bước công nhân tự đặt PIN. Tổ Chuyền kiểm / Đóng gói tạo được khi
  quét QR tắt, bắt `fgWarehouseCode` (kho thành phẩm). `POST /floor/workers/:id/reset-pin` nhận `{ password }` (đặt lại mật khẩu, mở
  khoá tạm, đăng xuất mọi máy). Admin đặt lại mật khẩu tài khoản công nhân cũng mở khoá + bỏ trạng thái chờ PIN.
- Đăng nhập: "Sai mật khẩu - còn N lần thử…", "Nhập sai mật khẩu quá 5 lần…"; tài khoản cũ còn chờ PIN → 403 "Tài khoản chưa có mật
  khẩu - báo QLSX đặt mật khẩu". Khoá 5 lần / 15 phút và giới hạn mạng công ty giữ nguyên. Tài khoản đã có PIN đăng nhập bằng PIN cũ.
- Sửa công nhân chỉ đăng xuất khi khoá / đổi tổ / đổi kho THẬT (sửa tên không đăng xuất).
- `GET /floor/my-fg-output?from&to` (công nhân Chuyền kiểm / Đóng gói): số của mình theo người làm, tổng "mảnh" / "thùng", tối đa 62 ngày.
- Kiểm tra dữ liệu: mục `fg-workers-without-warehouse`.

## Mọi xưởng thống kê nhập + nhận sắt
- `PATCH /workshops/:id/stats-entry` `{ enabled: false }` → 400 "Mọi xưởng đã chuyển sang thống kê nhập - không tắt được".
- `GET /floor/entry/steel-to-receive?workshopId=` + `POST /floor/entry/steel-issues/:id/receive` (`{ workshopId, receivedBarCount? }`):
  người thống kê có tổ Phôi (hoặc Admin) nhận sắt trên web; lô xưởng khác → 409. Đường quét tem "Khu nhận sắt" → 403 "Nhận sắt đã chuyển
  sang người thống kê làm ở mục Nhập sản lượng". Tin "sắt đã xuất" đổi chữ theo.
- `GET /floor/entry/by-token/:token` (người thống kê quét tem bằng camera điện thoại): tra mã tem ra `{ workstationId, workshopId,
  stage, kind, name }` để màn Nhập sản lượng chọn sẵn; kiểm quyền như họ `/floor/entry/*` (TRƯỚC khi tra mã — tài khoản không quyền
  không dò được mã); tem Khu nhận sắt cần tổ Phôi; mã sai / máy tắt → 404; tem chuyền kiểm / đóng gói → 400.
- DTO công tắc kho / xưởng giữ giá trị gốc (`KeepRawValue`): `{ enabled: "x" }` → 400 (trước bị ép thành true).

## Ghi chú deploy (BẮT BUỘC)
1. Deploy CÙNG gói 2 đợt 1 (changelog 08/12) — việc này dựa trên gói 2. Ghi chú deploy của gói 2 vẫn áp dụng (chạy lại SQL điền người
   làm sau deploy, soát chưa gắn xưởng, gán tổ nhập thay).
2. Sau khi lên: mọi xưởng đã bật thống kê nhập → công nhân không tự báo được nữa. TRƯỚC deploy: Admin gán "tổ nhập thay" cho tài khoản
   thống kê đủ mọi xưởng; QLSX đặt mật khẩu cho công nhân (tài khoản còn chờ PIN không đăng nhập được tới khi được đặt mật khẩu).
3. Công tắc kho thành phẩm mặc định TẮT: QLSX tạo đủ tài khoản công nhân Chuyền kiểm / Đóng gói (gắn kho) rồi Admin mới bật từng kho.
4. Không bật `PALLET_SON_ENABLED` (thống kê chưa có đường nhập pallet). Không có biến môi trường mới.
5. Giới hạn đăng nhập 8 lần / phút / địa chỉ mạng giữ nguyên — công nhân đăng nhập đầu ca qua cùng wifi xưởng có thể bị chặn; theo dõi.
