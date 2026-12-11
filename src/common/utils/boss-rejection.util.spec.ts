import { PrismaTx } from '../../prisma/prisma.service';
import { recordBossRejection } from './boss-rejection.util';

interface CreateArg {
  data: Record<string, unknown>;
}

function makeTx() {
  const create = jest.fn<Promise<{ id: bigint }>, [CreateArg]>().mockResolvedValue({ id: 7n });
  return { create, tx: { bossRejection: { create } } as unknown as PrismaTx };
}

const SKU = {
  skuCode: 'MY-313',
  skuName: 'Bàn tròn',
  quantity: 120,
  poCode: 'PO-1',
  customerName: 'Khách A',
};

describe('recordBossRejection', () => {
  it('ghi 1 dòng kèm ảnh chụp SKU và trả id', async () => {
    const { create, tx } = makeTx();
    const id = await recordBossRejection(tx, {
      kind: 'LENH',
      productionInvoiceItemIds: [1n, 2n],
      lenhDisplayCode: 'LSX-A + LSX-B',
      skus: [SKU],
      reason: 'Hao cao',
      rejectedById: 'u1',
    });
    expect(id).toBe(7n);
    const { data } = create.mock.calls[0][0];
    expect(data).toMatchObject({
      kind: 'LENH',
      productionInvoiceItemIds: [1n, 2n],
      lenhDisplayCode: 'LSX-A + LSX-B',
      skusSnapshot: [SKU],
      reason: 'Hao cao',
      rejectedById: 'u1',
    });
    expect(data.rejectedAt).toBeUndefined();
  });

  it.each([[undefined], [null], [''], ['   ']])('lý do %p lưu null', async (reason) => {
    const { create, tx } = makeTx();
    await recordBossRejection(tx, { kind: 'SKU', skus: [SKU], reason, rejectedById: 'u1' });
    expect(create.mock.calls[0][0].data.reason).toBeNull();
  });

  it('cắt khoảng trắng 2 đầu của lý do và mã lệnh; SKU không có mã lệnh / danh sách dòng', async () => {
    const { create, tx } = makeTx();
    const at = new Date('2026-12-10T02:15:00Z');
    await recordBossRejection(tx, {
      kind: 'SKU',
      planFormId: 5n,
      mfgProductId: 9n,
      skus: [SKU],
      reason: '  Sai màu ',
      rejectedById: 'u1',
      rejectedAt: at,
    });
    const { data } = create.mock.calls[0][0];
    expect(data.reason).toBe('Sai màu');
    expect(data.lenhDisplayCode).toBeNull();
    expect(data.productionInvoiceItemIds).toEqual([]);
    expect(data.planFormId).toBe(5n);
    expect(data.mfgProductId).toBe(9n);
    expect(data.rejectedAt).toBe(at);
  });

  it('lỗi ghi được ném ra để transaction của nơi gọi huỷ', async () => {
    const { create, tx } = makeTx();
    create.mockRejectedValue(new Error('insert lỗi'));
    await expect(
      recordBossRejection(tx, { kind: 'SKU', skus: [], rejectedById: 'u1' }),
    ).rejects.toThrow('insert lỗi');
  });
});
