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

## Mua theo cây / tấm: nhận ra số lẻ rồi tính lại không mua thừa (24/12)

- Phạm vi: 2 luồng "vật tư theo mảnh" và "công thức theo lệnh".
- Lỗi: tồn bị bỏ phần lẻ trước khi trừ, còn giữ chỗ của lệnh khác, phần đã xuất, đang chuyển và chờ về vẫn để lẻ. Phần lẻ bị bỏ thành
  phần thiếu giả, lần tính lại sau mua thừa tới 1 cây:
  - Đã ký 100, nhận quy đổi ra 40,27: thêm dòng mua 0,27, duyệt đơn làm tròn thành thừa 1.
  - Nhận 3 × 33,3333 = 99,9999 (dòng đã đóng): mua thêm 1.
  - 2 lệnh cùng vật tư, mỗi lệnh nhận 40,27: tính lại lệnh nào cũng mua thừa 1.
  - Vật tư "Giữ số lẻ khi mua", hao 5%: cần 7,35, đã nhận 7,35: mua thêm 0,35.
- Sửa:
  - Mọi số giữ nguyên phần lẻ; chỉ làm tròn lên 1 lần ở phần thiếu cuối, sau khi đã trừ hàng chờ về. Thiếu dưới 0,001 coi là đủ.
  - "Nhu cầu giảm" chỉ báo khi số cây cần (đã làm tròn lên) thấp hơn số đã ký. Trước đây kho có tồn lẻ sẵn hoặc vật tư có hao thì báo sai.
  - Huỷ SKU: số cần trên dòng đã ký hạ về đúng phần lệnh còn cần, có thể là số lẻ (69,2); số đã đặt với NCC giữ nguyên. Nhờ vậy "Đóng phần
    thiếu" mua lại đúng số cây còn thiếu, không dư 1 cây.
  - Huỷ SKU / nạp lại định mức: số đã đặt NCC không còn bị tụt khi người mua nhập số mua từ trước rồi nhu cầu mới tăng (nhập 95, cần 100,
    ký 100, huỷ còn 60: vẫn giữ 100, trước đây tụt về 95 nên không nhận được 5 cây cuối). Áp cả vật tư tiêu hao.
  - Màn duyệt lệnh (xem trước) dùng chung cách tính nên khớp số ghi; ô "Có thể dùng" nay hiện đúng tồn lẻ (40,27, trước là 40).
- Dùng chung với vật tư tiêu hao: hết dòng mua số 0 do sai số phép trừ (ký 101,5, nhận 64,9). Số mua của vật tư tiêu hao không đổi.
- Dòng mua lẻ đẻ ra trước đây mà chưa ký tự đóng ở lần tính lại. Thiếu thật vẫn mua đủ (tồn 97,5, cần 100 → mua 3).
- Thêm test chặn mất cờ "hàng đếm" ở lượt tính lại vật tư tiêu hao (cần 2,0001, đã ký 2 → không đẻ dòng 0,0001).
- Không migration, không biến môi trường mới. Test: `whole-unit-recompute.spec.ts`, `mua-theo-cay-nhan-le.integration.spec.ts`, spec của
  2 luồng.

## "Đóng phần thiếu" tính lại lệnh ngay, hết đếm trùng dòng chưa ký (24/12)

- Áp cho mọi vật tư ngoài sắt cây (theo mảnh, công thức theo lệnh, tiêu hao). Sắt cây giữ như cũ: nhu cầu chỉ tính khi duyệt phương án cắt.
- "Đóng phần thiếu" trước đây mua lại đúng số cần trên dòng trừ số đã nhận, không nhìn tồn tự do và nhu cầu mới. Nay đóng xong thì tính
  lại ngay các vật tư vừa đóng của từng lệnh (vật tư khác của lệnh không đụng tới):
  - Đơn gộp 2 lệnh, lệnh kia dư 30 cây sau khi huỷ SKU: mua lại 1, trước là 31.
  - Ký 100, huỷ SKU còn 40, nhu cầu tăng lại 90, NCC không giao: mua lại 90, trước là 40.
  - Đơn gộp nhiều lệnh: lệnh lập trước dùng được cả hàng mà lệnh lập sau vừa nhả ra (tính lại lượt 2, chỉ khi kho còn hàng tự do).
  - Đơn gộp có % hao: lệnh còn thiếu hàng thì mua đủ phần hao dù lệnh kia vừa lấy phần tồn tự do (cần 1.000 đã về đủ + cần 500, dư
    50, hao 5%: mua lại 525, trước là 475).
  - Lệnh đã làm đủ hàng thì không mua lại phần % hao (cần 100, hao 1%, ký 101, nhận / xuất 100 và đã làm đủ: mua lại 0, trước là 1).
  - Lệnh đã huỷ hoặc mọi SKU đã Kết thúc thì không tính lại các dòng của riêng lệnh.
  - Tính lại lỗi (vd vật tư chưa cấu hình kho) không làm hỏng việc đóng: Admin nhận thông báo, làm bù bằng "Tạo lại dòng mua ngoài sắt".
    Đơn gộp thì lệnh lỗi được chạy lại 1 lần trước khi báo.
  - Không còn dòng chưa ký nào phải mua thì tin "nhập lại số mua" đang mở của vật tư đó tự đóng (nệm nhiều quy cách: chờ mọi quy cách).
