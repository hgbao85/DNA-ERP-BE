# Changelog 07/12/2026 — Sửa đợt 2 lỗi chạy thử E2E 05/12 (V13–V22, phía BE)

Phần FE ở changelog cùng tên của FE. Không migration, không biến môi trường mới.

## V13 — Xuất theo đơn hàng (mảnh): "Có thể chuyển" theo tồn thật
- `GET /warehouse-transfers/piece-transfer-plan` đọc kho của người gọi. Thủ kho: "Có thể chuyển" = min(số đã qua KCS chưa chuyển, tồn mảnh của
  kho mình − mảnh đang nằm trong phiếu chuyển chờ nhận từ kho đó); tồn một mảnh chia lần lượt cho các lệnh, không cộng trùng. Dòng mảnh kho
  mình không giữ thì không hiện. Admin / Giám đốc (không gắn kho) thấy như cũ.
- Câu lỗi khi lập phiếu chuyển mảnh dùng mã đơn hàng hiển thị thay mã PO thô.
- Lưu ý: tồn mảnh chỉ ghi từ 09/11/2026 — mảnh của lệnh cũ hơn chưa vào tồn thì không hiện cho thủ kho.

## V15 — Phiếu xuất booking
- Route mới `GET /booking-shipments/shipped?limit=` (mặc định 20, tối đa 50): booking đã xuất có số phiếu, mới trước; thủ kho chỉ thấy kho
  mình. Trả số booking, khách, số phiếu XK, ảnh phiếu ký, lúc xuất, người xuất, tổng số bộ thực xuất.

## V16 — Báo cắt vượt sắt đã nhận
- Câu chặn ngắn, dùng tên sắt: "Sắt <tên> của lệnh này đã báo cắt hết phần được phép (theo sắt đã nhận). Đếm lại số đoạn; đúng rồi thì báo
  QLSX mở chặn rồi báo lại." Chi tiết mm chỉ còn trong log. Không đổi luật 2 %.

## V17 — Câu lỗi lộ số nội bộ
- Báo công đoạn / sản lượng mảnh: "Mảnh <số>" → tên mảnh (kèm mã SKU), tên công đoạn tiếng Việt.
- Lệnh sản xuất (duyệt / đóng gói / lệnh xưởng / mảnh không thuộc định mức), đơn hàng bán: "SKU <số>" → mã SKU nhà máy.

## V18 — Kiểm trước khi "Bắt đầu" lệnh (chỉ cảnh báo, chốt 07/12)
- `GET /production-orders/:id/floor-start-check` thêm `cuttingRecheckRequired` (lệnh đổi xưởng, KHSX chưa bấm "Đã kiểm" phương án cắt) và
  `pendingPurchase` (hàng mua của lệnh còn chờ về, gộp theo vật tư + chiều dài cây; không tính dòng mua tồn chung). Chỉ tính khi lệnh chưa
  bắt đầu. Không chặn bắt đầu. Hàng mua tính theo cả lệnh (mọi SKU của lệnh), chưa tách theo SKU.

## V22 — "Hoàn tất lúc" ở Lịch sử đã mua
- Đề xuất mua chuyển sang "đã mua đủ" thì ghi giờ hoàn tất (= giờ dòng hoàn tất cuối); rời trạng thái đó thì xoá. Dữ liệu cũ: trả giờ dòng
  hoàn tất cuối khi đề xuất chưa có giờ.

## Kiểm
- tsc (2 lỗi cũ prisma/seed-*), nest build, eslint, prettier; jest 20 bộ / 1670 test liên quan đạt. Chưa chạy test tích hợp / e2e.
