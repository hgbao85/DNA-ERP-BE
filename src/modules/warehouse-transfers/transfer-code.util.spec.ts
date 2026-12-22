import { nextTransferCode } from './transfer-code.util';

describe('nextTransferCode', () => {
  const wh = {
    id: 1n,
    code: 'thanh-pham',
    name: 'Kho thành phẩm 1',
    kind: 'THANH_PHAM',
    workshopId: null,
  };
  const tx = (slips: string[], packed: string[]) => ({
    $executeRaw: jest.fn(),
    warehouseTransfer: { findMany: jest.fn().mockResolvedValue(slips.map((code) => ({ code }))) },
    cancelledGoodsTransfer: {
      findMany: jest.fn().mockResolvedValue(packed.map((slipCode) => ({ slipCode }))),
    },
  });
  it.each([
    [[], [], 'CK-PA.TP1-001'],
    [['CK-PA.TP1-004'], ['CK-PA.TP1-009'], 'CK-PA.TP1-010'],
    [['CK-PA.TP1-012', 'CK-PA.TP1-X-99'], ['CK-PA.TP1-002'], 'CK-PA.TP1-013'],
  ])('chung dãy số giữa phiếu chuyển kho %j và phiếu hàng đóng gói %j -> %s', async (a, b, out) => {
    expect(await nextTransferCode(tx(a, b) as never, wh as never)).toBe(out);
  });

  it('kho thành phẩm không có số trong tên: mã theo tên, không trùng dãy với kho Phú An', async () => {
    const tayXuan = { ...wh, code: 'thanh-pham-178', name: 'Kho thành phẩm Tây Xuân' };
    expect(await nextTransferCode(tx([], []) as never, tayXuan as never)).toBe('CK-TP.TX-001');
    const phuAn = { ...wh, name: 'Kho thành phẩm Phú An' };
    expect(await nextTransferCode(tx([], []) as never, phuAn as never)).toBe('CK-PA.TP1-001');
  });
});
