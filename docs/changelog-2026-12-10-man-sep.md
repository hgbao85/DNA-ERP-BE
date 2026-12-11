# Changelog 10/12/2026 — Gói màn Giám đốc (BE)

Quản lý xưởng chốt 8 ý cho màn Giám đốc ngày 10/12. Phần này làm 7 ý (trừ phần "đổi xưởng thì bắt buộc tính lại phương án cắt theo
tồn xưởng mới" - chờ bên làm luồng tính cắt đồng ý thiết kế). Phần giao diện ở changelog cùng tên của FE.

Có migration: `20261210100000_man_sep_nen` (3 bảng mới, không đụng bảng cũ). Không biến môi trường mới.

## Mới
- **Xem trước vật tư khi duyệt lệnh** - `GET /production-invoices/:id/approval-preview` (Giám đốc + Admin): vật tư ngoài sắt
  (tiêu hao, vật tư thành phẩm, chốt / pat tồn chung) phải mua thêm nếu duyệt lệnh này: Cần, Có thể dùng, Mua thêm (= phần dòng mua
  mới tạo khi duyệt, đã trừ dòng đã ký còn chờ về), `otherPendingLenhCodes` (lệnh khác đang chờ duyệt cùng dùng vật tư), `errors`
  theo nguồn (vật tư chưa gắn kho, SKU chưa có định mức) không chặn màn, `note` cho dòng tồn chung (số của cả xưởng). Không có giá /
  tiền / NCC. Chỉ đọc, không khoá, cache 60 giây theo lệnh + nội dung dòng chờ. Lỗi: 400 "Mã lệnh không hợp lệ", 403 "Chỉ Giám đốc
  hoặc Admin xem được phần này", 404 "Không tìm thấy lệnh sản xuất", 409 "Lệnh <mã lệnh> không còn chờ Giám đốc duyệt".
- Phần "đọc số" của 3 nguồn mua ngoài sắt tách ra hàm dùng chung `production-invoices/non-steel-demand.util.ts`; đường ghi lúc duyệt
  gọi hàm này sau khi khoá như cũ (kết quả ghi không đổi), xem trước gọi không khoá, chạy đúng thứ tự đường ghi và trừ phần giữ chỗ
  của nguồn trước.
- **Trang Xem nhanh** - `GET /boss/overview` (Giám đốc + Admin): số việc chờ Giám đốc duyệt (SKU mới, lệnh SX, đổi mốc, huỷ lệnh;
  đọc sống), lệnh trễ / sắp trễ hạn giao (≤ 2 ngày, đóng gói chưa đủ; theo Bảng mốc), vật tư tới hạn chót chưa về; 2 phần sau cache
  60 giây, nguồn lỗi thì phần đó `null` + câu trong `errors`.
- **Lịch sử Giám đốc từ chối** - bảng `boss_rejections`; ghi trong cùng transaction khi Giám đốc từ chối SKU mới (`rejectByBoss`) hoặc
  lệnh SX (`rejectItem`, `rejectBatch`; chụp mã lệnh + SKU trước khi lệnh bị xoá). Ghi lỗi thì cả lần từ chối huỷ. QLSX từ chối / KHSX
  trả lệnh về không ghi. `GET /boss/rejections?kind=SKU|LENH&from&to&cursor` (50 dòng / trang, mới nhất trước) đọc thêm lịch sử CŨ
  từ nhật ký hệ thống (chỉ bản ghi trước dòng `boss_rejections` đầu tiên; `source: 'NHAT_KY'`, lệnh cũ không còn mã).
- **Tin 7 giờ sáng cho Giám đốc** (thay quy ước cũ "Giám đốc không nhận tin sáng"): 5 loại tin "để biết" (`PURCHASE_DEMAND_DROPPED`,
  `PI_WORKSHOP_CHANGED`, `CUTTING_WASTE_DEFAULT_CHANGED`, `PLAN_FILE_APPLIED`, `STAGE_HANDOVER_OVERRIDE`) có cờ `bossDigest`: không gửi
  lẻ cho tài khoản Giám đốc (BOSS không kiêm công đoạn) mà ghi vào hàng chờ `boss_digest_items`; người nhận khác giữ nguyên. Ghi hàng
  chờ lỗi thì Giám đốc nhận tin lẻ như cũ + Admin nhận `BOSS_DIGEST_QUEUE_FAILED`. Lượt hẹn giờ (`boss/boss-digest.service.ts`, 10 phút
  / lần, từ 07:00 giờ VN, tắt khi `NODE_ENV=test` hoặc `DAILY_JOBS=off`) gom hàng chờ 1 lần / ngày (`boss_digest_runs`), gửi
  `MORNING_BOSS_DIGEST` (3 nhóm số của Xem nhanh + các mục để biết; tin số cần mua giảm đã được người mua xử lý ghi thêm "(người mua đã
  xử lý)"); rỗng thì không gửi. Lỗi thì Admin nhận `MORNING_BOSS_DIGEST_FAILED`, thử lại sau 60 phút, tự đóng khi gửi được. Đường làm
  bù: `POST /boss/digest/resend` (chỉ Admin; 409 "Tin sáng Giám đốc đang được dựng - thử lại sau 1 phút").
- **Bắt buộc số bộ / cont trước khi gửi SKU mới lên Giám đốc**: lần xác nhận làm đủ 2 nhánh định mức (`approve-parts` /
  `approve-detail`) mà SKU chưa có số bộ / cont ≥ 1 (nhập tay, hoặc đủ dài, rộng, cao thùng) → 400 (4 câu theo ca, có mã SKU), mốc
  nhánh vừa ghi huỷ theo. Nhánh xác nhận trước, Giám đốc duyệt SKU và lệnh SX không bị chặn. Đủ 3 kích thước mà số lưu cũ khác số
  tính lại thì ghi lại.
- Work-queue khoá `specMissingLoadCont` (người làm định mức phụ kiện / bao bì): SKU đã duyệt còn trống số bộ / cont mà đang có lệnh
  chưa xong.

## Ghi chú deploy
- Chạy migration `20261210100000_man_sep_nen`.
- Thể tích cont ở Cấu hình hệ thống phải có (không có thì SKU chỉ nhập kích thước thùng sẽ không gửi được lên Giám đốc).
- Các SKU đã duyệt còn trống số bộ / cont: người làm định mức nhập bù (xưởng làm, không phải IT).
- Sau deploy: tài khoản Giám đốc không còn nhận lẻ 5 loại tin "để biết"; tin sáng đầu tiên tới sau 7 giờ ngày hôm sau.

## Kiểm
- tsc (2 lỗi cũ prisma/seed-*), nest build, eslint, prettier, CR = 0.
- jest `--findRelatedTests` các file đổi (đơn vị + spec QA): production-invoices 699 ca, skus, notifications, boss, work-queue đều đạt.
- Test tích hợp trên DB test (`test/integration/man-sep-*.integration.spec.ts`, 48 ca) + HTTP (`test/man-sep-quyen.e2e-spec.ts`, 9 ca):
  số xem trước khớp số mua thật sau duyệt ở cả 3 nguồn (kể cả lệnh đã có dòng mua đã ký, vật tư dùng ở 2 nguồn), rollback thật khi
  ghi lịch sử lỗi, SQL hàng chờ / gom 1 lần / SKIP LOCKED, quyền mọi vai. Xem trước lệnh 10 SKU: khoảng 57 ms. Hồi quy tồn chung / mua
  sắt 73 ca đạt.
- Review độc lập vùng tồn / mua: đường ghi 3 nguồn không đổi kết quả; các điểm review nêu đã sửa (regex id ở controller, "Mua thêm"
  trừ dòng đã ký, không đếm tồn 2 lần giữa các nguồn, đọc hàng loạt, cache theo nội dung dòng, bỏ id DB khỏi câu chữ).
- Lượt 2 tích hợp (`man-sep-xem-nhanh.integration.spec.ts` mới + bổ sung): lệnh trễ / sắp trễ các ca biên giờ VN, vật tư tới hạn, nguồn
  lỗi, cache 60 giây, khoá `specMissingLoadCont`, tin "để biết" qua nơi phát thật (đổi xưởng, mở chặn tổ), chọn dây / nệm, lệnh vừa đổi
  xưởng: 50 + 9 ca đạt.
- Nghiệm thu trên app thử (bản sao dữ liệu thật): dựng lệnh thật, Giám đốc duyệt - số xem trước khớp dòng mua thật 55/55 vật tư ngoài
  sắt; chặn số bộ / cont, lịch sử từ chối (lệnh thường, đợt gộp, SKU), tin sáng + nút gửi lại, 5 tin "để biết" không còn tới lẻ.
- Spec cũ `notifications.lenh-code.dot1-0512.spec.ts` thêm mock `user.findMany` (emit nay tra người nhận tin sáng); 3/3 đạt.
- Chưa chạy cả bộ `test:integration` / `test:e2e` ở máy (máy yếu) - xem CI sau khi push.
