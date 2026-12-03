# Changelog 02/12/2026 — Tiến độ lệnh theo ngày (BE)

## Vì sao

Các tổ Phôi / Hàn / Sơn vẫn tự lập bảng Excel theo từng lệnh (mỗi dòng là đoạn sắt hoặc mảnh, mỗi ngày tách sáng / chiều, cột
tổng, còn thiếu, %) rồi chụp ảnh gửi nhóm chat 1–2 lần mỗi ngày. ERP đã có sổ ghi từng lần báo sản lượng nhưng chưa có cách xem
"theo ngày", nên chưa thay được các bảng đó.

## Đã đổi

API mới, chỉ đọc:

`GET /api/v1/floor/stage-progress/:stage/:productionInvoiceId/daily` (stage = `PHOI` | `HAN` | `SON`)

- Quyền: `FLOOR_REPORT` xem; vai và xưởng kiểm giống `GET /floor/stage-progress/:stage/:productionInvoiceId`: QLSX / Giám đốc /
  Admin xem mọi tổ, tài khoản tổ chỉ xem tổ mình (khác thì 403 "Bạn không xem được sản lượng của tổ này"); QLSX gắn xưởng chỉ xem
  lệnh xưởng mình. Tổ sai → 400, lệnh không có → 404 "Không tìm thấy lệnh sản xuất".
- Trả `{ productionInvoiceId, stage, days[], rows[] }`; mỗi dòng có `key`, `step`, thông tin loại sắt + chiều dài hoặc mảnh,
  `cells[{ day, morning, afternoon }]`, `total`.
- Luật (chốt 02/12/2026):
  - Ô ngày = **số tổ báo** (gồm phần KCS chưa chấm), không phải số KCS đạt.
  - Buổi theo giờ Việt Nam: trước 12:00 là sáng, từ 12:00 là chiều (làm tối tính vào chiều).
  - Lần báo bị QLSX huỷ (dòng đảo, số âm) trừ vào đúng ngày / buổi của lần báo gốc.
- Nguồn số:
  - Sổ `FloorReport`: Phôi = báo cắt (công đoạn Cắt) + công đoạn phụ (Uốn / Dập / Đục lỗ / Tán / Tóp đầu / Xẻ / Nhấn) + mảnh Phôi
    báo thẳng; Hàn / Sơn = báo mảnh của đúng tổ.
  - Riêng Phôi: thêm sổ `PieceStepBatch` (mảnh Phôi khai công đoạn, ví dụ mảnh pat Cắt → Đục lỗ), khoá dòng `p<pieceId>:<step>`.
  - Các cỡ đoạn cùng loại sắt, cùng chiều dài, cùng công đoạn gộp chung 1 dòng.

File: `src/modules/floor/floor-stage-daily.ts` (mới, hàm gom số thuần), `floor-stage.service.ts` (`daily`),
`floor.controller.ts` (route), kèm test `floor-stage-daily.spec.ts` (mới), `floor-stage.service.spec.ts`,
`floor.controller.spec.ts` (ma trận quyền).

## Kiểm tra

- `npx tsc --noEmit` (chỉ 2 lỗi cũ ở `prisma/seed-*.ts`), `npx nest build` sạch, eslint + prettier sạch trên file đổi.
- Jest: 3 spec, 101 test xanh (gom số: sáng / chiều quanh 12:00, qua nửa đêm UTC, dòng đảo về ngày gốc, huỷ hết thì bỏ dòng, đợt bị
  xoá, gộp cỡ trùng, chiều dài lẻ, lọc tổ, thứ tự dòng, mảnh Phôi theo công đoạn; quyền: KCS 403, tổ khác 403, 404, QLSX khác xưởng).
- Gọi thật trên app thử (bản sao dữ liệu): Hàn / Sơn / Phôi ra đúng từng lần báo; tổ Hàn xem Sơn 403; KCS 403; tổ sai 400;
  lệnh không có 404.

## Deploy

- Không migration, không biến môi trường mới. Đi cùng màn "Tiến độ theo ngày" ở FE (cùng ngày).

## Giới hạn đã biết

- Chỉ có số từ khi ERP có sổ ghi từng lần báo (12/10/2026); lần báo trước đó không có ngày.
- Bảng chỉ có số khi xưởng báo sản lượng trên ERP (quét QR / màn thống kê). Tổ còn báo bằng Excel thì bảng trống.
