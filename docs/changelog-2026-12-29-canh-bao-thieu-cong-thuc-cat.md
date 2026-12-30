# Changelog 29/12/2026 — Cảnh báo vật tư tự làm chưa có công thức cắt (BE)

Vật tư nhóm con "Vật tư thành phẩm" (pat, chân nhôm...) chưa có công thức cắt thì lượt tính mua bỏ qua, trước đây không báo gì.

- `GET /material-yield-recipes/missing` (quyền xem công thức): vật tư có trong định mức đang dùng, hoặc trong định mức của lệnh chưa huỷ
  và chưa Kết thúc, mà không có công thức đang bật. Trả SKU, mã lệnh, số cần theo định mức (cả lệnh, không trừ phần đã làm) và cờ
  "có công thức nhưng đang tắt". Bản định mức nháp không tính.
- Route trên trả cả vật tư đã có công thức nhưng chưa bật "Theo tồn chung" (cờ `needsSharedPool`), chỉ tính dòng định mức không tick
  "đi kèm đan": các dòng này không đường mua nào tính.
- Kiểm tra dữ liệu, bước Định mức SKU: thêm phép kiểm `YIELD_RECIPE_MISSING` (mức cao) và
  `YIELD_RECIPE_NOT_SHARED_POOL` (mức vừa), cùng nguồn với route trên.
- Chỉ đọc. Không migration, không đổi số mua.

Giới hạn: khai công thức xong thì lệnh đã duyệt không tự tính mua lại. Bật "Theo tồn chung" phải nhập tồn đầu kỳ trước
(xem changelog-2026-12-07-ton-chung-chot-pat.md, mục "Việc ngày bật").
