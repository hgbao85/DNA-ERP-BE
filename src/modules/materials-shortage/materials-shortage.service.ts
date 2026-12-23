import { Inject, Injectable, Optional } from '@nestjs/common';
import { NOT_CANCELLED_ITEM } from '../../common/utils/cancelled-order.util';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { DEFAULT_COUNTABLE_UNITS, materialRoundsUp } from '../../common/utils/countable-unit.util';
import { vnDayKey } from '../../common/utils/floor-stats.util';
import { purchaseDeadlineOf, purchaseGroupOf } from '../../common/utils/frame-deadline.util';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import { purchaseLineMatcher } from '../../common/utils/purchase-line-sku.util';
import { addDays } from '../../common/utils/timeline-suggest.util';
import {
  ProdItemStageType,
  ProductionInvoiceStatus,
  ProductionOrderFloorStage,
  PurchaseProposalStatus,
  ReservationStatus,
} from '../../generated/prisma/client';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import {
  loadSharedPoolDemand,
  loadSharedPoolRecipes,
  sharedPoolWarehouseId,
  type SharedPoolDemandRow,
  type SharedPoolRecipe,
} from '../material-yield-recipes/shared-pool-demand.util';
import { SHARED_POOL_WASTE } from '../material-yield-recipes/shared-pool.util';
import { effectiveOrderQty } from '../purchase-proposals/purchase-order-qty.util';
import { DEFAULT_HORIZON_DAYS } from './dto/materials-shortage-query.dto';
import type { MaterialsShortageResponse, MaterialsShortageRow } from './materials-shortage.types';
import {
  computeShortage,
  round4,
  type ShortageDemand,
  type ShortageSupply,
} from './materials-shortage.util';

type NumLike = number | { toNumber(): number };
const num = (v: NumLike | null | undefined): number =>
  v == null ? 0 : typeof v === 'number' ? v : v.toNumber();

/** Dòng mua chưa về xong: NEW / QUOTING / SUBMITTED (chưa đặt) + PURCHASING (đã đặt, chờ hàng) - như "Vật tư cần về". */
const OPEN_STATUSES = [
  PurchaseProposalStatus.NEW,
  PurchaseProposalStatus.QUOTING,
  PurchaseProposalStatus.SUBMITTED,
  PurchaseProposalStatus.PURCHASING,
] as const;

interface MaterialInfo {
  code: string;
  name: string;
  unit: string;
  purchaseRoundUp: boolean | null;
  detailKind: Parameters<typeof purchaseGroupOf>[0];
  groupName: string | null;
}

/** Nhu cầu của 1 (PI, khoá vật tư) trước khi gán ngày. */
interface PiKeyAgg {
  piId: string;
  materialId: string;
  stockLengthMm: number;
  spec: string;
  reservedQty: number;
  openQty: number;
  orderedQty: number;
  notOrderedQty: number;
  /** Xưởng suy ra từ kho của giữ chỗ / kho nhận của dòng mua (để gộp vào dòng tồn chung của đúng xưởng, AC24). */
  workshopIds: Set<string>;
}

/**
 * Dòng tồn chung của vật tư VÀO (sắt phi / la tấm) ở 1 xưởng: gộp phần chốt / pat chưa phủ (đổi ra nguyên liệu × 1,01), nhu cầu
 * theo lệnh cũ của nguyên liệu đó ở xưởng, tồn kho xưởng, hàng đặt về của dòng mua tồn chung (spec 6.8 tầng 2).
 */
interface PoolBucket {
  workshopId: string;
  workshopName: string;
  inputMaterialId: string;
  onHand: number;
  demands: ShortageDemand[];
  supplies: ShortageSupply[];
  incOrdered: number;
  incNotOrdered: number;
  warehouseId: bigint;
}

const keyOf = (materialId: string, stockLengthMm: number, spec: string) =>
  `${materialId}|${stockLengthMm}|${spec}`;

/**
 * Cảnh báo thiếu vật tư cho cả xưởng theo ngày (demo, CHỈ ĐỌC - không ghi, không thông báo).
 * Nhu cầu của 1 lệnh với 1 khoá vật tư (vật tư × chiều dài cây × quy cách) = giữ chỗ ACTIVE còn lại + phần mua còn thiếu của dòng
 * mua còn mở (số chốt mua − đã nhận). Cung = tồn mọi kho thật + hàng ĐÃ ĐẶT (PURCHASING) về đúng hạn nhập kho (ngày cần của chính
 * dòng đó); đã đặt mà tới hạn (hôm nay hoặc đã qua) chưa nhập thì không tính là sẽ về (`overdueOrdered`).
 * Phần luỹ kế / gán thiếu là hàm thuần ở materials-shortage.util.ts.
 */
