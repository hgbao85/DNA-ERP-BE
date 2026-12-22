import { MfgStage, ProductionBatchStatus } from '../../generated/prisma/client';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import { VN_OFFSET_MS } from '../../common/utils/floor-stats.util';
import { queueWorkshopIdsOfPis } from '../floor/floor-queue-workshop.util';
import { listKcsPendingItems } from '../floor/kcs-pending.util';
import { ROW_LIMIT } from './data-health.constants';

/** Ngưỡng báo Admin: đợt chờ KCS quá 24 giờ (tin nhắc KCS là 4 giờ, cùng nguồn `listKcsPendingItems`). */
export const KCS_ADMIN_STALE_HOURS = 24;

type StageKey = 'PHOI' | 'HAN' | 'SON' | 'GO';

const STAGE_LABEL: Record<StageKey, string> = {
  PHOI: 'Phôi',
  HAN: 'Hàn',
  SON: 'Sơn',
  GO: 'Gỗ',
};

type Group = {
  key: string;
  stage: StageKey;
  /** Id PI của nhóm (null = nhóm tồn chung hoặc đợt không biết lệnh). */
  piId: bigint | null;
  pool: boolean;
  /** Xưởng biết sẵn (tồn chung: xưởng của kho; Gỗ: xưởng của SKU). */
  directWorkshopId: bigint | null;
  count: number;
  earliest: Date;
};

