# Changelog 04/12/2026 — Số mua sắt khi tính lại phương án cắt + khởi động lại giữa lượt tính (BE)

Nguồn: rà "Số mua và số tồn còn có thể sai" 04/12 (tái hiện bằng test trước khi sửa). Quyết định: IT đọc báo cáo, đồng ý cả 4
đề xuất (04/12 tối). Không migration, không biến môi trường mới, không đổi API / giao diện.

## Lỗi
- **A - Mua trùng sắt khi tính lại sau lúc Phôi đã xuất.** Khi duyệt phương án mới, số cây phải mua = số cây cần − tồn còn trong
  kho. Sắt Phôi đã xuất cho chính lệnh đã rời kho nhưng không được trừ khỏi số cây cần nên bị mua lại. Ví dụ: kho 100, lệnh cần
  100, Phôi xuất 40, tính lại → mua thêm 40 (đúng là 0). Gặp nhiều nhất khi huỷ một SKU của lệnh gộp đang sản xuất (phần mềm tự tính
  lại phần còn lại).
- **B - Tồn tự do bị trừ 2 lần nên mua thiếu.** Công thức cũ trừ "đã chốt" = số đặt + số ĐÃ NHẬN của dòng đã ký, trong khi phần
  nhận vượt (nằm tự do trong kho) đã được trừ như tồn khả dụng. Ví dụ: mua 100, nhận vượt 110, nhu cầu lên 120 → mua 0 (đúng 10).
  Hàng về đủ số thì không sai (được giữ riêng cho lệnh từ 18/11).
- **D - Khởi động lại giữa lượt tính của lệnh đã duyệt.** Bước tạo dòng mua ngoài sắt (vật tư tiêu hao / VTTP / chân nhôm) chạy
  sau khi tính sắt xong và chỉ nằm trong bộ nhớ, khởi động lại là mất. Phần dọn lượt mồ côi lúc khởi động chỉ báo lượt tính
  trước-PI, lượt của lệnh đã duyệt thành FAILED mà không ai được báo.

## Thay đổi
- `cutting-proposals/steel-net-requirement.util.ts` (mới): hàm thuần tính nhu cầu mua ròng của 1 lệnh × 1 loại sắt × chiều dài
  mua. Mỗi cây nằm đúng 1 ngăn:
  `phải mua = max(0, nhu cầu − đã xuất − đang giữ − đang về) − lấy thêm từ tồn tự do`.
  Cùng nguyên tắc 3 nguồn mua ngoài sắt đã dùng (`releaseOwnHoldsForRecompute`).
- `CuttingProposalsService.approve()`:
  - Chiều dài mua của mỗi loại sắt: đọc (sau khoá `stock_quant`, thứ tự khoá giữ nguyên) nhu cầu = tổng số cây chiều dài mua của
    mọi phương án đang hiệu lực của lệnh; đã xuất = tổng `consumedQty` giữ chỗ của lệnh (cả dòng đã nhả); đang giữ = phần còn giữ ở
    kho đang tính; đang về = dòng đã ký còn chờ về (số thực mua − đã nhận). Giữ thêm từ tồn tự do đúng phần còn thiếu, phần còn lại
    ghi vào dòng mua chưa ký. `buyBars` của dòng phương án nay = số phải mua thêm ở lượt duyệt này.
  - Bỏ `computeNetRequirementByMaterial` (cộng Σ `buyBars` − số đã chốt) và cổng chặn `buyBars` rỗng của dữ liệu trước 27/08 (nhu cầu
    nay lấy từ số cây, không cần `buyBars`).
  - Dòng cây lẻ (chiều dài khác chiều dài mua): giữ luật cũ (chỉ lấy từ kho, không mua bù).
  - "Nhu cầu giảm dưới số đã ký": báo khi còn dòng đã ký chưa về và phần còn cần < số cần lúc ký còn chờ về (người mua làm tròn lên
    không bị báo). Không còn thì đóng tin cũ như trước.
  - Luồng huỷ lệnh (`lowerSignedOnDrop`): số đích của dòng đã ký = phần còn cần + phần các dòng đó đã nhận.
  - Đã xuất nhiều hơn nhu cầu mới: không mua, sau commit báo `STEEL_OVER_ISSUED` (Kế hoạch, kể cả người vừa bấm, + thủ kho Phôi của
    kho đang tính; 1 tin / lệnh × loại sắt). Không tự tạo phiếu trả kho.
  - Sửa thêm sau QA review độc lập (vòng 2):
    - Lệnh đổi xưởng: hàng của lệnh còn giữ ở kho Phôi / Hàn xưởng cũ (chờ phiếu chuyển của lệnh) tính là "đang giữ", không mua
      lại. Quy tắc "kho đang chuyển" tách thành `isInTransitWarehouse` dùng chung với 3 nguồn mua ngoài sắt.
    - Sắt tổ cắt trả về kho (thủ kho đã xác nhận) trừ khỏi "đã xuất" (hàng đã vào tồn tự do qua sổ kho).
    - Luồng huỷ SKU (`lowerSignedOnDrop`): dùng tồn tự do TRƯỚC rồi mới đến dòng đã ký, để hạ dòng đã ký nhiều nhất. Luồng thường
      giữ thứ tự cũ (đang về trước tồn tự do).
    - Tin "nhu cầu giảm dưới số đã ký" giữ nghĩa cũ: "chỉ còn cần X (gồm phần đã nhận), đã ký mua Y".
    - `CUTTING_SOLVE_INTERRUPTED` đóng tay được (nút "Đã xử lý") và tự đóng khi huỷ cả lệnh; lệnh đã huỷ / đã xong thì không báo,
      không chạy lại bước mua.
    - `drainPool` đọc lại trạng thái dòng giữ chỗ trong khoá: dòng vừa bị nhả (lượt duyệt khác chạy song song) không bị rút.
