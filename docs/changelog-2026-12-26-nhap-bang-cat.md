# 26/12/2026 - Nhập bảng cắt từ tool (phần máy chủ), cập nhật 29/12

## Vì sao

Xưởng nào chạy tool cắt ở ngoài thì ERP ngừng tự tính cắt sắt cho xưởng đó. Người tính chạy tool, thống kê Phôi tải file lệnh cắt lên, ERP kiểm rồi dùng như phương án cắt
hiện nay. Mua sắt, giữ kho, duyệt, xuất sắt, hướng dẫn cắt giữ nguyên.

Công tắc **theo từng xưởng** `cutPlanSourceByWorkshop`: `SOLVER` (ERP tự tính, **mặc định**) hoặc `IMPORT` (nhập từ tool). Trước mắt chỉ Phú An chạy tool (quản lý chốt).
Chưa bật thì không ai thấy gì khác, trừ mục "Cây lẻ" ở màn kho Phôi.

## Đã làm

### Đọc và kiểm file (`src/modules/cutting-proposals/cut-import/`, hàm thuần)

- Nhận bảng cắt theo tiêu đề, không theo tên file. Đọc loại sắt, dài cây, lưỡi, tề đầu, kiểu cắt, số cây, số bó, đoạn chốt, cột tận dụng.
- Tự tìm mã hàng và số bộ bằng cách đếm đoạn so với định mức; nhiều nhóm cùng khớp thì không tự chọn.
- **Chặn:** thiếu đoạn, đoạn định mức không có, thiếu loại sắt, kiểu cắt không vừa cây, dài cây sai (cây đặt riêng phải là bội 50 mm), cây lẻ quá số kho Phôi còn, file
  trùng nội dung, nhầm mã hàng, lệnh cắt hàn nối đuôi.
- **Chỉ nhắc:** thừa đoạn, cây đặt riêng, xưởng không có máy laser, kho Phôi còn đoạn hoặc cây lẻ dùng được, dài cây khác cỡ lệnh đã đặt mua, số bó không khớp số
  cây.
- **Đọc được cả:** hộp ghi không có chữ H (`25x50x0.8`), tên sắt có kèm chữ gia công phía sau. Tên không đọc được thì người nhập chọn tay trong các loại sắt của định mức.
- **Dư mỗi cây là số âm** trong file: coi là kiểu cắt không vừa cây, chặn.
- **Sheet sắt lá (`LA…`):** bỏ qua, có nhắc, vì sắt lá là linh kiện chứ không cắt từ cây. **Đoạn chốt** (tiêu đề có chữ CHỐT hoặc dài đúng 40 mm): lưu được, ghi chú là ERP
  không theo dõi; định mức có cỡ đó thì tính như đoạn thường.
- File có nhiều chiều dài cho một loại sắt thì máy chọn sẵn cỡ để mua: cỡ lệnh đã đặt mua, rồi cây chuẩn, rồi cỡ nhiều cây nhất. Người nhập đổi được.
- Cây lẻ được dùng gồm cả cây đang giữ và cây đã mua về cho chính lệnh đó, ở mọi chiều dài.
- **Hao hụt chỉ để xem**, không so ngưỡng ở bước nào (quản lý chốt: thống kê nhập sao thì hệ thống lấy vậy). Phương án ERP tự tính vẫn giữ ngưỡng như cũ.
- Mã hàng chưa lên lệnh thì không thuộc xưởng nào, nên nhập được cho xưởng khác kể cả khi mã vừa bị trả về từ lệnh cũ.

### API `cutting-imports`

| API | Việc | Ai |
|---|---|---|
| `GET status` | xưởng nào lấy bảng cắt từ đâu, tài khoản có được nhập không, số lệnh cần nhập lại, số bảng đã nhập chưa dùng | mọi tài khoản |
| `GET options` | mã hàng đang chờ, lệnh cần nhập lại, xưởng nhập được | thống kê có tổ Phôi, Admin |
| `POST match`, `POST preview` | tìm mã hàng; kiểm bảng (không ghi gì) | như trên |
| `POST /` | lưu; có `Idempotency-Key`. Số liệu đổi sau lúc xem thì 409 | như trên |
| `GET /`, `GET :id`, `DELETE :id` | bảng đã nhập; xem lại cách cắt và chỗ đã sửa so với file; xoá bảng chưa dùng | như trên |

