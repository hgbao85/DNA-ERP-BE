import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { NetworkAccessService } from '../../common/network/network-access.service';
import { CountableUnitsService } from '../../common/countable-units/countable-units.service';
import { normalizeCountableUnits } from '../../common/utils/countable-unit.util';
import { normalizeLsxPrefixes } from '../../common/utils/lenh-code.util';
import { isPrivateOrLoopbackIp, normalizeAllowedIps } from '../../common/utils/ip-allowlist.util';
import { computeContainerLoad } from '../../common/utils/container-load.util';
import { normalizePublicUrl } from '../../common/utils/public-url.util';
import { type SystemConfig } from '../../generated/prisma/client';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  STEEL_SPEC_KEY_REGEX,
  normalizeSpecKey,
  parseBundleFactorsBySpec,
  parseMachineByWorkshop,
} from '../cutting-proposals/steel-spec-key.util';
import { PlanningParamsDto } from './dto/planning-params.dto';
import { SystemConfigResponseDto } from './dto/system-config-response.dto';
import { CuttingDefaultsResponseDto, UpdateMaxWasteDto } from './dto/update-max-waste.dto';
import { UpdateSystemConfigDto } from './dto/update-system-config.dto';

/** Singleton row id, pinned by a DB CHECK constraint - see prisma/migrations. */
const SINGLETON_ID = 1;

