# 19/12/2026 (tối) - Lỗi Thấp rà soát 18/12 + 4 điểm Sang review phiếu sắt

## Sang review phiếu sắt (19/12)
- **L1 - ô giữ chỗ không ghi chiều dài (0) dùng chung cho mọi chiều dài**
  - Lúc xác nhận (`drainPool`): rút ô đúng chiều dài trước, ô 0 sau (khoá vẫn theo thứ tự cũ).
  - Lúc lập phiếu: trần "giữ chỗ cây L" = ô L + phần ô 0 chưa bị phiếu chờ ký của chiều dài khác chiếm (kể cả dòng trên của chính phiếu).
- **L2 - lập phiếu sắt kiểm tồn thật** của đúng chiều dài ở kho xuất, trừ cây trên phiếu chờ ký (mọi lệnh) - như đóng gói / phụ kiện.
- **L3** - lệnh chưa có giữ chỗ nào: câu báo thêm "Lệnh chưa có sắt loại này giữ chỗ (chưa mua về, hoặc đang giữ ở kho xưởng khác) - hàng về rồi mới lập phiếu."
- **L4 (FE XuatSatPage)** - số liệu tự cập nhật thì xoá câu đỏ cũ dưới ô nhập (giữ câu "Đã thêm").
- API kế hoạch xuất sắt: `remainingToIssue` không còn âm khi giữ chỗ giảm dưới số chờ ký.

## Lỗi Thấp rà soát 18/12
- Định mức: dòng đơn đã huỷ không còn chặn gỡ tick màu dây / nệm / vải gỗ (`skus.service.ts`).
- Tải file Kế hoạch SX: lệnh gộp huỷ 1 SKU thì chỉ ghép dòng SKU còn sống ("Số bộ" không cộng SKU huỷ); huỷ hết vẫn báo lệnh đã huỷ.
- "Nạp lại định mức" ghi có điều kiện (RELEASED + PENDING + đúng bản cũ) - bấm "Bắt đầu" chen giữa thì 409, không đổi định mức lệnh đã bắt đầu.
- Chuyền kiểm / đóng gói: kiểm SKU đang chạy lại dưới khoá dòng lệnh trong transaction.
- Hàng SKU huỷ: lọc cùng màu dây / nệm ở BE trước `take: 50`.
- Nhập đan: thủ kho Thành phẩm phụ chỉ nhập cho lệnh giao về đúng kho mình (cùng luật màn KhoNhapDanPage).
- Tính cắt nháp: tạo lệnh (gộp / riêng) lấy khoá `cutting-batch-solve:<id>` như "Tính"; "Kết quả đã tính" trả đủ lượt đang tính + nháp, lượt lỗi giữ 30 mới nhất.

## Chưa làm (để lại)
- V1 "Nạp lại định mức" không tính lại dòng mua ngoài sắt - chạm Mua hàng, chờ Sang.
- Thông báo theo họ kho / "Đề xuất mua đã đủ hàng" gửi mọi người mua - phần Mua hàng.
- Cổng cây lẻ lúc Sếp duyệt không khoá (cần đồng thời, hiếm); văn phòng phẩm chống gửi trùng (cần migration); 2 trang quy trình mở không cần đăng nhập (cần chốt bỏ hay giữ).

## Thử sống bản sao
- L1: ô 6200 hết + ô 0 đã bị phiếu 6050 chiếm -> lập 6200 bị chặn; xác nhận 6200 rút đúng ô 6200, phiếu 6050 vẫn xác nhận được.
- L2: giữ chỗ còn 1 cây 6000 nhưng kho 0 cây -> chặn lúc lập. L3: lệnh không giữ chỗ -> câu mới. Kế hoạch không âm (0 thay vì -1).
