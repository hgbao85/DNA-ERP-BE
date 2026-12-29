# 26/12/2026 - Sửa các lỗi cũ ghi trong "Giới hạn đã biết" và sổ việc

## Vì sao

Các lượt soát tháng 12 ghi lại nhiều lỗi có từ trước, chưa sửa. Đợt này soát lại từng lỗi trên code mới nhất: lỗi nào còn thật và rõ cách làm thì
sửa, lỗi nào phụ thuộc cách làm của công ty thì gom thành câu hỏi, lỗi nào đã hết thì ghi lại để khỏi soát nữa.

## Mua sắt cây

- **Cần thêm mà phần đặt dư đã đủ che:** "Cần mua" của dòng đã ký nay tăng theo. Ví dụ ký cần 40 đặt 50, thêm SKU cần 48: Kho nhận 50 thì giữ cho lệnh
  48 (trước chỉ 40, xuất sắt bị chặn ở 40). Chỉ tính dòng cùng chiều dài cây với phương án mới.
- **Nhiều dòng chưa ký:** nhu cầu giảm hoặc tăng thì tổng các dòng luôn bằng đúng số phải mua (trước đây dòng thứ hai giữ nguyên nên mua thừa).
  Đổi cỡ cây thì mọi dòng chưa ký đổi theo. Dòng hết nhu cầu đóng ngay.
- **Huỷ SKU dùng loại sắt riêng:** dòng mua loại sắt đó được hạ hoặc đóng, hàng đã nhận chưa xuất được nhả cho lệnh khác.
- **Đang tính lại phương án sau khi huỷ SKU:** SKU còn lại Kết thúc trong lúc đó thì không giữ sắt cho lệnh đã xong; Kho đã xuất sắt trong lúc đó thì giữ
  phương án cũ và báo như bình thường.

## Mua ngoài sắt, giữ hàng

- **Huỷ SKU mà vật tư chỉ SKU đó dùng:** hàng đang giữ được nhả, lệnh khác không mua thừa. Đã xuất 20 trong 50 thì giữ đúng 20.
- **Hàng về cho lệnh đã Kết thúc hết:** phần chính đã có ở commit `4febd13` (chốt trong `creditPool`, nhả nốt sau khi nhận). Đợt này thêm điều kiện: lệnh còn
  SKU chưa huỷ mà chưa có lệnh sản xuất thì hàng về vẫn giữ cho lệnh; dòng mua gộp tồn chung thì bỏ qua bước nhả.
- **Bấm Kết thúc khi lệnh còn SKU đã duyệt mà chưa có lệnh sản xuất:** trước đây cả lệnh bị ghi "Hoàn thành" và nhả hết hàng đang giữ; Admin bấm "Tạo lại" xong
  thì tổ Hàn / Sơn vẫn không thấy SKU đó. Nay lệnh ở "Đang sản xuất", hàng còn giữ; SKU cuối Kết thúc mới nhả. Màn Kiểm tra dữ liệu dùng cùng điều kiện nên không báo oan.
- **Vật tư "Làm tròn khi mua", nhận về số lẻ:** tính lại không còn sinh dòng mua dưới 1 đơn vị.
- **Một dòng đã nhận vượt:** dòng đã ký còn lại được hạ đủ.
- **Duyệt đơn có dòng số mua 0:** bị chặn, câu lỗi ghi rõ vật tư nào.

## Chân nhôm (công thức theo lệnh)

- Số cần làm và số nguyên liệu còn được xuất nay tính theo kho của đúng xưởng, biết phần đã làm, đã đan, hàng có sẵn trong kho. Trước đây màn hình trừ phần đã
  làm hai lần nên báo đủ khi còn thiếu. Ví dụ cần 120 chân, 1 thanh ra 12: xuất 6 thanh, làm 72 chân thì còn xuất 4 thanh, còn làm 48 chân.
- Số mua của lệnh không đổi.

## Nút "Tạo lại" và lệnh đã huỷ (Quản trị, Module nghiệp vụ > Lệnh sản xuất)

