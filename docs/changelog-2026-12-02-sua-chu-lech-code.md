# 02/12/2026 - Sửa chữ cho khớp code (phía BE: 2 ghi chú)

Nguồn: đợt review tài liệu hệ thống 01/12 đối chiếu với code. Chỉ đổi chữ mô tả, không đổi logic hay quyền.
FE cùng ngày: `DNA-ERP/docs/changelog-2026-12-02-sua-chu-lech-code.md` (6 chỗ chữ người dùng thấy).

## 1. Mô tả ô cấu hình bảng số cây/bó theo quy cách
- `system-config/dto/update-system-config.dto.ts` (`solverBundleFactorsBySpec`, mô tả Swagger): câu cũ ghi quy cách ngoài bảng "tính từng
  cây theo thông số MC Laser". Thực tế (`cutting-proposals.service.ts`, `findSteelSpecsOutsideBundleTable`): chế độ MC Tự động báo lỗi 400
  để KHSX bổ sung bảng; chế độ MC Laser + MC Tự động thì loại sắt đó cắt hết bằng MC Laser. Mô tả sửa theo đúng 2 trường hợp.

## 2. Ghi chú quyền QC_REVIEW:UPDATE của Phôi
- `common/constants/role-permissions.constant.ts`: ghi chú cũ tả route "Bù đủ" (`report-done`) và `qc-recheck`, hai route này đã gỡ.
  Ghi chú mới nói rõ đã gỡ và quyền giữ nguyên; chưa rà Phôi còn route nào cần `QC_REVIEW:UPDATE`, rà riêng trước khi bỏ.

## Kiểm
- `npx eslint` + `npx prettier --check` 2 file: sạch. `npx tsc --noEmit -p tsconfig.json`: chỉ 2 lỗi cũ ở `prisma/seed-*.ts`.
  `npx nest build`: đạt.
- Commit + push 02/12/2026 (tự deploy).
