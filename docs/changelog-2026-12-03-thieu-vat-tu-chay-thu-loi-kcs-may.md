# Changelog 03/12/2026 — Thiếu vật tư cả xưởng theo ngày + tin sáng, lỗi KCS Phôi (BE)

Nguồn: việc 3, 4, 5 trong bảng đối chiếu nhóm Tiến độ sản xuất. Sáng 03/12 làm bản demo (mỗi việc một cách làm mặc định), chiều
03/12 người phụ trách nghiệp vụ trả lời file hỏi 16 câu (file chỉ giữ ở máy) và bản này sửa theo câu trả lời. Đi cùng FE
`docs/changelog-2026-12-03-thieu-vat-tu-chay-thu-loi-kcs-may.md`.

## Việc 3 — Thiếu vật tư cả xưởng theo ngày (module mới `materials-shortage`)

- `GET /api/v1/materials-shortage?horizonDays=14` (7..60, ngoài khoảng trả 400 tiếng Việt), quyền `PURCHASE_PROPOSAL` VIEW.
- Nhu cầu = phần còn lại của giữ chỗ ACTIVE + (số đặt hiệu lực − đã nhận) của dòng mua đang mở; ngày cần = hạn mua vật tư sớm nhất
  của SKU (`purchaseDeadlineOf`, chưa đổi — xem "Còn chờ").
- Cung = tồn `stock_quant` ở mọi kho thật + dòng mua đã đặt (PURCHASING) tính là về đúng **hạn nhập kho** (= ngày cần của lệnh).
  **Đã đặt mà tới hạn nhập kho (hôm nay hoặc đã qua) vẫn chưa nhập thì KHÔNG tính là sẽ về nữa** → báo thiếu; phần đó trả ở trường mới
  `overdueOrdered` (nằm trong `incomingOrdered`). Dòng chưa đặt (NEW…) không tính là sẽ về.
- Trả mỗi vật tư: tồn, đã đặt chưa về, trong đó quá hạn nhập, chưa đặt mua, cần trong khoảng, thiếu từ ngày nào, thiếu bao nhiêu, các
  lệnh dùng và dòng thời gian theo ngày; kèm `notes` (giả định, tiếng Việt). Hàm thuần `computeShortage` (`materials-shortage.util.ts`).
  Phần thiếu gán cho lệnh theo ngày cần tăng dần (lệnh cần sớm được hàng trước), nên tổng thiếu của các lệnh có thể lớn hơn số thiếu
  lớn nhất của vật tư khi hàng về muộn hơn ngày cần của lệnh đứng trước.
- **Tin sáng 7h "Vật tư sắp thiếu"** (`MORNING_SHORTAGE_DIGEST`, trong `DailyJobsService`): từ 07:00 giờ VN, 1 tin / ngày cho vai Kế
  hoạch (PRODUCTION_PLANNER) + Mua hàng (PURCHASER); nhìn trước 14 ngày; mỗi vật tư thiếu 1 câu (thiếu bao nhiêu, từ ngày nào, phần đã
  đặt quá hạn nhập, tối đa 3 lệnh), tối đa 5 câu; không có gì thiếu thì không gửi; tin hôm trước tự đóng; link mở tab "Thiếu theo
  ngày" (Kế hoạch SX, dự phòng Mua hàng). Lỗi: báo Admin `MORNING_SHORTAGE_DIGEST_FAILED` (1 lần / ngày, tự đóng khi gửi được), máy tự
  thử lại mỗi giờ. Chạy riêng, không phụ thuộc Bảng mốc.

## Việc 4 — Bậc chạy thử 1/5/10 bộ: BỎ

- Nghiệp vụ trả lời chạy thử làm dưới xưởng, ngoài phần mềm. Đã gỡ toàn bộ bản demo (module `trial-runs`, model
  `ProductionTrialTier`, migration demo chưa từng commit). Không còn migration nào trong đợt này.

## Việc 5 — Lỗi KCS Phôi cả xưởng theo ngày (trong module `floor`)

Sửa 04/12 theo trả lời câu 5.5 + 5.6 (phương án a): BỎ HẲN chia theo máy cắt (bản 03/12 chia theo máy đã bỏ, chưa từng commit).
- `GET /api/v1/floor/stats/kcs-phoi-daily?workshopId&from&to` (mặc định 14 ngày, tối đa 62): **QLSX, KCS, Giám đốc, Admin**; xưởng
  theo phạm vi tài khoản như `floor/stats/cut-machines`.
- `days`: mọi ngày trong khoảng (mới nhất trước; ngày không chấm số 0): đã chấm, lỗi, thiếu, **`defect` = lỗi + thiếu**, **% lỗi =
  defect / đã chấm**, số lần chấm. `totals` cùng các số. `topReasons`: tối đa 5 lý do (có "Thiếu số đoạn", "Không ghi lý do"), % trên
  tổng lỗi. Tính theo ngày KCS chấm (giờ VN).
- Nguồn: mọi lần KCS chấm của Phôi — đợt cắt và đợt công đoạn phụ (uốn, dập, khoan, tán…; cùng bảng chấm). Một đoạn chấm ở cả cắt
  lẫn công đoạn phụ được đếm ở mỗi lần chấm ("số lượt đoạn được chấm"). Đã chấm của 1 lần = số đã báo trong đợt theo từng cỡ, không
  thấp hơn lỗi + thiếu.
- File `kcs-phoi-stats.{types,util,service}.ts` (+ spec); controller thêm tham số thứ 9 (đã sửa các spec dựng controller).

## Kiểm tra

