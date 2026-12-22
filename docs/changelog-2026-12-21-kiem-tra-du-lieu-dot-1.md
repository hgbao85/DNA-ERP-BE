# 21/12/2026 - Kiểm tra dữ liệu đợt 1: 13 phép kiểm việc treo / số liệu lệch / trạng thái lệch (+ vòng 3 cùng ngày)

## Vì sao
Mục "Kiểm tra dữ liệu" của Admin trước đây chỉ soát tồn kho, hàng giữ, mốc thời gian, người mua phụ trách và công nhân / máy chưa gắn
xưởng. Các việc kẹt giữa chừng (phiếu chờ ký, đợt chờ KCS, lệnh chờ Sếp duyệt, lượt tính cắt treo, việc chạy nền lỗi) và trạng thái
lệch giữa lệnh / SKU / phiếu / dòng mua không ai thấy cho tới khi người dùng hỏi. Đợt 1 thêm 13 phép kiểm vào cùng khung (chỉ đọc,
tự chạy 2 lượt mỗi ngày và khi Admin bấm "Kiểm ngay", dòng mới thì Admin nhận thông báo, dòng hết lỗi tự đóng).

Vòng 3 (cùng ngày, sau khi tự soát): sửa phép kiểm chờ KCS bỏ sót ca chính, chốt ngưỡng / mức / lịch theo người dùng duyệt, sửa
gợi ý chỉ tới nút không làm được, thêm test chặn ở CI.

## BE

### Phép kiểm (`src/modules/data-health/data-health.checks.ts`)

| Mã | Mức | Bắt gì |
|---|---|---|
| `STALE_DRAFT_SLIP` | Trung bình | Phiếu xuất kho chờ ký quá 2 ngày; không tính phiếu đã "chết" (đã có ở `DRAFT_SLIP_DEAD_TARGET`) để một phiếu chỉ hiện ở một thẻ |
| `STALE_PENDING_TRANSFER` | Trung bình | Phiếu chuyển kho chờ nhận quá 2 ngày |
| `STALE_AWAITING_QC` | Trung bình | Đợt chờ KCS quá 24 giờ, gom theo (tổ, lệnh) hoặc (tổ, tồn chung của xưởng) - xem dưới |
| `CUTTING_CALCULATING_STUCK` | Trung bình | Lượt tính phương án cắt ở trạng thái "đang tính" quá 30 phút; tách lượt "Của lệnh" / "Trước khi tạo lệnh" |
| `STALE_WAITING_BOSS` | Thấp | Lệnh có SKU chờ Sếp duyệt, lần gửi sớm nhất quá 3 ngày |
| `LEGACY_WAITING_QLSX` | Thấp | SKU còn kẹt ở bước chờ QLSX của luồng duyệt cũ |
| `QC_REVIEW_ANOMALY` | Cao | Đợt mảnh bị chấm KCS nhiều lần, hoặc đã chấm xong mà số đạt âm |
| `DRAFT_SLIP_DEAD_TARGET` | Trung bình | Phiếu chờ ký có dòng thuộc SKU đã huỷ, lệnh đã huỷ / đã hoàn thành, hoặc lệnh mà mọi SKU còn hiệu lực đã Kết thúc (1 dòng / phiếu) |
| `CANCELLED_PI_UNBOUGHT_PURCHASE` | Trung bình | Lệnh đã huỷ còn dòng mua chưa mua, số cần mua > 0, không tính dòng tồn chung |
| `PI_STATUS_MISMATCH` | Trung bình | Lệnh "Đang sản xuất" mà mọi SKU đã Kết thúc, hoặc lệnh "Hoàn thành" mà còn SKU chưa Kết thúc |
| `ACTIVE_SKU_NO_APPROVED_CUT` | **Cao** | SKU đang chạy, xưởng không gia công ngoài, định mức có sắt cây, nhưng lệnh không có phương án cắt đã duyệt |
| `ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE` | Trung bình | SKU đang chạy chưa có xưởng hoặc kho thành phẩm |
| `JOB_FAILURE_UNRESOLVED` | Cao | Tin lỗi việc chạy nền (7 loại) quá 1 ngày chưa xử lý xong; bỏ tin lỗi mua ngoài sắt / duyệt phương án cắt có sẵn của lệnh đã huỷ |

