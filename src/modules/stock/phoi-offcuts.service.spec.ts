import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, StockLedgerRefType } from '../../generated/prisma/client';
import { AddOffcutsDto, CountOffcutDto } from './dto/phoi-offcuts.dto';
import {
  OFFCUT_FORBIDDEN_MESSAGE,
  OFFCUT_NO_OWN_STEEL_MESSAGE,
  OffcutActor,
  PhoiOffcutsService,
} from './phoi-offcuts.service';
import { StockReservationsService } from './stock-reservations.service';

const PHU_AN = { id: 10n, code: 'phoi-son-han', name: 'Kho Phôi Phú An', workshopId: 1n };
const PHUOC_AN = { id: 20n, code: 'phoi-son-han-2', name: 'Kho Phôi Phước An', workshopId: 2n };
const WORKSHOP_OF_WAREHOUSE: Record<string, bigint | null> = {
  [PHU_AN.code]: 1n,
  'phoi-son-han-han-pa': 1n,
  'vat-tu-tp': null,
};
const V15 = { id: 5n, name: 'Sắt vuông 15', spec: '15x15' };
const H25 = { id: 6n, name: 'Sắt hộp 25', spec: null };
const ADJUST_ID = 98n;

const qty = (n: number) => new Prisma.Decimal(n);

interface Person {
  role?: string;
  statsStages?: string[];
  workshopId?: bigint | null;
}

function make(
  person: Person = { role: 'ADMIN' },
  opts: {
    stored?: unknown[];
    current?: number;
    /** Sổ kho ô 1.200 mm theo thứ tự ghi: dương = khúc thừa nhập vào, âm = cây lấy ra. */
    moves?: number[];
  } = {},
) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ ok: true }]),
    stockLedger: { findMany: jest.fn().mockResolvedValue(opts.stored ?? []) },
  };
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue({
        statsStages: person.statsStages ?? [],
        workshopId: person.workshopId ?? null,
        workshop: null,
        roles: [{ role: { name: person.role ?? 'WAREHOUSE_STAFF' } }],
      }),
    },
    warehouse: {
      findMany: jest.fn().mockResolvedValue([PHU_AN, PHUOC_AN]),
      findUnique: jest.fn(({ where }: { where: { code: string } }) =>
        Promise.resolve({ workshopId: WORKSHOP_OF_WAREHOUSE[where.code] ?? null }),
      ),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: ADJUST_ID }),
    },
    systemConfig: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({ solverStockLengths: [6000] }),
    },
    material: {
      findMany: jest.fn(({ where }: { where: { id?: { in: bigint[] } } }) =>
        Promise.resolve([V15, H25].filter((m) => !where.id || where.id.in.includes(m.id))),
      ),
      findFirst: jest.fn().mockResolvedValue(V15),
    },
    stockQuant: {
      findMany: jest.fn().mockResolvedValue([
        {
          warehouseId: PHU_AN.id,
          stockLengthMm: 1200,
          qty: qty(5),
          warehouse: { code: PHU_AN.code, name: PHU_AN.name },
          material: V15,
        },
        {
          warehouseId: PHU_AN.id,
          stockLengthMm: 2000,
          qty: qty(3),
          warehouse: { code: PHU_AN.code, name: PHU_AN.name },
          material: V15,
        },
      ]),
      findFirst: jest.fn().mockResolvedValue({ qty: qty(opts.current ?? 5) }),
    },
    stockLedger: {
      findMany: jest.fn().mockResolvedValue(
        (opts.moves ?? []).map((n) => ({
          fromWarehouseId: n > 0 ? ADJUST_ID : PHU_AN.id,
          toWarehouseId: n > 0 ? PHU_AN.id : ADJUST_ID,
          materialId: V15.id,
          stockLengthMm: 1200,
          qty: qty(Math.abs(n)),
          idempotencyKey: n > 0 ? 'k0:offcut:1' : 'k0',
        })),
      ),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const ledger = {
    postEntry: jest.fn().mockResolvedValue({}),
    adjust: jest.fn().mockResolvedValue({}),
  };
  const reservations = {
    getReservedQtyMap: jest
      .fn()
      .mockResolvedValue(
        new Map([[StockReservationsService.reservedKey(PHU_AN.id, V15.id, '', 1200), 2]]),
      ),
  };
  const realtime = { publishEntityChanged: jest.fn() };
  const service = new PhoiOffcutsService(
    prisma as never,
    ledger as never,
    reservations as never,
    realtime as never,
  );
  return { service, prisma, tx, ledger, realtime };
}

