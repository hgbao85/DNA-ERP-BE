import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  type DemandDrop,
  notifyPurchaseDemandDropped,
  notifyPurchaseProposalCreated,
} from './purchase-proposal-notify.util';

describe('notifyPurchaseProposalCreated - người nhận theo người mua (N-4)', () => {
  const setup = (buyers: (string | null)[], status: PurchaseProposalStatus) => {
    const prisma = {
      purchaseProposal: {
        findUnique: jest.fn().mockResolvedValue({
          id: 7n,
          status,
          productionInvoice: { code: 'PI-2026-038' },
        }),
      },
      purchaseProposalItem: {
        findMany: jest.fn().mockResolvedValue(buyers.map((buyerId) => ({ material: { buyerId } }))),
      },
    };
    const notifications = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
    };
    return { prisma, notifications };
  };
  const send = async (
    buyers: (string | null)[],
    status: PurchaseProposalStatus = PurchaseProposalStatus.NEW,
  ) => {
    const { prisma, notifications } = setup(buyers, status);
    await notifyPurchaseProposalCreated(
      prisma as unknown as PrismaServiceType,
      notifications as unknown as NotificationsService,
      7n,
    );
    return { prisma, notifications };
  };
  const run = async (buyers: (string | null)[]) => (await send(buyers)).notifications.emit;

  it('mọi vật tư còn chờ đều có người mua -> gửi buyerIds (không trùng)', async () => {
    const emit = await run(['u-a', 'u-b', 'u-a']);
    expect(emit).toHaveBeenCalledWith(
      'PURCHASE_PROPOSAL_CREATED',
      expect.objectContaining({
        params: { piCode: 'PI-2026-038', count: 3, buyerIds: ['u-a', 'u-b'] },
      }),
    );
  });

  it('có vật tư chưa giao người mua -> KHÔNG gửi buyerIds (báo cả nhóm Mua hàng như cũ)', async () => {
    const emit = await run(['u-a', null]);
    expect(emit).toHaveBeenCalledWith(
      'PURCHASE_PROPOSAL_CREATED',
      expect.objectContaining({ params: { piCode: 'PI-2026-038', count: 2 } }),
    );
  });

  it('không còn vật tư chờ (đã ký hoặc đã đóng hết) -> không phát, đóng tin cũ', async () => {
    for (const status of [PurchaseProposalStatus.PURCHASING, PurchaseProposalStatus.PURCHASED]) {
      const { notifications } = await send([], status);
      expect(notifications.emit).not.toHaveBeenCalled();
      expect(notifications.resolve).toHaveBeenCalledWith({
        entityType: 'PURCHASE_PROPOSAL',
        entityId: '7',
        types: ['PURCHASE_PROPOSAL_CREATED'],
      });
    }
  });

  it('chỉ đếm dòng còn chờ người mua: dòng đã ký (Đang mua) không tính', async () => {
    const { prisma } = await send(['u-a']);
    expect(prisma.purchaseProposalItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          proposalId: 7n,
          status: {
            notIn: [PurchaseProposalStatus.PURCHASING, PurchaseProposalStatus.PURCHASED],
          },
        },
      }),
    );
  });
});