- Lỗi D (mức 1):
  - `CuttingProposalsService`: dọn lượt mồ côi chuyển sang `onApplicationBootstrap` (giữ điều kiện `SOLVER_RECOVER_ON_BOOT`, bỏ qua
    khi test). Lượt neo lệnh bị ngắt → báo `CUTTING_SOLVE_INTERRUPTED` (Admin + Kế hoạch, "Bấm Tính lại"; tự đóng khi lệnh duyệt được
    phương án mới) rồi chạy lại bước tạo dòng mua ngoài sắt qua hook `registerInterruptedSolveFollowUp`. Hook lỗi chỉ ghi log.
  - `ProductionInvoicesService.onModuleInit`: đăng ký hook → `computeNonSteelPurchaseProposals` (lỗi thì tự báo Admin
    `NON_STEEL_PURCHASE_FAILED` như cũ).
- `notification-types.ts`: 2 loại mới `STEEL_OVER_ISSUED`, `CUTTING_SOLVE_INTERRUPTED`; `notifications.service.ts`: thêm vào nhóm
  hiển thị mã lệnh.

## Kiểm
- Test tái hiện `test/integration/so-mua-sat-tai-hien-0412.integration.spec.ts` (viết và chạy đỏ trên code cũ trước khi sửa):
  - Code cũ: 7 đỏ (tính lại sau khi xuất, đã ký + xuất, nhu cầu giảm sau khi xuất, xuất đúng lúc duyệt, nhiều SKU / 1 lệnh, nhận
    vượt, khởi động lại), 4 đối chứng xanh (hàng về đủ, nhận dở, hạ dòng đã ký khi huỷ, chốt có tick "đi kèm đan").
  - Sau sửa vòng 1: 11 đạt, 1 bỏ qua (chốt / pat trong định mức mảnh - lỗi C, chờ trả lời quản lý xưởng).
  - QA review độc lập vòng 1: "Không đạt" (đổi xưởng mua lại - Cao; trả sắt, luồng huỷ còn tồn, người nhận tin - Vừa). Tester thêm 7
    ca (đổi xưởng, trả sắt, huỷ còn tồn, người nhận thật, nghĩa tin nhu cầu giảm, đóng tay, lệnh đã huỷ) chạy đỏ trước khi sửa.
  - Sau sửa vòng 2: 18 đạt, 1 bỏ qua.
- Unit: `src/modules/cutting-proposals`, `production-invoices`, `notifications`, `stock` 50 bộ / 1428 ca đạt.
  Thử làm hỏng công thức 3 chỗ (bỏ trừ đã xuất, bỏ trừ đang về, bỏ điều kiện đang về khi báo nhu cầu giảm): test đơn vị đều đỏ.
- Tích hợp liên quan (n1-nhom1, cut-allocation, cut-bundle-race, bom-revision-immutability, thong-bao-cao-0412, reservation-own-pi,
  giu-cho-theo-kho, p1-kcs-cham): 128 đạt. HTTP `loi-muc4-2011`, `p1-kcs-quyen`, `thong-bao-dong-tay`: 103 / 103.
- tsc (chỉ 2 lỗi cũ seed), nest build, eslint, prettier sạch.

## Chưa làm / lưu ý
- Lỗi C (chốt / pat khai trong định mức mảnh không sinh dòng mua): chờ trả lời 10 câu của quản lý xưởng.
- Lỗi D mức 2 (lưu việc chạy nền vào DB, tự xếp lại lượt tính bị ngắt): làm khi chuyển sang máy riêng. Còn hở tới lúc đó: máy chủ
  khởi động lại khi phương án đã tính xong (DRAFT) nhưng chưa tự duyệt thì chưa ai được báo.
- Giới hạn biết trước (hiếm, chưa xử lý): tính lại ra chiều dài mua KHÁC chiều dài cũ (đơn đặt riêng) thì phần đã xuất / đang giữ ở
  chiều dài cũ không được trừ; giữ chỗ chiều dài 0 do hàng về theo dòng mua không có chiều dài (dữ liệu trước 26/08) không được đếm.
- Trước khi lên bản chính: rà chỉ đọc dữ liệu thật - lệnh nào đã bị mua trùng / thiếu theo lỗi A, B để Mua hàng xử lý tay dòng đã ký
  (phần mềm không tự sửa dòng đã ký).
- Phối hợp: chức năng "Tính cắt nháp" (làm sau) cũng sửa `approve()` - làm trên bản đã có thay đổi này.
