# 23/12/2026 — Tin của lượt "Tính lại theo xưởng" về đúng QLSX đã tính

QA thấy khi nghiệm thu "Admin làm thay" (22/12), lỗi có từ trước. QLSX tính phương án cắt MC Tự động (chưa có xưởng). KHSX, hoặc Admin
làm thay, chọn xưởng rồi bấm *Tính lại theo xưởng*. Lượt mới ghi người tính là người bấm. Vì thế khi lượt đó tính ra mà không dùng được,
bị *Trả lại*, hoặc tự huỷ vì Kinh doanh đổi đơn, tin báo lại về KHSX / Admin. Hai vai này không có nút Tính, còn QLSX thì không biết gì.
Người bấm *Trả lại* còn tự nhận tin của chính mình.

Không có migration, không có biến môi trường mới, không đổi API, FE không đổi.

## Nghiệp vụ đã chốt (23/12, theo đề xuất)

- Lượt tính lại hỏng / bị trả lại / tự huỷ: báo **đúng QLSX đã tính phương án ban đầu**.
- Lượt tính lại không dùng được: **người bấm tính lại cũng nhận** cùng tin đó, để khỏi ngồi chờ.
- Lượt tính lại tính xong và dùng được: tin "đã tính xong" **giữ như cũ**, gửi người bấm tính lại. QLSX không nhận.

## Thay đổi

| Tin | Lượt tính lại theo xưởng: trước | Nay |
|---|---|---|
| `CUTTING_SOLVE_FAILED` "Phương án cắt chưa dùng được" (cả khi máy chủ khởi động lại giữa lượt) | người bấm tính lại | QLSX đã tính phương án gốc + người bấm tính lại |
| `CUTTING_DRAFT_RETURNED` "Phương án cắt bị trả lại" | người bấm tính lại (kể cả khi chính họ bấm Trả lại) | QLSX đã tính phương án gốc; người bấm Trả lại không tự nhận tin |
| `CUTTING_DRAFT_CANCELLED` "Nháp tính cắt đã huỷ" (Kinh doanh huỷ dòng / đổi số bộ) | người bấm tính lại | QLSX đã tính phương án gốc |
| `CUTTING_SOLVE_DONE` "Đã tính xong phương án cắt" | người bấm tính lại | không đổi |

Lượt QLSX tự tính (không qua tính lại) giữ nguyên người nhận cho cả 4 tin.

Code (`src/modules/cutting-proposals/cutting-proposals.service.ts`):

- *Tính lại theo xưởng* (`reworkForWorkshop`) ghi người tính phương án gốc vào `solverOptions.solverOwnerId` của lượt mới.
  `requestedById` vẫn là người bấm. Khoá này truyền qua tham số nội bộ thứ 3 của `requestForBatch`, không có trong DTO.
- Thêm hàm `solverOwnerIdOf(requestedById, solverOptions)`: trả `solverOwnerId` nếu có, không thì trả `requestedById`.
- `supersedeDraftInTx` trả người nhận = người tính gốc. Nhờ đó tin *Trả lại* và tin tự huỷ (gọi từ `sales-orders.service.ts`) tự đi
  đúng người.
- `notifySolveFinished`, nhánh không dùng được: gửi cho người tính gốc, kèm `alsoNotifyIds` = người bấm khi hai người khác nhau.
- `returnBatchSolve` truyền `actorId` khi phát tin *Trả lại*.
- Sửa 3 chú thích sai: "báo QLSX tính lại" mà code không báo, "lượt mới ghi người bấm = KHSX", và một đoạn chú thích bị dán đôi.

`src/modules/notifications/notification-types.ts`:

- `CuttingSolveNotificationParams` thêm `alsoNotifyIds?: string[]`.
- Người nhận của `CUTTING_SOLVE_FAILED` = `[requestedById, ...alsoNotifyIds]`.
- Sửa chú thích 3 loại tin.

Không đưa `workshopId` vào nội dung tin. Lý do: bộ lọc "QLSX theo xưởng" sẽ loại mất QLSX gốc nếu người đó gắn xưởng khác với xưởng
vừa chọn.

## Giới hạn còn lại

- Lượt tính lại tạo **trước** bản này không có `solverOwnerId`, nên vẫn báo người bấm như cũ (nháp tồn tại ngắn, không chuyển dữ liệu cũ).
- QLSX đã tính mà tài khoản đã khoá thì tin *Trả lại* / tự huỷ không tới ai (máy chủ ghi cảnh báo). Tin "không dùng được" vẫn tới
  người bấm tính lại. Chưa có đường báo QLSX khác: chờ quản lý xưởng quyết nếu cần.
- KHSX bấm tính lại thì lúc tính xong nhận 2 tin ("đã tính xong", "chờ tạo lệnh"). Giữ như cũ theo câu 3.

## Kiểm tra

- Test mới `src/modules/cutting-proposals/cutting-proposals.tin-tinh-lai-theo-xuong.spec.ts`, 12 ca. Trên code cũ có 6 ca đỏ vì sai
  người nhận; sau khi sửa 12/12 xanh.
- Spec các module `cutting-proposals`, `notifications`, `sales-orders`, `data-health` (dot1): xem báo cáo Lead.
- `tsc --noEmit` (chỉ 2 lỗi cũ ở `prisma/seed-*`), `nest build`, eslint và prettier trên 2 file đã sửa.

## Thử tay (app thử, tài khoản QLSX A, KHSX B)

1. A tính phương án MC Tự động cho 1–2 SKU. B chọn xưởng rồi *Tính lại theo xưởng*, sau đó *Trả lại* kèm lý do. A nhận "Phương án cắt
   bị trả lại"; B không nhận.
2. Như bước 1, nhưng thay vì *Trả lại*, để lượt tính lại tính xong rồi cho Kinh doanh huỷ dòng / đổi số bộ của SKU đó. A nhận "Nháp
   tính cắt đã huỷ".
3. Lượt tính lại ra không dùng được thì cả A và B nhận "Phương án cắt chưa dùng được". Ca này khó tạo bằng tay, đã phủ bằng test đơn vị
   (ca 2, ca 6).
