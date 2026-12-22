import { Inject, Injectable } from '@nestjs/common';
import { ProductionInvoiceStatus } from '../../generated/prisma/client';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { loadLenhDisplayCodes } from '../../common/utils/lenh-code.util';

/** Tối đa mã trong 1 lần tra - FE gom mã của cả màn hình vào 1 request. */
export const LENH_CODES_MAX = 500;

/**
 * Tra MÃ LỆNH HIỂN THỊ (số LSX nhà máy, lệnh gộp nối " + ") theo mã PI (2026-11-05, ẩn mã PI khỏi
 * giao diện - mã PI chỉ còn là khoá nội bộ). FE dùng cho mọi màn đang có sẵn mã PI trong dữ liệu
 * (kho, Phôi, KCS...) thay vì sửa từng API trả thêm trường. Cùng luật với
 * common/utils/lenh-code.util.ts (người A).
 */
@Injectable()
export class LenhCodesService {
  constructor(@Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType) {}

  /** { "PI-2026-031": "MY-313", ... } - mã PI không tồn tại thì không có khoá. */
  async displayCodesByPiCode(piCodes: string[]): Promise<Record<string, string>> {
    const codes = [...new Set(piCodes.map((c) => c.trim()).filter(Boolean))].slice(
      0,
      LENH_CODES_MAX,
    );
    if (codes.length === 0) return {};
    const pis = await this.prisma.productionInvoice.findMany({
      where: { code: { in: codes } },
      select: { id: true, code: true, status: true },
    });
    const byId = await loadLenhDisplayCodes(
      this.prisma,
      pis.map((p) => p.id),
    );
    const out: Record<string, string> = {};
    const redone = await this.redoneCancelledPis(
      pis.filter((p) => p.status === ProductionInvoiceStatus.CANCELLED).map((p) => p.id),
    );
    for (const pi of pis) {
      const code = byId.get(pi.id.toString()) ?? pi.code;
      out[pi.code] = redone.has(pi.id.toString()) ? `${code} (đã huỷ)` : code;
    }
    return out;
  }

  /**
   * Quản lý chốt 21/12/2026 (câu 1): lệnh làm lại giữ số LSX của lệnh đã huỷ, nên 1 số có thể ở 2 lệnh. Trên màn hình lệnh ĐÃ HUỶ thêm
   * "(đã huỷ)" để phân biệt; chỉ thêm khi số đó đang có lệnh sống dùng lại (số chưa ai dùng lại thì không cần phân biệt).
   */
  private async redoneCancelledPis(cancelledPiIds: bigint[]): Promise<Set<string>> {
    if (cancelledPiIds.length === 0) return new Set();
    const items = await this.prisma.productionInvoiceItem.findMany({
      where: { productionInvoiceId: { in: cancelledPiIds }, lsxCode: { not: null } },
      select: { productionInvoiceId: true, lsxCode: true },
    });
    const codes = [...new Set(items.map((i) => i.lsxCode!))];
    if (codes.length === 0) return new Set();
    const live = await this.prisma.productionInvoiceItem.findMany({
      where: { lsxCode: { in: codes }, cancelledAt: null },
      select: { lsxCode: true },
    });
    const liveCodes = new Set(live.map((l) => l.lsxCode));
    return new Set(
      items.filter((i) => liveCodes.has(i.lsxCode)).map((i) => i.productionInvoiceId!.toString()),
    );
  }
}
