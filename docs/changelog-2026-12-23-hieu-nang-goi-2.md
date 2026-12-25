# Hiệu năng gói 2: gỡ truy vấn lặp theo từng lệnh ở tiến độ Phôi, kế hoạch đan, danh sách lệnh SX (23/12/2026)

Gói 2 của bản đề xuất sửa hiệu năng sau đợt rà màn 23/12 (gói 1: `changelog-2026-12-23-hieu-nang-goi-1.md`).
Chỉ đổi cách nạp dữ liệu, **không đổi công thức, không đổi API, số liệu trả ra giữ y hệt**. Chỉ là BE, FE không đổi.

## Đổi gì

- **Tiến độ Phôi theo lô** (`steel-issues.service.ts`, `getPhoiProgressBatch`). Đây là nền của Xem nhanh Giám đốc, Bảng mốc,
  Đồng bộ Phôi–Hàn, Xem các tổ, năng lực theo ngày.
  - Trước: mỗi lệnh (và mỗi công đoạn phụ của lệnh) gọi lại `loadPlanSurplus` (1–6 truy vấn) với cùng danh sách lệnh con;
    `systemConfig` đọc lại mỗi lệnh.
  - Nay:
    - `loadPlanSurplus` gọi 1 lần cho mọi lệnh con của cả lô rồi chia theo lệnh;
    - `systemConfig` đọc 1 lần;
    - các hàm con nhận dữ liệu nạp sẵn qua tham số tuỳ chọn.
  - Đường 1 lệnh (`getPhoiProgress`, `getStepProgress`) không đổi.
  - Gọi gộp lỗi thì ghi log và từng lệnh tự nạp như cũ.
- **Kế hoạch xuất đan theo lô** (`weaving-issues.service.ts`, `getIssuePlanBatch`):
  - 1 bộ tra kho dùng chung cho cả lô;
  - PI của lệnh nạp sẵn trong truy vấn lệnh;
  - kho nguồn nhớ theo (PI, cần Hàn, cần Sơn) thay vì theo từng lệnh;
  - `weavingSourceOf` có thêm tham số tuỳ chọn; không truyền thì chạy như cũ.
- **Bộ tra kho theo xưởng** (`stock/workshop-warehouse.util.ts`):
  - thêm bộ nhớ theo từng lần tạo bộ tra cho `workshopHasPaint`, kho dùng chung của `kindWarehouseOf` và kho gốc;
  - thêm `preloadWorkshopOfPis` (nạp xưởng của nhiều lệnh SX bằng 1 truy vấn, cùng điều kiện `workshopIdOfPi`).
- **Danh sách lệnh SX** (`production-invoices.service.ts`, `findAll`): `fetchActiveBomRevisionIds` gọi 1 lần cho cả trang thay vì 1 lần mỗi lệnh. `findOne` không đổi.
- **Không làm trong gói này:** mục 2.4 (kế hoạch xuất phụ kiện theo lô). Phần đó chạm tồn khả dụng và nằm ở phần kho; IT phía kho làm (chốt 24/12).

## Số đo (bản sao DB: 157 lệnh SX, BE chạy ở máy, header `Server-Timing`)

| API | Truy vấn trước → sau | Thời gian trước → sau |
|---|---|---|
| Xem nhanh Giám đốc (cache trống) | 1.486 → 87 | 942 → 308 ms |
| Bảng mốc (`/milestone-board`) | 1.482 → 82 | 948 → 258 ms |
| Đồng bộ Phôi–Hàn (`/piece-sync-board`) | 831 → 43 | 887 → 272 ms |
| Tiến độ Phôi 40 lệnh (`phoi-progress/batch`) | 219 → 14 | 276 → 113 ms |
| Kế hoạch đan 60 lệnh con (`weaving-issue-plan/batch`) | 249 → 17 | 246 → 52 ms |
| Danh sách lệnh SX 100 dòng | 103 → 7 | |
| Xem các tổ › Phôi (`/floor/stage-progress?stage=PHOI`) | 99 → 69 | |

Số truy vấn của các API lô nay gần như không tăng theo số lệnh. Xem các tổ › Phôi còn 69 truy vấn ở phần riêng của màn này (`floor-stage.service.ts`); để lần sau.

## Kiểm

- **So số liệu thật trước / sau trên bản sao DB:** chụp 29 phản hồi API trước khi sửa và sau khi sửa, bỏ các trường giờ tạo (`generatedAt`…). Kết quả **29 / 29 giống hệt từng byte**. Gồm:
  - 2 trang danh sách lệnh;
  - tiến độ Phôi 157 lệnh chia 4 lô + 12 lệnh gọi riêng;
  - Bảng mốc (KHSX, QLSX), Đồng bộ, Xem nhanh;
  - Xem các tổ Phôi / Hàn / Sơn;
  - Năng lực;
  - kế hoạch đan của mọi lệnh con (3 lô).

  Trước khi sửa đã chụp 2 lần liên tiếp bằng code cũ để chắc kết quả ổn định (giống hệt).
