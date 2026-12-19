/**
 * File Kế hoạch SX của KHSX (Quản lý trả lời 9 câu ngày 09/12/2026, "cách A"): phần mềm đọc thẳng file Kế hoạch SX quản lý ký (FE đọc file, gửi
 * lưới chữ - xem `PlanFileInput`), tìm lệnh theo số LSX, CHỈ đổi ngày mốc; xưởng / số bộ / màu / PO / hạn giao lệch thì chỉ báo (Câu 4).
 * Kiểm luật + ghi dùng lại lõi `DeadlineChangesPort` với `planFile: true`: trễ hạn giao chỉ cảnh báo (Câu 5), dòng đã duyệt đổi thẳng
 * không chờ Sếp (Câu 9), lệnh đã bắt đầu sản xuất / đang chờ Sếp duyệt lại vẫn bị bỏ qua kèm lý do (Câu 8, 1.3).
 * Đọc file: `plan-file.util.ts`.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { vnDayKey } from '../../../common/utils/floor-stats.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { DeadlineActor, DeadlineChangesPort } from './deadline-changes.port';
import {
  DEADLINE_FIELDS,
  DeadlineEntryInput,
  DeadlineSaveResult,
  DeadlineValues,
  PlanFileInput,
  PlanFileItemResult,
  PlanFileMismatch,
  PlanFilePreview,
  PlanFileRow,
} from './deadline-changes.types';
import {
  lateDelivery,
  lateWarningText,
  resolveAutoShift,
  valuesOfItem,
} from './deadline-values.util';
import {
  colorMatches,
  isWoodWorkshop,
  matchPlanRows,
  normText,
  normWorkshop,
  parseQty,
  PlanFileDataRow,
  poMentioned,
  readPlanSheets,
  readRowDates,
} from './plan-file.util';

const ITEM_SELECT = {
  id: true,
  lsxCode: true,
  quantity: true,
  deliveryDeadline: true,
  materialDeadline: true,
  finishedMaterialDeadline: true,
  stages: { select: { stageType: true, deadline: true } },
  mfgProduct: { select: { factoryCode: true } },
  workshop: { select: { name: true } },
  salesOrder: { select: { orderCode: true } },
  wireMaterial: { select: { name: true } },
  cushionMaterial: { select: { name: true } },
  productionInvoice: { select: { deadline: true } },
} as const;

interface MatchedItem {
  id: bigint;
  lsxCode: string | null;
  quantity: number;
  deliveryDeadline: Date | null;
  materialDeadline: Date | null;
  finishedMaterialDeadline: Date | null;
  stages: { stageType: string; deadline: Date }[];
  mfgProduct: { factoryCode: string };
  workshop: { name: string } | null;
  salesOrder: { orderCode: string } | null;
  wireMaterial: { name: string } | null;
  cushionMaterial: { name: string } | null;
  productionInvoice: { deadline: Date | null } | null;
}

/** Ghi chú lô / audit khi áp file. */
export const planFileNote = (fileName: string): string => `File Kế hoạch SX: ${fileName}`;

/** Ô màu "—" / trống thì không so. */
const NO_VALUE = new Set(['', '—', '–', '-']);

const dmy = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;

/** Hạn giao để so: hạn riêng của dòng, chưa có thì hạn của lệnh (như lõi kiểm thứ tự mốc). */
const deliveryOf = (it: MatchedItem): string | null => {
  const d = it.deliveryDeadline ?? it.productionInvoice?.deadline ?? null;
  return d ? vnDayKey(d) : null;
};

@Injectable()
export class PlanFileImportService {
  private readonly logger = new Logger(PlanFileImportService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly port: DeadlineChangesPort,
    private readonly notifications: NotificationsService,
  ) {}

  // ─── Xem trước ───────────────────────────────────────────────────────────────────────────────

