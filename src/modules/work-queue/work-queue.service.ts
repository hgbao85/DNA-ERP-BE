import { Inject, Injectable } from '@nestjs/common';
import { MfgRole, MfgStage } from '../../generated/prisma/client';
import { isCkDgQrEnabled } from '../ck-dg-qr/ck-dg-qr.config';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { WorkshopScopeService } from '../../common/workshop-scope/workshop-scope.service';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { CuttingProposalsService } from '../cutting-proposals/cutting-proposals.service';
import { PENDING_APPROVAL_STATUSES } from '../purchase-proposals/purchase-proposals.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';
import { PaintTransferReminderService } from '../warehouse-transfers/paint-transfer-reminder.service';
// Phần A – Đợt 4 (YC6): badge Vật tư cần về
import { MaterialsDueService } from '../materials-due/materials-due.service';
import { countKcsByStage, countKcsGoPending, listKcsPendingItems } from '../floor/kcs-pending.util';
import { filterByQueueWorkshop } from '../floor/floor-queue-workshop.util';
import { WorkQueueResponseDto } from './dto/work-queue-response.dto';

/**
 * Badge "việc chờ tôi" trên menu - mục 6.3 changelog 2026-09-25 (Phase 4). Đây là QUERY đọc trực
 * tiếp trạng thái nghiệp vụ hiện tại (KHÔNG suy từ bảng `notifications`) - "luôn khớp dữ liệu" theo
 * đúng yêu cầu mục 6.3, không lệch nếu người dùng bỏ lỡ/xoá thông báo.
 *
 * Chỉ tính những khoá KHỚP ĐÚNG role của người gọi (không query dư cho role họ không có) - 1 user
 * có thể có nhiều role (vd 'sales' account vừa WAREHOUSE_STAFF vừa SALES_STAFF, xem seed-demo.ts)
 * nên trả về nhiều khoá cùng lúc là bình thường.
 *
 * 5 chỗ bảng plan gốc mục 6.3 SAI/THIẾU so với code thật hiện tại (research kỹ trước khi code,
 * 2026-09-29) - xem đúng vị trí tương ứng bên dưới để biết lý do từng chỗ:
 * 1. "Cắt sắt cần duyệt tay/FAILED": vẫn còn thật (mục 14 chỉ bỏ THÔNG BÁO, không bỏ trạng
 *    thái/hành động); nay chỉ Admin có số (khoá adminCuttingNeedsAction), QLSX không có màn xử lý. Phải tái dùng `computeDisplayStatus()` (CuttingProposalsService), không
 *    phải `status IN (DRAFT, FAILED)` thô - sẽ đếm nhầm DRAFT đang trong cửa sổ tự-duyệt 60s.
 * 2. Mua hàng "NEW/QUOTING": QUOTING là tàn dư chết, thiếu SUBMITTED/REJECTED (vẫn sống qua
 *    bossApprove()) - dùng PENDING_APPROVAL_STATUSES (purchase-proposals.service.ts) thay vì liệt
 *    kê lại.
 * 3. KCS: số đợt chờ chấm lấy từ kcs-pending.util (đang mở + đã chốt, 5 loại) - xem countKcs().
 * 4. Sales "dòng đơn DONG_GOI/HOAN_THANH": SalesOrderItem.status đứng yên LEN_KE_HOACH vĩnh viễn
 *    (xem doc comment SalesOrdersService.resolveStages()) - PHẢI gọi countReadyToShip() (dẫn xuất
 *    từ dữ liệu sản xuất thật), lọc thẳng cột status sẽ luôn ra 0.
 * 5. Spec "SKU cần định mức": thiếu điều kiện loại `PlanForm.origin='PRODUCTION_CONFIRM'` (SKU tự
 *    tạo khi Sếp duyệt PI item, ẩn khỏi mọi màn Spec/KHSX) - thiếu điều kiện này sẽ đếm dư.
 */