- Lệnh có 2 dòng mua chưa ký cùng vật tư: tổng các dòng đúng bằng phần còn phải mua (cần 80 thì ra 80, trước là 140). Dòng đã nằm trong
  đơn đặt hàng được giữ số trước (phiếu có thể đã in), rồi tới dòng người mua đã nhập số mua, dòng còn lại nhận phần chênh. Màn duyệt
  lệnh (xem trước) dùng cùng cách tính.
- Người mua đã đặt dư ở một dòng chưa ký thì phần dư phủ nhu cầu và ghi vào số cần của dòng đó, để hàng về giữ chỗ đủ cho lệnh.
- Hết trừ 2 lần khi lệnh đã làm một phần (lỗi cũ, trước đây chỉ lộ khi tính lại giữa chừng): cần 100 cây, đã xuất 60, KCS đạt 60 mảnh từ
  chính 60 cây đó thì còn phải mua 40, trước ra 0. Áp cả màn duyệt lệnh. Kéo theo cách tính nhu cầu mua của 2 luồng theo cây:
  - Cây đã thành hàng của SKU này không trừ vào nhu cầu của SKU khác chung vật tư.
  - Mảnh / vật tư ra do lệnh khác làm: chỉ trừ phần DƯ so với chính lệnh đó còn cần, không trừ hàng lệnh kia sẽ dùng.
- Đổi quy cách nệm khi quy cách cũ có 2 dòng chưa ký: đổi cả 2 dòng, trước sót 1 dòng nên mua cả quy cách cũ.
- Tính lại sau khi đóng không gửi lại tin "Đề xuất mua mới"; chỉ gửi khi phải mở đề xuất mới.
- Duyệt đơn, bỏ dòng khỏi đơn, huỷ đơn khoá đề xuất trước khi khoá đơn: hết lỗi 500 do khoá chéo khi làm cùng lúc với "Đóng phần thiếu".
  Mua gộp tồn chung cũng khoá đơn nháp trước khi sửa dòng, và cập nhật các đề xuất 1 lần ở cuối theo thứ tự cố định.
- Góp ý của IT phía kho (25/12):
  - Huỷ cả lệnh đúng lúc đơn đặt hàng của lệnh đang được duyệt: trước đây ghi đè dòng vừa ký (mất khỏi đơn đã ký) hoặc báo lỗi 500 do
    khoá chéo. Nay khoá đề xuất rồi mới đọc dòng: đơn duyệt trước thì giữ số đã đặt NCC, huỷ trước thì người duyệt được báo tải lại trang.
  - Mua gộp tồn chung: khoá đủ các đơn nháp theo thứ tự cố định (kể cả đơn vừa lập trong lúc chờ), khoá các dòng chưa ký, rồi mới
    đọc số và sửa. Người mua nhập số mua đúng lúc đó thì số vừa nhập bị bỏ và có tin báo nhập lại, trước đây nằm lại trên dòng đã hạ.
  - Huỷ cả lệnh đúng lúc dòng mua của lệnh đang được tính lại: trước đây lệnh đã huỷ vẫn giữ chỗ hàng trong kho. Nay lượt tính lại thấy
    lệnh đã huỷ thì dừng, và huỷ lệnh nhả giữ chỗ thêm một lần sau khi đóng dòng mua.
  - Đóng phần thiếu dòng mua gộp tồn chung nằm ở lệnh đã huỷ / Kết thúc: nay hạ về đúng số xưởng còn cần (không lệnh nào cần thì về 0),
    trước đây mua lại đủ số cũ. Tồn chốt / pat đang âm cũng không mua thêm vào lệnh đã huỷ / Kết thúc.
  - Lượt hạ đó lỗi thì tin báo Admin nay chỉ đúng chỗ: Danh mục hệ thống > Định mức vật tư thành phẩm, nút "Tính mua tồn chung" (trước
    đây chỉ sang nút "Tạo lại", bấm không làm bù được). Nút này nay hạ cả dòng thừa khi xưởng không còn lệnh nào cần; tính xong mọi
    xưởng thì tin tự đóng. Bấm vào tin mở đúng tab có nút.
  - Nhật ký "Đóng phần thiếu" ghi cùng lượt đóng. Trước đây dòng đã đóng mà nhật ký lỗi thì bước tính lại bị bỏ, Admin không được báo.
  - Thêm test: cần 100, xuất 60, làm xong 60, đã lấy 30 đi dùng thì vẫn mua 40; lệnh đã huỷ thì không mua lại, không giữ chỗ.
