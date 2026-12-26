import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
  NotFoundException,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import {
  AuditAction,
  Prisma,
  PrismaClient,
  PurchaseProposalStatus,
  SupplierOrderStatus,
} from '../../generated/prisma/client';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { lockBusinessKey } from '../../common/utils/advisory-lock.util';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType, PrismaTx } from '../../prisma/prisma.service';
import { writeAuditLog } from '../../prisma/extensions/audit-log.extension';
import { RealtimeService } from '../../realtime/realtime.service';
import {
  PENDING_APPROVAL_STATUSES,
  PreparedBossApprove,
  PurchaseProposalsService,
} from './purchase-proposals.service';
import { ProductionInvoicesService } from '../production-invoices/production-invoices.service';
import { effectiveOrderQty } from './purchase-order-qty.util';
import { PURCHASE_TX_OPTIONS } from '../production-invoices/purchase-tx-options';
import { supplierOrderCode, vnYear } from './supplier-order-code.util';
import { recomputeProposalStatus } from './purchase-proposal-status.util';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';
import { buildPrintRows, PrintItemInput, renderPrintWorkbook } from './supplier-order-print';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import {
  DEFAULT_COUNTABLE_UNITS,
  dropCountNoise,
  isSteelBarMaterial,
  materialRoundsUp,
} from '../../common/utils/countable-unit.util';
import { groupKeyOf, planOrderRounding, RoundingLine } from './supplier-order-rounding.util';
import {
  CreateSupplierOrderDto,
  ListSupplierOrdersQueryDto,
  SupplierOrderCounterDto,
  SupplierOrderItemDto,
  SupplierOrderResponseDto,
} from './dto/supplier-order.dto';

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