- Lệnh đã huỷ có nút **"Đóng nốt dòng mua"**: đóng dòng mua còn mở, nhả hàng đang giữ. Bước này lỗi lúc huỷ thì Admin có tin báo. Thêm bộ lọc "Đã huỷ".
- "Tạo lại" duyệt nốt phương án cắt bị kẹt do lỗi lúc tự duyệt (nay lỗi này có tin báo Admin). Phương án tính trước khi huỷ SKU thì không duyệt, báo bấm
  Tính lại ở Cắt sắt. Phần sắt lỗi thì phần ngoài sắt vẫn được tính.
- Lệnh có SKU đã duyệt mà tạo lệnh sản xuất lỗi: nút tạo đúng SKU đó, không báo nhầm "mọi SKU đã Kết thúc".
- Máy chủ khởi động lại giữa lúc huỷ SKU: lượt chạy bù hạ cả dòng mua của SKU đã huỷ.
- Duyệt phương án cắt, đổi xưởng, thay file phiếu ký chờ được 30 giây khi người khác đang giữ dòng mua; đổi xưởng cùng lúc nhận hàng không còn khoá chéo.

## Thông báo

- "Phương án cắt chưa duyệt được" tự đóng khi không còn phương án nào kẹt.
- "n vật tư cần mua": đổi số ngay sau khi người mua làm xong phần mình; người hết việc thì tin tự đóng, có việc mới thì tin hiện lại.
- "Nhập lại số mua" tự đóng khi dòng về 0. "Đã đủ hàng" chỉ gửi 1 tin cho 1 phiếu nhận. Huỷ dòng lỗi KCS chuyền kiểm thì tin báo lỗi đóng theo.
- Sửa vài câu chỉ sai người làm hoặc sai tên menu.

## Màn hình

- **Lỗi tải không còn hiện thành "không có gì":** Đơn đặt hàng, Lệnh mua vật tư, Theo dõi mua hàng, Lịch sử đã mua, Nhập kho nhận hàng, Tổng hợp vật tư, Tổng hợp lệnh SX, Tệp
  đính kèm, Đề xuất mua (Quản trị) đều ghi rõ đang tải / lỗi và có nút Thử lại.
- **Đã lưu mà tải lại lỗi** thì không báo "thất bại" nữa.
- **Đơn đặt hàng:** ghi quy cách nệm, nút gỡ hiện "Đang gỡ… / Đã gỡ" và khoá lại, nút phụ mờ khi chờ, hộp "Sếp đã duyệt" cuộn được trên màn thấp.
- **Số lệnh** hiện ở đầu trang chi tiết Lệnh mua vật tư, Theo dõi mua hàng, Lịch sử đã mua.
- Nhãn "Đủ tồn kho (0 …)" đổi thành "Không cần mua". Tệp đính kèm ghi đúng số đã đặt / đã nhận.
- Vật tư cần về: nút "Theo ngày" ăn ngay lần bấm đầu; vật tư về hai kho thì tổng tách theo kho.
- Lịch sử KCS Hàn / Sơn ghi cả số không đạt.

## Kho, định mức, KCS

- Thủ kho được gán 1 kho chỉ thấy vật tư kho mình ở màn xuất vật tư tiêu hao.
- Câu báo giới hạn kho ghi tên kho, không ghi mã.
- Định mức đang chờ Giám đốc duyệt thì không nộp lại được (trừ Admin); Giám đốc từ chối rồi mới sửa.
- Câu lỗi KCS không còn in mã trạng thái tiếng Anh.
- Danh sách "cần kiểm lại phương án cắt" bỏ lệnh đã huỷ / đã Kết thúc.

## Sức khoẻ dữ liệu

- Thêm 2 phép kiểm: dòng mua của vật tư không SKU nào của lệnh còn dùng; vật tư lấy từ 2 nguồn mua. Phép kiểm "lệnh đã huỷ còn dòng mua" soát thêm dòng đã ký.
  Chạy trên bản sao dữ liệu ở máy: 0 dòng.

