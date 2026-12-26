# 26/12/2026 - Phương án cắt tính trước đã cũ: "Tạo lại" và "Tính lại" không còn kẹt

## Vì sao

Lệnh có phương án cắt tính trước khi Giám đốc duyệt. Duyệt xong mà bước tạo lệnh sản xuất của một SKU lỗi, hoặc bước duyệt phương án lỗi, rồi định mức
đổi hoặc cây lẻ bị lệnh khác lấy, thì lệnh kẹt hẳn:

- "Tạo lại" báo phương án đã cũ và không tạo lệnh sản xuất cho SKU còn thiếu.
- "Tính lại" từ chối vì còn SKU chưa có lệnh sản xuất.
- Màn Cắt sắt ghi phương án đó là "Đạt" nên không có nút "Tính lại". Lệnh không gộp thì bấm được cũng bị từ chối.
- Lệnh gộp mà phương án bị bỏ lúc còn SKU chưa có lệnh sản xuất (ví dụ "Nạp lại định mức") thì "Tạo lại" chỉ tính sắt cho đúng SKU vừa tạo lệnh, các SKU kia
  không có phương án, không giữ chỗ, không có dòng mua sắt.

## Nay

- **"Tạo lại" (Quản trị, Module nghiệp vụ > Lệnh sản xuất), SKU chưa có lệnh sản xuất:** tạo lệnh theo định mức đang dùng rồi xét phương án tính trước. Còn khớp với các lệnh sản xuất
  thì duyệt luôn. Không thì câu báo ghi "Đã tạo lệnh sản xuất cho SKU …", vì sao chưa duyệt được phương án và bước tiếp theo: còn SKU khác chưa có lệnh thì bấm
  "Tạo lại" cho SKU đó, đủ lệnh rồi thì vào Cắt sắt bấm "Tính lại". Vật tư của phương án chưa cấu hình Kho thì vẫn chặn, không tạo lệnh, kể cả khi phương án đã cũ.
- **Khi nào phương án cũ bị chặn duyệt:** khi cây lẻ / đoạn tồn không còn đủ, hoặc khi định mức / số bộ của lệnh sản xuất khác lúc tính.
  Định mức đổi sau khi lệnh sản xuất đã tạo thì phương án vẫn khớp lệnh, vẫn duyệt được. Có bản "Tính lại" xong mà tự duyệt lỗi thì duyệt bản đó.
- **Màn Cắt sắt:** mọi SKU đã có lệnh sản xuất mà phương án tính trước còn nháp thì ghi "Cần xử lý", có nút "Tính lại". Lần duyệt vừa lỗi thì hiện ngay, màn tự tải lại;
  chưa có lần duyệt nào báo lỗi thì đợi 60 giây. Số đỏ ở menu đếm cùng điều kiện.
  Lý do ghi ở dòng là đúng lỗi của lần duyệt gần nhất, có mã lệnh và SKU. Trên điện thoại, lý do nằm riêng ở chân thẻ.
- **Lệnh đã Kết thúc hết:** mọi dòng phương án chưa duyệt của lệnh (nháp, lỗi, treo) ẩn khỏi màn và không vào số đỏ, vì "Tính lại" cũng bị từ chối. Áp cho cả dòng tính cho cả lệnh
  và dòng tính riêng từng lệnh sản xuất.
- **Bấm "Tính lại" khi lượt trước còn tính:** báo đợi, không tạo lượt thứ hai, cả lệnh gộp lẫn lệnh đơn. "Tạo lại" lúc đó cũng không duyệt chen bản cũ. Lượt đã treo thì vẫn tính lại được.
- **"Tính lại" lỗi hoặc treo rồi làm lại được:** phương án mới được duyệt thì thay luôn dòng lỗi / treo, không còn dòng "Cần xử lý" thừa.
- **SKU bị huỷ trong lúc đang tính:** phương án tính xong không tự duyệt nữa (trước đây duyệt luôn, giữ và mua dư sắt của SKU huỷ). Admin nhận tin, dòng đó "Cần xử lý", bấm "Tính lại" ra đúng số.
- **Mọi SKU Kết thúc trong lúc đang tính:** không tự duyệt, không giữ / mua sắt.
- **Lệnh gộp không còn phương án nào:** "Tạo lại" cho đủ lệnh sản xuất rồi tính một phương án cho cả lệnh; còn thiếu thì nêu mã SKU thiếu.
- **Lệnh không gộp:** "Tính lại" chạy cho cả lệnh khi phương án đang kẹt là của cả lệnh, nên phương án mới thay được bản cũ.
- **Màn Lệnh sản xuất** tự tải lại sau khi "Tạo lại" tạo lệnh, lần bấm sau chọn đúng SKU còn thiếu.
- **Kiểm tra dữ liệu:** thêm mục "SKU đã duyệt chưa có lệnh sản xuất" (quá 15 phút), mức cao.
- Hướng dẫn trong app (Quản trị, nút "Tạo lại") thêm câu báo mới và cách xử lý.

## Chưa đổi, cần người quyết

"Tính lại" ra phương án vượt ngưỡng hao hụt thì luật đang có không cho tự duyệt, và app chưa có nút duyệt tay. Lúc duyệt lệnh lần đầu thì vượt ngưỡng chỉ là cảnh báo.
Lệnh rơi vào trường hợp này vẫn nằm ở "Cần xử lý". Bấm "Tạo lại" thì câu báo nói rõ phương án tính lại vượt ngưỡng và cần quản lý quyết định, không bảo bấm "Tính lại" nữa.

## Đã bấm thử

Trên bản sao dữ liệu, vai Admin, máy tính và điện thoại 375 px: lệnh gộp và lệnh đơn đi hết vòng "Tạo lại", "Tính lại" tới khi phương án mới được duyệt, số cây mua khớp phương án mới;
bấm "Tính lại" lần hai khi đang tính thì bị từ chối; lệnh đã Kết thúc không hiện ở Cắt sắt; phương án tính lại vượt ngưỡng thì "Tạo lại" báo cần quản lý quyết định.

Không migration, không biến môi trường mới.
