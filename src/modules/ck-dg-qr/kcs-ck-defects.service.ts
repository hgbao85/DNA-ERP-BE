import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ProductionOrderFloorStage } from '../../generated/prisma/client';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { assertItemNotCancelled, assertPiHasActiveFloor } from '../../common/utils/floor-gate.util';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ProductionInvoicesService } from '../production-invoices/production-invoices.service';
import { CancelKcsCkDefectDto, RecordKcsCkDefectDto } from './dto/kcs-ck-defect.dto';

const PERSON = { select: { firstName: true, lastName: true, username: true } } as const;
type Person = { firstName: string; lastName: string; username: string } | null;
const personName = (u: Person): string | null =>
  u ? `${u.lastName} ${u.firstName}`.trim() || u.username : null;

/**
 * Gói 1 đổi cách làm (Quản lý 08/12/2026, câu 2 hỏi lại; user chốt 1a/2a/3a + bắt buộc ảnh + KCS tự huỷ dòng nhầm): KCS chuyền kiểm
 * ghi mảnh lỗi ở màn riêng, KHÔNG phụ thuộc công tắc quét CK_DG_QR. Thủ kho thành phẩm chỉ nhập số đạt (TransferCheckResult).
 * - Số lỗi TÁCH RIÊNG số đạt, không giữ chỗ "Hiện có" (mảnh sửa tại chỗ / làm lại xong quay về thì thủ kho nhập đạt); chỉ chặn 1 lần
 *   ghi ≤ số chưa qua kiểm (Hiện có − đã kiểm đạt) - cùng khoá `transfer-check:<item>:<mảnh>` với thủ kho.
 * - "Trả về làm lại" chỉ ghi số theo dõi, xưởng tự xử lý (như KCS chấm đợt ở phần quét).
 */
/** Câu cảnh báo ghi lỗi trùng - FE dùng cùng câu (KcsGhiLoiPanel). */
export const kcsDefectOverMessage = (
  piece: string,
  recorded: number,
  qty: number,
  unchecked: number,
): string =>
  `${piece}: đã ghi ${recorded} lỗi, thêm ${qty} là ${recorded + qty}, nhiều hơn ${unchecked} mảnh đang chờ nhập đạt. Mảnh sửa xong lại lỗi thì xác nhận để ghi tiếp; ghi trùng thì bỏ.`;

/** Khoá riêng của tin báo lỗi 1 dòng: id dòng lỗi trùng số được với id kết quả quét, không đóng theo (loại, id) được. */
const defectNoticeKey = (id: string): string => `KCS_CK_DEFECT:${id}`;

