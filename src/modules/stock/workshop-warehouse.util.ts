import { BadRequestException } from '@nestjs/common';
import { WarehouseKind } from '../../generated/prisma/client';
import type { PrismaTx } from '../../prisma/prisma.service';

/**
 * Đợt 7 - chia 9 kho (bản v8 12.4, YC12). Kho Phôi và kho Hàn có RIÊNG từng xưởng (Phú An, Phước An); kho Sơn, Phụ kiện,
 * Thành phẩm dùng chung. `Material.warehouseId` vẫn là kho MẶC ĐỊNH của vật tư (luôn là kho của Phú An với vật tư Phôi/Hàn) -
 * đồng thời cho biết vật tư thuộc LOẠI kho nào. Vật tư của 1 lệnh làm ở xưởng khác thì mua, giữ chỗ, nhập, xuất ở kho CÙNG
 * LOẠI của xưởng đó.
 *
 * Mọi luồng đọc kho theo vật tư + lệnh phải đi qua `resolveForPi()` ở đây, không tự dùng thẳng `Material.warehouseId`.
 * Kho mặc định KHÔNG phải Phôi/Hàn thì trả lại nguyên kho đó, không đọc DB.
 */
export const WORKSHOP_BOUND_KINDS: readonly WarehouseKind[] = [
  WarehouseKind.PHOI,
  WarehouseKind.HAN,
];

export const WAREHOUSE_KIND_LABEL: Record<WarehouseKind, string> = {
  PHOI: 'Phôi',
  HAN: 'Hàn',
  SON: 'Sơn',
  PHU_KIEN: 'Phụ kiện',
  THANH_PHAM: 'Thành phẩm',
  GO: 'Gỗ',
};

/** Kho tối thiểu cần để đổi: id + code, cùng `kind`/`workshopId` (include `warehouse: true` của Prisma đã có sẵn). */
export interface WarehouseLike {
  id: bigint;
  code: string;
  kind?: WarehouseKind | null;
  workshopId?: bigint | null;
}

export function isWorkshopBoundKind(kind: WarehouseKind | null | undefined): kind is WarehouseKind {
  return kind != null && WORKSHOP_BOUND_KINDS.includes(kind);
}

const WAREHOUSE_SELECT = { id: true, code: true, kind: true, workshopId: true } as const;

// `workshop` không bắt buộc: chỗ nào chỉ đưa warehouse + productionInvoiceItem (test mock cũ) thì coi như không có xưởng gia công ngoài.
type Db = Pick<PrismaTx, 'warehouse' | 'productionInvoiceItem'> &
  Partial<Pick<PrismaTx, 'workshop'>>;

interface WorkshopSupplyInfo {
  isOutsourced: boolean;
  supplyWorkshopId: bigint | null;
}

/** Bộ đổi kho dùng trong 1 request/transaction - nhớ tạm xưởng của PI và kho đã tra. */
export class WorkshopWarehouseResolver {
  private readonly workshopOfPi = new Map<string, bigint | null>();
  private readonly byKindWorkshop = new Map<string, WarehouseLike | null>();
  private readonly supplyInfo = new Map<string, WorkshopSupplyInfo>();
  // Nhớ theo từng bộ tra (không dùng chung giữa các request): xưởng có kho Sơn, kho dùng chung theo loại, kho gốc.
  private readonly hasPaintByWorkshop = new Map<string, boolean>();
  private readonly sharedKindWarehouse = new Map<WarehouseKind, WarehouseLike | null>();
  private rootWarehouse: WarehouseLike | null | undefined;

  constructor(private readonly db: Db) {}

  /**
   * Phú Tài (14/12/2026): xưởng gia công ngoài + xưởng cấp vật tư. Không có bảng workshop trong db truyền vào -> coi là xưởng thường.
   */
  private async supplyInfoOf(workshopId: bigint): Promise<WorkshopSupplyInfo> {
    const key = workshopId.toString();
    if (!this.supplyInfo.has(key)) {
      const w =
        typeof this.db.workshop?.findUnique === 'function'
          ? await this.db.workshop.findUnique({
              where: { id: workshopId },
              select: { isOutsourced: true, supplyWorkshopId: true },
            })
          : null;
      this.supplyInfo.set(key, {
        isOutsourced: w?.isOutsourced ?? false,
        supplyWorkshopId: w?.supplyWorkshopId ?? null,
      });
    }
    return this.supplyInfo.get(key)!;
  }

