# Changelog 19/12/2026 — Chặn lập 2 phiếu XK sắt cho cùng số cây (BE)

Phần còn lại của đợt "phiếu xuất trùng" 18/12: changelog đó ghi phiếu sắt chưa làm. Phần FE xem changelog FE cùng ngày. Không có migration.

**Triệu chứng:**
- Thủ kho Phôi lập phiếu XK sắt cho đủ số cây còn được xuất.
- Màn vẫn hiện số cũ nên lập thêm được phiếu thứ 2 cho cùng số cây.
- Phiếu sau chỉ bị chặn lúc xác nhận, khi đã in và ký giấy.

**Nguyên nhân:** lúc lập phiếu, dòng sắt chỉ kiểm theo phương án. Trần theo giữ chỗ (`drainPool`) và trần theo từng chiều dài
(`assertLengthCap`) chỉ chạy lúc xác nhận, và không trừ phiếu chờ ký.

**Sửa:**
- `IssueSlipsService.slipQuotaOf` thêm dòng `STEEL`, có thể có 2 trần:
  1. **Theo giữ chỗ của lệnh** (phương án duyệt sau mốc giữ chỗ): tổng giữ chỗ còn lại của (lệnh, loại sắt), cùng số "Còn được xuất" của
     màn xuất sắt (`SteelIssuesService.slipRemainingByReservationInTx`), trừ cây trên phiếu chờ ký cùng lệnh + loại sắt.
  2. **Theo chiều dài cây** (phương án có cây lẻ hoặc nhiều chiều dài): số cây phương án cần ở chiều dài đó − đã xuất
     (`slipRemainingByLengthInTx`, cùng cách tính `assertLengthCap`), trừ cây trên phiếu chờ ký cùng chiều dài.
  - Phương án duyệt trước mốc giữ chỗ và chỉ có 1 chiều dài: không có trần lúc lập (giữ như cũ).
  - Câu 409 nêu rõ "theo giữ chỗ của lệnh" hoặc "cây <dài>mm theo phương án cắt", kèm mã phiếu chờ ký.
- Khoá: dùng chung `lockSlipQuotasInTx` (xếp theo vật tư). Khoá `steel-slip:*` chỉ để các lượt lập phiếu đi tuần tự; bước xác nhận vẫn
  khoá dòng lệnh và giữ chỗ như cũ.
- Kế hoạch xuất sắt (`GET production-invoices/:id/steel-issue-plan`):
  - Trường mới `pendingSlipBars`; `remainingToIssue` đã trừ cây chờ ký.
  - Mỗi chiều dài trong `lengths` thêm `pendingBars`.

**Test:**
- 3 ca ở `issue-slips.service.spec.ts`: vượt theo giữ chỗ; vượt theo chiều dài; phương án cũ không chặn.
- 1 ca ở `steel-issues.service.spec.ts`: kế hoạch trừ phiếu chờ ký.

**Thử sống** (bản sao):

| Trường hợp | Thao tác | Kết quả |
|---|---|---|
| PI 142 (1 chiều dài, còn 1 cây) | Lập 1 | Được |
| PI 142 | Lập thêm 1 | 409 "theo giữ chỗ của lệnh" |
| PI 99 (6050mm cần 1 cây, 6200mm cần 2 cây lẻ, giữ chỗ còn 2) | Lập 6050 × 1 | Được |
| PI 99 | Lập 6050 × 1 nữa | 409 "cây 6050mm theo phương án cắt" |
| PI 99 | Lập 6200 × 2 | 409 "theo giữ chỗ của lệnh, tối đa 1" |
| PI 99 | Lập 6200 × 1 | Được |

Để thử được PI 99, em bật "Bắt đầu" cho lệnh này thẳng trong DB bản sao.

## Kiểm thêm (cùng ngày) và lớp chặn thứ 3

Khi thử xác nhận phiếu trên bản sao:
- Phiếu cây 6050mm của PI 99 lập được nhưng không bao giờ xác nhận được. Lý do: cây 6050 chưa có hàng giữ chỗ (chưa mua về), nên
  `drainPool` báo lỗi lúc xác nhận.
- Phiếu treo đó còn chiếm tổng giữ chỗ, làm thủ kho không lập được phiếu 6200 hợp lệ.

**Thêm lớp 3:** giữ chỗ dùng được cho **đúng chiều dài cây ở kho xuất** (ô chiều dài đó + ô không ghi chiều dài, đúng kho). Đây là cùng
cách `drainPool` chọn lúc xác nhận, trừ phiếu chờ ký cùng chiều dài. Không đủ thì chặn ngay lúc lập. Câu báo:
`Kho chưa có cây <dài>mm giữ cho lệnh này (chưa mua về, hoặc đang giữ ở kho xưởng khác) - hàng về rồi mới lập phiếu.`

Thử sống thêm:

| Thao tác | Kết quả |
|---|---|
| Xác nhận phiếu sắt PI 142 | Được, sắt ghi "đã nhận", kế hoạch về "đã xuất 1 / còn 0 / chờ ký 0" |
| Xác nhận phiếu 6200 của PI 99 | Được |
| Huỷ phiếu treo 6050, lập lại 6050 | Bị chặn ngay lúc lập |
| Phiếu 3 dòng, 2 loại sắt, 3 lệnh | Lập được; lập lại bị 409; xác nhận ghi đủ 3 lần xuất |
| 4 vòng, mỗi vòng 2 lượt lập đồng thời cùng lệnh + loại sắt (còn 1 cây) | Mỗi vòng đúng 1 phiếu lọt, tổng chờ ký luôn 1 |
