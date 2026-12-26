import {
  AccessoryItemKind,
  BomOptionKind,
  MaterialDetailKind,
} from '../../generated/prisma/client';
import type { PrismaServiceType } from '../../prisma/prisma.service';

/**
 * Loại dây (mã SHT) / loại nệm mà 1 bản định mức cho Sales chọn được (bảng bom_option) và cách
 * mỗi lệnh sản xuất loại bỏ các lựa chọn KHÔNG được chọn khỏi định mức khi tính vật tư.
 *
 * Quy ước: 1 dòng định mức (PieceMaterialItem / BomAccessoryItem) là "dòng chọn một" khi vật tư
 * của nó nằm trong bom_option của chính revision đó. Dòng đó chỉ tính nếu lệnh chọn đúng vật tư
 * ấy; mọi vật tư KHÔNG nằm trong bom_option (đinh, nút nhựa, sắt, sơn...) luôn được tính - nên
 * SKU không khai tick nào chạy y như trước khi có tính năng này.
 */
export interface BomChoice {
  bomRevisionId: bigint;
  wireMaterialId: bigint | null;
  cushionMaterialId: bigint | null;
}

export interface BomOptionRow {
  bomRevisionId: bigint;
  kind: BomOptionKind;
  materialId: bigint;
}

type BomOptionClient = Pick<PrismaServiceType, 'bomOption' | 'bomAccessoryItem'>;

/**
 * Mã vật tư của lựa chọn "Không nệm" (26/12/2026, tạo ở migration 20261226150000). Tick như 1 màu vải nệm nên đơn hàng, lệnh, mua
 * hàng và kho không cần nhánh riêng; khác màu thật ở chỗ không có dòng định mức nào (không mua, không xuất).
 */
export const NO_CUSHION_MATERIAL_CODE = 'KHONG-NEM';

/** Dòng bao bì chỉ dùng cho bản có nệm (true) hoặc bản không nệm (false). */
export interface CushionPackagingRow {
  bomRevisionId: bigint;
  materialId: bigint;
  withCushion: boolean | null;
}

/** Bao bì phải LOẠI của 1 lệnh theo lựa chọn nệm. Lệnh chưa chọn nệm thì không loại gì (cùng quy ước excludedMaterialIds). */
export function excludedPackagingIds(
  rows: readonly CushionPackagingRow[],
  noCushionId: bigint | null,
  choice: Pick<BomChoice, 'bomRevisionId' | 'cushionMaterialId'>,
): string[] {
  if (choice.cushionMaterialId == null) return [];
  const hasCushion = choice.cushionMaterialId !== noCushionId;
  return rows
    .filter(
      (r) =>
        r.bomRevisionId === choice.bomRevisionId &&
        typeof r.withCushion === 'boolean' &&
        r.withCushion !== hasCushion,
    )
    .map((r) => r.materialId.toString());
}

/**
 * Tập id vật tư phải LOẠI khỏi định mức của 1 lệnh: các loại dây/nệm đã tick nhưng lệnh không
 * chọn. Lệnh chưa chọn gì cho 1 loại (null - đơn cũ / SKU không có tick loại đó) thì KHÔNG lọc gì
 * cho loại đó, giữ hành vi cũ thay vì tự ý bỏ hết dòng (mất hẳn vật tư không ai biết).
 */
export function excludedMaterialIds(options: BomOptionRow[], choice: BomChoice): Set<string> {
  const excluded = new Set<string>();
  for (const opt of options) {
    if (opt.bomRevisionId !== choice.bomRevisionId) continue;
    const chosen =
      opt.kind === BomOptionKind.WIRE ? choice.wireMaterialId : choice.cushionMaterialId;
    if (chosen == null) continue;
    if (opt.materialId !== chosen) excluded.add(opt.materialId.toString());
  }
  return excluded;
}

/**
 * Vải sofa (12/12/2026, quản lý: "màu vải sofa chọn theo từng dòng đơn, như vải nệm"): vải của hàng sofa khai ở dòng "Gỗ / vải / mút"
 * (WOOD) của mảnh gỗ, mỗi màu 1 dòng. Vật tư phân loại Vải nệm (Material.detailKind CUSHION) trên dòng mảnh = vải sofa: tự thành
 * lựa chọn CUSHION của bản định mức (SkusService.syncWoodFabricOptions), Sales chọn 1 màu / dòng đơn như vải nệm, và màu không chọn
 * bị loại ở mua hàng / xuất phụ kiện qua đúng cơ chế excludedMaterialIds ở trên (dòng mảnh nào có vật tư nằm trong bom_option là
 * "dòng chọn một"). Vải nệm là nhóm "Vật tư khác" nên trên dòng mảnh chỉ có thể nằm ở nhóm WOOD.
 */
export async function loadWoodFabricIds(
  db: { pieceMaterialItem: PrismaServiceType['pieceMaterialItem'] },
  bomRevisionId: bigint,
): Promise<Set<string>> {
  const rows = await db.pieceMaterialItem.findMany({
    where: { bomRevisionId, material: { detailKind: MaterialDetailKind.CUSHION } },
    select: { materialId: true },
  });
  return new Set(rows.map((r) => r.materialId.toString()));
}

/**
 * Nạp tick của mọi revision liên quan bằng 1 query rồi tính tập loại trừ cho từng lệnh. Khoá kết
 * quả = id lệnh (string). Lệnh không có tick nào trả về Set rỗng (luôn có key để gọi .get() an
 * toàn).
 */
export async function loadBomOptionExclusions(
  db: BomOptionClient,
  orders: (BomChoice & { id: bigint })[],
): Promise<Map<string, Set<string>>> {
  const result = new Map<string, Set<string>>();
  if (orders.length === 0) return result;
  const revisionIds = [...new Set(orders.map((o) => o.bomRevisionId))];
  const options = await db.bomOption.findMany({
    where: { bomRevisionId: { in: revisionIds } },
    select: {
      bomRevisionId: true,
      kind: true,
      materialId: true,
      material: { select: { code: true } },
    },
  });
  // Bao bì theo nệm chỉ khai được khi bản định mức có tick "Không nệm" (SkusService.assertPackagingCushionRules) - không có thì khỏi đọc.
  const noCushion = options.filter((o) => o.material?.code === NO_CUSHION_MATERIAL_CODE);
  const packaging =
    noCushion.length > 0
      ? await db.bomAccessoryItem.findMany({
          where: {
            bomRevisionId: { in: [...new Set(noCushion.map((o) => o.bomRevisionId))] },
            kind: AccessoryItemKind.PACKAGING,
            withCushion: { not: null },
          },
          select: { bomRevisionId: true, materialId: true, withCushion: true },
        })
      : [];
  const noCushionId = noCushion[0]?.materialId ?? null;
  for (const order of orders) {
    const excluded = excludedMaterialIds(options, order);
    for (const id of excludedPackagingIds(packaging, noCushionId, order)) excluded.add(id);
    result.set(order.id.toString(), excluded);
  }
  return result;
}