- `npx tsc --noEmit` (chỉ 2 lỗi cũ ở `prisma/seed-*.ts`), `npx nest build`, eslint (0 lỗi), prettier sạch; file LF.
- jest `materials-shortage` + `daily-jobs` + `floor` + `notifications`: 39 bộ / 1022 test xanh. Thử làm hỏng 8 chỗ (quá hạn nhập,
  defect máy / tổng, quyền KCS, tin sáng không gửi / không báo Admin / cắt lệnh): test đều đỏ.
- App thử trên bản sao production 23/11 (đã thêm 2 migration mới của nhánh chính): việc 3 trả 28 vật tư, 20 thiếu, 1 vật tư có hàng
  đặt quá hạn nhập; tin sáng sinh 1 thông báo cho 6 người nhận (1 Kế hoạch + 5 Mua hàng); việc 5 khớp số tính tay (máy tự động 11 lỗi
  + 2 thiếu = 13 / 100 đã chấm = 13 %); KCS và Giám đốc gọi được (200), Kế hoạch bị chặn (403).

## Việc 3.1 — Mốc vật tư về (sửa 04/12 theo trả lời câu hỏi lại, áp CẢ phần mềm)

- Vật tư khung: giữ nguyên — hạn chót = bắt đầu Phôi − 1, được về từ hạn chót − N (`materialEarliestArrivalDays`, mặc định 4 → N−5).
- Vật tư còn lại (đóng gói…): hạn chót = bắt đầu Đóng gói − 1 (trước − 7); được về từ hạn chót − M với cấu hình MỚI
  `SystemConfig.finishedMaterialEarliestArrivalDays` (mặc định 6 → về từ trước bắt đầu Đóng gói 7 ngày; trước dùng chung N → − 11).
- Đổi ở chỗ dùng chung nên mọi màn cùng một ngày: `frame-deadline.util` (`FINISHED_MATERIAL_LEAD_DAYS` 7 → 1: Bảng mốc, Theo dõi mua
  hàng, Vật tư cần về, tin sáng, cảnh báo thiếu vật tư), `timeline-suggest.util` (gợi ý / tự lưu mốc "Mua VT còn lại" = M4 − 1),
  `materials-due` (cửa sổ được về theo nhóm; response thêm `finishedEarliestArrivalDays`), cấu hình hệ thống + planning params (cột
  mới, sửa được, 0-30).
- Ngày đã LƯU trên lệnh cũ (`finishedMaterialDeadline`) giữ nguyên; KHSX sửa tay nếu cần. Lệnh lập mốc mới / dòng chưa lưu hạn riêng
  theo mốc mới. Hệ quả biết trước: lệnh cũ hạn chót vẫn − 7 nhưng cửa sổ được về dùng M = 6; trong lệnh gộp lẫn SKU cũ / mới, thứ tự
  chia vật tư còn lại có thể ưu tiên SKU cũ.
- Kiểm: unit `common/utils`, `materials-due`, `system-config`, `materials-shortage`, `milestone-board`, `daily-jobs`,
  `purchase-proposals`, `stock`, `production-invoices` 65 bộ xanh (2 ca `production-invoices.service.spec` đổi ngày mong đợi theo
  − 1; thêm ca M khác mặc định); migration áp DB test + bản sao local, `migrate status` up to date; app thử: ô cấu hình mới = 6,
  Vật tư cần về N 4 / M 6 đúng từng nhóm. QA review độc lập: Đạt có điều kiện — đã sửa chữ cũ "− 7" ở hướng dẫn / chú thích, thống
  nhất tên nhóm "VT khung & đan" / "VT còn lại", thêm test M ≠ 6.
- Tự kéo "Mua VT còn lại" (người dùng chốt 04/12 tối): với hạn − 1, dời sớm Nhập đan / Chuyền kiểm / Bắt đầu đóng gói ≥ 2 ngày sẽ làm
  "Mua VT còn lại" muộn hơn Bắt đầu đóng gói và bị chặn lưu (Q9-2). Nay `resolveAutoShift` (`deadline-values.util.ts`, dùng cho Excel;
  FE chép y hệt cho form "Sửa thời hạn"): lần sửa làm mốc đóng gói SỚM hơn mà ô "Mua VT còn lại" KHSX không đổi nay muộn hơn Bắt đầu
  đóng gói → tự kéo về Bắt đầu đóng gói − 1 (chưa có Bắt đầu đóng gói: về ngày Đóng gói), hiện "(tự dời)". Không đẩy muộn; dữ liệu cũ
  đã ngược mà không ai dời gì thì không tự đổi; KHSX gõ ngày khác thì giữ ô gõ. Test: 5 ca mới, deadline-changes 84 / 84.
- Deploy: chạy migration TRƯỚC khi chạy code BE mới (3 chỗ đọc cột mới); FE sau BE (thiếu trường thì phụ đề Vật tư cần về sai).

## Ghi chú deploy

- **1 migration:** `20261204200000_finished_material_earliest_arrival_days` (thêm cột `system_config.finishedMaterialEarliestArrivalDays`
  INTEGER NOT NULL DEFAULT 6). Không biến môi trường mới. Tin sáng chạy theo hẹn giờ trong app đã có (`DAILY_JOBS`).
- Deploy BE trước FE (FE gọi 2 endpoint mới + tab mới + ô cấu hình mới).

## Còn chờ

- Việc 3.5 (cảnh báo Phôi cắt sớm lấy vật tư đang giữ cho lệnh khác) và đề nghị chia mảnh Hàn cho từng công nhân: đang phân tích riêng.
