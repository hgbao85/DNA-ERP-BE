# 22/12/2026 - Số lẻ cho vật tư tính theo đơn vị đếm (cái, tấm, gói…)

## Vì sao

Lúc chạy thử, phần mềm ghi số lẻ cho hàng đếm: "Bì zipper còn thiếu 1.053,57 cái", nhận kho 4,06 cái nệm, tồn 137,64 cái vít.
Nguyên nhân: số cần mua cộng hao rồi để nguyên số lẻ, số lẻ đi tiếp vào đơn đặt nhà cung cấp, số nhận, số xuất và tồn kho. Cách sửa
đã được phía nghiệp vụ xác nhận 22/12 (9 câu) và IT phía mua hàng – kho chọn trước đó (16/12).

## Luật mới

- **Hàng đếm:** vật tư có đơn vị nằm trong danh sách đơn vị đếm (mặc định 19 đơn vị: Cái, Con, Tấm, Thùng, Bộ, Cuộn, Cây, Tờ, Nhãn,
  Hộp, Lon, Chân, Đôi, Can, Dây, Bình, Hũ, Đoạn, Gói; Admin sửa ở Cấu hình hệ thống › "Mua hàng & kho"). Kg, lít, m, mm giữ số lẻ.
  Ô "Làm tròn khi mua" của từng vật tư ghi đè (có / không); để trống thì theo danh sách. Sắt cây (sắt phần mềm, có chiều dài cây)
  KHÔNG thuộc việc này; sắt tự tính và vật tư thành phẩm nhóm Sắt (vd chân nhôm) theo đơn vị như vật tư khác.
- **Mua:** số của từng lệnh vẫn để lẻ. Làm tròn LÊN 1 lần khi gom các lệnh vào 1 đơn đặt nhà cung cấp (riêng từng đơn, theo vật tư +
  quy cách + chiều dài). Đơn nháp chỉ HIỆN tổng đã tròn (màn Đơn đặt hàng, phiếu in ghi "Làm tròn lên +x"); lúc Giám đốc duyệt đơn,
  phần chênh ghi vào "Số mua" của 1 dòng (dòng chưa ký mới nhất của nhóm). Phần dư khi hàng về thành tồn chung. Đơn đã ký trước khi
  cập nhật giữ nguyên. Thay phiếu: phần chênh lần trước được trả về trước khi duyệt lại (không làm tròn chồng).
- **Hiển thị:** Thiếu vật tư cả xưởng hiện số thiếu đã làm tròn; Vật tư cần về, tin sáng, cảnh báo hạn chót, Xem nhanh Giám đốc giữ
  số lẻ từng lệnh và thêm "(cả vật tư còn thiếu N …)". Số lưu không đổi.
- **Nhận hàng:** hàng đếm phải nhận số nguyên; lô có quy đổi (có nhập ô số theo đơn vị nhà cung cấp) chỉ cảnh báo.
- **Xuất hàng:** hàng đếm phải xuất số nguyên (lập phiếu và xác nhận). Trần theo định mức = làm tròn lên phần còn lại (vượt định mức
  dưới 1 đơn vị); tồn khả dụng lẻ (do giữ chỗ lệnh khác lẻ) được làm tròn lên nhưng không quá tồn thật. Phiếu nháp lập trước khi cập
  nhật mà còn số lẻ: xác nhận bị chặn, báo huỷ và lập lại.
- **Tồn kho:** chỉnh tồn hàng đếm thì tồn SAU chỉnh phải nguyên. Màn Quản lý kho (Admin) có băng "N dòng tồn lẻ cần kiểm đếm" + nút
  "Chỉnh về N" (người chỉ xem thấy băng, không có nút).
  Tồn đầu kỳ nhập từ file và chuyển kho chưa chặn.

## BE

