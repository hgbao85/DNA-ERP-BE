# Changelog 05/12/2026 — Thông báo + số đỏ menu, mức Vừa (BE)

Nguồn: rà số đỏ menu + thông báo chuông 04/12 (phần mức Cao đã làm ở changelog 04/12). Không migration, không biến môi trường mới.
Phần giao diện ở changelog cùng ngày của FE.

## Số đỏ menu
- **QLSX "Xử lý lệnh sản xuất" (M1):** không còn cộng số phương án cắt sắt cần xử lý tay (QLSX không có màn xử lý việc đó). Khoá
  mới `adminCuttingNeedsAction` (chỉ Admin) cho màn Cắt sắt ở Admin › Module nghiệp vụ.
- **Bán hàng "Quản lí đơn hàng" (S1):** `salesReadyToShip` nay là số ĐƠN (trước là số dòng SKU) còn hoạt động, có ít nhất 1 dòng chưa
  huỷ, chưa giao hết, đang ở Đóng gói / Hoàn thành. Loại SKU đã huỷ và đơn đã tắt / xoá.

## Thông báo
- **Tab "Cần xử lý" (V3):** `GET /notifications?view=action` = thông báo chưa đóng của người gọi, gồm việc cần làm (ACTION_REQUIRED)
  và thông báo khác mức Cảnh báo / Khẩn CHƯA ĐỌC. `GET /notifications/unread-count` thêm `actionCount` (cùng điều kiện). Giá trị `view`
  khác → 400 "Chế độ xem không hợp lệ (chỉ nhận: action)". Tham số cũ giữ nguyên.
- **"Lệnh cần lập lại mốc" (PI_TIMELINE_NEEDS_REPLAN):** đổi thành việc cần làm; tự đóng khi mốc của lệnh được đổi (sửa trực tiếp hoặc
  Giám đốc duyệt); có nút "Đã xử lý".
- **Link (V2, V4, T4):**
  - thêm link thay thế cho người nhận không mở được phân hệ chính: tin máy cắt ít việc / rảnh / tự kéo lệnh (Kế hoạch SX), huỷ
    lệnh (QLSX, Mua hàng), Giám đốc trả SKU (Spec, Kinh doanh), giao nhận giữa tổ (Giám đốc);
  - tin sáng lỗi gửi Admin nay mở trang Tình trạng hệ thống;
  - "tạo lệnh SX lỗi" có link tới Lệnh sản xuất ở Admin và câu hướng dẫn bấm "Tạo lại";
  - "KCS chấm lỗi" có link tới lệnh SX của tổ.
- **Câu chữ (V5a, V6, T2):**
  - tiêu đề "hàng chưa rõ PO" không còn "Kho Kho …";
  - "phương án cắt chưa dùng được" ghi mã SKU (không còn nhãn rỗng) và lý do tiếng Việt (thiếu định mức mảnh / quá thời gian / đã
    huỷ / lỗi chung), chi tiết kỹ thuật chỉ ghi log (`cutting-proposals/solve-failure-message.util.ts`);
  - 5 tin gửi / duyệt / trả lệnh hiện mã lệnh thay mã PI;
  - lý do kết thúc bằng dấu chấm không còn ra "..", lý do trống ghi "không nêu lý do".
- **T5:** Admin ghi đè định mức cũng đóng các tin "SKU cần làm định mức" như đường thường.

## Kiểm
- Unit: notifications, work-queue, sales-orders, skus, cutting-proposals, production-invoices 56 bộ / 1598 ca xanh (ca mới cho từng mục).
- tsc (chỉ 2 lỗi cũ seed), nest build, eslint 0 lỗi, prettier sạch, LF.
- App thử (bản sao dựng lại từ dna_erp_shot0212 + migrate deploy, xem sổ lỗi 05/12): Kinh doanh - số đỏ "Quản lí đơn hàng" 2 = chip "Sẵn sàng giao (2)", lọc ra đúng 2 đơn; chuông tab "Cần xử lý (1)" hiện cảnh báo huỷ lệnh, đọc xong rời tab; view=xyz → 400 câu tiếng Việt; QLSX: work-queue không còn cộng phương án cắt; Admin có khoá adminCuttingNeedsAction; QLSX mở link ?p=phoi-lenh-sx → tab "Tổng hợp lệnh SX" (không trắng); 375 px không cuộn ngang; mọi lời gọi API 200.

## Chưa làm / lưu ý
- Không làm: xoá 3 loại tin không còn dùng (T1), lọc tài khoản công nhân khỏi người nhận theo vai (T3), `notifyActor` của "hàng chưa
  rõ PO" (chờ xác nhận chủ đích).
- Tin "KCS chấm lỗi" gửi QLSX và tin giao nhận giữa tổ gửi Giám đốc: vai đó không có đúng tab, FE nay mở tab mặc định của vai (không
  còn màn trắng). Link thay thế không dùng được cho cùng phân hệ (luật trong `notification-links.spec.ts`).
- "Lệnh cần lập lại mốc" đóng khi mốc của bất kỳ SKU nào trong lệnh đổi.
- Câu lỗi khi duyệt phương án (`invoiceReadinessReason`) vẫn còn chữ "Solver lỗi: …" (lỗi API, không phải thông báo).
