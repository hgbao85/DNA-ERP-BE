import { ConflictException } from '@nestjs/common';
import { CutPlanSource } from '../../../generated/prisma/client';
import type { PrismaServiceType, PrismaTx } from '../../../prisma/prisma.service';
import { workshopLabel } from '../steel-stock-lengths.util';

/**
 * Bảng cắt lấy từ đâu, theo TỪNG XƯỞNG (29/12/2026, quản lý chốt: trước mắt chỉ Phú An chạy tool): xưởng IMPORT thì thống kê Phôi nhập
 * file, xưởng còn lại ERP tự tính. Đọc mỗi lần nên Admin gạt ở Cấu hình hệ thống là có hiệu lực ngay.
 */
const SYSTEM_CONFIG_ID = 1;

type Db = Pick<PrismaServiceType, 'systemConfig' | 'workshop'> | PrismaTx;

/** Đọc `SystemConfig.cutPlanSourceByWorkshop` (`{ [Workshop.code]: 'SOLVER' | 'IMPORT' }`); dữ liệu sai thì bỏ qua. */
export function parseCutPlanSourceByWorkshop(raw: unknown): Record<string, CutPlanSource> {
  const out: Record<string, CutPlanSource> = {};
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [code, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === CutPlanSource.SOLVER || value === CutPlanSource.IMPORT) out[code] = value;
  }
  return out;
}

async function loadSourceByCode(db: Db): Promise<Record<string, CutPlanSource>> {
  const config = await db.systemConfig.findUnique({
    where: { id: SYSTEM_CONFIG_ID },
    select: { cutPlanSourceByWorkshop: true },
  });
  return parseCutPlanSourceByWorkshop(config?.cutPlanSourceByWorkshop);
}

const hasImport = (byCode: Record<string, CutPlanSource>) =>
  Object.values(byCode).includes(CutPlanSource.IMPORT);

/** Nguồn bảng cắt của 1 xưởng; `null` = chưa biết xưởng nên coi như ERP tự tính. */
export async function loadCutPlanSource(db: Db, workshopId: bigint | null): Promise<CutPlanSource> {
  if (workshopId == null) return CutPlanSource.SOLVER;
  const byCode = await loadSourceByCode(db);
  if (!hasImport(byCode)) return CutPlanSource.SOLVER;
  const workshop = await db.workshop.findUnique({
    where: { id: workshopId },
    select: { code: true },
  });
  return (workshop && byCode[workshop.code]) ?? CutPlanSource.SOLVER;
}

export interface CutSourceWorkshop {
  id: bigint;
  code: string;
  name: string;
  source: CutPlanSource;
}

export interface CutPlanSources {
  /** Xưởng đang dùng. */
  workshops: CutSourceWorkshop[];
  /** Kể cả xưởng đã ngừng; `null` hoặc xưởng lạ = ERP tự tính. */
  of(workshopId: bigint | null): CutPlanSource;
  /** Còn xưởng đang dùng nào để ERP tự tính. */
  anySolver: boolean;
  anyImport: boolean;
}

/** Nguồn bảng cắt của mọi xưởng, nạp 1 lần cho danh sách nhiều lệnh / phương án. */
export async function loadCutPlanSources(db: Db): Promise<CutPlanSources> {
  const byCode = await loadSourceByCode(db);
  const rows = await db.workshop.findMany({
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    select: { id: true, code: true, name: true, isActive: true },
  });
  const all = rows.map((w) => ({ ...w, source: byCode[w.code] ?? CutPlanSource.SOLVER }));
  const sourceById = new Map(all.map((w) => [w.id, w.source]));
  const workshops = all
    .filter((w) => w.isActive)
    .map(({ id, code, name, source }) => ({ id, code, name, source }));
  return {
    workshops,
    of: (workshopId) =>
      (workshopId == null ? undefined : sourceById.get(workshopId)) ?? CutPlanSource.SOLVER,
    anySolver: workshops.length === 0 || workshops.some((w) => w.source === CutPlanSource.SOLVER),
    anyImport: workshops.some((w) => w.source === CutPlanSource.IMPORT),
  };
}

/** Tên mục menu KHSX / QLSX, khớp FE. Hai cách lấy bảng cắt chạy song song nên tên màn không đổi theo xưởng. */
export const CUT_SCREEN_NAME = 'Tối ưu cắt sắt';

export const ISSUED_MESSAGE = 'Lệnh đã xuất sắt, giữ bảng cắt cũ';
export const CHANGED_AFTER_IMPORT_MESSAGE =
  'Lệnh vừa đổi sau khi nhập bảng cắt này - thống kê Phôi nhập lại rồi mới dùng được';

export const FINISHED_INVOICE_MESSAGE = 'Lệnh đã huỷ hoặc đã xong, giữ bảng cắt cũ';

/** Phiếu kho chờ ký ghi số cây theo bảng cũ, đổi bảng lúc này là xuất lệch. Xác nhận phiếu = đã xuất sắt, lệnh giữ bảng cũ. */
export const pendingSlipMessage = (codes: readonly string[]): string =>
  `Lệnh có phiếu kho ${codes.join(', ')} đang chờ ký nên chưa đổi bảng cắt được - nhờ thủ kho xác nhận hoặc huỷ phiếu trước`;

/** Bảng nhập lại không còn dùng được: lệnh vừa xuất sắt, huỷ SKU hoặc đổi trong lúc bảng chờ duyệt. */
export class ImportOutdatedException extends ConflictException {}

/** 409 khi gọi một đường ERP tự tính cắt cho xưởng đang nhập bảng cắt từ tool; `null` = mọi xưởng đều đang nhập. */
export function cutImportModeMessage(workshopName: string | null): string {
  const who = workshopName == null ? 'Các xưởng đều' : workshopLabel(workshopName);
  return `${who} đang nhập bảng cắt từ tool nên ERP không tự tính cắt - thống kê Phôi nhập ở mục "Nhập bảng cắt"`;
}

/** Đường ra khi phương án cắt không dùng được nữa: "Tính lại" hoặc nhập lại bảng cắt, tuỳ xưởng. */
export function recutHint(source: CutPlanSource): string {
  return source === CutPlanSource.IMPORT
    ? 'thống kê Phôi nhập lại bảng cắt ở mục "Nhập bảng cắt"'
    : 'vào Cắt sắt bấm Tính lại';
}
