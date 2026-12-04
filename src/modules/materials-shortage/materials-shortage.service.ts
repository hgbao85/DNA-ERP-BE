import { Inject, Injectable } from '@nestjs/common';
import { NOT_CANCELLED_ITEM } from '../../common/utils/cancelled-order.util';
import { vnDayKey } from '../../common/utils/floor-stats.util';
import { purchaseDeadlineOf, purchaseGroupOf } from '../../common/utils/frame-deadline.util';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import { purchaseLineMatcher } from '../../common/utils/purchase-line-sku.util';
import { addDays } from '../../common/utils/timeline-suggest.util';
import {
  ProductionInvoiceStatus,
  ProductionOrderFloorStage,
  PurchaseProposalStatus,
  ReservationStatus,
} from '../../generated/prisma/client';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { effectiveOrderQty } from '../purchase-proposals/purchase-order-qty.util';
import { DEFAULT_HORIZON_DAYS } from './dto/materials-shortage-query.dto';
import type { MaterialsShortageResponse, MaterialsShortageRow } from './materials-shortage.types';
import { computeShortage, round4, type ShortageDemand } from './materials-shortage.util';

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
  constructor(@Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType) {}

  async get(
    horizonDays: number = DEFAULT_HORIZON_DAYS,
    now: Date = new Date(),
  ): Promise<MaterialsShortageResponse> {
    const today = vnDayKey(now);
    const horizonEnd = addDays(today, horizonDays);

    const [lines, reservations] = await Promise.all([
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
          material: { select: MATERIAL_SELECT },
        },
        orderBy: { id: 'asc' },
      }),
    ]);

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
    }
    for (const r of reservations) {
      const remaining = round4(num(r.quantity) - num(r.consumedQty));
      if (remaining <= 0) continue;
      const materialId = String(r.materialId);
      rememberMaterial(materialId, r.material);
      aggOf(String(r.productionInvoiceId), materialId, r.stockLengthMm, r.spec).reservedQty +=
        remaining;
    }
    if (aggs.size === 0) return this.empty(today, horizonDays, []);

    // 2. Dòng SKU đang chạy của các PI đó (cùng bộ lọc "Vật tư cần về") + lựa chọn dây / nệm của mọi dòng đã duyệt.
    const piIds = [...new Set([...aggs.values()].map((a) => a.piId))].map((id) => BigInt(id));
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
        select: { materialId: true, stockLengthMm: true, spec: true, qty: true },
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

    const onHandByKey = new Map<string, number>();
    for (const q of quants) {
      const k = keyOf(String(q.materialId), q.stockLengthMm, q.spec);
      onHandByKey.set(k, (onHandByKey.get(k) ?? 0) + num(q.qty));
    }

    // 3. Gán ngày cần cho từng (PI, khoá) rồi gom theo khoá.
    const demandsByKey = new Map<string, ShortageDemand[]>();
    const keyMeta = new Map<string, { materialId: string; len: number; spec: string }>();
    const incoming = new Map<string, { ordered: number; notOrdered: number }>();
    let noDayCount = 0;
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
      const key = keyOf(a.materialId, a.stockLengthMm, a.spec);
      keyMeta.set(key, { materialId: a.materialId, len: a.stockLengthMm, spec: a.spec });
      const inc = incoming.get(key) ?? { ordered: 0, notOrdered: 0 };
      inc.ordered += a.orderedQty;
      inc.notOrdered += a.notOrderedQty;
      incoming.set(key, inc);
      const list = demandsByKey.get(key) ?? [];
      list.push({
        piId: a.piId,
        lenhCode: displayCodes.get(a.piId) ?? users[0].productionInvoice?.code ?? a.piId,
        needDay: earliest?.day ?? null,
        qty,
        orderedQty: a.orderedQty,
        rankItemId: earliest?.itemId ?? users[0].id,
      });
      demandsByKey.set(key, list);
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
      });
    }
    rows.sort(
      (a, b) =>
        (a.firstShortDay === null ? 1 : 0) - (b.firstShortDay === null ? 1 : 0) ||
        (a.firstShortDay ?? '').localeCompare(b.firstShortDay ?? '') ||
        a.name.localeCompare(b.name, 'vi') ||
        a.key.localeCompare(b.key),
    );

    return { today, horizonDays, rows, notes: buildNotes(horizonDays, noDayCount) };
  }

  private empty(today: string, horizonDays: number, extra: string[]): MaterialsShortageResponse {
    return { today, horizonDays, rows: [], notes: [...buildNotes(horizonDays, 0), ...extra] };
  }
}

const MATERIAL_SELECT = {
  code: true,
  name: true,
  unit: true,
  detailKind: true,
  materialGroup: { select: { name: true } },
} as const;

type RawMaterial = {
  code: string;
  name: string;
  unit: string;
  detailKind: MaterialInfo['detailKind'];
  materialGroup: { name: string } | null;
};

function buildNotes(horizonDays: number, noDayCount: number): string[] {
  const notes = [
    `Nhìn trước ${horizonDays} ngày kể từ hôm nay; chỉ tính các lệnh đang chạy (đã duyệt, chưa kết thúc, chưa huỷ).`,
    'Nhu cầu của một lệnh = phần đã giữ chỗ còn lại + phần mua còn thiếu; ngày cần = hạn vật tư sớm nhất của các dòng SKU dùng vật tư đó.',
    'Cung = tồn hiện có ở mọi kho thật + hàng đã đặt mua chưa về, tính là về đúng hạn nhập kho (ngày cần của lệnh). Hàng đã đặt mà tới hạn nhập kho (hôm nay hoặc đã qua) vẫn chưa nhập thì KHÔNG tính là sẽ về nữa - báo thiếu. Hàng chưa đặt không tính là sẽ về.',
    'Số dư trên dòng thời gian = cung luỹ kế (đã gồm tồn hiện có) − nhu cầu luỹ kế; âm là thiếu. Ngày đã quá hạn được gộp vào hôm nay.',
    'Phần thiếu được gán cho các lệnh theo ngày cần tăng dần: lệnh cần sớm được hàng trước.',
  ];
  if (noDayCount > 0) {
    notes.push(
      `${noDayCount} dòng nhu cầu chưa có ngày cần nên chưa đưa vào dòng thời gian - cần bổ sung hạn vật tư cho lệnh.`,
    );
  }
  return notes;
}