- Hàm dùng chung `src/common/utils/countable-unit.util.ts` (`materialRoundsUp`, `isSteelBarMaterial`, `roundUpQty`, `displayQty`,
  `isWholeQty`…) và `count-qty.util.ts` (`issueCap`, `assertWholeQty`, `fmtVnQty`); `CountableUnitsService` (@Global, nhớ 30 giây, tiêm
  `@Optional`).
- Cấu hình: cột `system_config.countableUnits` (migration `20261222200000_don_vi_dem`), trả ở `GET /system-config`,
  `GET /system-config/planning-params`; lưu thì chuẩn hoá (bỏ trùng không phân biệt hoa thường, ≤ 60 mục, ≤ 20 ký tự).
- Đơn NCC (`supplier-orders.service.ts`, `supplier-order-rounding.util.ts`, `supplier-order-print.ts`): `planOrderRounding`, ghi chênh
  trong transaction duyệt (sau duyệt đề xuất, trước đổi trạng thái đơn, không thêm khoá), audit `supplier-order-rounded` trong cùng
  transaction, Thay phiếu trả chênh về. Item DTO thêm `spec`, `stockLengthMm`, `roundUpQty`, `groupKey`, `groupPurchaseQty`.
- Hiển thị: `MaterialsDueRow` / `BossMaterialsDueRow` thêm `roundUp`, `materialRemainingTotal`; `MaterialsShortageRow` thêm `roundUp`;
  tin sáng / cảnh báo hạn chót theo luật trên.
- Nhận / xuất / tồn: `purchase-receipts.service.ts` (chặn lẻ, `warnings`), `issue-slips.service.ts` (kiểm nguyên lúc lập + xác nhận),
  6 service xuất (trần `issueCap`, khả dụng), `stock-ledger.service.ts` (tồn sau chỉnh), `GET /stock-quant/fractional`.
- Cờ `countable` trong DTO: kế hoạch xuất (tiêu hao, đóng gói, phụ kiện, vật tư TP, kèm đan), dòng mua / nhận, vật tư, nhu cầu công
  thức vật tư TP, nhu cầu vật tư kèm đan.
- Câu lỗi mới (tiếng Việt, số kiểu Việt): nhận / xuất "phải là số nguyên", phiếu nháp cũ "huỷ phiếu và lập lại", chỉnh tồn "tồn sau
  khi chỉnh phải là số nguyên" (kèm quy cách / chiều dài của ô), vượt trần hàng đếm "(phần còn lại theo định mức …, được xuất làm tròn lên)".

## FE

- Cấu hình hệ thống: tab "Mua hàng & kho", khối "Đơn vị đếm"; hook `useCountableUnits`. Admin › Vật tư: nhãn ô "Làm tròn khi mua
  (để trống = theo danh sách đơn vị đếm)".
- Mua hàng › Đơn đặt hàng: dòng "Tổng <vật tư>: N (làm tròn lên +x)", nhãn "làm tròn lên" (bảng + thẻ điện thoại).
- Vật tư cần về, Thiếu vật tư, Xem nhanh Giám đốc: số tròn / nhãn tổng như luật trên.
- Kho: ô nhận / xuất hàng đếm chỉ nhận số nguyên (đỏ + khoá nút khi lẻ không quy đổi, vàng khi có quy đổi, hiện cảnh báo sau nhận);
  ô sửa tồn chặn tồn mới lẻ; băng tồn lẻ + nút "Chỉnh về N".
- Hướng dẫn trong app: Admin (Cấu hình, Quản lý kho), Mua hàng (Đơn đặt hàng, Vật tư cần về), Kho (Nhập kho, Phiếu xuất), Vật tư
  (bài "% dự trù hao hụt và Làm tròn khi mua" viết lại theo luật đơn vị đếm; lựa chọn "Ép làm tròn LÊN" bỏ ví dụ Đinh/Vis/Nút vì các
  đơn vị này đã tự làm tròn).

## Kiểm tra

