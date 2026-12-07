import {
  BomRevisionStatus,
  MaterialYieldRecipe,
  ProcessStep,
  ProdItemStageType,
  PurchaseProposalStatus,
  StockLedgerRefType,
} from '../../src/generated/prisma/client';
import { PurchaseProposalsService } from '../../src/modules/purchase-proposals/purchase-proposals.service';
import { PurchaseReceiptsService } from '../../src/modules/purchase-proposals/purchase-receipts.service';
import { P1Harness, P1World, WorkshopRef } from './p1-kcs.fixture';

/**
 * Công cụ dựng dữ liệu chung cho các test tích hợp lỗi C phần 1 (tồn chung chốt / pat, 07/12/2026).
 * Mỗi test dựng công thức + vật tư + lệnh RIÊNG (hậu tố riêng) nên không lẫn số của nhau dù dùng chung 2 xưởng X, Y.
 * Dữ liệu ghi bằng Prisma (không gọi hàm mới của lỗi C); tự dọn ở `cleanup()`.
 */

export const URL_IMG = 'https://res.cloudinary.com/demo/image/upload/phieu.jpg';

/** Ngày VN 'YYYY-MM-DD' -> mốc giữa trưa giờ VN (tránh lệch ngày khi đổi múi giờ). */
export const vnNoon = (day: string): Date => new Date(`${day}T12:00:00+07:00`);

export interface RecipeRef {
  recipeId: bigint;
  inputId: bigint;
  outputId: bigint;
  outputCode: string;
  outputName: string;
  inputCode: string;
  inputName: string;
}

export interface LenhRef {
  piId: bigint;
  code: string;
  itemIds: bigint[];
  orderIds: bigint[];
  pieceId: bigint;
  bomRevisionId: bigint;
}

export interface MkRecipeOpts {
  /** Số vật tư ra / 1 đơn vị vật tư vào. */
  ppb: number;
  outUnit?: string;
  inUnit?: string;
  /** Dùng lại vật tư vào có sẵn (2 công thức cùng la tấm). */
  inputId?: bigint;
  /** Giờ bật tồn chung (ghi thẳng cột); bỏ trống = công thức theo lệnh. */
  since?: Date | null;
  /** Vật tư vào thuộc nhóm "Sắt" (STEEL_BAR) - cần cho dòng phiếu xuất Dùng chung. */
  steelGroupId?: bigint;
  /** Ô "% hao hụt khi mua" của vật tư vào (10b: không ảnh hưởng số tồn chung). */
  inputWastePct?: number;
  /** Ô "làm tròn lên" của vật tư vào. */
  inputRoundUp?: boolean;
  /** Kho mặc định của vật tư (mặc định kho Phôi xưởng X). */
  warehouseId?: bigint;
  processSteps?: ProcessStep[];
}

export interface MkLenhOpts {
  /** Dòng định mức chốt / pat trên mảnh. */
  recipes: { outputId: bigint; qtyPerPiece: number; includeInWeaving?: boolean }[];
  /** Số lượng từng SKU của lệnh (mặc định 1 SKU). */
  qtys?: number[];
  qty?: number;
  workshopId?: bigint | null;
  needsHan?: boolean;
  needsSon?: boolean;
  phoiStart?: Date;
  frameHan?: Date;
  /** Hạn vật tư (materialDeadline + finishedMaterialDeadline) của mọi SKU. */
  materialDeadline?: Date;
  /** Pat kiểu (i): PieceMaterialYield trên mảnh (la tấm, mua + giữ theo lệnh). */
  legacyYield?: { materialId: bigint; piecesPerBar: number; qtyPerPiece: number }[];
  /** Mặc định true: Giám đốc đã duyệt. */
  approved?: boolean;
}

export class LoiC {
  readonly wsX: WorkshopRef;
  wsY!: WorkshopRef;
  private pieceSeq = 5000 + Math.floor(Math.random() * 1000);
  private revSeq = 20_000 + Math.floor(Math.random() * 1000);
  private seq = 0;
  private readonly createdMaterialGroupIds: bigint[] = [];
  readonly recipes: bigint[] = [];

  constructor(
    readonly h: P1Harness,
    readonly w: P1World,
    readonly tag: string,
  ) {
    this.wsX = w.ws;
  }

  async init(): Promise<void> {
    this.wsY = await this.w.makeWorkshop('Y');
  }

  get proposals(): PurchaseProposalsService {
    return this.h.moduleRef.get(PurchaseProposalsService, { strict: false });
  }