- **Chờ KCS dùng nguồn chung (vòng 3):** `STALE_AWAITING_QC` không còn là câu SQL riêng. Hàm `loadStaleKcsRows`
  (`data-health.kcs.ts`) đọc đúng nguồn của số đỏ KCS và tin nhắc KCS sau 4 giờ (`listKcsPendingItems`, bỏ dòng bị chặn), ngưỡng
  24 giờ, cộng lô tổ Gỗ chờ chấm (cùng điều kiện số đỏ tab KCS Gỗ). Bản SQL trước chỉ đọc đợt đã chốt (`AWAITING_QC`) nên bỏ sót ca
  chính từ 18/11: công nhân báo xong mà KCS chưa bấm Chấm. Cột: Tổ · Xưởng (xưởng như tin nhắc KCS, Sơn theo nơi sơn) · Lệnh · Số đợt
  chờ · Chờ từ. Khoá dòng `kcs:<tổ>:pi:<id>` / `kcs:PHOI:pool:<xưởng>`.
- **Khung:** phép kiểm khai `sql` (câu SQL) hoặc `load` (hàm đọc), đúng một trong hai. Lỗi của `load` xử lý như lỗi SQL (thẻ "Lỗi khi
  kiểm", không đóng dòng cũ). `ROW_LIMIT` chuyển sang `data-health.constants.ts`.
- **Giờ:** mọi cột ngày giờ in theo giờ VN bằng `(x AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh'`; mọi điều kiện so giờ dùng
  `(now() AT TIME ZONE 'UTC')` nên không phụ thuộc múi giờ của phiên DB.
- **Mã lệnh** trong cột Lệnh theo đúng luật `lenhDisplayCode` của app: các LSX khác nhau của mọi dòng (kể cả dòng đã huỷ), theo thứ
  tự dòng, nối " + ", chưa có thì mã PI. Trước đây lệnh đã huỷ hiện mã PI.
- **Gợi ý xử lý** của 4 phép kiểm viết lại theo nút / vai / màn có thật (đã tra code BE + FE): lượt tính treo (Admin "Tính lại" ở
  Module nghiệp vụ > Cắt sắt khi dòng "Cần xử lý"; lượt trước khi tạo lệnh do QLSX huỷ ở Tối ưu cắt sắt), việc nền lỗi (theo từng loại
  tin; "Tạo lệnh sản xuất lỗi" chưa có nút làm bù đúng SKU - báo kỹ thuật), SKU chạy không có phương án cắt (báo kỹ thuật nếu không có
  dòng "Cần xử lý"; Tạm dừng do QLSX), phiếu chờ ký chết (huỷ, lập phiếu mới cho dòng còn cần). Phiếu chờ ký / lô Gỗ của lệnh đang
  tạm dừng hết SKU: ghi rõ chưa xác nhận / chưa chấm được tới khi QLSX cho lệnh chạy lại.
- Câu SQL chỉ đọc, giới hạn 500 dòng. Không migration, không đổi API, không biến môi trường mới.

### Lịch chạy (`src/modules/daily-jobs/daily-jobs.service.ts`)
- 2 lượt mỗi ngày: từ 0 giờ và từ 12 giờ (giờ VN), lượt nào chưa có lần tự chạy xong thì chạy (trước đây 1 lần/ngày, nên ngưỡng "24
  giờ" thực tế thành 24–48 giờ; nay tối đa 36 giờ). "Kiểm ngay" của Admin không thay lượt tự chạy.
- Lần chạy xong gần nhất thiếu mã phép kiểm đang khai (vừa lên bản có phép kiểm mới) thì tự chạy lại trong vòng 10 phút, không để thẻ
  "Chưa kiểm" tới lượt sau. Phép kiểm lỗi (-1) vẫn tính là có mã nên không chạy lại liên tục.
- Thông báo cho Admin vẫn gộp 1 tin / ngày (số dòng mới cộng dồn qua 2 lượt).

## FE
- `Admin/DataHealthSection.tsx`: câu giới thiệu đầu mục tách gạch đầu dòng, ghi lịch 2 lần mỗi ngày; giải thích và cách xử lý của
  từng thẻ từ 2 câu trở lên hiện thành gạch đầu dòng (`splitSentences` / `NoteList` dùng chung). Bảng kết quả dựng theo `columns`
  của BE nên không phải sửa.
- `Boss/bossUi.tsx` `splitSentences`: dấu "." / ";" nằm trong ngoặc tròn không ngắt ý nữa (trước đây câu có ngoặc bị cắt đôi thành 2 ý
  hở ngoặc); thêm test ở `bossUi.notes.test.ts`. Hàm này dùng chung cho các khối hướng dẫn ở màn khác.
- `Guide/content/admin.ts`: bài hướng dẫn quản trị ghi lịch 2 lần, ngưỡng phiếu 2 ngày, đợt chờ KCS gồm cả đợt KCS chưa bấm Chấm,
  phiếu chờ ký của SKU đã huỷ; bỏ câu cũ "đợt đầu chỉ kiểm vật tư".

## Kiểm tra
- Đơn vị: `data-health.checks.dot1.spec.ts` (khuôn, nhãn, ngưỡng, mức, gợi ý, mọi `now()` có `AT TIME ZONE`, đủ 7 loại tin trong
  bộ lọc), `data-health.kcs.spec.ts` (mới, 25 ca: nguồn, khoá, nhãn, xưởng, Gỗ, tồn chung, giờ VN, trần 500, chỉ đọc),
  `data-health.service.spec.ts` (phép kiểm chạy bằng hàm, lỗi của hàm), `daily-jobs.service.spec.ts` (lượt 0h / 12h, biên 12:00,
  thiếu mã; bản giả kiểm đúng thứ tự truy vấn), `data-health.checks.type.spec.ts` (mới: kiểu đúng-một-trong-hai `sql` / `load`).
  `--findRelatedTests` các file đổi: 232/232 qua. QA thử đột biến các chỗ chính (thứ tự truy vấn, múi giờ máy, luật giờ, kiểu,
  phiếu một thẻ…): test đều đỏ.
- Tích hợp trên DB test (`test/integration/data-health-dot1.*`, `data-health-vong3.*`): 122/122 qua. Gồm: mọi loại đợt chờ KCS (đang
  mở / đã chốt / pat / chân nhôm tồn chung / SKU huỷ / Gỗ), tổng số đợt bằng `listKcsPendingItems`, biên 24 giờ, xưởng Sơn theo nơi
  sơn; ngưỡng 47 / 49 giờ; phiếu chết chỉ ở một thẻ; mã lệnh so với `loadLenhDisplayCodes`; chạy mọi phép kiểm ở phiên UTC và phiên
  giờ VN cho kết quả giống hệt. Các ca mới đều chạy đỏ trên code cũ trước khi sửa.
- e2e (CI chạy): `test/data-health-khong-loi.e2e-spec.ts` - Admin chạy "Kiểm ngay", không phép kiểm nào lỗi, đủ thẻ. Chặn trường hợp
  đổi tên / bỏ cột mà câu SQL viết tay còn dùng (Prisma không kiểm chuỗi SQL). Cùng 2 e2e cũ có gọi "Kiểm ngay": 48/48 qua.
- Chạy thật chỉ đọc trên 3 bản sao dữ liệu ở máy: 29 phép kiểm, 0 lỗi, mỗi lượt dưới 1 giây; số đợt chờ KCS khớp nguồn chung;
  mã lệnh khớp `loadLenhDisplayCodes` ở toàn bộ lệnh; chạy ở phiên UTC và phiên giờ VN cho kết quả giống hệt.
- Thử trên app (bản sao dữ liệu ở máy): "Kiểm ngay" chạy đủ 29 phép kiểm, không lỗi; thẻ chờ KCS bắt 1 đợt cắt chờ từ 17/12 mà bản
  SQL cũ bỏ sót, khớp tin nhắc KCS đang mở (cùng tổ, xưởng, 1 đợt).
- tsc (2 lỗi cũ ở seed), `nest build`, eslint, prettier sạch.

## Chưa làm (việc riêng)
- Nút làm bù "tạo lại lệnh sản xuất cho đúng SKU lỗi" (hiện lệnh 1 SKU lỗi không có nút; lệnh nhiều SKU bấm "Tạo lại" chạy cho SKU
  khác). Nút "thêm phương án cắt cho SKU đã Bắt đầu" chờ chốt cách làm.
- Đợt 2: SKU tạm dừng lâu, vật tư xuất vượt định mức, đóng gói / xuất booking vượt số trước đó.

## Ghi chú deploy
- Không migration, không biến môi trường.
- Sau khi lên bản, việc hằng ngày tự chạy lại Kiểm tra dữ liệu trong khoảng 10 phút (lần chạy cũ thiếu mã mới). Lần đó Admin có thể
  nhận 1 thông báo "bất thường mới" gồm mọi dòng đang tồn tại của các phép kiểm mới.