  async preview(input: PlanFileInput): Promise<PlanFilePreview> {
    const sheets = readPlanSheets(input);
    const allRows = sheets.flatMap((s) => s.rows);
    const woodRows = allRows.filter((r) => isWoodWorkshop(r.cells.workshop));
    const rows = allRows.filter((r) => !isWoodWorkshop(r.cells.workshop));

    const candidates = await this.prisma.productionInvoiceItem.findMany({
      where: { lsxCode: { not: null }, productionInvoiceId: { not: null } },
      select: {
        id: true,
        lsxCode: true,
        cancelledAt: true,
        productionInvoice: { select: { status: true } },
      },
    });
    const matches = matchPlanRows(
      rows.map((r) => r.lenh),
      candidates.map((c) => ({
        id: c.id.toString(),
        lsxCode: c.lsxCode ?? '',
        // Rà soát 19/12: SKU huỷ theo dòng (lệnh gộp vẫn sống) cũng tính là đã huỷ.
        cancelled: c.productionInvoice?.status === 'CANCELLED' || c.cancelledAt != null,
      })),
    );
    const matchedIds = [...new Set(matches.flatMap((m) => m.items.map((i) => i.id)))];
    const loaded: MatchedItem[] = matchedIds.length
      ? await this.prisma.productionInvoiceItem.findMany({
          where: { id: { in: matchedIds.map((id) => BigInt(id)) } },
          select: ITEM_SELECT,
        })
      : [];
    const byId = new Map(loaded.map((i) => [i.id.toString(), i]));

    const results: PlanFileRow[] = [];
    const entries: DeadlineEntryInput[] = [];
    /** itemId → ô kết quả trong dòng để điền kết quả kiểm của lõi. */
    const owners = new Map<string, PlanFileItemResult>();
    /** itemId → mốc tự dời (không phải ngày trong file) - gắn `auto` cho bản xem trước. */
    const autoByItem = new Map<string, Set<string>>();

    rows.forEach((r, idx) => {
      const dates = readRowDates(r.cells, r.period);
      const match = matches[idx];
      const row: PlanFileRow = {
        sheet: r.sheet,
        rowNumber: r.rowNumber,
        lenh: r.lenh,
        kind: 'NO_CHANGE',
        items: [],
        errors: [...dates.errors, ...match.errors],
        notes: [...match.notes, ...dates.notes],
        mismatches: [],
        fileDates: dates.explicit,
        lateDays: null,
      };
      results.push(row);
      if (!dates.hasDates) {
        row.kind = 'NO_DATES';
        return;
      }
      if (match.items.length === 0) {
        row.kind = 'NOT_FOUND';
        row.errors.push(
          `Không thấy lệnh "${r.lenh}" trên phần mềm – KHSX chưa tạo lệnh, hoặc số LSX trên phần mềm gõ khác cột Lệnh`,
        );
        return;
      }
      const items = match.items
        .map((c) => byId.get(c.id))
        .filter((i): i is MatchedItem => !!i)
        .sort((a, b) => (a.lsxCode ?? '').localeCompare(b.lsxCode ?? '', 'vi'));
      row.mismatches = this.mismatchesOf(r, dates.delivery, items);
      const rowBlocked = row.errors.length > 0;
      for (const it of items) {
        const itemId = it.id.toString();
        const res: PlanFileItemResult = {
          itemId,
          lsxCode: it.lsxCode ?? '',
          lenhCode: it.lsxCode ?? '',
          skuCode: it.mfgProduct.factoryCode,
          kind: rowBlocked ? 'ERROR' : 'NO_CHANGE',
          changes: [],
          errors: [],
          warnings: [],
        };
        row.items.push(res);
        if (rowBlocked) continue;
        const current = valuesOfItem(it);
        const { values, autoKeys } = resolveAutoShift(current, dates.explicit);
        const newValues: DeadlineValues = {};
        const expectedOld: DeadlineValues = {};
        for (const f of DEADLINE_FIELDS) {
          const v = values[f.key];
          if (v !== null && v !== (current[f.key] ?? null)) {
            newValues[f.key] = v;
            expectedOld[f.key] = current[f.key] ?? null;
          }
        }
        if (Object.keys(newValues).length > 0) {
          entries.push({ itemId, newValues, expectedOld });
          owners.set(itemId, res);
          autoByItem.set(itemId, new Set(autoKeys));
          continue;
        }
        // Ngày trùng mốc hiện tại: vẫn báo nếu đang trễ hạn giao.
        const delivery = deliveryOf(it);
        const late = lateDelivery(current, delivery);
        if (late && delivery) {
          res.lateDays = late.days;
          res.warnings.push(lateWarningText(late, delivery));
        }
      }
    });

    // Lõi kiểm luật các dòng SKU có đổi (đường file Kế hoạch SX).
    const commitItems: DeadlineEntryInput[] = [];
    if (entries.length > 0) {
      const checks = await this.port.previewEntries(entries, { planFile: true });
      const entryById = new Map(entries.map((e) => [e.itemId, e]));
      for (const c of checks) {
        const target = owners.get(c.itemId);
        if (!target) continue;
        const auto = autoByItem.get(c.itemId) ?? new Set<string>();
        Object.assign(target, {
          ...c,
          lsxCode: target.lsxCode,
          changes: c.changes.map((ch) => (auto.has(ch.key) ? { ...ch, auto: true } : ch)),
        });
        if (c.kind === 'APPLY' || c.kind === 'NEEDS_APPROVAL') {
          const e = entryById.get(c.itemId);
          if (e) commitItems.push(e);
        }
      }
    }

    for (const row of results) {
      if (row.kind === 'NO_DATES' || row.kind === 'NOT_FOUND') continue;
      const lates = row.items.map((i) => i.lateDays ?? 0).filter((d) => d > 0);
      row.lateDays = lates.length ? Math.max(...lates) : null;
      if (row.errors.length > 0) row.kind = 'ERROR';
      else if (row.items.some((i) => i.kind === 'APPLY' || i.kind === 'NEEDS_APPROVAL'))
        row.kind = 'APPLY';
      else if (row.items.some((i) => i.kind === 'ERROR')) row.kind = 'ERROR';
      else row.kind = 'NO_CHANGE';
    }

    const count = (k: PlanFileRow['kind']) => results.filter((r) => r.kind === k).length;
    return {
      fileName: input.fileName,
      sheets: sheets.map((s) => ({ name: s.name, dataRows: s.rows.length, note: s.note })),
      counts: {
        rows: allRows.length,
        apply: count('APPLY'),
        noChange: count('NO_CHANGE'),
        error: count('ERROR'),
        notFound: count('NOT_FOUND'),
        noDates: count('NO_DATES'),
        wood: woodRows.length,
        late: results.filter((r) => (r.lateDays ?? 0) > 0).length,
        skuApply: commitItems.length,
      },
      woodLenh: woodRows.map((r) => r.lenh),
      rows: results,
      commitPayload: { fileName: input.fileName, items: commitItems },
    };
  }