@Injectable()
export class MaterialsShortageService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    // @Optional để test tự dựng provider khỏi khai báo; module là @Global nên app thật luôn có.
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  private async countableList(): Promise<readonly string[]> {
    return this.countableUnits ? await this.countableUnits.list() : DEFAULT_COUNTABLE_UNITS;
  }

  async get(
    horizonDays: number = DEFAULT_HORIZON_DAYS,
    now: Date = new Date(),
  ): Promise<MaterialsShortageResponse> {
    const today = vnDayKey(now);
    const horizonEnd = addDays(today, horizonDays);
    const countableList = await this.countableList();

    // Tồn chung (lỗi C): công thức đã bật + nhu cầu còn lại theo lệnh. Không có công thức đã bật thì đường cũ không đổi.
    const poolRecipes = await loadSharedPoolRecipes(this.prisma);
    const poolDemand = poolRecipes.length > 0 ? await loadSharedPoolDemand(this.prisma) : [];

    const [allLines, reservations] = await Promise.all([
      this.prisma.purchaseProposalItem.findMany({
        where: {
          status: { in: [...OPEN_STATUSES] },
          proposal: { productionInvoiceId: { not: null } },
        },
        select: {
          materialId: true,
          buyQty: true,
          orderQty: true,
          receivedQty: true,
          status: true,
          stockLengthMm: true,
          spec: true,
          sharedPool: true,
          receiveWarehouseCode: true,
          proposal: { select: { productionInvoiceId: true } },
          material: { select: MATERIAL_SELECT },
        },
        orderBy: { id: 'asc' },
      }),
      this.prisma.stockReservation.findMany({
        where: {
          status: ReservationStatus.ACTIVE,
          productionInvoiceId: { not: null },
          warehouse: { isVirtual: false },
        },
        select: {
          materialId: true,
          quantity: true,
          consumedQty: true,
          stockLengthMm: true,
          spec: true,
          productionInvoiceId: true,
          warehouse: { select: { workshopId: true } },
          material: { select: MATERIAL_SELECT },
        },
        orderBy: { id: 'asc' },
      }),
    ]);
    // R4: dòng mua tồn chung KHÔNG là nhu cầu của lệnh chứa nó - tách riêng, chỉ làm "hàng đang về" của dòng tồn chung.
    const lines = allLines.filter((l) => !l.sharedPool);
    const poolLines = allLines.filter((l) => l.sharedPool);

    // Kho nhận → xưởng (chỉ để biết dòng mua / giữ chỗ của vật tư vào thuộc xưởng nào).
    const receiveCodes = [
      ...new Set(allLines.flatMap((l) => (l.receiveWarehouseCode ? [l.receiveWarehouseCode] : []))),
    ];
    const warehouseByCode = new Map<string, { id: bigint; workshopId: bigint | null }>();
    if (receiveCodes.length > 0) {
      const whs = await this.prisma.warehouse.findMany({
        where: { code: { in: receiveCodes } },
        select: { id: true, code: true, workshopId: true },
      });
      for (const w of whs) warehouseByCode.set(w.code, { id: w.id, workshopId: w.workshopId });
    }

    // 1. Gộp theo (PI, khoá vật tư).
    const infoByMaterial = new Map<string, MaterialInfo>();
    const aggs = new Map<string, PiKeyAgg>();
    const aggOf = (piId: string, materialId: string, len: number, spec: string) => {
      const k = `${piId}#${keyOf(materialId, len, spec)}`;
      let a = aggs.get(k);
      if (!a) {
        a = {
          piId,
          materialId,
          stockLengthMm: len,
          spec,
          reservedQty: 0,
          openQty: 0,
          orderedQty: 0,
          notOrderedQty: 0,
          workshopIds: new Set<string>(),
        };
        aggs.set(k, a);
      }
      return a;
    };
    const rememberMaterial = (id: string, m: RawMaterial) => {
      if (!infoByMaterial.has(id)) {
        infoByMaterial.set(id, {
          code: m.code,
          name: m.name,
          unit: m.unit,
          purchaseRoundUp: m.purchaseRoundUp ?? null,
          detailKind: m.detailKind,
          groupName: m.materialGroup?.name ?? null,
        });
      }
    };

    for (const l of lines) {
      const remaining = round4(
        effectiveOrderQty(num(l.buyQty), l.orderQty == null ? null : num(l.orderQty)) -
          num(l.receivedQty),
      );
      if (remaining <= 0) continue;
      const materialId = String(l.materialId);
      rememberMaterial(materialId, l.material);
      const a = aggOf(
        String(l.proposal.productionInvoiceId),
        materialId,
        l.stockLengthMm ?? 0,
        l.spec ?? '',
      );
      a.openQty += remaining;
      if (l.status === PurchaseProposalStatus.PURCHASING) a.orderedQty += remaining;
      else a.notOrderedQty += remaining;
      const ws = l.receiveWarehouseCode
        ? warehouseByCode.get(l.receiveWarehouseCode)?.workshopId
        : l.material.warehouse?.workshopId;
      if (ws != null) a.workshopIds.add(String(ws));
    }
    for (const r of reservations) {
      const remaining = round4(num(r.quantity) - num(r.consumedQty));
      if (remaining <= 0) continue;
      const materialId = String(r.materialId);
      rememberMaterial(materialId, r.material);
      const a = aggOf(String(r.productionInvoiceId), materialId, r.stockLengthMm, r.spec);
      a.reservedQty += remaining;
      const ws = r.warehouse?.workshopId;
      if (ws != null) a.workshopIds.add(String(ws));
    }
    if (aggs.size === 0 && poolDemand.length === 0) return this.empty(today, horizonDays, []);

    // 2. Dòng SKU đang chạy của các PI đó (cùng bộ lọc "Vật tư cần về") + lựa chọn dây / nệm của mọi dòng đã duyệt.
    const piIds = [
      ...new Set([
        ...[...aggs.values()].map((a) => a.piId),
        ...poolDemand.map((d) => String(d.productionInvoiceId)),
        ...poolLines.map((l) => String(l.proposal.productionInvoiceId)),
      ]),
    ].map((id) => BigInt(id));
    const materialIds = [...infoByMaterial.keys()].map((id) => BigInt(id));
    const [items, approvedChoices, displayCodes, quants] = await Promise.all([
      this.prisma.productionInvoiceItem.findMany({
        where: {
          ...NOT_CANCELLED_ITEM,
          prodApprovalStatus: 'APPROVED',
          productionInvoiceId: { in: piIds },
          productionOrder: { is: { floorStage: { not: ProductionOrderFloorStage.FINISHED } } },
          productionInvoice: { status: { not: ProductionInvoiceStatus.CANCELLED } },
          OR: [{ salesOrderId: null }, { salesOrder: { isActive: true, deletedAt: null } }],
        },
        select: {
          id: true,
          productionInvoiceId: true,
          lsxCode: true,
          materialDeadline: true,
          finishedMaterialDeadline: true,
          wireMaterialId: true,
          cushionMaterialId: true,
          productionInvoice: { select: { code: true, deadline: true } },
          stages: { select: { stageType: true, deadline: true } },
        },
        orderBy: { id: 'asc' },
      }),
      this.prisma.productionInvoiceItem.findMany({
        where: { productionInvoiceId: { in: piIds }, prodApprovalStatus: 'APPROVED' },
        select: {
          id: true,
          productionInvoiceId: true,
          wireMaterialId: true,
          cushionMaterialId: true,
        },
      }),
      loadLenhDisplayCodes(this.prisma, piIds).catch(() => new Map<string, string>()),
      this.prisma.stockQuant.findMany({
        where: { materialId: { in: materialIds }, warehouse: { isVirtual: false } },
        select: { materialId: true, warehouseId: true, stockLengthMm: true, spec: true, qty: true },
      }),
    ]);

    const itemsByPi = new Map<string, typeof items>();
    for (const it of items) {
      const k = String(it.productionInvoiceId);
      const list = itemsByPi.get(k);
      if (list) list.push(it);
      else itemsByPi.set(k, [it]);
    }
    const matchers = new Map<string, (materialId: string) => boolean>();
    const matcherOf = (it: (typeof items)[number]) => {
      const k = String(it.id);
      let m = matchers.get(k);
      if (!m) {
        m = purchaseLineMatcher(it, approvedChoices);
        matchers.set(k, m);
      }
      return m;
    };

    // 2b. Tồn chung: tầng 1 (chốt / pat theo xưởng) rồi dựng sẵn dòng tầng 2 (sắt phi / la tấm theo xưởng).
    const itemById = new Map(items.map((it) => [String(it.id), it]));
    const notes: string[] = [];
    const pool = await this.buildPool({
      today,
      horizonEnd,
      recipes: poolRecipes,
      demand: poolDemand,
      itemById,
      displayCodes,
      notes,
    });

    // Tồn của kho thuộc xưởng đã có dòng tồn chung (vật tư vào) là cung của dòng tồn chung đó - dòng theo lệnh KHÔNG lấy lại (N3).
    const poolWarehouses = new Map<string, Set<string>>();
    for (const b of pool.buckets.values()) {
      const set = poolWarehouses.get(b.inputMaterialId) ?? new Set<string>();
      set.add(String(b.warehouseId));
      poolWarehouses.set(b.inputMaterialId, set);
    }
    const onHandByKey = new Map<string, number>();
    for (const q of quants) {
      const mid = String(q.materialId);
      if (poolWarehouses.get(mid)?.has(String(q.warehouseId))) continue;
      const k = keyOf(mid, q.stockLengthMm, q.spec);
      onHandByKey.set(k, (onHandByKey.get(k) ?? 0) + num(q.qty));
    }

    // 3. Gán ngày cần cho từng (PI, khoá) rồi gom theo khoá.
    const demandsByKey = new Map<string, ShortageDemand[]>();
    const keyMeta = new Map<string, { materialId: string; len: number; spec: string }>();
    const incoming = new Map<string, { ordered: number; notOrdered: number }>();
    let noDayCount = pool.noDayCount;
    for (const a of aggs.values()) {
      const users = (itemsByPi.get(a.piId) ?? []).filter((it) => matcherOf(it)(a.materialId));
      if (users.length === 0) continue; // không còn SKU đang chạy nào dùng
      const group = purchaseGroupOf(infoByMaterial.get(a.materialId)!.detailKind);
      let earliest: { day: string; itemId: bigint } | null = null;
      for (const it of users) {
        const d = purchaseDeadlineOf(it, group);
        if (!d) continue;
        const day = vnDayKey(d);
        if (!earliest || day < earliest.day) earliest = { day, itemId: it.id };
      }
      if (!earliest) noDayCount++;
      const qty = round4(a.reservedQty + a.openQty);
      if (qty <= 0) continue;
      const demand: ShortageDemand = {
        piId: a.piId,
        lenhCode: displayCodes.get(a.piId) ?? users[0].productionInvoice?.code ?? a.piId,
        needDay: earliest?.day ?? null,
        qty,
        orderedQty: a.orderedQty,
        rankItemId: earliest?.itemId ?? users[0].id,
      };
      // AC24: nhu cầu theo lệnh cũ của nguyên liệu đã bật tồn chung gộp vào dòng tồn chung của xưởng đó.
      const bucket = a.stockLengthMm === 0 && a.spec === '' ? pickBucket(pool.buckets, a) : null;
      if (bucket) {
        bucket.demands.push(demand);
        bucket.incOrdered += a.orderedQty;
        bucket.incNotOrdered += a.notOrderedQty;
        continue;
      }
      const key = keyOf(a.materialId, a.stockLengthMm, a.spec);
      keyMeta.set(key, { materialId: a.materialId, len: a.stockLengthMm, spec: a.spec });
      const inc = incoming.get(key) ?? { ordered: 0, notOrdered: 0 };
      inc.ordered += a.orderedQty;
      inc.notOrdered += a.notOrderedQty;
      incoming.set(key, inc);
      const list = demandsByKey.get(key) ?? [];
      list.push(demand);
      demandsByKey.set(key, list);
    }

    // 3b. Hàng đang về của dòng mua tồn chung → cung của dòng tồn chung cùng kho (ngày về lấy như dòng thường).
    for (const l of poolLines) {
      const remaining = round4(
        effectiveOrderQty(num(l.buyQty), l.orderQty == null ? null : num(l.orderQty)) -
          num(l.receivedQty),
      );
      if (remaining <= 0) continue;
      const materialId = String(l.materialId);
      const bucket = bucketForPoolLine(pool.buckets, l, warehouseByCode);
      if (!bucket) continue;
      if (l.status !== PurchaseProposalStatus.PURCHASING) {
        bucket.incNotOrdered += remaining;
        continue;
      }
      bucket.incOrdered += remaining;
      const piId = String(l.proposal.productionInvoiceId);
      const group = purchaseGroupOf(l.material.detailKind);
      let day: string | null = null;
      for (const it of (itemsByPi.get(piId) ?? []).filter((x) => matcherOf(x)(materialId))) {
        const d = purchaseDeadlineOf(it, group);
        if (!d) continue;
        const k = vnDayKey(d);
        if (day === null || k < day) day = k;
      }
      if (day !== null) bucket.supplies.push({ day, qty: remaining });
    }

    // 4. Tính từng khoá.
    const rows: MaterialsShortageRow[] = [];
    for (const [key, demands] of demandsByKey) {
      const meta = keyMeta.get(key)!;
      const info = infoByMaterial.get(meta.materialId)!;
      const onHand = round4(onHandByKey.get(key) ?? 0);
      const r = computeShortage({ today, horizonEnd, onHand, demands });
      if (r.demandInHorizon <= 0) continue;
      const inc = incoming.get(key)!;
      rows.push({
        key,
        materialId: meta.materialId,
        code: info.code,
        name: info.name,
        unit: meta.len > 0 ? 'cây' : info.unit,
        stockLengthMm: meta.len > 0 ? meta.len : null,
        spec: meta.spec !== '' ? meta.spec : null,
        groupName: info.groupName,
        onHand,
        incomingOrdered: round4(inc.ordered),
        overdueOrdered: r.overdueOrdered,
        incomingNotOrdered: round4(inc.notOrdered),
        demandInHorizon: r.demandInHorizon,
        firstShortDay: r.firstShortDay,
        shortQty: r.shortQty,
        timeline: r.timeline,
        lenhs: r.lenhs,
        pool: 'LENH',
        warehouseName: null,
        negativeStock: false,
        roundUp: materialRoundsUp(
          {
            unit: info.unit,
            purchaseRoundUp: info.purchaseRoundUp,
            stockLengthMm: meta.len > 0 ? meta.len : null,
          },
          countableList,
        ),
      });
    }

    // 4b. Dòng tồn chung: chốt / pat (tầng 1) đã tính ở buildPool; sắt phi / la tấm (tầng 2) tính ở đây vì còn chờ nhu cầu cũ + hàng về.
    rows.push(...pool.raRows);
    for (const b of pool.buckets.values()) {
      const info = pool.materials.get(b.inputMaterialId);
      if (!info) continue;
      const r = computeShortage({
        today,
        horizonEnd,
        onHand: round4(b.onHand),
        demands: b.demands,
        supplies: b.supplies,
      });
      if (r.demandInHorizon <= 0) continue;
      rows.push({
        key: poolKey(b.inputMaterialId, b.workshopId),
        materialId: b.inputMaterialId,
        code: info.code,
        name: info.name,
        unit: info.unit,
        stockLengthMm: null,
        spec: null,
        groupName: info.groupName,
        onHand: round4(b.onHand),
        incomingOrdered: round4(b.incOrdered),
        overdueOrdered: r.overdueOrdered,
        incomingNotOrdered: round4(b.incNotOrdered),
        demandInHorizon: r.demandInHorizon,
        firstShortDay: r.firstShortDay,
        shortQty: r.shortQty,
        timeline: r.timeline,
        lenhs: r.lenhs,
        pool: 'TON_CHUNG_VAO',
        warehouseName: b.workshopName,
        negativeStock: false,
        roundUp: false,
      });
    }
    rows.sort(
      (a, b) =>
        (a.firstShortDay === null ? 1 : 0) - (b.firstShortDay === null ? 1 : 0) ||
        (a.firstShortDay ?? '').localeCompare(b.firstShortDay ?? '') ||
        a.name.localeCompare(b.name, 'vi') ||
        a.key.localeCompare(b.key),
    );

    return {
      today,
      horizonDays,
      rows,
      notes: [...buildNotes(horizonDays, noDayCount, poolRecipes.length > 0), ...notes],
    };
  }

  /**
   * Tầng 1 của tồn chung (spec 6.8): mỗi (xưởng, vật tư ra đã bật) = 1 dòng 'TON_CHUNG_RA'. Cung = tồn chung ở kho của xưởng (âm
   * được), cầu = nhu cầu còn lại từng lệnh theo ngày bắt đầu Hàn. Phần chưa phủ của từng lệnh × (1 + hao hụt) ÷ ppb đẩy xuống
   * `PoolBucket` của (xưởng, vật tư vào) - tầng 2 do `get()` tính nốt sau khi gộp nhu cầu cũ + hàng đang về.
   */
  private async buildPool(args: {
    today: string;
    horizonEnd: string;
    recipes: SharedPoolRecipe[];
    demand: SharedPoolDemandRow[];
    itemById: Map<string, PoolItem>;
    displayCodes: Map<string, string>;
    notes: string[];
  }): Promise<PoolResult> {
    const out: PoolResult = {
      raRows: [],
      buckets: new Map(),
      materials: new Map(),
      noDayCount: 0,
    };
    if (args.demand.length === 0) return out;
    const recipeByOutput = new Map(args.recipes.map((r) => [String(r.outputMaterialId), r]));

    const workshopIds = [...new Set(args.demand.map((d) => d.workshopId))];
    const materialIds = [
      ...new Set(args.demand.flatMap((d) => [d.outputMaterialId, recipeInput(recipeByOutput, d)])),
    ].filter((id): id is bigint => id != null);
    const [workshops, materials] = await Promise.all([
      this.prisma.workshop.findMany({
        where: { id: { in: workshopIds } },
        select: { id: true, name: true },
      }),
      this.prisma.material.findMany({
        where: { id: { in: materialIds } },
        select: { id: true, ...MATERIAL_SELECT },
      }),
    ]);
    const workshopName = new Map(workshops.map((w) => [String(w.id), w.name]));
    for (const m of materials) {
      out.materials.set(String(m.id), {
        code: m.code,
        name: m.name,
        unit: m.unit,
        groupName: m.materialGroup?.name ?? null,
      });
    }

    // Nhóm nhu cầu theo (xưởng, vật tư ra).
    const groups = new Map<string, SharedPoolDemandRow[]>();
    for (const d of args.demand) {
      const k = `${d.workshopId}:${d.outputMaterialId}`;
      const list = groups.get(k) ?? [];
      list.push(d);
      groups.set(k, list);
    }

    // Kho tồn chung của từng (vật tư, xưởng) - lỗi cấu hình (xưởng chưa có kho...) thì bỏ dòng đó, ghi chú lại.
    const warehouseOf = new Map<string, bigint | null>();
    const resolveWarehouse = async (materialId: bigint, workshopId: bigint) => {
      const k = `${materialId}:${workshopId}`;
      if (warehouseOf.has(k)) return warehouseOf.get(k)!;
      let id: bigint | null = null;
      try {
        id = (await sharedPoolWarehouseId(this.prisma, materialId, workshopId)) ?? null;
      } catch (err) {
        const mat = out.materials.get(String(materialId))?.name ?? 'vật tư';
        args.notes.push(
          `Không tính được tồn chung của ${mat} ở ${workshopName.get(String(workshopId)) ?? 'xưởng'}: ${(err as Error).message}`,
        );
      }
      warehouseOf.set(k, id);
      return id;
    };
    const planned: { group: SharedPoolDemandRow[]; raWh: bigint; inWh: bigint }[] = [];
    for (const group of groups.values()) {
      const first = group[0];
      const recipe = recipeByOutput.get(String(first.outputMaterialId));
      if (!recipe) continue;
      const raWh = await resolveWarehouse(first.outputMaterialId, first.workshopId);
      const inWh = await resolveWarehouse(recipe.inputMaterialId, first.workshopId);
      if (raWh == null || inWh == null) continue;
      planned.push({ group, raWh, inWh });
    }
    if (planned.length === 0) return out;

    const quants = await this.prisma.stockQuant.findMany({
      where: {
        materialId: {
          in: [
            ...new Set(
              planned.flatMap((p) => [
                p.group[0].outputMaterialId,
                recipeByOutput.get(String(p.group[0].outputMaterialId))!.inputMaterialId,
              ]),
            ),
          ],
        },
        warehouseId: { in: [...new Set(planned.flatMap((p) => [p.raWh, p.inWh]))] },
      },
      select: { materialId: true, warehouseId: true, stockLengthMm: true, spec: true, qty: true },
    });
    const stockOf = (materialId: bigint, warehouseId: bigint, noSpecOnly: boolean) =>
      round4(
        quants
          .filter(
            (q) =>
              q.materialId === materialId &&
              q.warehouseId === warehouseId &&
              (!noSpecOnly || (q.stockLengthMm === 0 && q.spec === '')),
          )
          .reduce((s, q) => s + num(q.qty), 0),
      );

    for (const { group, raWh, inWh } of planned) {
      const first = group[0];
      const recipe = recipeByOutput.get(String(first.outputMaterialId))!;
      const outInfo = out.materials.get(String(first.outputMaterialId));
      const inInfo = out.materials.get(String(recipe.inputMaterialId));
      if (!outInfo || !inInfo) continue;
      const wsName = workshopName.get(String(first.workshopId)) ?? '';

      // Cầu theo (PI, ngày bắt đầu Hàn): SKU của cùng 1 lệnh cùng ngày gộp làm 1 dòng.
      const byPiDay = new Map<string, ShortageDemand>();
      for (const d of group) {
        const it = args.itemById.get(String(d.productionInvoiceItemId));
        const day = it ? hanStartDay(it) : null;
        if (!day) out.noDayCount++;
        const piId = String(d.productionInvoiceId);
        const k = `${piId}|${day ?? ''}`;
        const cur = byPiDay.get(k);
        if (cur) {
          cur.qty = round4(cur.qty + d.remaining);
          if (it && it.id < cur.rankItemId) cur.rankItemId = it.id;
        } else {
          byPiDay.set(k, {
            piId,
            lenhCode: args.displayCodes.get(piId) ?? it?.productionInvoice?.code ?? piId,
            needDay: day,
            qty: round4(d.remaining),
            orderedQty: 0,
            rankItemId: it?.id ?? d.productionInvoiceItemId,
          });
        }
      }
      const demands = [...byPiDay.values()];
      const onHand = stockOf(first.outputMaterialId, raWh, false);
      const r = computeShortage({
        today: args.today,
        horizonEnd: args.horizonEnd,
        onHand,
        demands,
      });

      // Tầng 2: phần chưa phủ của từng lệnh quy ra vật tư vào, cùng ngày (hàm luôn tạo bucket để gộp nhu cầu cũ + hàng về).
      const bucketKey = `${first.workshopId}:${recipe.inputMaterialId}`;
      let bucket = out.buckets.get(bucketKey);
      if (!bucket) {
        bucket = {
          workshopId: String(first.workshopId),
          workshopName: wsName,
          inputMaterialId: String(recipe.inputMaterialId),
          onHand: stockOf(recipe.inputMaterialId, inWh, true),
          demands: [],
          supplies: [],
          incOrdered: 0,
          incNotOrdered: 0,
          warehouseId: inWh,
        };
        out.buckets.set(bucketKey, bucket);
      }
      if (recipe.piecesPerBar > 0) {
        for (const l of r.lenhs) {
          if (l.shortQty <= 0) continue;
          const src = byPiDay.get(
            `${l.piId}|${dayKeyOfLenh(demands, l.piId, l.needDay, args.today)}`,
          );
          bucket.demands.push({
            piId: l.piId,
            lenhCode: l.lenhCode,
            needDay: l.needDay,
            qty: round4((l.shortQty / recipe.piecesPerBar) * (1 + SHARED_POOL_WASTE)),
            orderedQty: 0,
            rankItemId: src?.rankItemId ?? first.productionInvoiceItemId,
          });
        }
      }

      if (r.demandInHorizon <= 0) continue;
      out.raRows.push({
        key: poolKey(String(first.outputMaterialId), String(first.workshopId)),
        materialId: String(first.outputMaterialId),
        code: outInfo.code,
        name: outInfo.name,
        unit: outInfo.unit,
        stockLengthMm: null,
        spec: null,
        groupName: outInfo.groupName,
        onHand,
        incomingOrdered: 0,
        overdueOrdered: 0,
        incomingNotOrdered: 0,
        demandInHorizon: r.demandInHorizon,
        firstShortDay: r.firstShortDay,
        shortQty: r.shortQty,
        timeline: r.timeline,
        lenhs: r.lenhs,
        pool: 'TON_CHUNG_RA',
        warehouseName: wsName,
        negativeStock: onHand < 0,
        roundUp: false,
      });
    }
    return out;
  }

  private empty(today: string, horizonDays: number, extra: string[]): MaterialsShortageResponse {
    return { today, horizonDays, rows: [], notes: [...buildNotes(horizonDays, 0), ...extra] };
  }
}