## Kiểm tra

- `nest build` đạt; `tsc` chỉ còn 2 lỗi cũ ở `prisma/seed-*.ts`; eslint 0 lỗi, prettier đạt.
- jest theo file đổi: 226 bộ / 5.689 ca đạt. Test mới chạy trên code cũ thì đỏ đúng lý do (44 ca vòng 1, 6 ca vòng 3).
- Test tích hợp cả bộ trên DB test: 57 file / 999 ca đạt, trong đó 2 file mới 69 ca.
- Giao diện: tsc sạch, eslint 0 lỗi, vitest 205 file / 2.178 ca đạt.
- Bấm thử trên bản sao dữ liệu: mua hàng, kho (Sơn, Phụ kiện, Phôi, Thành phẩm), Tổ Phôi, KCS, QLSX, Quản trị.
- Chưa chạy: test API qua HTTP (`test/*.e2e-spec.ts`). Chưa bấm được: lịch sử KCS có số không đạt, booking chờ xuất (bản sao không có dòng nào), mới có test tự động.

## Ghi chú deploy

- Không migration, không biến môi trường mới. Đưa BE lên trước hoặc cùng lúc với FE (màn chân nhôm và nút "Đóng nốt dòng mua" cần BE mới; FE gặp BE cũ thì dùng cách
  tính cũ).
- Hàng đang giữ sẵn cho lệnh đã Kết thúc từ trước không tự nhả: xem phép kiểm "PI đã Kết thúc mà vẫn giữ hàng dư".

## Giới hạn đã biết

Chưa sửa vì cần chốt cách làm:

- Huỷ SKU đã xuất vật tư tiêu hao: phần đã xuất vẫn tính cho SKU còn chạy, có thể mua thiếu.
- Sắt đang về khác chiều dài cây với phương án mới vẫn được tính là đủ, máy không mua thêm. **Đã sửa 29/12:** mua đủ cỡ mới, báo người mua
  phần cỡ cũ thừa (xem `changelog-2026-12-26-nhap-bang-cat.md`).
- "Đóng phần thiếu" dòng sắt cây chưa tính lại số cần mua; Thay phiếu đơn của lệnh đã Kết thúc hết cũng vậy.
- Đổi quy cách nệm hoặc tăng số ở đơn nháp đã in phiếu xin ký: chưa ai được báo in lại.
- Một vật tư vừa mua theo mảnh vừa theo công thức của lệnh; hai lệnh cùng trừ một phần hàng dư: chưa chia được. Sức khoẻ dữ liệu có cảnh báo vật tư
  lấy từ 2 nguồn mua.

Còn lệch nhỏ, chấp nhận:

- Huỷ SKU dùng loại sắt riêng: hàng đã nhận chưa tự nhả khi vật tư đó còn dòng mua của nguồn khác, khi dòng mua sắt đã nhận đủ, hoặc khi cả phần sắt
  lấy từ tồn.
- Xuất tròn 41 khi lệnh giữ 40,27 thì lệnh khác có thể mua thừa 1. Vật tư cân đo hụt 0,0001 vẫn sinh dòng 0,0001 khi Đóng phần thiếu.
- Chân nhôm KCS loại được tính vào số nguyên liệu còn được xuất, không tự tăng số mua.
- Tin "nhu cầu giảm" của sắt cây có thể tự đóng sớm khi Kho nhận quá số cần. Người mua đã bấm "Đã xử lý" thì lần tính sau tin hiện lại.
- Lệnh khác nhả hàng sau khi lệnh này đã tính xong: số mua không tự giảm, Admin bấm "Tạo lại".
- Lệnh đã Kết thúc từ trước mà còn giữ hàng dư: chưa có nút nhả trong app.
- Phương án cắt tính trước bị cũ sau khi Giám đốc duyệt (đổi định mức, thiếu tồn) mà bước tạo lệnh hoặc duyệt phương án lỗi: đã sửa cùng ngày, xem
  `changelog-2026-12-26-phuong-an-cu-tao-lai.md`.