- Rà soát lại trước khi đẩy (25/12), sửa 4 chỗ:
  - Huỷ 1 SKU khi SKU còn lại đã làm đủ hàng (vật tư làm theo công thức, vd chân nhôm): dòng mua của SKU vừa huỷ nay về 0 và hàng đang giữ
    cho nó được nhả. Trước đây vẫn mua đủ. Dòng đã ký thì số cần về 0, số đã đặt NCC giữ nguyên. Áp cho lượt huỷ SKU, nạp lại định mức,
    "Đóng phần thiếu" và nút "Tạo lại"; duyệt thêm SKU thì không hạ dòng đang mua. Nguyên liệu mà lệnh còn dùng theo mảnh / tiêu hao, hoặc
    là sắt trong phương án cắt của lệnh, thì phần công thức không đụng.
  - Đổi quy cách nệm khi quy cách cũ đã có dòng ký: mua đủ quy cách mới (cần 80 thì ra 80, trước là 20). Hàng quy cách cũ đã đặt không
    còn tính cho quy cách mới; dòng đã ký giữ nguyên và người mua nhận tin "nhu cầu giảm" ghi rõ quy cách (nhiều quy cách
    cùng giảm thì gộp 1 tin). Huỷ SKU dùng quy cách riêng thì dòng chưa ký của quy cách đó cũng về 0.
  - Nút "Tạo lại dòng mua ngoài sắt" chạy đủ bước như lượt gốc: hạ cả dòng của vật tư lệnh không còn dùng rồi mới đóng tin lỗi. Lệnh mà
    mọi SKU đã Kết thúc thì báo rõ là không tính lại, không giữ chỗ hàng thêm cho lệnh đã xong, và nêu số
    dòng mua chưa ký còn lại để Mua hàng kiểm; phần mua chung của xưởng vẫn được hạ.
  - Lập đơn, gỡ dòng, huỷ đơn, thay phiếu, sửa số mua: chờ được tối đa 30 giây khi người khác đang đóng phần thiếu cùng đề xuất
    (trước 5 giây là báo lỗi). Màn hình của các nút này chờ 45 giây (trước 20 giây), nút "Tạo lại" chờ 3 phút.
- Dòng mua lại vẫn in theo cách đã chốt 23/11: định mức = đúng phần mua lại, không cộng hao hụt lần 2.
- Giao diện: hộp "Đóng phần thiếu" ghi "dự kiến mua lại" và nói rõ số được tính lại (trừ sắt cây). Các hộp của đơn đặt hàng (trừ hộp
  "Sếp đã duyệt") dài quá màn hình thì cuộn phần giữa, tiêu đề và nút luôn thấy. Hướng dẫn Mua hàng cập nhật theo.
- Mỗi lần đóng tối đa 50 dòng: hộp tick sẵn 50 dòng đầu, chọn quá thì khoá nút và báo ngay trên hàng nút. Riêng thao tác này màn hình chờ
  tối đa 3 phút (mặc định 20 giây) vì đơn gộp nhiều lệnh phải tính lại từng lệnh; bước ghi trên máy chủ được 30 giây (trước 5 giây, đóng
  50 dòng với DB ở xa thì bị từ chối cả lượt).
