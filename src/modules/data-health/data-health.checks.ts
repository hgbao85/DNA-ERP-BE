import { Prisma } from '../../generated/prisma/client';
import { NOT_CANCELLED_ORDER } from '../../common/utils/cancelled-order.util';
import { isSteelBarMaterial } from '../../common/utils/countable-unit.util';
import { lenhDisplayCode } from '../../common/utils/lenh-code.util';
import type { PrismaServiceType } from '../../prisma/prisma.service';
import { SHARED_POOL_PURCHASE_FAILED_KEY } from '../notifications/notification-types';
import {
  loadConsumableDemandData,
  loadCuttingSteelIds,
  loadMaterialIdsUsedByOrders,
  toDemandOrder,
} from '../production-invoices/non-steel-demand.util';
import { loadMissingYieldRecipes } from '../material-yield-recipes/missing-recipe.util';
import type { DataHealthAreaCode } from './data-health.areas';
import { ROW_LIMIT } from './data-health.constants';
import { loadStaleKcsRows } from './data-health.kcs';

export { ROW_LIMIT };

export type DataHealthSeverity = 'HIGH' | 'MEDIUM' | 'LOW';

export interface DataHealthColumn {
  key: string;
  label: string;
}

/**
 * Một phép kiểm "Kiểm tra dữ liệu" (2026-10-28, changelog 2026-09-25 mục 32.19-32.20). CHỈ ĐỌC - câu SQL không được ghi/khoá
 * gì (không FOR UPDATE), vì tự chạy nền 2 lần mỗi ngày (lượt 0 giờ và 12 giờ giờ VN, lúc máy chủ thức, có thể giữa giờ làm)
 * và cả khi Admin bấm "Kiểm ngay".
 *
 * `sql` PHẢI trả cột `entity_key` (khoá ổn định của đối tượng, để nhận ra cùng 1 dòng giữa các lần chạy) + đúng các cột khai ở
 * `columns` (FE dựng bảng theo `columns`, không biết gì riêng về từng phép kiểm). Mọi phép kiểm tự `LIMIT ${ROW_LIMIT}`.
 *
 * Các phép kiểm tồn kho / sổ cái chỉ kiểm dòng VẬT TƯ (materialId), CHƯA kiểm đoạn cắt / mảnh / biến thể: DB test có rất nhiều đoạn tồn âm mà chưa rõ có
 * phải đúng nghiệp vụ (đoạn dư để dưới xưởng, xuất trước nhập) - kiểm luôn thì toàn báo nhầm.
 */
interface DataHealthCheckBase {
  code: string;
  /** Bước của luồng ERP mà phép kiểm thuộc về (22/12/2026) - BẮT BUỘC để tsc báo khi thêm phép kiểm mà quên gán. */
  area: DataHealthAreaCode;
  title: string;
  severity: DataHealthSeverity;
  /** Vì sao bất thường này đáng lo (hiện cho Admin). */
  description: string;
  /** Gợi ý xử lý. */
  hint: string;
  columns: DataHealthColumn[];
}

/**
 * Phép kiểm chạy bằng hàm (vòng 3): trả các dòng giống hệt dạng `$queryRaw` (có `entity_key` + đúng các cột khai ở `columns`),
 * tự xếp và tự cắt tối đa ROW_LIMIT dòng. `now` = giờ bắt đầu lần chạy. CHỈ ĐỌC.
 */
export type DataHealthLoader = (
  db: PrismaServiceType,
  now: Date,
  ctx?: DataHealthLoaderContext,
) => Promise<Record<string, unknown>[]>;

/**
 * Ngữ cảnh service đưa cho loader (22/12/2026). `activeSolveIds`: id lượt tính cắt đang chờ / đang chạy trong hàng đợi trong BỘ NHỚ
 * của tiến trình này (rỗng khi không lấy được service tính cắt). Loader cũ không dùng tham số này.
 */
export interface DataHealthLoaderContext {
  activeSolveIds: string[];
}

/** Đúng MỘT trong hai: `sql` (câu SQL) hoặc `load` (hàm). */
export type DataHealthCheck = DataHealthCheckBase &
  ({ sql: Prisma.Sql; load?: never } | { load: DataHealthLoader; sql?: never });

/** Lọc dòng sổ cái / tồn kho chỉ của VẬT TƯ (không phải đoạn, mảnh, biến thể). */
const MATERIAL_ROW = Prisma.sql`"materialId" IS NOT NULL AND "segmentSpecId" IS NULL AND "pieceId" IS NULL
  AND "productVariantId" IS NULL`;

/**
 * PI đã xong: MỌI lệnh sản xuất đã "Kết thúc" (floorStage FINISHED) và không còn SKU chưa huỷ nào thiếu lệnh sản xuất - cùng điều
 * kiện với `isInvoiceFinished` (src/common/utils/finished-invoice.util.ts), chỗ quyết định nhả và giữ hàng.
 */
const FINISHED_PI_CTE = Prisma.sql`finished_pi AS (
  SELECT i."productionInvoiceId" AS pid
  FROM production_orders o JOIN production_invoice_items i ON i.id = o."productionInvoiceItemId"
  WHERE i."productionInvoiceId" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM production_invoice_items x
      WHERE x."productionInvoiceId" = i."productionInvoiceId" AND x."cancelledAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM production_orders xo WHERE xo."productionInvoiceItemId" = x.id))
  GROUP BY 1 HAVING bool_and(o."floorStage" = 'FINISHED'))`;

/** Vật tư (cột `materialRef`) là vật tư RA của công thức đã bật tồn chung (chốt / pat) - tồn âm của nó là cảnh báo, không phải lỗi. */
const SHARED_POOL_OUTPUT_RECIPE = (materialRef: string) =>
  Prisma.sql`SELECT 1 FROM material_yield_recipes ytc
    WHERE ytc."outputMaterialId" = ${Prisma.raw(materialRef)} AND ytc."isActive" AND ytc."sharedPoolSince" IS NOT NULL`;

/**
 * Mã lệnh hiển thị theo cùng luật `lenhDisplayCode` / `loadLenhDisplayCodes` (src/common/utils/lenh-code.util.ts): các số LSX
 * KHÁC NHAU (đã bỏ khoảng trắng hai đầu, khác rỗng) của MỌI dòng của PI - kể cả dòng đã huỷ - theo thứ tự dòng (id tăng, lấy lần
 * xuất hiện đầu), nối " + "; không có thì mã PI. `piIdExpr` là biểu thức SQL (do code này viết, không phải dữ liệu người dùng)
 * cho id của PI.
 */
const lenhCodeSql = (piIdExpr: string) =>
  Prisma.sql`coalesce((SELECT string_agg(t.code, ' + ' ORDER BY t.first_id) FROM (
      SELECT btrim(x."lsxCode", chr(32) || chr(9) || chr(10) || chr(13)) AS code, min(x.id) AS first_id
      FROM production_invoice_items x
      WHERE x."productionInvoiceId" = ${Prisma.raw(piIdExpr)} AND x."lsxCode" IS NOT NULL
        AND btrim(x."lsxCode", chr(32) || chr(9) || chr(10) || chr(13)) <> ''
      GROUP BY 1) t),
    (SELECT code FROM production_invoices WHERE id = ${Prisma.raw(piIdExpr)}))`;

/** 'DD/MM/YYYY HH:mm' giờ VN (UTC+7, không giờ mùa hè) - độc lập múi giờ máy. */
function formatVnDateTime(d: Date): string {
  const v = new Date(d.getTime() + 7 * 3_600_000).toISOString();
  return `${v.slice(8, 10)}/${v.slice(5, 7)}/${v.slice(0, 4)} ${v.slice(11, 16)}`;
}

/**
 * Dòng mua chưa ký của vật tư ngoài sắt mà lệnh không còn dùng (26/12/2026) - cùng cách xét "còn dùng" với bước hạ dòng thừa
 * (dropUnneededNonSteelLines). Bỏ qua lệnh còn SKU chưa huỷ mà chưa có lệnh sản xuất: chưa biết định mức của SKU đó. CHỈ ĐỌC.
 */
async function loadUnusedPurchaseLineRows(
  db: PrismaServiceType,
): Promise<Record<string, unknown>[]> {
  const items = await db.purchaseProposalItem.findMany({
    where: {
      status: { in: ['NEW', 'QUOTING', 'SUBMITTED', 'REJECTED'] },
      sharedPool: false,
      buyQty: { gt: 0 },
      proposal: { productionInvoice: { status: { not: 'CANCELLED' } } },
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      materialId: true,
      buyQty: true,
      stockLengthMm: true,
      material: {
        select: {
          code: true,
          name: true,
          steelSubGroup: true,
          materialGroup: { select: { systemKey: true } },
        },
      },
      proposal: { select: { productionInvoiceId: true } },
    },
  });
  const piIds = [
    ...new Set(
      items.flatMap((i) =>
        i.proposal.productionInvoiceId != null ? [i.proposal.productionInvoiceId] : [],
      ),
    ),
  ];
  if (piIds.length === 0) return [];
  const invoices = await db.productionInvoice.findMany({
    where: { id: { in: piIds } },
    select: {
      id: true,
      code: true,
      items: {
        orderBy: { id: 'asc' },
        select: { lsxCode: true, cancelledAt: true, productionOrder: { select: { id: true } } },
      },
    },
  });
  const comparable = invoices.filter((pi) =>
    pi.items.every((it) => it.cancelledAt != null || it.productionOrder != null),
  );
  const orders = await db.productionOrder.findMany({
    where: {
      productionInvoiceItem: { productionInvoiceId: { in: comparable.map((p) => p.id) } },
      ...NOT_CANCELLED_ORDER,
    },
    include: {
      productionInvoiceItem: { select: { warehouseCode: true, productionInvoiceId: true } },
    },
  });
  const groups = new Map<string, ReturnType<typeof toDemandOrder>[]>(
    comparable.map((pi) => [pi.id.toString(), []]),
  );
  for (const order of orders) {
    const piId = order.productionInvoiceItem.productionInvoiceId;
    if (piId != null) groups.get(piId.toString())?.push(toDemandOrder(order));
  }
  const used = await loadMaterialIdsUsedByOrders(db, groups);
  const cuttingSteel = new Map<string, Set<string>>();
  for (const pi of comparable) {
    cuttingSteel.set(pi.id.toString(), new Set(await loadCuttingSteelIds(db, pi.id)));
  }
  const codes = new Map(comparable.map((pi) => [pi.id.toString(), lenhDisplayCode(pi, pi.items)]));
  const rows: Record<string, unknown>[] = [];
  for (const item of items) {
    const piKey = item.proposal.productionInvoiceId?.toString() ?? '';
    const materialId = item.materialId.toString();
    if (!codes.has(piKey)) continue;
    const steelBar = isSteelBarMaterial({
      stockLengthMm: item.stockLengthMm,
      steelSubGroup: item.material.steelSubGroup,
      groupSystemKey: item.material.materialGroup?.systemKey,
    });
    if (steelBar) continue;
    if (used.get(piKey)?.has(materialId) || cuttingSteel.get(piKey)?.has(materialId)) continue;
    rows.push({
      entity_key: `ppi:${item.id}`,
      lenh: codes.get(piKey),
      vat_tu: item.material.code,
      ten: item.material.name,
      can_mua: item.buyQty.toNumber(),
    });
    if (rows.length >= ROW_LIMIT) break;
  }
  return rows;
}

