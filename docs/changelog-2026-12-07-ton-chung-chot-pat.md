# Changelog 07/12/2026 — Chốt, pat theo tồn chung + hộp nhắc "Bắt đầu" sớm (BE, lỗi C phần 1)

Nguồn: quản lý xưởng trả lời 10 câu (05/12) + 6 ý hỏi lại (07/12): chốt, pat là hàng dùng chung, Phôi cắt một lần cho nhiều lệnh,
Hàn lấy dần; phần mềm tự trừ khi Hàn báo mảnh; mua gộp mỗi lần Giám đốc duyệt lệnh; hao hụt cắt 1 %; nhắc khi Bắt đầu sớm từ 4 ngày.
Phần giao diện ở changelog cùng tên của FE. Phần 2 ("Vẫn xuất" sắt cây đang giữ cho lệnh khác + mua bù) CHƯA làm — chờ thống nhất
với IT vì nằm trong luồng xuất sắt đang sửa.

## Bật tồn chung (Admin › Công thức quy đổi)
- Công thức quy đổi có cờ "Theo tồn chung" + giờ bật (`sharedPoolSince`). Chỉ Admin bật / tắt. Không bật được khi vật tư ra còn dòng
  định mức tick "đi kèm đan" ở SKU nào (câu lỗi nêu mã SKU); đã bật thì không lưu được định mức tick "đi kèm đan" cho vật tư đó.
  Tắt được khi không còn tồn ở kho thật và không còn dòng mua tồn chung mở.
- Công thức đã bật không còn đi luồng theo lệnh: không tính nhu cầu / mua / giữ chỗ theo lệnh, xuất theo lệnh và báo cắt theo lệnh
  báo lỗi chỉ sang luồng tồn chung. Chân nhôm (không bật) chạy như cũ.
- Đơn vị giữ như dữ liệu hiện có: chốt tính kg (sắt phi kg, 1:1); pat tính cái, nguyên liệu la tấm tính tấm.

## Mua gộp
- Mỗi lần Giám đốc duyệt SKU (và mỗi lần tính lại dòng mua ngoài sắt): với xưởng của lệnh, phần thiếu = nhu cầu chốt / pat còn lại của
  mọi lệnh chưa xong − tồn chốt / pat đã cắt, quy ra sắt phi / la tấm × 1,01, trừ tồn khả dụng và hàng tồn chung đang về; làm tròn lên
  1 lần. Thiếu → thêm / tăng 1 dòng mua chưa ký có cờ tồn chung trong đề xuất của lệnh vừa duyệt; thừa → hạ dòng tồn chung chưa ký.
  Dòng đã ký không sửa. Hai lần duyệt cùng lúc không mua 2 lần (khoá theo xưởng + vật tư).
- Dòng tồn chung: nhận hàng không giữ cho lệnh nào; lượt tính theo lệnh, huỷ SKU, Bảng mốc, Vật tư cần về, Kiểm dữ liệu "lệnh kết thúc
  còn dòng mua" đều bỏ qua dòng này. Huỷ cả lệnh / huỷ SKU không đóng dòng tồn chung mà chạy lại mua gộp cho xưởng (lỗi thì báo Admin
  qua tin "lỗi tạo dòng mua ngoài sắt"). Đổi xưởng lệnh không chuyển kho nhận của dòng tồn chung. "Đóng phần thiếu" giữ cờ tồn chung.
- Admin "Tính mua tồn chung" (`POST /material-yield-recipes/shared-pool/recompute-purchase`): chạy cho mọi xưởng, gọi lại không tạo
  dòng trùng; xưởng lỗi thì các xưởng khác vẫn ghi, cuối cùng báo xưởng lỗi.
- Dòng đề xuất trả thêm `sharedPool` (FE gắn nhãn "Mua tồn chung").

## Kho xuất sắt phi / la tấm cho Phôi
- Dòng "Dùng chung" của phiếu xuất nhận sắt là nguyên liệu của công thức đã bật (sắt cây vẫn "xuất theo lệnh"). Không cần Phôi xác nhận
  nhận, không trần theo định mức lệnh; vượt tồn chưa giữ thì chặn như cũ.