  /** Cột lệch giữa file và phần mềm (Câu 4) - chỉ báo. Nhiều dòng SKU cùng giá trị thì gộp 1 dòng báo. */
  private mismatchesOf(
    r: PlanFileDataRow,
    fileDelivery: string | null,
    items: MatchedItem[],
  ): PlanFileMismatch[] {
    const out: PlanFileMismatch[] = [];
    const perItem = (
      field: string,
      file: string,
      erpOf: (it: MatchedItem) => { erp: string; ok: boolean } | null,
    ) => {
      const bad = items
        .map((it) => ({ it, v: erpOf(it) }))
        .filter((x): x is { it: MatchedItem; v: { erp: string; ok: boolean } } => !!x.v && !x.v.ok);
      if (bad.length === 0) return;
      const same = bad.length === items.length && new Set(bad.map((b) => b.v.erp)).size === 1;
      if (same || items.length === 1) {
        out.push({ field, file, erp: bad[0].v.erp });
        return;
      }
      for (const b of bad)
        out.push({ field: `${field} (${b.it.lsxCode ?? ''})`, file, erp: b.v.erp });
    };

    const ws = (r.cells.workshop ?? '').trim();
    if (ws) {
      perItem('Xưởng', ws, (it) =>
        it.workshop
          ? { erp: it.workshop.name, ok: normWorkshop(ws) === normWorkshop(it.workshop.name) }
          : { erp: '(chưa có xưởng)', ok: false },
      );
    }
    const qty = parseQty(r.cells.qty);
    if (qty !== null) {
      const sum = items.reduce((a, it) => a + it.quantity, 0);
      if (sum !== qty) {
        out.push({
          field: 'Số bộ',
          file: String(qty),
          erp:
            items.length > 1 ? `${sum} (${items.map((i) => i.quantity).join(' + ')})` : String(sum),
        });
      }
    }
    if (fileDelivery) {
      perItem('Hạn giao', dmy(fileDelivery), (it) => {
        const d = deliveryOf(it);
        return { erp: d ? dmy(d) : '(chưa có)', ok: d === fileDelivery };
      });
    }
    const customer = (r.cells.customer ?? '').trim();
    if (customer) {
      perItem('Mã khách / PO', customer, (it) =>
        it.salesOrder
          ? { erp: it.salesOrder.orderCode, ok: poMentioned(customer, it.salesOrder.orderCode) }
          : null,
      );
    }
    for (const [col, field, pick] of [
      ['wire', 'Màu dây', (it: MatchedItem) => it.wireMaterial?.name],
      ['cushion', 'Màu nệm', (it: MatchedItem) => it.cushionMaterial?.name],
    ] as const) {
      const text = (r.cells[col] ?? '').trim();
      if (NO_VALUE.has(normText(text))) continue;
      perItem(field, text, (it) => {
        const name = pick(it);
        return name ? { erp: name, ok: colorMatches(text, name) } : null;
      });
    }
    return out;
  }

