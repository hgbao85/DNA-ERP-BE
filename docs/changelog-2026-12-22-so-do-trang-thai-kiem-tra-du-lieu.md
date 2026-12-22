# 22/12/2026 — Sơ đồ trạng thái trên màn "Kiểm tra dữ liệu" (Admin)

Màn Hệ thống → Kiểm tra dữ liệu có thêm SƠ ĐỒ các bước của luồng ERP, nằm phía trên danh sách thẻ phép kiểm. Mỗi ô là một bước,
tô 4 trạng thái. Bấm ô thì danh sách thẻ chỉ còn các phép kiểm của bước đó. Danh sách thẻ, bảng dòng, mô tả và cách xử lý giữ nguyên.

## Các bước (BE là nguồn, FE không giữ bảng gán)

- **Luồng chính (đánh số):**
  - Định mức SKU
  - Đơn hàng và lệnh
  - Sếp duyệt
  - Cắt sắt
  - Mua hàng
  - Tồn kho, giữ chỗ
  - Phiếu xuất, chuyển kho
  - Phôi – Hàn – Sơn
  - KCS
  - Đan, đóng gói, giao
- **Nhánh:** Gỗ / sofa, Phú Tài.
- **Dùng chung:** Người và máy, Việc chạy nền.
- Mỗi phép kiểm (29) thuộc đúng 1 bước, theo người phải sửa, để tổng số trên các ô bằng số tổng ở đầu màn. Bảng gán ở
  `src/modules/data-health/data-health.areas.ts` (danh sách bước) + trường `area` của từng phép kiểm trong `data-health.checks.ts`
  (bắt buộc: thêm phép kiểm mới mà quên gán bước thì tsc báo lỗi).
- 3 bước chưa có phép kiểm tự động: Đan / đóng gói / giao, Gỗ / sofa, Phú Tài. Các bước này hiện XÁM.

## Luật màu (BE tính, lấy dòng đầu tiên khớp)

1. **Đỏ:** có dòng đang mở ở phép kiểm mức Cao.
2. **Vàng:** có dòng đang mở mức Trung bình / Thấp, hoặc có phép kiểm bị lỗi khi chạy.
3. **Xám:** bước chưa có phép kiểm; có phép kiểm chưa chạy; hoặc số liệu cũ (lần kiểm xong gần nhất đã lỡ trọn 1 lượt 0h / 12h giờ VN).
   Xám không có nghĩa là ổn.
4. **Xanh:** mọi phép kiểm của bước đã chạy ở lượt gần nhất, không thấy dòng nào.

Quy tắc phụ:
- Dòng mới không đổi màu ô, chỉ hiện "+N mới".
- Số dòng trên ô đếm theo dòng đang mở (đúng số thẻ hiện), không theo số của lần chạy.
- Lần kiểm đang chạy không đổi màu.

## API (chỉ thêm trường)

`GET /api/v1/data-health` và `POST /api/v1/data-health/run` trả thêm:
- `checks[].area`;
- `lastRunStale`;
- `areas[]`: mỗi phần tử có `code`, `label`, `kind` (FLOW / BRANCH / SUPPORT), `status` (RED / YELLOW / GREEN / GRAY), `reason`
  (NO_CHECK / NOT_RUN / STALE, chỉ khi GRAY), `checkCount`, `openCount`, `newCount`, `failedCount`, `notRunCount`.

FE gặp BE cũ (không có `areas`) thì ẩn sơ đồ.

## Code

- **BE, mới:**
  - `data-health.areas.ts`: danh sách bước, hàm tính màu `computeDataHealthAreas`.
  - `data-health.slot.ts`: `dataHealthSlotStart`, `isDataHealthRunStale`. Mốc lượt tách ra từ `DailyJobsService.runDataHealthIfDue`, hành vi không đổi.
- **BE, sửa:** `data-health.checks.ts` (trường `area`), `data-health.service.ts` (`getReport` thêm 3 trường), `daily-jobs.service.ts`
  (dùng mốc lượt chung).