/** `DD/MM/YYYY HH:mm` theo giờ Việt Nam (UTC+7). */
function formatVn(date: Date): string {
  const d = new Date(date.getTime() + VN_OFFSET_MS);
  const p = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/**
 * Phép kiểm STALE_AWAITING_QC: đợt công nhân đã báo mà KCS chưa chấm xong quá 24 giờ, gom theo (tổ, lệnh) hoặc (tổ, tồn chung của
 * xưởng). CHỈ ĐỌC. Cùng nguồn với tin nhắc KCS (`listKcsPendingItems`, bỏ dòng bị chặn) + lô tổ Gỗ chờ KCS (cùng điều kiện số đỏ
 * tab KCS Gỗ, không lọc theo trạng thái SKU / lệnh).
 */
export async function loadStaleKcsRows(
  db: PrismaServiceType,
  now: Date,
): Promise<Record<string, unknown>[]> {
  const staleBefore = new Date(now.getTime() - KCS_ADMIN_STALE_HOURS * 3_600_000);

  const items = (await listKcsPendingItems(db, { staleBefore })).filter((i) => !i.blockedReason);
  const goBatches = await db.productionBatch.findMany({
    where: {
      stage: MfgStage.GO,
      status: ProductionBatchStatus.AWAITING_QC,
      reportedAt: { lt: staleBefore },
    },
    select: {
      reportedAt: true,
      productionOrder: {
        select: {
          productionInvoiceItem: { select: { productionInvoiceId: true, workshopId: true } },
        },
      },
    },
  });

  const groups = new Map<string, Group>();
  const add = (
    key: string,
    base: Omit<Group, 'key' | 'count' | 'earliest'>,
    at: Date,
    workshopId: bigint | null,
  ) => {
    const g = groups.get(key);
    if (!g) {
      groups.set(key, { key, ...base, directWorkshopId: workshopId, count: 1, earliest: at });
      return;
    }
    g.count += 1;
    if (at.getTime() < g.earliest.getTime()) g.earliest = at;
    if (g.directWorkshopId == null) g.directWorkshopId = workshopId;
  };

  for (const it of items) {
    const stage: StageKey = it.stage;
    if (it.productionInvoiceId == null) {
      // Chỉ đợt chân nhôm / chốt (MATERIAL_YIELD) không gắn PI là tồn chung của xưởng; loại khác không biết lệnh.
      if (it.kind === 'MATERIAL_YIELD') {
        const ws = it.directWorkshopId ?? null;
        add(
          `kcs:PHOI:pool:${ws ?? 'none'}`,
          { stage: 'PHOI', piId: null, pool: true, directWorkshopId: ws },
          it.waitingSince,
          ws,
        );
      } else {
        add(
          `kcs:${stage}:pi:none`,
          { stage, piId: null, pool: false, directWorkshopId: null },
          it.waitingSince,
          null,
        );
      }
      continue;
    }
    add(
      `kcs:${stage}:pi:${it.productionInvoiceId}`,
      { stage, piId: it.productionInvoiceId, pool: false, directWorkshopId: null },
      it.waitingSince,
      null,
    );
  }
  for (const b of goBatches) {
    const sku = b.productionOrder?.productionInvoiceItem ?? null;
    const piId = sku?.productionInvoiceId ?? null;
    add(
      `kcs:GO:pi:${piId ?? 'none'}`,
      { stage: 'GO', piId, pool: false, directWorkshopId: null },
      b.reportedAt,
      sku?.workshopId ?? null,
    );
  }

  // Xưởng hàng đợi của tổ Phôi / Hàn / Sơn theo PI (Sơn theo nơi sơn) - mỗi tổ có PI gọi 1 lần.
  const queueWorkshop = new Map<string, bigint | null>();
  for (const stage of ['PHOI', 'HAN', 'SON'] as const) {
    const piIds = [
      ...new Set(
        [...groups.values()]
          .filter((g) => g.stage === stage && g.piId != null)
          .map((g) => g.piId!.toString()),
      ),
    ].map((id) => BigInt(id));
    if (piIds.length === 0) continue;
    const found = await queueWorkshopIdsOfPis(db, MfgStage[stage], piIds);
    for (const [piKey, ws] of found) queueWorkshop.set(`${stage}:${piKey}`, ws);
  }
  const workshopOf = (g: Group): bigint | null => {
    if (g.stage === 'GO' || g.pool) return g.directWorkshopId;
    if (g.piId == null) return null;
    return queueWorkshop.get(`${g.stage}:${g.piId}`) ?? null;
  };

  const workshopIds = [
    ...new Set(
      [...groups.values()]
        .map(workshopOf)
        .filter((id): id is bigint => id != null)
        .map((id) => id.toString()),
    ),
  ].map((id) => BigInt(id));
  const workshopName = new Map<string, string>();
  if (workshopIds.length > 0) {
    const rows = await db.workshop.findMany({
      where: { id: { in: workshopIds } },
      select: { id: true, name: true },
    });
    for (const w of rows) workshopName.set(w.id.toString(), w.name);
  }

  const lenhPiIds = [
    ...new Set([...groups.values()].filter((g) => g.piId != null).map((g) => g.piId!.toString())),
  ].map((id) => BigInt(id));
  const lenhCodes = lenhPiIds.length > 0 ? await loadLenhDisplayCodes(db, lenhPiIds) : new Map();

  const rows = [...groups.values()].map((g) => {
    const ws = workshopOf(g);
    return {
      moc: g.earliest.getTime(),
      row: {
        entity_key: g.key,
        to_sx: STAGE_LABEL[g.stage],
        xuong: (ws != null ? workshopName.get(ws.toString()) : undefined) ?? '-',
        lenh: g.pool
          ? 'Tồn chung'
          : g.piId != null
            ? ((lenhCodes.get(g.piId.toString()) as string | undefined) ?? '-')
            : '-',
        so_dot: g.count,
        cho_tu: formatVn(g.earliest),
      },
    };
  });
  // Xếp TRƯỚC (mốc chờ sớm nhất, rồi khoá) rồi mới cắt trần; so chuỗi thường, không localeCompare.
  rows.sort((a, b) => {
    if (a.moc !== b.moc) return a.moc - b.moc;
    const ka = a.row.entity_key;
    const kb = b.row.entity_key;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return rows.slice(0, ROW_LIMIT).map((r) => r.row);
}
