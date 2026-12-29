import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { warehouseWhereForScope } from '../../common/utils/warehouse-family.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { ListStockQuantQueryDto } from './dto/list-stock-quant-query.dto';
import { StockQuantResponseDto } from './dto/stock-quant-response.dto';
import { FractionalStockQuantResponseDto } from './dto/fractional-stock-quant-response.dto';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import {
  DEFAULT_COUNTABLE_UNITS,
  isSteelBarMaterial,
  isWholeQty,
  materialRoundsUp,
} from '../../common/utils/countable-unit.util';
import { StockReservationsService } from './stock-reservations.service';

type StockQuantWithRefs = Prisma.StockQuantGetPayload<{
  include: {
    warehouse: true;
    material: true;
    segmentSpec: { include: { material: true } };
    piece: true;
    productVariant: true;
  };
}>;

/**
 * Cache số dư tồn kho, materialize từ StockLedger bằng trigger DB (fn_sync_stock_quant, xem
 * prisma/migrations/20260805120000_add_stock_ledger_core/migration.sql) - chỉ đọc, app không
 * bao giờ ghi bảng này trực tiếp. Dùng bởi bước "KHSX kiểm tra vật tư" (đọc nhanh, không phải
 * SUM() toàn bộ lịch sử stock_ledger mỗi lần hỏi).
 */