- **FE, mới:**
  - `Admin/dataHealthMap.ts` (logic thuần, có test);
  - `Admin/DataHealthAreaMap.tsx` (vẽ sơ đồ; điện thoại 2 cột, bước chưa có phép kiểm gộp thành 1 dòng chữ; hộp gập "Cách đọc màu").
- **FE, sửa:** `Admin/DataHealthSection.tsx` (lọc theo bước, "Đang xem… · Bỏ lọc", ghi chú khi bấm bước chưa có phép kiểm),
  `services/data-health-api.ts`, hướng dẫn Admin (`Guide/content/admin.ts`).
- Không migration, không biến môi trường, không đổi quyền.

## Kiểm tra

- **Test đơn vị BE (mới):**
  - `data-health.areas.spec.ts`: bảng gán 29 phép kiểm, mọi nhánh luật màu.
  - `data-health.slot.spec.ts`: biên giờ VN, chạy cả TZ=UTC và TZ=Asia/Ho_Chi_Minh.
  - `data-health.service.areas.spec.ts`: tổng số khớp.
  - Cả 3 viết trước, chạy đỏ trên code cũ.
- **e2e:** `test/data-health-khong-loi.e2e-spec.ts` thêm ca AC13 trên DB test thật. Ca này đỏ trên code cũ, xanh sau khi làm.
- **Tích hợp:** data-health dot1 + vòng 3 vẫn xanh.
- **FE:** `dataHealthMap.test.ts` (18 ca).
- **Chung:** tsc / nest build / eslint / prettier sạch.
- **QA nghiệm thu trên app thử** (desktop + 375 px + giao diện tối, console sạch, giả lập BE cũ): đạt. Lỗi QA bắt và đã sửa cùng ngày:
  - Vừa: ô được chọn / vừa bỏ chọn mất vạch màu bên trái. Nguyên nhân: viết gộp `border` cùng `borderLeft`, React gán lại `border`
    làm mất `borderLeft`. Đã tách `borderStyle` / `borderWidth` / `borderColor`.
  - Thấp: biểu tượng tách khỏi chữ khi xuống dòng.
  - Thấp: dòng gộp các bước chưa có phép kiểm trên điện thoại đổi dấu ngăn thành " · ".
  - Thấp: báo cáo mới không có `areas` thì thôi lọc (trước đây lộ mã bước, danh sách rỗng).
  - Thấp: bấm bước chưa có phép kiểm thì cuộn tới ghi chú.
- Hướng dẫn test tay: `docs/huong-dan-test/so-do-trang-thai-kiem-tra-du-lieu-2026-12-22.md`.

## Chiều 22/12: thay lưới ô bằng BẢN ĐỒ LUỒNG (mẫu A3 người dùng chốt)

Người dùng thấy lưới ô "chưa ưng", muốn "công nghệ, hiện đại, như 1 tấm bản đồ tổng thể". Qua 3 vòng mẫu (3 hướng thiết kế độc lập +
giám khảo, rồi tàu điện A2, A3), người dùng chốt A3: bản đồ kiểu tuyến tàu điện, toàn màn hình, chuyển động sống, nền theo app.

**Giao diện (FE)**
- Bản đồ tuyến tàu điện đúng luồng thật:
  - Luồng chính: Định mức → Đơn hàng và lệnh → Cắt sắt → Sếp duyệt → Phôi – Hàn – Sơn → KCS → Đan, đóng gói, giao.
  - Tuyến vật tư: Sếp duyệt → Tồn kho, giữ chỗ (Mua hàng nhánh cụt hai chiều) → Phiếu xuất → Phôi – Hàn – Sơn.
  - Nhánh Phú Tài nhập vào Phôi – Hàn – Sơn; nhánh Gỗ / sofa nhập vào Đan, đóng gói, giao.
  - Ray hạ tầng: Người và máy, Việc chạy nền, chỗ "Máy chủ & CSDL · sắp có".