@Injectable()
export class KcsCkDefectsService {
  private readonly logger = new Logger(KcsCkDefectsService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly productionInvoices: ProductionInvoicesService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Lệnh đang chạy hoặc tạm dừng (KCS vẫn chấm việc đã làm, 18/12/2026) có mảnh đã về chuyền kiểm mà chưa qua kiểm hết - KCS chọn lệnh / SKU / mảnh để ghi lỗi. */
  async listOpenItems() {
    const orders = await this.prisma.productionOrder.findMany({
      where: {
        floorStage: {
          in: [ProductionOrderFloorStage.ACTIVE, ProductionOrderFloorStage.PAUSED],
        },
        productionInvoiceItem: { cancelledAt: null, productionInvoiceId: { not: null } },
      },
      select: {
        productionInvoiceItem: {
          select: {
            id: true,
            productionInvoiceId: true,
            lsxCode: true,
            mfgProduct: { select: { factoryCode: true, name: true } },
            workshop: { select: { name: true } },
            salesOrder: { select: { orderCode: true } },
          },
        },
      },
      take: 300,
    });
    const items = orders.map((o) => o.productionInvoiceItem);
    if (items.length === 0) return [];
    const [pieces, codes] = await Promise.all([
      this.productionInvoices.listTransferCheckPiecesBatch(items.map((i) => i.id.toString())),
      loadLenhDisplayCodes(
        this.prisma,
        items.map((i) => i.productionInvoiceId!),
      ),
    ]);
    return items
      .map((i) => {
        const ps = (pieces[i.id.toString()] ?? []).map((p) => ({
          pieceId: p.pieceId,
          pieceName: p.pieceName,
          isWoven: p.isWoven,
          totalQty: p.totalQty,
          readyQty: p.readyQty,
          checkedQty: p.checkedQty,
          kcsDefectQty: p.kcsDefectQty,
          uncheckedQty: Math.max(0, p.readyQty - p.checkedQty),
        }));
        return {
          productionInvoiceItemId: i.id.toString(),
          lenhCode: i.lsxCode ?? codes.get(i.productionInvoiceId!.toString()) ?? '—',
          skuCode: i.mfgProduct.factoryCode,
          skuName: i.mfgProduct.name,
          salesOrderCode: i.salesOrder?.orderCode ?? null,
          workshopName: i.workshop?.name ?? null,
          pieces: ps,
        };
      })
      .filter((i) => i.pieces.some((p) => p.uncheckedQty > 0))
      .sort((a, b) => a.lenhCode.localeCompare(b.lenhCode));
  }

  async record(dto: RecordKcsCkDefectDto, userId: string) {
    const qty = dto.frameQty + dto.weaveQty + dto.bothQty;
    if (qty <= 0) throw new BadRequestException('Nhập số mảnh lỗi (lớn hơn 0)');
    const itemId = parseBigIntId(dto.productionInvoiceItemId);
    const pieceId = parseBigIntId(dto.pieceId);
    const reasonId = parseBigIntId(dto.defectReasonId);
    const item = await this.prisma.productionInvoiceItem.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        productionInvoiceId: true,
        lsxCode: true,
        mfgProduct: { select: { factoryCode: true } },
        productionOrder: { select: { bomRevisionId: true } },
      },
    });
    if (!item || !item.productionInvoiceId || !item.productionOrder) {
      throw new NotFoundException('Không tìm thấy SKU đã duyệt lệnh sản xuất này');
    }
    await assertItemNotCancelled(this.prisma, item.id, 'ghi lỗi chuyền kiểm');
    await assertPiHasActiveFloor(this.prisma, item.productionInvoiceId, 'ghi lỗi chuyền kiểm');
    const [bomPiece, reason] = await Promise.all([
      this.prisma.bomPiece.findUnique({
        where: {
          bomRevisionId_pieceId: { bomRevisionId: item.productionOrder.bomRevisionId, pieceId },
        },
        include: { piece: { select: { name: true } } },
      }),
      this.prisma.defectReason.findUnique({ where: { id: reasonId } }),
    ]);
    if (!bomPiece) {
      throw new NotFoundException(
        `Mảnh này không thuộc định mức của SKU ${item.mfgProduct.factoryCode}`,
      );
    }
    if (!reason) throw new BadRequestException(`Nguyên nhân lỗi ${dto.defectReasonId} không có`);
    if (!bomPiece.isWoven && (dto.weaveQty > 0 || dto.bothQty > 0)) {
      throw new BadRequestException(`${bomPiece.piece.name} không đan - chỉ ghi lỗi khung`);
    }

    const created = await this.prisma.$transaction(async (tx) => {
      // Cùng khoá với thủ kho nhập đạt (recordTransferCheck) - số đọc dưới đây không đổi giữa lúc kiểm và ghi.
      await lockBusinessKey(tx, `transfer-check:${item.id}:${pieceId}`);
      const pieces = await this.productionInvoices.listTransferCheckPiecesBatch([
        item.id.toString(),
      ]);
      const p = (pieces[item.id.toString()] ?? []).find((x) => x.pieceId === pieceId.toString());
      const unchecked = p ? Math.max(0, p.readyQty - p.checkedQty) : 0;
      if (qty > unchecked) {
        throw new BadRequestException(
          `${bomPiece.piece.name}: ghi ${qty} mảnh lỗi nhưng chỉ còn ${unchecked} mảnh đã về chuyền kiểm mà chưa qua kiểm`,
        );
      }
      // Quản lý chốt 21/12/2026 (câu 2): vẫn cho ghi lỗi nhiều lần (mảnh sửa xong có thể lỗi lại), nhưng tổng lỗi đã ghi + lần này
      // vượt số đang chờ nhập đạt thì KCS phải xác nhận lần nữa - chặn ghi trùng do bấm nhầm.
      const recorded = p?.kcsDefectQty ?? 0;
      if (recorded + qty > unchecked && !dto.confirmOver) {
        throw new ConflictException(
          kcsDefectOverMessage(bomPiece.piece.name, recorded, qty, unchecked),
        );
      }
      return tx.transferCheckKcsDefect.create({
        data: {
          productionInvoiceItemId: item.id,
          pieceId,
          qty,
          // Mảnh không đan: mọi lỗi là lỗi khung (như KCS chấm đợt).
          frameQty: bomPiece.isWoven ? dto.frameQty : qty,
          weaveQty: bomPiece.isWoven ? dto.weaveQty : 0,
          bothQty: bomPiece.isWoven ? dto.bothQty : 0,
          handling: dto.handling,
          defectReasonId: reasonId,
          photoUrls: dto.photoUrls,
          note: dto.note?.trim() || null,
          recordedById: userId,
        },
      });
    });

    const lenhCode =
      item.lsxCode ??
      (await loadLenhDisplayCodes(this.prisma, [item.productionInvoiceId])).get(
        item.productionInvoiceId.toString(),
      ) ??
      '';
    try {
      await this.notifications.emit('TRANSFER_CHECK_DEFECT_FOUND', {
        entityId: created.id.toString(),
        dedupeKey: defectNoticeKey(created.id.toString()),
        params: {
          piCode: lenhCode,
          pieceName: bomPiece.piece.name,
          defectCount: 1,
          defectQty: qty,
          itemLabel: `${bomPiece.piece.name} (${item.mfgProduct.factoryCode})`,
          reason: reason.label,
        },
      });
    } catch (error) {
      this.logger.error(
        `Không báo được lỗi chuyền kiểm ${created.id}: ${(error as Error).message}`,
      );
    }
    return { id: created.id.toString(), qty };
  }

  /** KCS ghi nhầm thì tự huỷ dòng đó kèm lý do; phần mềm lưu ai huỷ, lúc nào. */
  async cancel(id: string, dto: CancelKcsCkDefectDto, userId: string): Promise<void> {
    const reason = dto.reason.trim();
    if (!reason) throw new BadRequestException('Ghi lý do huỷ');
    const { count } = await this.prisma.transferCheckKcsDefect.updateMany({
      where: { id: parseBigIntId(id), cancelledAt: null },
      data: { cancelledAt: new Date(), cancelledById: userId, cancelReason: reason },
    });
    if (count !== 1) {
      throw new ConflictException('Dòng lỗi này không có hoặc đã huỷ rồi - tải lại');
    }
    // T3-19 (26/12/2026): dòng ghi nhầm đã huỷ thì tin báo lỗi của nó cũng hết việc.
    try {
      await this.notifications.resolveByDedupeKey(
        'TRANSFER_CHECK_DEFECT_FOUND',
        defectNoticeKey(parseBigIntId(id).toString()),
      );
    } catch (error) {
      this.logger.error(`Không đóng được tin lỗi chuyền kiểm ${id}: ${(error as Error).message}`);
    }
  }

  /** Lỗi KCS đã ghi (mới nhất trước), kể cả dòng đã huỷ để đối chiếu. */
  async list(productionInvoiceItemId?: string) {
    const rows = await this.prisma.transferCheckKcsDefect.findMany({
      where: productionInvoiceItemId
        ? { productionInvoiceItemId: parseBigIntId(productionInvoiceItemId) }
        : {},
      orderBy: { recordedAt: 'desc' },
      take: 100,
      include: {
        piece: { select: { name: true } },
        defectReason: { select: { label: true } },
        recordedBy: PERSON,
        cancelledBy: PERSON,
        productionInvoiceItem: {
          select: { lsxCode: true, mfgProduct: { select: { factoryCode: true } } },
        },
      },
    });
    return rows.map((r) => ({
      id: r.id.toString(),
      productionInvoiceItemId: r.productionInvoiceItemId.toString(),
      lenhCode: r.productionInvoiceItem.lsxCode,
      skuCode: r.productionInvoiceItem.mfgProduct.factoryCode,
      pieceName: r.piece.name,
      qty: r.qty,
      frameQty: r.frameQty,
      weaveQty: r.weaveQty,
      bothQty: r.bothQty,
      handling: r.handling,
      reason: r.defectReason.label,
      photoUrls: r.photoUrls,
      note: r.note,
      recordedBy: personName(r.recordedBy),
      recordedAt: r.recordedAt.toISOString(),
      cancelledAt: r.cancelledAt?.toISOString() ?? null,
      cancelledBy: personName(r.cancelledBy),
      cancelReason: r.cancelReason,
    }));
  }
}