const MATERIAL_SELECT = {
  code: true,
  name: true,
  unit: true,
  purchaseRoundUp: true,
  detailKind: true,
  warehouseId: true,
  warehouse: { select: { workshopId: true } },
  materialGroup: { select: { name: true } },
} as const;

type RawMaterial = {
  code: string;
  name: string;
  unit: string;
  purchaseRoundUp?: boolean | null;
  detailKind: MaterialInfo['detailKind'];
  materialGroup: { name: string } | null;
};

/** Dòng SKU (đã lọc đang chạy) - phần buildPool cần để gán ngày. */
interface PoolItem {
  id: bigint;
  stages: { stageType: ProdItemStageType; deadline: Date }[];
  productionInvoice: { code: string; deadline: Date | null } | null;
}

interface PoolResult {
  raRows: MaterialsShortageRow[];
  buckets: Map<string, PoolBucket>;
  materials: Map<string, { code: string; name: string; unit: string; groupName: string | null }>;
  noDayCount: number;
}

const poolKey = (materialId: string, workshopId: string) => `${materialId}|0||ws${workshopId}`;

/** Vật tư vào của công thức ứng với dòng nhu cầu. */
function recipeInput(
  recipeByOutput: Map<string, SharedPoolRecipe>,
  d: SharedPoolDemandRow,
): bigint | null {
  return recipeByOutput.get(String(d.outputMaterialId))?.inputMaterialId ?? null;
}

