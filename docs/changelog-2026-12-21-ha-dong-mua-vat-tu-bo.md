# 21/12/2026 - Hạ dòng mua của vật tư lệnh không còn dùng (phần còn thiếu của "Nạp lại định mức")

## Lỗi
3 hàm tính mua ngoài sắt (tiêu hao, VTTP theo mảnh, chân nhôm) chỉ ghi vật tư có trong phần mình tính. 1 lệnh chỉ có 1 đề xuất mở
chung mọi nguồn (cả sắt), nên vật tư bị BỎ HẲN khỏi định mức (Nạp lại định mức) hoặc chỉ SKU vừa huỷ dùng (huỷ lệnh theo SKU, lệnh gộp
còn SKU chạy) vẫn còn nguyên dòng mua.

## Sửa
- `production-invoices/drop-unneeded-purchase.util.ts` - `dropUnneededNonSteelLines`:
  - gom vật tư lệnh còn dùng ở MỌI nguồn: ngoài sắt (`loadMaterialIdsUsedByOrders`: tiêu hao, VTTP theo mảnh, công thức, tồn chung)
    + mọi loại sắt từng nằm trên phương án cắt của lệnh (phần sắt do luồng phương án cắt tự lo, không đụng);
  - dòng mua mở của vật tư ngoài tập đó -> tính lại như nhu cầu 0 (`planPurchaseRecompute`): chưa ký về 0 / đóng; đã ký chỉ hạ khi
    `lowerSignedOnDrop` và báo người mua (PURCHASE_DEMAND_DROPPED); bỏ qua dòng tồn chung.
- `computeNonSteelPurchaseProposals` thêm `dropUnneeded`, chỉ chạy khi cả 3 nguồn đã tính xong không lỗi (thiếu 1 nguồn thì hạ nhầm).
  Bật cho: Nạp lại định mức, 2 chỗ huỷ lệnh theo SKU.
- Phiếu sắt (Sang review L1): câu chặn theo giữ chỗ chiều dài nêu thêm lý do "phần giữ chỗ chung đã dành cho phiếu chờ ký chiều dài khác".

## Thử sống bản sao (lệnh 133, PI 144, Nạp lại định mức)
- Dòng vật tư 47 (không thuộc định mức) NEW 3 -> 0, đóng (PURCHASED). Dòng còn dùng / sắt 33, 34 / VTTP 453 giữ nguyên.
- Dòng đã ký vật tư 49 (PURCHASING, 5) -> số cần mua 0 + thông báo người mua "chỉ còn cần 0 Kg, đã ký mua 5".
- Test BE 6822 qua, e2e 288 qua, lint 0 lỗi.
