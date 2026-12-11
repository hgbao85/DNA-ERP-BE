import { randomUUID } from 'crypto';
import {
  BomRevisionStatus,
  PlanFormStatus,
  ProcessStep,
  ProdApprovalStatus,
} from '../../src/generated/prisma/client';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../src/common/constants/roles.constant';
import { CuttingProposalsService } from '../../src/modules/cutting-proposals/cutting-proposals.service';
import { ProductionInvoicesService } from '../../src/modules/production-invoices/production-invoices.service';
import { SkusService } from '../../src/modules/skus/skus.service';
import { StockLedgerService } from '../../src/modules/stock/stock-ledger.service';
import { CkdgCtx, createCkdgCtx } from './ck-dg-ghi-ten.fixture';
import { LoiC } from './loi-c.fixture';
import { P1Harness } from './p1-kcs.fixture';

/**
 * Dữ liệu + khung chung cho test tích hợp / API "gói màn Sếp" (10/12/2026). Dựng trên khung HTTP của `ck-dg-ghi-ten.fixture`
 * (AppModule thật, vai + quyền theo ROLE_GRANTS, người dùng đăng nhập sẵn) và công cụ vật tư / tồn của `loi-c.fixture`.
 * Mọi dữ liệu do test dựng và tự dọn (thứ tự: việc dọn của test -> người dùng -> thế giới P1 -> mã hàng).
 */

/** Một SKU của lệnh chờ Giám đốc duyệt. Mỗi SKU có mã hàng + bản định mức ACTIVE riêng (không dùng chung với thế giới P1). */
export interface SkuSpec {
  qty: number;
  /** Vật tư tiêu hao theo mảnh (dây ...) - nguồn TIEU_HAO. */
  consumables?: { materialId: bigint; qtyPerPiece: number }[];
  /** Vật tư thành phẩm kiểu cũ (PieceMaterialYield, la tấm ...) - nguồn VAT_TU_TP. */
  legacyYield?: { materialId: bigint; piecesPerBar: number; qtyPerPiece: number }[];
  /** Chốt / pat: định mức trên vật tư RA của công thức (theo lệnh = VAT_TU_TP, tồn chung = TON_CHUNG tuỳ ô bật của công thức). */
  recipeOutputs?: { outputId: bigint; qtyPerPiece: number; includeInWeaving?: boolean }[];
}

export interface LenhSpec {
  skus: SkuSpec[];
  workshopId: bigint;
  /** true = đợt gộp (duyệt cả cụm). Mặc định false. */
  merged?: boolean;
  /** Giờ gửi / quyết định kèm lý do (cho ca từ chối) - bỏ trống thì không đặt. */
  deliveryDeadline?: Date | null;
}

export interface WaitingLenh {
  piId: bigint;
  code: string;
  merged: boolean;
  itemIds: bigint[];
  skuCodes: string[];
  mfgProductIds: bigint[];
  revisionIds: bigint[];
}

export interface PlanFormRef {
  id: bigint;
  mfgProductId: bigint;
  skuCode: string;
  skuName: string;
}

export interface ManSepCtx {
  c: CkdgCtx;
  L: LoiC;
  pis: ProductionInvoicesService;
  skus: SkusService;
  /** Hạn dùng của kiểm "khoá" trong test: id giữ mọi người dùng thêm. */
  mkLenh: (spec: LenhSpec) => Promise<WaitingLenh>;
  /** Giám đốc duyệt bằng service THẬT (approveItem / approveBatch); bộ giải cắt thay bằng "xong ngay": chạy luôn onComplete (đúng việc tính mua ngoài sắt sau khi solver xong). */
  approve: (l: WaitingLenh, bossId: string) => Promise<void>;
  mkMaterial: (
    tag: string,
    unit: string,
    o?: { warehouseId?: bigint | null; wastePct?: number; roundUp?: boolean },
  ) => Promise<{ id: bigint; code: string; name: string }>;
  /** SKU (PlanForm) ở trạng thái cho trước, kèm đủ review để bấm xác nhận 2 nhánh. */
  mkPlanForm: (o?: {
    status?: PlanFormStatus;
    manhApproved?: boolean;
    detailApproved?: boolean;
    manhForwarded?: boolean;
    detailForwarded?: boolean;
    loadContManual?: number | null;
    box?: { l: number; w: number; h: number } | null;
  }) => Promise<PlanFormRef>;
  /** Mã hàng trơn (không định mức) - dùng cho dòng lệnh đang chạy ở ca Bảng mốc / vật tư tới hạn; tự xoá sau thế giới. */
  mkProduct: () => Promise<{ id: bigint; code: string }>;
  /** Ngày giờ VN "hôm nay + n ngày, 12:00" (tránh lệch ngày). */
  vnDayOffset: (n: number) => Date;
  trackBossDigestDay: (dayKey: string) => void;
  cleanup: () => Promise<void>;
}