  get receipts(): PurchaseReceiptsService {
    return this.h.moduleRef.get(PurchaseReceiptsService, { strict: false });
  }

  /** Nhóm vật tư "Sắt" hệ thống (STEEL_BAR); chưa có trong DB test thì tạo (và dọn). */
  async steelGroupId(): Promise<bigint> {
    const p = this.h.prisma;
    const found = await p.materialGroup.findUnique({ where: { systemKey: 'STEEL_BAR' } });
    if (found) return found.id;
    const created = await p.materialGroup.create({
      data: {
        name: this.w.code('NHOM-SAT-LC'),
        systemKey: 'STEEL_BAR',
        codePrefix: this.w.code('SX'),
      },
    });
    this.createdMaterialGroupIds.push(created.id);
    return created.id;
  }

  async mkMaterial(
    t: string,
    unit: string,
    extra: {
      warehouseId?: bigint;
      steelGroupId?: bigint;
      wastePct?: number;
      roundUp?: boolean;
    } = {},
  ) {
    const m = await this.h.prisma.material.create({
      data: {
        code: this.w.code(`LC-${t}`),
        name: `LC ${t} ${this.tag}`,
        unit,
        warehouseId: extra.warehouseId ?? this.wsX.phoiWhId,
        ...(extra.steelGroupId ? { materialGroupId: extra.steelGroupId } : {}),
        ...(extra.wastePct !== undefined ? { purchaseWastePercentage: extra.wastePct } : {}),
        ...(extra.roundUp !== undefined ? { purchaseRoundUp: extra.roundUp } : {}),
      },
    });
    this.w.ids.materials.push(m.id);
    return m;
  }

  /** Công thức "vật tư vào -> vật tư ra". Mặc định ĐÃ BẬT tồn chung từ 1 giờ trong quá khứ. */
  async mkRecipe(t: string, o: MkRecipeOpts): Promise<RecipeRef> {
    const input = o.inputId
      ? await this.h.prisma.material.findUniqueOrThrow({ where: { id: o.inputId } })
      : await this.mkMaterial(`${t}-VAO`, o.inUnit ?? 'kg', {
          warehouseId: o.warehouseId,
          steelGroupId: o.steelGroupId,
          wastePct: o.inputWastePct,
          roundUp: o.inputRoundUp,
        });
    const output = await this.mkMaterial(`${t}-RA`, o.outUnit ?? 'kg', {
      warehouseId: o.warehouseId,
    });
    const since = o.since === undefined ? new Date(Date.now() - 3_600_000) : o.since;
    const r: MaterialYieldRecipe = await this.h.prisma.materialYieldRecipe.create({
      data: {
        outputMaterialId: output.id,
        inputMaterialId: input.id,
        piecesPerBar: o.ppb,
        processSteps: o.processSteps ?? [ProcessStep.CAT],
        sharedPoolSince: since,
      },
    });
    this.w.ids.recipes.push(r.id);
    this.recipes.push(r.id);
    return {
      recipeId: r.id,
      inputId: input.id,
      outputId: output.id,
      outputCode: output.code,
      outputName: output.name,
      inputCode: input.code,
      inputName: input.name,
    };
  }

  async mkPiece(flags: { needsHan: boolean; needsSon: boolean }): Promise<bigint> {
    this.pieceSeq += 1;
    const pc = await this.h.prisma.piece.create({
      data: {
        mfgProductId: this.w.mfgProductId,
        code: this.w.code('LC-MANH'),
        groupNumber: 7,
        pieceNumber: this.pieceSeq,
        name: `Manh LC ${this.pieceSeq}`,
      },
    });
    this.w.ids.pieces.push(pc.id);
    void flags;
    return pc.id;
  }

