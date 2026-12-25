import {
  MfgStage,
  PurchaseProposalSource,
  PurchaseProposalStatus,
  type Material,
} from '../../src/generated/prisma/client';
import { SupplierOrdersService } from '../../src/modules/purchase-proposals/supplier-orders.service';
import { LoiC, URL_IMG } from './loi-c.fixture';
import { P1Harness, P1World } from './p1-kcs.fixture';

/**
 * Công cụ dựng dữ liệu cho test tích hợp "số lẻ hàng đếm" (quyết định 22/12/2026).
 * Dựng bằng Prisma + service thật (đơn đặt hàng NCC, nhận hàng), hậu tố riêng, tự dọn ở `cleanup()`.
 * Dùng chung PI / vật tư / dọn của LoiC (loi-c.fixture.ts) và P1World (p1-kcs.fixture.ts).
 */

export { URL_IMG };

/** 19 đơn vị đếm mặc định (cột SystemConfig.countableUnits sau migration don_vi_dem) - chép tay, không import từ code sản phẩm. */
export const DEFAULT_COUNTABLE_19: readonly string[] = [
  'Cái',
  'Con',
  'Tấm',
  'Thùng',
  'Bộ',
  'Cuộn',
  'Cây',
  'Tờ',
  'Nhãn',
  'Hộp',
  'Lon',
  'Chân',
  'Đôi',
  'Can',
  'Dây',
  'Bình',
  'Hũ',
  'Đoạn',
  'Gói',
];

export const ADMIN_ROLES = ['ADMIN'];

/** Dòng đơn đặt hàng ở dạng đã đọc (số thành number). */
export interface ItemRow {
  id: bigint;
  status: PurchaseProposalStatus;
  buyQty: number;
  orderQty: number | null;
  /** Số thực mua = max(buyQty, orderQty) - cùng effectiveOrderQty() của code sản phẩm. */
  effective: number;
  receivedQty: number;
  supplierOrderId: bigint | null;
}

/** Dòng trong DTO đơn - roundUpQty / groupPurchaseQty là trường MỚI nên khai tuỳ chọn (kiểu cũ chưa có). */
export interface OrderItemView {
  id: string;
  purchaseQty: number;
  roundUpQty?: number;
  groupPurchaseQty?: number;
}

export interface LineOpts {
  spec?: string;
  stockLengthMm?: number;
  /** Lệnh có định mức cần đúng số này. Bắt buộc khi test bấm Thay phiếu: không có nhu cầu thì số cần được tính lại về 0. */
  needed?: boolean;
}

