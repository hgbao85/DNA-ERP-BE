/**
 * Dựng dữ liệu ERP đưa vào hàm kiểm bảng cắt. `preview` và lúc lưu dùng chung: lúc lưu truyền transaction đã khoá.
 */
import { Inject, Injectable } from '@nestjs/common';
import {
  CuttingProposalStatus,
  PurchaseProposalStatus,
  ReservationStatus,
  SolverMachine,
  StockReservationRefType,
} from '../../../generated/prisma/client';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../../prisma/prisma.service';
import { SOFTWARE_STEEL_WHERE } from '../../../common/utils/software-steel.util';
import { WorkshopWarehouseResolver } from '../../stock/workshop-warehouse.util';
import { CuttingProposalsService } from '../cutting-proposals.service';
import { loadAvailableStockLengths } from '../steel-stock-lengths.util';
import { parseBundleFactorsBySpec, parseMachineByWorkshop } from '../steel-spec-key.util';
import { StockCell, stockFreeOfSpec } from './cut-import-response.util';
import {
  CUT_STOCK_LENGTH_MAX_MM,
  CutCheckContext,
  CutDemandRow,
  CutSteel,
} from './cut-import.types';

const SYSTEM_CONFIG_ID = 1;

export interface ImportWorkshop {
  id: bigint;
  code: string | null;
  name: string;
}

export interface ImportEntry {
  code: string;
  bomRevisionId: bigint;
  quantity: number;
}

export interface ImportContextInput {
  entries: ImportEntry[];
  workshop: ImportWorkshop;
  /** Lệnh đã có (nhập lại); null = SKU chưa lên lệnh. */
  piId: bigint | null;
  anchor?: { productionOrderId: bigint | null; productionInvoiceId: bigint | null };
  /** Dòng SKU chưa lên lệnh đang chọn (để nhắc đã có bảng khác chờ). */
  itemIds: bigint[];
}

export interface ImportContext {
  context: CutCheckContext;
  segmentSpecLookup: Map<string, bigint>;
  segmentNames: Map<string, string[]>;
  standardLengths: number[];
  stockCells: StockCell[];
  stockWarehouseId: bigint | null;
}

const numberList = (raw: unknown): number[] =>
  Array.isArray(raw) ? raw.filter((v): v is number => typeof v === 'number' && v > 0) : [];

export function hasLaser(machineByWorkshop: unknown, workshopCode: string | null): boolean {
  if (!workshopCode) return true;
  return parseMachineByWorkshop(machineByWorkshop)[workshopCode] !== SolverMachine.tu_dong;
}