export async function createManSepCtx(
  tag: string,
  opts: { realEmit?: boolean } = {},
): Promise<ManSepCtx> {
  const c = await createCkdgCtx(tag, { realEmit: opts.realEmit });
  const prisma = c.prisma;
  const w = c.w;
  const h = {
    prisma,
    ledger: c.app.get(StockLedgerService),
    moduleRef: c.app,
  } as unknown as P1Harness;
  const L = new LoiC(h, w, c.tag);
  await L.init();
  const pis = c.app.get(ProductionInvoicesService, { strict: false });
  const skus = c.app.get(SkusService, { strict: false });
  const cutting = c.app.get(CuttingProposalsService, { strict: false });

  // Bộ giải cắt: bỏ hàng đợi nền, chạy ngay phần "sau khi solver xong" (tính mua ngoài sắt) - kết quả y như khi solver xong, nhưng
  // tất định (không đua với test). Ghi lại để trả về khi test dọn.
  const solverSpies = [
    jest.spyOn(cutting, 'requestForOrder').mockImplementation(async (_orderId, options) => {
      await options?.onComplete?.();
      return {} as never;
    }),
    jest.spyOn(cutting, 'requestForInvoice').mockImplementation(async (_piId, options) => {
      await options?.onComplete?.();
      return {} as never;
    }),
  ];

  // Cấu hình hệ thống (id 1) - DB test có thể chưa có (service đọc findUniqueOrThrow); tạo thì nhớ để dọn.
  let createdConfig = false;
  if ((await prisma.systemConfig.count({ where: { id: 1 } })) === 0) {
    await prisma.systemConfig.create({ data: { id: 1, companyName: `Cong ty thu ${c.tag}` } });
    createdConfig = true;
  }
  const mfgProductIds: bigint[] = [];
  const myRevisionIds: bigint[] = [];
  const planFormIds: bigint[] = [];
  const digestDays: string[] = [];
  const extraUserIds: string[] = [];
  let seq = 0;

  // Người dùng chung cho các test: Giám đốc thứ 2, Mua hàng, Sales (cho ca quyền).
  await c.addUser('boss2', { role: BUSINESS_ROLES.BOSS });
  await c.addUser('mua', { role: BUSINESS_ROLES.PURCHASER });
  await c.addUser('sales', { role: BUSINESS_ROLES.SALES_STAFF });
  await c.addUser('spec', { role: BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF });
  void DEFAULT_ROLES;

  const mkMaterial: ManSepCtx['mkMaterial'] = async (t, unit, o = {}) => {
    const m = await prisma.material.create({
      data: {
        code: w.code(`MS-${t}`),
        name: `MS ${t} ${c.tag}`,
        unit,
        ...(o.warehouseId === null ? {} : { warehouseId: o.warehouseId ?? L.wsX.phoiWhId }),
        ...(o.wastePct !== undefined ? { purchaseWastePercentage: o.wastePct } : {}),
        ...(o.roundUp !== undefined ? { purchaseRoundUp: o.roundUp } : {}),
      },
    });
    w.ids.materials.push(m.id);
    return { id: m.id, code: m.code, name: m.name };
  };

  const mkLenh: ManSepCtx['mkLenh'] = async (spec) => {
    const pi = await prisma.productionInvoice.create({
      data: { code: w.code('MSPI'), isMerged: spec.merged === true },
    });
    w.ids.pis.push(pi.id);
    const itemIds: bigint[] = [];
    const skuCodes: string[] = [];
    const productIds: bigint[] = [];
    const revisionIds: bigint[] = [];
    for (const sku of spec.skus) {
      seq += 1;
      const product = await prisma.mfgProduct.create({
        data: { factoryCode: w.code('MSSKU'), name: `SKU man sep ${seq}` },
      });
      mfgProductIds.push(product.id);
      productIds.push(product.id);
      skuCodes.push(product.factoryCode);
      const rev = await prisma.bomRevision.create({
        data: { mfgProductId: product.id, revNo: 1, status: BomRevisionStatus.DRAFT },
      });
      w.extraBomRevisionIds.push(rev.id);
      revisionIds.push(rev.id);
      myRevisionIds.push(rev.id);
      const piece = await prisma.piece.create({
        data: {
          mfgProductId: product.id,
          code: w.code('MS-MANH'),
          groupNumber: 7,
          pieceNumber: 7000 + seq,
          name: `Manh MS ${seq}`,
        },
      });
      w.ids.pieces.push(piece.id);
      await prisma.bomPiece.create({
        data: { bomRevisionId: rev.id, pieceId: piece.id, qtyPerUnit: 1, needsHan: true },
      });
      for (const cm of sku.consumables ?? []) {
        await prisma.pieceMaterialItem.create({
          data: {
            bomRevisionId: rev.id,
            mfgProductId: product.id,
            pieceId: piece.id,
            materialId: cm.materialId,
            qtyPerPiece: cm.qtyPerPiece,
            includeInWeaving: false,
          },
        });
      }
      for (const r of sku.recipeOutputs ?? []) {
        await prisma.pieceMaterialItem.create({
          data: {
            bomRevisionId: rev.id,
            mfgProductId: product.id,
            pieceId: piece.id,
            materialId: r.outputId,
            qtyPerPiece: r.qtyPerPiece,
            includeInWeaving: r.includeInWeaving ?? false,
          },
        });
      }
      for (const y of sku.legacyYield ?? []) {
        await prisma.pieceMaterialYield.create({
          data: {
            bomRevisionId: rev.id,
            mfgProductId: product.id,
            pieceId: piece.id,
            materialId: y.materialId,
            piecesPerBar: y.piecesPerBar,
            qtyPerPiece: y.qtyPerPiece,
            processSteps: [ProcessStep.CAT],
          },
        });
      }
      // Bản định mức phải ACTIVE (duyệt lệnh ghim bản ACTIVE); bật SAU khi ghi dòng (bản ACTIVE bị khoá sửa).
      await prisma.bomRevision.update({
        where: { id: rev.id },
        data: { status: BomRevisionStatus.ACTIVE },
      });
      const item = await prisma.productionInvoiceItem.create({
        data: {
          productionInvoiceId: pi.id,
          mfgProductId: product.id,
          quantity: sku.qty,
          workshopId: spec.workshopId,
          prodApprovalStatus: ProdApprovalStatus.WAITING_BOSS,
          ...(spec.deliveryDeadline ? { deliveryDeadline: spec.deliveryDeadline } : {}),
        },
      });
      w.ids.items.push(item.id);
      itemIds.push(item.id);
    }
    return {
      piId: pi.id,
      code: pi.code,
      merged: spec.merged === true,
      itemIds,
      skuCodes,
      mfgProductIds: productIds,
      revisionIds,
    };
  };

  const approve: ManSepCtx['approve'] = async (l, bossId) => {
    const before = await prisma.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId: l.piId } },
      select: { id: true },
    });
    if (l.merged) {
      await pis.approveBatch(l.piId.toString(), bossId);
    } else {
      for (const id of l.itemIds) await pis.approveItem(l.piId.toString(), id.toString(), bossId);
    }
    const after = await prisma.productionOrder.findMany({
      where: { productionInvoiceItem: { productionInvoiceId: l.piId } },
      select: { id: true },
    });
    const known = new Set(before.map((o) => o.id));
    for (const o of after) if (!known.has(o.id)) w.ids.orders.push(o.id);
  };

  const mkPlanForm: ManSepCtx['mkPlanForm'] = async (o = {}) => {
    seq += 1;
    const box = o.box === undefined ? null : o.box;
    const product = await prisma.mfgProduct.create({
      data: {
        factoryCode: w.code('MSPF'),
        name: `SKU moi man sep ${seq}`,
        ...(o.loadContManual === undefined ? {} : { loadContManual: o.loadContManual }),
        ...(box
          ? { boxLengthCm: box.l, boxWidthCm: box.w, boxHeightCm: box.h, boxesPerSet: 1 }
          : {}),
      },
    });
    mfgProductIds.push(product.id);
    const now = new Date();
    const pf = await prisma.planForm.create({
      data: {
        mfgProductId: product.id,
        createdById: c.ids.khsx,
        status: o.status ?? PlanFormStatus.IN_PROGRESS,
        customerName: `Khach MS ${seq}`,
        ...(o.manhForwarded ? { manhForwardedAt: now } : {}),
        ...(o.detailForwarded ? { detailForwardedAt: now } : {}),
      },
    });
    planFormIds.push(pf.id);
    if (o.manhApproved !== false) {
      await prisma.planFormManhReview.create({
        data: { planFormId: pf.id, group: 'SAT', status: 'APPROVED', reviewedAt: now },
      });
    }
    if (o.detailApproved !== false) {
      await prisma.planFormDetailReview.create({
        data: { planFormId: pf.id, group: 'DAY_SON', status: 'APPROVED', reviewedAt: now },
      });
    }
    return {
      id: pf.id,
      mfgProductId: product.id,
      skuCode: product.factoryCode,
      skuName: product.name,
    };
  };

  const mkProduct: ManSepCtx['mkProduct'] = async () => {
    seq += 1;
    const product = await prisma.mfgProduct.create({
      data: { factoryCode: w.code('MSPR'), name: `SKU tron man sep ${seq}` },
    });
    mfgProductIds.push(product.id);
    return { id: product.id, code: product.factoryCode };
  };

  const vnDayOffset = (n: number): Date => {
    // Hôm nay theo giờ VN (UTC+7), mốc 12:00 VN của ngày đó.
    const vnNow = new Date(Date.now() + 7 * 3_600_000);
    const day = vnNow.toISOString().slice(0, 10);
    const base = new Date(`${day}T12:00:00+07:00`);
    return new Date(base.getTime() + n * 24 * 3_600_000);
  };

  // ---- dọn: chạy TRƯỚC khi ckdg xoá người dùng / thế giới -----------------------------------
  c.onCleanup(async () => {
    for (const s of solverSpies) s.mockRestore();
    // Lệnh sản xuất sinh ra khi duyệt (kể cả gọi service trực tiếp trong test): gom hết để thế giới P1 dọn.
    const madeOrders = await prisma.productionOrder.findMany({
      where: { productionInvoiceItemId: { in: w.ids.items } },
      select: { id: true },
    });
    for (const o of madeOrders) if (!w.ids.orders.includes(o.id)) w.ids.orders.push(o.id);
    const userIds = Object.values(c.ids);
    const piIds = w.ids.pis;
    const itemIdsAll = w.ids.items;
    // Lịch sử từ chối / hàng chờ tin sáng do test tạo (khoá ngoại tới người dùng: xoá trước).
    await prisma.bossRejection.deleteMany({
      where: {
        OR: [
          { rejectedById: { in: [...userIds, ...extraUserIds] } },
          { mfgProductId: { in: mfgProductIds } },
          { productionInvoiceItemIds: { hasSome: itemIdsAll } },
        ],
      },
    });
    await prisma.bossDigestItem.deleteMany({ where: { actorId: { in: userIds } } });
    if (digestDays.length > 0) {
      await prisma.bossDigestItem.deleteMany({ where: { digestKey: { in: digestDays } } });
      await prisma.bossDigestRun.deleteMany({ where: { dayKey: { in: digestDays } } });
    }
    await prisma.notification.deleteMany({
      where: {
        OR: [
          {
            type: 'MORNING_BOSS_DIGEST',
            dedupeKey: {
              in: digestDays.flatMap((d) => userIds.map((u) => `MORNING_BOSS_DIGEST:${d}:${u}`)),
            },
          },
          { entityType: 'PLAN_FORM', entityId: { in: planFormIds.map(String) } },
        ],
      },
    });
    // Lịch sử SKU (nhật ký) + phiếu kế hoạch do test dựng.
    await prisma.auditLog.deleteMany({
      where: {
        OR: [
          { tableName: 'SkuHistory', recordId: { in: planFormIds.map(String) } },
          { tableName: 'ProductionInvoiceItem', recordId: { in: itemIdsAll.map(String) } },
        ],
      },
    });
    await prisma.planFormManhReview.deleteMany({ where: { planFormId: { in: planFormIds } } });
    await prisma.planFormDetailReview.deleteMany({ where: { planFormId: { in: planFormIds } } });
    await prisma.planForm.deleteMany({ where: { id: { in: planFormIds } } });
    // Bản định mức ACTIVE bị khoá xoá dòng con: trả về DRAFT trước khi thế giới P1 dọn mảnh / định mức.
    await prisma.bomRevision.updateMany({
      where: { id: { in: myRevisionIds } },
      data: { status: BomRevisionStatus.DRAFT },
    });
    // Dòng mua / giữ chỗ / thông báo gắn lệnh: dùng việc dọn của LoiC nhưng KHÔNG dọn thế giới (còn người dùng gắn xưởng).
    const realCleanup = w.cleanup.bind(w);
    w.cleanup = () => Promise.resolve();
    try {
      await L.cleanup();
    } finally {
      w.cleanup = realCleanup;
    }
    void piIds;
  });
  // Mã hàng của test xoá SAU thế giới (dòng lệnh / bản định mức tham chiếu mã hàng).
  const realWorldCleanup = w.cleanup.bind(w);
  w.cleanup = async () => {
    await realWorldCleanup();
    await prisma.mfgProduct.deleteMany({ where: { id: { in: mfgProductIds } } });
    if (createdConfig) await prisma.systemConfig.deleteMany({ where: { id: 1 } });
  };

  void randomUUID;
  return {
    c,
    L,
    pis,
    skus,
    mkLenh,
    approve,
    mkMaterial,
    mkPlanForm,
    mkProduct,
    vnDayOffset,
    trackBossDigestDay: (d) => digestDays.push(d),
    cleanup: () => c.cleanup(),
  };
}
