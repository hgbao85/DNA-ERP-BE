# 21/12/2026 — Chống trùng VPP, cổng cây lẻ lúc Sếp duyệt, bỏ 2 trang quy trình công khai

## 1. Văn phòng phẩm nhập/xuất chống gửi trùng (rà soát 18/12 mục T2)

- Lỗi cũ: mạng chập chờn tự gửi lại hoặc bấm 2 lần thì nhập kho bị cộng 2 lần.
- `POST /office-supplies/:id/adjust` nhận header `Idempotency-Key`, theo quy ước chung 20/11 (`common/utils/idempotency.util.ts`):
  - Cùng khoá, cùng nội dung: trả tồn hiện tại, không ghi bút toán thứ 2.
  - Cùng khoá nhưng khác vật tư, số, loại hoặc người: 422.
  - Bản trùng đang chạy song song: 409.
- Không bắt buộc gửi khoá: client cũ không gửi vẫn chạy như trước.
- **Migration `20261221100000_vpp_chong_trung`:** thêm cột `office_supply_ledger_entries.idempotencyKey` (nullable) và unique index. Chỉ thêm cột, chạy lại được.
- FE `OfficeSuppliesPage`: nút Nhập/Xuất gửi khoá qua `useRetrySafeKey`. Mất mạng rồi bấm lại cùng nội dung thì dùng lại khoá cũ.

## 2. Cổng cây lẻ có khoá lúc Sếp duyệt (rà soát 18/12, mục 3 cắt sắt)

- Lỗi cũ: 2 lệnh tính trước dùng chung 1 cây lẻ được Sếp duyệt cùng lúc thì cả 2 qua cổng sớm (cổng này chỉ đọc). Lệnh sau đã APPROVED và có lệnh SX, rồi `approve()` mới báo 409. Phương án cắt kẹt ở DRAFT, Phôi bị chặn xuất sắt, và nút "Tạo lại" báo 409 mãi.
- Hàm mới `CuttingProposalsService.assertPreSolvedOddBarsInTx` chạy trong CÙNG transaction ghi APPROVED (`approveItem` và `approveBatch`):
  - Khoá đúng dòng tồn mà `approve()` khoá (`stock_quant FOR UPDATE`, theo kho, vật tư rồi chiều dài).
  - Trừ thêm cây lẻ của phương án tính trước KHÁC mà Sếp đã duyệt SKU nhưng còn DRAFT (đã duyệt, chưa giữ chỗ xong).
  - Thiếu cây thì báo 409 trước khi ghi gì.
- Tách phần tính "cây lẻ nháp dùng" thành `preSolvedOddBarNeeds`, dùng chung cho cổng sớm và cổng có khoá.

## 3. Huỷ lệnh theo SKU — thử sống hạ dòng mua vật tư bỏ

Thử trên bản sao, lệnh gộp PI 117:
- Sếp duyệt huỷ SKU PB-SP2.
- Dòng mua vật tư 47 (không SKU nào còn dùng) về 0 và đóng.
- Các dòng còn dùng được tính lại theo SKU còn lại.
- Phương án cắt được tính lại và tự duyệt.

## FE (cùng đợt)

- Xoá `/flowsanxuat` và `/flowdinhmuc` (2 trang quy trình mở không cần đăng nhập), `src/app/_lib/serveDocPage.ts` và khối `outputFileTracingIncludes` trong `next.config.mjs`.
- Vẫn giữ 2 file HTML trong `docs/` vì trang Hướng dẫn còn dẫn nguồn tới.