- Test viết trước, đỏ đúng lý do trên code cũ (tester đơn vị P0–P3, tester tích hợp); lỗi QA tìm thêm có test tái hiện, làm hỏng thử
  thì đỏ.
- BE: `jest --findRelatedTests` mọi file src đổi: 212 bộ / 5.175 test đạt; tsc chỉ 2 lỗi cũ `prisma/seed-*.ts`; `nest build` đạt;
  eslint / prettier sạch, file LF.
- Tích hợp (DB test): `so-le-hang-dem` 17/17 (gồm duyệt đồng thời 2 lần: đúng 1 lần ghi chênh, lần kia 409); 10 file tích hợp lân cận
  (giữ chỗ, kiểm kê, KCS, pallet, tạm dừng SKU…) đạt. E2E HTTP 5 file liên quan đạt (176 ca).
- FE: tsc, eslint sạch; vitest các thư mục đổi đạt (Admin, MaterialsDue, Boss, Purchasing, InboundWarehouse, Manufacturing, Guide).
- QA review độc lập (đơn mua, khoá, tồn kho): đạt có điều kiện; 2 lỗi Vừa (Thay phiếu làm tròn chồng; "sắt cây" lệch giữa các
  service) và 3 lỗi Thấp (khoá nhóm quy cách rỗng, số kiểu Việt trong câu lỗi, câu lỗi chỉnh tồn thiếu ô) đã sửa + test.
- QA nghiệm thu trên app thử (bản sao dữ liệu, 1366 + 375 px): mọi luồng chạy được đều đạt (cấu hình đơn vị đếm, đơn đặt hàng
  làm tròn + duyệt + Thay phiếu, nhận hàng nguyên / quy đổi / kg, xuất 0,24 → 1 và chặn phiếu thứ 2, phiếu nháp cũ lẻ bị chặn, băng
  tồn lẻ + "Chỉnh về N", Vật tư cần về / Thiếu vật tư / Xem nhanh Giám đốc, sắt cây không bị đụng; console sạch). 5 lỗi Thấp sau
  nghiệm thu đã sửa và Lead xem lại trên app: cột "Còn lại" âm sau khi xuất làm tròn lên → 0; đơn đã duyệt hiện "làm tròn lên"
  thay "mua dư"; phiếu in một kiểu số Việt (kể cả phần hao hụt cũ); câu cảnh báo nhận có quy đổi; lựa chọn trống của ô "Làm tròn
  khi mua" ghi "— Theo danh sách đơn vị đếm —". Chưa thử trên app: xuất đóng gói (bản sao chưa có bộ qua Chuyền kiểm), phiếu XK
  sắt trọn luồng, tin sáng chạy nền.
- Review độc lập trước commit (23/12): thêm 2 lỗi Vừa đã sửa + test đỏ trước - màn Xuất vật tư hàn / sơn và xuất đóng gói báo sai
  "Phiếu chờ ký vượt … huỷ bớt phiếu" khi phiếu chờ ký đúng bằng số làm tròn lên (kế hoạch xuất trừ phiếu chờ ký trước rồi mới làm
  tròn). Nay hàng đếm làm tròn lên phần còn lại trước rồi mới trừ phiếu chờ ký (material-issues, packaging-issues,
  material-yield-issues); vượt thật vẫn báo. Kèm: băng tồn lẻ và ô tồn hàng đếm ở Quản lý kho hiện 4 số lẻ (5,0004 không còn hiện
  "5"); chữ hướng dẫn ô "Làm tròn khi mua" ("· làm tròn (theo đơn vị)", lựa chọn "Ép làm tròn LÊN số nguyên"). Jest liên quan
  76 bộ / 2.264 test đạt, `nest build` đạt.
