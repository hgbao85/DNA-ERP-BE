import {
  CutBundleStatus,
  MfgStage,
  PieceStepBundleStatus,
  Prisma,
  ProcessStep,
  ProductionBatchStatus,
  ProductionOrderFloorStage,
  StepBundleStatus,
} from '../../src/generated/prisma/client';
import {
  DATA_HEALTH_CHECKS,
  DataHealthCheck,
} from '../../src/modules/data-health/data-health.checks';
import { PrismaServiceType } from '../../src/prisma/prisma.service';
import { Dh1Builder, HOUR, ago } from './data-health-dot1.fixture';
import { P1World, World } from './p1-kcs.fixture';

/**
 * Công cụ dựng dữ liệu + chạy phép kiểm cho test tích hợp "Kiểm tra dữ liệu" vòng 3 (21/12/2026), trên Postgres TEST thật.
 * Bọc P1World + Dh1Builder; dòng TỒN CHUNG (không gắn lệnh) P1World không tự dọn nên builder này ghi nhớ id và tự xoá
 * (`cleanup()` gọi TRƯỚC `Dh1Builder.cleanup()` và `P1World.cleanup()`).
 */

export type Row = Record<string, unknown>;

/** Hàm kiểu cũ + mới: phép kiểm chạy bằng hàm có thuộc tính `load` (kiểu cũ không có nên ép qua unknown). */
type CheckLoader = (db: unknown, now: Date) => Promise<Row[]>;

export const loadOf = (c: DataHealthCheck): CheckLoader | undefined =>
  (c as unknown as { load?: CheckLoader }).load;

/** Lấy câu SQL của phép kiểm; phép kiểm chạy bằng hàm không có SQL. Biên dịch được với kiểu cũ lẫn kiểu union mới. */
export function sqlOf(c: DataHealthCheck): Prisma.Sql {
  if ('sql' in c && c.sql) return c.sql;
  throw new Error(`${c.code} chạy bằng hàm, không có SQL`);
}

export function checkOf(code: string): DataHealthCheck {
  const check = DATA_HEALTH_CHECKS.find((c) => c.code === code);
  if (!check) throw new Error(`Không tìm thấy mã ${code} trong DATA_HEALTH_CHECKS`);
  return check;
}

/** Chạy 1 phép kiểm: có `load` thì `load(db, now)`, không thì `db.$queryRaw(sql)`. `db` có thể là prisma hoặc tx. */
export async function runCheck(
  db: Pick<PrismaServiceType, '$queryRaw'>,
  code: string,
  now: Date = new Date(),
): Promise<Row[]> {
  const check = checkOf(code);
  const load = loadOf(check);
  if (load) return load(db, now);
  return db.$queryRaw<Row[]>(sqlOf(check));
}

/** Giờ hiện tại của Postgres (timestamptz) - mốc đối chiếu không phụ thuộc đồng hồ máy chạy test. */
export async function dbNow(db: Pick<PrismaServiceType, '$queryRaw'>): Promise<Date> {
  const rows = await db.$queryRaw<{ t: Date }[]>`SELECT now() AS t`;
  return rows[0].t;
}

const VN_OFFSET = 7 * HOUR;
const pad2 = (n: number): string => String(n).padStart(2, '0');

/** `DD/MM/YYYY` theo giờ VN (UTC+7, không có giờ mùa hè). */
export function vnDate(d: Date): string {
  const v = new Date(d.getTime() + VN_OFFSET);
  return `${pad2(v.getUTCDate())}/${pad2(v.getUTCMonth() + 1)}/${v.getUTCFullYear()}`;
}

/** `DD/MM/YYYY HH:mm` theo giờ VN. */
export function vnDateTime(d: Date): string {
  const v = new Date(d.getTime() + VN_OFFSET);
  return `${vnDate(d)} ${pad2(v.getUTCHours())}:${pad2(v.getUTCMinutes())}`;
}

/** Số thứ tự ngày lịch VN (để tính số ngày giữa 2 mốc như SQL: ngày VN trừ ngày VN). */
export const vnDayNumber = (d: Date): number => Math.floor((d.getTime() + VN_OFFSET) / (24 * HOUR));

/** Chạy test sát nửa đêm VN làm `so_ngay` / ngày lập nhảy giữa lúc dựng và lúc đọc: dừng sớm, báo rõ. */
export function assertNotNearVnMidnight(now: Date = new Date()): void {
  const v = new Date(now.getTime() + VN_OFFSET);
  const minutes = v.getUTCHours() * 60 + v.getUTCMinutes();
  if (minutes >= 23 * 60 + 55 || minutes <= 5) {
    throw new Error(
      'Đang sát nửa đêm giờ VN (23:55 - 00:05): chạy lại sau 00:05 để ca ngày / số ngày không lệch.',
    );
  }
}