describe('notifyPurchaseDemandDropped - nhu cầu giảm dưới số đã ký (câu 3 với người A)', () => {
  const run = async (
    input: DemandDrop,
    buyerId: string | null,
    {
      barLine = true,
      spec,
      barLengths = [],
    }: { barLine?: boolean; spec?: string; barLengths?: (number | null)[] } = {},
  ) => {
    const prisma = {
      productionInvoice: { findUnique: jest.fn().mockResolvedValue({ code: 'PI-2026-031' }) },
      material: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ code: 'SAT-001', name: 'Sắt hộp 6zem', spec, unit: 'Mm', buyerId }),
      },
      // Dòng mua có chiều dài cây (stockLengthMm) -> đơn vị hiển thị là "cây".
      purchaseProposalItem: {
        findFirst: jest.fn().mockResolvedValue(barLine ? { id: 1n } : null),
        findMany: jest
          .fn()
          .mockResolvedValue(barLengths.map((stockLengthMm) => ({ stockLengthMm }))),
      },
    };
    const notifications = { emit: jest.fn().mockResolvedValue(undefined) };
    await notifyPurchaseDemandDropped(
      prisma as unknown as PrismaServiceType,
      notifications as unknown as NotificationsService,
      { productionInvoiceId: 7n, materialId: 30n, drops: [input] },
    );
    return notifications.emit;
  };
  const nameIn = async (...args: Parameters<typeof run>) => {
    const [, sent] = (await run(...args)).mock.calls[0] as [
      string,
      { params: { materialName: string } },
    ];
    return sent.params.materialName;
  };

  it('giảm dưới số đã ký -> báo người mua phụ trách, dedupe theo (lệnh, vật tư)', async () => {
    const emit = await run({ neededQty: 50, signedQty: 110 }, 'u-buyer');
    expect(emit).toHaveBeenCalledWith('PURCHASE_DEMAND_DROPPED', {
      entityId: '7',
      actorId: undefined,
      dedupeKey: 'PURCHASE_DEMAND_DROPPED:7:30',
      params: {
        piCode: 'PI-2026-031',
        materialCode: 'SAT-001',
        materialName: 'Sắt hộp 6zem',
        unit: 'Mm',
        unitLabel: 'cây',
        neededQty: 50,
        signedQty: 110,
        drops: [{ neededQty: 50, signedQty: 110 }],
        buyerIds: ['u-buyer'],
      },
    });
  });

  it('E04: dòng mua không phải sắt cây -> unitLabel giữ đơn vị vật tư', async () => {
    const emit = await run({ neededQty: 50, signedQty: 110 }, 'u-buyer', { barLine: false });
    expect(emit).toHaveBeenCalledWith(
      'PURCHASE_DEMAND_DROPPED',
      expect.objectContaining({
        params: expect.objectContaining({
          materialName: 'Sắt hộp 6zem',
          unitLabel: 'Mm',
        }) as unknown,
      }),
    );
  });

  // 29/12/2026: "Sắt hộp 6zem" có nhiều cỡ, và đổi chiều dài cây thì chỉ cỡ cũ thừa - tin phải nói rõ là cây nào.
  describe('ghi cỡ sắt và chiều dài cây của dòng đã ký', () => {
    const signed = (id: string) => ({
      neededQty: 0,
      signedQty: 104,
      lines: [{ id, need: 104 }],
    });

    it('sắt cây có quy cách, 1 chiều dài', async () => {
      const name = await nameIn(signed('11'), 'u-buyer', { spec: '20x20', barLengths: [6000] });
      expect(name).toBe('Sắt hộp 6zem · 20x20 (cây 6.000 mm)');
    });

    it('2 dòng cùng chiều dài thì ghi 1 lần; khác chiều dài thì ghi đủ, ngắn trước', async () => {
      const two = {
        ...signed('11'),
        lines: [
          { id: '11', need: 50 },
          { id: '12', need: 54 },
        ],
      };
      expect(await nameIn(two, 'u-buyer', { barLengths: [6000, 6000] })).toBe(
        'Sắt hộp 6zem (cây 6.000 mm)',
      );
      expect(await nameIn(two, 'u-buyer', { barLengths: [6100, 6000] })).toBe(
        'Sắt hộp 6zem (cây 6.000 và 6.100 mm)',
      );
    });

    it('vật tư không tính theo cây: chỉ thêm quy cách; tin cũ không ghi dòng thì không hỏi chiều dài', async () => {
      expect(
        await nameIn(signed('11'), 'u-buyer', { barLine: false, spec: 'M6', barLengths: [null] }),
      ).toBe('Sắt hộp 6zem · M6');
      expect(await nameIn({ neededQty: 0, signedQty: 104 }, 'u-buyer', { spec: '20x20' })).toBe(
        'Sắt hộp 6zem · 20x20',
      );
    });

    it('nệm nhiều quy cách giữ câu cũ', async () => {
      const name = await nameIn({ ...signed('11'), spec: '50x50' }, 'u-buyer', {
        barLine: false,
        barLengths: [null],
      });
      expect(name).toBe('Sắt hộp 6zem (quy cách 50x50)');
    });
  });

  it('nhu cầu không giảm dưới số đã ký -> không báo', async () => {
    const emit = await run({ neededQty: 110, signedQty: 110 }, 'u-buyer');
    expect(emit).not.toHaveBeenCalled();
  });
});
