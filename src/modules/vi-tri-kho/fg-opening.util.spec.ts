import {
  canAssignForCustomer,
  mergeParts,
  roomOf,
  inTransitProblem,
  roomProblem,
  splitIntoLocation,
  unplacedOf,
} from './fg-opening.util';

const flow = (packed: number, inLocationsAll: number, outflow: number) => ({
  packed,
  inLocationsAll,
  loading: 0,
  outflow,
});

describe('fg-opening.util (lượt 6c)', () => {
  it('chưa cất ô = đã đóng - ở ô - đã ra khỏi ô (không âm)', () => {
    expect(unplacedOf(flow(10, 3, 2))).toBe(5);
    expect(unplacedOf(flow(2, 3, 2))).toBe(0);
    expect(unplacedOf(undefined)).toBe(0);
  });

  it('dùng "đã đóng gói chưa cất ô" trước, phần vượt mới ghi đóng gói đầu kỳ', () => {
    expect(splitIntoLocation(4, flow(10, 3, 2))).toEqual({ fromUnplaced: 4, openingPacked: 0 });
    expect(splitIntoLocation(8, flow(10, 3, 2))).toEqual({ fromUnplaced: 5, openingPacked: 3 });
    expect(splitIntoLocation(6, undefined)).toEqual({ fromUnplaced: 0, openingPacked: 6 });
  });

  it('còn chỗ = số lệnh - đã ở ô - đã ra khỏi ô; hàng chưa cất ô không trừ', () => {
    expect(roomOf(20, flow(10, 3, 2))).toBe(15);
    expect(roomOf(5, flow(10, 3, 2))).toBe(0);
    expect(roomProblem(15, 20, flow(10, 3, 2), 'lệnh X')).toBeNull();
    expect(roomProblem(16, 20, flow(10, 3, 2), 'lệnh X')).toContain('chỉ nhận thêm được 15 bộ');
  });

  it('câu 3b: Sales phụ trách / khách chưa khai / Admin', () => {
    expect(canAssignForCustomer({ userId: 'a', isAdmin: false, salesOwnerId: 'a' })).toBe(true);
    expect(canAssignForCustomer({ userId: 'a', isAdmin: false, salesOwnerId: 'b' })).toBe(false);
    expect(canAssignForCustomer({ userId: 'a', isAdmin: false, salesOwnerId: null })).toBe(true);
    expect(canAssignForCustomer({ userId: 'a', isAdmin: true, salesOwnerId: 'b' })).toBe(true);
  });

  it('gộp phần gán cùng PO, bỏ phần <= 0', () => {
    expect(
      mergeParts([
        { salesOrderItemId: '1', qty: 6 },
        { salesOrderItemId: '2', qty: 4 },
        { salesOrderItemId: '1', qty: 1 },
        { salesOrderItemId: '3', qty: 0 },
      ]),
    ).toEqual([
      { salesOrderItemId: '1', qty: 7 },
      { salesOrderItemId: '2', qty: 4 },
    ]);
  });
});

describe('inTransitProblem (22/12/2026)', () => {
  it('hàng đang chuyển tới giữ chỗ; không có hàng chuyển thì không chặn ở đây', () => {
    expect(inTransitProblem(3, 10, 5, 2, 'X')).toBeNull();
    expect(inTransitProblem(4, 10, 5, 2, 'X')).toContain('chỉ ghi thêm được 3 bộ');
    expect(inTransitProblem(9, 10, 5, 0, 'X')).toBeNull();
  });
});