const actor = (over: Partial<OffcutActor> = {}): OffcutActor => ({
  id: 'u1',
  permissions: ['STOCK:VIEW'],
  warehouseScope: null,
  ...over,
});

const line = (materialId: string, stockLengthMm: number, barCount: number) => ({
  materialId,
  stockLengthMm,
  barCount,
});
const addDto = (over: Partial<AddOffcutsDto> = {}): AddOffcutsDto => ({
  warehouseId: '10',
  lines: [line('5', 1200, 5)],
  ...over,
});
const countDto = (over: Partial<CountOffcutDto> = {}): CountOffcutDto => ({
  warehouseId: '10',
  materialId: '5',
  stockLengthMm: 1200,
  countedBarCount: 3,
  expectedBarCount: 5,
  note: 'Đếm cuối tuần',
  ...over,
});
const failure = (p: Promise<unknown>) => p.then(() => null).catch((e: Error) => e);

describe('PhoiOffcutsService', () => {
  describe('ai được nhập, ở kho nào', () => {
    const keeper = ['STOCK:VIEW', 'STOCK:UPDATE'];
    it.each<[string, Person, Partial<OffcutActor>, string[]]>([
      ['Admin: mọi kho Phôi', { role: 'ADMIN' }, {}, ['10', '20']],
      [
        'thủ kho đang làm ở kho Phôi Phú An: đúng kho đó',
        {},
        { permissions: keeper, warehouseScope: PHU_AN.code },
        ['10'],
      ],
      [
        'thống kê tổ Phôi chưa gắn xưởng, chưa gắn kho: mọi kho Phôi',
        { role: 'PHOI_STAFF', statsStages: ['PHOI'] },
        {},
        ['10', '20'],
      ],
      [
        'thống kê tổ Phôi gắn xưởng Phước An: kho Phôi Phước An',
        { role: 'PHOI_STAFF', statsStages: ['PHOI'], workshopId: 2n },
        {},
        ['20'],
      ],
      [
        'thống kê Phôi đang làm ở kho Hàn Phú An: kho Phôi Phú An',
        { statsStages: ['PHOI', 'HAN'] },
        { permissions: keeper, warehouseScope: 'phoi-son-han-han-pa' },
        ['10'],
      ],
      [
        'thủ kho Phôi Phú An kiêm thống kê gắn xưởng Phước An: theo kho đang làm',
        { statsStages: ['PHOI'], workshopId: 2n },
        { permissions: keeper, warehouseScope: PHU_AN.code },
        ['10'],
      ],
      [
        'KCS mang mã kho Phôi nhưng không có quyền sửa kho: chỉ xem',
        { role: 'KCS_STAFF' },
        { warehouseScope: PHU_AN.code },
        [],
      ],
      ['thủ kho phụ kiện: chỉ xem', {}, { permissions: keeper, warehouseScope: 'vat-tu-tp' }, []],
      ['nhân viên văn phòng chưa gắn kho: chỉ xem', {}, { permissions: keeper }, []],
      [
        'công nhân lỡ được gán tổ thống kê: chỉ xem',
        { role: 'FLOOR_WORKER', statsStages: ['PHOI'] },
        {},
        [],
      ],
    ])('%s', async (_name, person, who, expected) => {
      const { service } = make(person);
      const result = await service.list(actor(who));
      expect(result.editableWarehouses.map((w) => w.id)).toEqual(expected);
      expect(result.steels.length > 0).toBe(expected.length > 0);
    });
  });

  it('danh sách: xếp dài trước, kèm phần đang giữ cho lệnh', async () => {
    const { service } = make();
    const { rows } = await service.list(actor());
    expect(rows.map((r) => [r.label, r.stockLengthMm, r.qty, r.heldQty])).toEqual([
      ['Sắt vuông 15 · 15x15', 2000, 3, 0],
      ['Sắt vuông 15 · 15x15', 1200, 5, 2],
    ]);
  });

  const STATS: Person = { role: 'PHOI_STAFF', statsStages: ['PHOI'] };

  it.each<[string, Person, Partial<OffcutActor>, number[], number[]]>([
    ['Admin: đếm lại được mọi ô', { role: 'ADMIN' }, {}, [], [2000, 1200]],
    [
      'thủ kho Phôi: mọi ô của kho mình',
      {},
      { permissions: ['STOCK:UPDATE'], warehouseScope: PHU_AN.code },
      [],
      [2000, 1200],
    ],
    ['thống kê: chỉ ô còn khúc thừa đã nhập', STATS, {}, [4, -3], [1200]],
    ['thống kê: khúc thừa đã lấy hết thì thôi', STATS, {}, [4, -3, -1], []],
    ['người chỉ xem: không ô nào', { role: 'KCS_STAFF' }, {}, [4], []],
  ])('đếm lại được ô nào - %s', async (_name, person, who, moves, expected) => {
    const { service } = make(person, { moves });
    const { rows } = await service.list(actor(who));
    expect(rows.filter((r) => r.canCount).map((r) => r.stockLengthMm)).toEqual(expected);
  });

  it('danh sách: bỏ cây chuẩn; thủ kho chỉ thấy họ kho mình', async () => {
    const { service, prisma } = make({});
    await service.list(actor({ warehouseScope: 'vat-tu-tp' }));
    const [{ where }] = prisma.stockQuant.findMany.mock.calls[0] as [
      { where: Record<string, unknown> },
    ];
    expect(where.stockLengthMm).toEqual({ gt: 0, notIn: [6000] });
    expect(JSON.stringify(where.warehouse)).toContain('vat-tu-tp');
  });

  describe('nhập khúc thừa', () => {
    it('mỗi (loại sắt, chiều dài) 1 bút toán vào kho Phôi; dòng trùng cộng gộp, thứ tự cố định', async () => {
      const { service, ledger, tx, realtime } = make();
      const lines = [line('6', 900, 1), line('5', 1200, 5), line('5', 800, 2), line('5', 1200, 4)];
      const result = await service.add(addDto({ lines, note: 'dọn cuối ca' }), 'k1', actor());

      expect(result).toEqual({ saved: 3 });
      const entries = ledger.postEntry.mock.calls as [Record<string, unknown>, unknown][];
      expect(entries.map(([e]) => [e.materialId, e.stockLengthMm, e.qty])).toEqual([
        [5n, 800, 2],
        [5n, 1200, 9],
        [6n, 900, 1],
      ]);
      expect(entries[0]).toEqual([
        expect.objectContaining({
          fromWarehouseId: ADJUST_ID,
          toWarehouseId: 10n,
          refType: StockLedgerRefType.ADJUST,
          note: 'Khúc thừa giữ lại: dọn cuối ca',
          createdById: 'u1',
        }),
        tx,
      ]);
      expect(new Set(entries.map(([e]) => e.idempotencyKey)).size).toBe(3);
      expect(realtime.publishEntityChanged).toHaveBeenCalledTimes(2);
    });

    const stored = (over: Record<string, unknown> = {}) => ({
      toWarehouseId: 10n,
      materialId: 5n,
      stockLengthMm: 1200,
      qty: qty(5),
      createdById: 'u1',
      ...over,
    });

    it('gửi lại cùng khoá, cùng nội dung: trả như lần đầu, không ghi thêm', async () => {
      const { service, ledger, realtime } = make(undefined, { stored: [stored()] });
      await expect(service.add(addDto(), 'k1', actor())).resolves.toEqual({ saved: 1 });
      expect(ledger.postEntry).not.toHaveBeenCalled();
      expect(realtime.publishEntityChanged).not.toHaveBeenCalled();
    });

    it.each<[string, unknown[]]>([
      ['khác số cây', [stored({ qty: qty(4) })]],
      ['lần trước nhiều dòng hơn', [stored(), stored({ stockLengthMm: 800 })]],
      ['người khác gửi', [stored({ createdById: 'u2' })]],
    ])('cùng khoá mà %s: 422, không ghi', async (_name, before) => {
      const { service, ledger } = make(undefined, { stored: before });
      const err = await failure(service.add(addDto(), 'k1', actor()));
      expect(err).toBeInstanceOf(UnprocessableEntityException);
      expect(ledger.postEntry).not.toHaveBeenCalled();
    });

    it.each<[string, ReturnType<typeof line>, RegExp]>([
      ['dài không phải bội 50 mm', line('5', 1237, 5), /bội 50 mm.*1\.237 mm/],
      ['dài quá 20.000 mm', line('5', 20050, 5), /dài nhất 20\.000 mm/],
      ['đúng cây chuẩn', line('5', 6000, 5), /6\.000 mm là cây chuẩn/],
      ['loại sắt không ở kho Phôi', line('7', 1200, 5), /không còn dùng ở kho Phôi/],
    ])('chặn: %s', async (_name, bad, message) => {
      const { service, ledger } = make();
      const err = await failure(service.add(addDto({ lines: [bad] }), 'k1', actor()));
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err?.message).toMatch(message);
      expect(ledger.postEntry).not.toHaveBeenCalled();
    });

    it('không có quyền: 403, câu nói rõ ai được nhập', async () => {
      const { service } = make({ role: 'KCS_STAFF' });
      const err = await failure(service.add(addDto(), 'k1', actor()));
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err?.message).toBe(OFFCUT_FORBIDDEN_MESSAGE);
    });

    it('thống kê Phước An nhập vào kho Phú An: 403, nêu đúng kho được nhập', async () => {
      const { service } = make({ role: 'PHOI_STAFF', statsStages: ['PHOI'], workshopId: 2n });
      const err = await failure(service.add(addDto(), 'k1', actor()));
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err?.message).toContain('Kho Phôi Phước An');
    });

    it('thiếu Idempotency-Key: 400', async () => {
      const { service } = make();
      await expect(service.add(addDto(), undefined, actor())).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('đếm lại', () => {
    it.each([
      ['ít hơn: trừ phần chênh khỏi kho Phôi', 3, '10', '98', 2],
      ['nhiều hơn: cộng phần chênh vào kho Phôi', 9, '98', '10', 4],
    ])('%s', async (_name, counted, from, to, diff) => {
      const { service, ledger } = make();
      await service.count(countDto({ countedBarCount: counted }), 'k1', actor());
      expect(ledger.adjust).toHaveBeenCalledWith(
        expect.objectContaining({
          fromWarehouseId: from,
          toWarehouseId: to,
          materialId: '5',
          stockLengthMm: 1200,
          spec: '',
          qty: diff,
          expectedWarehouseId: '10',
          expectedCurrentQty: 5,
          note: `Đếm lại cây lẻ: 5 → ${counted}. Đếm cuối tuần`,
        }),
        'k1',
        'u1',
        null,
      );
    });

    it('đếm đúng bằng số đang có: không ghi sổ', async () => {
      const { service, ledger } = make();
      await service.count(countDto({ countedBarCount: 5 }), 'k1', actor());
      expect(ledger.adjust).not.toHaveBeenCalled();
    });

    it('đếm đúng bằng số trên màn nhưng tồn vừa đổi: 409, không im lặng bỏ qua', async () => {
      const { service } = make(undefined, { current: 2 });
      const err = await failure(service.count(countDto({ countedBarCount: 5 }), 'k1', actor()));
      expect(err).toBeInstanceOf(ConflictException);
    });

    it('cây chuẩn không sửa ở đây (tránh thống kê đổi tồn cây mua)', async () => {
      const { service, ledger } = make();
      const err = await failure(service.count(countDto({ stockLengthMm: 6000 }), 'k1', actor()));
      expect(err).toBeInstanceOf(BadRequestException);
      expect(ledger.adjust).not.toHaveBeenCalled();
    });

    it('thống kê sửa cây nguyên (chưa có khúc thừa nào): 403, không ghi', async () => {
      const { service, ledger } = make(STATS);
      const err = await failure(service.count(countDto(), 'k1', actor()));
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err?.message).toMatch(/1\.200 mm là cây nguyên/);
      expect(ledger.adjust).not.toHaveBeenCalled();
    });

    // countDto: màn đang hiện 5 cây, đếm được 3 -> bớt 2.
    it.each([
      ['còn đủ khúc thừa để bớt', [2]],
      ['cây lấy ra trước lúc nhập khúc thừa không tính vào', [-10, 2]],
    ])(
      'thống kê bớt khúc thừa, %s: ghi được, đánh dấu là lượt của khúc thừa',
      async (_n, moves) => {
        const { service, ledger } = make(STATS, { moves });
        await service.count(countDto(), 'k1', actor());
        expect(ledger.adjust.mock.calls.map((c: unknown[]) => c[1])).toEqual(['k1:offcut:count']);
      },
    );

    it('thống kê đếm tăng: ghi được dù khúc thừa còn ít', async () => {
      const { service, ledger } = make(STATS, { moves: [1] });
      await service.count(countDto({ countedBarCount: 9 }), 'k1', actor());
      expect(ledger.adjust).toHaveBeenCalledTimes(1);
    });

    it('thống kê bớt quá số khúc thừa còn lại: 403 nói rõ bớt được mấy, phần kia thủ kho kiểm kê', async () => {
      const { service, ledger } = make(STATS, { moves: [4, -3] });
      const err = await failure(service.count(countDto(), 'k1', actor()));
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err?.message).toMatch(/chỉ bớt được tối đa 1 khúc thừa .* thủ kho Phôi kiểm kê/);
      expect(ledger.adjust).not.toHaveBeenCalled();
    });

    it('thống kê gửi số đã cũ: 409 bảo tải lại, không nói nhầm là cây nguyên', async () => {
      const { service, ledger } = make(STATS, { moves: [4, -3], current: 2 });
      const err = await failure(service.count(countDto(), 'k1', actor()));
      expect(err).toBeInstanceOf(ConflictException);
      expect(ledger.adjust).not.toHaveBeenCalled();
    });

    it('gửi lại lượt bớt đã ghi (khúc thừa vừa hết vì chính lượt đó): không báo lỗi', async () => {
      const { service, prisma, ledger } = make(STATS, { moves: [2, -2] });
      prisma.stockLedger.findUnique.mockResolvedValue({ id: 1n });
      await service.count(countDto(), 'k1', actor());
      expect(prisma.stockLedger.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { idempotencyKey: 'k1:offcut:count' } }),
      );
      expect(ledger.adjust).toHaveBeenCalledTimes(1);
    });

    it('thống kê ở xưởng lấy sắt từ kho xưởng khác: nói đúng lý do, không nói thiếu quyền', async () => {
      const { service } = make({ ...STATS, workshopId: 3n });
      const err = await failure(service.count(countDto(), 'k1', actor()));
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err?.message).toBe(OFFCUT_NO_OWN_STEEL_MESSAGE);
    });

    it('không có quyền: 403', async () => {
      const { service, ledger } = make({ role: 'KCS_STAFF' });
      const err = await failure(service.count(countDto(), 'k1', actor()));
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(ledger.adjust).not.toHaveBeenCalled();
    });
  });
});
