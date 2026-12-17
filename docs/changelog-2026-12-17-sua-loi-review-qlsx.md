# Changelog 17/12/2026 — Sửa 2 lỗi BE sau review màn Quản lý sản xuất (ước tính cắt sắt, đoạn 0 trong kiểu cắt)

Review màn QLSX trên app thử local (bản sao dữ liệu bản thử) tìm ra 4 lỗi mới; 2 lỗi ở BE dưới đây (2 lỗi còn lại ở FE, xem changelog
FE cùng ngày). Cả 2 đã tái hiện trên app trước khi sửa, có test tái hiện chạy đỏ trước.

## Q1 — Ước tính trước khi tính cắt lệch xa kết quả tính thật (MC Tự động)

**Triệu chứng:** màn *Tối ưu cắt sắt* (chip màu trên dòng SKU, khối "Đợt đang chọn" / cách xử lý) báo loại sắt "có thể vượt ngưỡng"
với hao hụt ước tính hơn 10 %, có loại báo "không tìm được cây riêng", trong khi bấm *Tính phương án cắt* thì cùng loại sắt đó đạt dưới
1 %. Người tính dễ chọn "chấp nhận hao hụt cao hơn" hoặc đặt cây riêng không cần thiết.

**Nguyên nhân:** lượt tính thật của MC Tự động gửi bộ giải số cây/bó RIÊNG theo quy cách sắt (`bundle_factors_by_material`; bộ giải cho
cắt tay tới "bó nhỏ nhất − 1" cây). Các lượt ước tính chỉ gửi hệ số bó chung + trần 5 cây cắt tay, nên loại sắt chỉ cần vài cây tới
hơn chục cây bị ép mua đủ 1 bó chung.

**Sửa:**
- `steel-spec-key.util.ts`: hàm mới `buildBundleFactorsByMaterial(materials, bảng, { splitMode, blockMissing })` — dùng chung cho
  lượt tính thật và lượt ước tính. Quy cách trong bảng → hệ số của quy cách; ngoài bảng → `null` ở chế độ 2 máy, không gửi khoá ở MC
  Tự động; `blockMissing` (chỉ lượt tính thật) vẫn chặn quy cách ngoài bảng như cũ.
- `cutting-proposals.service.ts`:
  - Lượt tính thật gọi lại hàm trên — hành vi giữ nguyên.
  - Hàm riêng mới `estimateMachineBody(config, machineParams, material)`: thân máy cho lượt ước tính 1 loại sắt = thân máy chung + số
    cây/bó của ĐÚNG loại sắt đó (chỉ MC Tự động / 2 máy). Dùng ở `getBatchFixOptions` (kiểm nhanh `exact()` + khoá nhớ, 2 lần giải
    "đặt cây riêng" / "đơn gấp") và `getBatchCandidates` kiểm bù chip (`verifyExactStandaloneWasteBatch`: mỗi loại sắt mang thân
    riêng, bỏ tham số thân chung).
  - `EXACT_CHECK_CACHE_VERSION` 3 → 4: bỏ kết quả chip SAI đã lưu ở bảng `cutting_exact_checks`.
- Ngoài phạm vi (chưa làm): `laser_sizes_by_material`, `max_sizes_per_bar_start` ở lượt ước tính.

## Q3 — Kiểu cắt ghi cả cỡ đoạn có 0 đoạn ("600×0")

**Triệu chứng:** bảng *Chia máy cắt*, phiếu cắt in theo máy và khối *Việc của máy* ở *Nhập sản lượng* ghi kiểu cắt dạng
"425×3 + 600×0 + 210×2", kèm nhãn bước của cỡ 0 đoạn ("600 Tán") — thợ cắt dễ hiểu nhầm.

**Nguyên nhân:** bộ giải trả `pieces_breakdown` có phần tử `count = 0`; lúc lưu phương án ghi nguyên vào
`cutting_proposal_pattern_segments.countPerBar = 0`; bảng chia máy đọc nguyên.

**Sửa:**
- `cutting-proposals.service.ts` (lưu phương án): bỏ phần tử `count <= 0` → dữ liệu mới sạch.
- `floor/cut-allocation-snapshot.ts` (danh mục kiểu cắt của bảng chia máy): lọc `countPerBar > 0` → phủ cả dữ liệu cũ đã lưu (bảng,
  nhãn bước, chi tiết ra, phiếu in, màn máy của thống kê). Không migration xoá dữ liệu cũ.

## Test

- Test tái hiện (đỏ trước khi sửa, xanh sau): `cutting-proposals.fix-options-bundle.repro.spec.ts` (Q1: khối cách xử lý + kiểm bù chip
  gửi đúng hệ số; quy cách ngoài bảng không gửi), `cutting-proposals.zero-segment.repro.spec.ts` (Q3 lưu),
  `floor/cut-allocation-zero-segment.repro.spec.ts` (Q3 đọc + ca đối chứng).
- `steel-spec-key.bundle-factors.spec.ts`: 5 ca cho hàm dùng chung.
- `cutting-proposals.service.spec.ts`: ca ghim phiên bản khoá nhớ đổi 3 → 4.

## Kiểm

- `npx jest --findRelatedTests` (các file src đổi + test mới): 59 suite, 1.878 test đạt.
- `npx tsc --noEmit`: chỉ 2 lỗi cũ ở `prisma/seed-*.ts`; `npx nest build` sạch; eslint, prettier sạch; mọi file LF.
- App thử local (bản sao dữ liệu bản thử, BE build mới): bảng Chia máy cắt 21 kiểu cắt / phiếu in 16 dòng không còn "×0"; đợt thử 2 SKU
  MC Tự động: khối ước tính từ "4 loại sắt có thể vượt 1 %" còn 2 loại, 2 loại còn lại khớp đúng kết quả tính thật (cây đặt riêng và
  hao hụt như lượt tính).

## Deploy

- Không migration, không biến môi trường mới.
- Sau deploy chip ước tính ở *Tối ưu cắt sắt* tính lại từ đầu (khoá nhớ phiên bản 4) — lần mở màn đầu tiên có thể chậm hơn vài giây.
