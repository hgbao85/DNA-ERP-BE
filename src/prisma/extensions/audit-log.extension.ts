/**
 * Dynamic model dispatch (`client[modelKey]`) is inherently untyped - Prisma has no
 * generic "lookup a delegate by model name string" API. Disabled file-wide rather
 * than per call-site since every unsafe-* warning here traces back to that one gap.
 */
/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { AuditAction, Prisma, PrismaClient } from '../../generated/prisma/client';
import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { SOFT_DELETE_MODELS } from '../soft-delete-models.constant';

/** Models whose create/update/delete operations are recorded to AuditLog. */
const AUDITED_MODELS = new Set([
  'User',
  'Role',
  'UserRole',
  'RolePermission',
  // Phase 2 - independent master-data/BOM entities only, not junction/line-item rows
  // owned by a BomRevision (those change too often while DRAFT to be worth auditing -
  // see CONTRIBUTING.md "2. Audit log").
  'MaterialGroup',
  'Material',
  'Supplier',
  'DefectReason',
  'WeavingPoint',
  'Warehouse',
  'Customer',
  'MfgProduct',
  'ProductVariant',
  'Piece',
  'Part',
  'SegmentSpec',
  'BomRevision',
  // Sales Order + Production Order domain - chỉ audit bảng cha (entity nghiệp vụ độc lập),
  // không audit SalesOrderItem/ProductionInvoiceItem/PlanFormManhReview/PlanFormDetailReview
  // (con, đổi liên tục theo vòng đời cha) - cùng lý do BomPiece/BomPart không được audit.
  'SalesOrder',
  'PlanForm',
  'ProductionInvoice',
  // Phase 3 - WarehouseTransfer là entity nghiệp vụ độc lập với workflow duyệt riêng (PENDING ->
  // CONFIRMED/REJECTED), cùng tier với SalesOrder/ProductionInvoice. Không audit StockLedger
  // (tự nó đã là sổ ghi chép bất biến, có createdBy/createdAt riêng - audit lại là dư thừa),
  // StockQuant (cache, được đồng bộ bởi trigger DB nên Prisma extension không thấy các lần ghi
  // đó), hay WarehouseTransferItem/Reservation (dòng con, cùng lý do BomPiece không được audit).
  'WarehouseTransfer',
  // Phase 9 - SteelIssue/QcReview là entity nghiệp vụ độc lập (mỗi cái có state machine/workflow
  // riêng: ISSUED->...->QC_PASSED, XOR steelIssueId/productionBatchId), cùng tier với
  // WarehouseTransfer. Không audit CutBundle/CutPatternSegment (dòng con immutable ghi 1 lần lúc
  // complete-cutting, cùng lý do BomPiece/WarehouseTransferItem không được audit).
  'SteelIssue',
  'QcReview',
  // Vấn đề M1 audit 26/08/2026 - MaterialIssue/PackagingIssue/ProductionBatch là anh em cùng đợt
  // (Phase 9d, cùng idiom SteelIssue: mỗi cái có id/idempotencyKey/actor/timestamp riêng, workflow
  // state machine riêng - MaterialIssue ISSUED->RECEIVED, ProductionBatch AWAITING_QC->QC_DONE)
  // nhưng bị bỏ sót khi thêm SteelIssue ở trên - không có comment nào giải thích đây là loại trừ
  // có chủ đích. StockReservation cũng thêm cùng đợt: có state machine riêng (ACTIVE->RELEASED,
  // consumedQty cộng dồn qua nhiều lần update) - KHÁC WarehouseTransferReservation (dòng con 1-1
  // của đúng 1 WarehouseTransfer qua transferId, cố ý loại trừ, xem comment Phase 3 ở trên).
  'MaterialIssue',
  'PackagingIssue',
  // Phụ kiện theo lệnh (12/12/2026) - anh em PackagingIssue.
  'AccessoryIssue',
  'ProductionBatch',
  'StockReservation',
  // Phase 8/9 - nhánh DÍNH TIỀN, bổ sung 2026-08-15 (D.c1-no-audit-on-money-path). Trước đó cả
  // chuỗi duyệt phương án cắt -> đề xuất mua -> chọn NCC/giá -> nhận hàng KHÔNG để lại một dòng
  // audit nào ở server: ai duyệt giá nào, lúc nào, đổi từ gì sang gì đều không truy được. Phía FE
  // có logAction() nhưng ghi vào mockStore trong trình duyệt, mất sạch khi F5.
  // Mọi chuyển trạng thái của 2 bảng này đều đi qua .update() nên chỉ cần khai tên ở đây là có
  // đủ oldValue/newValue + actor + ip + correlationId, không phải sửa service nào.
  // Bảng con (PurchaseProposalItem/Quote, CuttingProposalLine/Pattern) CỐ Ý không auto-audit -
  // cùng lý do BomPiece/WarehouseTransferItem không có; riêng quyết định chọn NCC/giá lúc duyệt
  // và việc xoá báo giá lúc requote được ghi TAY bằng writeAuditLog() trong
  // PurchaseProposalsService (approve/requote) vì đó là quyết định tiền, không phải dòng con
  // đổi liên tục.
  'PurchaseProposal',
  'CuttingProposal',
  // 2026-09-30: KHSX tự đổi ngưỡng hao hụt mặc định cắt sắt (SystemConfig) - thay đổi ảnh hưởng mọi
  // phương án cắt về sau nên phải truy được ai đổi, từ bao nhiêu sang bao nhiêu. Singleton 1 dòng,
  // đổi hiếm nên không lo nhiễu.
  'SystemConfig',
  // 16/11/2026: danh mục "Công thức vật tư thành phẩm" (Admin) - trước chỉ có nhật ký mock ở FE, nay
  // trang Admin "Nhật ký hoạt động" đọc bảng audit_logs thật nên phải để BE tự ghi như mọi danh mục khác.
  'MaterialYieldRecipe',
  // XK8 (rà soát 14/11, 18/11/2026): phiếu xuất XK - nhật ký ghi ai tạo / xuất / huỷ (bảng không có cột người huỷ).
  'IssueSlip',
  // 24/11/2026: giao nhận giữa tổ - QLSX mở chặn (ai mở, bao nhiêu, lý do). Chỉ thêm.
  'StageHandoverOverride',
]);

