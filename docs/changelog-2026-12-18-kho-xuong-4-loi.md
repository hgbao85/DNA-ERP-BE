# Changelog 18/12/2026 — Sửa 3 lỗi kho / xưởng sau rà soát (BE)

Các lỗi mức Vừa tìm ra khi rà soát toàn bộ ngày 18/12. Lỗi thứ 4 của đợt này nằm ở FE, xem changelog FE cùng ngày. Không có migration,
không có biến môi trường mới.

## 1. Xác nhận chuyển kho đúng lúc kho gửi "Đổi nơi nhận"

**Triệu chứng:** thủ kho nhận bấm "Xác nhận" đúng lúc kho gửi bấm "Đổi nơi nhận". Lượt xác nhận vẫn qua, nên hàng và giữ chỗ của lệnh vào
kho cũ, trong khi phiếu ghi kho mới.

**Nguyên nhân:** `confirm()` / `reject()` đọc phiếu ngoài transaction, và câu ghi chỉ có điều kiện `status: PENDING`, không có kho đích.

**Sửa:** `warehouse-transfers.service.ts` thêm `toWarehouseId` (kho đích đã đọc) vào điều kiện ghi của `confirm()` và `reject()`.
`changeDestination()` vốn đã có điều kiện này. Không khớp thì trả 409 "… vừa đổi nơi nhận … tải lại phiếu".

**Thử sống:** trên bản sao, giữ khoá dòng phiếu trong DB, đổi nơi nhận trong lúc lượt xác nhận đang chờ. Kết quả: lượt xác nhận bị 409,
phiếu vẫn chờ nhận ở kho mới. Xác nhận phiếu bình thường vẫn qua.

## 2. Huỷ báo lắp ráp sau khi đã chuyền kiểm / đóng gói

**Triệu chứng:** sofa 5 bộ: lắp 5 → chuyền kiểm 5 → đóng gói 5, rồi huỷ lần báo lắp. Kết quả "lắp 0/5 nhưng đóng gói 5/5".

**Nguyên nhân:** `cancel()` huỷ thẳng, không khoá, không đối chiếu bước sau. Chuyền kiểm hàng gỗ bị giới hạn theo số bộ đã lắp
(`assemblyReadyCap`).

**Sửa:** `assembly-records.service.ts` `cancel()` chạy trong transaction:
- giữ khoá lắp ráp và khoá chuyền kiểm của từng mảnh (`transfer-check:<dòng>:<mảnh>`, cùng khoá thủ kho / đợt QR dùng), khoá theo thứ tự
  mảnh tăng dần;
- đọc lại trạng thái lần báo;
- với mỗi mảnh, cộng số đã dùng = đã chuyền kiểm + đợt QR chờ KCS + KCS bỏ;
- số bộ còn lại sau huỷ phải đủ cho phần đã dùng, không đủ thì 409 nêu tên mảnh và số bộ cần.

**Thử sống:** dòng 204 trên bản sao: đã lắp 2 bộ, mảnh "Mặt bàn gỗ" đã chuyền kiểm 2.
- Huỷ 1 bộ → 409.
- Thêm 1 lần báo rồi huỷ đúng lần đó → được, còn 2 bộ.
- Huỷ lại lần đó → 409 "đã huỷ rồi".

## 3. Huỷ báo đóng gói sau khi hàng đã xuất booking (lúc tắt Vị trí kho)

**Triệu chứng:** bật `CK_DG_QR_ENABLED` mà tắt `VI_TRI_KHO_ENABLED` thì thủ kho thành phẩm huỷ được lần báo đóng gói sau khi hàng đã lấy
vào cont hoặc đã xuất. Hậu quả là "đã đóng" thấp hơn "đã xuất", và tổ đóng gói báo thêm được đúng số đó.

**Nguyên nhân:** `assertCancelKeepsBinStockInTx` thoát ngay khi Vị trí kho tắt.

**Sửa:** `vi-tri-kho.service.ts`: khi Vị trí kho tắt vẫn so số đã đóng còn lại với số đã lấy vào cont / đã xuất theo booking (cùng nguồn
`loadFlows`), không đủ thì 409. Không khoá ô vì không có ô.

**Thử sống:** chưa làm, vì bản sao chưa có lần báo đóng gói nào. Có unit test.

## Test

- 3 ca mới cho huỷ báo lắp ráp.
- Thay ca "công tắc tắt: không kiểm gì" bằng 3 ca mới cho Vị trí kho tắt.
- Cập nhật điều kiện ghi trong test chuyển kho.
- Toàn bộ test BE qua.