  /** PI + SKU đã duyệt + lệnh SX (ACTIVE) + định mức chốt / pat trên 1 mảnh (qua Hàn mặc định). */
  async mkLenh(o: MkLenhOpts): Promise<LenhRef> {
    const p = this.h.prisma;
    const needsHan = o.needsHan ?? true;
    const needsSon = o.needsSon ?? false;
    const qtys = o.qtys ?? [o.qty ?? 10];
    this.revSeq += 1;
    const rev = await p.bomRevision.create({
      data: {
        mfgProductId: this.w.mfgProductId,
        revNo: this.revSeq,
        status: BomRevisionStatus.DRAFT,
      },
    });
    this.w.extraBomRevisionIds.push(rev.id);
    const pieceId = await this.mkPiece({ needsHan, needsSon });
    await p.bomPiece.create({
      data: { bomRevisionId: rev.id, pieceId, qtyPerUnit: 1, needsHan, needsSon },
    });
    for (const r of o.recipes) {
      await p.pieceMaterialItem.create({
        data: {
          bomRevisionId: rev.id,
          mfgProductId: this.w.mfgProductId,
          pieceId,
          materialId: r.outputId,
          qtyPerPiece: r.qtyPerPiece,
          includeInWeaving: r.includeInWeaving ?? false,
        },
      });
    }
    for (const y of o.legacyYield ?? []) {
      await p.pieceMaterialYield.create({
        data: {
          bomRevisionId: rev.id,
          mfgProductId: this.w.mfgProductId,
          pieceId,
          materialId: y.materialId,
          piecesPerBar: y.piecesPerBar,
          qtyPerPiece: y.qtyPerPiece,
          processSteps: [ProcessStep.CAT],
        },
      });
    }
    const world = await this.w.newInvoice({
      quantities: qtys,
      workshopId: o.workshopId === undefined ? this.wsX.id : o.workshopId,
      bomRevisionIds: qtys.map(() => rev.id),
    });
    for (const itemId of world.itemIds) {
      await p.productionInvoiceItem.update({
        where: { id: itemId },
        data: {
          prodApprovalStatus: o.approved === false ? 'WAITING_BOSS' : 'APPROVED',
          ...(o.materialDeadline
            ? {
                materialDeadline: o.materialDeadline,
                finishedMaterialDeadline: o.materialDeadline,
              }
            : {}),
        },
      });
      if (o.phoiStart) {
        await p.productionInvoiceItemStage.create({
          data: {
            productionInvoiceItemId: itemId,
            stageType: ProdItemStageType.PHOI_START,
            deadline: o.phoiStart,
          },
        });
      }
      if (o.frameHan) {
        await p.productionInvoiceItemStage.create({
          data: {
            productionInvoiceItemId: itemId,
            stageType: ProdItemStageType.FRAME_HAN,
            deadline: o.frameHan,
          },
        });
      }
    }
    return {
      piId: world.piId,
      code: world.code,
      itemIds: world.itemIds,
      orderIds: world.orderIds,
      pieceId,
      bomRevisionId: rev.id,
    };
  }

  /** Đặt tồn (cộng) cho vật tư ở kho; số âm thì ghi bút toán xuất ra kho ảo PRODUCTION (tồn âm). */
  async stock(materialId: bigint, warehouseId: bigint, qty: number): Promise<void> {
    if (qty === 0) return;
    this.seq += 1;
    const key = `${this.tag}-lc-stock-${this.seq}`;
    if (qty > 0) {
      await this.h.ledger.postEntry({
        fromWarehouseId: this.w.supplierWhId,
        toWarehouseId: warehouseId,
        materialId,
        qty,
        refType: StockLedgerRefType.OPENING_BALANCE,
        refId: key,
        idempotencyKey: key,
      });
    } else {
      await this.h.ledger.postEntry({
        fromWarehouseId: warehouseId,
        toWarehouseId: this.w.productionWhId,
        materialId,
        qty: -qty,
        refType: StockLedgerRefType.SHARED_POOL_CONSUME,
        refId: key,
        idempotencyKey: key,
      });
    }
  }

  async onHand(materialId: bigint, warehouseId: bigint): Promise<number> {
    const rows = await this.h.prisma.stockQuant.findMany({ where: { materialId, warehouseId } });
    return rows.reduce((s, r) => s + r.qty.toNumber(), 0);
  }

  /** Mọi dòng mua của vật tư (kèm PI của đề xuất). */
  async itemsOf(materialId: bigint) {
    return this.h.prisma.purchaseProposalItem.findMany({
      where: { materialId },
      include: { proposal: { select: { productionInvoiceId: true } } },
      orderBy: { id: 'asc' },
    });
  }

  /** Dòng tồn chung (sharedPool = true) của vật tư. */
  async sharedLines(materialId: bigint) {
    return (await this.itemsOf(materialId)).filter((i) => i.sharedPool);
  }

  /** Tổng số cần mua của các dòng tồn chung CHƯA ký. */
  async openSharedTotal(materialId: bigint): Promise<number> {
    return (await this.sharedLines(materialId))
      .filter((i) => i.status === PurchaseProposalStatus.NEW)
      .reduce((s, i) => s + i.buyQty.toNumber(), 0);
  }

