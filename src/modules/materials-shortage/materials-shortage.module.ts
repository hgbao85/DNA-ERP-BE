import { Module } from '@nestjs/common';
import { MaterialsShortageController } from './materials-shortage.controller';
import { MaterialsShortageService } from './materials-shortage.service';

/** Cảnh báo thiếu vật tư theo ngày (demo, chỉ đọc). Chỉ phụ thuộc Prisma (global). Xuất service cho tin sáng 7h. */
@Module({
  controllers: [MaterialsShortageController],
  providers: [MaterialsShortageService],
  exports: [MaterialsShortageService],
})
export class MaterialsShortageModule {}