  // ─── Xác nhận ────────────────────────────────────────────────────────────────────────────────

  /**
   * Ghi các dòng của bản xem trước (lõi kiểm lại hết trong giao dịch; mốc đã đổi từ lúc xem trước → dòng đó lỗi, `expectedOld`). Gửi lại
   * cùng nội dung an toàn: dòng đã đổi rồi thành NO_CHANGE. Có dòng đổi → báo Sếp (PLAN_FILE_APPLIED) kèm lệnh trễ hạn giao.
   */
  async commit(
    actor: DeadlineActor,
    fileName: string,
    items: DeadlineEntryInput[],
  ): Promise<DeadlineSaveResult> {
    const result = await this.port.saveEntries(actor, items, 'EXCEL', {
      strict: false,
      note: planFileNote(fileName),
      planFile: true,
    });
    if (result.applied.length > 0) await this.notifyBoss(actor, fileName, result);
    return result;
  }

  private async notifyBoss(
    actor: DeadlineActor,
    fileName: string,
    result: DeadlineSaveResult,
  ): Promise<void> {
    try {
      const user = await this.prisma.user.findUnique({
        where: { id: actor.id },
        select: { firstName: true, lastName: true },
      });
      const lateByLenh = new Map<string, number>();
      for (const c of result.applied) {
        if (!c.lateDays) continue;
        lateByLenh.set(c.lenhCode, Math.max(lateByLenh.get(c.lenhCode) ?? 0, c.lateDays));
      }
      await this.notifications.emit('PLAN_FILE_APPLIED', {
        actorId: actor.id,
        params: {
          fileName,
          actorName: user ? `${user.firstName} ${user.lastName}`.trim() : 'KHSX',
          lenhCount: new Set(result.applied.map((c) => c.lenhCode)).size,
          skuCount: result.applied.length,
          late: [...lateByLenh]
            .map(([lenhCode, days]) => ({ lenhCode, days }))
            .sort((a, b) => b.days - a.days),
        },
      });
    } catch (error) {
      this.logger.error(
        `Không gửi được thông báo áp file Kế hoạch SX "${fileName}": ${(error as Error).message}`,
      );
    }
  }
}
