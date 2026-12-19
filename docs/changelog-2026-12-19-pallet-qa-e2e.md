# 19/12/2026 - Pallet Sơn: 2 lỗi nhỏ sau QA + test e2e chập chờn

## Pallet Sơn (floor-scan.service.ts)
1. **SKU tạm dừng / chưa Bắt đầu / đã Kết thúc**: báo "Sơn xong" / "Báo thiếu" pallet (công nhân quét, mã máy, thống kê nhập thay)
   trước đây rơi vào câu chung "lệnh chưa báo Sơn được". Nay kiểm `assertOrderSkuRunning` trước, báo đúng câu
   `SKU X của lệnh Y đang tạm dừng - QLSX bấm "Tiếp tục" rồi mới làm được.`
2. **Gửi lại cùng khoá một lần "Báo thiếu"** (mạng chập, bấm lại) trước đây trả `short: false` -> màn hiện như "Sơn xong".
   Nay `paintReplayView` đọc số đã ghi trên pallet: `paintedQty < qty` -> `short: true`.

Thử sống bản sao: SKU lệnh 64 tạm dừng -> 409 đúng câu; Báo thiếu 2/3 -> short=true, gửi lại cùng khoá -> short=true, không ghi thêm.

## Test e2e
`test/jest-e2e.json` thêm `testTimeout: 30000`. CI 58a5c6a đỏ vì `sales-orders-quyen.e2e-spec.ts` khởi động app quá 5 giây
trong `beforeAll` (máy CI chậm); chạy lại thì xanh. Các bộ khác đã tự đặt `jest.setTimeout` riêng nên không ảnh hưởng.
