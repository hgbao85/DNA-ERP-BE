import { PermissionAction } from '../../generated/prisma/client';
import { PERMISSION_MODULES } from './permission-modules.constant';

/**
 * Gói 2 (08/12/2026): quyền XEM thêm cho tài khoản có `User.statsStages` chứa PHOI (thủ kho thống kê Phôi - Hàn).
 *
 * Màn "Nhập sản lượng" > tab "Nhập tay" (Vật tư TP / chân nhôm / chốt, pat tồn chung) gọi các GET cũ của màn Phôi; vai
 * WAREHOUSE_STAFF không có quyền xem của chúng nên bị 403 "Tài khoản chưa được cấp quyền: PRODUCTION_BATCH:VIEW". Thay vì nới
 * vai (mọi thủ kho sẽ được hưởng), `derivePermissions` chỉ cộng các quyền dưới đây cho đúng tài khoản có tổ Phôi trong statsStages.
 * CHỈ VIEW - không CREATE / UPDATE / APPROVE. Không GET nào dưới đây có @RequireMfgRole.
 *
 * | GET (FE gọi)                                                      | Quyền                      |
 * | /production-orders                                                | PRODUCTION_ORDER:VIEW      |
 * | /production-orders/production-batch-plan/batch                    | PRODUCTION_BATCH:VIEW      |
 * | /production-orders/:id/production-batches, .../piece-step-bundles | PRODUCTION_BATCH:VIEW      |
 * | /production-invoices/:id/material-yield-step-bundles              | PRODUCTION_BATCH:VIEW      |
 * | /material-yield-recipes/shared-pool/summary                       | PRODUCTION_BATCH:VIEW      |
 * | /material-yield-recipes, /production-invoices/:id/...-recipe-demand | MATERIAL_YIELD_RECIPE:VIEW |
 * | /production-invoices/:id/material-yield-recipe-issues             | MATERIAL_YIELD_ISSUE:VIEW  |
 * | /qc-reviews                                                       | QC_REVIEW:VIEW             |
 */
export const STATS_ENTRY_VIEW_GRANTS: readonly string[] = [
  PERMISSION_MODULES.PRODUCTION_ORDER,
  PERMISSION_MODULES.PRODUCTION_BATCH,
  PERMISSION_MODULES.MATERIAL_YIELD_RECIPE,
  PERMISSION_MODULES.MATERIAL_YIELD_ISSUE,
  PERMISSION_MODULES.QC_REVIEW,
].map((module) => `${module}:${PermissionAction.VIEW}`);