Thống kê gắn một xưởng thì chỉ nhập được cho xưởng đó. Xưởng đang để ERP tự tính thì báo 409.

### Nối vào lệnh sản xuất

- Bảng nhập lưu thành phương án cắt có `source = IMPORT`. KHSX tạo lệnh hoặc trả lại kèm lý do, Giám đốc duyệt, kho giữ và xuất sắt đi đúng đường cũ.
- **Hai cách chạy song song:** chỗ nào ERP tự tính cắt (tính lô, "Tính lại theo xưởng", huỷ SKU, "Tạo lại", đổi định mức…) đều hỏi nguồn bảng cắt của đúng xưởng đó. Xưởng
  nhập từ tool thì không chạy bộ giải. Phú An nhập từ tool thì MC Laser và "2 máy" báo 409 kèm lý do, vì chỉ Phú An có máy laser.
- Mỗi phương án trả thêm `cutSource`: xưởng của nó hiện lấy bảng cắt từ đâu. Giao diện dựa vào field này, không tự suy.
- Tính bằng ERP không làm mất bảng nhập đang chờ của cùng mã hàng, và ngược lại. Hai bản nằm chung một danh sách, KHSX chọn.
- **Dấu "cần nhập lại bảng cắt"** trên lệnh (`cutReimportReason`, `cutReimportAt`): chỗ nào trước đây ERP tự tính lại thì với xưởng nhập từ tool nay đánh dấu và báo thống kê
  Phôi của xưởng cùng Admin.
- **Nhập lại là thay luôn:** lưu xong thì bảng mới thay bảng cũ, giữ chỗ và dòng mua theo bảng mới, kể cả lệnh Giám đốc đã duyệt, không ai phải duyệt lại (quản lý chốt).
- **Lệnh đã xuất sắt:** giữ bảng cũ, không cho thay.
- **Lệnh có phiếu xuất hoặc phiếu chuyển kho (dòng sắt) đang chờ ký:** chưa thay được bảng, kể cả bấm "Tạo lại"; câu báo ghi mã phiếu để thủ kho xác nhận hoặc huỷ.
- **Lệnh đang chờ nhập lại mà chưa xuất cây nào:** máy cắt không tự kéo lệnh, không giục thủ kho xuất sắt. Có bảng mới thì chạy tiếp, giục theo số mới. Thủ kho vẫn xuất
  được, màn chỉ nhắc nên chờ.
- **Bị trả lại:** KHSX trả lệnh, QLSX hoặc Giám đốc từ chối thì người nhập bảng nhận tin kèm lý do, bảng ghi "Bị trả lại".
- **Mã hàng không có đoạn sắt nào** (gỗ, sofa): ERP vẫn tự lập phương án 0 cây như cũ, không đòi nhập bảng cắt, không đánh dấu nhập lại.
- Xưởng chuyển về `SOLVER` mà còn bảng đã nhập chưa dùng: thống kê vẫn thấy mục "Nhập bảng cắt" để xem và xoá.
- Đổi xưởng về `SOLVER` khi còn lệnh có dấu: Admin bấm "Tạo lại" ở lệnh đó, ERP tính lại và xoá dấu.
- Bảng nhập lại đã lưu mà bước duyệt lỗi: ghi "Chưa dùng được" (`NOT_APPLIED`), Admin bấm "Tạo lại" là dùng được.
- Bảng nhập chỉ xoá được ở "Nhập bảng cắt" (người nhập, Admin), không xoá được bằng nút xoá phương án của QLSX.
- Xoá đơn hàng có dòng nằm trong bảng cắt đã nhập: câu chặn chỉ sang "Nhập bảng cắt" > "Đã nhập" để xoá bảng.
- Đánh dấu, bỏ dấu, lưu, duyệt bảng đều phát tin realtime để màn đang mở tự cập nhật.

