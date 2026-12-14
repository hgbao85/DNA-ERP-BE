import { MfgStage } from '../../generated/prisma/client';
import {
  filterByQueueWorkshop,
  loadDefaultWorkshopId,
  queueWorkshopIdOfPi,
  queueWorkshopIdsOfPis,
  resolveQueueWorkshopId,
  workstationQueueWorkshopId,
} from './floor-queue-workshop.util';

const PHU_AN = 1n;
const PHUOC_AN = 2n;
const PHU_TAI = 3n;

function makeDb(opts: {
  rootWorkshopId?: bigint | null;
  firstActive?: bigint | null;
  items?: Array<{ productionInvoiceId: bigint; workshopId: bigint | null }>;
}) {
  return {
    warehouse: {
      findUnique: jest.fn().mockResolvedValue({
        workshopId: opts.rootWorkshopId === undefined ? PHU_AN : opts.rootWorkshopId,
      }),
    },
    workshop: {
      findFirst: jest.fn().mockResolvedValue(opts.firstActive ? { id: opts.firstActive } : null),
      findMany: jest.fn().mockImplementation(({ where }: { where: { id: { in: bigint[] } } }) =>
        Promise.resolve(
          where.id.in
            // Phú Tài (14/12/2026): chỉ PHU_TAI là xưởng gia công ngoài (sơn ở Phú An).
            .map((id) => ({
              isOutsourced: id === PHU_TAI,
              id,
              paintWorkshopId: id === PHUOC_AN || id === PHU_TAI ? PHU_AN : null,
            })),
        ),
      ),
    },
    productionInvoiceItem: { findMany: jest.fn().mockResolvedValue(opts.items ?? []) },
  } as never;
}

describe('floor-queue-workshop.util', () => {
  it('Phú Tài (gia công ngoài): đợt Phôi / Hàn vào hàng đợi xưởng sơn (Phú An, nơi KCS chấm khi khung về); Phước An giữ xưởng mình', async () => {
    const db = makeDb({
      items: [
        { productionInvoiceId: 10n, workshopId: PHU_TAI },
        { productionInvoiceId: 11n, workshopId: PHUOC_AN },
      ],
    });
    const han = await queueWorkshopIdsOfPis(db, MfgStage.HAN, [10n, 11n]);
    expect(han.get('10')).toBe(PHU_AN);
    expect(han.get('11')).toBe(PHUOC_AN);
    const phoi = await queueWorkshopIdsOfPis(db, MfgStage.PHOI, [10n]);
    expect(phoi.get('10')).toBe(PHU_AN);
    const son = await queueWorkshopIdsOfPis(db, MfgStage.SON, [10n]);
    expect(son.get('10')).toBe(PHU_AN);
  });

  it('resolveQueueWorkshopId: Sơn của Phước An đi theo xưởng sơn nhờ, Phôi/Hàn giữ xưởng của PI', () => {
    const paint = new Map<string, bigint | null>([
      ['2', PHU_AN],
      ['1', null],
    ]);
    expect(resolveQueueWorkshopId(MfgStage.SON, PHUOC_AN, paint)).toBe(PHU_AN);
    expect(resolveQueueWorkshopId(MfgStage.PHOI, PHUOC_AN, paint)).toBe(PHUOC_AN);
    expect(resolveQueueWorkshopId(MfgStage.HAN, PHUOC_AN, paint)).toBe(PHUOC_AN);
    expect(resolveQueueWorkshopId(MfgStage.SON, PHU_AN, paint)).toBe(PHU_AN);
    expect(resolveQueueWorkshopId(MfgStage.SON, null, paint)).toBeNull();
  });

  it('xưởng mặc định: xưởng của kho phoi-son-han, rồi xưởng đang dùng đầu tiên, rồi null', async () => {
    expect(await loadDefaultWorkshopId(makeDb({}))).toBe(PHU_AN);
    expect(await loadDefaultWorkshopId(makeDb({ rootWorkshopId: null, firstActive: 7n }))).toBe(7n);
    expect(await loadDefaultWorkshopId(makeDb({ rootWorkshopId: null }))).toBeNull();
  });

  it('máy chưa gắn xưởng lấy xưởng mặc định, máy đã gắn giữ nguyên (không đổi theo xưởng sơn)', async () => {
    expect(await workstationQueueWorkshopId(makeDb({}), null)).toBe(PHU_AN);
    expect(await workstationQueueWorkshopId(makeDb({}), PHUOC_AN)).toBe(PHUOC_AN);
  });

  it('queueWorkshopIdsOfPis: PI có xưởng / chưa có xưởng, theo tổ', async () => {
    const db = makeDb({ items: [{ productionInvoiceId: 10n, workshopId: PHUOC_AN }] });
    const phoi = await queueWorkshopIdsOfPis(db, MfgStage.PHOI, [10n, 11n]);
    expect(phoi.get('10')).toBe(PHUOC_AN);
    expect(phoi.get('11')).toBe(PHU_AN); // chưa có xưởng -> mặc định
    const son = await queueWorkshopIdsOfPis(db, MfgStage.SON, [10n, 11n]);
    expect(son.get('10')).toBe(PHU_AN); // Phước An sơn ở Phú An
    expect(son.get('11')).toBe(PHU_AN);
  });

  it('queueWorkshopIdOfPi', async () => {
    const db = makeDb({ items: [{ productionInvoiceId: 10n, workshopId: PHUOC_AN }] });
    expect(await queueWorkshopIdOfPi(db, MfgStage.SON, 10n)).toBe(PHU_AN);
  });

  describe('filterByQueueWorkshop - đợt tồn chung (lỗi C, không gắn PI, có xưởng của kho)', () => {
    type Row = { id: string; pi: bigint | null; directWorkshopId?: bigint | null };
    const db = () => makeDb({ items: [{ productionInvoiceId: 10n, workshopId: PHUOC_AN }] });

    it('dòng có directWorkshopId: chỉ giữ khi đúng xưởng, KHÔNG như dòng không PI "ai cũng thấy"', async () => {
      const rows: Row[] = [
        { id: 'pool-pa', pi: null, directWorkshopId: PHU_AN },
        { id: 'pool-wa', pi: null, directWorkshopId: PHUOC_AN },
        { id: 'order-wa', pi: 10n },
        { id: 'no-ws', pi: null },
      ];
      const kept = await filterByQueueWorkshop(db(), PHUOC_AN, MfgStage.PHOI, rows, (r) => r.pi);
      expect(kept.map((r) => r.id)).toEqual(['pool-wa', 'order-wa', 'no-ws']);
    });

    it('người không gắn xưởng (workshopId null): không lọc', async () => {
      const rows: Row[] = [{ id: 'pool-pa', pi: null, directWorkshopId: PHU_AN }];
      expect(await filterByQueueWorkshop(db(), null, MfgStage.PHOI, rows, (r) => r.pi)).toEqual(
        rows,
      );
    });

    it('nhận hàm directWorkshopIdOf riêng (dòng thô chưa có directWorkshopId)', async () => {
      const rows = [{ id: 'a', pi: null as bigint | null, ws: PHU_AN }];
      const kept = await filterByQueueWorkshop(
        db(),
        PHUOC_AN,
        MfgStage.PHOI,
        rows,
        (r) => r.pi,
        (r) => r.ws,
      );
      expect(kept).toEqual([]);
    });
  });
});
