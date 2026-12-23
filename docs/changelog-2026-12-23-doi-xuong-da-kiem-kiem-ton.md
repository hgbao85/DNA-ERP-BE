# 23/12/2026 — Đổi xưởng rồi "Đã kiểm": kiểm tồn kho Phôi xưởng mới trước

## Vì sao

QA bắt được lỗi này khi nghiệm thu "Admin làm thay" (22/12). Lỗi có từ trước.

Ví dụ: lệnh chờ Giám đốc duyệt có phương án cắt **nháp** tính ở Xưởng Phú An, dùng cây sắt lẻ (chiều dài khác chiều dài mua) của
Kho Phôi Phú An. KHSX đổi lệnh sang Xưởng Phước An rồi bấm *Đã kiểm*. Khi đó *Đã kiểm* chỉ tắt nhãn "cần kiểm lại", không kiểm gì.
Tới lúc Giám đốc bấm *Duyệt* mới nhận 409 "Tồn kho đã thay đổi…", vì lúc duyệt phần mềm kiểm cây lẻ ở kho Phôi của xưởng MỚI.
Câu lỗi còn in mã kho nội bộ (vd `phoi-son-han-phoi-pha`), câu về đoạn tồn còn in số id kho.

Đây là hướng tối thiểu (a). Hướng đầy đủ là đổi xưởng thì phần mềm tự tính lại phương án theo tồn xưởng mới (việc "2b", phía
nghiệp vụ đã chốt 10/12). Việc đó **chưa làm**, còn chờ trả lời câu hỏi (`.claude/bao-cao/doi-xuong-da-kiem-2026-12-22/thiet-ke.md` mục 3, 6).

Không có migration, không có biến môi trường mới. Không đổi route / DTO, chỉ thêm 1 trường hợp 409.

## Luật mới

- Bấm *Đã kiểm* (KHSX / Admin) khi lệnh đang có cờ "cần kiểm lại" và phương án cắt của lệnh còn là **nháp** (chưa duyệt): phần mềm
  chạy đúng phép kiểm tồn chỉ đọc của lúc Giám đốc duyệt (cây lẻ + đoạn tồn), theo kho Phôi xưởng hiện tại của lệnh. Phú Tài thì
  kiểm theo kho xưởng cấp như cũ. Không đủ thì 409, cờ giữ nguyên, không ghi gì:
  `Chưa lưu được "Đã kiểm": phương án cắt của lệnh <mã> tính theo tồn <Xưởng cũ>, sang <Xưởng mới> không đủ - <SAT-004 cây lẻ 5850 mm: nháp dùng 5 cây, Kho Phôi Phước An nay còn 0 cây chưa bị giữ>. Cách xử lý: đổi lệnh về lại <Xưởng cũ>, hoặc nhờ Giám đốc bấm Từ chối lệnh để QLSX tính lại phương án theo <Xưởng mới>.`
  - Lệnh còn SKU *Chờ QLSX* (luồng cũ) và không SKU nào đã gửi Sếp / đã duyệt: câu cuối là `…hoặc bấm "Trả lệnh về" ở Lệnh sản xuất để QLSX tính lại theo <Xưởng mới>.` Lệnh lẫn SKU Chờ QLSX với SKU đã gửi Sếp / đã duyệt dùng câu nhờ Giám đốc Từ chối, vì "Trả lệnh về" chặn ca đó (sửa sau review 23/12).
  - Xưởng cũ lấy từ xưởng ghi trong phương án. Không có thì ghi "xưởng cũ".
  - Lệnh đã đổi về đúng xưởng đã tính phương án mà kho xưởng đó vẫn thiếu (tồn thay đổi, không do đổi xưởng):
    `Chưa lưu được "Đã kiểm": tồn kho <Xưởng> đã thay đổi từ lúc tính phương án cắt của lệnh <mã> - <lý do>. Cách xử lý: nhờ Giám đốc bấm Từ chối lệnh (hoặc "Trả lệnh về") để QLSX tính lại phương án với tồn mới.`
- Lệnh **đã duyệt**, lệnh không có phương án tính trước (luồng cũ), lệnh không còn cờ: như trước. Lệnh đã duyệt không kiểm tồn vì
  sắt đã giữ đi theo phiếu chuyển kho của lệnh.
- Câu lỗi tồn lúc gửi Sếp / Giám đốc duyệt (cổng chỉ đọc và cổng có khoá) nay ghi **tên kho** thay mã kho. Câu đoạn tồn ở kho Phôi
  xưởng khác ghi `nháp dùng đoạn tồn ở <Kho Phôi Phú An>, lệnh nay làm ở <Xưởng Phước An>`, không in số id. Không tra được tên thì
  ghi như cũ (`kho <mã>`, `kho Phôi của xưởng khác`). Cách kiểm, cách khoá, công thức tồn giữ nguyên.