- Các hộp của đơn đặt hàng: đang xử lý thì khoá nút X và bấm ra ngoài. Hộp "Đóng phần thiếu" nhắc nhập lý do ngay trên hàng nút, số lẻ viết
  dấu phẩy.
- Giới hạn đã biết:
  - Đơn khác nhả hàng SAU khi lệnh đã tính lại thì số mua của lệnh không tự giảm, Admin bấm "Tạo lại dòng mua ngoài sắt".
  - Hàng / mảnh có sẵn không giữ riêng cho lệnh nào khi chưa xuất: 2 lệnh cùng huỷ SKU (hoặc cùng bấm "Tạo lại"), cùng trông vào
    một phần hàng thì có thể cùng giảm số mua.
  - Sửa cách viết hoặc điền thêm quy cách nệm trong định mức SAU khi đã ký: máy coi là quy cách khác và mua đủ lại, người mua nhận tin
    "nhu cầu giảm" của quy cách cũ để chỉnh.
  - Huỷ SKU mà vật tư (hoặc quy cách) chỉ SKU đó dùng: dòng mua về 0 nhưng phần tồn đang giữ chỉ nhả khi cả lệnh Kết thúc. **Đã sửa 26/12.**
  - Nút đó không hạ số cần của dòng đã ký (chỉ báo người mua "nhu cầu giảm"); huỷ SKU, nạp lại định mức và Thay phiếu (25/12) mới hạ.
  - Phần hao không được giữ chỗ: 2 lệnh đều đã đủ nhu cầu gốc, chỉ thiếu phần hao thì có thể cùng trông vào một phần tồn dư, không mua lại.
- Không migration, không biến môi trường mới.

## Dòng mua hết nhu cầu rời đơn thì đóng luôn (25/12)

- **Lỗi (gốc có từ 23/11):** dòng mua đã ký bị hạ "Cần mua" về 0 (huỷ SKU, đổi quy cách nệm) vẫn giữ số đã ký ở "Số mua". Người mua làm
  theo tin báo, "Thay phiếu" rồi gỡ dòng hoặc huỷ đơn, thì dòng quay lại "Vật tư chờ vào đơn" với Cần mua 0, Số mua cũ, và lập đơn lại
  được: đặt thừa cả lô.
- **BE:**
  - Gỡ dòng / huỷ đơn: dòng có Cần mua bằng 0 đóng luôn, trong cùng lượt ghi và cùng khoá. Dòng còn cần mua vẫn quay về chờ lập đơn với số
    mua người mua đã nhập. Đóng tin "n vật tư cần mua" khi đề xuất không còn dòng chờ. Nhật ký của 2 thao tác này ghi cùng lượt và kèm
    các dòng vừa đóng.
  - Lập đơn: từ chối dòng Cần mua 0, nêu mã vật tư.
  - Sửa số mua: Cần mua 0 thì không nhận số mua 0. Trước đây lưu được rồi ký thì dòng "Đang mua" số 0 kẹt lại, kho không nhận được, "Đóng
    phần thiếu" cũng từ chối.
  - Sắt cây, duyệt phương án cắt: dòng chưa ký Cần mua 0 mà còn số đã đặt đang gánh một phần kế hoạch thì ghi phần đó vào "Cần mua". Để 0 thì
    người mua gỡ dòng, lệnh thiếu sắt.
- **FE:** hộp "Huỷ đơn" và hướng dẫn Mua hàng ghi thêm luật này.
- Không migration, không biến môi trường mới.
- **Kiểm tra:** test tái hiện chạy đỏ trước khi sửa; tích hợp 7 bộ / 213 ca (tệp mới `dong-mua-het-nhu-cau.integration.spec.ts` 7 ca), đơn
  vị liên quan 53 bộ / 1.511 ca, FE đạt. Bấm trên app thử: gỡ dòng, huỷ đơn lẫn dòng còn cần, nhập số mua 0, 375 px.
- Giới hạn đã biết (có từ trước, chưa sửa): dòng đã ký chỉ bị hạ một phần (cần 5, đã ký 100) mà gỡ khỏi đơn thì "Số mua" vẫn là 100 kèm
  nhãn "Mua dư", người mua phải tự sửa. Chờ quản lý trả lời có bỏ số cũ hay không.

## Thay phiếu tính lại số cần, huỷ SKU cuối hạ dòng mua, Lịch sử đủ dòng (25/12)