/**
 * Ngày bắt đầu Hàn của 1 dòng SKU (spec 6.8): `PHOI_START + 1` (lịch chuẩn Phôi [N, N+X-1], Hàn [N+1, N+X]) → không có thì mốc
 * Hàn xong `FRAME_HAN` → hạn của PI → không có thì null (ghi chú "chưa có ngày cần").
 */
function hanStartDay(it: PoolItem): string | null {
  const phoi = it.stages.find((s) => s.stageType === ProdItemStageType.PHOI_START);
  if (phoi) return addDays(vnDayKey(phoi.deadline), 1);
  const han = it.stages.find((s) => s.stageType === ProdItemStageType.FRAME_HAN);
  if (han) return vnDayKey(han.deadline);
  const piDeadline = it.productionInvoice?.deadline;
  return piDeadline ? vnDayKey(piDeadline) : null;
}

/** Tìm lại khoá ngày gốc (trước khi gộp quá hạn vào hôm nay) của 1 dòng lệnh trả về từ computeShortage. */
function dayKeyOfLenh(
  demands: readonly ShortageDemand[],
  piId: string,
  clampedDay: string,
  today: string,
): string {
  const hit = demands.find(
    (d) =>
      d.piId === piId &&
      d.needDay !== null &&
      (d.needDay < today ? today : d.needDay) === clampedDay,
  );
  return hit?.needDay ?? '';
}

