# Changelog 08/12/2026 — Thống kê nhập sản lượng thay công nhân (BE, gói 2 đợt 1)

Nguồn: quản lý xưởng chốt 20 câu "đổi cách làm" + 5 câu hỏi lại (08/12): công nhân mọi tổ Phôi / Hàn / Sơn không tự quét báo nữa, làm
xong báo thống kê; thống kê ngồi một chỗ chọn máy + công nhân, nhập ngay mỗi mẻ; công nhân chỉ xem số của mình; KCS chấm theo cả tổ,
lỗi không trừ vào ai, lương tính theo số thống kê nhập; thử 1 xưởng 1 tuần (công tắc theo xưởng). Phần giao diện ở changelog cùng tên
của FE. Chuyền kiểm / đóng gói giữ thủ kho thành phẩm nhập tay như cũ (gói khác). Đợt 2 (sửa lần nhập, nút "Báo sai", báo cáo theo người
cho thống kê, Admin nhập thay trên giao diện, pallet Sơn của thống kê, hướng dẫn trong app) CHƯA làm.

## Dữ liệu (2 bản thay đổi)
- `20261208130000_thong_ke_nhap_thay`: công tắc theo xưởng (`workshops.statsEntryEnabled` + người / giờ đổi, mặc định TẮT); tổ được nhập
  thay của tài khoản (`users.statsStages`, Admin gán); NGƯỜI LÀM của mỗi lần báo (`floor_reports.workerId`, `piece_step_batches.workerId`,
  `material_yield_step_batches.workerId`, `pallet_loads.paintedWorkerId`) — `reportedById` giữ nghĩa NGƯỜI NHẬP; cờ đợt / lô CẢ TỔ
  (`isTeam`) ở đợt cắt, đợt + nhóm công đoạn phụ, lô mảnh.
- `20261208130100_thong_ke_nhap_thay_dien_cu`: điền người làm = người báo cho dữ liệu cũ; dòng huỷ lấy người làm của LẦN GỐC. Chạy lại vô
  hại. Kiểm trên bản sao production: tổng số lần + tổng số theo từng người trước = sau, không dòng nào thiếu người làm.

## Công tắc + tài khoản
- `PATCH /workshops/:id/stats-entry` (chỉ Admin) bật / tắt, ghi AuditLog `WORKSHOP_STATS_ENTRY_TOGGLE`; `GET /workshops` trả trạng thái.
- `PATCH /users/:id` (Admin): `statsStages` (chỉ Phôi / Hàn / Sơn) và `workshopId` cho tài khoản công nhân. `GET /auth/me` trả `statsStages`.
- Tài khoản có tổ Phôi trong `statsStages` được cộng 5 quyền XEM (lệnh sản xuất, công thức quy đổi, xuất vật tư quy đổi, lô sản xuất, KCS)
  để mở màn nhập tay; không quyền ghi nào, không đổi vai.
- Tài khoản công nhân sửa ở form chung (`PATCH /users/:id`, `.../mfg-attributes`) không bị đổi vai, không bị gắn vai tổ, không bị đổi
  xưởng (trước đây Lưu form chung biến công nhân thành tài khoản tổ cũ và xoá xưởng).
- Tài khoản công nhân KHÔNG được gán tổ nhập thay (400 "Tài khoản công nhân không được gán tổ nhập thay"); nếu dữ liệu có sẵn thì vẫn bị
  coi như không có (không vào được `/floor/entry`, không được cộng quyền xem).

## Thống kê nhập thay (`/floor/entry/*`, quyền kiểm trong service: có tổ trong `statsStages` hoặc Admin)
- Danh sách xưởng / máy / điểm / công nhân (đúng xưởng + tổ, hiện cả người khoá đăng nhập tạm và chưa đặt PIN; ẩn người đã khoá / xoá /
  chưa gắn xưởng), ngữ cảnh máy (cùng hình màn quét), nhập (Idempotency-Key bắt buộc, người làm bắt buộc), lần nhập gần đây.