- **3 lỗi có từ trước:**
  - Nhu cầu giảm ở lượt tính thường (kể cả nút "Tạo lại dòng mua ngoài sắt") chỉ báo người mua, dòng đã ký giữ số cần cũ. Người mua làm theo
    tin, Thay phiếu rồi gỡ dòng, thì dòng quay lại "Vật tư chờ vào đơn" với cả lô cũ.
  - Huỷ SKU khi mọi SKU còn lại đã Kết thúc: dòng mua của SKU huỷ không được hạ.
  - Dòng Cần mua 0 mà giữ đơn, nhận đủ hàng: không hiện ở "Lịch sử đã mua".
- **BE, Thay phiếu:** tính lại "Cần mua" của các dòng sắp mở lại TRƯỚC khi đơn về chờ duyệt, cả tăng lẫn giảm; "Số mua" giữ như phiếu đã ký.
  Hàng đang về ở đơn khác được trừ. Cần nhiều hơn số đã ký thì phần hơn thành dòng mua mới. Phiếu in lại ghi định mức / tồn của lượt vừa
  tính. Không tính lại: sắt cây (chỉ tính khi duyệt phương án cắt), vật tư mua chung cho xưởng, lệnh mà mọi SKU đã Kết thúc. Tính lỗi thì vẫn
  Thay phiếu được, Admin nhận tin để bấm "Tạo lại". Kho nhận hết hàng đúng lúc đó thì báo lỗi, đơn giữ phiếu ký.
- **BE, hàng đang về được giữ cho lệnh:** lượt tính lại coi hàng đang về là đủ cho lệnh (kể cả phần đặt dư, phần của SKU đã huỷ) thì ghi luôn phần
  đó vào "Cần mua" của dòng đã ký; "Số mua" không đổi. Trước đây Kho nhận hàng chỉ giữ cho lệnh tới "Cần mua", phần còn lại vào tồn chung cho
  lệnh khác lấy. Ví dụ: ký đơn A 60, đơn B 40, huỷ 1 SKU còn cần 25, Thay phiếu đơn A thì đơn B nay ghi cần 25 (trước là 0). Kho nhận hàng
  đúng lúc lượt tính đang chạy thì nhận theo "Cần mua" mới. Sắt cây chưa áp phần này (xem Giới hạn đã biết).
- **BE, huỷ SKU khi SKU còn lại đã Kết thúc:** dòng mua ngoài sắt hạ về phần của SKU đã xong (dòng đã ký giữ số đã đặt), không mua thêm, không
  giữ chỗ lại. Lỗi thì ghi chú huỷ nói rõ "chưa hạ xong", Admin nhận tin và nút "Tạo lại" ở lệnh đó hạ nốt.
- **BE, thông báo:**
  - Tin "nhu cầu giảm" còn mở khi nhà cung cấp vẫn đang giao nhiều hơn phần còn thiếu, tới khi nhu cầu về lại số cần lúc ký. Trước đây lượt
    tính kế tiếp đóng mất tin khi người mua chưa làm việc với nhà cung cấp. Nệm nhiều quy cách thì xét từng quy cách. Áp cả sắt cây.
  - Thay phiếu, ký lại, "Đóng phần thiếu" hoặc nhận đủ hàng xong thì xét lại tin này theo các dòng còn đang ký: hết thừa thì đóng, còn thừa
    thì ghi số mới. Tin nhớ số cần lúc ký của từng dòng mua, nên 1 phiếu nhận đủ nhiều dòng vẫn ra đúng số. Mục đang chờ gom vào tin sáng của
    Giám đốc cũng đổi theo. Lượt khác vừa đóng tin thì không mở lại.
  - Tin gửi trước 25/12 chỉ ghi tổng, không ghi dòng nào: nhận hàng hay Thay phiếu đều để nguyên tin, lượt tính lại sau (sắt cây: lần duyệt
    phương án cắt sau) mới ghi số mới; hết dòng đang ký thì đóng.
  - Số trong tin chỉ được sửa tại chỗ khi phần thừa không tăng, không bật lại "chưa đọc". Phần thừa tăng thêm, hoặc vật tư vừa giao cho
    người mua khác, thì mới gửi lại.
  - Tin "n vật tư cần mua" chỉ đếm dòng còn chờ người mua (trước đây đếm cả dòng đã ký), hết dòng chờ thì tự đóng, kể cả khi dòng chờ cuối
    cùng là hàng mua chung của xưởng.
  - Tin Admin "dòng mua ngoài sắt tính chưa xong" nói rõ số mua có thể thiếu hoặc còn thừa.
