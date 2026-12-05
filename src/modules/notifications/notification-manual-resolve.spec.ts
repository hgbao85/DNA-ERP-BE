import { isManualResolveType } from './notification-manual-resolve';

describe('notification-manual-resolve', () => {
  it('PI_TIMELINE_NEEDS_REPLAN đóng tay được; loại không khai thì không', () => {
    expect(isManualResolveType('PI_TIMELINE_NEEDS_REPLAN')).toBe(true);
    expect(isManualResolveType('PO_CANCEL_REPLAN_KEPT')).toBe(true);
    expect(isManualResolveType('QC_FAILED')).toBe(false);
    expect(isManualResolveType(null)).toBe(false);
  });
});