@Injectable()
export class StockQuantService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly stockReservationsService: StockReservationsService,
    // @Optional để test tự dựng provider khỏi khai báo; module là @Global nên app thật luôn có.
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  private async countableList(): Promise<readonly string[]> {
    return this.countableUnits ? await this.countableUnits.list() : DEFAULT_COUNTABLE_UNITS;
  }

  async findAll(
    query: ListStockQuantQueryDto,
    scope: string | null = null,
  ): Promise<StockQuantResponseDto[]> {
    const where: Prisma.StockQuantWhereInput = {
      // K5 16/11: thủ kho chỉ đọc tồn họ kho mình (trước đây đọc được tồn mọi kho).
      warehouse: warehouseWhereForScope(scope),
      warehouseId: query.warehouseId ? parseBigIntId(query.warehouseId) : undefined,
      materialId: query.materialId ? parseBigIntId(query.materialId) : undefined,
      segmentSpecId: query.segmentSpecId ? parseBigIntId(query.segmentSpecId) : undefined,
      pieceId: query.pieceId ? parseBigIntId(query.pieceId) : undefined,
      productVariantId: query.productVariantId ? parseBigIntId(query.productVariantId) : undefined,
    };

    const rows = await this.prisma.stockQuant.findMany({
      where,
      include: {
        warehouse: true,
        material: true,
        segmentSpec: { include: { material: true } },
        piece: true,
        productVariant: true,
      },
      orderBy: { id: 'asc' },
    });

    // K5 16/11: phần đang giữ lấy 1 lần cho mọi dòng (trước đây 2 câu truy vấn MỖI dòng).
    const reserved = await this.stockReservationsService.getReservedQtyMap(
      rows.flatMap((r) =>
        r.materialId ? [{ warehouseId: r.warehouseId, materialId: r.materialId }] : [],
      ),
    );
    return rows.map((r) => this.toResponseDto(r, reserved));
  }

  /**
   * 22/12/2026: tồn LẺ của vật tư tính theo đơn vị đếm (kho thật, theo phạm vi kho của người xem) cho thủ kho kiểm đếm rồi chỉnh
   * về số nguyên. Chỉ vật tư `materialRoundsUp` (sắt cây không thuộc việc này); gợi ý = số nguyên gần nhất.
   */
  async findFractional(scope: string | null = null): Promise<FractionalStockQuantResponseDto[]> {
    const countableList = await this.countableList();
    const rows = await this.prisma.stockQuant.findMany({
      where: {
        materialId: { not: null },
        warehouse: { ...(warehouseWhereForScope(scope) ?? {}), isVirtual: false },
      },
      include: {
        warehouse: true,
        material: { include: { materialGroup: { select: { systemKey: true } } } },
        segmentSpec: { include: { material: true } },
        piece: true,
        productVariant: true,
      },
      orderBy: { id: 'asc' },
    });
    const candidates = rows.filter((r) => {
      if (!r.material || isWholeQty(r.qty.toNumber())) return false;
      return materialRoundsUp(
        {
          unit: r.material.unit,
          purchaseRoundUp: r.material.purchaseRoundUp,
          stockLengthMm: r.stockLengthMm > 0 ? r.stockLengthMm : null,
          isSteelBar: isSteelBarMaterial({
            groupSystemKey: r.material.materialGroup?.systemKey,
            steelSubGroup: r.material.steelSubGroup,
          }),
        },
        countableList,
      );
    });
    const reserved = await this.stockReservationsService.getReservedQtyMap(
      candidates.flatMap((r) =>
        r.materialId ? [{ warehouseId: r.warehouseId, materialId: r.materialId }] : [],
      ),
    );
    return candidates.map((r) => {
      const dto = this.toResponseDto(r, reserved);
      return new FractionalStockQuantResponseDto({
        warehouseId: dto.warehouseId,
        warehouseCode: dto.warehouseCode,
        materialId: r.materialId!.toString(),
        materialCode: r.material!.code,
        materialName: r.material!.name,
        unit: r.material!.unit,
        spec: dto.spec,
        stockLengthMm: dto.stockLengthMm,
        qty: dto.qty,
        availableQty: dto.availableQty,
        suggestedQty: Math.round(dto.qty),
      });
    });
  }

  private toResponseDto(
    row: StockQuantWithRefs,
    reserved: Map<string, number>,
  ): StockQuantResponseDto {
    const qty = row.qty.toNumber();
    // Vấn đề #13 audit 26/08 - reservation (cắt sắt/chuyển kho nội bộ) chỉ khoá theo materialId
    // (xem schema StockReservation/WarehouseTransferReservation), nên dòng segmentSpec/piece/
    // productVariant KHÔNG có khái niệm "đã giữ chỗ" - available luôn === qty, không gọi
    // getAvailableQty() (hàm này bắt buộc materialId: bigint, không nhận null).
    // Cùng công thức getAvailableQty(), không loại PI nào. 17/11/2026 (lỗi C3): trừ giữ chỗ cắt sắt của ĐÚNG ô chiều dài cây
    // của dòng (row.stockLengthMm) + giữ chỗ chuyển kho - trước đây chỉ trừ ô 0 nên cột "Khả dụng" của sắt bằng tồn.
    // Vật tư xuất dùng chung (28/12/2026): chỉ trừ hàng trên phiếu chuyển kho, cùng phép tính lúc xuất / chuyển (getSharedIssueQty).
    const heldQty = !row.materialId
      ? 0
      : row.material?.sharedIssue
        ? (reserved.get(
            StockReservationsService.reservedKey(row.warehouseId, row.materialId, row.spec),
          ) ?? 0)
        : StockReservationsService.reservedFor(
            reserved,
            row.warehouseId,
            row.materialId,
            row.spec,
            row.stockLengthMm,
          );
    const availableQty = row.materialId
      ? Math.max(0, Math.round((qty - heldQty) * 1e4) / 1e4 + 0)
      : qty;
    return new StockQuantResponseDto({
      id: row.id.toString(),
      warehouseId: row.warehouseId.toString(),
      warehouseCode: row.warehouse.code,
      materialId: row.materialId?.toString() ?? null,
      materialCode: row.material?.code ?? null,
      segmentSpecId: row.segmentSpecId?.toString() ?? null,
      segmentSpecLabel: row.segmentSpec
        ? `${row.segmentSpec.material.code} @ ${Number(row.segmentSpec.cutLengthMm)}mm`
        : null,
      pieceId: row.pieceId?.toString() ?? null,
      pieceCode: row.piece?.code ?? null,
      pieceName: row.piece?.name ?? null,
      productVariantId: row.productVariantId?.toString() ?? null,
      productVariantLabel: row.productVariant?.description ?? row.productVariant?.colorCode ?? null,
      stockLengthMm: row.stockLengthMm,
      spec: row.spec,
      segmentSteps: row.segmentSteps,
      qty,
      availableQty,
      updatedAt: row.updatedAt,
    });
  }
}