### Khúc thừa giữ lại = cây lẻ kho Phôi (`src/modules/stock/phoi-offcuts.*`)

| API | Việc |
|---|---|
| `GET /phoi-offcuts` | cây khác chiều dài chuẩn ở các kho Phôi, kèm số đang giữ cho lệnh |
| `POST /phoi-offcuts` | nhập khúc thừa vào kho; bắt buộc `Idempotency-Key` |
| `POST /phoi-offcuts/count` | đếm lại một dòng; tồn vừa đổi thì 409 |

- Chiều dài là bội 50 mm vì phần cắt chỉ đọc được cỡ đó. Lời nhắc lúc nhập bảng cắt thấy mọi cỡ; ERP tự tính chỉ dùng lại cây dài 4.000–6.500 mm.
- **Ai nhập được:** Admin mọi kho Phôi; thủ kho đang làm ở kho Phôi thì kho đó; thống kê có tổ Phôi thì kho Phôi của xưởng mình.
- Thống kê chỉ đếm lại được dòng đã có khúc thừa nhập ở đây và chỉ bớt tối đa số khúc thừa còn lại. Cây nguyên do thủ kho Phôi kiểm kê.
- Đoạn cắt vượt không nhập ở đây: KCS đạt là tự vào tồn đoạn.

## Lỗi tìm ra khi soát và thử, đã sửa

- **Ba lỗi chen nhau (mất đồng bộ khi hai người bấm cùng lúc):** lưu bảng đúng lúc huỷ SKU, duyệt đúng lúc đổi định mức, dùng bảng mới đúng lúc thủ kho xuất sắt. Thứ tự khoá
  nay là: dòng mua → dòng lệnh (`lockPiForPlan`) → phương án → giữ chỗ → tồn.
- "Tạo lại" ra bản ERP tính vượt ngưỡng: tin báo ghi sai lý do "Phôi chưa xuất sắt được". Nay ghi đúng lý do và nói rõ lệnh vẫn dùng bảng cũ.
- Mã hàng bị trả về từ lệnh cũ còn mang xưởng cũ nên không nhập được cho xưởng khác. Đã bỏ ràng buộc này.
- Lưu bảng nhập làm mất bản ERP đang tính của cùng mã hàng (và ngược lại). Nay mỗi nguồn chỉ dọn bản cũ của mình.
- **Đổi chiều dài cây khi đã đặt mua cỡ khác (có từ trước, gặp cả ở phương án ERP tính):** hàng đang về cỡ cũ vẫn tính là đủ nên không mua cỡ mới, thiếu sắt. Nay cỡ mới
  mua đủ, người mua và Giám đốc nhận tin phần cỡ cũ thừa. Nhập lại hoặc huỷ mã hàng thì hạ luôn số cần của dòng cỡ cũ; đổi về cỡ cũ thì số cần tự nâng lại.
- **Xuất sắt đúng lúc bảng cắt đổi (có từ trước):** thủ kho mở màn theo bảng cũ vẫn xuất được sau khi bảng mới đã duyệt. Nay máy chủ kiểm lại sau khi khoá, khác thì báo
  tải lại trang.
