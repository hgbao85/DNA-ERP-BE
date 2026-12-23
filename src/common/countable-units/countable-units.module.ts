import { Global, Module } from '@nestjs/common';
import { CountableUnitsService } from './countable-units.service';

/** Danh sách đơn vị đếm (22/12/2026) - @Global để mọi module inject được mà không phải import ở từng nơi. */
@Global()
@Module({
  providers: [CountableUnitsService],
  exports: [CountableUnitsService],
})
export class CountableUnitsModule {}