  /** Giữ chỗ còn hiệu lực của vật tư (tồn chung không được sinh giữ chỗ nào). */
  async activeReservations(materialId: bigint): Promise<number> {
    return this.h.prisma.stockReservation.count({ where: { materialId, status: 'ACTIVE' } });
  }

  /** Giám đốc ký các dòng NEW của vật tư (-> PURCHASING). */
  async signAll(materialId: bigint) {
    const items = (await this.itemsOf(materialId)).filter(
      (i) => i.status === PurchaseProposalStatus.NEW,
    );
    expect(items.length).toBeGreaterThan(0);
    await this.proposals.bossApprove(
      items[0].proposalId.toString(),
      this.w.admin,
      [],
      { approvalFileUrl: URL_IMG },
      items.map((i) => i.id),
    );
    return items;
  }

  /** Nhận hàng qua phiếu nhập thật. */
  async receive(itemId: bigint, qty: number): Promise<void> {
    const slip = await this.receipts.reserveSlipCode(this.w.admin);
    this.seq += 1;
    await this.receipts.receive(
      {
        slipCode: slip.code,
        itemIds: [itemId.toString()],
        unitRateQty: qty,
        deliveredQty: qty,
        supplierSlipUrls: [URL_IMG],
        receiptSlipUrls: [URL_IMG],
      },
      this.w.admin,
      `${this.tag}-lc-rcv-${this.seq}`,
      null,
    );
  }

  /** Dọn mọi thứ do test dựng (trước khi gọi `w.cleanup()`), rồi dọn thế giới P1. */
  async cleanup(): Promise<void> {
    const p = this.h.prisma;
    const { pis, materials, users, items } = this.w.ids;
    const ppRows = await p.purchaseProposal.findMany({
      where: { productionInvoiceId: { in: pis } },
      select: { id: true },
    });
    const ppIds = ppRows.map((r) => r.id);
    await p.notification.deleteMany({
      where: {
        OR: [
          { entityType: 'PRODUCTION_INVOICE', entityId: { in: pis.map(String) } },
          { entityType: 'PURCHASE_PROPOSAL', entityId: { in: ppIds.map(String) } },
          { recipients: { some: { userId: { in: users } } } },
        ],
      },
    });
    await p.purchaseReceiptLog.deleteMany({ where: { item: { proposalId: { in: ppIds } } } });
    await p.purchaseReceipt.deleteMany({ where: { materialId: { in: materials } } });
    await p.reservedSlipCode.deleteMany({ where: { createdById: { in: users } } });
    await p.purchaseProposalItem.deleteMany({ where: { proposalId: { in: ppIds } } });
    await p.purchaseProposal.deleteMany({ where: { id: { in: ppIds } } });
    await p.stockReservation.deleteMany({ where: { materialId: { in: materials } } });
    // Đề nghị huỷ lệnh (ca huỷ cả lệnh) + phiếu trả sắt / hàng huỷ gắn đề nghị
    const cancelReqs = await p.productionOrderCancelRequest.findMany({
      where: { productionOrder: { productionInvoiceItem: { productionInvoiceId: { in: pis } } } },
      select: { id: true },
    });
    const cancelIds = cancelReqs.map((r) => r.id);
    await p.steelReturn.deleteMany({ where: { cancelRequestId: { in: cancelIds } } });
    await p.productionOrderCancelRequest.deleteMany({ where: { id: { in: cancelIds } } });
    // Phiếu xuất (dòng Dùng chung không gắn PI nên w.cleanup() không dọn)
    const slipIds = (
      await p.issueSlipLine.findMany({
        where: { materialId: { in: materials } },
        select: { slipId: true },
      })
    ).map((l) => l.slipId);
    await p.issueSlipLine.deleteMany({ where: { slipId: { in: slipIds } } });
    await p.issueSlip.deleteMany({ where: { id: { in: slipIds } } });
    // Đợt báo cắt tồn chung (PI null) - w.cleanup() chỉ dọn theo PI
    const recipeIn = { in: this.recipes };
    await p.qcReview.deleteMany({ where: { materialYieldStepBundle: { recipeId: recipeIn } } });
    await p.materialYieldStepBatch.deleteMany({ where: { recipeId: recipeIn } });
    await p.materialYieldStepBundle.deleteMany({ where: { recipeId: recipeIn } });
    await p.productionInvoiceItemStage.deleteMany({
      where: { productionInvoiceItemId: { in: items } },
    });
    await this.w.cleanup();
    if (this.createdMaterialGroupIds.length > 0) {
      await p.materialGroup.deleteMany({ where: { id: { in: this.createdMaterialGroupIds } } });
    }
  }
}
