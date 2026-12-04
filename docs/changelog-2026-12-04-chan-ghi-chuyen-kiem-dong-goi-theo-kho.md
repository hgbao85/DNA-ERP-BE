# Changelog 04/12/2026 — Chỉ thủ kho Thành phẩm đúng kho (hoặc Admin) được ghi chuyền kiểm / đóng gói (BE)

Nguồn: lỗi C3 (mức Cao) của đợt test toàn hệ thống 19/11, kiểm lại 04/12 bằng API thật và trên giao diện. Quyết định nghiệp vụ
04/12: **chỉ thủ kho Thành phẩm của đúng kho chứa hàng (kho thành phẩm của SKU) hoặc Admin** được ghi. Chỉ BE, không migration, không
đổi FE.

## Lỗi
- Ghi chuyền kiểm (`POST /production-invoices/:id/items/:itemId/transfer-check`) và ghi đóng gói nhập tay
  (`POST /production-invoices/:id/items/:itemId/packaging`) chỉ đòi quyền `PRODUCTION_INVOICE:UPDATE`. Quyền này nằm trong vai nền
  của mọi tài khoản văn phòng, còn service không kiểm vai, cũng không kiểm kho.
- Kết quả: Kế hoạch SX, Mua hàng, Quản lý vật tư, Kinh doanh, thủ kho Phôi, thủ kho của kho Thành phẩm khác đều ghi được qua API.
  Giao diện ẩn màn, nhưng gọi thẳng API thì được. Ví dụ trên bản sao: tài khoản Kế hoạch SX ghi 1 thùng đóng gói, tiến độ lệnh nhảy
  sang "Đóng gói".
- Huỷ lần báo đóng gói QR (`POST /ck-dg/packing/reports/:id/cancel`) chỉ chặn người có gắn kho khác kho SKU. Người không gắn kho huỷ
  được mọi lần báo, và SKU chưa chọn kho thì ai cũng huỷ được.

## Thay đổi
- Hàm dùng chung mới `production-invoices/fg-keeper.util.ts`: cho qua khi người thao tác có vai Admin, HOẶC có vai nhân viên kho
  (`WAREHOUSE_STAFF`) và kho đang làm (theo phiên đăng nhập) trùng kho thành phẩm của SKU. Còn lại trả 403 tiếng Việt:
  - SKU có kho: "Chỉ thủ kho của <tên kho> hoặc Admin được <ghi chuyền kiểm | ghi đóng gói | huỷ lần báo đóng gói> cho SKU này (nếu
    bạn phụ trách kho đó, đổi kho đang làm sang kho đó rồi thử lại)";
  - SKU chưa chọn kho thành phẩm: chỉ Admin, câu nhắc nhờ QLSX chọn kho.
- Áp vào 3 đường: ghi chuyền kiểm, ghi đóng gói nhập tay, huỷ lần báo đóng gói QR.
- Thứ tự kiểm:
  - Ghi chuyền kiểm, ghi đóng gói: 404 (không có lệnh / dòng) rồi đến kiểm quyền, sau đó mới tới các luật nghiệp vụ (SKU huỷ, xưởng,
    mảnh, vượt số). Vai sai luôn nhận 403, không nhận câu lỗi nghiệp vụ.
  - Huỷ lần báo: 404 → kiểm quyền → 409 "đã huỷ rồi" → lý do ngắn (400).
  - Ngoại lệ chấp nhận: lỗi dữ liệu gửi lên (400) và công tắc chuyền kiểm / đóng gói QR (400) đứng trước. Công tắc chặn cả Admin nên
    không ghi được gì.
- Không đổi:
  - đường công nhân quét QR (vai Chuyền kiểm / Đóng gói, lõi đóng gói dùng chung);
  - các route xem;
  - sửa ảnh lỗi chuyền kiểm (đã chỉ cho người ghi lần kiểm hoặc Admin);
  - các luồng khác cũng ghi số đóng gói: chuyển hàng SKU huỷ, đếm đầu kỳ, gán hàng "chưa rõ PO".
- Đổi chữ ký hàm: `recordTransferCheck` / `recordPackaging` nhận thêm `actor { roles, warehouseScope }`;
  `CkDgQrService.cancelPackingReport` nhận actor có `roles`. Đã sửa mọi chỗ gọi: controller, script dữ liệu thử phần B, 3 file test
  tích hợp.

## Kiểm
- Test HTTP mới `test/chuyen-kiem-dong-goi-quyen.e2e-spec.ts`, chạy app thật + DB test:
  - 9 vai × 3 đường × SKU có kho / chưa chọn kho, số hợp lệ và số sai luật;
  - vai đúng ghi thành công;
  - đổi kho đang làm (đăng nhập lại);
  - huỷ lần báo đã huỷ;
  - Kế hoạch SX thuần bị gán nhầm kho;
  - đọc lại DB sau mỗi lần bị chặn.

  Trên code cũ: 7 đỏ / 13 xanh, đỏ đúng chỗ lỗi (vai sai nhận 201 hoặc 400 nghiệp vụ thay vì 403). Sau sửa: 23/23.
- Unit: `fg-keeper.util.spec.ts` + ca quyền trong `production-invoices.service.spec.ts`, `ck-dg-qr.service.spec.ts`: 6 bộ / 320 test.
  Có ca chứng minh đường QR không bị kiểm thủ kho.
- Tích hợp chạy lại: `chuyen-kiem-dong-goi-qr` 5/5, `n1-nhom1` 13/13, `vi-tri-kho-load-cont` 6/6.
- `tsc` (chỉ 2 lỗi cũ ở `prisma/seed-*.ts`), `nest build`, eslint, prettier sạch; file LF.
- QA review độc lập: "Đạt có điều kiện", 3 điểm đã sửa trong lần này:
  - kiểm quyền trước 409 khi huỷ;
  - đòi vai nhân viên kho;
  - câu gợi ý đổi kho.
- Thử trên giao diện (bản sao dữ liệu):
  - Kế hoạch SX gửi lệnh đóng gói: trước sửa 201 (số đã đóng 0 → 1), sau sửa 403 và số giữ nguyên;
  - thủ kho đúng kho bấm nút "Đóng gói" vẫn ghi được (1 → 2).

## Ghi chú deploy
- Chỉ BE. Không migration, không biến môi trường mới.
- Trước deploy, đếm chỉ đọc trên dữ liệu mới nhất:
  - (a) SKU của lệnh đang chạy có kho thành phẩm rỗng;
  - (b) mã kho của SKU đang chạy không có trong bảng kho, hoặc không thủ kho nào đang giữ.

  Nếu có thì chỉ Admin ghi được cho SKU đó: chọn / sửa kho cho SKU hoặc gán thủ kho trước. Bản sao 23/11: 6 SKU đang chạy, (a) = 0,
  (b) = 0.
- Kho đang làm lấy theo phiên đăng nhập: thủ kho vừa được gán kho phải đăng nhập lại (hoặc đổi kho) mới ghi được.
