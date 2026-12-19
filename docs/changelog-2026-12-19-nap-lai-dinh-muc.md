# 19/12/2026 - "Nạp lại định mức" tính lại phương án cắt + dòng mua (rà soát 18/12 V1)

## Lỗi
QLSX bấm "Nạp lại định mức" (lệnh chưa Bắt đầu, có bản định mức ACTIVE mới) chỉ đổi `bomRevisionId` của lệnh. Dòng mua ngoài sắt đã
tính theo bản cũ lúc Sếp duyệt và phương án cắt chưa duyệt (DRAFT/FAILED) tính theo bản cũ đều giữ nguyên.

## Sửa (production-orders.service.ts resyncBom + production-invoices.service.ts afterBomResynced)
- Đang có lượt tính phương án cắt (CALCULATING) của lệnh / PI -> 409 "chờ tính xong rồi nạp lại".
- Trong cùng transaction với lần đổi định mức: phương án cắt DRAFT/FAILED của lệnh / PI -> SUPERSEDED + nhả giữ chỗ (nếu có).
- Sau khi đổi (best-effort, lỗi chỉ log):
  - có phương án bị bỏ -> tính lại phương án như lúc Sếp duyệt (PI gộp: theo PI, PI thường: theo lệnh), tính xong mới tính dòng mua;
  - không có -> tính dòng mua ngay.
  - Dòng mua tính với `lowerSignedOnDrop` (giảm thì hạ cả dòng đã ký, như huỷ lệnh theo SKU).
- ProductionInvoicesService đăng ký việc chạy sau qua `registerBomResyncedFollowUp` (module Lệnh đã phụ thuộc module Lệnh SX, không
  gọi ngược trực tiếp được).

## Chưa làm
Vật tư bị BỎ HẲN khỏi định mức: dòng mua cũ vẫn còn. 3 hàm tính mua (tiêu hao, pat/VTTP, chân nhôm) chỉ ghi vật tư có trong phần mình
tính, mà 1 PI chỉ có 1 đề xuất mở chung mọi nguồn - muốn hạ đúng phải gom nhu cầu mọi nguồn trước. Để việc riêng.

## Thử sống bản sao (lệnh 133, PI 144)
- Phương án 251 (DRAFT) -> SUPERSEDED; phương án mới 253 tính lại theo bản định mức mới và tự duyệt.
- Dòng mua vật tư 40 (giả bản cũ cần 5) -> 16 theo bản mới.