- **Test mới của tester** (chạy đỏ trên code cũ đúng lý do gọi lặp, xanh sau sửa):
  - `steel-issues.phoi-batch-query.spec.ts` 3 ca;
  - `weaving-issues.plan-batch-query.spec.ts` 3 ca;
  - `production-invoices.list-query.spec.ts` 3 ca.
  - Mỗi tệp có 1 ca so kết quả lô với gọi riêng từng lệnh trên dữ liệu có phương án duyệt, công đoạn phụ, đoạn dư.
- **Test liên quan:**
  - `jest --findRelatedTests` mọi tệp đổi của gói 1 + 2: 139 bộ / 3.883 test đạt;
  - test tích hợp trên DB test: 6 tệp / 76 test đạt (`man-sep-xem-nhanh`, `p1-kcs-cham`, `thong-ke-nhap-kcs-tin`, `bo-hang-doi-xong-phoi`, `dieu-phoi-dan`, `loi-c-ton-chung-xuong`).
- **Kiểm tĩnh:**
  - `tsc --noEmit`: chỉ 2 lỗi cũ ở `prisma/seed-*.ts`;
  - `nest build` đạt;
  - eslint, prettier sạch;
  - CR = 0.
- **QA review độc lập:** xem mục dưới.

## QA review độc lập

**Kết luận: đạt có điều kiện, không có lỗi Cao.** Đã xử lý hết các mục, trừ 1 mục Thấp để sau.

**QA đã xác nhận đúng:**
- Đoạn dư của 1 lệnh chỉ đến từ phương án phủ lệnh đó (kể cả phương án gộp nhiều lệnh SX, dòng lấy từ kho, lệnh cắt tiếp / huỷ).
- `buildPhoiNeedIndex` không phụ thuộc thứ tự dòng.
- Đường lỗi giữ như cũ.
- Đường chặn báo vượt không đổi.
- Bộ nhớ của bộ tra kho an toàn (không có bộ tra nào sống lâu hơn 1 lượt, chỗ ghi bảng kho không dùng bộ tra).

**Đã sửa theo góp ý:**
- **(Vừa) Test so số còn lỏng.** Thêm ca so lô với đường 1 lệnh cũ (`getPhoiProgress` + `getStepProgress`) trên dữ liệu khó:
  - 1 phương án phủ lệnh của 2 lệnh SX, lệnh chủ nằm ở lệnh SX kia;
  - đoạn dư lấy từ kho chia nhiều lệnh;
  - lệnh huỷ cắt tiếp, lệnh huỷ hẳn.
- **(Thấp) 1 lệnh SX có dòng thuộc 2 xưởng (dữ liệu cũ).** `preloadWorkshopOfPis` không nạp sẵn lệnh SX đó, để `workshopIdOfPi` tự tra y như đường 1 lệnh. Có test (2.2-e).
- **(Thấp) Test đan đủ 2 xưởng.** Thêm ca 2 lệnh SX ở 2 xưởng (có và không có kho Sơn); bản giả kiểm điều kiện truy vấn.
- **(Thấp) Spec cũ `weaving-issues.service.spec.ts` hết phủ đường tra xưởng.** Thêm PI vào lệnh giả của các ca lô.
- **(Thấp) Ca đọc cấu hình.** Đổi thành "đọc đúng 1 lần".
- **(Thấp) Chú thích đặt sai chỗ** ở `production-invoices.service.ts`. Đã sửa.

**Để sau (Thấp):**
- `plan-surplus.util.ts` lọc danh sách phủ bằng `filter` lặp cho mỗi khoá. Nay danh sách là của cả lô nên số phép so tăng theo tích hai bên.
- Đo hiện tại không thấy chậm (Bảng mốc 948 → 258 ms). Khi dữ liệu thật lớn thì nhóm theo phương án bằng `Map` (không đổi kết quả).

**Sau khi sửa theo QA:**
- `jest --findRelatedTests` mọi tệp đổi: 139 bộ / 3.886 test đạt;
- chụp lại 29 phản hồi trên bản sao DB: vẫn 29 / 29 giống hệt bản trước khi sửa.

## Ghi chú deploy

Không có migration, không biến môi trường mới. Deploy chung với gói 1 thì theo ghi chú của gói 1 (gói npm `compression`, migration chỉ mục).
