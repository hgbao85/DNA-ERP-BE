# Changelog 03/12/2026 — Đồng bộ Phôi – Hàn: nhãn ở BE + tin sáng tổ Phôi (BE)

Nguồn: người phụ trách nghiệp vụ trả lời file hỏi 02/12 về "Đồng bộ Phôi – Hàn": 1b (nhãn cho mọi lệnh), 2b (nhãn riêng "Chờ KCS"), 3b (tổ Hàn
xem bảng — chỉ FE, tổ Hàn đã có quyền xem Đợt SX), 4c (gom 1 tin mỗi sáng gửi tổ Phôi). Đi cùng FE
`docs/changelog-2026-12-03-lam-theo-tra-loi-nghiep-vu.md`.

## Đã đổi

- `GET /piece-sync-board`: mỗi dòng thêm (chỉ thêm, field cũ giữ nguyên):
  - `waitingTag: 'CHUA_CO_PHOI' | 'CHO_KCS' | null` — hàm thuần `waitingTagOf` (`piece-sync-waiting.util.ts`): không gắn khi
    không có số Phôi, khi Hàn vượt Phôi, khi Hàn đã đủ, hoặc khi còn phôi đồng bộ chưa hàn; còn lại có phần chờ KCS → `CHO_KCS`,
    không → `CHUA_CO_PHOI`. Bảng và tin sáng dùng chung một quy tắc.
  - `workshopId` (xưởng của SKU), `lsxCode` (số LSX của SKU).
- Thông báo mới `MORNING_PHOI_WAITING_DIGEST` (INFO / WARNING): "Chưa có phôi: N mảnh ở M lệnh", mỗi lệnh 1 dòng (tối đa 5,
  dư ghi "… và K lệnh khác"), link mở bảng Đồng bộ lọc sẵn `?loc=chua-co-phoi`.
- Việc hằng ngày (`DailyJobsService`) thêm bước "tin sáng tổ Phôi": từ 07:00 giờ VN, 1 tin / người / ngày (dedupeKey theo ngày +
  người), lần gửi đầu trong ngày đóng tin hôm trước; người nhận = tài khoản đang hoạt động có vai Phôi (không phải công nhân);
  người gắn xưởng chỉ thấy lệnh xưởng mình, không gắn xưởng thấy hết; không có mảnh nào thì không gửi. Chạy riêng (Bảng mốc lỗi
  vẫn gửi); bảng Đồng bộ thiếu nguồn con thì không gửi (số thiếu sẽ sai), lần kiểm 10 phút sau thử lại.

## File

`src/modules/piece-sync-board/` (types, service, module, `piece-sync-waiting.util(.spec).ts` mới),
`src/modules/notifications/notification-types.ts`, `src/modules/daily-jobs/` (service, module, spec).

## Kiểm tra

- `npx tsc --noEmit` (chỉ 2 lỗi cũ ở `prisma/seed-*.ts`), `npx nest build`, eslint, prettier sạch; file LF.
- jest: piece-sync-board (4 spec), daily-jobs, notification-links — 6 file, 126 test xanh.
- App thử trên bản sao production 23/11: bật việc hằng ngày → tài khoản tổ Phôi nhận 1 tin "Chưa có phôi: 12 mảnh ở 4 lệnh",
  QLSX không nhận; bấm tin mở đúng bảng đã lọc; SKU đã huỷ (huỷ theo SKU) không nằm trên bảng nên không vào tin.

## Ghi chú deploy

- Không có migration, không biến môi trường mới. Tin sáng chạy theo việc hằng ngày sẵn có (tắt khi `DAILY_JOBS=off`).
- Không có nút Admin chạy lại tin sáng — giống tin sáng vật tư / tiến độ hiện có; lỗi thì tự thử lại mỗi giờ trong ngày và báo
  Admin bằng thông báo `MORNING_PHOI_DIGEST_FAILED` (xem mục sửa sau QA bên dưới).

## Sửa sau QA review độc lập (03/12)

QA BE: không lỗi mức Cao; đã sửa 1 lỗi Vừa + 5 mục Thấp:

- **Tin sáng không còn bị 1 nguồn lỗi chặn cả tổ** (Vừa): chỉ dừng khi nguồn số Hàn đã báo (`production-batch-plan(HAN)`) lỗi
  (số Hàn coi như 0 → nhãn sai); nguồn Phôi / báo hôm nay lỗi thì dòng liên quan đã không có nhãn → vẫn gửi phần còn lại.
  Bị dừng hoặc lỗi: thông báo mới `MORNING_PHOI_DIGEST_FAILED` cho Admin (1 lần/ngày, "Tin sáng tổ Phôi hôm nay chưa gửi được: …
  Máy tự thử lại mỗi giờ"), tự đóng khi tin gửi được (kể cả sau khi máy chủ khởi động lại giữa ngày); thử lại tối đa mỗi 60 phút
  thay vì tải lại cả bảng mỗi 10 phút.
- Bảng: nguồn số Hàn lỗi thì không gắn nhãn chờ phôi (`waitingTag` null) để lọc không ra sai.
- Tin: SKU chưa gắn xưởng gửi cả người đã gắn xưởng; bỏ PI còn đợt cắt cũ chưa gắn SKU (số đồng bộ chưa đáng tin); xếp lệnh theo
  số tự nhiên (PBG-2 trước PBG-10); mỗi lệnh tối đa 4 mảnh, dư ghi "… +N mảnh khác".
- Test: kiểm đúng điều kiện chọn người nhận (vai Phôi, không phải công nhân, đang hoạt động, chưa xoá); dựng dòng thật ra
  `waitingTag` / `workshopId` / `lsxCode`; các ca nguồn lỗi, báo Admin, thử lại mỗi giờ.

Kiểm: tsc (2 lỗi cũ ở seed), `nest build`, eslint, prettier sạch; jest 6 file 136 test xanh; file LF.

Câu hỏi nghiệp vụ còn mở (cần hỏi người phụ trách nghiệp vụ): lệnh QLSX đang TẠM DỪNG có còn gắn nhãn / vào tin sáng không; mảnh chỉ có ít cái chờ KCS
mà còn thiếu nhiều (vd thiếu 99, chờ KCS 1) có nên vẫn là "Chờ KCS" (không vào tin nhắc Phôi) không. Đang giữ đúng câu chữ 2b.
