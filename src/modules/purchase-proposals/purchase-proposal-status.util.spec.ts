import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { recomputeProposalStatus } from './purchase-proposal-status.util';

const S = PurchaseProposalStatus;

describe('recomputeProposalStatus', () => {
  const makeTx = (
    itemStatuses: PurchaseProposalStatus[],
    opts: { purchasedAt?: Date | null; itemTimes?: (Date | null)[] } = {},
  ) => {
    const findMany = jest
      .fn()
      .mockResolvedValue(
        itemStatuses.map((status, i) => ({ status, purchasedAt: opts.itemTimes?.[i] ?? null })),
      );
    // Prisma update trả cả dòng đề xuất sau khi ghi (purchasedAt hiện tại).
    const update = jest.fn().mockResolvedValue({ purchasedAt: opts.purchasedAt ?? null });
    return { tx: { purchaseProposalItem: { findMany }, purchaseProposal: { update } }, update };
  };

  it.each<[string, PurchaseProposalStatus[], PurchaseProposalStatus]>([
    ['mọi item NEW -> NEW', [S.NEW, S.NEW], S.NEW],
    ['có item rời NEW (QUOTING) -> QUOTING', [S.NEW, S.QUOTING], S.QUOTING],
    ['mọi item ít nhất SUBMITTED -> SUBMITTED', [S.SUBMITTED, S.PURCHASING], S.SUBMITTED],
    [
      'còn 1 item QUOTING cạnh SUBMITTED -> QUOTING (chưa đủ cả)',
      [S.SUBMITTED, S.QUOTING],
      S.QUOTING,
    ],
    ['mọi item ít nhất PURCHASING -> PURCHASING', [S.PURCHASING, S.PURCHASED], S.PURCHASING],
    ['mọi item PURCHASED -> PURCHASED', [S.PURCHASED, S.PURCHASED], S.PURCHASED],
    // REJECTED ưu tiên hiện ra dù các dòng khác đã SUBMITTED/PURCHASING - cần chú ý xử lý.
    [
      'có item REJECTED (dù dòng khác đã PURCHASING) -> REJECTED',
      [S.REJECTED, S.PURCHASING],
      S.REJECTED,
    ],
    ['có item REJECTED cạnh NEW -> REJECTED', [S.REJECTED, S.NEW], S.REJECTED],
    ['1 item duy nhất PURCHASED -> PURCHASED', [S.PURCHASED], S.PURCHASED],
  ])('%s', async (_label, itemStatuses, expected) => {
    const { tx, update } = makeTx(itemStatuses);

    await recomputeProposalStatus(tx as never, 300n);

    expect(update).toHaveBeenCalledWith({ where: { id: 300n }, data: { status: expected } });
  });

  it('không còn item nào (đề xuất rỗng) -> KHÔNG update, tránh Array.every() rỗng trả true giả PURCHASED', async () => {
    const { tx, update } = makeTx([]);

    await recomputeProposalStatus(tx as never, 300n);

    expect(update).not.toHaveBeenCalled();
  });

  it('đọc status TƯƠI qua findMany theo đúng proposalId truyền vào', async () => {
    const { tx } = makeTx([S.NEW]);

    await recomputeProposalStatus(tx as never, 777n);

    expect(tx.purchaseProposalItem.findMany).toHaveBeenCalledWith({
      where: { proposalId: 777n },
      select: { status: true, purchasedAt: true },
    });
  });

  describe('V22: purchasedAt mức đề xuất', () => {
    const t1 = new Date('2026-12-01T03:00:00Z');
    const t2 = new Date('2026-12-03T09:30:00Z');

    it('thành PURCHASED lần đầu -> ghi purchasedAt = mốc lớn nhất của các dòng', async () => {
      const { tx, update } = makeTx([S.PURCHASED, S.PURCHASED], { itemTimes: [t1, t2] });

      await recomputeProposalStatus(tx as never, 300n);

      expect(update).toHaveBeenCalledWith({ where: { id: 300n }, data: { purchasedAt: t2 } });
    });

    it('các dòng không có mốc -> dùng lúc này', async () => {
      const { tx, update } = makeTx([S.PURCHASED]);

      await recomputeProposalStatus(tx as never, 300n);

      const call = update.mock.calls.find(
        (c: [{ data: { purchasedAt?: Date } }]) => c[0].data.purchasedAt !== undefined,
      ) as [{ data: { purchasedAt: Date } }] | undefined;
      expect(call?.[0].data.purchasedAt).toBeInstanceOf(Date);
    });

    it('đã có purchasedAt -> KHÔNG ghi đè', async () => {
      const { tx, update } = makeTx([S.PURCHASED], { purchasedAt: t1, itemTimes: [t2] });

      await recomputeProposalStatus(tx as never, 300n);

      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith({ where: { id: 300n }, data: { status: S.PURCHASED } });
    });

    it('rollup khác PURCHASED mà còn mốc cũ -> xoá về null; không có mốc thì không ghi thêm', async () => {
      const withOld = makeTx([S.PURCHASED, S.NEW], { purchasedAt: t1 });
      await recomputeProposalStatus(withOld.tx as never, 300n);
      expect(withOld.update).toHaveBeenCalledWith({
        where: { id: 300n },
        data: { purchasedAt: null },
      });

      const none = makeTx([S.PURCHASED, S.NEW]);
      await recomputeProposalStatus(none.tx as never, 300n);
      expect(none.update).toHaveBeenCalledTimes(1);
    });
  });
});