/** Minimal shape needed to dynamically call `client[modelKey].findFirst(...)` by model name. */
interface DynamicDelegateClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [modelKey: string]: any;
}

function toModelKey(model: string): string {
  return model.charAt(0).toLowerCase() + model.slice(1);
}

function extractId(record: unknown): string {
  if (record && typeof record === 'object' && 'id' in record) {
    return String(record.id);
  }
  return 'unknown';
}

/**
 * Strip fields that must never land in an audit-log snapshot, even hashed - audit_logs
 * is typically readable by a wider group than raw DB access, so storing the argon2 hash
 * there just widens the offline-brute-force attack surface for no benefit (nothing ever
 * reads password back out of an audit entry).
 */
const REDACTED_FIELDS: Partial<Record<string, string[]>> = {
  User: ['password'],
};

function redact(model: string, record: unknown): unknown {
  const fields = REDACTED_FIELDS[model];
  if (!fields || !record || typeof record !== 'object') {
    return record;
  }
  const clone = { ...(record as Record<string, unknown>) };
  for (const field of fields) {
    if (field in clone) {
      delete clone[field];
    }
  }
  return clone;
}

/**
 * Exported so callers that deliberately bypass AUDITED_MODELS (e.g. a service writing a
 * manual entry for a model excluded from the automatic per-model dispatch above, such as
 * ProductionInvoiceItem's approval transitions - see production-invoices.service.ts) reuse
 * the same actor/ip/correlation-id attribution instead of re-deriving it from ClsService.
 */
export async function writeAuditLog(
  client: Pick<PrismaClient, 'auditLog'>,
  cls: ClsService<AppClsStore>,
  entry: {
    action: AuditAction;
    tableName: string;
    recordId: string;
    oldValue?: unknown;
    newValue?: unknown;
  },
): Promise<void> {
  const userId = cls.isActive() ? cls.get('userId') : undefined;
  const ip = cls.isActive() ? cls.get('ip') : undefined;
  const correlationId = cls.isActive() ? cls.getId() : undefined;

  await client.auditLog.create({
    data: {
      userId: userId ?? null,
      action: entry.action,
      tableName: entry.tableName,
      recordId: entry.recordId,
      oldValue: entry.oldValue ?? Prisma.JsonNull,
      newValue: entry.newValue ?? Prisma.JsonNull,
      ipAddress: ip ?? null,
      correlationId: correlationId ?? null,
    },
  });
}