@Injectable()
export class WorkQueueService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly cuttingProposalsService: CuttingProposalsService,
    private readonly salesOrdersService: SalesOrdersService,
    // Phần A – Đợt 4 (YC6)
    private readonly materialsDueService: MaterialsDueService,
    private readonly workshopScope: WorkshopScopeService,
    // N1 (18/11/2026): số lệnh còn mảnh hàn xong chờ chuyển sang kho Sơn (thủ kho Hàn của xưởng không có kho Sơn).
    private readonly paintReminder: PaintTransferReminderService,
  ) {}

  async getWorkQueue(user: {
    /** Phần A – Đợt 4: id người gọi - badge Vật tư cần về của người mua tính theo vật tư mình phụ trách. */
    id?: string;
    roles: string[];
    warehouseScope: string | null;
    /** CK_DG_QR (24/11/2026): KCS chuyền kiểm là tài khoản PIN (vai FLOOR_WORKER) - nhận biết qua mfgRole. */
    mfgRole?: string | null;
  }): Promise<WorkQueueResponseDto> {
    const has = (role: string) => user.roles.includes(role);
    const counts: Record<string, number> = {};
    const tasks: Promise<void>[] = [];
    const set = (key: string, value: Promise<number>) => {
      tasks.push(
        value.then((n) => {
          counts[key] = n;
        }),
      );
    };

    if (has(BUSINESS_ROLES.PRODUCTION_MANAGER)) {
      set('qlsxProductionQueue', this.countQlsxProductionQueue(user.id));
      set('qlsxAwaitingFinish', this.countQlsxAwaitingFinish(user.id));
    }
    // Phương án cắt sắt cần xử lý: QLSX không có màn xử lý nên không cộng vào số của QLSX; chỉ Admin (màn Cắt sắt
    // trong Module nghiệp vụ) có số đỏ này.
    if (has(DEFAULT_ROLES.ADMIN)) {
      set('adminCuttingNeedsAction', this.cuttingProposalsService.countNeedsAction());
    }
    if (has(BUSINESS_ROLES.BOSS)) {
      set(
        'bossSkuApproval',
        this.prisma.planForm.count({ where: { status: 'WAITING_BOSS_APPROVAL' } }),
      );
      set(
        'bossProductionApproval',
        this.prisma.productionInvoiceItem.count({ where: { prodApprovalStatus: 'WAITING_BOSS' } }),
      );
      // Phần A – Đợt 9 (YC2): lô đổi mốc lệnh đã duyệt đang chờ Sếp duyệt lại (đếm thẳng bằng prisma, không import module PI - tránh vòng).
      set(
        'bossDeadlineChange',
        this.prisma.deadlineChangeBatch.count({ where: { status: 'PENDING' } }),
      );
      // Huỷ lệnh theo SKU (23/11/2026): đề nghị huỷ của KHSX đang chờ Sếp.
      set(
        'bossOrderCancel',
        this.prisma.productionOrderCancelRequest.count({ where: { status: 'PENDING' } }),
      );
    }
    if (has(BUSINESS_ROLES.PRODUCTION_PLANNER)) {
      set('khsxSkuReview', this.countKhsxSkuReview());
      set(
        'khsxProductionRejected',
        // Chỉ dòng còn nằm trong lệnh (màn "Lệnh sản xuất mới" chỉ hiện các dòng này); dòng rời lệnh về Tối ưu cắt sắt.
        this.prisma.productionInvoiceItem.count({
          where: { prodApprovalStatus: 'REJECTED', productionInvoiceId: { not: null } },
        }),
      );
    }
    if (has(BUSINESS_ROLES.SPEC_STEEL_STAFF)) {
      set('specSteelQuota', this.countSpecManhQuota());
    }
    if (has(BUSINESS_ROLES.SPEC_ACCESSORY_PACKAGING_STAFF)) {
      set('specDetailQuota', this.countSpecDetailQuota());
      // Gói màn Sếp (10/12/2026) việc 6: nhắc nhập bù số bộ / cont cho SKU đã duyệt còn trống mà đang có lệnh chưa xong.
      set('specMissingLoadCont', this.countSpecMissingLoadCont());
    }
    if (has(BUSINESS_ROLES.PURCHASER)) {
      set('purchaserPending', this.countPurchaserPending(user.id));
    }
    if (has(BUSINESS_ROLES.WAREHOUSE_STAFF)) {
      set('warehouseTransferPending', this.countWarehouseTransferPending(user.warehouseScope));
      set('warehousePurchaseReceiving', this.countWarehousePurchaseReceiving(user.warehouseScope));
      // Chỉ thủ kho gắn kho Hàn của xưởng không có kho Sơn mới có khoá này (kho khác: không đặt khoá, FE không hiện số).
      tasks.push(
        this.countWarehouseToPaintPending(user.warehouseScope).then((n) => {
          if (n != null) counts.warehouseToPaintPending = n;
        }),
      );
    }
    if (has(BUSINESS_ROLES.PHOI_STAFF)) {
      // Sắt cây nhận bằng QR "Khu nhận sắt" (đợt 1, 16/11/2026) nên không đếm; màn "Xác nhận nhận sắt" của
      // tài khoản thống kê còn Sắt La (MaterialYieldIssue) + thanh nhôm (MaterialYieldRecipeIssue) chờ nhận.
      set(
        'phoiSteelReceiving',
        Promise.all([
          this.prisma.materialYieldIssue.count({ where: { status: 'ISSUED' } }),
          this.prisma.materialYieldRecipeIssue.count({ where: { status: 'ISSUED' } }),
        ]).then(([yieldIssues, recipeIssues]) => yieldIssues + recipeIssues),
      );
    }
    if (has(BUSINESS_ROLES.KCS_STAFF)) {
      const kcs = this.countKcs(user.id);
      tasks.push(
        kcs.then(({ phoi, han, son }) => {
          counts.kcsPhoi = phoi;
          counts.kcsHan = han;
          counts.kcsSon = son;
        }),
      );
      // Tab KCS "Gỗ" (12/12/2026): lô tổ gỗ chờ chấm - xem countKcsGoPending.
      set('kcsGo', countKcsGoPending(this.prisma));
    }
    // Chuyền kiểm bằng quét QR (24/11/2026): số đợt công nhân chuyền kiểm báo chờ KCS chuyền kiểm chấm. Tắt công tắc: không có khoá.
    if (user.mfgRole === MfgRole.KCS_CHUYEN_KIEM && isCkDgQrEnabled()) {
      set(
        'kcsChuyenKiem',
        this.prisma.transferCheckBatch.count({
          where: { status: 'AWAITING_KCS', productionInvoiceItem: { cancelledAt: null } },
        }),
      );
    }
    if (has(BUSINESS_ROLES.SALES_STAFF)) {
      set('salesReadyToShip', this.salesOrdersService.countReadyToShip());
    }

    // Phần A – Đợt 4 (YC6): "Vật tư cần về" - người mua (vật tư mình phụ trách) và thủ kho (kho mình); người vừa mua vừa thủ kho
    // tính theo người mua. KHSX / QLSX / Sếp không có badge này (chỉ xem).
    if (has(BUSINESS_ROLES.PURCHASER) || has(BUSINESS_ROLES.WAREHOUSE_STAFF)) {
      set(
        'materialsDueNow',
        this.materialsDueService.countDueNow({
          id: user.id ?? '',
          roles: user.roles,
          warehouseScope: user.warehouseScope,
        }),
      );
    }

    await Promise.all(tasks);
    return new WorkQueueResponseDto({ counts });
  }

  /**
   * PI item WAITING_QLSX. Đề xuất cắt sắt cần xử lý tay KHÔNG còn cộng vào đây (QLSX không có màn xử lý; xem khoá
   * `adminCuttingNeedsAction` cho Admin). QLSX gắn xưởng (2026-11-12) chỉ đếm lệnh trong phạm vi THAO TÁC (xưởng mình +
   * SKU chưa có xưởng): lệnh xưởng khác mình không bấm được nên không được hiện số đỏ.
   */
  private async countQlsxProductionQueue(userId: string | undefined): Promise<number> {
    const scope = await this.workshopScope.getScope(userId);
    return this.prisma.productionInvoiceItem.count({
      where: {
        prodApprovalStatus: 'WAITING_QLSX',
        ...(scope.workshopId != null
          ? { OR: [{ workshopId: null }, { workshopId: scope.workshopId }] }
          : {}),
      },
    });
  }

  /**
   * N1 (18/11/2026): số SKU đã đóng gói đủ (Σ boxesPacked >= số lượng) mà QLSX chưa bấm "Kết thúc" - tính từ dữ liệu, không đọc
   * bảng tin, nên dữ liệu cũ trước deploy cũng có mặt. Phạm vi xưởng như countQlsxProductionQueue(): QLSX gắn xưởng chỉ đếm SKU
   * xưởng mình + SKU chưa có xưởng; QLSX chung đếm hết. Bỏ SKU quantity 0, lệnh / SKU đã huỷ.
   */
  private async countQlsxAwaitingFinish(userId: string | undefined): Promise<number> {
    const scope = await this.workshopScope.getScope(userId);
    const candidates = await this.prisma.productionInvoiceItem.findMany({
      where: {
        quantity: { gt: 0 },
        packagingRecords: { some: {} },
        productionOrder: {
          is: {
            floorStage: { not: 'FINISHED' },
            status: { not: 'CANCELLED' },
          },
        },
        productionInvoice: { is: { status: { not: 'CANCELLED' } } },
        ...(scope.workshopId != null
          ? { OR: [{ workshopId: null }, { workshopId: scope.workshopId }] }
          : {}),
      },
      select: { id: true, quantity: true },
    });
    if (candidates.length === 0) return 0;
    const packed = await this.prisma.packagingRecord.groupBy({
      by: ['productionInvoiceItemId'],
      where: { productionInvoiceItemId: { in: candidates.map((c) => c.id) } },
      _sum: { boxesPacked: true },
    });
    const packedById = new Map(
      packed.map((p) => [p.productionInvoiceItemId.toString(), p._sum.boxesPacked ?? 0]),
    );
    return candidates.filter((c) => (packedById.get(c.id.toString()) ?? 0) >= c.quantity).length;
  }

  /** null = kho của người gọi không phải kho Hàn của xưởng không có kho Sơn (không có khoá). */
  private async countWarehouseToPaintPending(
    warehouseScope: string | null,
  ): Promise<number | null> {
    if (!warehouseScope) return null;
    const n = await this.paintReminder.countPendingOrders(warehouseScope);
    if (n > 0) return n;
    return (await this.paintReminder.isPaintLegWeldWarehouse(warehouseScope)) ? 0 : null;
  }

  /**
   * Số ĐỀ XUẤT mua (chưa PURCHASED) có ít nhất 1 dòng chờ xử lý của vật tư mình phụ trách hoặc chưa gán người mua.
   * Khớp `pendingCount` của tab "Lệnh mua vật tư". Không có user.id thì chỉ đếm vật tư chưa gán người mua.
   */
  private async countPurchaserPending(userId: string | undefined): Promise<number> {
    return this.prisma.purchaseProposal.count({
      where: {
        status: { not: 'PURCHASED' },
        items: {
          some: {
            status: { in: PENDING_APPROVAL_STATUSES },
            material: {
              is: userId ? { OR: [{ buyerId: userId }, { buyerId: null }] } : { buyerId: null },
            },
          },
        },
      },
    });
  }

  /** Định mức mảnh (SAT) + chi tiết (DAY_SON) đã nộp, đang chờ KHSX ra quyết định (status=null -
   *  xem PlanFormManhReview/PlanFormDetailReview doc comment, MANH_GROUPS/DETAIL_GROUPS trong
   *  skus.service.ts chỉ thật sự dùng đúng 1 group mỗi bên, không phải cả 3 giá trị enum). */
  private async countKhsxSkuReview(): Promise<number> {
    const [manh, detail] = await Promise.all([
      this.prisma.planFormManhReview.count({ where: { group: 'SAT', status: null } }),
      this.prisma.planFormDetailReview.count({ where: { group: 'DAY_SON', status: null } }),
    ]);
    return manh + detail;
  }

  /** SKU chưa nộp định mức mảnh HOẶC vừa bị KHSX trả về - loại `origin='PRODUCTION_CONFIRM'` (SKU
   *  tự tạo khi Sếp duyệt PI item, ẩn khỏi mọi màn Spec - xem lệch #5 ở doc comment lớp). */
  private async countSpecManhQuota(): Promise<number> {
    return this.prisma.planForm.count({
      where: {
        AND: [
          // origin NULL (SKU tạo tay / cũ) cũng đếm: `not` của SQL loại cả NULL.
          { OR: [{ origin: null }, { origin: { not: 'PRODUCTION_CONFIRM' } }] },
          {
            OR: [
              { manhReviews: { none: { group: 'SAT' } } },
              { manhReviews: { some: { group: 'SAT', status: 'REJECTED' } } },
            ],
          },
        ],
      },
    });
  }

  /** Tương tự countSpecManhQuota() cho nhánh chi tiết (Sơn/Phụ kiện/Bao bì, group DAY_SON). */
  private async countSpecDetailQuota(): Promise<number> {
    return this.prisma.planForm.count({
      where: {
        AND: [
          // origin NULL (SKU tạo tay / cũ) cũng đếm: `not` của SQL loại cả NULL.
          { OR: [{ origin: null }, { origin: { not: 'PRODUCTION_CONFIRM' } }] },
          {
            OR: [
              { detailReviews: { none: { group: 'DAY_SON' } } },
              { detailReviews: { some: { group: 'DAY_SON', status: 'REJECTED' } } },
            ],
          },
        ],
      },
    });
  }

  /**
   * Gói màn Sếp (10/12/2026) việc 6, chốt Q5 = a: SKU ĐÃ DUYỆT còn trống số bộ / cont (`loadCont` null hoặc < 1) mà đang có lệnh
   * chưa xong / chưa huỷ (dòng lệnh chưa huỷ, lệnh chưa Hoàn tất / Huỷ, lệnh sản xuất của dòng chưa Xong / Huỷ / Kết thúc xưởng;
   * dòng chưa duyệt chưa có lệnh sản xuất vẫn tính). Không đếm mọi SKU cũ trống - số đỏ không phình vì mã không còn chạy.
   * Loại SKU `origin='PRODUCTION_CONFIRM'` như 2 khoá định mức kia. Không chặn lệnh, chỉ nhắc.
   */
  private async countSpecMissingLoadCont(): Promise<number> {
    return this.prisma.planForm.count({
      where: {
        status: 'APPROVED',
        AND: [
          { OR: [{ origin: null }, { origin: { not: 'PRODUCTION_CONFIRM' } }] },
          { OR: [{ mfgProduct: { loadCont: null } }, { mfgProduct: { loadCont: { lt: 1 } } }] },
          {
            mfgProduct: {
              productionInvoiceItems: {
                some: {
                  cancelledAt: null,
                  productionInvoice: { is: { status: { in: ['PLANNING', 'PRODUCING'] } } },
                  OR: [
                    { productionOrder: { is: null } },
                    {
                      productionOrder: {
                        is: {
                          status: { notIn: ['DONE', 'CANCELLED'] },
                          floorStage: { not: 'FINISHED' },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    });
  }

  /** null warehouseScope = tổng kho (Admin/Boss dùng role WAREHOUSE_STAFF hiếm khi xảy ra) - không
   *  lọc gì, đếm mọi kho. */
  private async countWarehouseTransferPending(warehouseScope: string | null): Promise<number> {
    const [slips, packed] = await Promise.all([
      this.prisma.warehouseTransfer.count({
        where: {
          status: 'PENDING',
          ...(warehouseScope ? { toWarehouse: { code: warehouseScope } } : {}),
        },
      }),
      // Phiếu chuyển hàng đã đóng gói giữa 2 kho thành phẩm - cũng nhận ở "Nhập nội bộ" (22/12/2026).
      this.prisma.cancelledGoodsTransfer.count({
        where: {
          kind: 'PACKED',
          receiveStatus: 'PENDING',
          ...(warehouseScope ? { toWarehouseCode: warehouseScope } : {}),
        },
      }),
    ]);
    return slips + packed;
  }

  /** Mirror đúng cách PurchaseProposalsService.receiveItem() xác định kho nhận: ưu tiên
   *  `receiveWarehouseCode` (ghi đè), fallback `Material.warehouseId` khi null. */
  private async countWarehousePurchaseReceiving(warehouseScope: string | null): Promise<number> {
    return this.prisma.purchaseProposalItem.count({
      where: {
        status: 'PURCHASING',
        ...(warehouseScope
          ? {
              OR: [
                { receiveWarehouseCode: warehouseScope },
                { receiveWarehouseCode: null, material: { warehouse: { code: warehouseScope } } },
              ],
            }
          : {}),
      },
    });
  }

  /**
   * Số đỏ menu KCS (P1, 18/11/2026): đợt công nhân đã báo mà KCS chưa chấm - đang mở (chưa bấm Chấm) + đã chốt (AWAITING_QC)
   * của 5 loại (đợt cắt, nhóm công đoạn phụ, lô mảnh Phôi / Hàn / Sơn, pat, chân nhôm), bỏ dòng có blockedReason (lệnh dừng /
   * chưa gắn SKU - dòng xám). Cùng nguồn kcs-pending với summary của QLSX và tin chờ lâu. Câu 10 (chốt 25/11/2026): KCS gắn xưởng
   * chỉ đếm đợt của xưởng mình (xưởng hàng đợi - Sơn theo xưởng sơn nhờ), cùng lọc màn KCS; KCS chưa gắn xưởng đếm hết như cũ.
   * tab kcs-phoi = Cắt / công đoạn phụ / pat / chân nhôm / lô mảnh Phôi; kcs-han / kcs-son = lô mảnh của tổ.
   */
  private async countKcs(userId?: string): Promise<{ phoi: number; han: number; son: number }> {
    const [items, scope] = await Promise.all([
      listKcsPendingItems(this.prisma),
      this.workshopScope.getScope(userId),
    ]);
    if (scope.workshopId == null) return countKcsByStage(items);
    const byStage = new Map<string, typeof items>();
    for (const i of items) byStage.set(i.stage, [...(byStage.get(i.stage) ?? []), i]);
    const kept = await Promise.all(
      [...byStage.entries()].map(([stage, rows]) =>
        filterByQueueWorkshop(
          this.prisma,
          scope.workshopId,
          stage as MfgStage,
          rows,
          (r) => r.productionInvoiceId,
        ),
      ),
    );
    return countKcsByStage(kept.flat());
  }
}