/**
 * Vật tư thuộc từ 2 nguồn mua trở lên (26/12/2026): định mức theo mảnh, tiêu hao (cùng cách gom với lượt tính mua), nguyên liệu
 * của công thức làm theo lệnh (công thức tồn chung mua dòng riêng nên không tính), phương án cắt đã duyệt. Định mức lấy bản đang
 * dùng. CHỈ ĐỌC.
 */
async function loadTwoSourceMaterialRows(
  db: PrismaServiceType,
): Promise<Record<string, unknown>[]> {
  const revisions = await db.bomRevision.findMany({
    where: { status: 'ACTIVE' },
    select: { id: true },
  });
  const revisionIds = revisions.map((r) => r.id);
  const [consumable, byPiece, recipes, cutting] = await Promise.all([
    loadConsumableDemandData(db, revisionIds),
    db.pieceMaterialYield.findMany({
      where: { bomRevisionId: { in: revisionIds } },
      select: { materialId: true },
    }),
    db.materialYieldRecipe.findMany({
      where: { isActive: true, sharedPoolSince: null },
      select: { inputMaterialId: true },
    }),
    db.cuttingProposalLine.findMany({
      where: { cuttingProposal: { status: 'APPROVED' } },
      select: { materialId: true },
    }),
  ]);
  const sources: [string, bigint[]][] = [
    ['theo mảnh', byPiece.map((r) => r.materialId)],
    [
      'tiêu hao',
      [
        ...consumable.pieceMaterialItems,
        ...consumable.consumableBoms,
        ...consumable.accessoryItems,
      ].map((r) => r.materialId),
    ],
    ['công thức theo lệnh', recipes.map((r) => r.inputMaterialId)],
    ['cắt sắt', cutting.map((r) => r.materialId)],
  ];
  const byMaterial = new Map<string, Set<string>>();
  for (const [label, ids] of sources) {
    for (const id of ids) {
      const key = id.toString();
      byMaterial.set(key, (byMaterial.get(key) ?? new Set<string>()).add(label));
    }
  }
  const doubled = [...byMaterial].filter(([, set]) => set.size > 1);
  if (doubled.length === 0) return [];
  const materials = await db.material.findMany({
    where: { id: { in: doubled.map(([id]) => BigInt(id)) } },
    orderBy: { code: 'asc' },
    take: ROW_LIMIT,
    select: { id: true, code: true, name: true },
  });
  return materials.map((m) => ({
    entity_key: `material:${m.id}`,
    vat_tu: m.code,
    ten: m.name,
    nguon: [...(byMaterial.get(m.id.toString()) ?? [])].join(', '),
  }));
}

/**
 * Vật tư tự làm (pat, chân nhôm...) đang dùng mà nguyên liệu cắt chưa được tính mua (29/12/2026): `needsSharedPool` false = chưa có
 * công thức, true = có công thức nhưng chưa bật "Theo tồn chung". Tối đa 5 mã lệnh mỗi dòng cho dễ đọc. CHỈ ĐỌC.
 */
async function loadMissingRecipeRows(
  db: PrismaServiceType,
  needsSharedPool: boolean,
): Promise<Record<string, unknown>[]> {
  const rows = (await loadMissingYieldRecipes(db)).filter(
    (r) => r.needsSharedPool === needsSharedPool,
  );
  return rows.slice(0, ROW_LIMIT).map((r) => {
    const more = r.lenhCodes.length - 5;
    return {
      entity_key: `material:${r.materialId}`,
      vat_tu: r.code,
      ten: r.name,
      sku: r.products.join(', '),
      lenh: r.lenhCodes.slice(0, 5).join(', ') + (more > 0 ? ` và ${more} lệnh khác` : '') || '-',
      can: r.requiredQty,
    };
  });
}

/**
 * Lượt tính cắt treo (22/12/2026, góp ý B điểm 4): lượt CALCULATING quá 30 phút TRỪ các lượt còn trong hàng đợi / đang chạy của
 * máy chủ (`ctx.activeSolveIds`) - lượt chờ lâu vì hàng đợi dài không phải treo. Mã lệnh theo cùng luật `lenhCodeSql`: các LSX
 * khác nhau của MỌI dòng PI (kể cả dòng đã huỷ) nối " + ", không có thì mã PI. CHỈ ĐỌC.
 */
async function loadCuttingStuckRows(
  db: PrismaServiceType,
  now: Date,
  ctx?: DataHealthLoaderContext,
): Promise<Record<string, unknown>[]> {
  const active = (ctx?.activeSolveIds ?? [])
    .filter((id) => /^\d+$/.test(id))
    .map((id) => BigInt(id));
  const invoiceSelect = {
    code: true,
    items: { select: { lsxCode: true }, orderBy: { id: 'asc' as const } },
  };
  const rows = await db.cuttingProposal.findMany({
    where: {
      status: 'CALCULATING',
      requestedAt: { lt: new Date(now.getTime() - 30 * 60_000) },
      ...(active.length > 0 ? { id: { notIn: active } } : {}),
    },
    orderBy: { requestedAt: 'asc' },
    take: ROW_LIMIT,
    select: {
      id: true,
      requestedAt: true,
      productionOrderId: true,
      productionInvoiceId: true,
      productionInvoice: { select: invoiceSelect },
      productionOrder: {
        select: {
          productionInvoiceItem: { select: { productionInvoice: { select: invoiceSelect } } },
        },
      },
      requestedBy: { select: { firstName: true, lastName: true } },
    },
  });
  return rows.map((cp) => {
    const pi = cp.productionInvoice ?? cp.productionOrder?.productionInvoiceItem?.productionInvoice;
    const lsx: string[] = [];
    for (const it of pi?.items ?? []) {
      const c = it.lsxCode?.trim();
      if (c && !lsx.includes(c)) lsx.push(c);
    }
    const name = cp.requestedBy
      ? `${cp.requestedBy.lastName} ${cp.requestedBy.firstName}`.trim()
      : '';
    return {
      entity_key: `cp:${cp.id}`,
      lenh: lsx.length > 0 ? lsx.join(' + ') : (pi?.code ?? null),
      loai_luot:
        cp.productionOrderId === null && cp.productionInvoiceId === null
          ? 'Trước khi tạo lệnh'
          : 'Của lệnh',
      nguoi_tinh: name || '-',
      bat_dau_tinh: formatVnDateTime(cp.requestedAt),
      so_phut: Math.floor((now.getTime() - cp.requestedAt.getTime()) / 60_000),
    };
  });
}

/**
 * Dòng phiếu xuất của đối tượng ĐÃ CHẾT (SKU đã huỷ, lệnh đã huỷ / hoàn thành, hoặc mọi SKU còn hiệu lực đã Kết thúc): dùng chung
 * cho DRAFT_SLIP_DEAD_TARGET (bắt) và STALE_DRAFT_SLIP (loại ra) để một phiếu chỉ hiện ở một thẻ. Bí danh: l (dòng phiếu), o, i, pi.
 */
const DEAD_SLIP_LINE_FROM = Prisma.sql`issue_slip_lines l
  LEFT JOIN production_orders o ON o.id = l."productionOrderId"
  LEFT JOIN production_invoice_items i ON i.id = o."productionInvoiceItemId"
  JOIN production_invoices pi ON pi.id = coalesce(l."productionInvoiceId", i."productionInvoiceId")`;
const DEAD_SLIP_LINE_WHERE = Prisma.sql`(i."cancelledAt" IS NOT NULL OR pi.status IN ('CANCELLED', 'DONE')
  OR (
    EXISTS (SELECT 1 FROM production_invoice_items ai WHERE ai."productionInvoiceId" = pi.id AND ai."cancelledAt" IS NULL)
    AND NOT EXISTS (
      SELECT 1 FROM production_invoice_items ai
      LEFT JOIN production_orders ao ON ao."productionInvoiceItemId" = ai.id
      WHERE ai."productionInvoiceId" = pi.id AND ai."cancelledAt" IS NULL
        AND ao."floorStage" IS DISTINCT FROM 'FINISHED')))`;

/** Nhãn tiếng Việt của tổ sản xuất (cột `colRef` kiểu MfgStage). */
const stageLabelSql = (colRef: string) =>
  Prisma.raw(
    `CASE ${colRef}::text WHEN 'PHOI' THEN 'Phôi' WHEN 'HAN' THEN 'Hàn' WHEN 'SON' THEN 'Sơn' WHEN 'GO' THEN 'Gỗ' WHEN 'DAN' THEN 'Đan' ELSE ${colRef}::text END`,
  );