- Đổi bảng cắt khi còn phiếu xuất chờ ký thì phiếu đó không xác nhận được nữa. Nay chặn trước, kèm mã phiếu.
- ERP tính dở mà thống kê vừa nhập xong thì lượt tính xong sau đè mất bảng nhập. Nay bảng nhập được giữ, lượt tính bị bỏ.
- "Tạo lại" ở lệnh một mã hàng hoặc lệnh có bảng nhập hỏng thì báo xong mà không làm gì, hoặc kẹt. Nay làm đúng hoặc nói rõ vì sao chưa được.
- Bảng nhập không dùng được thì tin cho Admin nói như phương án ERP tính. Nay ghi đúng là bảng nhập, lệnh có còn dùng bảng cũ không, và việc phải làm.
- Bấm Lưu lần hai khi lần đầu chưa xong thì nhận trạng thái sai. Nay hai lần nhận cùng một kết quả.
- Kiểm kê khúc thừa: thống kê bớt được cả cây nguyên cùng chiều dài. Nay chỉ bớt được khúc thừa đã nhập.
- Mấy câu báo lỗi lộ tên hàm và id vật tư: đổi sang mã vật tư, lời thường.
- **Đoạn chốt có trong định mức bị rơi khỏi bảng lưu:** màn kiểm đếm đủ đoạn nhưng kiểu cắt lưu xuống thiếu cỡ đó, tổ Phôi không có dòng để báo. Nay lưu như đoạn thường.
- **Nhập lại hoặc huỷ mã ra ít sắt hơn:** dòng mua đã ký không hạ, kho vẫn giữ đủ số cây cũ, nên lệnh khác phải mua thêm và kho xuất được quá bảng cắt. Nay hạ dòng mua và chỉ
  giữ đúng số cây còn cần. Vật tư còn dòng mua không ghi chiều dài của nguồn khác thì phần hàng đã về để nguyên, vì không tách được của ai.
- **Mã hàng không có đoạn sắt bị kẹt ở xưởng nhập từ tool:** ERP không tính, màn nhập lại đòi có file. Nay đi đường 0 cây.
- **Lệnh chờ nhập lại vẫn bị máy cắt tự kéo và giục xuất theo bảng cũ.** Nay dừng cả hai.
- Đổi xưởng đúng lúc đang duyệt bảng nhập lại thì bảng của xưởng cũ vẫn được dùng. Nay báo 409, lệnh còn nguyên dấu.
- Lệnh bị trả hoặc bị từ chối thì người nhập bảng không biết. Nay có tin kèm lý do.
- Tin cho người mua chỉ ghi tên sắt trong khi một tên có nhiều cỡ. Nay ghi thêm quy cách và chiều dài cây của dòng đã đặt.

## Kiểm

- **Đã ghép với bản "vật tư xuất dùng chung" (`b4a2de6`) và chạy lại từ đầu, số dưới đây là sau khi ghép.** Migration chạy được cả trên DB trống lẫn DB đã có migration đầu của phần này.
- **Đơn vị:** 238 bộ, 6.417 ca của các phần liên quan, đạt hết. **API qua HTTP:** đủ 15 file, đạt hết.
- **Tích hợp trên Postgres thật:** đủ bộ 62 file, 1.199 ca, đạt hết. Lượt đầu (trước khi ghép) đỏ 17 ca ở 4 file: 1 ca là lỗi thật (nhả nhầm hàng mua đã về của nguồn khác), đã sửa; 13 ca do
  `n1-nhom1` tự lắp module, thiếu dịch vụ mới; 3 ca do DB thử mới tạo không có Admin nào để nhận tin. Chạy lại cả 4 file đều đạt.
- Riêng nhập bảng cắt và khúc thừa: 4 file, 159 ca, có cả ca hai người bấm cùng lúc.
- **Chuỗi thao tác ngẫu nhiên** (nhập lại, huỷ mã, nhận hàng, xuất sắt, đổi xưởng), so tồn – giữ chỗ – mua sau mỗi bước: 923 chuỗi đường nhập, 400 chuỗi đường ERP tự tính so với bản
  đã đẩy. Chuỗi nào từng lệch thì chạy lại sau khi sửa, đều đúng.
- `tsc` chỉ còn 2 lỗi cũ ở `prisma/seed-*`; eslint, prettier sạch; `nest build` đạt.
- **Bấm thử trên bản sao dữ liệu:** xem changelog FE cùng tên.
- **Chưa thử được:** file thật của một đơn; mã hàng không có đoạn sắt chỉ có test, vì dữ liệu hiện không có mã nào như vậy.

## Trước khi bật (ghi chú deploy)

1. Chạy 2 migration: `20261226200000_nhap_bang_cat` (chỉ thêm cột) và `20261229100000_bang_cat_theo_xuong` (đổi công tắc chung thành theo từng xưởng, bỏ cách tính hao riêng của
   bảng nhập). Nơi đang bật công tắc chung thì tự chuyển thành chỉ Phú An nhập từ tool.