@Injectable()
export class CutImportContextService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly proposals: CuttingProposalsService,
  ) {}

  /** Sắt phần mềm đang dùng, kèm các loại định mức đang trỏ tới (để gọi được tên). */
  async loadSteels(
    extraIds: bigint[],
    db: PrismaServiceType | PrismaTx = this.prisma,
  ): Promise<CutSteel[]> {
    const rows = await db.material.findMany({
      where: {
        OR: [
          { ...SOFTWARE_STEEL_WHERE, deletedAt: null, isActive: true },
          { id: { in: extraIds } },
        ],
      },
      select: { id: true, name: true, spec: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((m) => ({ materialId: m.id.toString(), name: m.name, spec: m.spec }));
  }

  async build(
    input: ImportContextInput,
    db: PrismaServiceType | PrismaTx = this.prisma,
  ): Promise<ImportContext> {
    const { entries, workshop, piId, anchor, itemIds } = input;
    const { bomRows, segmentSpecLookup, segmentNames } = await this.proposals.aggregateDemand(
      entries,
      db,
    );
    const materialIds = [...new Set(bomRows.map((r) => r.material))].map((id) => BigInt(id));
    const config = await db.systemConfig.findUniqueOrThrow({ where: { id: SYSTEM_CONFIG_ID } });
    const steels = await this.loadSteels(materialIds, db);

    const specIds = [...new Set([...segmentSpecLookup.values()].map(String))].map((id) =>
      BigInt(id),
    );
    const stock = await this.proposals.loadSegmentStockAvailability(
      { piId, workshopId: piId == null ? workshop.id : null, entries, specIds, anchor },
      db,
    );
    const stockCells = stock?.cells ?? [];

    const demand: CutDemandRow[] = [];
    for (const row of bomRows) {
      const need = row.qty_per_part;
      const key = `${row.material}:${row.cut_length}`;
      const specId = segmentSpecLookup.get(key)?.toString();
      if (need <= 0 || !specId) continue;
      demand.push({
        materialId: row.material,
        cutLengthMm: row.cut_length,
        segmentSpecId: specId,
        names: segmentNames.get(key) ?? [],
        need,
        stockFree: stockFreeOfSpec(stockCells, specId),
      });
    }

    const standardLengths = numberList(config.solverStockLengths);
    const context: CutCheckContext = {
      steels,
      demand,
      standardLengthsByMaterial: {},
      defaultStandardLengths: standardLengths,
      oddBars: await this.loadOddBars(materialIds, workshop.id, anchor, piId, db),
      boughtBars: piId == null ? [] : await this.loadBoughtBars(piId, materialIds, db),
      bundleFactorsBySpec: parseBundleFactorsBySpec(config.solverBundleFactorsBySpec),
      defaultBundleFactors: numberList(config.solverBundleFactors),
      workshop: {
        name: workshop.name,
        hasLaser: hasLaser(config.solverMachineByWorkshop, workshop.code),
      },
      draftSkuCodes: await this.draftSkuCodes(itemIds, db),
    };
    return {
      context,
      segmentSpecLookup,
      segmentNames,
      standardLengths,
      stockCells,
      stockWarehouseId: stock?.warehouseId ?? null,
    };
  }

  /** Cây dùng được ở kho Phôi của xưởng cấp: chưa ai giữ, đang giữ cho bảng sẽ bị thay, hoặc lệnh này đã mua về. */
  private async loadOddBars(
    materialIds: bigint[],
    workshopId: bigint,
    anchor: ImportContextInput['anchor'],
    productionInvoiceId: bigint | null,
    db: PrismaServiceType | PrismaTx,
  ): Promise<CutCheckContext['oddBars']> {
    const replaced = anchor
      ? await db.cuttingProposal.findMany({
          where: {
            ...(anchor.productionOrderId != null
              ? { productionOrderId: anchor.productionOrderId }
              : { productionInvoiceId: anchor.productionInvoiceId }),
            status: { in: [CuttingProposalStatus.DRAFT, CuttingProposalStatus.APPROVED] },
          },
          select: { id: true },
        })
      : [];
    const reader = db as PrismaServiceType;
    const supplyWorkshopId = await new WorkshopWarehouseResolver(reader).supplyWorkshopIdOf(
      workshopId,
    );
    const stock = await loadAvailableStockLengths(
      reader,
      materialIds,
      { minMm: 1, maxMm: CUT_STOCK_LENGTH_MAX_MM, standardLengths: [] },
      supplyWorkshopId,
      {
        excludeCuttingProposalIds: replaced.map((p) => p.id),
        ownProductionInvoiceId: productionInvoiceId,
      },
    );
    return [...stock].flatMap(([materialId, lengths]) =>
      lengths.map((l) => ({ materialId, stockLengthMm: l.length, free: l.count })),
    );
  }

  /** Cây lệnh đã mua theo từng dài: phần cần của dòng đã ký chưa về, cộng hàng đã về đang giữ cho lệnh. */
  private async loadBoughtBars(
    productionInvoiceId: bigint,
    materialIds: bigint[],
    db: PrismaServiceType | PrismaTx,
  ): Promise<CutCheckContext['boughtBars']> {
    const steel = { materialId: { in: materialIds }, stockLengthMm: { gt: 0 } };
    const [signed, held] = await Promise.all([
      db.purchaseProposalItem.findMany({
        where: {
          ...steel,
          status: PurchaseProposalStatus.PURCHASING,
          proposal: { productionInvoiceId },
          sharedPool: false,
        },
        select: { materialId: true, stockLengthMm: true, buyQty: true, receivedQty: true },
      }),
      db.stockReservation.findMany({
        where: {
          ...steel,
          productionInvoiceId,
          refType: StockReservationRefType.PRODUCTION_INVOICE,
          status: ReservationStatus.ACTIVE,
        },
        select: { materialId: true, stockLengthMm: true, quantity: true, consumedQty: true },
      }),
    ]);
    const bought = new Map<string, CutCheckContext['boughtBars'][number]>();
    const add = (row: { materialId: bigint; stockLengthMm: number | null }, bars: number) => {
      if (bars <= 0) return;
      const materialId = row.materialId.toString();
      const stockLengthMm = row.stockLengthMm!;
      const key = `${materialId}|${stockLengthMm}`;
      bought.set(key, { materialId, stockLengthMm, bars: (bought.get(key)?.bars ?? 0) + bars });
    };
    for (const l of signed) add(l, l.buyQty.toNumber() - l.receivedQty.toNumber());
    for (const h of held) add(h, h.quantity.toNumber() - h.consumedQty.toNumber());
    return [...bought.values()];
  }

  private async draftSkuCodes(
    itemIds: bigint[],
    db: PrismaServiceType | PrismaTx,
  ): Promise<string[]> {
    if (itemIds.length === 0) return [];
    const rows = await db.cuttingProposalItem.findMany({
      where: {
        productionInvoiceItemId: { in: itemIds },
        cuttingProposal: {
          status: CuttingProposalStatus.DRAFT,
          productionOrderId: null,
          productionInvoiceId: null,
        },
      },
      select: {
        productionInvoiceItem: { select: { mfgProduct: { select: { factoryCode: true } } } },
      },
    });
    return [...new Set(rows.map((r) => r.productionInvoiceItem.mfgProduct.factoryCode))];
  }
}
