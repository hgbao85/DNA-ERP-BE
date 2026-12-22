import { moveLocationStockForTransfer } from './location-transfer.tx';

jest.mock('./location-stock.tx', () => ({
  lockTriplesAndLocations: jest.fn(),
  addLocationStock: jest.fn(),
  takeLocationStock: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const stock = require('./location-stock.tx') as Record<string, jest.Mock>;

describe('moveLocationStockForTransfer', () => {
  const prev = process.env.VI_TRI_KHO_ENABLED;
  beforeEach(() => {
    process.env.VI_TRI_KHO_ENABLED = 'true';
    jest.clearAllMocks();
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.VI_TRI_KHO_ENABLED;
    else process.env.VI_TRI_KHO_ENABLED = prev;
  });
  const bin = (id: bigint, code: string, qty: number) => ({
    locationId: id,
    mfgProductId: 9n,
    salesOrderItemId: 50n,
    qty,
    location: { code },
  });
  const makeTx = (bins: ReturnType<typeof bin>[]) => ({
    locationStock: { findMany: jest.fn().mockResolvedValue(bins) },
    productionInvoiceItem: {
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ id: 2n, mfgProductId: 9n, salesOrderItemId: 60n }),
    },
    locationStockMovement: { create: jest.fn() },
  });
  const run = (tx: unknown, o: Partial<Parameters<typeof moveLocationStockForTransfer>[1]>) =>
    moveLocationStockForTransfer(tx as never, {
      sourceItemId: 1n,
      targetItemId: 2n,
      qty: 4,
      available: 5,
      sameWarehouse: false,
      actorId: 'u',
      note: 'n',
      ...o,
    });

  it('khác kho: dùng phần chưa cất ô trước, còn thiếu lấy khỏi ô theo mã ô, không cộng vào ô nào', async () => {
    const tx = makeTx([bin(11n, 'A-02-01', 2), bin(10n, 'A-01-01', 2)]);
    // còn 5, trong ô 4 -> chưa cất 1 -> lấy 3 từ ô
    expect(await run(tx, {})).toEqual([
      { code: 'A-01-01', qty: 2 },
      { code: 'A-02-01', qty: 1 },
    ]);
    expect((stock.takeLocationStock.mock.calls as unknown[][]).map((c) => [c[1], c[3]])).toEqual([
      [10n, 2],
      [11n, 1],
    ]);
    expect(stock.addLocationStock).not.toHaveBeenCalled();
    expect(tx.locationStockMovement.create).toHaveBeenCalledTimes(2);
  });

  it('cùng kho: hàng nằm nguyên ô, đổi sang lệnh nhận', async () => {
    const tx = makeTx([bin(10n, 'A-01-01', 5)]);
    await run(tx, { sameWarehouse: true, qty: 3 });
    expect(stock.addLocationStock).toHaveBeenCalledWith(
      tx,
      10n,
      { productionInvoiceItemId: 2n, mfgProductId: 9n, salesOrderItemId: 60n },
      3,
    );
  });

  it('đủ hàng chưa cất ô hoặc tắt công tắc: không đụng ô', async () => {
    expect(await run(makeTx([bin(10n, 'A-01-01', 1)]), {})).toEqual([]);
    process.env.VI_TRI_KHO_ENABLED = 'false';
    expect(await run(makeTx([bin(10n, 'A-01-01', 5)]), {})).toEqual([]);
    expect(stock.takeLocationStock).not.toHaveBeenCalled();
  });
});