- **FE:** "Lịch sử đã mua" hiện mọi dòng đã nhận hàng; nhận ít hơn số đặt thì ghi thêm "đã nhận X". Hộp Thay phiếu viết lại thành 3 ý, màn hình chờ
  tối đa 3 phút. Hướng dẫn Mua hàng cập nhật theo.
- Không migration, không biến môi trường mới.
- **Kiểm tra:** test đơn vị liên quan 205 bộ / 5.363 ca đạt; test tích hợp trên DB test 22 bộ, 559/562 ca đạt. 3 ca đỏ đều có từ trước (đỏ từ
  18-19/12): `n1-nhom1` 1 ca, `pull-1912-phieu-sat-trung` 2 ca. Ca của 3 lỗi chính chạy đỏ trên code cũ trước khi sửa; vài ca phần tin ở
  lượt sửa cuối chỉ chạy trên code mới. Build, eslint, prettier sạch. FE:
  tsc, eslint, 18 ca vitest đạt; bấm thử hộp Thay phiếu và Lịch sử đã mua ở màn rộng và 375 px.
- Giới hạn đã biết (có từ trước, chưa sửa):
  - Huỷ SKU đã xuất vật tư tiêu hao: phần đã xuất cho SKU huỷ vẫn được tính là "đã có" cho SKU còn chạy, nên có thể mua thiếu.
  - Bước chạy bù sau khi máy chủ khởi động lại không hạ dòng mua của SKU huỷ, Admin bấm "Tạo lại". **Đã sửa 26/12.**
  - Trang Tệp đính kèm (Admin) ghi số 0 cho dòng Cần mua 0 đã nhận hàng. **Đã sửa 26/12.**
  - Sắt cây: nhu cầu tăng mà phần đặt dư đã che (cần 40, đặt 50, nay cần 48) thì "Cần mua" chưa tăng theo, Kho nhận 50 chỉ giữ cho lệnh 40;
    xuất sắt cho lệnh bị chặn ở 40 tới lần duyệt phương án cắt sau. **Đã sửa 26/12.**
  - Vật tư tiêu hao có ô "Làm tròn khi mua" = có: nhận quy đổi ra số lẻ rồi tính lại thì có thể sinh thêm dòng mua dưới 1 đơn vị, ký thì
    mua thừa 1. Ô để trống thì không bị. **Đã sửa 26/12.**
  - Hai lượt cùng ghi tin "nhu cầu giảm" sát nhau thì tin có thể hiện số cũ tới lượt tính lại sau. Số mua không bị ảnh hưởng.
- Giới hạn của bản này: nhu cầu tăng trong phần đặt dư rồi giảm về đúng mức lúc ký (ký cần 100, đặt 200, lên 150, về 100) thì vẫn báo "nhu cầu
  giảm" vì máy chỉ nhớ số cần 150. Tin đúng số, chỉ thừa. Sắt cây: Kho nhận quá số cần lúc ký rồi duyệt lại phương án cắt thì tin có thể
  tự đóng dù nhà cung cấp còn giao thừa.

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
- Bản sửa 25/12 (dòng hết nhu cầu): trước deploy đếm (chỉ đọc) dòng mua chưa ký, chưa vào đơn, Cần mua 0. Có dòng nào thì Admin bấm "Tạo
  lại dòng mua ngoài sắt" ở lệnh đó để đóng (sắt cây và lệnh đã Kết thúc thì phải đóng tay). Bản sao dữ liệu thử ở máy: 0.

## Chưa làm (việc riêng)

- Gộp 4 mã đinh F10 về 1 mã đinh đen (1 hộp = 3.358 cây; đinh trắng bỏ) - chờ IT phía kho nhận phần dữ liệu và xử lý 15 hộp đinh trắng.
- Chuyển kho chưa chặn số lẻ; trừ tồn chung tự động theo mảnh vẫn có thể sinh tồn lẻ (danh sách tồn lẻ sẽ không về 0 hẳn).
- Phần "chừa hàng cho SKU anh em" vẫn theo số lẻ (lệch dưới 1 đơn vị).
- Câu lỗi 409 lúc lập phiếu XK chưa ghi số lẻ gốc của định mức (chỉ câu lúc xác nhận có).
