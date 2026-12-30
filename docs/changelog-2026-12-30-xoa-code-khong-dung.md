# Changelog 30/12/2026 — Xoá code không còn dùng (BE)

Chỉ xoá phần không đường nào gọi tới. Không đổi API, không migration, mọi route giữ nguyên (kể cả route chỉ trả câu báo cho app bản cũ).

- **Giữ đoạn sắt ngay lúc tính** (`SegmentStockService.holdForProposal`): không còn chỗ gọi từ 08/12, khi chốt chỉ giữ lúc Sếp duyệt.
- **`assertWarehouseScope` cũ của phiếu mua:** việc kiểm kho khi nhận hàng nằm ở `purchase-receipts.service.ts` từ 05/11.
- **Cảnh báo thứ tự mốc cũ** (`timelineWarnings`).
- **Khuôn dữ liệu đầu vào không route nào dùng:** `FloorQueueQueryDto`, `SendStepGroupDto`, `ReverseFloorReportDto`, `ReceiveSteelIssueDto`, `SubmitStepBundleDto`.
- Khoảng 15 hàm / hằng nhỏ không ai gọi, cùng các ca test chỉ kiểm chính những hàm đó.
- 31 file. Sản phẩm bớt 351 dòng, thêm 1. Test bớt 64 dòng, thêm 11.

Giữ lại dù ít dùng: `bossApprove` (nhiều test tích hợp dựa vào), migration, seed, công tắc tính năng, việc chạy theo giờ.

## Khi deploy

Không cần làm gì.