- Chấp nhận tạm (23/12): xuất làm tròn lên theo từng lệnh (câu 5) cộng với mua làm tròn một lần cho cả đơn (câu 2) làm vật tư dùng
  ít cho nhiều lệnh (dây hàn, sơn dặm…) hết trên sổ trước khi mọi lệnh xuất đủ (thiếu tới số lệnh − 1 đơn vị), không tự sinh dòng mua
  bù. Cách làm tạm: phần dư của lệnh trước để dưới xưởng dùng cho lệnh sau, dòng còn lẻ của lệnh sau là lệch sổ, chỉ báo mua khi
  xưởng hết hàng thật (ghi ở hướng dẫn Kho › Phiếu xuất). Xem lại nếu kho / xưởng phản ánh.

## Sửa sau góp ý của IT phía kho (23/12, chạy thử trên DB test)

IT phía kho đồng ý 3 hướng kỹ thuật (ghi phần chênh vào "Số mua" lúc Giám đốc duyệt, làm tròn riêng từng đơn, lô có quy đổi chỉ
cảnh báo) và báo 4 lỗi. Đã sửa, test viết trước và đỏ đúng lý do trên code cũ:

- **Một vật tư về 2 kho trong cùng đơn:** trước làm tròn chung cả đơn (81,4 + 2.395,4 → 81,4 + 2.395,6) nên kho nào nhận số nguyên
  cũng bị báo nhận vượt. Nay làm tròn riêng từng kho nhận (kho nhận của dòng, không có thì kho mặc định của vật tư): 82 + 2.396.
  Mua dư tối đa (số kho − 1) đơn vị cho mỗi vật tư trong 1 đơn. Màn Đơn đặt hàng ghi tên kho ở dòng "Tổng <vật tư> (<kho>)" khi vật
  tư có từ 2 kho; phiếu in vẫn gom 1 dòng theo vật tư (2.478, "Làm tròn lên +1,2"). Item DTO thêm `warehouseCode`, `groupKey` nối kho.
- **Đóng phần thiếu rồi Thay phiếu:** dòng đã xong (PURCHASED) nay tính theo số đã nhận khi lập / duyệt lại đơn nháp (dòng 1,4 nhận 1
  rồi đóng + dòng 1,6 → 1 + 1,6 = 2,6 → dòng còn lại thành 2). Đơn đã duyệt vẫn hiện tổng theo "Số mua".
- **Ô quy đổi bằng 1:** "lô có quy đổi" nay là có nhập ô số theo đơn vị nhà cung cấp VÀ cả 2 ô khác 1. Một trong 2 ô bằng 1 thì tổng lẻ
  của hàng đếm bị chặn như không quy đổi (BE 400, FE báo đỏ, khoá nút).
- **Tổng lẻ do cắt 4 số lẻ (3 × 0,6667 = 2,0001 → mua 3):** bỏ phần lố dưới 0,001 trên một số nguyên dương trước khi làm tròn lên
  (2,0001 → 2; nhu cầu nhỏ 0,0009 vẫn → 1). Áp cùng một hàm cho làm tròn mua, số hiển thị và trần xuất; trần xuất nay = làm tròn TỔNG
  định mức rồi trừ phần đã xuất (định mức 2,0001 xuất 2 → không còn "còn 1"). Khi nhận, dòng chỉ còn lố dưới 0,001 của chính nó tự
  đóng, trạng thái đề xuất tính lại trong cùng transaction, tin "đủ hàng" gửi sau commit đúng 1 lần.
- Kiểm: QA review độc lập 2 vòng (vòng 1 đạt có điều kiện, 2 lỗi Vừa đã sửa ở vòng 2; vòng 2 đạt có điều kiện, không còn Cao / Vừa);
  test tích hợp số lẻ + rà soát 23/12 + tồn khả dụng + giữ chỗ + kiểm kê 5 file 53/53 đạt; FE vitest liên quan 37 file / 556 test đạt.
- Còn biết (Thấp, chưa sửa): phần "chừa cho SKU anh em" và câu lỗi vượt trần ở ca nhiễu dưới 0,001; khoá quy cách rỗng vs quy cách
  vật tư giữa làm tròn và nhận hàng; "(cả vật tư còn thiếu N)" chưa tách theo kho; tin "đủ hàng" có thể gửi 2 lần khi 2 dòng cùng
  đề xuất xong cùng lượt nhận (có từ trước).

