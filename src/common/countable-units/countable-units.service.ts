import { Inject, Injectable, Logger } from '@nestjs/common';
import { PRISMA_SERVICE, PrismaServiceType } from '../../prisma/prisma.service';
import { DEFAULT_COUNTABLE_UNITS } from '../utils/countable-unit.util';

/** Danh sách đơn vị đếm đọc từ DB được nhớ chừng này giây. */
const CACHE_SECONDS = 30;

/**
 * Danh sách đơn vị đếm (SystemConfig.countableUnits, Admin sửa ở Cấu hình hệ thống). Nhớ 30 giây; Admin lưu xong gọi `invalidate()`.
 * Gọi `list()` 1 lần mỗi request, NGOÀI transaction, rồi truyền mảng xuống hàm thuần (countable-unit.util.ts).
 */
@Injectable()
export class CountableUnitsService {
  private readonly logger = new Logger(CountableUnitsService.name);
  private cache: { list: string[]; at: number } | null = null;

  constructor(@Inject(PRISMA_SERVICE) private readonly prisma: PrismaServiceType) {}

  async list(): Promise<string[]> {
    const now = Date.now();
    if (this.cache && now - this.cache.at < CACHE_SECONDS * 1000) return this.cache.list;
    try {
      const config = await this.prisma.systemConfig.findUnique({
        where: { id: 1 },
        select: { countableUnits: true },
      });
      this.cache = { list: config?.countableUnits ?? [...DEFAULT_COUNTABLE_UNITS], at: now };
    } catch (e) {
      // DB lỗi thoáng qua: dùng bản đã nhớ; chưa có bản nhớ thì dùng danh sách mặc định.
      if (this.cache) {
        this.logger.warn(
          `Không đọc được danh sách đơn vị đếm, dùng bản đã nhớ: ${(e as Error).message}`,
        );
        return this.cache.list;
      }
      this.logger.warn(
        `Không đọc được danh sách đơn vị đếm, dùng mặc định: ${(e as Error).message}`,
      );
      return [...DEFAULT_COUNTABLE_UNITS];
    }
    return this.cache.list;
  }

  invalidate(): void {
    this.cache = null;
  }
}
