import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { spanDays, vnDayKey, vnDayStart } from '../../common/utils/floor-stats.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';

/** Tối đa 62 ngày một lần xem (khoảng đủ cho 1 kỳ lương, chặn kéo quá nhiều dòng). */
export const MY_FG_OUTPUT_MAX_DAYS = 62;
const DEFAULT_DAYS = 7;
const ROW_LIMIT = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type FgOutputKind = 'TRANSFER_CHECK' | 'PACKAGING';

export interface MyFgOutputRow {
  kind: FgOutputKind;
  at: Date;
  piCode: string | null;
  sku: string;
  pieceName: string | null;
  qty: number;
  enteredByName: string;
}

const fullName = (u: { firstName: string; lastName: string }) =>
  `${u.lastName} ${u.firstName}`.trim();
const enteredBySelect = { select: { firstName: true, lastName: true } } as const;
const itemSelect = {
  select: {
    mfgProduct: { select: { factoryCode: true } },
    productionInvoice: { select: { code: true } },
  },
} as const;

/**
 * "Sản lượng của tôi" của công nhân tổ Chuyền kiểm / Đóng gói (09/12/2026, CK / ĐG ghi tên): công nhân KHÔNG tự báo, thủ kho thành
 * phẩm nhập thay và chọn tên công nhân đã làm (workerId). Chỉ ĐỌC: các dòng chuyền kiểm / đóng gói có workerId = người đăng nhập,
 * kèm tên người nhập (checkedBy / packedBy).
 */
@Injectable()
export class FloorFgOutputService {
  constructor(@Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType) {}

  async myFgOutput(userId: string, from?: string, to?: string) {
    const toDay = to ?? vnDayKey(new Date());
    const toStart = vnDayStart(toDay);
    if (!toStart) throw new BadRequestException('Đến ngày không hợp lệ (YYYY-MM-DD)');
    const fromDay = from ?? vnDayKey(new Date(toStart.getTime() - (DEFAULT_DAYS - 1) * DAY_MS));
    const fromStart = vnDayStart(fromDay);
    if (!fromStart) throw new BadRequestException('Từ ngày không hợp lệ (YYYY-MM-DD)');
    const span = spanDays(fromDay, toDay);
    if (span < 1) throw new BadRequestException('Từ ngày phải trước hoặc bằng đến ngày');
    if (span > MY_FG_OUTPUT_MAX_DAYS) {
      throw new BadRequestException(`Chỉ xem tối đa ${MY_FG_OUTPUT_MAX_DAYS} ngày`);
    }
    const endExclusive = new Date(toStart.getTime() + DAY_MS);

    const checkWhere = { workerId: userId, checkedAt: { gte: fromStart, lt: endExclusive } };
    const packWhere = { workerId: userId, packedAt: { gte: fromStart, lt: endExclusive } };

    const [checks, packs, checkSum, packSum] = await Promise.all([
      this.prisma.transferCheckResult.findMany({
        where: checkWhere,
        orderBy: { checkedAt: 'desc' },
        take: ROW_LIMIT,
        select: {
          checkedQty: true,
          checkedAt: true,
          piece: { select: { name: true } },
          checkedBy: enteredBySelect,
          productionInvoiceItem: itemSelect,
        },
      }),
      this.prisma.packagingRecord.findMany({
        where: packWhere,
        orderBy: { packedAt: 'desc' },
        take: ROW_LIMIT,
        select: {
          boxesPacked: true,
          packedAt: true,
          packedBy: enteredBySelect,
          productionInvoiceItem: itemSelect,
        },
      }),
      // Tổng tính trên TOÀN khoảng (không bị cắt bởi giới hạn dòng).
      this.prisma.transferCheckResult.aggregate({ where: checkWhere, _sum: { checkedQty: true } }),
      this.prisma.packagingRecord.aggregate({ where: packWhere, _sum: { boxesPacked: true } }),
    ]);

    const rows: MyFgOutputRow[] = [
      ...checks.map((r): MyFgOutputRow => ({
        kind: 'TRANSFER_CHECK',
        at: r.checkedAt,
        piCode: r.productionInvoiceItem.productionInvoice?.code ?? null,
        sku: r.productionInvoiceItem.mfgProduct.factoryCode,
        pieceName: r.piece.name,
        qty: r.checkedQty,
        enteredByName: fullName(r.checkedBy),
      })),
      ...packs.map((r): MyFgOutputRow => ({
        kind: 'PACKAGING',
        at: r.packedAt,
        piCode: r.productionInvoiceItem.productionInvoice?.code ?? null,
        sku: r.productionInvoiceItem.mfgProduct.factoryCode,
        pieceName: null,
        qty: r.boxesPacked,
        enteredByName: fullName(r.packedBy),
      })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime());

    return {
      rows,
      totals: [
        {
          kind: 'TRANSFER_CHECK' as const,
          unit: 'mảnh' as const,
          qty: checkSum._sum.checkedQty ?? 0,
        },
        { kind: 'PACKAGING' as const, unit: 'thùng' as const, qty: packSum._sum.boxesPacked ?? 0 },
      ],
    };
  }
}