export const entityKeyOf = (r: Row): string => String(r.entity_key);

/** Dòng có `entity_key` = khoá (hoặc undefined). */
export const rowByKey = (rows: Row[], key: string): Row | undefined =>
  rows.find((r) => entityKeyOf(r) === key);

/** Các dòng đợt KCS (khoá `kcs:<TỔ>:pi:<piId>`) của 1 PI. */
export const kcsRowsOfPi = (rows: Row[], piId: bigint): Row[] =>
  rows.filter((r) => entityKeyOf(r).endsWith(`:pi:${piId}`));

export class Dh3Builder {
  private readonly poolBatchIds: bigint[] = [];
  private readonly poolBundleIds: bigint[] = [];
  private readonly paintFixed: bigint[] = [];

  constructor(
    private readonly prisma: PrismaServiceType,
    readonly w: P1World,
    readonly b: Dh1Builder,
  ) {}

  // ---------- đợt KCS theo lệnh ----------

  /** Lô mảnh (Phôi / Hàn / Sơn) có lần báo `hours` giờ trước; mặc định ĐANG MỞ. */
  async pieceBatch(
    world: World,
    hours: number,
    o: {
      stage?: MfgStage;
      status?: ProductionBatchStatus;
      pieceId?: bigint;
      qty?: number;
      at?: Date;
    } = {},
  ): Promise<{ batchId: bigint; reportId: bigint | null; at: Date }> {
    const at = o.at ?? ago(hours * HOUR);
    const r = await this.w.seedPieceBatch(world, {
      pieceId: o.pieceId ?? this.w.pieceHan,
      stage: o.stage ?? MfgStage.HAN,
      qty: o.qty ?? 1,
      status: o.status ?? ProductionBatchStatus.OPEN,
      withReport: true,
      reportAt: at,
    });
    return { ...r, at };
  }

  /** Đợt cắt ĐANG CUTTING báo `hours` giờ trước (có sổ báo). */
  async cutOpen(world: World, hours: number, at?: Date): Promise<bigint> {
    const issue = await this.w.newIssue(world.piId);
    const { bundleId } = await this.w.seedCutBundle(issue, world, {
      segs: [{ specId: this.w.spec441, qty: 1 }],
      status: CutBundleStatus.CUTTING,
      withReport: true,
      reportAt: at ?? ago(hours * HOUR),
    });
    return bundleId;
  }

  /** Đợt cắt đã chấm xong (QC_PASSED), sổ báo `hours` giờ trước. */
  async cutPassed(world: World, hours: number): Promise<bigint> {
    const issue = await this.w.newIssue(world.piId);
    const { bundleId } = await this.w.seedCutBundle(issue, world, {
      segs: [{ specId: this.w.spec441, qty: 1 }],
      status: CutBundleStatus.QC_PASSED,
      withReport: true,
      reportAt: ago(hours * HOUR),
    });
    return bundleId;
  }

  /** Nhóm công đoạn phụ CHƯA gom (đang mở), báo `hours` giờ trước; `orderId: null` = chưa gắn SKU. */
  async stepOpen(world: World, hours: number, orderId?: bigint | null): Promise<bigint> {
    const { batchId } = await this.w.seedStepBatch(world, {
      step: ProcessStep.UON,
      segs: [{ specId: this.w.spec355, qty: 1 }],
      orderId,
      createdAt: ago(hours * HOUR),
    });
    return batchId;
  }

  /** Nhóm công đoạn phụ đã chốt gửi KCS (không có lô con); `submittedAt` = `hours` giờ trước. */
  async stepBundle(world: World, hours: number, status: StepBundleStatus): Promise<bigint> {
    const id = await this.w.seedStepBundle(world, { step: ProcessStep.UON, status });
    await this.prisma.stepBundle.update({
      where: { id },
      data: { submittedAt: ago(hours * HOUR) },
    });
    return id;
  }

  /** Nhóm pat đã chốt (không lô con): `submittedAt` = `hours` giờ trước. */
  async pieceStepBundle(
    world: World,
    hours: number,
    status: PieceStepBundleStatus,
  ): Promise<bigint> {
    return (
      await this.prisma.pieceStepBundle.create({
        data: {
          productionOrderId: world.orderIds[0],
          pieceId: this.w.piecePat,
          step: ProcessStep.DAP,
          qty: 1,
          status,
          submittedAt: ago(hours * HOUR),
          submittedById: this.w.qlsx,
        },
      })
    ).id;
  }

