import { PrismaServiceType } from '../../prisma/prisma.service';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import {
  WorkshopScope,
  WorkshopScopeService,
} from '../../common/workshop-scope/workshop-scope.service';
import { ProductionOrdersService } from '../production-orders/production-orders.service';
import { ProductionInvoicesService } from './production-invoices.service';

/**
 * Gói 2.3 (hiệu năng, 23/12/2026): GET /production-invoices?limit=100 = 103 truy vấn (1 / PI) vì mỗi PI tự gọi
 * fetchActiveBomRevisionIds. Bản đúng: gọi 1 lần cho CẢ TRANG với mfgProductId gộp của mọi PI; findOne (1 PI) giữ như cũ.
 * - Ca "đếm": đỏ trên code gọi lặp từng PI.
 * - Ca "so sánh": DTO từng PI trong trang == DTO của findOne cùng PI (xanh cả trước lẫn sau khi sửa).
 */

const UNSCOPED: WorkshopScope = { workshopId: null, workshopName: null, visibleWorkshopIds: null };
const QUERY = { page: 1, limit: 100, sortOrder: 'desc' } as unknown as PaginationQueryDto;

// 3 PI, mỗi PI 1 SKU đã có lệnh; sản phẩm 2 / 3 / 4. Bản định mức ACTIVE hiện tại của sản phẩm (giả lập bảng bomRevision).
const ACTIVE_REVISION_BY_PRODUCT = new Map<string, bigint>([
  ['2', 5n], // đúng bản đã ghim
  ['3', 99n], // lệnh ghim bản 6 -> đã cũ
  ['4', 7n], // đúng bản đã ghim
]);
const PINNED = [
  { piId: 7n, itemId: 20n, productId: 2n, rev: 5n },
  { piId: 8n, itemId: 21n, productId: 3n, rev: 6n },
  { piId: 9n, itemId: 22n, productId: 4n, rev: 7n },
];

const piRow = (p: (typeof PINNED)[number]) => {
  const mfgProduct = {
    id: p.productId,
    factoryCode: `SKU-${p.productId}`,
    name: `Ghe ${p.productId}`,
  };
  return {
    id: p.piId,
    code: `PI-${p.piId}`,
    salesOrderId: 1n,
    salesOrder: { orderCode: 'PO-1' },
    status: 'PLANNING',
    deadline: null,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    cuttingProposals: [],
    items: [
      {
        id: p.itemId,
        productionInvoiceId: p.piId,
        mfgProductId: p.productId,
        mfgProduct,
        productVariantId: null,
        productVariant: null,
        quantity: 10,
        lsxCode: `L-${p.itemId}`,
        workshopId: null,
        workshop: null,
        stages: [],
        productionOrder: {
          id: p.itemId + 100n,
          mfgProductId: p.productId,
          bomRevisionId: p.rev,
          floorStage: 'ACTIVE',
          cuttingProposals: [],
        },
      },
    ],
  };
};

describe('ProductionInvoicesService.findAll - tra bản định mức gộp cả trang, không lặp theo PI (Gói 2.3)', () => {
  let service: ProductionInvoicesService;
  let fetchActiveBomRevisionIds: jest.Mock<Promise<Map<string, bigint>>, [bigint[]]>;
  let findMany: jest.Mock;

  beforeEach(() => {
    findMany = jest.fn((args: { take?: number; where?: { items?: unknown } }) => {
      if (args.take !== 100 || !args.where?.items) {
        throw new Error(`productionInvoice.findMany: sai tham số ${JSON.stringify(args)}`);
      }
      return Promise.resolve(PINNED.map(piRow));
    });
    const models = {
      // Bảng cắt nhập còn nháp: 1 truy vấn cho cả trang.
      cuttingProposal: { findMany: jest.fn(() => Promise.resolve([])) },
      productionInvoice: {
        findMany,
        count: jest.fn(() => Promise.resolve(PINNED.length)),
        findUnique: jest.fn((args: { where?: { id?: bigint } }) => {
          const p = PINNED.find((x) => x.piId === args.where?.id);
          if (!p) throw new Error('productionInvoice.findUnique: id lạ');
          return Promise.resolve(piRow(p));
        }),
      },
    };
    // Bản giả ném lỗi khi gặp bảng không có trong danh sách (không nuốt lời gọi lạ).
    const bag: Record<string, unknown> = models;
    const prisma = new Proxy(bag, {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop in target) return target[prop as string];
        if (prop === 'then') return undefined;
        throw new Error(`prisma.${prop}: bảng không có trong bản giả - lời gọi lạ`);
      },
    }) as unknown as PrismaServiceType;

    // Cùng hành vi hàm thật: bỏ trùng, rỗng -> Map rỗng, chỉ trả sản phẩm có bản ACTIVE.
    fetchActiveBomRevisionIds = jest.fn((ids: bigint[]) => {
      const unique = [...new Set(ids.map((i) => i.toString()))];
      return Promise.resolve(
        new Map(
          unique
            .filter((k) => ACTIVE_REVISION_BY_PRODUCT.has(k))
            .map((k) => [k, ACTIVE_REVISION_BY_PRODUCT.get(k)!] as [string, bigint]),
        ),
      );
    });

    const workshopScope = new WorkshopScopeService(prisma);
    jest.spyOn(workshopScope, 'getScope').mockResolvedValue(UNSCOPED);
    service = new ProductionInvoicesService(
      prisma,
      { fetchActiveBomRevisionIds } as unknown as ProductionOrdersService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      workshopScope,
    );
  });

  it('AC 2.3-a: trang 3 PI -> fetchActiveBomRevisionIds gọi đúng 1 lần, với mfgProductId gộp của cả trang', async () => {
    const res = await service.findAll(QUERY, 'u');

    expect(res.data).toHaveLength(3);
    expect(fetchActiveBomRevisionIds).toHaveBeenCalledTimes(1);
    const ids = fetchActiveBomRevisionIds.mock.calls[0][0].map(String).sort();
    expect(ids).toEqual(['2', '3', '4']);
  });

  it('AC 2.3-b: findOne (1 PI) vẫn gọi 1 lần với mfgProductId của PI đó (như cũ)', async () => {
    await service.findOne('8', 'u');

    expect(fetchActiveBomRevisionIds).toHaveBeenCalledTimes(1);
    expect(fetchActiveBomRevisionIds).toHaveBeenCalledWith([3n]);
  });

  it('AC 2.3-c: DTO từng PI trong trang == DTO findOne cùng PI (bomOutOfDate đúng theo từng sản phẩm)', async () => {
    const page = await service.findAll(QUERY, 'u');

    expect(page.data.map((d) => d.items[0].bomOutOfDate)).toEqual([false, true, false]);
    for (const dto of page.data) {
      const one = await service.findOne(dto.id, 'u');
      expect(dto).toEqual(one);
    }
  });
});
