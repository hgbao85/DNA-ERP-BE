import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { ProductionInvoicesService } from './production-invoices.service';

/**
 * QA 09/12/2026 - thủ kho thành phẩm nhập thay công nhân chuyền kiểm / đóng gói, ghi tên.
 * AC9 (chuyền kiểm ghi đúng người làm), AC17 (Admin nhập thay), AC18 (điều kiện truy vấn "Lần nhập gần đây"),
 * AC26 (thứ tự kiểm khi cờ quét bật). Câu lỗi viết thẳng bằng chuỗi để chạy được trên bản nền.
 * Phần dev đã phủ (thiếu workerId / sai tổ / khác kho / khoá / quyền) nằm ở production-invoices.service.spec.ts - không lặp lại.
 */
describe('ProductionInvoicesService - CK / ĐG ghi tên (QA 09/12/2026)', () => {
  // DTO có workerId: ép kiểu để file biên dịch được cả trên bản nền (chưa có trường này).
  const loose = (o: Record<string, unknown>): never => o as never;
  const WORKER = '11111111-1111-4111-8111-111111111111';
  const KEEPER_ID = 'thu-kho-1';
  const keeper = { roles: ['WAREHOUSE_STAFF'], warehouseScope: 'thanh-pham-2' };
  const ADMIN = { roles: ['ADMIN'], warehouseScope: null };

  const mfgProduct = { id: 2n, factoryCode: 'SKU-01', name: 'Ghe A' };
  const item = (over: Record<string, unknown> = {}) => ({
    id: 20n,
    productionInvoiceId: 7n,
    mfgProductId: 2n,
    mfgProduct,
    quantity: 10,
    warehouseCode: 'thanh-pham-2',
    warehouseName: null,
    salesOrder: null,
    stages: [],
    ...over,
  });
  const workerRow = (over: Record<string, unknown> = {}) => ({
    id: WORKER,
    username: 'cn1',
    firstName: 'An',
    lastName: 'Nguyen',
    isActive: true,
    deletedAt: null,
    mfgRole: 'CHUYEN_KIEM',
    warehouseScope: 'thanh-pham-2',
    roles: [{ role: { name: 'FLOOR_WORKER' } }],
    ...over,
  });
  const order = { id: 99n, bomRevisionId: 5n, quantity: 10, floorStage: 'ACTIVE' };
  const bomPiece = {
    bomRevisionId: 5n,
    pieceId: 30n,
    qtyPerUnit: 2,
    isWoven: true,
    piece: { id: 30n, name: 'Thân trên' },
  };

  let prisma: Record<string, Record<string, jest.Mock> | jest.Mock>;
  let service: ProductionInvoicesService;
  // Gọi qua kiểu lỏng để file biên dịch được cả trên bản nền (chưa có hàm) và đỏ ở lúc chạy, không đỏ vì lỗi biên dịch.
  const recent = (
    kind: 'TRANSFER_CHECK' | 'PACKAGING',
    limit: number,
    actor: { id: string; roles: string[] },
  ): Promise<Record<string, unknown>[]> =>
    (
      service as unknown as {
        listRecentFgEntries: (...a: unknown[]) => Promise<Record<string, unknown>[]>;
      }
    ).listRecentFgEntries(kind, limit, actor);
  const m = (path: string): jest.Mock => {
    const [a, b] = path.split('.');
    return (prisma[a] as Record<string, jest.Mock>)[b];
  };
  const whSwitch = (enabled: boolean) =>
    m('warehouse.findUnique').mockResolvedValue({ name: 'Kho TP 2', statsEntryEnabled: enabled });

  const savedEnv = process.env.CK_DG_QR_ENABLED;
  beforeEach(() => {
    delete process.env.CK_DG_QR_ENABLED;
    prisma = {
      productionInvoice: {
        findUnique: jest.fn().mockResolvedValue({ id: 7n, code: 'PI-7', items: [] }),
      },
      productionInvoiceItem: {
        findUnique: jest.fn().mockResolvedValue(item()),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ cancelledAt: null }),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      productionOrder: {
        findUnique: jest.fn().mockResolvedValue(order),
        findFirst: jest.fn().mockResolvedValue({ id: 9n }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      productionInvoiceItemStage: { findFirst: jest.fn().mockResolvedValue(null) },
      bomPiece: {
        findUnique: jest.fn().mockResolvedValue(bomPiece),
        findMany: jest.fn().mockResolvedValue([bomPiece]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      // Hàng gỗ/sofa (12/12/2026): không có lắp ráp.
      assemblyRecord: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { setsAssembled: null } }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      weavingReceipt: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { qty: 100 } }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      cancelledGoodsTransfer: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { qty: null } }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      warehouseTransferPieceItem: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: null } }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      transferCheckResult: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { checkedQty: null } }),
        create: jest.fn().mockResolvedValue({ id: 100n }),
        groupBy: jest.fn().mockResolvedValue([]),
        findMany: jest.fn().mockResolvedValue([{ pieceId: 30n, checkedQty: 3, defects: [] }]),
      },
      // Gói 1 (08/12/2026): mảnh lỗi KCS chuyền kiểm ghi ở bảng riêng - listTransferCheckPieces đọc thêm.
      transferCheckKcsDefect: { groupBy: jest.fn().mockResolvedValue([]) },
      packagingRecord: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { boxesPacked: 0 } }),
        create: jest.fn().mockResolvedValue({ id: 5n }),
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      warehouse: { findUnique: jest.fn() },
      user: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma.$transaction = jest.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(prisma)));
    const stub = {} as never;
    const notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    const cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    service = new ProductionInvoicesService(
      prisma as unknown as PrismaServiceType,
      stub,
      stub,
      stub,
      stub,
      stub,
      cls as never,
      stub,
      notifications as never,
      { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() } as never,
      stub,
      stub,
      stub,
      stub,
    );
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.CK_DG_QR_ENABLED;
    else process.env.CK_DG_QR_ENABLED = savedEnv;
  });

  describe('AC9: chuyền kiểm kho bật ghi đúng người làm', () => {
    it('công nhân hợp lệ: dòng sổ có workerId = công nhân, checkedById = người nhập (thủ kho)', async () => {
      whSwitch(true);
      m('user.findUnique').mockResolvedValue(workerRow());
      await service.recordTransferCheck(
        '7',
        '20',
        loose({ pieceId: '30', checkedQty: 3, workerId: WORKER }),
        KEEPER_ID,
        keeper,
      );
      expect(m('transferCheckResult.create')).toHaveBeenCalledTimes(1);
      const arg = (
        m('transferCheckResult.create').mock.calls as [
          { data: { workerId?: string | null; checkedById: string; checkedQty: number } },
        ][]
      )[0][0];
      expect(arg.data.workerId).toBe(WORKER);
      expect(arg.data.checkedById).toBe(KEEPER_ID);
      expect(arg.data.checkedQty).toBe(3);
    });

    it('công nhân sai tổ (đóng gói) ở màn chuyền kiểm: 400 và KHÔNG ghi dòng nào', async () => {
      whSwitch(true);
      m('user.findUnique').mockResolvedValue(workerRow({ mfgRole: 'DONG_GOI' }));
      await expect(
        service.recordTransferCheck(
          '7',
          '20',
          loose({ pieceId: '30', checkedQty: 3, workerId: WORKER }),
          KEEPER_ID,
          keeper,
        ),
      ).rejects.toThrow('Nguyen An không thuộc tổ Chuyền kiểm của Kho TP 2');
      expect(m('transferCheckResult.create')).not.toHaveBeenCalled();
    });

    it('vượt số hiện có: vẫn chặn đúng câu cũ khi đã chọn công nhân hợp lệ, không ghi', async () => {
      whSwitch(true);
      m('user.findUnique').mockResolvedValue(workerRow());
      m('weavingReceipt.aggregate').mockResolvedValue({ _sum: { qty: 8 } });
      m('transferCheckResult.aggregate').mockResolvedValue({ _sum: { checkedQty: 0 } });
      await expect(
        service.recordTransferCheck(
          '7',
          '20',
          loose({ pieceId: '30', checkedQty: 9, workerId: WORKER }),
          KEEPER_ID,
          keeper,
        ),
      ).rejects.toThrow('Số lượng kiểm (9) vượt quá số hiện có (8)');
      expect(m('transferCheckResult.create')).not.toHaveBeenCalled();
    });
  });

  describe('AC17: Admin nhập thay', () => {
    it('Admin đóng gói kho bật có chọn công nhân: lưu workerId, packedById = Admin', async () => {
      whSwitch(true);
      m('user.findUnique').mockResolvedValue(workerRow({ mfgRole: 'DONG_GOI' }));
      m('packagingRecord.aggregate')
        .mockResolvedValueOnce({ _sum: { boxesPacked: 0 } })
        .mockResolvedValueOnce({ _sum: { boxesPacked: 3 } });
      await service.recordPackaging(
        '7',
        '20',
        loose({ boxesPacked: 3, workerId: WORKER }),
        'admin-1',
        ADMIN,
      );
      const arg = (
        m('packagingRecord.create').mock.calls as [
          { data: { workerId?: string; packedById: string } },
        ][]
      )[0][0];
      expect(arg.data.workerId).toBe(WORKER);
      expect(arg.data.packedById).toBe('admin-1');
    });

    it('Admin không chọn công nhân ở kho bật: 400 "Chọn công nhân đã làm", không ghi', async () => {
      whSwitch(true);
      await expect(
        service.recordPackaging('7', '20', { boxesPacked: 3 }, 'admin-1', ADMIN),
      ).rejects.toThrow('Chọn công nhân đã làm');
      expect(m('packagingRecord.create')).not.toHaveBeenCalled();
    });
  });

  // 09/12/2026 (tinh gọn): công nhân không còn quét báo chuyền kiểm / đóng gói, nên bật cờ quét QR KHÔNG còn chặn nhập tay
  // của thủ kho (bỏ chốt 25/11 câu 12a) - kho bật nhập thay vẫn đòi chọn công nhân như khi cờ tắt.
  describe('AC26: cờ quét QR bật không còn chặn nhập tay - kho bật vẫn đòi chọn công nhân', () => {
    it.each(['recordTransferCheck', 'recordPackaging'] as const)(
      '%s: cờ quét bật + kho bật + thiếu workerId -> 400 "Chọn công nhân đã làm" (không phải câu chặn nhập tay), không ghi',
      async (fn) => {
        process.env.CK_DG_QR_ENABLED = 'true';
        whSwitch(true);
        const call =
          fn === 'recordTransferCheck'
            ? service.recordTransferCheck('7', '20', { pieceId: '30', checkedQty: 1 }, 'u', keeper)
            : service.recordPackaging('7', '20', { boxesPacked: 1 }, 'u', keeper);
        const err: unknown = await call.catch((e: unknown) => e);
        expect(err).toBeInstanceOf(BadRequestException);
        const msg = (err as BadRequestException).message;
        expect(msg).toContain('Chọn công nhân đã làm');
        expect(msg).not.toMatch(/bằng quét QR/);
        expect(m('transferCheckResult.create')).not.toHaveBeenCalled();
        expect(m('packagingRecord.create')).not.toHaveBeenCalled();
      },
    );
  });

  it('bộ nhận từ SKU đã huỷ + đóng gói đầu kỳ không tính vào trần "đã qua KCS chuyền kiểm" của lệnh', async () => {
    process.env.CK_DG_QR_ENABLED = 'true';
    whSwitch(false);
    m('transferCheckResult.groupBy').mockResolvedValue([
      { pieceId: 30n, _sum: { checkedQty: 5 * bomPiece.qtyPerUnit } },
    ]);
    // Đã đóng 4, cả 4 là hàng lệnh không tự làm; 5 bộ của lệnh đã qua kiểm -> đóng được đủ 5, không phải 1.
    m('packagingRecord.aggregate').mockResolvedValue({ _sum: { boxesPacked: 4 } });
    await expect(
      service.recordPackaging('7', '20', { boxesPacked: 6 }, 'u', keeper),
    ).rejects.toThrow('còn đóng được 5');
    await service.recordPackaging('7', '20', { boxesPacked: 5 }, 'u', keeper);
    expect(m('packagingRecord.create')).toHaveBeenCalledTimes(1);
    expect(m('packagingRecord.aggregate')).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          productionInvoiceItemId: 20n,
          OR: [{ transferId: { not: null } }, { isOpening: true }],
        },
      }),
    );
  });

  describe('AC18: "Lần nhập gần đây" (listRecentFgEntries)', () => {
    const person = (id: string, first: string, last: string) => ({
      id,
      username: id,
      firstName: first,
      lastName: last,
    });
    const tcRow = (over: Record<string, unknown> = {}) => ({
      id: 7n,
      checkedAt: new Date('2026-12-09T03:00:00Z'),
      checkedQty: 5,
      piece: { name: 'Thân trên' },
      productionInvoiceItem: {
        id: 20n,
        warehouseCode: 'thanh-pham-1',
        productionInvoice: { id: 7n, code: 'PI-7' },
        mfgProduct: { factoryCode: 'SKU-01' },
      },
      worker: person(WORKER, 'An', 'Nguyen'),
      checkedBy: person('thu-kho-1', 'Binh', 'Tran'),
      ...over,
    });
    const pkRow = (over: Record<string, unknown> = {}) => ({
      id: 9n,
      packedAt: new Date('2026-12-09T04:00:00Z'),
      boxesPacked: 4,
      productionInvoiceItem: tcRow().productionInvoiceItem,
      worker: null,
      packedBy: person('thu-kho-1', 'Binh', 'Tran'),
      ...over,
    });

    it('thủ kho giữ 2 kho: lọc theo hợp (warehouseScope + warehouseScopes) không trùng, giới hạn + mới nhất trước', async () => {
      m('user.findUnique').mockResolvedValue({
        warehouseScope: 'thanh-pham-2',
        warehouseScopes: ['thanh-pham-1', 'thanh-pham-2'],
      });
      m('transferCheckResult.findMany').mockResolvedValue([tcRow()]);
      await recent('TRANSFER_CHECK', 15, {
        id: 'thu-kho-1',
        roles: ['WAREHOUSE_STAFF'],
      });
      const arg = (
        m('transferCheckResult.findMany').mock.calls as [
          {
            where: { productionInvoiceItem: { warehouseCode: { in: string[] } } };
            take: number;
            orderBy: unknown;
          },
        ][]
      )[0][0];
      expect([...arg.where.productionInvoiceItem.warehouseCode.in].sort()).toEqual([
        'thanh-pham-1',
        'thanh-pham-2',
      ]);
      expect(arg.take).toBe(15);
      expect(JSON.stringify(arg.orderBy)).toMatch(/"checkedAt":"desc"/);
    });

    it('đóng gói: bỏ dòng tồn đầu kỳ (isOpening) và dòng sinh từ phiếu chuyển (transferId)', async () => {
      m('user.findUnique').mockResolvedValue({
        warehouseScope: 'thanh-pham-1',
        warehouseScopes: [],
      });
      await recent('PACKAGING', 20, {
        id: 'thu-kho-1',
        roles: ['WAREHOUSE_STAFF'],
      });
      const arg = (
        m('packagingRecord.findMany').mock.calls as [
          { where: { isOpening: boolean; transferId: null; productionInvoiceItem: unknown } },
        ][]
      )[0][0];
      expect(arg.where.isOpening).toBe(false);
      expect(arg.where.transferId).toBeNull();
      expect(JSON.stringify(arg.where.productionInvoiceItem)).toContain('thanh-pham-1');
    });

    it('Admin: không lọc theo kho, không tra phạm vi thủ kho', async () => {
      await recent('PACKAGING', 20, { id: 'ad', roles: ['ADMIN'] });
      expect(m('user.findUnique')).not.toHaveBeenCalled();
      const arg = (
        m('packagingRecord.findMany').mock.calls as [
          { where: { productionInvoiceItem: Record<string, unknown> } },
        ][]
      )[0][0];
      expect(arg.where.productionInvoiceItem).not.toHaveProperty('warehouseCode');
    });

    it('dòng cũ chưa có người làm: workerId / workerName null, "nhập bởi" vẫn có; mảnh null cho đóng gói, số thùng giữ nguyên', async () => {
      m('packagingRecord.findMany').mockResolvedValue([pkRow()]);
      const [r] = await recent('PACKAGING', 20, {
        id: 'ad',
        roles: ['ADMIN'],
      });
      expect(r).toMatchObject({
        kind: 'PACKAGING',
        sku: 'SKU-01',
        piCode: 'PI-7',
        pieceName: null,
        qty: 4,
        workerId: null,
        workerName: null,
        enteredById: 'thu-kho-1',
        enteredByName: 'Tran Binh',
        warehouseCode: 'thanh-pham-1',
      });
    });

    it('chuyền kiểm có người làm: nêu tên công nhân, tên mảnh và số mảnh', async () => {
      m('transferCheckResult.findMany').mockResolvedValue([tcRow()]);
      const [r] = await recent('TRANSFER_CHECK', 20, {
        id: 'ad',
        roles: ['ADMIN'],
      });
      expect(r).toMatchObject({
        pieceName: 'Thân trên',
        qty: 5,
        workerId: WORKER,
        workerName: 'Nguyen An',
      });
    });

    it.each([['BOSS'], ['PRODUCTION_PLANNER'], ['FLOOR_WORKER']])(
      'vai %s (không phải thủ kho / Admin): 403 đúng câu, không truy vấn sổ',
      async (role) => {
        const err: unknown = await recent('PACKAGING', 20, { id: 'u', roles: [role] }).catch(
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(ForbiddenException);
        expect((err as ForbiddenException).message).toBe(
          'Chỉ thủ kho thành phẩm hoặc Admin xem được',
        );
        expect(m('packagingRecord.findMany')).not.toHaveBeenCalled();
      },
    );

    it('thủ kho chưa gắn kho nào: 403, không truy vấn sổ', async () => {
      m('user.findUnique').mockResolvedValue({ warehouseScope: null, warehouseScopes: [] });
      await expect(
        recent('TRANSFER_CHECK', 20, { id: 'tk', roles: ['WAREHOUSE_STAFF'] }),
      ).rejects.toThrow(ForbiddenException);
      expect(m('transferCheckResult.findMany')).not.toHaveBeenCalled();
    });
  });
});
