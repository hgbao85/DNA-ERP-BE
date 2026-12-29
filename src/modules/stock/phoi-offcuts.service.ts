import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import {
  PermissionAction,
  Prisma,
  StockLedgerRefType,
  WarehouseKind,
} from '../../generated/prisma/client';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import {
  assertSameIdempotentRequest,
  lockIdempotencyKey,
  normalizeIdempotencyKey,
} from '../../common/utils/idempotency.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { loadPhoiStatsAccess } from '../../common/utils/phoi-stats-access.util';
import { SOFTWARE_STEEL_WHERE } from '../../common/utils/software-steel.util';
import { warehouseWhereForScope } from '../../common/utils/warehouse-family.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/realtime.service';
import { steelLabel } from '../cutting-proposals/cut-import/cut-steel-match.util';
import { CUT_STOCK_LENGTH_MAX_MM } from '../cutting-proposals/cut-import/cut-import.types';
import { STOCK_LENGTH_STEP_MM } from '../cutting-proposals/steel-stock-lengths.util';
import {
  AddOffcutsDto,
  CountOffcutDto,
  MAX_OFFCUT_LINES,
  OffcutLineDto,
  PhoiOffcutsResponse,
} from './dto/phoi-offcuts.dto';
import { StockLedgerService } from './stock-ledger.service';
import { StockReservationsService } from './stock-reservations.service';

const SYSTEM_CONFIG_ID = 1;
/** Kho ảo "Cân đối tồn kho", đối ứng của mọi bút toán nhập tay. */
const ADJUST_WAREHOUSE_CODE = 'OPENING_BALANCE';
const STOCK_UPDATE = `${PERMISSION_MODULES.STOCK}:${PermissionAction.UPDATE}`;
/** Nằm trong Idempotency-Key của mọi bút toán nhập khúc thừa; nhờ vậy biết ô tồn nào còn bao nhiêu khúc thừa. */
const OFFCUT_KEY = ':offcut:';

export const OFFCUT_FORBIDDEN_MESSAGE =
  'Chỉ thống kê tổ Phôi, thủ kho Phôi hoặc Admin được nhập khúc thừa';
export const OFFCUT_NO_OWN_STEEL_MESSAGE =
  'Xưởng của bạn lấy sắt từ kho xưởng khác nên không nhập khúc thừa ở đây';

export interface OffcutActor {
  id: string;
  permissions: string[];
  warehouseScope: string | null;
}

interface PhoiWarehouse {
  id: bigint;
  code: string;
  name: string;
  workshopId: bigint | null;
}

interface Editable {
  warehouses: PhoiWarehouse[];
  /** false: chỉ đếm lại được phần khúc thừa nhập ở đây, không đụng cây nguyên mua về. */
  countsAnyBar: boolean;
  isPhoiStats: boolean;
}

interface Cell {
  warehouseId: bigint;
  materialId: bigint;
  stockLengthMm: number;
}

const mm = (n: number) => n.toLocaleString('vi-VN');
const cellKey = (c: Cell) => `${c.warehouseId}:${c.materialId}:${c.stockLengthMm}`;

/**
 * Khúc thừa xưởng giữ lại sau khi cắt (quản lý chốt 28/12/2026): thống kê Phôi tự nhập tay vào kho Phôi. Lưu thành CÂY LẺ (tồn loại sắt
 * theo chiều dài, bội 50 mm) vì phần cắt chỉ đọc được dạng này. Đoạn cắt dư đã tự vào tồn đoạn sau KCS nên không nhập ở đây.
 */