@Injectable()
export class SystemConfigService {
  private readonly logger = new Logger(SystemConfigService.name);

  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType,
    private readonly notifications: NotificationsService,
    private readonly network: NetworkAccessService,
    // @Optional để test tự dựng provider khỏi khai báo; module là @Global nên app thật luôn có.
    @Optional() private readonly countableUnits?: CountableUnitsService,
  ) {}

  /** Ngưỡng hao hụt mặc định hiện tại - KHSX đọc ở màn "Tối ưu cắt sắt" (quyền CUTTING_PROPOSAL:VIEW,
   *  không cần SYSTEM_CONFIG:VIEW vốn chỉ Admin có). */
  async getCuttingDefaults(): Promise<CuttingDefaultsResponseDto> {
    const config = await this.prisma.systemConfig.findUnique({ where: { id: SINGLETON_ID } });
    if (!config) {
      throw new NotFoundException('Cấu hình hệ thống chưa được khởi tạo');
    }
    return new CuttingDefaultsResponseDto({
      solverMaxWastePercentage: config.solverMaxWastePercentage.toNumber(),
      solverMachine: config.solverMachine,
      ...this.cuttingParams(config),
      previous: null,
      updatedAt: config.updatedAt,
    });
  }

  /**
   * Json -> Record<mã xưởng, số cỡ đoạn/cây>; chỉ giữ cặp hợp lệ (giá trị số nguyên 1-10), sai dạng
   * -> {}.
   */
  private sizesByWorkshopOf(raw: unknown): Record<string, number> {
    const out: Record<string, number> = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [code, value] of Object.entries(raw)) {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 10) {
        out[code] = value;
      }
    }
    return out;
  }

  /** Thông số máy cắt KHSX được XEM (chỉ đọc) - Decimal đổi ra number, Json ra mảng số. */
  private cuttingParams(config: SystemConfig) {
    return {
      solverStockLengths: config.solverStockLengths as number[],
      solverMaxSurplus: config.solverMaxSurplus,
      solverTrimStartMm: config.solverTrimStartMm,
      solverBladeWidthMm: config.solverBladeWidthMm.toNumber(),
      solverMctdTrimStartMm: config.solverMctdTrimStartMm,
      solverMctdBladeWidthMm: config.solverMctdBladeWidthMm.toNumber(),
      solverBundleFactors: config.solverBundleFactors as number[],
      solverMaxManualCuts: config.solverMaxManualCuts,
      solverMaxSizesPerPattern: config.solverMaxSizesPerPattern,
      solverLaserMinTailMm: config.solverLaserMinTailMm,
      solverMaxSizesPerBarByWorkshop: this.sizesByWorkshopOf(config.solverMaxSizesPerBarByWorkshop),
      solverMachineByWorkshop: parseMachineByWorkshop(config.solverMachineByWorkshop),
      solverBundleFactorsBySpec: parseBundleFactorsBySpec(config.solverBundleFactorsBySpec),
      solverMergeWindowDays: config.solverMergeWindowDays,
      solverMergeMaxSkus: config.solverMergeMaxSkus,
    };
  }

  /**
   * KHSX đổi ngưỡng hao hụt mặc định cho cắt sắt. CHỈ động tới đúng 1 cột này (không cho sửa tham
   * số solver khác). Không cần Sếp duyệt - thay vào đó: (1) AuditLog ghi ai đổi, từ bao nhiêu sang
   * bao nhiêu (SystemConfig nằm trong AUDITED_MODELS); (2) báo Sếp + QLSX ngay để họ biết và can
   * thiệp nếu không đồng ý. Giá trị không đổi thì không ghi/báo gì (tránh nhiễu).
   */
  async updateMaxWastePercentage(
    dto: UpdateMaxWasteDto,
    actorUserId: string,
  ): Promise<CuttingDefaultsResponseDto> {
    const existing = await this.prisma.systemConfig.findUnique({ where: { id: SINGLETON_ID } });
    if (!existing) {
      throw new NotFoundException('Cấu hình hệ thống chưa được khởi tạo');
    }
    const previous = existing.solverMaxWastePercentage.toNumber();
    if (previous === dto.solverMaxWastePercentage) {
      return new CuttingDefaultsResponseDto({
        solverMaxWastePercentage: previous,
        solverMachine: existing.solverMachine,
        ...this.cuttingParams(existing),
        previous,
        updatedAt: existing.updatedAt,
      });
    }

    const updated = await this.prisma.systemConfig.update({
      where: { id: SINGLETON_ID },
      data: { solverMaxWastePercentage: dto.solverMaxWastePercentage },
    });

    await this.notifyWasteDefaultChanged(
      previous,
      dto.solverMaxWastePercentage,
      actorUserId,
      dto.reason,
    );

    return new CuttingDefaultsResponseDto({
      solverMaxWastePercentage: updated.solverMaxWastePercentage.toNumber(),
      solverMachine: updated.solverMachine,
      ...this.cuttingParams(updated),
      previous,
      updatedAt: updated.updatedAt,
    });
  }

  /**
   * Báo Sếp + QLSX khi ngưỡng hao hụt mặc định đổi. Dùng chung cho đường riêng của KHSX (updateMaxWastePercentage) và PUT cấu hình
   * chung của Admin (update) - trước 05/12 (E24) đường Admin đổi mà không ai được báo. Best-effort: lỗi thông báo không được làm hỏng
   * việc đổi đã ghi (đã có AuditLog làm căn cứ).
   */
  private async notifyWasteDefaultChanged(
    previous: number,
    next: number,
    actorUserId: string | undefined,
    reason?: string,
    fallbackActorName = 'KHSX',
  ): Promise<void> {
    try {
      const actor = actorUserId
        ? await this.prisma.user.findUnique({
            where: { id: actorUserId },
            select: { firstName: true, lastName: true, username: true },
          })
        : null;
      const actorName = actor
        ? `${actor.lastName} ${actor.firstName}`.trim() || actor.username
        : fallbackActorName;
      await this.notifications.emit('CUTTING_WASTE_DEFAULT_CHANGED', {
        entityId: 'system-config',
        actorId: actorUserId,
        params: { actorName, previous, next, reason },
      });
    } catch (error) {
      this.logger.error(`Failed to notify waste-default change: ${(error as Error).message}`);
    }
  }

  /** Tham số lập kế hoạch cho MỌI người đăng nhập (route không gắn RequirePermissions) - thể tích cont, tiền tố số LSX. */
  async getPlanningParams(): Promise<PlanningParamsDto> {
    const config = await this.prisma.systemConfig.findUnique({ where: { id: SINGLETON_ID } });
    if (!config) {
      throw new NotFoundException('Cấu hình hệ thống chưa được khởi tạo');
    }
    return new PlanningParamsDto({
      containerVolumeM3: config.containerVolumeM3.toNumber(),
      lsxPrefixes: config.lsxPrefixes, // Phần A – Đợt 2
      countableUnits: config.countableUnits, // 22/12/2026
      // Phần A – Đợt 3 (YC10)
      capacityContPerDay: config.capacityContPerDay.toNumber(),
      daysPerContPhuocAn: config.daysPerContPhuocAn,
      materialEarliestArrivalDays: config.materialEarliestArrivalDays, // Phần A – Đợt 4
      finishedMaterialEarliestArrivalDays: config.finishedMaterialEarliestArrivalDays,
    });
  }

  /** Tính lại boxVolumeM3/loadContFormula/loadCont cho mọi MfgProduct có ít nhất 1 cột thùng hoặc loadContManual. */
  private async recomputeContainerLoads(
    tx: Parameters<Parameters<PrismaServiceType['$transaction']>[0]>[0],
    containerVolumeM3: number,
  ): Promise<void> {
    const products = await tx.mfgProduct.findMany({
      where: {
        OR: [
          { boxLengthCm: { not: null } },
          { boxWidthCm: { not: null } },
          { boxHeightCm: { not: null } },
          { loadContManual: { not: null } },
        ],
      },
      select: {
        id: true,
        boxLengthCm: true,
        boxWidthCm: true,
        boxHeightCm: true,
        boxesPerSet: true,
        loadContManual: true,
      },
    });
    for (const p of products) {
      const calc = computeContainerLoad(
        {
          boxLengthCm: p.boxLengthCm?.toNumber() ?? null,
          boxWidthCm: p.boxWidthCm?.toNumber() ?? null,
          boxHeightCm: p.boxHeightCm?.toNumber() ?? null,
          boxesPerSet: p.boxesPerSet,
          loadContManual: p.loadContManual,
        },
        containerVolumeM3,
      );
      await tx.mfgProduct.update({
        where: { id: p.id },
        data: {
          boxVolumeM3: calc.boxVolumeM3,
          loadContFormula: calc.loadContFormula,
          loadCont: calc.loadCont,
        },
      });
    }
  }

  async findOne(): Promise<SystemConfigResponseDto> {
    const config = await this.prisma.systemConfig.findUnique({ where: { id: SINGLETON_ID } });
    if (!config) {
      throw new NotFoundException('Cấu hình hệ thống chưa được khởi tạo');
    }
    return new SystemConfigResponseDto({
      ...config,
      solverStockLengths: config.solverStockLengths as number[],
      solverBladeWidthMm: config.solverBladeWidthMm.toNumber(),
      solverMctdBladeWidthMm: config.solverMctdBladeWidthMm.toNumber(),
      solverBundleFactors: config.solverBundleFactors as number[],
      solverMaxSizesPerBarByWorkshop: this.sizesByWorkshopOf(config.solverMaxSizesPerBarByWorkshop),
      solverMachineByWorkshop: parseMachineByWorkshop(config.solverMachineByWorkshop),
      solverBundleFactorsBySpec: parseBundleFactorsBySpec(config.solverBundleFactorsBySpec),
      solverMaxWastePercentage: config.solverMaxWastePercentage.toNumber(),
      purchaseOverReceiptTolerancePercent: config.purchaseOverReceiptTolerancePercent.toNumber(),
      containerVolumeM3: config.containerVolumeM3.toNumber(),
      capacityContPerDay: config.capacityContPerDay.toNumber(), // Phần A – Đợt 3
    });
  }

  async update(dto: UpdateSystemConfigDto, actorUserId?: string): Promise<SystemConfigResponseDto> {
    const existing = await this.prisma.systemConfig.findUnique({ where: { id: SINGLETON_ID } });
    if (!existing) {
      throw new NotFoundException('Cấu hình hệ thống chưa được khởi tạo');
    }

    // floorPublicUrl chuẩn hoá về scheme://host[:port] (dán cả /login cũng được; rỗng = xoá). Không gửi field = giữ nguyên.
    // floorAllowedIps: chuẩn hoá từng dòng (IP/CIDR hợp lệ, bỏ trùng); rỗng = tắt giới hạn. Không gửi field = giữ nguyên.
    const data: typeof dto = { ...dto };
    // 13/11/2026: dải dò chiều dài - min không được lớn hơn max (tính cả khi chỉ gửi 1 trong 2 so
    // với giá trị đang lưu).
    const minLen = dto.solverMinLengthMm ?? existing.solverMinLengthMm;
    const maxLen = dto.solverMaxLengthMm ?? existing.solverMaxLengthMm;
    if (minLen > maxLen) {
      throw new BadRequestException(
        `Dải chiều dài cây dò sai: tối thiểu ${minLen} mm lớn hơn tối đa ${maxLen} mm`,
      );
    }
    // 13/11/2026: bảng số cây/bó theo quy cách - lưu khoá dạng chuẩn hoá (viết hoa, bỏ khoảng
    // trắng).
    if (dto.solverBundleFactorsBySpec !== undefined) {
      const normalized: Record<string, number[]> = {};
      for (const [key, factors] of Object.entries(dto.solverBundleFactorsBySpec)) {
        const k = normalizeSpecKey(key);
        if (!STEEL_SPEC_KEY_REGEX.test(k)) {
          throw new BadRequestException(
            `Mã quy cách "${key}" không hợp lệ (dạng V20, H13-26, FI19)`,
          );
        }
        normalized[k] = factors;
      }
      data.solverBundleFactorsBySpec = normalized;
    }
    // 13/11/2026: khoá máy theo xưởng - khoá phải là mã xưởng đang có (Workshop.code).
    if (dto.solverMachineByWorkshop !== undefined) {
      const codes = Object.keys(dto.solverMachineByWorkshop);
      if (codes.length > 0) {
        const found = await this.prisma.workshop.findMany({
          where: { code: { in: codes } },
          select: { code: true },
        });
        const known = new Set(found.map((w) => w.code));
        const unknown = codes.filter((c) => !known.has(c));
        if (unknown.length > 0) {
          throw new BadRequestException(
            `Không có xưởng với mã: ${unknown.join(', ')} (máy cắt bắt buộc phải khai theo mã xưởng đang có)`,
          );
        }
      }
    }
    // 13/11/2026: luật xưởng "tối đa N cỡ đoạn/cây" - khoá phải là mã xưởng đang có
    // (Workshop.code).
    if (dto.solverMaxSizesPerBarByWorkshop !== undefined) {
      const codes = Object.keys(dto.solverMaxSizesPerBarByWorkshop);
      if (codes.length > 0) {
        const found = await this.prisma.workshop.findMany({
          where: { code: { in: codes } },
          select: { code: true },
        });
        const known = new Set(found.map((w) => w.code));
        const unknown = codes.filter((c) => !known.has(c));
        if (unknown.length > 0) {
          throw new BadRequestException(
            `Không có xưởng với mã: ${unknown.join(', ')} (luật số cỡ đoạn/cây phải khai theo mã xưởng đang có)`,
          );
        }
      }
    }
    // Phần A – Đợt 2: tiền tố số LSX - in hoa, bỏ trùng/rỗng.
    if (dto.lsxPrefixes !== undefined) data.lsxPrefixes = normalizeLsxPrefixes(dto.lsxPrefixes);
    // 22/12/2026: đơn vị đếm - bỏ rỗng, bỏ trùng không phân biệt hoa thường.
    if (dto.countableUnits !== undefined)
      data.countableUnits = normalizeCountableUnits(dto.countableUnits);
    if (dto.floorPublicUrl !== undefined)
      data.floorPublicUrl = normalizePublicUrl(dto.floorPublicUrl);
    if (dto.floorAllowedIps !== undefined)
      data.floorAllowedIps = normalizeAllowedIps(dto.floorAllowedIps);
    // Đổi thể tích cont -> tính lại load cont lưu sẵn trên MỌI SKU (MfgProduct) có thùng/load cont nhập tay, CÙNG transaction
    // với việc ghi cấu hình để không có lúc nào hai nơi lệch nhau.
    const volumeChanged =
      dto.containerVolumeM3 !== undefined &&
      dto.containerVolumeM3 !== existing.containerVolumeM3.toNumber();
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.systemConfig.update({
        where: { id: SINGLETON_ID },
        data,
      });
      if (volumeChanged) await this.recomputeContainerLoads(tx, row.containerVolumeM3.toNumber());
      return row;
    });
    // 05/12 (E24): Admin đổi "Hao hụt tối đa" ở cấu hình chung cũng phải báo Sếp + QLSX như đường riêng của KHSX.
    const wasteBefore = existing.solverMaxWastePercentage.toNumber();
    if (
      dto.solverMaxWastePercentage !== undefined &&
      dto.solverMaxWastePercentage !== wasteBefore
    ) {
      await this.notifyWasteDefaultChanged(
        wasteBefore,
        dto.solverMaxWastePercentage,
        actorUserId,
        undefined,
        'Admin',
      );
    }
    // Có hiệu lực ngay trên instance này (instance khác chậm nhất 30 giây - xem NetworkAccessService).
    if (dto.floorAllowedIps !== undefined) this.network.invalidate();
    if (dto.countableUnits !== undefined) this.countableUnits?.invalidate();

    return new SystemConfigResponseDto({
      ...updated,
      solverStockLengths: updated.solverStockLengths as number[],
      solverBladeWidthMm: updated.solverBladeWidthMm.toNumber(),
      solverMctdBladeWidthMm: updated.solverMctdBladeWidthMm.toNumber(),
      solverBundleFactors: updated.solverBundleFactors as number[],
      solverMaxSizesPerBarByWorkshop: this.sizesByWorkshopOf(
        updated.solverMaxSizesPerBarByWorkshop,
      ),
      solverMachineByWorkshop: parseMachineByWorkshop(updated.solverMachineByWorkshop),
      solverBundleFactorsBySpec: parseBundleFactorsBySpec(updated.solverBundleFactorsBySpec),
      solverMaxWastePercentage: updated.solverMaxWastePercentage.toNumber(),
      purchaseOverReceiptTolerancePercent: updated.purchaseOverReceiptTolerancePercent.toNumber(),
      containerVolumeM3: updated.containerVolumeM3.toNumber(),
      capacityContPerDay: updated.capacityContPerDay.toNumber(), // Phần A – Đợt 3
    });
  }

  /**
   * IP mà BE đang thấy của NGƯỜI GỌI + trạng thái giới hạn - Admin mở màn Cấu hình từ mạng công ty bấm "thêm IP hiện tại" để điền danh sách
   * đúng, và biết ngay BE có đọc đúng IP thật không (thấy IP nội bộ = chưa khai TRUST_PROXY_HOPS sau proxy).
   */
  async getNetworkInfo(clientIp: string | undefined) {
    return {
      ip: clientIp ?? null,
      isPrivate: clientIp ? isPrivateOrLoopbackIp(clientIp) : false,
      enforced: await this.network.isEnforced(),
      allowed: await this.network.isAllowed(clientIp),
    };
  }
}