- Nhập tay `/floor/entry/manual/*` (pat theo lệnh, mảnh vật tư TP, chân nhôm, chốt / pat tồn chung): chỉ xưởng đã bật, chỉ xưởng của tài
  khoản (nếu tài khoản gắn xưởng), bắt chọn công nhân Phôi đúng xưởng; route cũ nhập tay giữ guard cũ, xưởng bật thì bắt `workerId`.
- Xưởng bật: số vào đợt / lô CẢ TỔ (cắt khoá theo lô + SKU không theo người; công đoạn phụ gom nhóm không theo người; 1 lô mảnh mở cho
  SKU + mảnh + tổ); "còn báo được" và câu chặn y màn quét. Đợt riêng và đợt cả tổ không lẫn nhau; đợt đang dở lúc bật / tắt để nguyên.
  KCS ghi thiếu ở đợt cả tổ chỉ trừ số đợt, không trừ số đã nhập của từng người.
- Chống trùng so cả người làm + người nhập; cùng khoá cho lần nhập khác → 422 "Mã gửi này đã dùng cho một lần nhập khác"; gửi lại cùng
  khoá trả kết quả cũ trước khi kiểm công tắc.

## Công nhân, KCS, báo cáo, tin
- Xưởng của MÁY hoặc của CÔNG NHÂN bật: công nhân / tài khoản tổ cũ không tự báo được (quét, báo, 2 route pallet → 403 câu tiếng Việt);
  công nhân chưa gắn xưởng chỉ xét xưởng máy; Khu nhận sắt không chặn. `GET /floor/my-mode?ws=<mã tem>` cho FE ẩn form: trả `canReport`,
  `reason`, `wsKind` (loại tem); tem máy thuộc xưởng bật → `canReport: false` cả với công nhân xưởng khác / chưa gắn xưởng.
- "Sản lượng của tôi" (`my-output`) đọc theo người làm, mỗi dòng có `enteredByName`, `enteredById`, `isTeam`; `my-stats` có `doneByKind`
  (số đã làm theo loại việc: cắt, từng công đoạn phụ, mảnh từng tổ; lần huỷ tính về ngày lần gốc; không có tổng gộp).
- KCS `GET /floor/review`: đợt cả tổ `isTeam` + "Cả tổ", từng lần báo có người làm + người nhập; chốt nhóm công đoạn phụ cả tổ (`isTeam`);
  khoá mới `closedTeam` (đợt cắt / nhóm công đoạn phụ / lô mảnh CẢ TỔ đã chốt hoặc đã chấm trong 30 ngày, kèm từng lần nhập).
- Báo cáo QLSX `GET /floor/stats`: đợt cả tổ là dòng "Cả tổ", không tính cho tài khoản nhập.
- Tin KCS chấm lỗi ở xưởng bật: câu "thống kê nhập bù" (không còn "quét mã"), gửi thêm tài khoản có tổ đó trong `statsStages`.
- Kiểm tra dữ liệu: `workers-without-workshop`, `workstations-without-workshop`, `floor-reports-without-worker`.

## Ghi chú deploy (BẮT BUỘC)
1. Chạy 2 bản thay đổi dữ liệu (tự chạy khi khởi động). SAU KHI bản mới lên hẳn, chạy lại nguyên SQL của
   `20261208130100_thong_ke_nhap_thay_dien_cu` (bản cũ còn phục vụ trong lúc deploy có thể ghi dòng thiếu người làm); rồi Admin › Kiểm
   tra dữ liệu → mục "lần báo thiếu người làm" phải trống.
2. Trước ngày bật xưởng thử: Kiểm tra dữ liệu → soát công nhân / máy chưa gắn xưởng; Admin gán tổ nhập thay cho tài khoản thống kê
   (gộp Phôi – Hàn: Phôi + Hàn; thống kê Sơn: Sơn); rồi mới bật công tắc 1 xưởng.
3. Đợt 1 KHÔNG bật pallet Sơn (`PALLET_SON_ENABLED`) ở xưởng Sơn đã bật thống kê nhập (thống kê chưa có đường nhập pallet).
4. Không có biến môi trường mới.