## Tính lại số mua bỏ phần lố dưới 0,001 (23/12, IT phía kho sửa)

- Lỗi: hàng đếm cần 2,0001, đã có / đã nhận 2, lượt tính lại số mua đẻ thêm dòng mua 0,0001; duyệt đơn làm tròn thành mua thừa 1.
- Sửa: hàng đếm (hoặc vật tư bật "Làm tròn khi mua") đã có hàng mà chỉ còn thiếu dưới 0,001 thì coi là đủ (`isTinyShortage`), kể cả khi
  hàng đã ký đang chờ về. Dòng 0,0001 cũ chưa ký tự đóng ở lần tính lại. Xem trước ở màn duyệt lệnh dùng chung công thức.
- Vật tư bật "Làm tròn khi mua": cần 2,0001 mua 2 (trước đây 3). Chưa có gì mà cần 0,0009 vẫn mua 1. Hàng cân đo (kg, m) không đổi.
- Không migration. Test: `non-steel-tiny-shortage.spec.ts`, `so-le-tinh-lai-mua.integration.spec.ts`.

## Ghi chú deploy

- Có 1 migration (`20261222200000_don_vi_dem`, chỉ thêm cột có mặc định). Chạy trước khi đưa BE mới lên. Không biến môi trường mới.
- Trước deploy, đếm (chỉ đọc) trên bản chính: đơn NCC đang nháp, dòng phiếu XK nháp có số lẻ của hàng đếm, dòng tồn lẻ hàng đếm,
  vật tư có ô "Làm tròn khi mua" = có mà đơn vị không phải đơn vị đếm. Bản sao dữ liệu thử ở máy: 0 / 0 / 12 / 0.
- Sau deploy:
  - Admin mở Quản trị › Quản lý kho xem băng "tồn lẻ cần kiểm đếm" từng kho, nhờ thủ kho đếm lại hàng thật rồi bấm "Chỉnh về N"
    (thủ kho không có màn Quản lý kho; chỉ Admin chỉnh được tồn). Phần lẻ không xuất được cho tới khi chỉnh.
  - Đơn nháp đã in phiếu xin ký TRƯỚC deploy: in lại phiếu (số trên phiếu mới là số đã làm tròn).
  - Đơn đã ký trước deploy có tổng lẻ (vd 2,5 cái): lần nhận cuối nhận số nguyên kèm lý do nhận vượt, hoặc "Đóng phần thiếu".
- Bản sửa 23/12 (góp ý IT phía kho): không migration. Đơn đã duyệt theo cách cũ có vật tư về 2 kho (phần chênh dồn về 1 kho) vẫn lẻ ở
  từng kho: kho nhận vượt có lý do hoặc "Đóng phần thiếu", hoặc Thay phiếu rồi duyệt lại (tính theo cách mới). Đơn nháp đã in phiếu xin
  ký trước bản sửa thì in lại (số tổng có thể đổi, vd 2.477 → 2.478).

## Chưa làm (việc riêng)

- Gộp 4 mã đinh F10 về 1 mã đinh đen (1 hộp = 3.358 cây; đinh trắng bỏ) - chờ IT phía kho nhận phần dữ liệu và xử lý 15 hộp đinh trắng.
- Chuyển kho chưa chặn số lẻ; trừ tồn chung tự động theo mảnh vẫn có thể sinh tồn lẻ (danh sách tồn lẻ sẽ không về 0 hẳn).
- Phần "chừa hàng cho SKU anh em" vẫn theo số lẻ (lệch dưới 1 đơn vị).
- Câu lỗi 409 lúc lập phiếu XK chưa ghi số lẻ gốc của định mức (chỉ câu lúc xác nhận có).