  /** Xưởng có phải xưởng gia công ngoài (Phú Tài) không. */
  async isOutsourced(workshopId: bigint | null): Promise<boolean> {
    if (workshopId == null) return false;
    return (await this.supplyInfoOf(workshopId)).isOutsourced;
  }

  /**
   * Xưởng CẤP vật tư (mua, nhận, giữ chỗ, tồn cho bộ giải) của 1 xưởng: Phú Tài -> Phú An; xưởng thường -> chính nó. Câu 2a + 8a anh
   * Quản lý 14/12/2026: sắt / que hàn của lệnh Phú Tài về kho Phú An; sắt sang Phú Tài bằng phiếu chuyển kho của lệnh, que hàn xuất thẳng.
   */
  async supplyWorkshopIdOf(workshopId: bigint | null): Promise<bigint | null> {
    if (workshopId == null) return null;
    return (await this.supplyInfoOf(workshopId)).supplyWorkshopId ?? workshopId;
  }

  /** Như `workshopIdOfPi` nhưng phía CẤP vật tư (xem `supplyWorkshopIdOf`). */
  async supplyWorkshopIdOfPi(
    productionInvoiceId: bigint | null | undefined,
  ): Promise<bigint | null> {
    return this.supplyWorkshopIdOf(await this.workshopIdOfPi(productionInvoiceId));
  }

  /**
   * Như `resolveForPi` nhưng phía CẤP vật tư: mua / nhận / giữ chỗ / tồn của lệnh xưởng gia công ngoài nằm ở kho xưởng cấp (Phú An).
   * Xưởng thường: y hệt `resolveForPi`.
   */
  async resolveSupplyForPi<T extends WarehouseLike>(
    base: T,
    productionInvoiceId: bigint | null | undefined,
  ): Promise<T | WarehouseLike> {
    if (!isWorkshopBoundKind(base.kind)) return base;
    return this.resolve(base, await this.supplyWorkshopIdOfPi(productionInvoiceId));
  }

  /**
   * Kho XUẤT vật tư (tiêu hao / vật tư mảnh / nguyên liệu công thức) cho 1 lệnh: vật tư loại Hàn (que hàn...) của lệnh xưởng gia công
   * ngoài xuất thẳng từ kho Hàn xưởng cấp (câu 8a); loại Phôi chuyển sang xưởng gia công bằng phiếu chuyển của lệnh rồi xuất tại đó.
   */
  async resolveIssueForPi<T extends WarehouseLike>(
    base: T,
    productionInvoiceId: bigint | null | undefined,
  ): Promise<T | WarehouseLike> {
    if (base.kind === WarehouseKind.HAN) return this.resolveSupplyForPi(base, productionInvoiceId);
    return this.resolveForPi(base, productionInvoiceId);
  }

  /** Xưởng của lệnh (mọi SKU của 1 PI cùng 1 xưởng - xem ProductionInvoiceItem.workshopId). null = chưa chọn xưởng. */
  async workshopIdOfPi(productionInvoiceId: bigint | null | undefined): Promise<bigint | null> {
    if (productionInvoiceId == null) return null;
    const key = productionInvoiceId.toString();
    if (!this.workshopOfPi.has(key)) {
      const row = await this.db.productionInvoiceItem.findFirst({
        where: { productionInvoiceId, workshopId: { not: null } },
        select: { workshopId: true },
      });
      this.workshopOfPi.set(key, row?.workshopId ?? null);
    }
    return this.workshopOfPi.get(key) ?? null;
  }