/** Dòng tồn chung (vật tư vào) mà nhu cầu / giữ chỗ cũ `a` thuộc về; null = để nguyên ở dòng theo lệnh. */
function pickBucket(buckets: Map<string, PoolBucket>, a: PiKeyAgg): PoolBucket | null {
  const cands = [...buckets.values()].filter((b) => b.inputMaterialId === a.materialId);
  if (cands.length === 0) return null;
  if (a.workshopIds.size > 0) return cands.find((b) => a.workshopIds.has(b.workshopId)) ?? null;
  return cands.length === 1 ? cands[0] : null;
}

/** Dòng tồn chung nhận hàng của dòng mua tồn chung `l` (theo kho nhận; không ghi kho = kho mặc định của vật tư, R9). */
function bucketForPoolLine(
  buckets: Map<string, PoolBucket>,
  l: {
    materialId: bigint;
    receiveWarehouseCode: string | null;
    material: { warehouseId?: bigint | null };
  },
  warehouseByCode: Map<string, { id: bigint; workshopId: bigint | null }>,
): PoolBucket | null {
  const cands = [...buckets.values()].filter((b) => b.inputMaterialId === String(l.materialId));
  if (l.receiveWarehouseCode) {
    const id = warehouseByCode.get(l.receiveWarehouseCode)?.id;
    return cands.find((b) => b.warehouseId === id) ?? null;
  }
  const defaultWh = l.material.warehouseId;
  if (defaultWh == null) return cands[0] ?? null;
  return cands.find((b) => b.warehouseId === defaultWh) ?? null;
}

