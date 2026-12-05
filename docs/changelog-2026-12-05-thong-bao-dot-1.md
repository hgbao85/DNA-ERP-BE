# Changelog 05/12/2026 — Thông báo đợt 1 sau thử E2E trọn luồng (BE)

Nguồn: thử E2E trọn luồng trên giao diện 05/12 (0 Cao, 23 Vừa, ~60 Thấp); đợt này sửa nhóm thông báo + số đỏ. Không migration,
không biến môi trường mới. Mọi tham số tin mới đều tuỳ chọn và có câu dự phòng, nên tin cũ trong DB vẫn hiển thị như trước.
Phần giao diện ở changelog cùng tên của FE.

## Tin tự đóng khi việc xong
- **"SKU bị Sếp từ chối"**: đóng khi KHSX duyệt lại xong 2 nhánh / gửi lại Sếp, và khi Sếp duyệt.
- **"KCS chấm lỗi"**: mỗi tin gắn khoá theo lệnh + công đoạn + mảnh (hoặc cỡ đoạn + bước); đợt cùng khoá được chấm đạt (kể cả đợt bù)
  thì tin tự đóng. Đợt Cắt / công đoạn phụ có nhiều cỡ lỗi → mỗi cỡ một tin (để đóng đúng cỡ).
- **Lệnh huỷ cả lệnh**: đóng tin "cần mua" / "sắp về" / "Sếp đã duyệt mua" của mọi đề xuất mua thuộc lệnh. "Đóng phần thiếu" trên lệnh
  đã huỷ (hoặc chưa nhận gì) không còn phát "đề xuất mua đã đủ hàng".
- **"Phiếu chuyển kho bị từ chối"**: đóng khi lập phiếu mới hoặc kho đích nhận phiếu cùng lệnh + mảnh.

## Gộp tin, bớt ngập chuông
- **"Hàng về kho"**: gộp theo lệnh + ngày (1 tin, cập nhật nội dung mỗi lần nhận, ghi "Hôm nay đã nhận N dòng của lệnh này").
- **"KCS duyệt đạt"**: gộp theo lệnh + công đoạn + ngày, nội dung ghi số đợt đạt trong ngày.
- **"Xuất sắt cho Phôi"**: 1 phiếu xuất = 1 tin liệt kê từng loại sắt; tự đóng khi Phôi nhận đủ mọi đợt của phiếu.

## Người nhận đúng
- Tin bắt đầu / tạm dừng / tiếp tục / kết thúc lệnh: chỉ thủ kho kho Phôi + Hàn của xưởng làm lệnh, kho Sơn, và kho nhận thành phẩm
  của lệnh (không còn thủ kho kho thành phẩm khác, kho Phụ kiện). Tra lỗi thì rơi về cách cũ.
- Tin xuất đan: chỉ thủ kho kho nhận thành phẩm của lệnh (+ Điều phối đan).
- Tin đổi mốc lệnh gửi Mua hàng: chỉ người mua có vật tư trong lệnh (lệnh chưa có dòng mua / vật tư chưa giao người mua thì như cũ).

## Chữ trong tin
- Tên vật tư + đơn vị đúng thay mã / đơn vị cấu hình ("Sắt hộp 6zem: đã nhận 2 cây" thay "SAT-001: đã nhận 2 Mm") ở tin nhập kho,
  từ chối nhận, nhận vượt, nhu cầu giảm, số mua đặt lại, xuất sắt, Phôi nhận lệch, xuất dư, trả sắt thiếu, xuất vật tư TP / đóng gói.
- Số lệnh thay mã PI ở: QLSX mở chặn (bỏ ngoặc lồng, nêu tên mảnh / tên sắt), lệnh bị QLSX / Sếp từ chối (tính số lệnh trước khi xoá),
  xuất đan, booking thiếu hàng, phiếu chuyển kho. Nội dung tin bắt đầu / tạm dừng / kết thúc lệnh bỏ tiền tố mã PO.
- Tin KCS nêu công đoạn + mảnh / cỡ đoạn + số đạt / lỗi / thiếu ("QAK-901: KCS Hàn chấm lỗi 1 PB mảnh đan"); tin lỗi chuyền kiểm nêu
  số mảnh lỗi + link nháy đúng lệnh; tin phiếu chuyển kho nêu lệnh, hàng, kho đích.