2. Deploy máy chủ trước, giao diện sau.
3. Muốn lấy đoạn dư kho Phôi bù chỗ thiếu thì cần `SEGMENT_STOCK_ENABLED=true`.
4. Admin gán tổ Phôi cho tài khoản thống kê (Người dùng › Nhập thay). Tài khoản phải thuộc vai tổ Phôi hoặc thủ kho thì mới nhập được khúc thừa, vì cần quyền xem tồn kho.
5. Cấu hình hệ thống › Máy cắt › "Bảng cắt lấy từ": đặt Phú An = "Nhập từ tool".

## Bổ sung 29/12: đoạn V14 ngắn cắt tay từ phôi dư

Quản lý chốt: tool chừa đoạn V14 dưới 120 mm ra khỏi file thì người nhập khai "cắt tay từ phôi dư" rồi lưu.

- Chỉ khai được với sắt V14 (mọi độ dày), đoạn dưới 120 mm (đúng 120 mm thì không), và bảng phải còn ít nhất 1 cây loại V14 đó (không có cây nào xuất thì Phôi không báo cắt được). Đoạn khác thiếu vẫn chặn.
- `edits.manualCut: [{ segmentSpecId, qty }]`; số áp dụng không vượt phần còn thiếu sau khi trừ số cắt trong file và số lấy từ kho. `segments[]` của xem trước thêm `manualCut`, `canCutByHand`.
- Lưu ở `pieceSummary[].manualCut` của dòng phương án (`demand` vẫn gồm số này), không thêm cột. Lịch sử sửa thêm loại `MANUAL_CUT`, nên giao diện phải lên cùng lượt.
- Tự tìm mã hàng bỏ qua các đoạn này, nên file chừa đoạn ngắn vẫn nhận ra mã. Tên hoặc số bộ ghi trong file lại chỉ sang mã khác thì đưa cả hai ra cho người nhập chọn, không tự chọn.
- Phôi: đoạn cắt tay không tính vào sắt đã xuất, ở cả chỗ chặn báo cắt vượt sắt đã nhận, cân đối sắt, sắt còn lại khi huỷ mã. Báo cắt và KCS như đoạn khác.
- Cỡ vừa cắt từ cây vừa cắt tay: đoạn báo trước tính là cắt từ cây, hết số đó mới tới phần cắt tay. SKU đã huỷ mà cho cắt tiếp vẫn báo đủ đoạn cắt tay dù sắt đã xuất đã hết.
- Thống kê máy cắt bỏ đoạn cắt tay khỏi số cây, số đoạn, tốc độ của máy (giờ báo vẫn là mốc tính tốc độ). Cỡ vừa cắt máy vừa cắt tay: cộng dồn mọi lần báo của lệnh, đoạn báo trước là máy cắt, hết phần lấy từ cây mới tới cắt tay, cắt quá số đó (cắt bù) lại tính cho máy.
- Test: `test/integration/nhap-bang-cat-cat-tay.integration.spec.ts` (có ca đối chứng bỏ số khai thì bị chặn).

Lệnh đang chờ nhập lại bảng cắt: quản lý chốt chỉ nhắc thủ kho, không khoá xuất sắt. Giữ như cũ.

## Bổ sung 30/12: duyệt cùng lúc hai lệnh dùng chung sắt trong kho

- **Lỗi:** hai lệnh cùng lấy một loại đoạn dư (kho 50, lệnh A dùng 40, lệnh B dùng 30), Sếp duyệt gần như cùng lúc thì cả hai đều qua. Lệnh giữ chỗ sau thiếu 20 đoạn, chỉ có một dòng log.
- **Cây lẻ cũng bị:** cổng có khoá từ 21/12 đọc "lệnh khác vừa duyệt" trước khi khoá tồn, nên lượt đứng chờ khoá thấy số cũ và lọt qua. Lệnh sau ghi "đã duyệt" rồi mới lỗi, phương án cắt kẹt nháp.
- **Sửa:** thêm cổng đoạn dư có khoá `assertPreSolvedSegmentsInTx`, chạy trong cùng transaction ghi "đã duyệt", trước cổng cây lẻ (cùng thứ tự khoá với `approve()`). Cả hai cổng khoá hết rồi mới đọc.
- **Kết quả:** lệnh sau bị chặn trước khi ghi gì, vẫn nằm chờ Sếp, câu lỗi ghi rõ còn bao nhiêu và bao nhiêu đoạn vừa duyệt cho lệnh khác. Áp dụng cho cả lệnh gộp và lệnh lẻ, cả xưởng nhập từ tool lẫn ERP tự tính.
- Không có migration, không đổi API. Test: `test/integration/nhap-bang-cat-duyet-cung-luc.integration.spec.ts`.