  /** Lô tổ Gỗ (gửi KCS ngay lúc báo): reportedAt = `hours` giờ trước. */
  async goBatch(
    world: World,
    hours: number,
    status: ProductionBatchStatus = ProductionBatchStatus.AWAITING_QC,
  ): Promise<bigint> {
    return (
      await this.prisma.productionBatch.create({
        data: {
          stage: MfgStage.GO,
          productionOrderId: world.orderIds[0],
          pieceId: this.w.piecePhoi,
          reportedQty: 1,
          status,
          reportedById: this.w.workerA,
          reportedAt: ago(hours * HOUR),
        },
      })
    ).id;
  }

  // ---------- đợt TỒN CHUNG (PI null) ----------

  /** Nhóm chân nhôm / chốt tồn chung chưa gom của kho `warehouseId`, báo `hours` giờ trước. */
  async poolYieldOpen(warehouseId: bigint, hours: number): Promise<bigint> {
    const row = await this.prisma.materialYieldStepBatch.create({
      data: {
        productionInvoiceId: null,
        warehouseId,
        recipeId: this.w.recipeId,
        step: ProcessStep.CAT,
        qty: 1,
        reportedById: this.w.workerA,
        reportedAt: ago(hours * HOUR),
      },
    });
    this.poolBatchIds.push(row.id);
    return row.id;
  }

  /** Đợt chân nhôm / chốt tồn chung đã chốt gửi KCS (AWAITING_QC, không lô con), `hours` giờ trước. */
  async poolYieldBundle(warehouseId: bigint, hours: number): Promise<bigint> {
    const row = await this.prisma.materialYieldStepBundle.create({
      data: {
        productionInvoiceId: null,
        warehouseId,
        recipeId: this.w.recipeId,
        step: ProcessStep.CAT,
        qty: 1,
        status: PieceStepBundleStatus.AWAITING_QC,
        submittedAt: ago(hours * HOUR),
        submittedById: this.w.qlsx,
      },
    });
    this.poolBundleIds.push(row.id);
    return row.id;
  }

  // ---------- trạng thái SKU / mã lệnh ----------

  /** PI 1 SKU đã huỷ: lệnh SX CANCELLED, dòng lệnh có cancelledAt, floorStage `stage`. */
  async cancelledSkuPi(stage: ProductionOrderFloorStage = ProductionOrderFloorStage.PAUSED) {
    const world = await this.b.pi({ stages: [stage] });
    await this.prisma.productionOrder.update({
      where: { id: world.orderIds[0] },
      data: { status: 'CANCELLED' },
    });
    await this.b.setItem(world.itemIds[0], { cancelledAt: new Date() });
    return world;
  }

  /** Gán số LSX cho dòng lệnh (mã tự sinh theo `base` để không đụng unique; `suffix` thêm sau, vd khoảng trắng). */
  async setLsx(itemId: bigint, lsxCode: string): Promise<void> {
    await this.prisma.productionInvoiceItem.update({ where: { id: itemId }, data: { lsxCode } });
  }

  /** Cho `paintWorkshopId` của xưởng (cặp xưởng MỚI do test tạo); trả về cũ khi dọn. */
  async setPaintWorkshop(workshopId: bigint, paintWorkshopId: bigint): Promise<void> {
    await this.prisma.workshop.update({ where: { id: workshopId }, data: { paintWorkshopId } });
    this.paintFixed.push(workshopId);
  }

  /** Gọi TRƯỚC `Dh1Builder.cleanup()` và `P1World.cleanup()`. Mỗi bước tự bọc để 1 bước lỗi không chặn bước sau. */
  async cleanup(): Promise<void> {
    const p = this.prisma;
    const errors: unknown[] = [];
    const step = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        errors.push(e);
      }
    };
    if (this.poolBatchIds.length) {
      await step(() =>
        p.materialYieldStepBatch.deleteMany({ where: { id: { in: this.poolBatchIds } } }),
      );
    }
    if (this.poolBundleIds.length) {
      await step(() =>
        p.materialYieldStepBundle.deleteMany({ where: { id: { in: this.poolBundleIds } } }),
      );
    }
    for (const id of this.paintFixed) {
      await step(() => p.workshop.update({ where: { id }, data: { paintWorkshopId: null } }));
    }
    if (errors.length) throw errors[0];
  }
}