const ORDER_INCLUDE = {
  supplier: true,
  createdBy: { select: { firstName: true, lastName: true } },
  items: {
    include: {
      material: {
        include: {
          materialGroup: { select: { systemKey: true } },
          warehouse: { select: { code: true } },
        },
      },
      proposal: { select: { productionInvoiceId: true } },
    },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.SupplierOrderInclude;

type OrderRow = Prisma.SupplierOrderGetPayload<{ include: typeof ORDER_INCLUDE }>;

/** Kho nhận thật của dòng (đúng luật resolveReceiveWarehouse): kho chụp lúc tính đề xuất, không có thì kho của vật tư. */
const receiveWarehouseOf = (it: {
  receiveWarehouseCode: string | null;
  material: { warehouse?: { code: string } | null };
}): string | null => it.receiveWarehouseCode ?? it.material.warehouse?.code ?? null;

/**
 * Số của dòng khi gom nhóm làm tròn: dòng đã xong (PURCHASED, gồm cả đã Đóng phần thiếu) tính theo số ĐÃ NHẬN vì phần thiếu
 * không bao giờ về; dòng còn lại tính theo số đặt.
 */
const groupQtyOf = (it: {
  status: PurchaseProposalStatus;
  buyQty: Prisma.Decimal;
  orderQty: Prisma.Decimal | null;
  receivedQty: Prisma.Decimal;
}): number =>
  it.status === PurchaseProposalStatus.PURCHASED
    ? it.receivedQty.toNumber()
    : effectiveOrderQty(it.buyQty.toNumber(), it.orderQty?.toNumber());

/**
 * Đơn đặt hàng NCC (2026-11-04, bản v8 mục 4.10, 4.13, V3-4): người mua gom các dòng chờ duyệt
 * của mình vào 1 đơn, BẮT BUỘC chọn NCC, hệ thống cấp ngay "Số đơn đặt hàng" theo NCC + năm
 * (52/2026). Giám đốc ký phiếu theo đơn, người mua tải phiếu lên ở đúng đơn đó ("Sếp đã duyệt"),
 * các dòng trong đơn mới chuyển PURCHASING để Kho nhận hàng.
 *
 * Số đơn: đơn huỷ khi CHƯA TỪNG có phiếu Giám đốc ký thì số được cấp lại cho đơn kế tiếp của cùng NCC (12/11/2026,
 * Nghiệp vụ - không nhảy cóc); đơn đã ký rồi Thay phiếu mới huỷ thì giữ số. Bộ đếm ở SupplierOrderCounter, cấp số trong
 * khoá theo (NCC, năm) - xem allocateSeq().
 */
/** Đơn gộp nhiều lệnh có thể chạm nhiều đề xuất - nới thời hạn transaction mặc định 5 s. */
const APPROVE_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

const NOTHING_TO_REVISE = 'Mọi vật tư trong đơn đã nhận hàng - không còn gì để thay phiếu';

@Injectable()
export class SupplierOrdersService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly purchaseProposalsService: PurchaseProposalsService,
    private readonly cls: ClsService<AppClsStore>,
    private readonly realtime: RealtimeService,
    // @Optional để test tự dựng provider khỏi khai báo; module là @Global nên app thật luôn có.
    @Optional() private readonly countableUnits?: CountableUnitsService,
    @Optional() private readonly productionInvoices?: ProductionInvoicesService,
  ) {}

  private async countableList(): Promise<readonly string[]> {
    return this.countableUnits ? await this.countableUnits.list() : DEFAULT_COUNTABLE_UNITS;
  }

  async findAll(
    query: ListSupplierOrdersQueryDto,
    actorUserId: string,
    actorRoles: string[],
  ): Promise<SupplierOrderResponseDto[]> {
    const rows = await this.prisma.supplierOrder.findMany({
      where: {
        ...(query.status ? { status: query.status } : {}),
        // Người mua chỉ thấy đơn mình tạo; Sếp/Admin thấy hết.
        ...(this.isPrivileged(actorRoles) ? {} : { createdById: actorUserId }),
      },
      include: ORDER_INCLUDE,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const codes = await this.lenhCodesOf(rows);
    const units = await this.countableList();
    const audited = await this.roundedAuditsOf(rows);
    return rows.map((r) => this.toDto(r, codes, units, audited));
  }

  /**
   * `actor` có thì kiểm người xem: người mua chỉ xem đơn mình tạo, Sếp/Admin xem hết (cùng luật danh sách - 13/11/2026,
   * trước đây ai có quyền xem đề xuất mua, kể cả thủ kho, đều xem/in được đơn của người khác nếu biết id). Gọi nội bộ sau
   * khi ghi thì không truyền.
   */
  async findOne(
    id: string,
    actor?: { userId: string; roles: string[] },
  ): Promise<SupplierOrderResponseDto> {
    const order = await this.findOrThrow(id);
    if (actor) this.assertOwner(order, actor.userId, actor.roles);
    return this.toDto(
      order,
      await this.lenhCodesOf([order]),
      await this.countableList(),
      await this.roundedAuditsOf([order]),
    );
  }

  async create(
    dto: CreateSupplierOrderDto,
    actorUserId: string,
    actorRoles: string[],
  ): Promise<SupplierOrderResponseDto> {
    const supplierId = parseBigIntId(dto.supplierId);
    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier || supplier.deletedAt) {
      throw new NotFoundException('Không tìm thấy nhà cung cấp');
    }
    if (!supplier.isActive) {
      throw new BadRequestException(`Nhà cung cấp "${supplier.name}" đã ngừng hợp tác`);
    }
    const itemIds = [...new Set(dto.itemIds)].map((id) => parseBigIntId(id));
    const items = await this.prisma.purchaseProposalItem.findMany({
      where: { id: { in: itemIds } },
      include: { material: true },
    });
    if (items.length !== itemIds.length) {
      throw new NotFoundException('Có dòng vật tư không tồn tại');
    }
    const privileged = this.isPrivileged(actorRoles);
    for (const it of items) {
      if (!privileged && it.material.buyerId && it.material.buyerId !== actorUserId) {
        throw new ForbiddenException(
          `Vật tư ${it.material.code} do người mua khác phụ trách - không đưa vào đơn của bạn được`,
        );
      }
      if (!PENDING_APPROVAL_STATUSES.includes(it.status)) {
        throw new ConflictException(`Vật tư ${it.material.code} đã được duyệt mua rồi`);
      }
      if (it.supplierOrderId) {
        throw new ConflictException(`Vật tư ${it.material.code} đã nằm trong 1 đơn đặt hàng khác`);
      }
      if (it.buyQty.isZero()) {
        throw new ConflictException(
          `Vật tư ${it.material.code} không còn cần mua (số cần mua là 0) - bỏ dòng này rồi tạo đơn lại`,
        );
      }
    }
    const proposalIds = [...new Set(items.map((it) => it.proposalId))].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const year = vnYear();

    const orderId = await this.prisma.$transaction(async (tx) => {
      // Cùng khoá với bossApprove()/updateOrderQty() - không cho dòng bị duyệt xen giữa lúc gom đơn.
      // Khoá theo thứ tự id tăng dần để 2 đơn cùng đụng nhiều đề xuất không khoá chéo nhau.
      for (const pid of proposalIds) {
        await lockBusinessKey(tx, `purchase-proposal-mutate:${pid}`);
      }
      const seq = await this.allocateSeq(tx, supplierId, year);
      const order = await tx.supplierOrder.create({
        data: { supplierId, year, seq, createdById: actorUserId },
      });
      const { count } = await tx.purchaseProposalItem.updateMany({
        where: {
          id: { in: itemIds },
          supplierOrderId: null,
          status: { in: PENDING_APPROVAL_STATUSES },
          buyQty: { gt: 0 },
        },
        data: { supplierOrderId: order.id },
      });
      if (count !== itemIds.length) {
        throw new ConflictException(
          'Một số dòng vừa được thao tác khác xử lý (duyệt, đưa vào đơn khác hoặc hết nhu cầu) - tải lại trang',
        );
      }
      return order.id;
    }, PURCHASE_TX_OPTIONS);

    const result = await this.findOrThrow(orderId.toString());
    await this.audit(AuditAction.CREATE, result, null, {
      event: 'supplier-order-created',
      code: supplierOrderCode(result.seq, result.year),
      supplier: supplier.name,
      itemIds: dto.itemIds,
    });
    this.publish(proposalIds, actorUserId);
    return this.toDto(result, await this.lenhCodesOf([result]), await this.countableList());
  }

  /**
   * Gỡ 1 dòng khỏi đơn CHƯA duyệt (bản v8 mục 7.5). Đơn rỗng thì tự huỷ - như Huỷ đơn: đơn chưa từng có phiếu ký
   * thì số đơn được cấp lại cho đơn kế tiếp của cùng NCC (12/11/2026, xem allocateSeq). Dòng hết nhu cầu: closeUnneededTx.
   */
  async removeItem(
    id: string,
    itemId: string,
    actorUserId: string,
    actorRoles: string[],
  ): Promise<SupplierOrderResponseDto> {
    const order = await this.findOrThrow(id);
    this.assertOwner(order, actorUserId, actorRoles);
    this.assertDraft(order);
    const bigItemId = parseBigIntId(itemId);
    const item = order.items.find((it) => it.id === bigItemId);
    if (!item) {
      throw new NotFoundException('Dòng này không nằm trong đơn');
    }
    // Đơn đã "THAY PHIẾU" có thể còn dòng đã nhận một phần (vẫn PURCHASING) - đã nhận thì không gỡ (7.5).
    if (!PENDING_APPROVAL_STATUSES.includes(item.status)) {
      throw new ConflictException(
        `Vật tư ${item.material.code} đã nhận hàng một phần - không gỡ khỏi đơn được`,
      );
    }
    // K4 (16/11): trước đây "đơn rỗng" tính từ danh sách đọc TRƯỚC transaction - 2 lần gỡ 2 dòng cuối chạy cùng lúc đều
    // thấy còn 2 dòng nên không lần nào huỷ đơn, để lại đơn nháp rỗng. Nay đếm lại sau khoá đơn (lockDraft FOR UPDATE
    // xếp hàng 2 lần gỡ), và chỉ gỡ khi dòng vẫn còn trong đơn.
    const closed = await this.prisma.$transaction(async (tx) => {
      await this.lockProposals(tx, [item.proposalId]);
      await this.lockDraft(tx, order.id);
      const { count } = await tx.purchaseProposalItem.updateMany({
        where: { id: bigItemId, supplierOrderId: order.id },
        data: { supplierOrderId: null },
      });
      if (count !== 1) {
        throw new ConflictException('Dòng này vừa được gỡ khỏi đơn ở nơi khác - tải lại trang');
      }
      const closed = await this.closeUnneededTx(tx, [bigItemId]);
      const left = await tx.purchaseProposalItem.count({ where: { supplierOrderId: order.id } });
      if (left === 0) {
        await tx.supplierOrder.update({
          where: { id: order.id },
          data: {
            status: SupplierOrderStatus.CANCELLED,
            cancelledAt: new Date(),
            cancelReason: 'Gỡ hết dòng khỏi đơn',
          },
        });
      }
      // Trong transaction như closeShortage: ghi nhật ký lỗi sau commit thì dòng đã đóng mà tin không đóng, bấm lại cũng không làm bù.
      await this.audit(
        AuditAction.UPDATE,
        order,
        null,
        {
          event: 'supplier-order-item-removed',
          itemId,
          materialCode: item.material.code,
          cancelled: left === 0,
          ...closed.audit,
        },
        tx,
      );
      return closed;
    }, PURCHASE_TX_OPTIONS);
    await this.afterUnneededClosed(closed, actorUserId);
    this.publish([item.proposalId], actorUserId);
    return this.findOne(id);
  }

  /**
   * Huỷ đơn CHƯA duyệt: các dòng quay về chờ gom đơn, dòng hết nhu cầu thì đóng (closeUnneededTx). Đơn chưa từng có phiếu
   * Giám đốc ký (revision = 0) thì số đơn được cấp lại cho đơn kế tiếp của cùng NCC (12/11/2026, nghiệp vụ - không nhảy
   * cóc); đơn đã ký rồi "Thay phiếu" mới huỷ thì giữ số (số đó đã nằm trên phiếu Giám đốc ký). Xem allocateSeq.
   */
  async cancel(
    id: string,
    reason: string,
    actorUserId: string,
    actorRoles: string[],
  ): Promise<SupplierOrderResponseDto> {
    const order = await this.findOrThrow(id);
    this.assertOwner(order, actorUserId, actorRoles);
    this.assertDraft(order);
    if (order.items.some((it) => !PENDING_APPROVAL_STATUSES.includes(it.status))) {
      throw new ConflictException(
        'Đơn có vật tư đã nhận hàng một phần - không huỷ được cả đơn, chỉ gỡ được dòng chưa nhận',
      );
    }
    const closed = await this.prisma.$transaction(async (tx) => {
      await this.lockProposals(
        tx,
        order.items.map((it) => it.proposalId),
      );
      await this.lockDraft(tx, order.id);
      await tx.purchaseProposalItem.updateMany({
        where: { supplierOrderId: order.id },
        data: { supplierOrderId: null },
      });
      await tx.supplierOrder.update({
        where: { id: order.id },
        data: {
          status: SupplierOrderStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelReason: reason,
        },
      });
      const closed = await this.closeUnneededTx(
        tx,
        order.items.map((it) => it.id),
      );
      await this.audit(
        AuditAction.UPDATE,
        order,
        null,
        { event: 'supplier-order-cancelled', reason, ...closed.audit },
        tx,
      );
      return closed;
    }, PURCHASE_TX_OPTIONS);
    await this.afterUnneededClosed(closed, actorUserId);
    this.publish([...new Set(order.items.map((it) => it.proposalId))], actorUserId);
    return this.findOne(id);
  }

  /**
   * Dòng hết nhu cầu (cần mua 0) vừa rời đơn thì đóng luôn như lượt tính lại đóng dòng "đủ tồn" (25/12/2026). Dòng đã ký bị hạ về 0
   * (huỷ SKU, đủ tồn) giữ số đã ký ở orderQty; Thay phiếu rồi gỡ dòng / huỷ đơn mà để chờ mua thì người mua đặt lại đúng số cũ, thừa
   * cả lô. Gọi SAU khi gỡ, trong cùng transaction và khoá đề xuất: đọc lại số cần mua vì lượt tính lại có thể vừa đổi.
   */
  private async closeUnneededTx(
    tx: PrismaTx,
    itemIds: bigint[],
  ): Promise<{ proposalIds: bigint[]; audit: { closedItemIds?: string[] } }> {
    const lines = await tx.purchaseProposalItem.findMany({
      where: {
        id: { in: itemIds },
        supplierOrderId: null,
        status: { in: PENDING_APPROVAL_STATUSES },
      },
      select: { id: true, proposalId: true, buyQty: true },
      orderBy: { id: 'asc' },
    });
    const unneeded = lines.filter((it) => it.buyQty.isZero());
    if (unneeded.length === 0) return { proposalIds: [], audit: {} };
    const ids = unneeded.map((it) => it.id);
    await tx.purchaseProposalItem.updateMany({
      where: { id: { in: ids }, supplierOrderId: null, buyQty: 0 },
      data: { status: PurchaseProposalStatus.PURCHASED, purchasedAt: new Date(), orderQty: null },
    });
    // Id tăng dần như lượt mua gộp tồn chung (không giữ khoá của đề xuất lệnh khác): ghi ngược thứ tự thì hai bên chờ nhau.
    const proposalIds = [...new Set(unneeded.map((it) => it.proposalId))].sort((a, b) =>
      a < b ? -1 : 1,
    );
    for (const pid of proposalIds) await recomputeProposalStatus(tx, pid);
    return { proposalIds, audit: { closedItemIds: ids.map(String) } };
  }

  private async afterUnneededClosed(
    { proposalIds }: { proposalIds: bigint[] },
    actorUserId: string,
  ): Promise<void> {
    if (proposalIds.length === 0) return;
    await this.purchaseProposalsService.afterUnneededLinesClosed(proposalIds, actorUserId);
  }

  /**
   * "Sếp đã duyệt" theo đơn: người mua tải phiếu Giám đốc đã ký cho ĐÚNG đơn này, các dòng của đơn
   * sang PURCHASING (dùng 3 bước prepare/apply/finish của PurchaseProposalsService.bossApprove() theo từng đề xuất chứa
   * dòng - phần ghi DB trong 1 transaction cùng việc đổi đơn; audit, thông báo Kho, realtime sau commit như trước).
   */
  async approve(
    id: string,
    approvalFileUrl: string,
    actorUserId: string,
    actorRoles: string[],
  ): Promise<SupplierOrderResponseDto> {
    const order = await this.findOrThrow(id);
    this.assertOwner(order, actorUserId, actorRoles);
    this.assertDraft(order);
    if (order.items.length === 0) {
      throw new BadRequestException('Đơn không còn dòng vật tư nào');
    }
    const byProposal = new Map<bigint, bigint[]>();
    for (const it of order.items) {
      if (!PENDING_APPROVAL_STATUSES.includes(it.status)) continue;
      byProposal.set(it.proposalId, [...(byProposal.get(it.proposalId) ?? []), it.id]);
    }
    // 13/11/2026: duyệt mọi đề xuất của đơn + chuyển đơn sang APPROVED trong CÙNG 1 transaction. Trước đây mỗi đề xuất 1
    // transaction riêng rồi mới đổi đơn - lỗi giữa chừng thì có dòng đã "Đang mua" trong khi đơn vẫn nháp.
    const prepared: PreparedBossApprove[] = [];
    // MUA3 19/11: theo thứ tự id đề xuất - applyBossApproveTx khoá từng đề xuất, 2 đơn chung đề xuất duyệt cùng lúc mà khoá
    // khác thứ tự thì deadlock (các hàm khác đều đã sắp xếp).
    const proposalOrder = [...byProposal].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [proposalId, itemIds] of proposalOrder) {
      prepared.push(
        await this.purchaseProposalsService.prepareBossApprove(
          proposalId.toString(),
          actorUserId,
          actorRoles,
          itemIds,
        ),
      );
    }
    // 22/12/2026: danh sách đơn vị đếm đọc NGOÀI transaction (1 lần), truyền mảng vào trong.
    const units = await this.countableList();
    const unsignedIds = new Set([...byProposal.values()].flat().map((x) => x.toString()));
    const roundings = await this.prisma.$transaction(async (tx) => {
      await this.lockProposals(tx, [...byProposal.keys()]);
      await this.lockDraft(tx, order.id);
      for (const p of prepared) {
        await this.purchaseProposalsService.applyBossApproveTx(
          tx,
          p,
          actorUserId,
          approvalFileUrl,
          order.id,
        );
      }
      const applied = await this.applyRoundingTx(tx, order.id, unsignedIds, units);
      const { count } = await tx.supplierOrder.updateMany({
        where: { id: order.id, status: SupplierOrderStatus.DRAFT },
        data: {
          status: SupplierOrderStatus.APPROVED,
          approvalFileUrl,
          approvedAt: new Date(),
          approvedById: actorUserId,
        },
      });
      if (count !== 1) {
        throw new ConflictException('Đơn vừa bị thao tác khác đổi trạng thái - tải lại trang');
      }
      // Ghi audit làm tròn TRONG transaction (22/12/2026, QA): revise() đọc audit này để trả phần chênh về - ghi sau commit thì
      // một lần Thay phiếu chen vào giữa sẽ không thấy và làm tròn chồng.
      if (applied.length > 0) {
        await writeAuditLog(tx as unknown as Pick<PrismaClient, 'auditLog'>, this.cls, {
          action: AuditAction.UPDATE,
          tableName: 'SupplierOrder',
          recordId: order.id.toString(),
          oldValue: null,
          newValue: { event: 'supplier-order-rounded', items: applied },
        });
      }
      return applied;
    }, APPROVE_TX_OPTIONS);
    for (const p of prepared) {
      await this.purchaseProposalsService.finishBossApprove(p, actorUserId, approvalFileUrl);
    }
    await this.audit(AuditAction.UPDATE, order, null, {
      event: 'supplier-order-approved',
      approvalFileUrl,
      ...(roundings.length > 0 ? { roundings } : {}),
    });
    return this.findOne(id);
  }

  /**
   * Làm tròn lên theo nhóm vật tư khi Giám đốc duyệt đơn (22/12/2026): ghi phần chênh vào orderQty của dòng mang chênh
   * (dòng chưa ký có id lớn nhất trong nhóm). Chạy SAU applyBossApproveTx, TRƯỚC khi đổi đơn sang APPROVED, cùng transaction;
   * không lấy thêm khoá (đã giữ khoá đơn + khoá các đề xuất). Đọc lại dòng trong tx, không dùng order.items đọc trước khoá.
   */
  private async applyRoundingTx(
    tx: PrismaTx,
    orderId: bigint,
    unsignedIds: Set<string>,
    units: readonly string[],
  ): Promise<
    { itemId: string; materialCode: string; delta: number; before: number; after: number }[]
  > {
    const rows = await tx.purchaseProposalItem.findMany({
      where: { supplierOrderId: orderId },
      select: {
        id: true,
        buyQty: true,
        orderQty: true,
        spec: true,
        stockLengthMm: true,
        status: true,
        receivedQty: true,
        receiveWarehouseCode: true,
        material: {
          select: {
            code: true,
            spec: true,
            unit: true,
            purchaseRoundUp: true,
            steelSubGroup: true,
            materialGroup: { select: { systemKey: true } },
            warehouse: { select: { code: true } },
          },
        },
      },
    });
    const effective = new Map<bigint, number>();
    const lines: RoundingLine[] = rows.map((r) => {
      effective.set(r.id, effectiveOrderQty(r.buyQty.toNumber(), r.orderQty?.toNumber()));
      return {
        itemId: r.id,
        groupKey: groupKeyOf({ ...r, warehouseCode: receiveWarehouseOf(r) }),
        qty: groupQtyOf(r),
        unsigned: unsignedIds.has(r.id.toString()),
        roundUp: materialRoundsUp(
          {
            unit: r.material.unit,
            purchaseRoundUp: r.material.purchaseRoundUp,
            stockLengthMm: r.stockLengthMm,
            isSteelBar: isSteelBarMaterial({
              groupSystemKey: r.material.materialGroup?.systemKey,
              steelSubGroup: r.material.steelSubGroup,
            }),
          },
          units,
        ),
      };
    });
    const applied: {
      itemId: string;
      materialCode: string;
      delta: number;
      before: number;
      after: number;
    }[] = [];
    for (const plan of planOrderRounding(lines)) {
      const before = effective.get(plan.carrierItemId) ?? 0;
      const after = round4(before + plan.delta);
      await tx.purchaseProposalItem.update({
        where: { id: plan.carrierItemId },
        data: { orderQty: after },
      });
      const row = rows.find((r) => r.id === plan.carrierItemId);
      applied.push({
        itemId: plan.carrierItemId.toString(),
        materialCode: row?.material.code ?? '',
        delta: plan.delta,
        before,
        after,
      });
    }
    return applied;
  }

  /**
   * Thay phiếu (22/12/2026): trả phần chênh làm tròn của lần duyệt trước về như cũ để lần duyệt sau không làm tròn chồng. Đọc
   * audit `supplier-order-rounded` gần nhất của đơn; dòng mở lại có orderQty hiện tại = `after` (so theo round4) thì trả về `before`
   * (before không quá buyQty thì ghi null: số cần có thể vừa được nâng, 25/12/2026). orderQty người mua đã sửa tay (khác `after`) giữ nguyên. Chạy trong transaction của revise,
   * không lấy thêm khoá. Lưu ý: audit làm tròn nay ghi TRONG transaction của approve (vòng 2, 23/12/2026), nên revise luôn thấy audit
   * của lần duyệt đã commit.
   */
  private async undoRoundingTx(
    tx: PrismaTx,
    order: OrderRow,
    reopenedIds: bigint[],
  ): Promise<void> {
    if (reopenedIds.length === 0) return;
    const latest = await tx.auditLog.findFirst({
      where: {
        tableName: 'SupplierOrder',
        recordId: order.id.toString(),
        action: AuditAction.UPDATE,
        newValue: { path: ['event'], equals: 'supplier-order-rounded' },
      },
      orderBy: { createdAt: 'desc' },
      select: { newValue: true },
    });
    const items = (
      latest?.newValue as { items?: { itemId: string; before: number; after: number }[] }
    )?.items;
    if (!Array.isArray(items)) return;
    const reopened = new Set(reopenedIds.map((x) => x.toString()));
    for (const a of items) {
      if (!reopened.has(a.itemId)) continue;
      const row = order.items.find((it) => it.id.toString() === a.itemId);
      const current = row?.orderQty?.toNumber();
      if (!row || current === undefined || round4(current) !== round4(a.after)) continue;
      await tx.purchaseProposalItem.updateMany({
        where: { id: row.id, orderQty: row.orderQty },
        data: { orderQty: round4(a.before) <= round4(row.buyQty.toNumber()) ? null : a.before },
      });
    }
  }

  /** Từng dòng của đơn có thuộc vật tư làm tròn khi mua (hàng đếm) không. */
  private roundUpFlagsOf(order: OrderRow, units: readonly string[]): Map<bigint, boolean> {
    return new Map(
      order.items.map((it) => [
        it.id,
        materialRoundsUp(
          {
            unit: it.material.unit,
            purchaseRoundUp: it.material.purchaseRoundUp,
            stockLengthMm: it.stockLengthMm,
            isSteelBar: isSteelBarMaterial({
              groupSystemKey: it.material.materialGroup?.systemKey,
              steelSubGroup: it.material.steelSubGroup,
            }),
          },
          units,
        ),
      ]),
    );
  }

  /**
   * Phần chênh làm tròn hiện trên đơn NHÁP (chưa ghi DB): dòng mang chênh -> phần chênh. Đơn đã duyệt / huỷ: rỗng
   * (phần chênh đã nằm trong orderQty, đơn ký trước 22/12 giữ nguyên số lẻ).
   */
  private roundingDeltasOf(order: OrderRow, units: readonly string[]): Map<bigint, number> {
    const deltas = new Map<bigint, number>();
    if (order.status !== SupplierOrderStatus.DRAFT) return deltas;
    const lines: RoundingLine[] = order.items.map((it) => ({
      itemId: it.id,
      groupKey: groupKeyOf({ ...it, warehouseCode: receiveWarehouseOf(it) }),
      qty: groupQtyOf(it),
      unsigned: PENDING_APPROVAL_STATUSES.includes(it.status),
      roundUp: materialRoundsUp(
        {
          unit: it.material.unit,
          purchaseRoundUp: it.material.purchaseRoundUp,
          stockLengthMm: it.stockLengthMm,
          isSteelBar: isSteelBarMaterial({
            groupSystemKey: it.material.materialGroup?.systemKey,
            steelSubGroup: it.material.steelSubGroup,
          }),
        },
        units,
      ),
    }));
    for (const plan of planOrderRounding(lines)) deltas.set(plan.carrierItemId, plan.delta);
    return deltas;
  }

  /**
   * "THAY PHIẾU" (bản v8 mục 7.2, 7.11): đơn đã có phiếu Giám đốc ký mà cần gỡ dòng hoặc sửa số mua.
   * Đơn về DRAFT, revision + 1; dòng CHƯA nhận gì quay về chờ duyệt (bỏ file duyệt cũ) để sửa/gỡ
   * được; dòng đã nhận một phần giữ nguyên "Đang mua" (đã nhận thì không gỡ, 7.5). 25/12/2026: số cần mua của các dòng đó được
   * tính lại trước (trừ sắt cây - chỉ tính khi duyệt phương án cắt, và dòng mua chung của xưởng), số mua giữ như đã ký. Người mua in
   * phiếu mới cùng số đơn - phiếu ghi "THAY PHIẾU lần n" - xin ký lại rồi "Sếp đã duyệt" lần nữa.
   */
  async revise(
    id: string,
    reason: string,
    actorUserId: string,
    actorRoles: string[],
  ): Promise<SupplierOrderResponseDto> {
    let order = await this.findOrThrow(id);
    this.assertOwner(order, actorUserId, actorRoles);
    if (order.status !== SupplierOrderStatus.APPROVED) {
      throw new ConflictException(
        `Đơn ${supplierOrderCode(order.seq, order.year)} chưa có phiếu ký - sửa trực tiếp, không cần thay phiếu`,
      );
    }
    const reopen = order.items.filter(
      (it) => it.status === PurchaseProposalStatus.PURCHASING && it.receivedQty.isZero(),
    );
    if (reopen.length === 0) {
      throw new ConflictException(NOTHING_TO_REVISE);
    }
    await this.productionInvoices?.recomputeBeforeRevise(
      reopen.flatMap(
        ({
          id: itemId,
          materialId,
          stockLengthMm,
          sharedPool,
          proposal: { productionInvoiceId },
        }) =>
          stockLengthMm != null || sharedPool || productionInvoiceId == null
            ? []
            : [{ itemId, productionInvoiceId, materialId }],
      ),
    );
    // Đọc lại số cần vừa hạ: undoRoundingTx so với nó để giữ đúng số đã ký.
    order = await this.findOrThrow(id);
    const proposalIds = [...new Set(order.items.map((it) => it.proposalId))].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    // MH5 (rà soát 14/11): nhật ký ghi theo dòng ĐỌC LẠI sau khoá (dòng nào thực sự về chờ duyệt), không theo ảnh chụp trước khoá.
    const reopenedIds = await this.prisma.$transaction(async (tx) => {
      for (const pid of proposalIds) {
        await lockBusinessKey(tx, `purchase-proposal-mutate:${pid}`);
      }
      const { count } = await tx.supplierOrder.updateMany({
        where: { id: order.id, status: SupplierOrderStatus.APPROVED },
        data: {
          status: SupplierOrderStatus.DRAFT,
          revision: { increment: 1 },
          revisedAt: new Date(),
          reviseReason: reason,
          approvalFileUrl: null,
          approvedAt: null,
          approvedById: null,
        },
      });
      if (count !== 1) {
        throw new ConflictException('Đơn vừa bị thao tác khác đổi trạng thái - tải lại trang');
      }
      // Chỉ dòng chưa nhận gì (receivedQty = 0, khoá trong cùng transaction) - Kho nhận xen giữa thì
      // dòng đó giữ "Đang mua".
      const stillOpen = await tx.purchaseProposalItem.findMany({
        where: {
          id: { in: reopen.map((it) => it.id) },
          status: PurchaseProposalStatus.PURCHASING,
          receivedQty: 0,
        },
        select: { id: true },
      });
      // Kho nhận hết trong lúc tính lại ở trên: đưa đơn về nháp thì chỉ mất phiếu ký, Kho không nhận tiếp được phần còn lại.
      if (stillOpen.length === 0) throw new ConflictException(NOTHING_TO_REVISE);
      await tx.purchaseProposalItem.updateMany({
        where: {
          id: { in: stillOpen.map((it) => it.id) },
          status: PurchaseProposalStatus.PURCHASING,
          receivedQty: 0,
        },
        data: {
          status: PurchaseProposalStatus.NEW,
          approvedAt: null,
          approvedById: null,
          approvalFileUrl: null,
        },
      });
      await this.undoRoundingTx(
        tx,
        order,
        stillOpen.map((it) => it.id),
      );
      for (const pid of proposalIds) {
        await recomputeProposalStatus(tx, pid);
      }
      return stillOpen.map((it) => it.id.toString());
    }, PURCHASE_TX_OPTIONS);
    await this.audit(AuditAction.UPDATE, order, null, {
      event: 'supplier-order-revised',
      revision: order.revision + 1,
      reason,
      reopenedItemIds: reopenedIds,
      oldApprovalFileUrl: order.approvalFileUrl,
    });
    // MH5: đóng "hàng mua sắp về - chờ nhận kho" của đề xuất không còn dòng nào chờ nhận (thủ kho bấm nhận ra lỗi), mở lại
    // "n vật tư cần mua" cho người mua (dòng vừa về chờ duyệt, cần xin ký lại).
    const reopenedSet = new Set(reopenedIds);
    const reopenedLines = order.items
      .filter((it) => reopenedSet.has(it.id.toString()))
      .map((it) => ({
        productionInvoiceId: it.proposal.productionInvoiceId,
        materialId: it.materialId,
      }));
    await this.purchaseProposalsService.afterSupplierOrderRevised(
      proposalIds,
      actorUserId,
      reopenedLines,
    );
    this.publish(proposalIds, actorUserId);
    return this.findOne(id);
  }

  /**
   * "Đóng phần thiếu" (Đợt 5e, bản v8 7.13, V4-7): NCC không giao nốt. Mỗi dòng chọn (đang chờ nhận, đơn đã có phiếu ký) đóng lại
   * (PURCHASED) kèm lý do; phần còn thiếu so với số CẦN mua (buyQty − đã nhận) tách thành dòng NEW mới cùng lệnh, chưa vào đơn
   * nào - người mua đặt NCC khác bằng đơn mới (số đơn mới theo NCC mới, phiếu ký mới chỉ gồm phần thiếu). Phần "mua dư" chưa về
   * thì bỏ. Đơn gộp: hàng về đã chia lệnh sớm trước (YC8), nên phần thiếu tự rơi vào các lệnh xếp sau. Dòng mới vẫn hiện ở "Vật
   * tư cần về" (đếm dòng NEW) tới khi về đủ; lượt tính lại đề xuất tự nhận dòng NEW này là dòng đang mở của vật tư.
   * 24/12/2026: đóng xong thì tính lại ngay các vật tư vừa đóng của từng lệnh (recomputeAfterShortClose), số mua lại theo tồn và nhu cầu hiện tại.
   * Dòng sắt cây (có chiều dài) không nằm trong lượt này: nhu cầu sắt chỉ tính khi duyệt phương án cắt.
   */
  async closeShortage(
    id: string,
    itemIds: string[],
    reason: string,
    actorUserId: string,
    actorRoles: string[],
  ): Promise<SupplierOrderResponseDto> {
    const order = await this.findOrThrow(id);
    this.assertOwner(order, actorUserId, actorRoles);
    if (order.status !== SupplierOrderStatus.APPROVED) {
      throw new ConflictException(
        `Đơn ${supplierOrderCode(order.seq, order.year)} chưa có phiếu Giám đốc ký - gỡ dòng hoặc sửa số mua trực tiếp, không cần đóng phần thiếu`,
      );
    }
    const wanted = [...new Set(itemIds)].map((x) => parseBigIntId(x));
    const items = wanted.map((wid) => order.items.find((it) => it.id === wid));
    if (items.some((it) => !it)) {
      throw new NotFoundException('Có dòng không nằm trong đơn này');
    }
    const picked = items as OrderRow['items'];
    const proposalIds = [...new Set(picked.map((it) => it.proposalId))].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const trimmed = reason.trim();
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      // Cùng khoá với nhận hàng (applyItemReceipt) - Kho nhận xen giữa thì đọc lại số đã nhận mới nhất.
      for (const pid of proposalIds) {
        await lockBusinessKey(tx, `purchase-proposal-mutate:${pid}`);
      }
      const closed: {
        itemId: string;
        closedQty: number;
        reorderQty: number;
        newItemId?: string;
      }[] = [];
      for (const it of picked) {
        const [row] = await tx.$queryRaw<
          {
            status: PurchaseProposalStatus;
            buyQty: Prisma.Decimal;
            orderQty: Prisma.Decimal | null;
            receivedQty: Prisma.Decimal;
          }[]
        >`
          SELECT "status", "buyQty", "orderQty", "receivedQty" FROM "purchase_proposal_items"
          WHERE "id" = ${it.id} FOR UPDATE
        `;
        if (row?.status !== PurchaseProposalStatus.PURCHASING) {
          throw new ConflictException(
            `Vật tư ${it.material.code} (${it.id}) không còn chờ nhận - tải lại trang`,
          );
        }
        const buy = row.buyQty.toNumber();
        const received = row.receivedQty.toNumber();
        const closedQty = round4(
          Math.max(0, effectiveOrderQty(buy, row.orderQty?.toNumber() ?? null) - received),
        );
        if (closedQty <= 0) {
          throw new ConflictException(
            `Vật tư ${it.material.code} đã nhận đủ - không còn phần thiếu`,
          );
        }
        const reorderQty = round4(Math.max(0, buy - received));
        await tx.purchaseProposalItem.update({
          where: { id: it.id },
          data: {
            status: PurchaseProposalStatus.PURCHASED,
            purchasedAt: now,
            shortClosedAt: now,
            shortClosedById: actorUserId,
            shortCloseReason: trimmed,
            shortClosedQty: closedQty,
          },
        });
        let newItemId: string | undefined;
        if (reorderQty > 0) {
          const created = await tx.purchaseProposalItem.create({
            data: {
              proposalId: it.proposalId,
              materialId: it.materialId,
              spec: it.spec,
              stockLengthMm: it.stockLengthMm,
              receiveWarehouseCode: it.receiveWarehouseCode,
              buyQty: reorderQty,
              actualStock: 0,
              // Phiếu đề xuất (23/11): dòng mua lại phần thiếu - "định mức" của nó đúng bằng phần mua lại, hao hụt đã nằm
              // trong số mua của dòng gốc nên không cộng lần 2.
              requiredQty: reorderQty,
              appliedWastePct: 0,
              reorderOfItemId: it.id,
              // Lỗi C: dòng mua lại của dòng tồn chung vẫn là tồn chung (nhận hàng không giữ cho lệnh).
              sharedPool: it.sharedPool,
            },
          });
          newItemId = created.id.toString();
        }
        closed.push({ itemId: it.id.toString(), closedQty, reorderQty, newItemId });
      }
      for (const pid of proposalIds) {
        await recomputeProposalStatus(tx, pid);
      }
      // Nhật ký ghi TRONG transaction: ghi sau commit mà lỗi thì dòng đã đóng nhưng bước tính lại bên dưới bị bỏ, không ai được báo.
      await this.audit(
        AuditAction.UPDATE,
        order,
        null,
        { event: 'supplier-order-short-closed', reason: trimmed, items: closed },
        tx,
      );
    }, PURCHASE_TX_OPTIONS);

    // Tin "nhu cầu giảm" (25/12/2026): sắt cây và lệnh đã Kết thúc không được tính lại ở dưới nên phải xét riêng.
    await this.purchaseProposalsService.refreshDemandDrops(
      picked.map(({ materialId, sharedPool, proposal }) => ({
        productionInvoiceId: proposal.productionInvoiceId,
        materialId,
        sharedPool,
      })),
    );

    // Trả kết quả sau khi tính lại xong để người mua không kịp đặt theo số cũ.
    await this.productionInvoices?.recomputeAfterShortClose(
      picked
        .filter((it) => it.stockLengthMm == null)
        .flatMap(({ materialId, proposal: { productionInvoiceId } }) =>
          productionInvoiceId == null ? [] : [{ productionInvoiceId, materialId }],
        ),
    );
    // Đề xuất đủ hàng nhờ đóng phần thiếu (không sinh dòng mới) thì cũng báo "đủ hàng" như khi nhận hàng (13/11/2026).
    for (const pid of proposalIds) {
      await this.purchaseProposalsService.notifyIfFullyPurchased(pid, actorUserId);
      // E10 (26/12/2026): số "n vật tư cần mua" đổi theo dòng mua lại phần thiếu.
      await this.purchaseProposalsService.refreshCreatedNotice(pid);
    }
    this.publish(proposalIds, actorUserId);
    return this.findOne(id);
  }

  /**
   * File phiếu đề xuất (.xlsx, theo mẫu PHIEU_DE_XUAT_MAU_TRONG_IEA) của 1 đơn - trả base64 vì mọi
   * phản hồi đều bọc trong envelope JSON (ResponseInterceptor), FE tự giải mã rồi tải xuống.
   */
  async print(
    id: string,
    actorUserId: string,
    actorRoles: string[],
  ): Promise<{ fileName: string; base64: string }> {
    const order = await this.findOrThrow(id);
    this.assertOwner(order, actorUserId, actorRoles);
    if (order.status === SupplierOrderStatus.CANCELLED) {
      throw new ConflictException('Đơn đã huỷ - không in phiếu');
    }
    const codes = await this.lenhCodesOf([order]);
    const units = await this.countableList();
    const deltas = this.roundingDeltasOf(order, units);
    const roundUpFlags = this.roundUpFlagsOf(order, units);
    const inputs: PrintItemInput[] = order.items.map((it) => ({
      materialCode: it.material.code,
      materialName: it.material.name,
      spec: it.spec ?? it.material.spec ?? null,
      stockLengthMm: it.stockLengthMm,
      unit: it.stockLengthMm != null ? 'cây' : it.material.unit,
      orderCode: this.lenhCodeOf(it, codes) ?? '—',
      buyQty: it.buyQty.toNumber(),
      // Đơn nháp (Thay phiếu): dòng đã xong ghi số đã nhận, không ghi phần thiếu sẽ không về.
      purchaseQty: round4(
        (order.status === SupplierOrderStatus.DRAFT &&
        it.status === PurchaseProposalStatus.PURCHASED
          ? it.receivedQty.toNumber()
          : effectiveOrderQty(it.buyQty.toNumber(), it.orderQty?.toNumber())) +
          (deltas.get(it.id) ?? 0),
      ),
      roundUpQty: deltas.get(it.id) ?? 0,
      roundUp: roundUpFlags.get(it.id) ?? false,
      // 23/11/2026: tồn LÚC TÍNH (không đọc tồn lúc in - lúc in đã gồm hàng mua về cho chính dòng này), định mức lúc tính,
      // % hao hụt đã áp (dòng cũ chưa lưu thì lấy % hiện tại của vật tư). Xem buildPrintRows.
      actualStock: it.actualStock.toNumber(),
      requiredQty: it.requiredQty?.toNumber() ?? null,
      wastePct:
        it.appliedWastePct?.toNumber() ?? it.material.purchaseWastePercentage?.toNumber() ?? 0,
    }));
    const rows = buildPrintRows(inputs);
    const code = supplierOrderCode(order.seq, order.year);
    const buffer = await renderPrintWorkbook(
      {
        supplierName: order.supplier.name,
        orderCode: code,
        revision: order.revision,
        date: order.revisedAt ?? order.createdAt,
        buyerName: `${order.createdBy.lastName} ${order.createdBy.firstName}`.trim(),
      },
      rows,
    );
    const suffix = order.revision > 0 ? `-thay-phieu-${order.revision}` : '';
    return {
      fileName:
        `phieu-de-xuat-${order.supplier.name}-${order.seq}-${order.year}${suffix}.xlsx`.replace(
          /[\\/:*?"<>|]/g,
          '-',
        ),
      base64: buffer.toString('base64'),
    };
  }

  /** Số đơn cuối cùng của từng NCC trong 1 năm - Admin xem/nạp trước khi dùng (bản v8 mục 4.13). */
  async listCounters(year: number): Promise<SupplierOrderCounterDto[]> {
    const [suppliers, counters, maxIssued] = await Promise.all([
      this.prisma.supplier.findMany({
        where: { deletedAt: null },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.supplierOrderCounter.findMany({ where: { year } }),
      this.prisma.supplierOrder.groupBy({
        by: ['supplierId'],
        where: { year },
        _max: { seq: true },
      }),
    ]);
    const counterBy = new Map(counters.map((c) => [c.supplierId.toString(), c]));
    const maxBy = new Map(maxIssued.map((m) => [m.supplierId.toString(), m._max.seq ?? 0]));
    return Promise.all(
      suppliers.map(async (s) => {
        const c = counterBy.get(s.id.toString());
        const lastSeq = c?.lastSeq ?? 0;
        const reused = maxBy.has(s.id.toString())
          ? await this.findReusableSeq(this.prisma, s.id, year, c?.reuseFromSeq ?? 0)
          : null;
        return new SupplierOrderCounterDto({
          supplierId: s.id.toString(),
          supplierName: s.name,
          year,
          lastSeq,
          maxIssuedSeq: maxBy.get(s.id.toString()) ?? 0,
          nextSeq: reused ?? lastSeq + 1,
        });
      }),
    );
  }

  async setCounter(
    supplierIdRaw: string,
    year: number,
    lastSeq: number,
  ): Promise<SupplierOrderCounterDto> {
    const supplierId = parseBigIntId(supplierIdRaw);
    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier || supplier.deletedAt) {
      throw new NotFoundException('Không tìm thấy nhà cung cấp');
    }
    const old = await this.prisma.$transaction(async (tx) => {
      await lockBusinessKey(tx, `supplier-order-counter:${supplierId}:${year}`);
      const max = await tx.supplierOrder.aggregate({
        where: { supplierId, year },
        _max: { seq: true },
      });
      const maxIssued = max._max.seq ?? 0;
      if (lastSeq < maxIssued) {
        throw new BadRequestException(
          `Hệ thống đã cấp tới số ${maxIssued}/${year} cho ${supplier.name} - không nạp số nhỏ hơn được`,
        );
      }
      const prev = await tx.supplierOrderCounter.findUnique({
        where: { supplierId_year: { supplierId, year } },
      });
      // Số từ mốc nạp trở xuống có thể đã dùng ngoài hệ thống - không cấp lại số đơn huỷ trong khoảng đó.
      await tx.supplierOrderCounter.upsert({
        where: { supplierId_year: { supplierId, year } },
        create: { supplierId, year, lastSeq, reuseFromSeq: lastSeq },
        update: { lastSeq, reuseFromSeq: lastSeq },
      });
      return prev?.lastSeq ?? 0;
    });
    const auditLogClient = this.prisma as unknown as Pick<PrismaClient, 'auditLog'>;
    await writeAuditLog(auditLogClient, this.cls, {
      action: AuditAction.UPDATE,
      tableName: 'SupplierOrderCounter',
      recordId: `${supplierId}:${year}`,
      oldValue: { lastSeq: old },
      newValue: { lastSeq },
    });
    const [row] = (await this.listCounters(year)).filter((c) => c.supplierId === supplierIdRaw);
    return row;
  }

  /**
   * Cấp số cho đơn mới của 1 NCC trong 1 năm (12/11/2026, nghiệp vụ điểm 10 - không nhảy cóc): ưu tiên số NHỎ NHẤT của
   * đơn đã huỷ khi chưa từng có phiếu Giám đốc ký (revision = 0) mà chưa đơn nào khác (chưa huỷ) đang dùng, và lớn hơn
   * mốc Admin nạp (reuseFromSeq); không có thì lastSeq + 1. Khoá cùng key với setCounter() để 2 đơn tạo cùng lúc không
   * lấy trùng 1 số trả lại (partial unique index supplier_orders_active_seq_key là chốt chặn cuối).
   */
  private async allocateSeq(tx: PrismaTx, supplierId: bigint, year: number): Promise<number> {
    await lockBusinessKey(tx, `supplier-order-counter:${supplierId}:${year}`);
    const counter = await tx.supplierOrderCounter.findUnique({
      where: { supplierId_year: { supplierId, year } },
    });
    const reused = await this.findReusableSeq(tx, supplierId, year, counter?.reuseFromSeq ?? 0);
    if (reused !== null) return reused;
    const next = (counter?.lastSeq ?? 0) + 1;
    await tx.supplierOrderCounter.upsert({
      where: { supplierId_year: { supplierId, year } },
      create: { supplierId, year, lastSeq: next },
      update: { lastSeq: next },
    });
    return next;
  }

  /** Số đơn huỷ nhỏ nhất cấp lại được (xem allocateSeq), không có thì null. */
  private async findReusableSeq(
    db: Pick<PrismaTx, '$queryRaw'>,
    supplierId: bigint,
    year: number,
    reuseFromSeq: number,
  ): Promise<number | null> {
    const [row] = await db.$queryRaw<{ seq: number | null }[]>`
      SELECT min(c."seq")::int AS "seq"
      FROM "supplier_orders" c
      WHERE c."supplierId" = ${supplierId} AND c."year" = ${year}
        AND c."status" = 'CANCELLED' AND c."revision" = 0 AND c."seq" > ${reuseFromSeq}
        AND NOT EXISTS (
          SELECT 1 FROM "supplier_orders" a
          WHERE a."supplierId" = c."supplierId" AND a."year" = c."year" AND a."seq" = c."seq"
            AND a."status" <> 'CANCELLED'
        )
    `;
    return row?.seq ?? null;
  }

  /**
   * Khoá đề xuất TRƯỚC khoá đơn (24/12/2026): lượt tính lại dòng mua giữ khoá đề xuất rồi mới khoá đơn nháp để huỷ đơn rỗng - khoá
   * ngược thứ tự thì duyệt đơn cùng lúc "Đóng phần thiếu" bị khoá chéo (lỗi 500). Theo id tăng dần để 2 đơn không khoá chéo nhau.
   */
  private async lockProposals(tx: PrismaTx, proposalIds: readonly bigint[]): Promise<void> {
    const sorted = [...new Set(proposalIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const pid of sorted) await lockBusinessKey(tx, `purchase-proposal-mutate:${pid}`);
  }

  // Khoá + tái kiểm DRAFT trong transaction - đơn có thể vừa được duyệt/huỷ ở tab khác.
  private async lockDraft(tx: PrismaTx, orderId: bigint): Promise<void> {
    const [row] = await tx.$queryRaw<{ status: SupplierOrderStatus }[]>`
      SELECT "status" FROM "supplier_orders" WHERE "id" = ${orderId} FOR UPDATE
    `;
    if (row?.status !== SupplierOrderStatus.DRAFT) {
      throw new ConflictException('Đơn vừa được duyệt hoặc huỷ ở nơi khác - tải lại trang');
    }
  }

  private assertDraft(order: OrderRow): void {
    if (order.status !== SupplierOrderStatus.DRAFT) {
      throw new ConflictException(
        order.status === SupplierOrderStatus.APPROVED
          ? `Đơn ${supplierOrderCode(order.seq, order.year)} đã có phiếu Giám đốc ký - không sửa được`
          : `Đơn ${supplierOrderCode(order.seq, order.year)} đã huỷ`,
      );
    }
  }

  private assertOwner(order: OrderRow, actorUserId: string, actorRoles: string[]): void {
    if (!this.isPrivileged(actorRoles) && order.createdById !== actorUserId) {
      throw new ForbiddenException('Đơn này do người mua khác tạo');
    }
  }

  private isPrivileged(actorRoles: string[]): boolean {
    return actorRoles.includes(BUSINESS_ROLES.BOSS) || actorRoles.includes(DEFAULT_ROLES.ADMIN);
  }

  private async findOrThrow(id: string): Promise<OrderRow> {
    const order = await this.prisma.supplierOrder.findUnique({
      where: { id: parseBigIntId(id) },
      include: ORDER_INCLUDE,
    });
    if (!order) {
      throw new NotFoundException(`Không tìm thấy đơn đặt hàng ${id}`);
    }
    return order;
  }

  private async audit(
    action: AuditAction,
    order: OrderRow,
    oldValue: unknown,
    newValue: unknown,
    db: PrismaServiceType | PrismaTx = this.prisma,
  ): Promise<void> {
    await writeAuditLog(db as unknown as Pick<PrismaClient, 'auditLog'>, this.cls, {
      action,
      tableName: 'SupplierOrder',
      recordId: order.id.toString(),
      oldValue,
      newValue,
    });
  }

  // Màn Lệnh mua / Nhập kho đang nghe PURCHASE_PROPOSAL - báo đúng các đề xuất có dòng vừa đổi đơn.
  private publish(proposalIds: bigint[], actorId: string): void {
    for (const proposalId of proposalIds) {
      this.realtime.publishEntityChanged({
        entity: 'PURCHASE_PROPOSAL',
        entityId: proposalId,
        action: 'UPDATED',
        actorId,
      });
    }
  }

  /**
   * Mã lệnh hiển thị (số LSX, lệnh cũ chưa có LSX thì mã PI) của các lệnh có dòng trong đơn - dùng
   * hàm chung của người A (common/utils/lenh-code.util.ts, điểm ghép ①), 1 lần đọc cho cả danh sách.
   */
  private lenhCodesOf(orders: OrderRow[]): Promise<Map<string, string>> {
    const piIds = orders.flatMap((o) =>
      o.items.map((it) => it.proposal.productionInvoiceId).filter((id): id is bigint => id != null),
    );
    return loadLenhDisplayCodes(this.prisma, piIds);
  }

  private lenhCodeOf(item: OrderRow['items'][number], codes: Map<string, string>): string | null {
    const piId = item.proposal.productionInvoiceId;
    return piId != null ? (codes.get(piId.toString()) ?? null) : null;
  }

  /**
   * Phần chênh làm tròn ĐÃ ghi của các đơn đã duyệt / huỷ (T2 22/12): audit `supplier-order-rounded` bản mới nhất mỗi đơn,
   * 1 truy vấn cho cả danh sách. Kết quả: recordId -> (itemId -> { delta, after }).
   */
  private async roundedAuditsOf(
    orders: OrderRow[],
  ): Promise<Map<string, Map<string, { delta: number; after: number }>>> {
    const result = new Map<string, Map<string, { delta: number; after: number }>>();
    const ids = orders
      .filter((o) => o.status !== SupplierOrderStatus.DRAFT)
      .map((o) => o.id.toString());
    if (ids.length === 0) return result;
    const logs = await this.prisma.auditLog.findMany({
      where: {
        tableName: 'SupplierOrder',
        recordId: { in: ids },
        action: AuditAction.UPDATE,
        newValue: { path: ['event'], equals: 'supplier-order-rounded' },
      },
      orderBy: { createdAt: 'desc' },
      select: { recordId: true, newValue: true },
    });
    for (const log of logs) {
      if (result.has(log.recordId)) continue; // bản mới nhất của đơn đã lấy
      const items = (
        log.newValue as { items?: { itemId: string; delta: number; after: number }[] } | null
      )?.items;
      const perItem = new Map<string, { delta: number; after: number }>();
      if (Array.isArray(items)) {
        for (const a of items) perItem.set(String(a.itemId), { delta: a.delta, after: a.after });
      }
      result.set(log.recordId, perItem);
    }
    return result;
  }

  private toDto(
    order: OrderRow,
    codes: Map<string, string>,
    units: readonly string[],
    audited?: Map<string, Map<string, { delta: number; after: number }>>,
  ): SupplierOrderResponseDto {
    const deltas = this.roundingDeltasOf(order, units);
    // Đơn đã duyệt / huỷ: phần chênh đã nằm trong orderQty; chỉ báo lại khi orderQty còn đúng `after` của audit.
    const auditedItems = audited?.get(order.id.toString());
    const roundUpOf = (it: OrderRow['items'][number]): number => {
      if (order.status === SupplierOrderStatus.DRAFT) return deltas.get(it.id) ?? 0;
      const a = auditedItems?.get(it.id.toString());
      const current = it.orderQty?.toNumber();
      if (!a || current === undefined || round4(current) !== round4(a.after)) return 0;
      return a.delta;
    };
    const purchaseQtyOf = (it: OrderRow['items'][number]) =>
      round4(
        effectiveOrderQty(it.buyQty.toNumber(), it.orderQty?.toNumber()) + (deltas.get(it.id) ?? 0),
      );
    const roundUpFlags = this.roundUpFlagsOf(order, units);
    const keyOf = (it: OrderRow['items'][number]) =>
      groupKeyOf({ ...it, warehouseCode: receiveWarehouseOf(it) });
    const groupTotals = new Map<string, number>();
    const groupRoundUp = new Map<string, boolean>();
    for (const it of order.items) {
      const key = keyOf(it);
      // Vòng 2 (23/12): theo số ĐÃ NHẬN chỉ khi đơn còn NHÁP (đang lập để làm tròn); đơn đã duyệt / huỷ tổng theo "Số mua".
      const base =
        order.status === SupplierOrderStatus.DRAFT
          ? groupQtyOf(it)
          : effectiveOrderQty(it.buyQty.toNumber(), it.orderQty?.toNumber());
      groupTotals.set(key, round4((groupTotals.get(key) ?? 0) + base + (deltas.get(it.id) ?? 0)));
      groupRoundUp.set(key, (groupRoundUp.get(key) ?? true) && (roundUpFlags.get(it.id) ?? false));
    }
    const groupTotalOf = (key: string): number => {
      const total = groupTotals.get(key) ?? 0;
      return groupRoundUp.get(key) ? dropCountNoise(total) : total;
    };
    return new SupplierOrderResponseDto({
      id: order.id.toString(),
      code: supplierOrderCode(order.seq, order.year),
      year: order.year,
      seq: order.seq,
      status: order.status,
      supplierId: order.supplierId.toString(),
      supplierName: order.supplier.name,
      createdById: order.createdById,
      createdByName: `${order.createdBy.lastName} ${order.createdBy.firstName}`.trim() || null,
      createdAt: order.createdAt,
      approvalFileUrl: order.approvalFileUrl,
      approvedAt: order.approvedAt,
      cancelledAt: order.cancelledAt,
      cancelReason: order.cancelReason,
      revision: order.revision,
      revisedAt: order.revisedAt,
      reviseReason: order.reviseReason,
      items: order.items.map(
        (it) =>
          new SupplierOrderItemDto({
            id: it.id.toString(),
            proposalId: it.proposalId.toString(),
            materialCode: it.material.code,
            materialName: it.material.name,
            unit: it.stockLengthMm != null ? 'cây' : it.material.unit,
            buyQty: it.buyQty.toNumber(),
            purchaseQty: purchaseQtyOf(it),
            status: it.status,
            receivedQty: it.receivedQty.toNumber(),
            spec: it.spec ?? it.material.spec ?? null,
            stockLengthMm: it.stockLengthMm,
            roundUpQty: roundUpOf(it),
            warehouseCode: receiveWarehouseOf(it),
            groupKey: keyOf(it),
            groupPurchaseQty: groupTotalOf(keyOf(it)),
            orderCode: this.lenhCodeOf(it, codes),
            shortClosedQty: it.shortClosedQty?.toNumber() ?? null,
            shortCloseReason: it.shortCloseReason,
            shortClosedAt: it.shortClosedAt,
          }),
      ),
    });
  }
}