@Injectable()
export class PhoiOffcutsService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly stockLedger: StockLedgerService,
    private readonly reservations: StockReservationsService,
    private readonly realtime: RealtimeService,
  ) {}

  async list(actor: OffcutActor): Promise<PhoiOffcutsResponse> {
    const [warehouses, standards] = await Promise.all([
      this.phoiWarehouses(),
      this.standardLengths(),
    ]);
    const editable = await this.editableOf(actor, warehouses);
    const ownScope = warehouseWhereForScope(actor.warehouseScope);
    const [quants, steels] = await Promise.all([
      this.prisma.stockQuant.findMany({
        where: {
          warehouseId: { in: warehouses.map((w) => w.id) },
          // Thủ kho chỉ đọc tồn họ kho mình, như các màn tồn kho khác.
          warehouse: ownScope && {
            OR: [ownScope, { id: { in: editable.warehouses.map((w) => w.id) } }],
          },
          material: SOFTWARE_STEEL_WHERE,
          stockLengthMm: { gt: 0, notIn: standards },
          spec: '',
          qty: { gt: 0 },
        },
        select: {
          warehouseId: true,
          stockLengthMm: true,
          qty: true,
          warehouse: { select: { code: true, name: true } },
          material: { select: { id: true, name: true, spec: true } },
        },
      }),
      editable.warehouses.length > 0 ? this.steels() : [],
    ]);
    const editableIds = new Set(editable.warehouses.map((w) => w.id));
    const cells = quants.map((q) => ({
      warehouseId: q.warehouseId,
      materialId: q.material!.id,
      stockLengthMm: q.stockLengthMm,
    }));
    const [held, offcuts] = await Promise.all([
      this.reservations.getReservedQtyMap(cells),
      this.offcutsLeft(
        editable.countsAnyBar ? [] : cells.filter((c) => editableIds.has(c.warehouseId)),
      ),
    ]);
    const rows = quants.map((q, i) => {
      const { warehouseId, materialId, stockLengthMm } = cells[i];
      return {
        warehouseId: warehouseId.toString(),
        warehouseCode: q.warehouse.code,
        warehouseName: q.warehouse.name,
        materialId: materialId.toString(),
        label: labelOf(q.material!),
        stockLengthMm,
        qty: q.qty.toNumber(),
        heldQty: StockReservationsService.reservedFor(
          held,
          warehouseId,
          materialId,
          '',
          stockLengthMm,
        ),
        canCount:
          editableIds.has(warehouseId) &&
          (editable.countsAnyBar || (offcuts.get(cellKey(cells[i])) ?? 0) > 0),
      };
    });
    return {
      editableWarehouses: editable.warehouses.map(({ id, code, name }) => ({
        id: id.toString(),
        code,
        name,
      })),
      steels: steels.map((s) => ({ id: s.id.toString(), label: labelOf(s) })),
      rows: rows.sort(
        (a, b) => a.label.localeCompare(b.label, 'vi') || b.stockLengthMm - a.stockLengthMm,
      ),
    };
  }

  async add(
    dto: AddOffcutsDto,
    rawKey: string | undefined,
    actor: OffcutActor,
  ): Promise<{ saved: number }> {
    const key = normalizeIdempotencyKey(rawKey, true);
    const { warehouse } = await this.assertEditable(dto.warehouseId, actor);
    const lines = mergeLines(dto.lines);
    await this.assertLines(lines);
    const from = await this.adjustWarehouseId();
    const note = dto.note ? `Khúc thừa giữ lại: ${dto.note}` : 'Khúc thừa giữ lại';
    // Mỗi dòng 1 bút toán nên mỗi dòng 1 khoá con; đọc đủ mọi khoá con để lần gửi lại bớt / thêm dòng cũng bị phát hiện.
    const lineKeys = Array.from(
      { length: MAX_OFFCUT_LINES },
      (_, i) => `${key}${OFFCUT_KEY}${i + 1}`,
    );

    const written = await this.prisma.$transaction(async (tx) => {
      await lockIdempotencyKey(tx, 'stock_ledger', key);
      const before = await tx.stockLedger.findMany({
        where: { idempotencyKey: { in: lineKeys } },
        select: {
          toWarehouseId: true,
          materialId: true,
          stockLengthMm: true,
          qty: true,
          createdById: true,
        },
      });
      if (before.length > 0) {
        assertSameIdempotentRequest(
          before,
          lines.map((l) => ({
            toWarehouseId: warehouse.id,
            materialId: l.materialId,
            stockLengthMm: l.stockLengthMm,
            qty: l.barCount,
            createdById: actor.id,
          })),
        );
        return false;
      }
      for (const [i, line] of lines.entries()) {
        await this.stockLedger.postEntry(
          {
            fromWarehouseId: from,
            toWarehouseId: warehouse.id,
            materialId: BigInt(line.materialId),
            stockLengthMm: line.stockLengthMm,
            qty: line.barCount,
            refType: StockLedgerRefType.ADJUST,
            note,
            createdById: actor.id,
            idempotencyKey: lineKeys[i],
          },
          tx,
        );
      }
      return true;
    });
    if (written) {
      for (const materialId of new Set(lines.map((l) => l.materialId))) {
        this.realtime.publishEntityChanged({
          entity: 'STOCK',
          entityId: materialId,
          action: 'ADJUSTED',
          actorId: actor.id,
        });
      }
    }
    return { saved: lines.length };
  }

  /** Đếm lại 1 ô cây lẻ: người nhập gửi SỐ ĐẾM, sổ kho ghi phần chênh. */
  async count(dto: CountOffcutDto, rawKey: string | undefined, actor: OffcutActor): Promise<void> {
    const key = normalizeIdempotencyKey(rawKey, true);
    const { warehouse, countsAnyBar } = await this.assertEditable(dto.warehouseId, actor);
    const materialId = parseBigIntId(dto.materialId);
    const [steel, standards] = await Promise.all([
      this.prisma.material.findFirst({
        where: { id: materialId, ...SOFTWARE_STEEL_WHERE },
        select: { id: true, name: true, spec: true },
      }),
      this.standardLengths(),
    ]);
    if (!steel) throw new BadRequestException('Không tìm thấy loại sắt này - tải lại trang');
    assertNotStandard(labelOf(steel), dto.stockLengthMm, standards);
    const cell = { warehouseId: warehouse.id, materialId, stockLengthMm: dto.stockLengthMm };
    const { countedBarCount: counted, expectedBarCount: expected } = dto;
    const delta = Math.round((counted - expected) * 1e4) / 1e4;
    // Phần thống kê đếm tăng cũng là khúc thừa nhập ở đây, sau này bớt lại được.
    const ledgerKey = countsAnyBar ? key : `${key}${OFFCUT_KEY}count`;
    if (!countsAnyBar) {
      await this.assertCountsOwnOffcuts(cell, labelOf(steel), expected, -delta, ledgerKey);
    }
    if (delta === 0) return this.assertUnchanged(cell, expected);
    const adjustId = await this.adjustWarehouseId();
    await this.stockLedger.adjust(
      {
        fromWarehouseId: (delta > 0 ? adjustId : warehouse.id).toString(),
        toWarehouseId: (delta > 0 ? warehouse.id : adjustId).toString(),
        materialId: dto.materialId,
        stockLengthMm: dto.stockLengthMm,
        spec: '',
        qty: Math.abs(delta),
        note: `Đếm lại cây lẻ: ${expected} → ${counted}. ${dto.note}`,
        expectedWarehouseId: warehouse.id.toString(),
        expectedCurrentQty: expected,
      },
      ledgerKey,
      actor.id,
      null,
    );
  }

  /** Thống kê không đụng cây nguyên mua về: ô phải còn khúc thừa, bớt không quá số đó. Lần gửi lại của lần bớt đã ghi thì cho qua. */
  private async assertCountsOwnOffcuts(
    cell: Cell,
    label: string,
    expected: number,
    removed: number,
    ledgerKey: string,
  ): Promise<void> {
    const left = (await this.offcutsLeft([cell])).get(cellKey(cell)) ?? 0;
    if (left > 0 && removed <= left) return;
    const replay = await this.prisma.stockLedger.findUnique({
      where: { idempotencyKey: ledgerKey },
      select: { id: true },
    });
    if (replay) return;
    // Số trên màn đã cũ thì phần được bớt cũng tính sai: bảo tải lại trước.
    await this.assertUnchanged(cell, expected);
    const what = `${label} ${mm(cell.stockLengthMm)} mm`;
    throw new ForbiddenException(
      left > 0
        ? `${what}: ở đây chỉ bớt được tối đa ${mm(left)} khúc thừa đã nhập, còn lại là cây nguyên - nhờ thủ kho Phôi kiểm kê`
        : `${what} là cây nguyên - nhờ thủ kho Phôi kiểm kê`,
    );
  }

  /** Kho Phôi mà phần cắt đọc cây lẻ. Xưởng gia công ngoài lấy sắt ở kho xưởng cấp nên không có mặt ở đây. */
  private phoiWarehouses(): Promise<PhoiWarehouse[]> {
    return this.prisma.warehouse.findMany({
      where: {
        kind: WarehouseKind.PHOI,
        isVirtual: false,
        isActive: true,
        deletedAt: null,
        workshop: { is: { isOutsourced: false } },
      },
      select: { id: true, code: true, name: true, workshopId: true },
      orderBy: { id: 'asc' },
    });
  }

  /** Admin: mọi kho. Thủ kho đang làm ở kho Phôi: đúng kho đó. Thống kê tổ Phôi: kho Phôi của xưởng mình, không rõ xưởng thì mọi kho. */
  private async editableOf(actor: OffcutActor, warehouses: PhoiWarehouse[]): Promise<Editable> {
    const access = await loadPhoiStatsAccess(this.prisma, actor.id);
    const isPhoiStats = access !== null;
    if (access?.isAdmin) return { warehouses, countsAnyBar: true, isPhoiStats };
    const own = warehouses.filter((w) => w.code === actor.warehouseScope);
    if (own.length > 0 && actor.permissions.includes(STOCK_UPDATE)) {
      return { warehouses: own, countsAnyBar: true, isPhoiStats };
    }
    if (!access) return { warehouses: [], countsAnyBar: false, isPhoiStats };
    const workshopId = access.workshopId ?? (await this.workshopOfScope(actor.warehouseScope));
    return {
      warehouses:
        workshopId === null ? warehouses : warehouses.filter((w) => w.workshopId === workshopId),
      countsAnyBar: false,
      isPhoiStats,
    };
  }

  private async workshopOfScope(warehouseScope: string | null): Promise<bigint | null> {
    if (!warehouseScope) return null;
    const warehouse = await this.prisma.warehouse.findUnique({
      where: { code: warehouseScope },
      select: { workshopId: true },
    });
    return warehouse?.workshopId ?? null;
  }

  /**
   * Số khúc thừa nhập ở màn này còn lại trong từng ô. Sổ kho không ghi cây lấy ra là khúc thừa hay cây mua về cùng dài, nên coi mọi lần lấy ra
   * (xuất, kiểm kê) là lấy khúc thừa trước: thống kê không bao giờ bớt nhầm vào cây mua về.
   */
  private async offcutsLeft(cells: Cell[]): Promise<Map<string, number>> {
    const left = new Map(cells.map((c) => [cellKey(c), 0]));
    if (cells.length === 0) return left;
    const warehouseId = { in: cells.map((c) => c.warehouseId) };
    const rows = await this.prisma.stockLedger.findMany({
      where: {
        materialId: { in: cells.map((c) => c.materialId) },
        stockLengthMm: { in: cells.map((c) => c.stockLengthMm) },
        spec: '',
        OR: [
          { fromWarehouseId: warehouseId },
          { toWarehouseId: warehouseId, idempotencyKey: { contains: OFFCUT_KEY } },
        ],
      },
      orderBy: { id: 'asc' },
      select: {
        fromWarehouseId: true,
        toWarehouseId: true,
        materialId: true,
        stockLengthMm: true,
        qty: true,
        idempotencyKey: true,
      },
    });
    for (const r of rows) {
      const bar = { materialId: r.materialId!, stockLengthMm: r.stockLengthMm };
      const taken = cellKey({ ...bar, warehouseId: r.fromWarehouseId });
      const added = cellKey({ ...bar, warehouseId: r.toWarehouseId });
      const qty = r.qty.toNumber();
      if (left.has(taken)) left.set(taken, Math.max(0, left.get(taken)! - qty));
      if (left.has(added) && r.idempotencyKey?.includes(OFFCUT_KEY)) {
        left.set(added, left.get(added)! + qty);
      }
    }
    return left;
  }

  private async assertEditable(
    warehouseId: string,
    actor: OffcutActor,
  ): Promise<{ warehouse: PhoiWarehouse; countsAnyBar: boolean }> {
    const { warehouses, countsAnyBar, isPhoiStats } = await this.editableOf(
      actor,
      await this.phoiWarehouses(),
    );
    if (warehouses.length === 0) {
      throw new ForbiddenException(
        isPhoiStats ? OFFCUT_NO_OWN_STEEL_MESSAGE : OFFCUT_FORBIDDEN_MESSAGE,
      );
    }
    const warehouse = warehouses.find((w) => w.id.toString() === warehouseId);
    if (!warehouse) {
      throw new ForbiddenException(
        `Bạn chỉ nhập khúc thừa được ở ${warehouses.map((w) => w.name).join(', ')}`,
      );
    }
    return { warehouse, countsAnyBar };
  }

  /** Sắt đang dùng để ở kho Phôi. Kho của vật tư là kho mặc định; mỗi xưởng dùng kho Phôi riêng của mình cho cùng loại sắt. */
  private steels(ids?: bigint[]) {
    return this.prisma.material.findMany({
      where: {
        ...SOFTWARE_STEEL_WHERE,
        ...(ids ? { id: { in: ids } } : {}),
        isActive: true,
        deletedAt: null,
        warehouse: { is: { kind: WarehouseKind.PHOI } },
      },
      select: { id: true, name: true, spec: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  private async assertLines(lines: OffcutLineDto[]): Promise<void> {
    const [steels, standards] = await Promise.all([
      this.steels([...new Set(lines.map((l) => BigInt(l.materialId)))]),
      this.standardLengths(),
    ]);
    const labels = new Map(steels.map((s) => [s.id.toString(), labelOf(s)]));
    for (const { materialId, stockLengthMm } of lines) {
      const label = labels.get(materialId);
      if (label === undefined) {
        throw new BadRequestException(
          'Có loại sắt không còn dùng ở kho Phôi - tải lại trang rồi chọn lại',
        );
      }
      if (stockLengthMm % STOCK_LENGTH_STEP_MM !== 0 || stockLengthMm > CUT_STOCK_LENGTH_MAX_MM) {
        throw new BadRequestException(
          `${label}: khúc thừa lưu theo bội ${STOCK_LENGTH_STEP_MM} mm, dài nhất ${mm(CUT_STOCK_LENGTH_MAX_MM)} mm (đang nhập ${mm(stockLengthMm)} mm)`,
        );
      }
      assertNotStandard(label, stockLengthMm, standards);
    }
  }

  private async standardLengths(): Promise<number[]> {
    const config = await this.prisma.systemConfig.findUniqueOrThrow({
      where: { id: SYSTEM_CONFIG_ID },
      select: { solverStockLengths: true },
    });
    const raw = config.solverStockLengths;
    return Array.isArray(raw) ? raw.filter((v): v is number => Number.isInteger(v)) : [];
  }

  private async adjustWarehouseId(): Promise<bigint> {
    const row = await this.prisma.warehouse.findUniqueOrThrow({
      where: { code: ADJUST_WAREHOUSE_CODE },
      select: { id: true },
    });
    return row.id;
  }

  private async assertUnchanged(cell: Cell, expected: number): Promise<void> {
    const quant = await this.prisma.stockQuant.findFirst({
      where: { ...cell, spec: '' },
      select: { qty: true },
    });
    const current = quant?.qty.toNumber() ?? 0;
    if (current !== expected) {
      throw new ConflictException(
        `Tồn vừa đổi (đang là ${current}, bạn thấy ${expected}) - tải lại trang rồi nhập lại`,
      );
    }
  }
}

function labelOf(m: Pick<Prisma.MaterialModel, 'id' | 'name' | 'spec'>): string {
  return steelLabel({ materialId: m.id.toString(), name: m.name, spec: m.spec });
}

/** Trùng loại sắt + chiều dài thì cộng gộp; xếp cố định để hai lượt nhập cùng lúc khoá ô tồn theo cùng thứ tự. */
function mergeLines(lines: OffcutLineDto[]): OffcutLineDto[] {
  const merged = new Map<string, OffcutLineDto>();
  for (const line of lines) {
    const id = parseBigIntId(line.materialId).toString();
    const key = `${id}:${line.stockLengthMm}`;
    const barCount = (merged.get(key)?.barCount ?? 0) + line.barCount;
    merged.set(key, { materialId: id, stockLengthMm: line.stockLengthMm, barCount });
  }
  return [...merged.values()].sort(
    (a, b) => Number(a.materialId) - Number(b.materialId) || a.stockLengthMm - b.stockLengthMm,
  );
}

function assertNotStandard(label: string, stockLengthMm: number, standards: number[]): void {
  if (standards.includes(stockLengthMm)) {
    throw new BadRequestException(
      `${label}: ${mm(stockLengthMm)} mm là cây chuẩn, không phải khúc thừa`,
    );
  }
}