export const DATA_HEALTH_CHECKS: DataHealthCheck[] = [
  {
    code: 'STOCK_LEDGER_MISMATCH',
    area: 'TON_KHO',
    title: 'Tồn kho lệch sổ cái',
    severity: 'HIGH',
    description:
      'Số tồn đang hiện khác tổng nhập − xuất trong sổ cái. Tồn được hệ thống tự cộng theo sổ cái nên lệch nghĩa là có ai sửa thẳng dữ liệu hoặc có lỗi ghi sổ.',
    hint: 'Đối chiếu sổ cái của vật tư đó; sửa bằng bút toán điều chỉnh, không sửa tay bảng tồn.',
    columns: [
      { key: 'kho', label: 'Kho' },
      { key: 'vat_tu', label: 'Vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'chieu_dai', label: 'Dài (mm)' },
      { key: 'quy_cach', label: 'Quy cách' },
      { key: 'ton_kho', label: 'Tồn đang hiện' },
      { key: 'so_cai', label: 'Theo sổ cái' },
    ],
    sql: Prisma.sql`
      WITH led AS (
        SELECT wh, "materialId", "stockLengthMm", spec, SUM(q) AS qty FROM (
          SELECT "toWarehouseId" AS wh, "materialId", "stockLengthMm", spec, qty AS q FROM stock_ledger WHERE ${MATERIAL_ROW}
          UNION ALL
          SELECT "fromWarehouseId", "materialId", "stockLengthMm", spec, -qty FROM stock_ledger WHERE ${MATERIAL_ROW}
        ) x GROUP BY 1, 2, 3, 4
      ), quant AS (
        SELECT "warehouseId" AS wh, "materialId", "stockLengthMm", spec, SUM(qty) AS qty
        FROM stock_quant WHERE ${MATERIAL_ROW} GROUP BY 1, 2, 3, 4
      ), k AS (
        SELECT wh, "materialId", "stockLengthMm", spec FROM led
        UNION SELECT wh, "materialId", "stockLengthMm", spec FROM quant
      )
      SELECT concat('wh:', w.id, '|mat:', m.id, '|len:', k."stockLengthMm", '|spec:', k.spec) AS entity_key,
        w.code AS kho, m.code AS vat_tu, m.name AS ten, k."stockLengthMm" AS chieu_dai, k.spec AS quy_cach,
        COALESCE(quant.qty, 0) AS ton_kho, COALESCE(led.qty, 0) AS so_cai
      FROM k
      LEFT JOIN led USING (wh, "materialId", "stockLengthMm", spec)
      LEFT JOIN quant USING (wh, "materialId", "stockLengthMm", spec)
      JOIN warehouses w ON w.id = k.wh
      JOIN materials m ON m.id = k."materialId"
      WHERE NOT w."isVirtual" AND COALESCE(quant.qty, 0) <> COALESCE(led.qty, 0)
      ORDER BY w.code, m.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'NEGATIVE_STOCK',
    area: 'TON_KHO',
    title: 'Tồn kho âm',
    severity: 'HIGH',
    description: 'Kho thật đang có số tồn nhỏ hơn 0 - đã xuất nhiều hơn số từng nhập.',
    hint: 'Tìm phiếu xuất/nhập thiếu hoặc nhập sai kho; bổ sung bằng nhập điều chỉnh.',
    columns: [
      { key: 'kho', label: 'Kho' },
      { key: 'vat_tu', label: 'Vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'chieu_dai', label: 'Dài (mm)' },
      { key: 'quy_cach', label: 'Quy cách' },
      { key: 'ton_kho', label: 'Tồn' },
    ],
    sql: Prisma.sql`
      SELECT concat('wh:', w.id, '|mat:', m.id, '|len:', sq."stockLengthMm", '|spec:', sq.spec) AS entity_key,
        w.code AS kho, m.code AS vat_tu, m.name AS ten, sq."stockLengthMm" AS chieu_dai, sq.spec AS quy_cach, sq.qty AS ton_kho
      FROM stock_quant sq
      JOIN warehouses w ON w.id = sq."warehouseId"
      JOIN materials m ON m.id = sq."materialId"
      WHERE NOT w."isVirtual" AND sq.qty < 0 AND ${MATERIAL_ROW}
        AND NOT EXISTS (${SHARED_POOL_OUTPUT_RECIPE('sq."materialId"')})
      ORDER BY w.code, m.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    // Lỗi C (R7, AC18): Hàn báo mảnh tự trừ tồn chung, không chặn - tồn chung chốt / pat âm là cảnh báo, không phải lỗi dữ liệu.
    code: 'SHARED_POOL_NEGATIVE_STOCK',
    area: 'PHOI_HAN_SON',
    title: 'Tồn chung âm — kho đếm lại',
    severity: 'LOW',
    description:
      'Chốt / pat theo tồn chung đang có tồn nhỏ hơn 0: Hàn đã báo nhiều mảnh hơn số Phôi đã cắt vào kho (hoặc kho chưa đếm đầu kỳ). Hàn báo mảnh tự trừ tồn chung và không bị chặn nên số âm có thể là bình thường tạm thời.',
    hint: 'Kho đếm lại chốt / pat ở xưởng đó rồi nhập điều chỉnh; hoặc kiểm Phôi đã báo cắt đủ chưa.',
    columns: [
      { key: 'kho', label: 'Kho' },
      { key: 'vat_tu', label: 'Vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'ton_kho', label: 'Tồn' },
    ],
    sql: Prisma.sql`
      SELECT concat('wh:', w.id, '|mat:', m.id) AS entity_key,
        w.code AS kho, m.code AS vat_tu, m.name AS ten, SUM(sq.qty) AS ton_kho
      FROM stock_quant sq
      JOIN warehouses w ON w.id = sq."warehouseId"
      JOIN materials m ON m.id = sq."materialId"
      WHERE NOT w."isVirtual" AND ${MATERIAL_ROW}
        AND EXISTS (${SHARED_POOL_OUTPUT_RECIPE('sq."materialId"')})
      GROUP BY w.id, w.code, m.id, m.code, m.name
      HAVING SUM(sq.qty) < 0
      ORDER BY w.code, m.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'YIELD_RECIPE_MISSING',
    area: 'DINH_MUC',
    title: 'Pat / vật tư tự làm chưa có công thức cắt',
    severity: 'HIGH',
    description:
      'Định mức đang dùng (hoặc định mức của lệnh đang mở) có vật tư tự làm nhưng chưa khai 1 tấm / 1 thanh cắt được bao nhiêu cái. Phần mềm bỏ qua vật tư này khi tính mua, nên nguyên liệu để cắt ra nó không có trong đề xuất mua.',
    hint: 'Vào Định mức vật tư thành phẩm, bấm "Thêm định mức VTTP" (hoặc bật lại "Hoạt động" nếu công thức đang tắt). Khai xong, vật tư không đi kèm mảnh khi xuất đan (như pat) chỉ được tính mua khi Admin bật "Theo tồn chung" rồi bấm "Tính mua tồn chung". Còn lại, lệnh đã duyệt không tự tính mua lại: báo kỹ thuật kèm số lệnh.',
    columns: [
      { key: 'vat_tu', label: 'Mã vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'sku', label: 'SKU đang dùng' },
      { key: 'lenh', label: 'Lệnh đang mở' },
      { key: 'can', label: 'Số cần' },
    ],
    load: (db) => loadMissingRecipeRows(db, false),
  },
  {
    code: 'YIELD_RECIPE_NOT_SHARED_POOL',
    area: 'DINH_MUC',
    title: 'Pat / vật tư tự làm có công thức nhưng chưa bật "Theo tồn chung"',
    severity: 'MEDIUM',
    description:
      'Vật tư tự làm không đi kèm mảnh khi xuất đan (như pat, sắt phi cắt) đã có công thức cắt nhưng chưa bật "Theo tồn chung". Phần mềm chưa tính mua nguyên liệu để cắt ra nó.',
    hint: 'Đếm và nhập tồn đầu kỳ của pat, sắt phi, la tấm theo từng kho trước (bật khi chưa nhập tồn sẽ mua dư). Sau đó Admin vào Định mức vật tư thành phẩm bật "Theo tồn chung" từng công thức rồi bấm "Tính mua tồn chung".',
    columns: [
      { key: 'vat_tu', label: 'Mã vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'sku', label: 'SKU đang dùng' },
      { key: 'lenh', label: 'Lệnh đang mở' },
      { key: 'can', label: 'Số cần' },
    ],
    load: (db) => loadMissingRecipeRows(db, true),
  },
  {
    // Lỗi C (AC10): kiểu (i) pat cắt từ la tấm theo lệnh (piece_material_yield) cùng lúc kiểu (ii) pat tồn chung (piece_material_item)
    // trên cùng bản định mức, cùng nguyên liệu - có thể khai trùng 1 pat 2 lần.
    code: 'PAT_TWO_KINDS',
    area: 'DINH_MUC',
    title: 'SKU khai pat 2 kiểu — soát trùng',
    severity: 'MEDIUM',
    description:
      'Bản định mức đang dùng của SKU vừa có mảnh pat cắt từ nguyên liệu theo lệnh (mua + giữ theo lệnh) vừa có dòng pat theo tồn chung dùng chung nguyên liệu đó - có thể 1 pat bị tính 2 lần.',
    hint: 'Mở định mức SKU: giữ một cách khai (theo lệnh HOẶC tồn chung) cho mỗi loại pat.',
    columns: [
      { key: 'sku', label: 'SKU' },
      { key: 'ten', label: 'Tên' },
      { key: 'pat', label: 'Pat tồn chung' },
      { key: 'nguyen_lieu', label: 'Nguyên liệu' },
    ],
    sql: Prisma.sql`
      SELECT DISTINCT concat('rev:', br.id, '|rcp:', r.id) AS entity_key,
        mp."factoryCode" AS sku, mp.name AS ten, mo.code AS pat, mi.code AS nguyen_lieu
      FROM material_yield_recipes r
      JOIN piece_material_item pmi ON pmi."materialId" = r."outputMaterialId"
      JOIN bom_revision br ON br.id = pmi."bomRevisionId" AND br.status = 'ACTIVE'
      JOIN piece_material_yield pmy ON pmy."bomRevisionId" = br.id AND pmy."materialId" = r."inputMaterialId"
      JOIN mfg_products mp ON mp.id = br."mfgProductId"
      JOIN materials mo ON mo.id = r."outputMaterialId"
      JOIN materials mi ON mi.id = r."inputMaterialId"
      WHERE r."isActive" AND r."sharedPoolSince" IS NOT NULL
      ORDER BY 2, 4
      LIMIT ${ROW_LIMIT}`,
  },
  {
    // Lỗi C (R7, D3): mảnh có dòng chốt / pat tồn chung mà không qua Hàn lẫn Sơn thì không có lần báo nào trừ tồn chung.
    code: 'SHARED_POOL_PIECE_NO_CONSUME_STAGE',
    area: 'DINH_MUC',
    title: 'Mảnh có chốt / pat tồn chung nhưng không qua Hàn lẫn Sơn',
    severity: 'MEDIUM',
    description:
      'Mảnh có dòng chốt / pat theo tồn chung nhưng không đánh dấu qua Hàn hay Sơn: không có lần báo mảnh nào tự trừ tồn chung, nhu cầu chốt / pat của mảnh đó giữ mãi tới khi lệnh xong.',
    hint: 'Mở định mức SKU: đánh dấu mảnh qua Hàn (hoặc Sơn), hoặc bỏ dòng chốt / pat khỏi mảnh.',
    columns: [
      { key: 'sku', label: 'SKU' },
      { key: 'manh', label: 'Mảnh' },
      { key: 'vat_tu', label: 'Chốt / pat' },
    ],
    sql: Prisma.sql`
      SELECT DISTINCT concat('rev:', br.id, '|piece:', bp."pieceId", '|mat:', pmi."materialId") AS entity_key,
        mp."factoryCode" AS sku, pc.name AS manh, m.code AS vat_tu
      FROM piece_material_item pmi
      JOIN material_yield_recipes r ON r."outputMaterialId" = pmi."materialId" AND r."isActive" AND r."sharedPoolSince" IS NOT NULL
      JOIN bom_revision br ON br.id = pmi."bomRevisionId" AND br.status = 'ACTIVE'
      JOIN bom_piece bp ON bp."bomRevisionId" = br.id AND bp."pieceId" = pmi."pieceId"
      JOIN piece pc ON pc.id = pmi."pieceId"
      JOIN mfg_products mp ON mp.id = br."mfgProductId"
      JOIN materials m ON m.id = pmi."materialId"
      WHERE NOT bp."needsHan" AND NOT bp."needsSon" AND NOT bp."needsGo"
      ORDER BY 2, 3
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'RESERVED_OVER_STOCK',
    area: 'TON_KHO',
    title: 'Hàng đang giữ nhiều hơn tồn thật',
    severity: 'HIGH',
    description:
      'Tổng phần đang giữ cho các PI (và phiếu chuyển kho) lớn hơn số đang có trong kho - tồn khả dụng của mọi PI về 0, xuất kho bị chặn.',
    hint: 'Xem các dòng giữ của vật tư đó: dòng nào của PI đã xong/huỷ hoặc giữ thừa thì nhả.',
    columns: [
      { key: 'kho', label: 'Kho' },
      { key: 'vat_tu', label: 'Vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'chieu_dai', label: 'Dài (mm)' },
      { key: 'quy_cach', label: 'Quy cách' },
      { key: 'dang_giu', label: 'Đang giữ' },
      { key: 'ton_kho', label: 'Tồn' },
    ],
    sql: Prisma.sql`
      WITH held AS (
        SELECT "warehouseId", "materialId", "stockLengthMm", spec, SUM(quantity - "consumedQty") AS qty
        FROM stock_reservations WHERE status = 'ACTIVE' AND quantity > "consumedQty" GROUP BY 1, 2, 3, 4
        UNION ALL
        SELECT "warehouseId", "materialId", 0, spec, SUM(quantity)
        FROM warehouse_transfer_reservations WHERE status = 'ACTIVE' GROUP BY 1, 2, 3, 4
      ), tot AS (
        SELECT "warehouseId", "materialId", "stockLengthMm", spec, SUM(qty) AS qty FROM held GROUP BY 1, 2, 3, 4
      ), quant AS (
        SELECT "warehouseId", "materialId", "stockLengthMm", spec, SUM(qty) AS qty
        FROM stock_quant WHERE ${MATERIAL_ROW} GROUP BY 1, 2, 3, 4
      )
      SELECT concat('wh:', w.id, '|mat:', m.id, '|len:', t."stockLengthMm", '|spec:', t.spec) AS entity_key,
        w.code AS kho, m.code AS vat_tu, m.name AS ten, t."stockLengthMm" AS chieu_dai, t.spec AS quy_cach,
        t.qty AS dang_giu, COALESCE(quant.qty, 0) AS ton_kho
      FROM tot t
      LEFT JOIN quant USING ("warehouseId", "materialId", "stockLengthMm", spec)
      JOIN warehouses w ON w.id = t."warehouseId"
      JOIN materials m ON m.id = t."materialId"
      WHERE t.qty > COALESCE(quant.qty, 0)
        -- Vật tư xuất dùng chung lấy theo tồn thật nên phần giữ theo lệnh lớn hơn tồn là bình thường (nhả khi PI kết thúc).
        AND NOT m."sharedIssue"
      ORDER BY w.code, m.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'FINISHED_PI_HOLDING',
    area: 'TON_KHO',
    title: 'PI đã Kết thúc mà vẫn giữ hàng dư',
    severity: 'MEDIUM',
    description:
      'Mọi lệnh của PI đã "Kết thúc" nhưng phần giữ còn dư vẫn đứng tên PI - chặn oan PI khác xuất số tồn thật đó. Từ 28/10 hệ thống tự nhả lúc bấm Kết thúc lệnh cuối; PI kết thúc trước đó cần nhả bù.',
    hint: 'Lệnh đã huỷ: Admin vào Module nghiệp vụ > Lệnh sản xuất, bấm "Đóng nốt dòng mua" ở lệnh này. Lệnh đã Kết thúc: báo kỹ thuật nhả bù phần giữ còn dư (chưa có nút trong app).',
    columns: [
      { key: 'pi', label: 'PI' },
      { key: 'vat_tu', label: 'Vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'loai_giu', label: 'Loại giữ' },
      { key: 'con_giu', label: 'Còn giữ' },
    ],
    sql: Prisma.sql`
      WITH ${FINISHED_PI_CTE}
      SELECT concat('res:', r.id) AS entity_key, p.code AS pi, m.code AS vat_tu, m.name AS ten,
        r."refType"::text AS loai_giu, r.quantity - r."consumedQty" AS con_giu
      FROM finished_pi f
      JOIN production_invoices p ON p.id = f.pid
      JOIN stock_reservations r ON r."productionInvoiceId" = f.pid AND r.status = 'ACTIVE' AND r.quantity > r."consumedQty"
      JOIN materials m ON m.id = r."materialId"
      ORDER BY p.code, m.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'RESERVATION_OVERCONSUMED',
    area: 'TON_KHO',
    title: 'Đã rút nhiều hơn phần giữ',
    severity: 'MEDIUM',
    description:
      'Một dòng giữ chỗ có số đã rút lớn hơn số đã giữ - sổ giữ chỗ sai, tồn khả dụng tính sai theo.',
    hint: 'Xem lịch sử xuất của PI/vật tư đó để tìm lượt xuất ghi trùng.',
    columns: [
      { key: 'pi', label: 'PI' },
      { key: 'vat_tu', label: 'Vật tư' },
      { key: 'loai_giu', label: 'Loại giữ' },
      { key: 'da_giu', label: 'Đã giữ' },
      { key: 'da_rut', label: 'Đã rút' },
    ],
    sql: Prisma.sql`
      SELECT concat('res:', r.id) AS entity_key, p.code AS pi, m.code AS vat_tu, r."refType"::text AS loai_giu,
        r.quantity AS da_giu, r."consumedQty" AS da_rut
      FROM stock_reservations r
      JOIN materials m ON m.id = r."materialId"
      LEFT JOIN production_invoices p ON p.id = r."productionInvoiceId"
      WHERE r."consumedQty" > r.quantity
      ORDER BY p.code, m.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'FINISHED_PI_OPEN_PURCHASE',
    area: 'MUA_HANG',
    title: 'PI đã Kết thúc còn đơn mua đang nhận dở',
    severity: 'MEDIUM',
    description:
      'Mọi lệnh của PI đã "Kết thúc" nhưng còn dòng đề xuất mua đang nhận (PURCHASING). Hàng về sau đó vào tồn chung, không giữ cho PI này nữa.',
    hint: 'Hỏi Mua hàng: còn nhận tiếp không? Không thì đóng dòng mua; còn thì cứ nhận như thường.',
    columns: [
      { key: 'pi', label: 'PI' },
      { key: 'vat_tu', label: 'Vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'can_mua', label: 'Cần mua' },
      { key: 'da_nhan', label: 'Đã nhận' },
    ],
    sql: Prisma.sql`
      WITH ${FINISHED_PI_CTE}
      SELECT concat('ppi:', it.id) AS entity_key, p.code AS pi, m.code AS vat_tu, m.name AS ten,
        it."buyQty" AS can_mua, it."receivedQty" AS da_nhan
      FROM finished_pi f
      JOIN production_invoices p ON p.id = f.pid
      JOIN purchase_proposals pp ON pp."productionInvoiceId" = f.pid
      JOIN purchase_proposal_items it ON it."proposalId" = pp.id AND it.status = 'PURCHASING' AND NOT it."sharedPool"
      JOIN materials m ON m.id = it."materialId"
      ORDER BY p.code, m.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'PI_WITHOUT_PURCHASE',
    area: 'MUA_HANG',
    title: 'PI đã có lệnh sản xuất nhưng không có đề xuất mua',
    severity: 'MEDIUM',
    description:
      'Duyệt PI tự tạo đề xuất mua + giữ chỗ vật tư, nhưng bước đó chạy kiểu "lỗi thì chỉ ghi log". Không có đề xuất mua nghĩa là bước đó đã hỏng - vật tư của PI không ai mua, không ai giữ.',
    hint: 'Báo kỹ thuật chạy lại bước tạo đề xuất mua cho PI.',
    columns: [
      { key: 'pi', label: 'PI' },
      { key: 'so_lenh', label: 'Số lệnh SX' },
    ],
    sql: Prisma.sql`
      SELECT concat('pi:', p.id) AS entity_key, p.code AS pi, COUNT(DISTINCT o.id)::int AS so_lenh
      FROM production_invoices p
      JOIN production_invoice_items i ON i."productionInvoiceId" = p.id
      JOIN production_orders o ON o."productionInvoiceItemId" = i.id
      WHERE NOT EXISTS (SELECT 1 FROM purchase_proposals pp WHERE pp."productionInvoiceId" = p.id)
      GROUP BY p.id, p.code
      ORDER BY p.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    // Người dùng chốt Q7 (32.27): mỗi vật tư mua có đúng 1 NV mua phụ trách, không trùng nhau - thiếu người là quên khai báo.
    code: 'MATERIAL_WITHOUT_BUYER',
    area: 'MUA_HANG',
    title: 'Vật tư mua chưa có người mua phụ trách',
    severity: 'MEDIUM',
    description:
      'Vật tư đang hoạt động trong danh mục chưa gán "Nhân viên mua hàng" (mỗi vật tư mua có đúng 1 NV mua phụ trách) - tin sáng "vật tư cần về" không tới NV mua nào (chỉ thủ kho nhận). Không tính vật tư thành phẩm (vd Chân nhôm do Phôi cắt từ Thanh nhôm): loại này không mua nên không cần người mua.',
    hint: 'Admin mở Danh mục > Vật tư, sửa dòng đó và chọn "Nhân viên mua hàng".',
    columns: [
      { key: 'vat_tu', label: 'Vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'nhom', label: 'Nhóm' },
      { key: 'kho', label: 'Kho' },
    ],
    sql: Prisma.sql`
      SELECT concat('mat:', m.id) AS entity_key, m.code AS vat_tu, m.name AS ten, g.name AS nhom, w.code AS kho
      FROM materials m
      LEFT JOIN material_groups g ON g.id = m."materialGroupId"
      LEFT JOIN warehouses w ON w.id = m."warehouseId"
      WHERE m."deletedAt" IS NULL AND m."isActive" AND m."buyerId" IS NULL
        AND m."steelSubGroup" IS DISTINCT FROM 'FINISHED_COMPONENT'
      ORDER BY m.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'MILESTONE_ORDER',
    area: 'DON_LENH',
    title: 'Mốc thời gian sai thứ tự',
    severity: 'LOW',
    description:
      'Mốc trước muộn hơn mốc sau theo thứ tự Phú An (Mua VT khung & đan → Bắt đầu Phôi → Phôi → Hàn → Sơn → Khung → Nhập đan → Chuyền kiểm → Bắt đầu đóng gói → Đóng gói → Hạn giao; Mua VT còn lại trước Bắt đầu đóng gói). Chỉ xét PI chưa Kết thúc hết.',
    hint: 'KHSX mở "Sửa thời hạn" của SKU và chỉnh lại các mốc.',
    columns: [
      { key: 'pi', label: 'PI' },
      { key: 'sku', label: 'SKU' },
      { key: 'sai', label: 'Sai ở' },
    ],
    sql: Prisma.sql`
      WITH ${FINISHED_PI_CTE}, s AS (
        SELECT i.id, p.code AS pi, mp."factoryCode" AS sku,
          i."materialDeadline"::date AS vt_khung, i."finishedMaterialDeadline"::date AS vt_con_lai,
          i."deliveryDeadline"::date AS giao,
          MAX(st.deadline::date) FILTER (WHERE st."stageType"::text = 'PHOI_START') AS phoi_start,
          MAX(st.deadline::date) FILTER (WHERE st."stageType"::text = 'FRAME_PHOI') AS phoi,
          MAX(st.deadline::date) FILTER (WHERE st."stageType"::text = 'FRAME_HAN') AS han,
          MAX(st.deadline::date) FILTER (WHERE st."stageType"::text = 'FRAME_SON') AS son,
          MAX(st.deadline::date) FILTER (WHERE st."stageType"::text = 'FRAME') AS khung,
          MAX(st.deadline::date) FILTER (WHERE st."stageType"::text = 'WEAVING') AS dan,
          MAX(st.deadline::date) FILTER (WHERE st."stageType"::text = 'TRANSFER_CHECK') AS chuyen_kiem,
          MAX(st.deadline::date) FILTER (WHERE st."stageType"::text = 'PACKAGING_START') AS packaging_start,
          MAX(st.deadline::date) FILTER (WHERE st."stageType"::text = 'PACKAGING') AS dong_goi
        FROM production_invoice_items i
        JOIN production_invoices p ON p.id = i."productionInvoiceId"
        LEFT JOIN mfg_products mp ON mp.id = i."mfgProductId"
        LEFT JOIN production_invoice_item_stages st ON st."productionInvoiceItemId" = i.id
        WHERE NOT EXISTS (SELECT 1 FROM finished_pi f WHERE f.pid = i."productionInvoiceId")
        GROUP BY i.id, p.code, mp."factoryCode"
      ), e AS (
        SELECT id, pi, sku, concat_ws(', ',
          CASE WHEN vt_khung > COALESCE(phoi_start, phoi, khung) THEN 'Mua VT khung & đan sau Bắt đầu Phôi' END,
          CASE WHEN phoi_start > phoi THEN 'Bắt đầu Phôi sau Phôi xong' END,
          CASE WHEN phoi > han THEN 'Phôi sau Hàn' END,
          CASE WHEN han > son THEN 'Hàn sau Sơn' END,
          CASE WHEN son > khung THEN 'Sơn sau Khung' END,
          CASE WHEN khung > dan THEN 'Khung sau Nhập đan' END,
          CASE WHEN dan > chuyen_kiem THEN 'Nhập đan sau Chuyền kiểm' END,
          CASE WHEN chuyen_kiem > dong_goi THEN 'Chuyền kiểm sau Đóng gói' END,
          CASE WHEN packaging_start > dong_goi THEN 'Bắt đầu đóng gói sau Đóng gói xong' END,
          CASE WHEN vt_con_lai > COALESCE(packaging_start, dong_goi) THEN 'Mua VT còn lại sau Bắt đầu đóng gói' END,
          CASE WHEN dong_goi > giao THEN 'Đóng gói sau Hạn giao' END) AS sai
        FROM s
      )
      SELECT concat('item:', id) AS entity_key, pi, sku, sai FROM e
      WHERE sai <> ''
      ORDER BY pi, sku
      LIMIT ${ROW_LIMIT}`,
  },
  {
    // Gói 2 (08/12/2026, K10 / Q8): công nhân chưa gắn xưởng không hiện ở danh sách công nhân của màn Nhập sản lượng, và ở xưởng bật
    // không bị chặn tự báo (chỉ chặn theo xưởng của MÁY). Soát và gắn xưởng trước ngày bật.
    code: 'workers-without-workshop',
    area: 'NGUOI_MAY',
    title: 'Công nhân chưa gắn xưởng',
    severity: 'MEDIUM',
    description:
      'Tài khoản công nhân (Phôi / Hàn / Sơn) đang hoạt động nhưng chưa gắn xưởng: không hiện trong danh sách công nhân khi thống kê nhập thay sản lượng, nên không ghi được số cho họ khi xưởng bật thống kê nhập.',
    hint: 'Admin mở Tài khoản, chọn công nhân đó và gắn xưởng (trước khi bật thống kê nhập cho xưởng).',
    columns: [
      { key: 'tai_khoan', label: 'Tài khoản' },
      { key: 'ten', label: 'Họ tên' },
      { key: 'to_sx', label: 'Tổ' },
    ],
    sql: Prisma.sql`
      SELECT concat('user:', u.id) AS entity_key, u.username AS tai_khoan,
        trim(concat(u."lastName", ' ', u."firstName")) AS ten, u."mfgRole"::text AS to_sx
      FROM users u
      WHERE u."deletedAt" IS NULL AND u."isActive" AND u."workshopId" IS NULL
        AND u."mfgRole"::text IN ('PHOI', 'HAN', 'SON')
        AND EXISTS (
          SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur."roleId"
          WHERE ur."userId" = u.id AND r.name = 'FLOOR_WORKER')
      ORDER BY u."mfgRole", u.username
      LIMIT ${ROW_LIMIT}`,
  },
  {
    // Gói 2 (K10): máy chưa gắn xưởng được tính theo xưởng mặc định (cùng quy tắc hàng đợi) - dễ nhầm khi bật công tắc 1 xưởng.
    code: 'workstations-without-workshop',
    area: 'NGUOI_MAY',
    title: 'Máy / điểm làm việc chưa gắn xưởng',
    severity: 'MEDIUM',
    description:
      'Máy / điểm làm việc (cắt, công đoạn phụ, mảnh) đang bật nhưng chưa gắn xưởng: hệ thống tính theo xưởng mặc định, nên khi bật thống kê nhập cho một xưởng có thể chặn / mở nhầm máy này.',
    hint: 'QLSX hoặc Admin mở Máy & tem QR, sửa máy đó và chọn xưởng đặt máy.',
    columns: [
      { key: 'ma', label: 'Mã máy' },
      { key: 'ten', label: 'Tên' },
      { key: 'to_sx', label: 'Tổ' },
      { key: 'loai', label: 'Loại' },
    ],
    sql: Prisma.sql`
      SELECT concat('ws:', w.id) AS entity_key, w.code AS ma, w.name AS ten, w.stage::text AS to_sx, w.kind::text AS loai
      FROM workstations w
      WHERE w."isActive" AND w."workshopId" IS NULL AND w.kind::text IN ('CUT', 'STEP', 'PIECE')
      ORDER BY w.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    // Gói 2 (V2): sổ báo sản lượng phải luôn có người làm (workerId) - số tính lương / "Sản lượng của tôi" đọc cột này.
    code: 'floor-reports-without-worker',
    area: 'PHOI_HAN_SON',
    title: 'Lần báo sản lượng chưa có người làm',
    severity: 'HIGH',
    description:
      'Dòng sổ báo sản lượng (floor_reports) và lần nhập tay mảnh / vật tư ra (piece_step_batches, material_yield_step_batches) chưa có người làm (workerId trống): lần báo cũ chưa được điền sau khi chạy bản thay đổi dữ liệu gói thống kê nhập, nên không hiện ở "Sản lượng của tôi" và không tính theo công nhân. Cột "Bảng" cho biết dòng thuộc bảng nào.',
    hint: 'Chạy lại câu điền dữ liệu cũ của bản 20261208130100_thong_ke_nhap_thay_dien_cu (chạy lại nhiều lần vô hại, chỉ điền dòng còn trống), rồi bấm Kiểm ngay.',
    columns: [
      { key: 'bang', label: 'Bảng' },
      { key: 'ma_bao', label: 'Mã lần báo' },
      { key: 'nguoi_bao', label: 'Người báo' },
      { key: 'luc_bao', label: 'Lúc báo' },
    ],
    sql: Prisma.sql`
      SELECT * FROM (
        SELECT concat('fr:', f.id) AS entity_key, 'floor_reports' AS bang, f.id AS ma_bao, u.username AS nguoi_bao, f."createdAt" AS luc_bao
        FROM floor_reports f
        JOIN users u ON u.id = f."reportedById"
        WHERE f."workerId" IS NULL
        UNION ALL
        SELECT concat('psb:', f.id), 'piece_step_batches', f.id, u.username, f."reportedAt"
        FROM piece_step_batches f
        JOIN users u ON u.id = f."reportedById"
        WHERE f."workerId" IS NULL
        UNION ALL
        SELECT concat('myb:', f.id), 'material_yield_step_batches', f.id, u.username, f."reportedAt"
        FROM material_yield_step_batches f
        JOIN users u ON u.id = f."reportedById"
        WHERE f."workerId" IS NULL
      ) t
      ORDER BY t.luc_bao DESC
      LIMIT ${ROW_LIMIT}`,
  },
  {
    // CK / ĐG ghi tên (09/12/2026, K1): công nhân tổ Chuyền kiểm / Đóng gói dùng users.warehouseScope = MÃ kho thành phẩm; thủ kho chọn
    // công nhân theo kho nên công nhân sai kho không hiện trong danh sách chọn.
    code: 'fg-workers-without-warehouse',
    area: 'NGUOI_MAY',
    title: 'Công nhân chuyền kiểm / đóng gói chưa gắn kho thành phẩm',
    severity: 'MEDIUM',
    description:
      'Tài khoản công nhân tổ Chuyền kiểm / Đóng gói đang hoạt động nhưng chưa gắn kho thành phẩm hợp lệ (trống, còn kho cũ phoi-son-han hoặc kho đã ngừng dùng): thủ kho không chọn được họ khi nhập thay, và họ không có số ở "Sản lượng của tôi".',
    hint: 'QLSX mở Công nhân, sửa tài khoản đó và chọn kho thành phẩm.',
    columns: [
      { key: 'tai_khoan', label: 'Tài khoản' },
      { key: 'ten', label: 'Họ tên' },
      { key: 'to_sx', label: 'Tổ' },
      { key: 'kho_hien_tai', label: 'Kho đang gắn' },
    ],
    sql: Prisma.sql`
      SELECT concat('user:', u.id) AS entity_key, u.username AS tai_khoan,
        trim(concat(u."lastName", ' ', u."firstName")) AS ten, u."mfgRole"::text AS to_sx,
        coalesce(u."warehouseScope", '') AS kho_hien_tai
      FROM users u
      WHERE u."deletedAt" IS NULL AND u."isActive"
        AND u."mfgRole"::text IN ('CHUYEN_KIEM', 'DONG_GOI')
        AND EXISTS (
          SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur."roleId"
          WHERE ur."userId" = u.id AND r.name = 'FLOOR_WORKER')
        AND NOT EXISTS (
          SELECT 1 FROM warehouses w
          WHERE w.code = u."warehouseScope" AND w.kind::text = 'THANH_PHAM'
            AND w."isActive" AND NOT w."isVirtual" AND w."deletedAt" IS NULL)
      ORDER BY u."mfgRole", u.username
      LIMIT ${ROW_LIMIT}`,
  },
  // ===== Đợt 1 (2026-12-21): 13 phép kiểm việc treo / số liệu lệch / trạng thái lệch =====
  {
    code: 'STALE_DRAFT_SLIP',
    area: 'PHIEU_KHO',
    title: 'Phiếu xuất kho chờ ký quá 2 ngày',
    severity: 'MEDIUM',
    description:
      'Phiếu xuất kho đã lập nhưng quá 2 ngày chưa ai xác nhận hay huỷ. Phiếu chờ ký đang chiếm số "Còn xuất" của lệnh nên người khác không lập thêm được; giấy có thể đã ký mà sổ kho chưa ghi.',
    hint: 'Thủ kho của kho đó xác nhận phiếu (tải ảnh phiếu đã ký) hoặc huỷ phiếu. Lệnh đang tạm dừng hết SKU thì phiếu chưa xác nhận được: chờ QLSX cho lệnh chạy lại, hoặc huỷ phiếu.',
    columns: [
      { key: 'phieu', label: 'Số phiếu' },
      { key: 'kho', label: 'Kho' },
      { key: 'ngay_lap', label: 'Ngày lập' },
      { key: 'so_ngay', label: 'Số ngày đã treo' },
      { key: 'so_dong', label: 'Số dòng' },
    ],
    sql: Prisma.sql`
      SELECT concat('slip:', s.id) AS entity_key, s.code AS phieu, w.name AS kho,
        to_char((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY') AS ngay_lap,
        ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - ((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS so_ngay,
        (SELECT count(*) FROM issue_slip_lines l WHERE l."slipId" = s.id)::int AS so_dong
      FROM issue_slips s JOIN warehouses w ON w.id = s."warehouseId"
      WHERE s.status = 'DRAFT' AND s."createdAt" < (now() AT TIME ZONE 'UTC') - interval '2 days'
        AND NOT EXISTS (
          SELECT 1 FROM ${DEAD_SLIP_LINE_FROM}
          WHERE l."slipId" = s.id AND ${DEAD_SLIP_LINE_WHERE})
      ORDER BY s."createdAt"
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'STALE_PENDING_TRANSFER',
    area: 'PHIEU_KHO',
    title: 'Phiếu chuyển kho chờ nhận quá 2 ngày',
    severity: 'MEDIUM',
    description:
      'Phiếu chuyển hàng đã lập quá 2 ngày mà kho nhận chưa xác nhận: phiếu chuyển kho thường, phiếu chuyển hàng đã đóng gói của SKU đã huỷ sang kho thành phẩm khác, và khung đã đan chuyển kho (dữ liệu cũ). Hàng đã rời kho gửi trên sổ nhưng chưa vào kho nhận, lệnh cần hàng đó sẽ bị thiếu.',
    hint: '- Thủ kho kho nhận mở Kho > Phân phối nội bộ, đếm hàng, tải ảnh phiếu đã ký rồi bấm Nhận (nhận thiếu thì ghi lý do).\n- Phiếu hàng đã đóng gói của SKU huỷ mà không chuyển nữa thì QLSX mở Kế hoạch SX > Hàng của SKU đã huỷ, bấm Huỷ phiếu và ghi lý do.\n- Khung đã đan (dữ liệu cũ) thì thủ kho kho nhận xác nhận ở Theo dõi nhập đan.',
    columns: [
      { key: 'phieu', label: 'Số phiếu' },
      { key: 'loai', label: 'Loại phiếu' },
      { key: 'kho_gui', label: 'Kho gửi' },
      { key: 'kho_nhan', label: 'Kho nhận' },
      { key: 'ngay_lap', label: 'Ngày lập' },
      { key: 'so_ngay', label: 'Số ngày' },
    ],
    // 22/12/2026 (góp ý B, điểm 1): thêm phiếu chuyển hàng của SKU huỷ (bảng cancelled_goods_transfers, lưu MÃ kho nên tra tên
    // qua warehouses.code). UNION ALL hai nhánh; ORDER BY + LIMIT đặt NGOÀI để trần 500 tính trên tổng. Khoá nhánh cũ giữ nguyên.
    sql: Prisma.sql`
      SELECT u.entity_key, u.phieu, u.loai, u.kho_gui, u.kho_nhan, u.ngay_lap, u.so_ngay
      FROM (
        SELECT concat('transfer:', t.id) AS entity_key, t.code AS phieu, 'Chuyển kho' AS loai,
          wf.name AS kho_gui, wt.name AS kho_nhan, t."createdAt" AS sort_at,
          to_char((t."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY') AS ngay_lap,
          ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - ((t."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS so_ngay
        FROM warehouse_transfers t
        JOIN warehouses wf ON wf.id = t."fromWarehouseId"
        JOIN warehouses wt ON wt.id = t."toWarehouseId"
        WHERE t.status = 'PENDING' AND t."createdAt" < (now() AT TIME ZONE 'UTC') - interval '2 days'
        UNION ALL
        SELECT concat('cgt:', g.id) AS entity_key,
          CASE WHEN g.kind::text = 'WOVEN' THEN concat('Khung đan #', g.id)
            ELSE coalesce(g."slipCode", concat('Phiếu #', g.id)) END AS phieu,
          CASE WHEN g.kind::text = 'WOVEN' THEN 'Khung đã đan (SKU huỷ)'
            ELSE 'Hàng đã đóng gói (SKU huỷ)' END AS loai,
          coalesce(gf.name, g."fromWarehouseCode", '-') AS kho_gui,
          coalesce(gt.name, g."toWarehouseCode", '-') AS kho_nhan, g."createdAt" AS sort_at,
          to_char((g."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY') AS ngay_lap,
          ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - ((g."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS so_ngay
        FROM cancelled_goods_transfers g
        LEFT JOIN warehouses gf ON gf.code = g."fromWarehouseCode"
        LEFT JOIN warehouses gt ON gt.code = g."toWarehouseCode"
        WHERE g."receiveStatus"::text = 'PENDING' AND g."createdAt" < (now() AT TIME ZONE 'UTC') - interval '2 days'
      ) u
      ORDER BY u.sort_at, u.entity_key
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'STALE_AWAITING_QC',
    area: 'KCS',
    title: 'Đợt chờ KCS quá 24 giờ',
    severity: 'MEDIUM',
    description:
      'Đợt công nhân đã báo mà KCS chưa chấm xong (kể cả đợt KCS chưa bấm Chấm) quá 24 giờ, gom theo tổ và lệnh. Cùng nguồn với số đỏ của KCS và tin nhắc KCS sau 4 giờ; không tính đợt hiện xám ở màn KCS (lệnh không còn SKU nào đang chạy, dữ liệu cũ chưa gắn SKU). Mốc chờ là lần báo còn hiệu lực sớm nhất của nhóm. Chưa chấm thì công đoạn sau không thấy hàng và tiến độ đứng; đây là mức báo lên Admin khi quá 1 ngày vẫn chưa ai chấm.',
    hint: 'Nhắc KCS của tổ và xưởng ghi ở dòng đó mở màn KCS và chấm các đợt của lệnh. Lô tổ Gỗ chấm ở tab KCS "Gỗ" (lệnh đang tạm dừng hết SKU thì lô Gỗ chưa chấm được, chờ QLSX cho lệnh chạy lại).',
    columns: [
      { key: 'to_sx', label: 'Tổ' },
      { key: 'xuong', label: 'Xưởng' },
      { key: 'lenh', label: 'Lệnh' },
      { key: 'so_dot', label: 'Số đợt chờ' },
      { key: 'cho_tu', label: 'Chờ từ' },
    ],
    load: loadStaleKcsRows,
  },
  {
    code: 'CUTTING_CALCULATING_STUCK',
    area: 'CAT_SAT',
    title: 'Lượt tính phương án cắt bị treo',
    severity: 'MEDIUM',
    description:
      'Lượt tính phương án cắt đã ở trạng thái "đang tính" quá 30 phút (bình thường chỉ vài phút). Khi máy chủ khởi động lại mà bật chế độ khôi phục, lượt đang tính tự chuyển sang lỗi; lượt còn treo là do bộ giải bị kẹt hoặc máy chủ không bật chế độ đó. Lượt treo làm lệnh đứng ở "đang tính", không ai làm tiếp được. Lượt còn chờ hoặc đang tính trong hàng đợi của máy chủ không tính là treo, dù chờ lâu.',
    hint: 'Lượt "Của lệnh": chỉ Admin xử lý được, ở Module nghiệp vụ > tab "Cắt sắt", bấm "Tính lại" khi dòng đã chuyển sang "Cần xử lý" (máy tự chuyển khi không còn tính lượt đó, khoảng 30 phút sau lúc bấm tính), dòng còn ghi "Đang tính" thì chưa có nút. Lượt "Trước khi tạo lệnh": nhờ QLSX vào "Tối ưu cắt sắt" > tab "Kết quả đã tính", mở thẻ, bấm "Huỷ lượt tính" (thẻ đã "Cần xử lý" thì bấm "Xóa lượt tính này") rồi tính lại, nút "Tính lại" ở màn của Admin không dùng được cho loại lượt này. Máy chủ đang xếp hàng nhiều lượt thì chờ thêm; vẫn "Đang tính" mà không có nút nào thì báo kỹ thuật kèm số lệnh.',
    columns: [
      { key: 'lenh', label: 'Lệnh' },
      { key: 'loai_luot', label: 'Loại lượt' },
      { key: 'nguoi_tinh', label: 'Người bấm tính' },
      { key: 'bat_dau_tinh', label: 'Bắt đầu tính lúc' },
      { key: 'so_phut', label: 'Số phút' },
    ],
    load: loadCuttingStuckRows,
  },
  {
    code: 'STALE_WAITING_BOSS',
    area: 'SEP_DUYET',
    title: 'Lệnh chờ Sếp duyệt quá 3 ngày',
    severity: 'LOW',
    description:
      'Lệnh có SKU đang chờ Sếp duyệt và lần gửi sớm nhất đã quá 3 ngày. Lệnh chưa duyệt thì chưa mua hàng, chưa giữ sắt, trong khi hạn giao vẫn chạy.',
    hint: 'Nhắc Sếp duyệt hoặc từ chối.',
    columns: [
      { key: 'lenh', label: 'Lệnh' },
      { key: 'so_sku', label: 'Số SKU đang chờ' },
      { key: 'gui_tu', label: 'Gửi từ ngày' },
      { key: 'so_ngay', label: 'Số ngày' },
    ],
    sql: Prisma.sql`
      SELECT concat('pi-wait-boss:', i."productionInvoiceId") AS entity_key,
        ${lenhCodeSql('i."productionInvoiceId"')} AS lenh, count(*)::int AS so_sku,
        to_char((min(coalesce(i."qlsxAt", i."requestedAt")) AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY') AS gui_tu,
        ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - ((min(coalesce(i."qlsxAt", i."requestedAt")) AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS so_ngay
      FROM production_invoice_items i
      WHERE i."prodApprovalStatus" = 'WAITING_BOSS' AND i."cancelledAt" IS NULL
      GROUP BY i."productionInvoiceId"
      HAVING min(coalesce(i."qlsxAt", i."requestedAt")) < (now() AT TIME ZONE 'UTC') - interval '3 days'
      ORDER BY min(coalesce(i."qlsxAt", i."requestedAt"))
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'LEGACY_WAITING_QLSX',
    area: 'SEP_DUYET',
    title: 'Lệnh còn kẹt ở bước chờ QLSX (luồng cũ)',
    severity: 'LOW',
    description:
      'SKU của lệnh còn ở bước "chờ QLSX". Từ 08/12 KHSX gửi thẳng Sếp nên không lệnh mới nào vào bước này; mục "Xử lý lệnh sản xuất" của QLSX tự ẩn khi không có lệnh chờ, nên lệnh kẹt dễ bị bỏ quên.',
    hint: 'QLSX mở "Xử lý lệnh sản xuất" và xử lý nốt lệnh đó.',
    columns: [
      { key: 'lenh', label: 'Lệnh' },
      { key: 'sku', label: 'SKU' },
      { key: 'gui_tu', label: 'Gửi từ ngày' },
    ],
    sql: Prisma.sql`
      SELECT concat('item-wait-qlsx:', i.id) AS entity_key,
        ${lenhCodeSql('i."productionInvoiceId"')} AS lenh, mp."factoryCode" AS sku,
        to_char((i."requestedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY') AS gui_tu
      FROM production_invoice_items i
      JOIN mfg_products mp ON mp.id = i."mfgProductId"
      WHERE i."prodApprovalStatus" = 'WAITING_QLSX' AND i."cancelledAt" IS NULL
      ORDER BY i."requestedAt"
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'QC_REVIEW_ANOMALY',
    area: 'KCS',
    title: 'Đợt mảnh bị chấm KCS nhiều lần hoặc số đạt âm',
    severity: 'HIGH',
    description:
      'Một đợt mảnh chỉ được KCS chấm đúng 1 lần. Đợt này có nhiều hơn 1 lần chấm, hoặc đã chấm xong mà số đạt bị âm (lỗi + thiếu lớn hơn số đã báo). Phần mềm đã chặn cả hai ở hộp chấm, nên còn xảy ra nghĩa là có lỗi phần mềm hoặc số liệu bị sửa tay; số "còn làm bù" và tiến độ của lệnh sẽ sai.',
    hint: 'Báo kỹ thuật kèm số lệnh và tên mảnh để kiểm lại các lần chấm của đợt đó.',
    columns: [
      { key: 'to_sx', label: 'Tổ' },
      { key: 'lenh', label: 'Lệnh' },
      { key: 'manh', label: 'Mảnh' },
      { key: 'so_lan_cham', label: 'Số lần chấm' },
      { key: 'so_dat', label: 'Số đạt' },
    ],
    sql: Prisma.sql`
      SELECT concat('batch:', b.id) AS entity_key, ${stageLabelSql('b.stage')} AS to_sx,
        ${lenhCodeSql('i."productionInvoiceId"')} AS lenh, p.name AS manh,
        count(q.id)::int AS so_lan_cham, b."reportedQty" AS so_dat
      FROM production_batches b
      JOIN production_orders o ON o.id = b."productionOrderId"
      JOIN production_invoice_items i ON i.id = o."productionInvoiceItemId"
      JOIN piece p ON p.id = b."pieceId"
      LEFT JOIN qc_reviews q ON q."productionBatchId" = b.id
      GROUP BY b.id, b.stage, b.status, i."productionInvoiceId", p.name, b."reportedQty"
      HAVING count(q.id) > 1 OR (b.status = 'QC_DONE' AND b."reportedQty" < 0)
      ORDER BY b.id
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'DRAFT_SLIP_DEAD_TARGET',
    area: 'PHIEU_KHO',
    title: 'Phiếu chờ ký của SKU / lệnh đã huỷ hoặc đã xong',
    severity: 'MEDIUM',
    description:
      'Phiếu xuất kho chờ ký có dòng thuộc SKU đã huỷ, lệnh đã huỷ, lệnh đã hoàn thành, hoặc lệnh mà mọi SKU còn hiệu lực đều đã Kết thúc. Phần mềm không cho xác nhận phiếu của SKU đã huỷ, và huỷ SKU không tự huỷ phiếu chờ ký; lệnh dừng hẳn thì phiếu này cũng không còn ai cần. Phiếu vẫn chiếm số "Còn xuất" của lệnh.',
    hint: 'Thủ kho huỷ phiếu (phiếu này không xác nhận được nữa); dòng nào của lệnh còn chạy thì lập phiếu mới.',
    columns: [
      { key: 'phieu', label: 'Số phiếu' },
      { key: 'kho', label: 'Kho' },
      { key: 'lenh', label: 'Lệnh' },
      { key: 'ly_do', label: 'Lý do' },
      { key: 'ngay_lap', label: 'Ngày lập' },
    ],
    sql: Prisma.sql`
      WITH dead AS (
        SELECT l."slipId" AS slip_id,
          ${lenhCodeSql('coalesce(l."productionInvoiceId", i."productionInvoiceId")')} AS lenh,
          CASE WHEN i."cancelledAt" IS NOT NULL THEN 'SKU đã huỷ'
            WHEN pi.status = 'CANCELLED' THEN 'Lệnh đã huỷ'
            WHEN pi.status = 'DONE' THEN 'Lệnh đã hoàn thành'
            ELSE 'Mọi SKU của lệnh đã Kết thúc' END AS ly_do
        FROM ${DEAD_SLIP_LINE_FROM}
        JOIN issue_slips s ON s.id = l."slipId" AND s.status = 'DRAFT'
        WHERE ${DEAD_SLIP_LINE_WHERE}
      )
      SELECT concat('slip:', s.id) AS entity_key, s.code AS phieu, w.name AS kho,
        string_agg(DISTINCT d.lenh, ', ' ORDER BY d.lenh) AS lenh,
        string_agg(DISTINCT d.ly_do, ', ' ORDER BY d.ly_do) AS ly_do,
        to_char((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY') AS ngay_lap
      FROM dead d
      JOIN issue_slips s ON s.id = d.slip_id
      JOIN warehouses w ON w.id = s."warehouseId"
      GROUP BY s.id, s.code, w.name, s."createdAt"
      ORDER BY s.id
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'CANCELLED_PI_UNBOUGHT_PURCHASE',
    area: 'MUA_HANG',
    title: 'Lệnh đã huỷ còn dòng mua chưa đóng',
    severity: 'MEDIUM',
    description:
      'Lệnh đã huỷ nhưng vẫn còn dòng đề xuất mua chưa mua (mới tạo, đang báo giá, đã gửi duyệt hoặc bị từ chối) với số cần mua lớn hơn 0. Người mua vẫn thấy việc phải mua cho lệnh không còn làm nên dễ mua thừa. Bình thường khi huỷ lệnh hệ thống tự đóng các dòng này; còn dòng nghĩa là bước đó đã hỏng. Dòng đã ký với nhà cung cấp chỉ tính khi số cần mua còn lớn hơn số đã nhận (hàng về vào tồn chung, dễ dư). Không tính dòng mua gộp tồn chung (hệ thống tự hạ sau).',
    hint: 'Admin vào Module nghiệp vụ > Lệnh sản xuất, bấm "Đóng nốt dòng mua" ở lệnh này; Mua hàng đừng đặt mua dòng này.',
    columns: [
      { key: 'lenh', label: 'Lệnh' },
      { key: 'vat_tu', label: 'Mã vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'trang_thai', label: 'Trạng thái dòng mua' },
      { key: 'can_mua', label: 'Cần mua' },
    ],
    sql: Prisma.sql`
      SELECT concat('ppi:', it.id) AS entity_key, ${lenhCodeSql('pi.id')} AS lenh,
        m.code AS vat_tu, m.name AS ten,
        CASE it.status::text WHEN 'NEW' THEN 'Mới tạo' WHEN 'QUOTING' THEN 'Đang báo giá'
          WHEN 'SUBMITTED' THEN 'Đã gửi duyệt' WHEN 'PURCHASING' THEN 'Đã ký, chờ hàng'
          ELSE 'Bị từ chối' END AS trang_thai,
        it."buyQty" AS can_mua
      FROM production_invoices pi
      JOIN purchase_proposals pp ON pp."productionInvoiceId" = pi.id
      JOIN purchase_proposal_items it ON it."proposalId" = pp.id
        AND NOT it."sharedPool"
        AND ((it.status IN ('NEW', 'QUOTING', 'SUBMITTED', 'REJECTED') AND it."buyQty" > 0)
          OR (it.status = 'PURCHASING' AND it."buyQty" > it."receivedQty"))
      JOIN materials m ON m.id = it."materialId"
      WHERE pi.status = 'CANCELLED'
      ORDER BY pi.id, m.code
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'PURCHASE_LINE_MATERIAL_UNUSED',
    area: 'MUA_HANG',
    title: 'Dòng mua của vật tư không SKU nào của lệnh còn dùng',
    severity: 'MEDIUM',
    description:
      'Dòng mua chưa ký, còn số cần mua, mà không SKU chưa huỷ nào của lệnh dùng vật tư đó (huỷ SKU hoặc nạp lại định mức bị ngắt giữa chừng). Người mua đặt theo là thừa. Không tính sắt cây và dòng mua gộp tồn chung.',
    hint: 'Admin bấm "Tạo lại" ở Module nghiệp vụ > Lệnh sản xuất; Mua hàng đừng đặt mua dòng này. Lệnh đã Kết thúc hết mà không có SKU huỷ thì nút này không hạ được dòng: báo kỹ thuật kèm số lệnh và mã vật tư.',
    columns: [
      { key: 'lenh', label: 'Lệnh' },
      { key: 'vat_tu', label: 'Mã vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'can_mua', label: 'Cần mua' },
    ],
    load: loadUnusedPurchaseLineRows,
  },
  {
    code: 'MATERIAL_TWO_PURCHASE_SOURCES',
    area: 'MUA_HANG',
    title: 'Vật tư lấy từ 2 nguồn mua',
    severity: 'MEDIUM',
    description:
      'Một vật tư cùng lúc được tính mua từ 2 nguồn trở lên (định mức theo mảnh, tiêu hao, nguyên liệu của công thức làm theo lệnh, phương án cắt sắt). Các nguồn ghi chung 1 dòng mua nên lượt tính sau ghi đè lượt trước, có thể mua thiếu. Phép kiểm chỉ báo, không đổi số.',
    hint: 'Mua hàng kiểm lại số cần mua của vật tư này trước khi đặt; báo kỹ thuật kèm mã vật tư.',
    columns: [
      { key: 'vat_tu', label: 'Mã vật tư' },
      { key: 'ten', label: 'Tên' },
      { key: 'nguon', label: 'Các nguồn mua' },
    ],
    load: loadTwoSourceMaterialRows,
  },
  {
    code: 'PI_STATUS_MISMATCH',
    area: 'DON_LENH',
    title: 'Trạng thái lệnh lệch với các SKU',
    severity: 'MEDIUM',
    description:
      'Lệnh ghi "đang sản xuất" mà mọi SKU còn hiệu lực đã Kết thúc, hoặc lệnh ghi "hoàn thành" mà còn SKU chưa Kết thúc (kể cả SKU chưa có lệnh sản xuất). Các màn lọc theo trạng thái lệnh (tổng hợp lệnh, báo cáo Sếp, kho thành phẩm) sẽ hiện sai.',
    hint: 'Báo kỹ thuật kèm số lệnh.',
    columns: [
      { key: 'lenh', label: 'Lệnh' },
      { key: 'trang_thai_lenh', label: 'Trạng thái lệnh' },
      { key: 'sku_da_ket_thuc', label: 'Số SKU đã Kết thúc' },
      { key: 'tong_sku', label: 'Tổng SKU' },
    ],
    sql: Prisma.sql`
      SELECT concat('pi:', pi.id) AS entity_key, ${lenhCodeSql('pi.id')} AS lenh,
        CASE pi.status WHEN 'PRODUCING' THEN 'Đang sản xuất' ELSE 'Hoàn thành' END AS trang_thai_lenh,
        count(*) FILTER (WHERE o."floorStage" = 'FINISHED')::int AS sku_da_ket_thuc, count(*)::int AS tong_sku
      FROM production_invoices pi
      JOIN production_invoice_items i ON i."productionInvoiceId" = pi.id AND i."cancelledAt" IS NULL
      LEFT JOIN production_orders o ON o."productionInvoiceItemId" = i.id
      WHERE pi.status IN ('PRODUCING', 'DONE')
      GROUP BY pi.id, pi.status
      HAVING (pi.status = 'PRODUCING' AND bool_and(coalesce(o."floorStage" = 'FINISHED', false)))
        OR (pi.status = 'DONE' AND bool_or(coalesce(o."floorStage" <> 'FINISHED', true)))
      ORDER BY pi.id
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'ACTIVE_SKU_NO_APPROVED_CUT',
    area: 'CAT_SAT',
    title: 'SKU đang chạy không có phương án cắt đã duyệt',
    severity: 'HIGH',
    description:
      'SKU đã Bắt đầu (đang chạy hoặc tạm dừng), làm tại xưởng không phải gia công ngoài, định mức có đoạn sắt cây nhưng lệnh chưa có phương án cắt nào được duyệt. Tổ Phôi không có bảng chia máy cắt, kho không xuất sắt theo lệnh được. Hay gặp ở lệnh nhập từ file kế hoạch được Bắt đầu khi chưa tính cắt.',
    hint: 'Admin vào Module nghiệp vụ > Cắt sắt tìm lệnh này: có dòng "Cần xử lý" thì bấm "Tính lại". Không có dòng nào thì app chưa có nút tạo phương án cắt cho lệnh đã duyệt: báo kỹ thuật kèm số lệnh và SKU. Muốn xưởng ngừng làm tiếp trong lúc chờ thì nhờ QLSX bấm Tạm dừng ở Tổng hợp lệnh SX (Admin không có nút này, tạm dừng không làm dòng này hết).',
    columns: [
      { key: 'lenh', label: 'Lệnh' },
      { key: 'sku', label: 'SKU' },
      { key: 'xuong', label: 'Xưởng' },
      { key: 'bat_dau', label: 'Ngày Bắt đầu' },
    ],
    sql: Prisma.sql`
      SELECT concat('order:', o.id) AS entity_key, ${lenhCodeSql('i."productionInvoiceId"')} AS lenh,
        mp."factoryCode" AS sku, ws.name AS xuong,
        to_char((o."floorStartedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY') AS bat_dau
      FROM production_orders o
      JOIN production_invoice_items i ON i.id = o."productionInvoiceItemId"
      JOIN mfg_products mp ON mp.id = i."mfgProductId"
      LEFT JOIN workshops ws ON ws.id = i."workshopId"
      WHERE o."floorStage" IN ('ACTIVE', 'PAUSED') AND i."cancelledAt" IS NULL
        AND coalesce(ws."isOutsourced", false) = false
        AND EXISTS (
          SELECT 1 FROM piece_bom pb
          JOIN segment_spec ss ON ss.id = pb."segmentSpecId"
          JOIN materials m ON m.id = ss."materialId"
          JOIN material_groups g ON g.id = m."materialGroupId"
          WHERE pb."bomRevisionId" = o."bomRevisionId" AND g."systemKey" = 'STEEL_BAR')
        AND NOT EXISTS (
          SELECT 1 FROM cutting_proposals cp
          WHERE cp.status = 'APPROVED'
            AND (cp."productionOrderId" = o.id OR cp."productionInvoiceId" = i."productionInvoiceId"))
      ORDER BY o."floorStartedAt"
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'APPROVED_SKU_NO_ORDER',
    area: 'DON_LENH',
    title: 'SKU đã duyệt chưa có lệnh sản xuất',
    severity: 'HIGH',
    description:
      'Sếp đã duyệt SKU quá 15 phút mà bước tự tạo lệnh sản xuất chưa xong. Thiếu lệnh sản xuất thì xưởng không thấy SKU để làm, phương án cắt của cả lệnh không duyệt được và cũng không tính lại được.',
    hint: 'Admin vào Module nghiệp vụ > Lệnh sản xuất, bấm "Tạo lại" ở dòng lệnh. Câu báo chỉ sang Cắt sắt thì vào Module nghiệp vụ > Cắt sắt, bấm "Tính lại" ở dòng của lệnh đó. Vẫn lỗi thì báo kỹ thuật kèm số lệnh và mã SKU.',
    columns: [
      { key: 'lenh', label: 'Lệnh' },
      { key: 'sku', label: 'SKU' },
      { key: 'duyet_luc', label: 'Duyệt lúc' },
    ],
    sql: Prisma.sql`
      SELECT concat('item:', i.id) AS entity_key,
        ${lenhCodeSql('i."productionInvoiceId"')} AS lenh, mp."factoryCode" AS sku,
        to_char((i."decidedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI') AS duyet_luc
      FROM production_invoice_items i
      JOIN production_invoices pi ON pi.id = i."productionInvoiceId"
      JOIN mfg_products mp ON mp.id = i."mfgProductId"
      WHERE i."prodApprovalStatus" = 'APPROVED' AND i."cancelledAt" IS NULL AND pi.status <> 'CANCELLED'
        AND (i."decidedAt" IS NULL OR i."decidedAt" < (now() AT TIME ZONE 'UTC') - interval '15 minutes')
        AND NOT EXISTS (SELECT 1 FROM production_orders o WHERE o."productionInvoiceItemId" = i.id)
      ORDER BY i.id
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'ACTIVE_SKU_NO_WORKSHOP_OR_FG_WAREHOUSE',
    area: 'DON_LENH',
    title: 'SKU đang chạy chưa có xưởng hoặc kho thành phẩm',
    severity: 'MEDIUM',
    description:
      'SKU đã Bắt đầu (đang chạy hoặc tạm dừng) mà chưa chọn xưởng hoặc chưa chọn kho thành phẩm. Thiếu xưởng thì người thống kê không thấy lệnh; thiếu kho thành phẩm thì nhập đan, chuyền kiểm, đóng gói không biết nhập về kho nào.',
    hint: 'Thiếu xưởng: KHSX hoặc Admin bấm "Đổi xưởng" ở chi tiết lệnh. Thiếu kho thành phẩm: báo kỹ thuật kèm số lệnh, vì app không có chỗ chọn kho thành phẩm cho lệnh đã duyệt. Nút Đổi xưởng bị ẩn hoặc báo đã xuất sắt / vật tư thì báo kỹ thuật kèm số lệnh.',
    columns: [
      { key: 'lenh', label: 'Lệnh' },
      { key: 'sku', label: 'SKU' },
      { key: 'xuong', label: 'Xưởng' },
      { key: 'kho_thanh_pham', label: 'Kho thành phẩm' },
    ],
    sql: Prisma.sql`
      SELECT concat('order:', o.id) AS entity_key, ${lenhCodeSql('i."productionInvoiceId"')} AS lenh,
        mp."factoryCode" AS sku,
        coalesce(ws.name, 'Chưa có') AS xuong,
        coalesce(i."warehouseName", 'Chưa có') AS kho_thanh_pham
      FROM production_orders o
      JOIN production_invoice_items i ON i.id = o."productionInvoiceItemId"
      JOIN mfg_products mp ON mp.id = i."mfgProductId"
      LEFT JOIN workshops ws ON ws.id = i."workshopId"
      WHERE o."floorStage" IN ('ACTIVE', 'PAUSED') AND i."cancelledAt" IS NULL
        AND (i."workshopId" IS NULL OR i."warehouseCode" IS NULL)
      ORDER BY o.id
      LIMIT ${ROW_LIMIT}`,
  },
  {
    code: 'JOB_FAILURE_UNRESOLVED',
    area: 'VIEC_NEN',
    title: 'Việc chạy nền bị lỗi chưa ai xử lý quá 1 ngày',
    severity: 'HIGH',
    description:
      'Có tin báo lỗi việc chạy nền (tạo lệnh sản xuất sau khi Sếp duyệt, tạo dòng mua ngoài sắt, duyệt phương án cắt tính sẵn, tính cắt bị gián đoạn, tin sáng không gửi được) đã quá 1 ngày mà chưa người nhận nào xử lý xong. Việc chạy nền hỏng nghĩa là một bước của luồng bị bỏ dở; nếu không ai làm bù thì luồng đứng im.',
    hint: 'Dòng mua ngoài sắt / phương án cắt tính sẵn lỗi: vào Module nghiệp vụ > Lệnh sản xuất, bấm "Tạo lại" ở dòng lệnh (nút chỉ hiện khi lệnh đã có ít nhất một SKU được duyệt), làm bù xong tin tự đóng, bấm rồi mà tin vẫn còn thì báo kỹ thuật. Mua gộp tồn chung tính chưa xong: vào Danh mục hệ thống > Định mức vật tư thành phẩm, bấm "Tính mua tồn chung". Tạo lệnh sản xuất lỗi: cũng bấm "Tạo lại" ở dòng lệnh (nút chạy cho SKU đã duyệt chưa có lệnh sản xuất), vẫn lỗi thì báo kỹ thuật kèm số lệnh và mã SKU. Tính cắt bị gián đoạn: vào Module nghiệp vụ > Cắt sắt, bấm "Tính lại" ở dòng "Cần xử lý" của lệnh đó, không còn gì để tính thì bấm "Đã xử lý" trên tin. Tin sáng Giám đốc: bấm "Gửi lại tin sáng Giám đốc" ở Tình trạng hệ thống. Tin sáng tổ Phôi / vật tư sắp thiếu: máy tự thử lại mỗi giờ, quá 1 ngày vẫn còn thì báo kỹ thuật.',
    columns: [
      { key: 'loai', label: 'Loại lỗi' },
      { key: 'tin', label: 'Tiêu đề tin' },
      { key: 'luc_loi', label: 'Lúc lỗi' },
      { key: 'so_ngay', label: 'Số ngày' },
    ],
    sql: Prisma.sql`
      SELECT concat('notif:', n.id) AS entity_key,
        CASE n.type
          WHEN 'PI_PRODUCTION_ORDER_FAILED' THEN 'Tạo lệnh sản xuất lỗi'
          WHEN 'NON_STEEL_PURCHASE_FAILED' THEN 'Tạo dòng mua ngoài sắt lỗi'
          WHEN 'PRESOLVED_CUTTING_APPROVE_FAILED' THEN 'Duyệt phương án cắt tính sẵn lỗi'
          WHEN 'CUTTING_SOLVE_INTERRUPTED' THEN 'Tính cắt bị gián đoạn'
          WHEN 'MORNING_PHOI_DIGEST_FAILED' THEN 'Tin sáng tổ Phôi không gửi được'
          WHEN 'MORNING_BOSS_DIGEST_FAILED' THEN 'Tin sáng Giám đốc không gửi được'
          ELSE 'Tin sáng vật tư sắp thiếu không gửi được' END AS loai,
        n.title AS tin,
        to_char((n."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI') AS luc_loi,
        ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - ((n."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS so_ngay
      FROM notifications n
      WHERE n.type IN ('PI_PRODUCTION_ORDER_FAILED', 'NON_STEEL_PURCHASE_FAILED',
          'PRESOLVED_CUTTING_APPROVE_FAILED', 'CUTTING_SOLVE_INTERRUPTED',
          'MORNING_PHOI_DIGEST_FAILED', 'MORNING_BOSS_DIGEST_FAILED', 'MORNING_SHORTAGE_DIGEST_FAILED')
        AND n."createdAt" < (now() AT TIME ZONE 'UTC') - interval '1 day'
        AND NOT (n.type IN ('NON_STEEL_PURCHASE_FAILED', 'PRESOLVED_CUTTING_APPROVE_FAILED')
          AND n."entityType" = 'PRODUCTION_INVOICE'
          AND n."dedupeKey" IS DISTINCT FROM ${SHARED_POOL_PURCHASE_FAILED_KEY}
          AND EXISTS (SELECT 1 FROM production_invoices cpi
            WHERE cpi.id::text = n."entityId" AND cpi.status = 'CANCELLED'))
        AND EXISTS (SELECT 1 FROM notification_recipients r WHERE r."notificationId" = n.id)
        AND NOT EXISTS (
          SELECT 1 FROM notification_recipients r
          WHERE r."notificationId" = n.id AND r."resolvedAt" IS NOT NULL)
      ORDER BY n."createdAt"
      LIMIT ${ROW_LIMIT}`,
  },
];
