# Changelog 18/12/2026 — Chặn lập 2 phiếu XK cho cùng một số vật tư (BE)

Lỗi mức Vừa tìm ra khi rà soát toàn bộ ngày 18/12. Đã thử sống trên bản sao dữ liệu. Phần FE xem changelog FE cùng ngày. Không có
migration, không có biến môi trường mới.

## Lỗi — Lập được phiếu XK thứ 2 cho cùng số vật tư khi phiếu thứ nhất còn chờ ký

**Triệu chứng:**
1. Thủ kho lập phiếu XK-A cho đủ số "Còn xuất" của một lệnh.
2. Cột "Còn xuất" vẫn hiện số cũ, nên thủ kho lập tiếp được XK-B cho cùng số đó.
3. Cả hai phiếu được in và ký, hàng giao hai lần theo giấy.
4. Xác nhận XK-A được, còn xác nhận XK-B mới bị chặn "vượt quá số còn có thể xuất". Lúc đó có phiếu giấy đã ký mà không ghi sổ được,
   tồn thực tế lệch sổ.

**Phạm vi:** báo cáo gốc chỉ nêu đóng gói và phụ kiện. Khi đọc code thấy thêm vật tư tiêu hao Hàn / Sơn và vật tư TP cũng bị:
- lúc lập phiếu chỉ kiểm tồn (đóng gói, phụ kiện) hoặc không kiểm gì (tiêu hao, vật tư TP);
- trần định mức chỉ kiểm lúc xác nhận;
- "Còn xuất" không trừ phiếu chờ ký.

Phiếu mảnh xuất đan và giao nhận tổ đã tính phiếu chờ ký từ trước nên không đổi.

**Sửa:**
- `IssueSlipsService.create` → `assertSlipQuotasInTx`, áp cho dòng đóng gói, phụ kiện, vật tư tiêu hao Hàn / Sơn và vật tư TP:
  - Số lập phiếu không được vượt: số còn xuất theo định mức − số trên các phiếu chờ ký khác − số ở dòng trước của chính phiếu này.
  - Số còn xuất theo định mức tính đúng như bước xác nhận: đóng gói là MIN(định mức, đã qua Chuyền kiểm) − đã xuất; các loại còn lại
    là định mức − đã xuất. Phiếu chờ ký của vật tư tiêu hao lọc theo cả công đoạn.
  - Giữ đúng khoá của bước xác nhận (`lockBusinessKey`), khoá theo thứ tự tăng dần.
  - Vượt thì trả 409, nêu mã phiếu chờ ký và số tối đa, ví dụ: `Vật tư VTK-001: theo định mức còn xuất 10, đang có 6 trên phiếu chờ ký
    XK-… - dòng này lập được tối đa 4, bạn nhập 5. Xác nhận hoặc huỷ phiếu chờ ký trước khi lập thêm.`
- Hàm mới ở 4 service: `slipQuotaKey(p)` và `remainingQuotaInTx(tx, p)` (cùng cách tính với `createInTx`).
- Kế hoạch xuất (`getBulkPlan` đóng gói / phụ kiện, `getIssuePlan` tiêu hao / vật tư TP):
  - Trường mới `pendingSlipQty`: số đang trên phiếu chờ ký.
  - `remainingToIssue` đã trừ phần chờ ký, tức là số còn lập phiếu được.
  - Hàm dùng chung: `src/common/utils/issue-slip-draft.util.ts`.
- Bước xác nhận phiếu giữ nguyên. Huỷ phiếu chờ ký thì phần đó được trả lại.

**Chưa làm:** phiếu sắt. Trần sắt tính theo giữ chỗ và chiều dài cây (`assertLengthCap`, pool giữ chỗ), cần xem riêng.

**Test:**
- 4 ca mới ở `issue-slips.service.spec.ts`: vượt khi có phiếu chờ ký → 409 nêu mã phiếu; lập đúng phần còn lại thì được; 2 dòng trùng
  trên 1 phiếu được cộng dồn; vật tư tiêu hao lọc theo công đoạn.
- 1 ca mới ở `packaging-issues.service.spec.ts` cho "Còn xuất" trừ phiếu chờ ký.
- Cập nhật mock cho các test cũ.

**Thử sống** (bản sao, đơn 64, Dây hàn VTK-001, định mức còn 10):

| Thao tác | Kết quả |
|---|---|
| Lập phiếu 6 | Được; "Còn xuất" thành 4, chờ ký 6 |
| Lập phiếu 5 | 409 |
| 1 phiếu có 2 dòng 3 + 2 | 409 |
| Lập phiếu 4 | Được; "Còn xuất" thành 0, chờ ký 10 |
| Lập phiếu 1 | 409 |
| Huỷ phiếu đầu | "Còn xuất" thành 6 |

Bước xác nhận phiếu chạy qua được phần định mức, tới bước kiểm tồn như cũ.

Thử thêm:
- Đóng gói (còn 8): lập 8 được, lập thêm 1 bị 409.
- Phụ kiện số lẻ (còn 3.54): lập 3, rồi 1 bị 409, rồi 0.54 được.
- Vật tư TP (còn 3): lập 2, rồi 2 bị 409, rồi 1 được.
- 2 yêu cầu lập phiếu gửi cùng lúc, chạy 4 vòng: mỗi vòng đúng 1 phiếu lọt, phiếu kia 409.
- Định mức giảm dưới số chờ ký (giảm số bộ trên bản sao): "Còn xuất" trả −4, lập thêm bị 409.

## Sửa sau QA (cùng ngày, sau khi pull)

QA phát hiện 3 lỗi mức Vừa trong đợt này:

1. **Khoá chết khi lập phiếu đúng lúc người khác xác nhận phiếu chạm cùng vật tư** (người lập nhận lỗi 500).
   - Nguyên nhân: bước lập xếp khoá trần theo chuỗi khoá, còn bước xác nhận khoá theo vật tư rồi theo dòng.
   - Sửa: `lockSlipQuotasInTx` khoá theo vật tư tăng dần rồi theo khoá, dùng chung cho cả 2 bước. Bước xác nhận khoá trước mọi khoá trần
     của phiếu (sau khoá giao nhận tổ, trước khi ghi dòng). `createInTx` khoá lại cùng khoá thì không phải chờ.
   - Hàm chung mới `slipQuotaOf(loại dòng, prepared)` trả khoá, vật tư, điều kiện tìm phiếu chờ ký và số còn xuất.
2. **Huỷ phiếu chờ ký ở màn đóng gói / phụ kiện, "Còn xuất" không trả lại cho tới khi F5:** sửa ở FE.
3. **Phiếu "vật tư TP theo công thức" (chân nhôm) chưa được chặn lúc lập:**
   - Thêm `slipQuotaKey` / `remainingQuotaInTx` ở `MaterialYieldRecipeIssuesService`, khoá theo (lệnh, công thức) như `createInTx`.
   - Phiếu chờ ký lọc theo lệnh + công thức.

Thử sống:
- Công thức 1, lệnh 76 (còn 1): lập 1 được, lập thêm 1 bị 409.
- Bản sao có sẵn phiếu chờ ký cũ XK-261207-004 đã dùng hết số của lệnh 75, nên lập thêm bị chặn.
- 6 vòng lập phiếu và xác nhận phiếu chạm cùng vật tư gửi đồng thời: không có lỗi 500 / deadlock. Xác nhận dừng ở bước kiểm tồn như bình
  thường.
