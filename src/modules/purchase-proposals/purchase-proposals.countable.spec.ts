import { Prisma } from '../../generated/prisma/client';
import { DEFAULT_COUNTABLE_UNITS } from '../../common/utils/countable-unit.util';
import { PurchaseProposalsService } from './purchase-proposals.service';

const dec = (n: number) => new Prisma.Decimal(n);

/** Dòng mua tối thiểu cho toItemResponseDto (chỉ các trường hàm này đọc). */
function row(material: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: 1n,
    materialId: 10n,
    spec: null,
    appliedWastePct: null,
    sharedPool: false,
    receiveWarehouseCode: null,
    actualStock: dec(0),
    buyQty: dec(3),
    orderQty: null,
    supplierOrderId: null,
    supplierOrder: null,
    stockLengthMm: null,
    receivedQty: dec(0),
    receivedQtyPurchaseUnit: null,
    status: 'NEW',
    submittedAt: null,
    approvedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    purchasedAt: null,
    approvalFileUrl: null,
    quotes: [],
    receiptLogs: [],
    material: {
      code: 'VT',
      name: 'Vật tư',
      spec: null,
      unit: 'Cái',
      purchaseRoundUp: null,
      purchaseWastePercentage: null,
      warehouse: { code: 'phu-kien' },
      materialGroup: null,
      ...material,
    },
    ...extra,
  };
}

describe('Dòng mua: cờ countable (22/12/2026)', () => {
  const service = new PurchaseProposalsService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const resp = (r: ReturnType<typeof row>, list: readonly string[] = DEFAULT_COUNTABLE_UNITS) =>
    service['toItemResponseDto'](r as never, null, list);

  it('đơn vị "Cái" -> countable true', () => {
    expect(resp(row({ unit: 'Cái' })).countable).toBe(true);
  });

  it('đơn vị "Kg" -> countable false', () => {
    expect(resp(row({ unit: 'Kg' })).countable).toBe(false);
  });

  it('sắt cây (nhóm STEEL_BAR) -> countable false dù đơn vị là "Cây"', () => {
    const steel = row({ unit: 'Cây', materialGroup: { systemKey: 'STEEL_BAR' } });
    expect(resp(steel).countable).toBe(false);
    expect(resp(steel).isSteel).toBe(true);
  });

  it('dòng có chiều dài cây (stockLengthMm) -> countable false', () => {
    expect(resp(row({ unit: 'Cái' }, { stockLengthMm: 6000 })).countable).toBe(false);
  });

  it('ô làm tròn của vật tư ghi đè danh sách: Kg + true -> true; Cái + false -> false', () => {
    expect(resp(row({ unit: 'Kg', purchaseRoundUp: true })).countable).toBe(true);
    expect(resp(row({ unit: 'Cái', purchaseRoundUp: false })).countable).toBe(false);
  });

  it('theo danh sách Admin truyền vào (không phải danh sách mặc định)', () => {
    expect(resp(row({ unit: 'Kg' }), ['Kg']).countable).toBe(true);
    expect(resp(row({ unit: 'Cái' }), ['Kg']).countable).toBe(false);
  });
});