- "Sếp từ chối SKU": "KHSX duyệt lại cả 2 nhánh định mức (số liệu đã nhập giữ nguyên)". "Sếp đã duyệt lệnh": "Chờ QLSX bấm Bắt đầu thì
  xưởng mới làm". Lý do trả định mức kết thúc bằng dấu chấm không còn ra "..".

## Sếp từ chối SKU (số đỏ về đúng người)
- `rejectByBoss` không xoá quyết định duyệt nữa: đặt `status / reason / reviewedAt` của review 2 nhánh về null (theo hướng dẫn trong app:
  số liệu định mức giữ, KHSX duyệt lại). Kết quả: số đỏ "Duyệt SKU" của KHSX đếm đúng, số đỏ Spec không tăng.

## Khác
- Admin đổi "Hao hụt tối đa" ở Cấu hình hệ thống cũng phát tin CUTTING_WASTE_DEFAULT_CHANGED (trước chỉ đường riêng của KHSX).
- `GET /production-orders` trả thêm `lsxCode` (số LSX của dòng SKU) — FE dùng cho băng "Lệnh đang tạm dừng".

## Kiểm
- Test đơn vị: 2 spec mới (`notification-types.dot1-0512`, `notifications.lenh-code.dot1-0512`) + cập nhật spec skus, qc-reviews,
  system-config, order-cancellation, issue-slips, warehouse-transfers, steel-issues, purchase-proposal-notify, material-yield-issues,
  packaging-issues, stage-handover, production-invoices, item-deadline-writer. Chứng minh đỏ trên code cũ: 14 ca. Lead chạy lại
  28 bộ / 1766 ca xanh; tsc (2 lỗi cũ seed), nest build, eslint 0 lỗi, prettier, LF.
- QA độc lập trên app bản sao (báo cáo `.claude/bao-cao/dot1-0512/qa/`, chỉ ở máy): Đạt có điều kiện — đi đủ Sếp từ chối SKU → số đỏ
  KHSX 2 / Spec không tăng / tin tự đóng khi gửi lại; 2 dòng hàng về → 1 tin "Hôm nay đã nhận 2 dòng" tên vật tư + "cây"; mở chặn
  / từ chối lệnh dùng số LSX; tin KCS lỗi câu mới + tự đóng khi lô sau đạt; Bắt đầu lệnh không tới thủ kho kho khác; đổi mốc chỉ
  tới người mua có vật tư; huỷ lệnh đóng tin "cần mua"; tab Pallet; chuông khổ hẹp; "..", câu Sếp duyệt, Hao hụt tối đa. 2 lỗi Vừa QA
  tìm khi đọc code đã sửa: phiếu xuất sắt nhiều lệnh → 1 tin mỗi lệnh (khoá phiếu + lệnh); tin "sắt đã xuất" cũ vẫn đóng theo đợt.
- QA chưa thử được trên app: gộp "2 đợt đạt" trong ngày, Hàn báo bù (kho đoạn âm của bản sao), "Đóng phần thiếu" trên lệnh huỷ,
  Sếp từ chối lệnh, tin xuất đan / booking thiếu / lỗi chuyền kiểm / KCS cắt nhiều cỡ — chỉ đọc code.

## Chưa làm (đợt sau)
- Tin phát lại khi thay phiếu / duyệt một phần (E26); tin hẹn đan / booking thiếu đóng theo nhịp nền (E28); số trên chuông đếm gì;
  tin cho tổ nhận khi giao; tin KHSX khi tạo PO; `passedQty` của tin KCS đạt gộp là của lượt gần nhất (không cộng dồn).
- Thấp QA ghi nhận: tin đổi Hao hụt tối đa ghi cứng "(KHSX)" sau tên người và không tới KHSX; tên vật tư trong tin chưa kèm quy cách;
  phiếu chuyển kho chỉ có vật tư bị từ chối rồi lập lại thì tin từ chối chưa đóng (mới đóng theo lệnh + mảnh); tin Sếp từ chối SKU
  vẫn tính vào "Cần xử lý" của Spec; hộp Gửi QLSX không còn hiện mã PO của khách; đếm đợt đạt có thể thiếu khi 2 KCS chấm cùng lúc.
