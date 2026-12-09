import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { AuditAction, Workshop } from '../../generated/prisma/client';
import { parseBigIntId } from '../../common/utils/parse-bigint-id.util';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { WorkshopResponseDto } from './dto/workshop-response.dto';

/** Tên hành động ghi vào nhật ký khi Admin đổi công tắc "thống kê nhập thay" (gói 2). */
export const WORKSHOP_STATS_ENTRY_TOGGLE = 'WORKSHOP_STATS_ENTRY_TOGGLE';

function toDto(w: Workshop): WorkshopResponseDto {
  return new WorkshopResponseDto({
    id: w.id.toString(),
    code: w.code,
    name: w.name,
    capacityMode: w.capacityMode,
    paintWorkshopId: w.paintWorkshopId === null ? null : w.paintWorkshopId.toString(),
    sortOrder: w.sortOrder,
    statsEntryEnabled: w.statsEntryEnabled ?? false,
    statsEntryChangedAt: w.statsEntryChangedAt ?? null,
    statsEntryChangedById: w.statsEntryChangedById ?? null,
  });
}

/** Phần A – Đợt 2: danh sách xưởng cơ khí đang hoạt động (chọn xưởng ở dòng lệnh SX). */
@Injectable()
export class WorkshopsService {
  constructor(@Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType) {}

  async findActive(): Promise<WorkshopResponseDto[]> {
    const rows = await this.prisma.workshop.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toDto);
  }

  /**
   * Gói 2: Admin bật / tắt "thống kê nhập sản lượng thay công nhân" của 1 xưởng. Có hiệu lực ngay ở lần báo / nhập kế tiếp (các
   * nơi đọc công tắc đều đọc DB, không nhớ đệm). Ghi nhật ký (AuditLog, hành động WORKSHOP_STATS_ENTRY_TOGGLE, giá trị cũ / mới)
   * cùng transaction với việc đổi. Đặt lại đúng giá trị đang có thì không đổi gì, không ghi nhật ký.
   */
  async setStatsEntry(id: string, enabled: boolean, actorId: string): Promise<WorkshopResponseDto> {
    const workshopId = parseBigIntId(id);
    // 09/12/2026: mọi xưởng đã chuyển sang thống kê nhập - không còn tắt.
    if (!enabled) {
      throw new BadRequestException('Mọi xưởng đã chuyển sang thống kê nhập - không tắt được');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const current = await tx.workshop.findUnique({ where: { id: workshopId } });
      if (!current) throw new NotFoundException(`Không tìm thấy xưởng ${id}`);
      if (current.statsEntryEnabled === enabled) return current;
      const row = await tx.workshop.update({
        where: { id: workshopId },
        data: {
          statsEntryEnabled: enabled,
          statsEntryChangedAt: new Date(),
          statsEntryChangedById: actorId,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: AuditAction.UPDATE,
          tableName: 'Workshop',
          recordId: workshopId.toString(),
          oldValue: {
            action: WORKSHOP_STATS_ENTRY_TOGGLE,
            statsEntryEnabled: current.statsEntryEnabled,
          },
          newValue: { action: WORKSHOP_STATS_ENTRY_TOGGLE, statsEntryEnabled: enabled },
        },
      });
      return row;
    });
    return toDto(updated);
  }
}