## Bổ sung 30/12: đoạn cắt xéo và tiêu đề có ngày in lệnh

Thử file một đơn thật thì lộ hai chỗ, đã sửa:

- **Đoạn cắt xéo xếp lồng bị chặn lưu** ("số dư trong file không khớp dài cây"). Hai đoạn cạnh nhau dùng chung một đường cắt chéo nên mỗi đoạn chiếm trên cây ít hơn chiều dài.
  - Cột có chữ "cắt xéo" thì mỗi đường cắt chung được bớt nhiều nhất bằng bề rộng cây sắt (cây có 1 đoạn xéo thì không được bớt). Dư nhiều hơn mức đó, hoặc dư số âm, vẫn chặn. Cột không có chữ này kiểm y như cũ.
  - Kiểu cắt có cả đoạn xéo và đoạn tận dụng: số dư trong file chỉ được cộng lại tối đa phần kẹp cuối cây (60 mm).
  - Số mm thật một đoạn chiếm lưu ở `pieceSummary[].barMm`; đoạn thường không có trường này. Cùng cỡ có cả đoạn xéo và đoạn thẳng thì lấy trung bình, xem phần giới hạn.
  - Chỗ chặn báo cắt vượt sắt đã nhận, cân đối sắt, cắt tiếp khi huỷ mã, sắt còn lại khi huỷ mã và số cây trong thống kê máy cắt đều dùng số này. Không có nó thì tổ Phôi cắt đủ vẫn bị báo thiếu sắt.
- **Không đọc ra tên hàng và số bộ** khi ô tiêu đề có đuôi "– NGÀY IN LỆNH …". Nay bỏ đuôi này, bỏ phần mô tả cắt xéo. Số lệnh nhà máy đứng sau tên hàng (cả đơn gộp) chỉ bỏ khi không mã nào mang đúng tên đầy đủ; một mã nằm ở hai số lệnh thì cộng số bộ.
- Không có migration, không đổi API.

## Chưa có / giới hạn

- Cùng loại sắt, cùng chiều dài mà có cả đoạn cắt xéo và đoạn thẳng: số mm mỗi đoạn là trung bình nên chỉ đúng khi đã cắt hết cỡ đó. Mới giao một phần sắt và cắt phần xéo
  trước thì vẫn có thể bị báo thiếu sắt oan (QLSX mở chặn được), hoặc trả được ít cây hơn thực tế khi huỷ mã. Báo cắt không ghi đoạn nào là xéo nên chưa tách được.
- Máy gật gù, cột tận dụng, lệnh hàn nối: mới thử bằng file tự dựng, chưa có file thật của tool.
- Loại sắt có trong định mức mà file không có: kho Phôi còn đủ đoạn mọi cỡ thì cho khai lấy hết từ kho, không đủ thì chặn.
- Nhập nhầm file mà lệnh đã được duyệt thì chưa có nút tự nhập lại; lệnh chỉ nhập lại được khi có dấu "cần nhập lại".
- Lệnh đã duyệt đổi sang xưởng nhập từ tool: dùng tiếp bảng cũ, chưa có cách nhập bảng riêng cho xưởng mới.
- Lệnh kiểu cũ (nhiều SKU, không gộp phương án): chưa nối đủ phần nhập lại. Bản sao dữ liệu không có lệnh nào như vậy.
- Chưa có chỗ gõ tay cả bảng cắt.