- Ga theo trạng thái: đỏ có sóng radar, vàng có quầng thở, xanh viền mảnh, xám viền đứt. Nhãn kèm viên trạng thái ("▲ 675 dòng", "✓ Ổn").
- Tàu sáng chạy dọc luồng chính và tuyến vật tư. Nhánh chưa giám sát thì không có tàu.
- Thanh nổi:
  - Trên: trạng thái lần kiểm, lượt kế, số đếm, Kiểm ngay, Toàn màn hình.
  - Dưới: Cần gọi, chú giải, nút Chuyển động.
- Bấm ga hoặc chip Cần gọi mở bảng chi tiết: nhận từ / chuyển tới, xu hướng 7 ngày, từng phép kiểm. Nút "Lọc N phép kiểm bên dưới" mới lọc danh sách thẻ.
- Toàn màn hình: phủ cả màn, Esc đóng bảng rồi thu nhỏ. Điện thoại: bản đồ dọc, bảng chi tiết trượt từ đáy.
- Chuyển động tắt khi máy đặt "giảm chuyển động", hoặc khi bấm nút (nhớ theo máy). Lúc đó màu và chữ vẫn đủ ý.
- Màu theo nền sáng / tối của app.
- File:
  - mới: `Admin/dataHealthMetro.ts` (logic, có test), `Admin/DataHealthMetroMap.tsx` (SVG), `Admin/DataHealthMetroPanel.tsx` (khung + toàn màn hình);
  - xoá: `Admin/DataHealthAreaMap.tsx`;
  - sửa: `DataHealthSection.tsx`, `data-health-api.ts`, hướng dẫn Admin.

**API (BE, chỉ thêm / đổi thứ tự)**
- Thứ tự `areas`: Cắt sắt (3) đứng trước Sếp duyệt (4), đúng luồng thật (QLSX tính phương án rồi mới Gửi Sếp). Bảng gán và luật màu không đổi.
- `areas[].trend`: 7 số, cũ → mới. Mỗi số là dòng đang mở của bước ở cuối mỗi ngày VN; số cuối = lúc gọi, bằng `openCount`. Bước chưa có phép kiểm thì `[]`.
  - Tính từ `firstSeenAt` / `resolvedAt` của phát hiện, 1 truy vấn chỉ đọc (`data-health.trend.ts`).
- `trendDays` (7 ngày VN), `nextRunAt` (lượt tự kiểm kế = mốc lượt + 12 giờ).

**Kiểm tra**
- Test viết trước, đỏ trên code cũ:
  - BE `data-health.trend.spec.ts` (20 ca, chạy cả TZ=UTC và TZ=Asia/Ho_Chi_Minh); sửa thứ tự trong `areas.spec`, `service.areas.spec`;
  - e2e B5;
  - FE `dataHealthMetro.test.ts` (36 ca).
- Sau khi làm:
  - BE: các test liên quan 155/155, e2e 3/3, tích hợp data-health 122/122;
  - FE: vitest Admin + Hướng dẫn 120/120;
  - tsc / nest build / eslint / prettier sạch.
- QA nghiệm thu trên app thử (trong trang / toàn màn hình / 375 px × sáng / tối, bàn phím, giả lập BE cũ, chuyển động kiểm trong DOM vì máy thử giảm
  chuyển động): đạt 11/11 ý; số trên bản đồ khớp API (tổng 724 = totalOpen), trend cuối = openCount, nextRunAt 12:00 VN.
- Lỗi QA bắt (đều mức Thấp), Lead sửa cùng ngày và kiểm lại trên app:
  - dòng trạng thái bị cắt ở 375 px;
  - ga có 2 viền focus (độ ưu tiên CSS);
  - toàn màn hình không giữ focus (nay focus vào nút Thu nhỏ, Tab đi vòng trong lớp phủ, ra thì về nút Toàn màn hình);
  - trùng nút Kiểm ngay và dòng tổng khi có bản đồ (nay ẩn bản ở tiêu đề khu);
  - trang nhảy cuộn khi phóng to (nay giữ chỗ bằng chiều cao khung).
