# 23/12/2026 - Hàng đóng gói đầu kỳ không tính vào mức chặn KCS chuyền kiểm

- Trước: lệnh có hàng đóng gói đầu kỳ (`PackagingRecord.isOpening`) mà vẫn đang sản xuất bị chặn đóng các bộ cuối, vì số đầu kỳ cũng bị so với số bộ đã qua KCS chuyền kiểm.
- Nay (nghiệp vụ chốt 22/12): mức chặn theo KCS chỉ tính hàng lệnh tự làm. Hàng đầu kỳ được bỏ ra như hàng nhận từ SKU đã huỷ. Vẫn không đóng vượt số lượng lệnh.
- Áp dụng cho cả nhập tay của thủ kho (`recordPackagingEntry`) và màn quét (`packingDetail`), dùng chung `sumPackedNotMadeByOrder` (tên cũ `sumPackedFromTransfers`).
- Câu báo chặn ghi rõ số bộ đầu kỳ hoặc nhận từ SKU đã huỷ.
- Không migration, không biến môi trường, FE không đổi.
