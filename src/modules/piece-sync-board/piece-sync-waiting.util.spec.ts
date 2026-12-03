import { waitingTagOf } from './piece-sync-waiting.util';

const base = {
  requiredQty: 10,
  phoiSyncedQty: 0 as number | null,
  phoiPendingQcQty: 0 as number | null,
  hanDoneQty: 0,
  notWeldedQty: 0 as number | null,
  hanAheadOfPhoi: false,
};

describe('waitingTagOf', () => {
  it('phoiSyncedQty null -> null', () => {
    expect(waitingTagOf({ ...base, phoiSyncedQty: null, notWeldedQty: null })).toBeNull();
  });

  it('Hàn đang vượt Phôi -> null', () => {
    expect(
      waitingTagOf({ ...base, phoiSyncedQty: 2, hanDoneQty: 4, hanAheadOfPhoi: true }),
    ).toBeNull();
  });

  it('Hàn đủ rồi -> null', () => {
    expect(waitingTagOf({ ...base, phoiSyncedQty: 10, hanDoneQty: 10 })).toBeNull();
  });

  it('Hàn còn phôi để hàn -> null', () => {
    expect(waitingTagOf({ ...base, phoiSyncedQty: 10, hanDoneQty: 4, notWeldedQty: 6 })).toBeNull();
  });

  it('Hàn hết phôi, còn thiếu, có phần chờ KCS -> CHO_KCS', () => {
    expect(waitingTagOf({ ...base, phoiSyncedQty: 4, hanDoneQty: 4, phoiPendingQcQty: 6 })).toBe(
      'CHO_KCS',
    );
  });

  it('Hàn hết phôi, còn thiếu, không chờ KCS -> CHUA_CO_PHOI', () => {
    expect(waitingTagOf({ ...base, phoiSyncedQty: 4, hanDoneQty: 4, phoiPendingQcQty: 0 })).toBe(
      'CHUA_CO_PHOI',
    );
  });

  it('ví dụ: cần 10, đồng bộ 0, Hàn 0 (lệnh Hàn chưa bắt đầu) -> CHUA_CO_PHOI', () => {
    expect(waitingTagOf(base)).toBe('CHUA_CO_PHOI');
  });

  it('ví dụ: cần 10, đồng bộ 10, Hàn 4 -> null', () => {
    expect(waitingTagOf({ ...base, phoiSyncedQty: 10, hanDoneQty: 4, notWeldedQty: 6 })).toBeNull();
  });

  it('ví dụ: cần 20, đồng bộ 10, Hàn 0 -> null', () => {
    expect(
      waitingTagOf({ ...base, requiredQty: 20, phoiSyncedQty: 10, notWeldedQty: 10 }),
    ).toBeNull();
  });
});