export const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export class SoLe {
  /** Mốc đầu test: chỉ đọc / dọn nhật ký phát sinh từ đây. */
  readonly since = new Date(Date.now() - 60_000);
  readonly supplierIds: bigint[] = [];
  readonly orderIds: bigint[] = [];
  readonly proposalIds: bigint[] = [];
  readonly itemIds: bigint[] = [];
  private readonly revIds: bigint[] = [];
  private createdConfig = false;
  private seq = 0;

  constructor(
    readonly h: P1Harness,
    readonly w: P1World,
    readonly L: LoiC,
    readonly tag: string,
  ) {}

  get orders(): SupplierOrdersService {
    return this.h.moduleRef.get(SupplierOrdersService, { strict: false });
  }

  key(t: string): string {
    this.seq += 1;
    return `${this.tag}-${t}-${this.seq}`;
  }

  /** DB test chưa có dòng cấu hình id 1 thì tạo (và dọn); đã có thì giữ nguyên. */
  async ensureConfigRow(): Promise<void> {
    const p = this.h.prisma;
    if ((await p.systemConfig.count({ where: { id: 1 } })) === 0) {
      await p.systemConfig.create({ data: { id: 1, companyName: `Cong ty thu ${this.tag}` } });
      this.createdConfig = true;
    }
  }

  async mkSupplier() {
    const s = await this.h.prisma.supplier.create({
      data: { name: `NCC ${this.tag} ${(this.seq += 1)}` },
    });
    this.supplierIds.push(s.id);
    return s;
  }

  /** 1 dòng mua CHƯA KÝ (NEW) của 1 lệnh riêng (PI mới) - mỗi dòng 1 lệnh để dựng nhóm nhiều lệnh. */
  async mkLine(material: Pick<Material, 'id'>, qty: number, opts: LineOpts = {}): Promise<bigint> {
    const p = this.h.prisma;
    const bomRevisionIds: bigint[] = [];
    if (opts.needed) {
      const bomRevisionId = await this.w.makeBomRevision(200 + this.revIds.length, []);
      this.revIds.push(bomRevisionId);
      bomRevisionIds.push(bomRevisionId);
      await p.consumableBom.create({
        data: { bomRevisionId, stage: MfgStage.HAN, materialId: material.id, qtyPerUnit: qty },
      });
    }
    const world = await this.w.newInvoice({
      quantities: [1],
      ...(opts.needed ? { bomRevisionIds } : {}),
    });
    const proposal = await p.purchaseProposal.create({
      data: {
        productionInvoiceId: world.piId,
        sourceType: PurchaseProposalSource.CONSUMABLE_AUTO_CALC,
        warehouseCode: this.L.wsX.phoiWhCode,
        items: {
          create: {
            materialId: material.id,
            buyQty: qty,
            ...(opts.spec !== undefined ? { spec: opts.spec } : {}),
            ...(opts.stockLengthMm !== undefined ? { stockLengthMm: opts.stockLengthMm } : {}),
          },
        },
      },
      include: { items: true },
    });
    this.proposalIds.push(proposal.id);
    const item = proposal.items[0];
    this.itemIds.push(item.id);
    return item.id;
  }

  /** Dựng nhiều dòng cùng vật tư (mỗi dòng 1 lệnh), thứ tự id tăng theo thứ tự mảng. */
  async mkLines(
    material: Pick<Material, 'id'>,
    qtys: number[],
    opts: LineOpts = {},
  ): Promise<bigint[]> {
    const ids: bigint[] = [];
    for (const q of qtys) ids.push(await this.mkLine(material, q, opts));
    return ids;
  }

  /** Tạo đơn đặt hàng NHÁP (service thật) cho NCC `supplierId` với các dòng cho trước. */
  async mkOrder(supplierId: bigint, itemIds: bigint[]): Promise<string> {
    const created = await this.orders.create(
      { supplierId: supplierId.toString(), itemIds: itemIds.map(String) },
      this.w.admin,
      ADMIN_ROLES,
    );
    this.orderIds.push(BigInt(created.id));
    return created.id;
  }

  /** Người mua bấm "Sếp đã duyệt" (service thật). */
  approve(orderId: string) {
    return this.orders.approve(orderId, URL_IMG, this.w.admin, ADMIN_ROLES);
  }

  revise(orderId: string, reason = 'sua so mua') {
    return this.orders.revise(orderId, reason, this.w.admin, ADMIN_ROLES);
  }

  /** Dòng của đơn (thứ tự id tăng). Dòng đã gỡ khỏi đơn không còn trong kết quả. */
  async rows(orderId: string): Promise<ItemRow[]> {
    const rows = await this.h.prisma.purchaseProposalItem.findMany({
      where: { supplierOrderId: BigInt(orderId) },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => this.toRow(r));
  }

  /** Đọc 1 dòng theo id (kể cả dòng không còn trong đơn nào). */
  async row(itemId: bigint): Promise<ItemRow> {
    return this.toRow(
      await this.h.prisma.purchaseProposalItem.findUniqueOrThrow({ where: { id: itemId } }),
    );
  }

  private toRow(r: {
    id: bigint;
    status: PurchaseProposalStatus;
    buyQty: { toNumber(): number };
    orderQty: { toNumber(): number } | null;
    receivedQty: { toNumber(): number };
    supplierOrderId: bigint | null;
  }): ItemRow {
    const buy = r.buyQty.toNumber();
    const order = r.orderQty?.toNumber() ?? null;
    return {
      id: r.id,
      status: r.status,
      buyQty: buy,
      orderQty: order,
      effective: order != null && order > buy ? order : buy,
      receivedQty: r.receivedQty.toNumber(),
      supplierOrderId: r.supplierOrderId,
    };
  }

  /** Các dòng của đơn theo DTO trả ra API (có trường mới khi code đã có). */
  async viewItems(orderId: string): Promise<OrderItemView[]> {
    const dto = await this.orders.findOne(orderId);
    return dto.items;
  }

  /** Nhận hàng qua phiếu nhập thật (nhóm dòng của 1 đơn). `allocation` bỏ trống = tự chia. */
  async receiveGroup(
    itemIds: bigint[],
    qty: number,
    allocation?: { itemId: bigint; qty: number }[],
    extra: { overReason?: string } = {},
  ) {
    const slip = await this.L.receipts.reserveSlipCode(this.w.admin);
    return this.L.receipts.receive(
      {
        slipCode: slip.code,
        itemIds: itemIds.map(String),
        unitRateQty: qty,
        deliveredQty: qty,
        supplierSlipUrls: [URL_IMG],
        receiptSlipUrls: [URL_IMG],
        ...(allocation
          ? { allocation: allocation.map((a) => ({ itemId: a.itemId.toString(), qty: a.qty })) }
          : {}),
        ...(extra.overReason ? { overReason: extra.overReason } : {}),
      },
      this.w.admin,
      this.key('rcv'),
      null,
    );
  }

  /** Nhật ký (từ đầu test) có nhắc sự kiện `event` và (nếu có) mã dòng `mention`. */
  async auditMentioning(event: string, mention?: bigint) {
    const rows = await this.h.prisma.auditLog.findMany({
      where: { createdAt: { gte: this.since } },
    });
    return rows.filter((r) => {
      const text = JSON.stringify(r.newValue ?? null);
      return text.includes(event) && (mention === undefined || text.includes(mention.toString()));
    });
  }

  async cleanup(): Promise<void> {
    const p = this.h.prisma;
    const orderIn = { in: this.orderIds };
    const recordIds = [
      ...this.orderIds.map(String),
      ...this.proposalIds.map(String),
      ...this.itemIds.map(String),
    ];
    if (recordIds.length > 0) {
      await p.auditLog.deleteMany({
        where: { createdAt: { gte: this.since }, recordId: { in: recordIds } },
      });
    }
    if (this.orderIds.length > 0) {
      await p.purchaseReceiptLog.deleteMany({ where: { receipt: { supplierOrderId: orderIn } } });
      await p.purchaseReceipt.deleteMany({ where: { supplierOrderId: orderIn } });
      await p.purchaseProposalItem.updateMany({
        where: { supplierOrderId: orderIn },
        data: { supplierOrderId: null },
      });
      await p.supplierOrder.deleteMany({ where: { id: orderIn } });
    }
    if (this.supplierIds.length > 0) {
      await p.supplierOrderCounter.deleteMany({ where: { supplierId: { in: this.supplierIds } } });
      await p.supplier.deleteMany({ where: { id: { in: this.supplierIds } } });
    }
    await p.consumableBom.deleteMany({ where: { bomRevisionId: { in: this.revIds } } });
    await this.L.cleanup();
    if (this.createdConfig) await p.systemConfig.deleteMany({ where: { id: 1 } });
  }
}