## Phôi báo cắt → tồn chung
- Route mới `POST /material-yield-recipes/shared-pool/step-batches`, `…/step-bundles` (gửi KCS), `GET …/shared-pool/summary`: báo theo
  công thức + xưởng, không chọn lệnh. Tài khoản có xưởng chỉ báo / xem / gửi KCS cho xưởng mình; tài khoản không có xưởng phải chọn xưởng.
  Không chặn "chưa nhận nguyên liệu", báo vượt được.
- KCS chấm đợt tồn chung như đợt theo lệnh; đạt công đoạn cuối thì vào kho của xưởng. Đợt theo lệnh (chân nhôm) vào kho theo xưởng của lệnh.
  Đợt tồn chung có ở danh sách KCS Phôi, số đỏ KCS, tin chờ lâu (lọc theo xưởng của kho).

## Hàn báo mảnh → tự trừ tồn chung
- Hàn báo mảnh (QR / màn Hàn / pallet Sơn) có dòng chốt / pat → cùng lần ghi trừ tồn chung của xưởng theo định mức (Sơn trừ thay khi mảnh
  không qua Hàn). Không kiểm tồn, tồn âm được. Lần báo trước giờ bật không trừ. KCS ghi THIẾU ở lô Hàn thì cộng lại phần thiếu (mảnh chưa
  làm), phần lỗi không cộng.

## Thiếu theo ngày + tin sáng
- Thêm dòng chốt / pat theo xưởng (cung = tồn chung, có thể âm → "Tồn chung âm — kho đếm lại") và dòng sắt phi / la tấm theo xưởng (phần
  chưa phủ quy ra × 1,01, gộp nhu cầu theo lệnh cũ của nguyên liệu đó). Ngày cần = ngày bắt đầu Hàn (bắt đầu Phôi + 1). Dòng có `pool`,
  `warehouseName`, `negativeStock`. Tin sáng có dòng tồn chung kèm tên xưởng, không thêm loại tin.

## Hộp nhắc "Bắt đầu" sớm
- `GET /production-orders/:id/floor-start-check` (cùng quyền, cùng kiểm xưởng với "Bắt đầu"): `warn` khi SKU chưa bắt đầu và ngày bắt đầu
  Phôi kế hoạch còn từ 4 ngày trở lên; kèm sắt cây lệnh này còn chờ về mà ô đó đang giữ cho lệnh khác, và lệnh sớm hơn còn chờ ô sắt lệnh
  này đang giữ. Chỉ nhắc, không chặn.

## Kiểm dữ liệu
- Mới: "Tồn chung âm — kho đếm lại" (mức thấp; "Tồn kho âm" không còn báo vật tư ra tồn chung), "SKU khai pat 2 kiểu — soát trùng",
  "Mảnh có chốt / pat tồn chung mà không qua Hàn lẫn Sơn".

## Migration (chạy `prisma migrate deploy`)
- `20261207100000_loi_c_ton_chung_chot_pat`: cột `sharedPoolSince`; đợt báo cắt công thức cho phép không có lệnh + cột kho (ràng buộc đúng
  1 trong 2); cờ `sharedPool` trên dòng mua.
- `20261207100100_loi_c_shared_pool_consume`: loại bút toán kho `SHARED_POOL_CONSUME`.
- Không chuyển dữ liệu cũ. Không biến môi trường mới.

## Việc ngày bật (thứ tự)
1. Buổi đếm tồn đầu kỳ: nhập tồn sắt phi, la tấm, chốt, pat theo từng kho xưởng.
2. Soát dòng mua / giữ chỗ THEO LỆNH còn mở của sắt phi / la tấm sinh từ công thức sắp bật (không tự gỡ khi bật) — đóng / nhả tay nếu có.
3. Admin bật "Theo tồn chung" từng công thức chốt / pat.
4. Admin bấm "Tính mua tồn chung".

## Giới hạn biết trước
- Sắt phi / la tấm đã xuất cho Phôi mà chưa cắt không nằm trong tồn nào → lượt mua có thể mua dư phần đó (thừa vào tồn chung).
- Phôi báo chốt theo kg nguyên.
- Route cũ báo mảnh `POST production-orders/:id/production-batches` (FE không còn dùng) không trừ tồn chung.
- Hộp nhắc ghép lệnh đang giữ theo vật tư + chiều dài, chưa tách theo kho xưởng (chỉ là thông tin).
- Sửa vật tư vào / ra, số cái mỗi đơn vị của công thức đã bật chưa có rào chắn.