  /**
   * Nạp sẵn xưởng của nhiều PI bằng 1 truy vấn (cùng điều kiện `workshopIdOfPi`); PI không có dòng gán xưởng -> null.
   * PI có dòng thuộc từ 2 xưởng trở lên (dữ liệu cũ, xem production-invoices.service.ts quanh "SKU khác xưởng") KHÔNG nạp sẵn,
   * để `workshopIdOfPi` tự tra y như đường 1 lệnh (QA review 23/12) - không tự chọn 1 xưởng khác cách cũ.
   */
  async preloadWorkshopOfPis(productionInvoiceIds: readonly bigint[]): Promise<void> {
    const missing = [...new Set(productionInvoiceIds.map((id) => id.toString()))].filter(
      (k) => !this.workshopOfPi.has(k),
    );
    if (missing.length === 0) return;
    const rows = await this.db.productionInvoiceItem.findMany({
      where: {
        productionInvoiceId: { in: missing.map((k) => BigInt(k)) },
        workshopId: { not: null },
      },
      select: { productionInvoiceId: true, workshopId: true },
    });
    const workshopsOf = new Map<string, Set<string>>();
    const firstOf = new Map<string, bigint>();
    for (const r of rows) {
      if (r.productionInvoiceId == null || r.workshopId == null) continue;
      const k = r.productionInvoiceId.toString();
      const set = workshopsOf.get(k) ?? new Set<string>();
      set.add(r.workshopId.toString());
      workshopsOf.set(k, set);
      if (!firstOf.has(k)) firstOf.set(k, r.workshopId);
    }
    for (const k of missing) {
      const set = workshopsOf.get(k);
      if (set && set.size > 1) continue;
      this.workshopOfPi.set(k, firstOf.get(k) ?? null);
    }
  }

  private async findKindOf(kind: WarehouseKind, workshopId: bigint): Promise<WarehouseLike | null> {
    const key = `${kind}:${workshopId}`;
    if (!this.byKindWorkshop.has(key)) {
      const w = await this.db.warehouse.findFirst({
        where: { kind, workshopId, deletedAt: null },
        select: WAREHOUSE_SELECT,
      });
      this.byKindWorkshop.set(key, w);
    }
    return this.byKindWorkshop.get(key) ?? null;
  }

  /**
   * Kho thật của 1 vật tư cho 1 xưởng. `base` = kho mặc định (Material.warehouse). Không đổi khi: kho mặc định không phải
   * Phôi/Hàn, chưa có xưởng, hoặc kho mặc định đã là của xưởng đó. Xưởng chưa có kho cùng loại -> lỗi (cấu hình thiếu),
   * KHÔNG lặng lẽ dùng kho Phú An.
   */
  async resolve<T extends WarehouseLike>(
    base: T,
    workshopId: bigint | null,
  ): Promise<T | WarehouseLike> {
    if (!isWorkshopBoundKind(base.kind) || workshopId == null || base.workshopId === workshopId) {
      return base;
    }
    const target = await this.findKindOf(base.kind, workshopId);
    if (!target) {
      throw new BadRequestException(
        `Xưởng của lệnh chưa có kho ${WAREHOUSE_KIND_LABEL[base.kind]} - báo Admin tạo kho trước`,
      );
    }
    return target;
  }

  /** Như `resolve()` nhưng lấy xưởng theo PI (chỉ tra PI khi kho mặc định là Phôi/Hàn). */
  async resolveForPi<T extends WarehouseLike>(
    base: T,
    productionInvoiceId: bigint | null | undefined,
  ): Promise<T | WarehouseLike> {
    if (!isWorkshopBoundKind(base.kind)) return base;
    return this.resolve(base, await this.workshopIdOfPi(productionInvoiceId));
  }

  /** Kho cùng LOẠI với kho mặc định nhưng thuộc xưởng của thủ kho `scopeCode` (thủ kho Hàn Phước An lấy dây hàn ở kho mình). */
  async sameKindAs<T extends WarehouseLike>(
    base: T,
    scopeCode: string | null,
  ): Promise<T | WarehouseLike> {
    if (!scopeCode || !isWorkshopBoundKind(base.kind) || scopeCode === base.code) return base;
    const scope = await this.db.warehouse.findUnique({
      where: { code: scopeCode },
      select: WAREHOUSE_SELECT,
    });
    return scope && scope.kind === base.kind ? scope : base;
  }

