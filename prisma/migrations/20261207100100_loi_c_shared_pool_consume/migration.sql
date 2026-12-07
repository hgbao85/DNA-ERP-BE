-- Lỗi C phần 1 (07/12/2026), M3: bút toán Hàn báo mảnh trừ tồn chung chốt / pat. Tách migration riêng (thêm giá trị enum).
ALTER TYPE "StockLedgerRefType" ADD VALUE 'SHARED_POOL_CONSUME';