- Kiểm ở *Đã kiểm* là đọc tức thời. Sau đó lệnh khác lấy mất cây thì cổng lúc Giám đốc duyệt vẫn chặn như cũ.
- Chưa làm: kiểm luật riêng của xưởng mới (máy Laser chỉ Phú An có, số cỡ đoạn / cây). Khung kiểm lại ở FE ghi rõ phần này
  người dùng tự xem.

## Code

- `src/modules/production-invoices/production-invoices.service.ts`:
  - `confirmCuttingRecheck`: cờ đang bật thì gọi `assertDraftStockFitsNewWorkshop` trước `updateMany`.
  - Hàm mới `assertDraftStockFitsNewWorkshop` (private): `findPreSolvedForInvoice`. Phương án DRAFT thì gọi
    `preSolvedStockShortReasonFor`, dựng câu 409 (tên xưởng cũ từ `solverOptions.workshopId`, xưởng mới từ dòng lệnh).
- `src/modules/cutting-proposals/cutting-proposals.service.ts` (chỉ vùng kiểm tồn nháp):
  - Hàm public mới `preSolvedStockShortReasonFor(cuttingProposalId, invoiceId)`, chỉ đọc, bọc `preSolvedStockShortReason`.
  - `preSolvedOddBarNeeds` trả thêm `warehouseName` (1 truy vấn tên kho).
  - 3 câu lỗi đổi sang tên kho / tên xưởng.
- Test mới:
  - `src/modules/production-invoices/production-invoices.doi-xuong-da-kiem.spec.ts`: 9 ca, AC-a1/a2/a3/a4/a8/a10 + chữ dự phòng + ca đổi về đúng
    xưởng đã tính (QA T1).
  - `src/modules/cutting-proposals/cutting-proposals.ten-kho-cay-le.spec.ts`: 17 ca. Gồm tên kho ở cổng chỉ đọc / có khoá, hàm
    mới, Phú Tài, đoạn tồn kho khác.
  - Viết trước, đỏ trên code cũ (19 đỏ / 6 xanh giữ hành vi), nay 25/25 xanh.

## FE (repo DNA-ERP)

`gomDotCat/RecheckBanner.tsx`:
- Khung "Lệnh vừa đổi xưởng" bỏ chữ "nhờ Admin", hướng dẫn thành gạch đầu dòng: kiểm tồn khi bấm, không đủ thì làm gì, phần mềm
  không kiểm luật cắt riêng.
- Hộp xác nhận nói sẽ kiểm tồn kho Phôi xưởng mới trước khi lưu.

## Kiểm tra

- `tsc` (chỉ 2 lỗi cũ ở `prisma/seed-*`), `nest build`, eslint, prettier, LF: qua.
- `jest --findRelatedTests` 2 file service (1 worker): 43 suite / 1244 test xanh. Sau khi sửa T1: 3 spec lệnh SX 317/317, 2 spec mới 26/26.
- Không chạy test tích hợp / e2e.
- QA nghiệm thu trên bản sao dữ liệu (`.claude/bao-cao/doi-xuong-da-kiem-2026-12-22/nghiem-thu.md`): đạt có điều kiện.
  - Đạt trên app thật: AC-a1 (tái hiện đúng lỗi cũ), a2, a3, a4 (có phiếu chuyển sắt), a6 (Phú Tài), a7 (cổng chỉ đọc), a8, a9 (khung + hộp
    xác nhận, desktop + 375 px), Admin làm thay.
  - Phủ bằng test đơn vị: a5 (đoạn tồn), a10 (lệnh chờ QLSX), cổng có khoá của a7.
  - Điều kiện: hướng dẫn trong app còn 3 chỗ "nhờ Admin" (FE `Guide/content/productionPlan.ts` dòng 273, 328, 435). Đã sửa 23/12, sau khi
    việc "Admin làm thay" xong với file này.
  - QA T1 (câu tự mâu thuẫn khi đổi về đúng xưởng đã tính): đã sửa.
  - QA T2 (bấm Đã kiểm đúng lúc người khác đổi xưởng thì lần đổi chen giữa không được kiểm; cổng lúc duyệt vẫn chặn): để sau.

## Ghi chú deploy

Không có migration, không có biến môi trường, không có việc sau deploy. Lệnh đang có cờ lúc lên bản: không cần làm gì.
`cutting-proposals.service.ts` còn thay đổi chưa commit của việc "Tin lượt Tính lại theo xưởng"
(`changelog-2026-12-23-tin-tinh-lai-theo-xuong.md`). Hai việc khác hunk, commit tách thì chọn hunk.