function buildNotes(horizonDays: number, noDayCount: number, hasPool = false): string[] {
  const notes = [
    `Nhìn trước ${horizonDays} ngày kể từ hôm nay; chỉ tính các lệnh đang chạy (đã duyệt, chưa kết thúc, chưa huỷ).`,
    'Nhu cầu của một lệnh = phần đã giữ chỗ còn lại + phần mua còn thiếu; ngày cần = hạn vật tư sớm nhất của các dòng SKU dùng vật tư đó.',
    'Cung = tồn hiện có ở mọi kho thật + hàng đã đặt mua chưa về, tính là về đúng hạn nhập kho (ngày cần của lệnh). Hàng đã đặt mà tới hạn nhập kho (hôm nay hoặc đã qua) vẫn chưa nhập thì KHÔNG tính là sẽ về nữa - báo thiếu. Hàng chưa đặt không tính là sẽ về.',
    'Số dư trên dòng thời gian = cung luỹ kế (đã gồm tồn hiện có) − nhu cầu luỹ kế; âm là thiếu. Ngày đã quá hạn được gộp vào hôm nay.',
    'Phần thiếu được gán cho các lệnh theo ngày cần tăng dần: lệnh cần sớm được hàng trước.',
  ];
  if (hasPool) {
    notes.push(
      'Chốt, pat theo tồn chung tính riêng từng xưởng: cung = tồn chung ở kho của xưởng, nhu cầu theo ngày bắt đầu Hàn của từng lệnh; phần chưa có sẵn quy ra sắt phi / la tấm (cộng hao hụt cắt 1 %) ở dòng nguyên liệu của xưởng đó.',
    );
  }
  if (noDayCount > 0) {
    notes.push(
      `${noDayCount} dòng nhu cầu chưa có ngày cần nên chưa đưa vào dòng thời gian - cần bổ sung hạn vật tư cho lệnh.`,
    );
  }
  return notes;
}