  async byId(id: bigint): Promise<WarehouseLike | null> {
    return this.db.warehouse.findUnique({ where: { id }, select: WAREHOUSE_SELECT });
  }

  /**
   * Kho của 1 LOẠI cho 1 xưởng: Phôi/Hàn lấy kho riêng của xưởng (xưởng null = xưởng của kho gốc 'phoi-son-han', tức Phú An);
   * Sơn/Phụ kiện/Thành phẩm dùng chung - lấy kho đầu tiên cùng loại. null = không có kho loại đó cho xưởng (vd Phước An không có
   * kho Sơn).
   */
  async kindWarehouseOf(
    kind: WarehouseKind,
    workshopId: bigint | null,
  ): Promise<WarehouseLike | null> {
    if (isWorkshopBoundKind(kind)) {
      let ws = workshopId;
      if (ws == null) {
        if (this.rootWarehouse === undefined) {
          this.rootWarehouse = await this.db.warehouse.findUnique({
            where: { code: 'phoi-son-han' },
            select: WAREHOUSE_SELECT,
          });
        }
        ws = this.rootWarehouse?.workshopId ?? null;
      }
      return ws == null ? null : this.findKindOf(kind, ws);
    }
    if (!this.sharedKindWarehouse.has(kind)) {
      this.sharedKindWarehouse.set(
        kind,
        await this.db.warehouse.findFirst({
          where: { kind, deletedAt: null, isActive: true },
          orderBy: { id: 'asc' },
          select: WAREHOUSE_SELECT,
        }),
      );
    }
    return this.sharedKindWarehouse.get(kind) ?? null;
  }

  /** Xưởng có kho Sơn riêng không (Phú An có, Phước An sơn ở Phú An). */
  async workshopHasPaint(workshopId: bigint | null): Promise<boolean> {
    if (workshopId == null) return true;
    const key = workshopId.toString();
    if (!this.hasPaintByWorkshop.has(key)) {
      const w = await this.db.warehouse.findFirst({
        where: { kind: WarehouseKind.SON, workshopId, deletedAt: null },
        select: { id: true },
      });
      this.hasPaintByWorkshop.set(key, w != null);
    }
    return this.hasPaintByWorkshop.get(key) ?? false;
  }

  /** Kho Phôi của 1 xưởng (Đợt 8 của người A dùng để trừ tồn sắt khi tính số cây cần mua; phôi/mảnh của lệnh ghi ở đây). */
  async phoiWarehouseOf(workshopId: bigint): Promise<WarehouseLike> {
    const w = await this.findKindOf(WarehouseKind.PHOI, workshopId);
    if (!w) {
      throw new BadRequestException(
        `Xưởng ${workshopId} chưa có kho Phôi - báo Admin tạo kho trước`,
      );
    }
    return w;
  }

  /** Kho Phôi của xưởng làm lệnh; lệnh chưa chọn xưởng -> kho Phôi gốc 'phoi-son-han' (Phú An) như trước khi chia kho. */
  async phoiWarehouseOfPi(productionInvoiceId: bigint | null | undefined): Promise<WarehouseLike> {
    const workshopId = await this.workshopIdOfPi(productionInvoiceId);
    if (workshopId != null) return this.phoiWarehouseOf(workshopId);
    const root = await this.db.warehouse.findUnique({
      where: { code: 'phoi-son-han' },
      select: WAREHOUSE_SELECT,
    });
    if (!root) throw new BadRequestException("Không tìm thấy kho 'phoi-son-han'");
    return root;
  }
}

/** Gọn cho chỗ chỉ cần 1 lần: kho Phôi của 1 xưởng (điểm ghép ③ với người A). */
export function phoiWarehouseOfWorkshop(db: Db, workshopId: bigint): Promise<WarehouseLike> {
  return new WorkshopWarehouseResolver(db).phoiWarehouseOf(workshopId);
}