- Chỉnh thêm cho giống mẫu: ẩn chữ phụ ở ô số đếm khi khung < 1100 px để thanh trên giữ 1 hàng; chú giải luôn hiện (thanh dưới trong trang được xuống dòng).
- Hướng dẫn test tay: `docs/huong-dan-test/so-do-trang-thai-kiem-tra-du-lieu-2026-12-22.md` (15 ca, QA viết lại theo bản đồ).

## Chiều 22/12: sửa theo góp ý review IT phía B

Nền: đã kéo BE main 0468d53 / FE demo a61a996 (2 migration mới: số LSX dùng lại khi làm lại, phiếu chuyển kho thành phẩm) và chạy migration ở DB local.

- **Phiếu chuyển kho chờ nhận** (`STALE_PENDING_TRANSFER`): đọc thêm `cancelled_goods_transfers` đang chờ nhận quá 2 ngày:
  - phiếu chuyển hàng đã đóng gói của SKU huỷ sang kho thành phẩm khác (mã CK-…);
  - khung đã đan chuyển kho (chỉ còn dữ liệu cũ).
  Gộp `UNION ALL` với phiếu chuyển kho thường, trần 500 tính trên tổng, thêm cột "Loại phiếu", khoá `cgt:<id>`. Cách xử lý chỉ đúng màn: Kho >
  Phân phối nội bộ (nhận), Kế hoạch SX > Hàng của SKU đã huỷ (huỷ phiếu), Theo dõi nhập đan.
- **Lượt tính cắt treo** (`CUTTING_CALCULATING_STUCK`): trừ lượt còn chờ / đang chạy trong hàng đợi của máy chủ, giống `countNeedsAction()`.
  - Phép kiểm chuyển sang chạy bằng hàm.
  - `CuttingProposalsService.getActiveSolveIds()` mới, chỉ thêm hàm.
  - `DataHealthService` lấy qua `ModuleRef` (không import module, lỗi thì như cũ).
  - Giữ mốc 30 phút.
- **Chạm trần 500 dòng hiện "+"**:
  - API: `areas[].hasMore`, `anyTruncated`.
  - FE: chip thẻ "N+ dòng", viên trên bản đồ "▲ N+ dòng", bảng chi tiết, tổng "N+ dòng mở", chip Cần gọi.
  - Câu cuối thẻ sửa: số thật còn nhiều hơn, xử lý bớt rồi Kiểm ngay.
- **Xu hướng 7 ngày để trống ngày chưa có số**:
  - `trend` thành `(number | null)[]`. Ngày không có lượt kiểm xong nào có mã phép kiểm của bước (máy tắt, hoặc phép kiểm thêm sau ngày đó, hoặc lỗi -1) thì null.
  - FE vẽ nét đứt qua khoảng trống; dưới 2 điểm có số thì ghi "Chưa đủ số liệu".
- **Lệnh huỷ còn dòng mua:** code đã bỏ sẵn dòng đã ký NCC và dòng tồn chung. Chỉ thêm câu này vào mô tả.
- **Phiếu chờ ký của SKU đã xong trong lệnh gộp:** code đã đúng sẵn (chỉ báo khi SKU đã huỷ hoặc cả lệnh đã Kết thúc), không sửa.
- **Để đợt sau:** nút tạo lại lệnh theo SKU ngay trong Kiểm tra dữ liệu (BE có sẵn `retry-production-order`).
- **Kiểm tra:**
  - Test viết trước, đỏ trên code cũ: BE `data-health.gop-y-2212.spec.ts` + `trend.spec` (50 ca, 2 múi giờ), tích hợp `data-health-gop-y-2212` (5 ca trên DB test), FE.
  - Sau khi làm: BE test liên quan 1315/1315, tích hợp data-health 127/127, e2e "29 phép kiểm không lỗi" 3/3, FE 139/139, tsc / nest build / eslint sạch.
  - Chạy lại đủ 29 phép kiểm trên bản sao dữ liệu thật ở app thử: 29/29 không lỗi, 1,3 giây.