/**
 * Prisma Client Extension standing in for the deprecated `$use` middleware API:
 * records create/update/delete on tracked models to AuditLog, attributing the
 * change to the current request's user/ip/correlation id via nestjs-cls.
 *
 * Known limitation: batch operations (updateMany/deleteMany) are not audited
 * per-row here to keep the scaffold simple - extend if a future module needs it.
 */
export function withAuditLog(cls: ClsService<AppClsStore>) {
  return Prisma.defineExtension((client) => {
    // Prisma's generic `Exact` machinery can't structurally verify the extended
    // client against a plain PrismaClient pick, even though it's a superset at
    // runtime - cast once here rather than fighting it at every call site.
    /**
     * B5 (23/11/2026): client dùng để đọc "trước khi sửa" và ghi nhật ký cho ĐÚNG câu lệnh đang chạy. Câu lệnh nằm trong
     * transaction tương tác (Prisma báo qua `__internalParams.transaction.kind === 'itx'`) -> dùng client của chính transaction
     * đó (createExtendedPrismaClient đặt vào CLS `prismaTx`): nhật ký commit / rollback cùng dữ liệu, không mở kết nối thứ 2,
     * "trước khi sửa" thấy cả thay đổi trước đó trong cùng transaction. Câu lệnh ngoài transaction (kể cả câu cố ý chạy ngoài
     * trong lúc một transaction đang mở) -> client gốc như trước.
     */
    const dbFor = (params: unknown): DynamicDelegateClient => {
      const t = (params as { __internalParams?: { transaction?: { kind?: string } } })
        .__internalParams?.transaction;
      if (t?.kind === 'itx' && cls.isActive()) {
        const tx: unknown = cls.get('prismaTx');
        if (tx) return tx;
      }
      return client;
    };
    const auditClient = (db: DynamicDelegateClient) =>
      db as unknown as Pick<PrismaClient, 'auditLog'>;
    /** Bản ghi trước khi sửa / xoá. Client của transaction là client ngoài cùng nên lớp xoá mềm ép `deletedAt = null` - dòng
     *  đã xoá mềm (vd đang khôi phục) không đọc được trong transaction thì đọc lại bằng client gốc (trạng thái đã commit). */
    const readBefore = async (db: DynamicDelegateClient, model: string, where: unknown) => {
      const modelKey = toModelKey(model);
      const row: unknown = await db[modelKey].findFirst({ where }).catch(() => null);
      if (row != null || db === client || !SOFT_DELETE_MODELS.has(model)) return row;
      const committed: unknown = await (client as DynamicDelegateClient)[modelKey]
        .findFirst({ where })
        .catch(() => null);
      return committed;
    };

    return client.$extends({
      name: 'audit-log',
      query: {
        $allModels: {
          async create(params) {
            const { model, args, query } = params;
            const result = await query(args);
            if (AUDITED_MODELS.has(model)) {
              await writeAuditLog(auditClient(dbFor(params)), cls, {
                action: AuditAction.CREATE,
                tableName: model,
                recordId: extractId(result),
                newValue: redact(model, result),
              });
            }
            return result;
          },
          async update(params) {
            const { model, args, query } = params;
            const db = dbFor(params);
            let before: unknown = null;
            if (AUDITED_MODELS.has(model)) {
              before = await readBefore(db, model, args.where);
            }
            const result = await query(args);
            if (AUDITED_MODELS.has(model)) {
              await writeAuditLog(auditClient(db), cls, {
                action: AuditAction.UPDATE,
                tableName: model,
                recordId: extractId(result) !== 'unknown' ? extractId(result) : extractId(before),
                oldValue: redact(model, before),
                newValue: redact(model, result),
              });
            }
            return result;
          },
          async delete(params) {
            const { model, args, query } = params;
            // Soft-deletable models never reach a real DELETE: the soft-delete extension
            // rewrites the operation into an UPDATE before it gets here, which is where
            // it's logged instead. Logging it again here would double-count the action.
            const shouldAudit = AUDITED_MODELS.has(model) && !SOFT_DELETE_MODELS.has(model);
            const db = dbFor(params);
            let before: unknown = null;
            if (shouldAudit) {
              before = await readBefore(db, model, args.where);
            }
            const result = await query(args);
            if (shouldAudit) {
              await writeAuditLog(auditClient(db), cls, {
                action: AuditAction.DELETE,
                tableName: model,
                recordId: extractId(before) !== 'unknown' ? extractId(before) : extractId(result),
                oldValue: redact(model, before),
              });
            }
            return result;
          },
        },
      },
    });
  });
}
