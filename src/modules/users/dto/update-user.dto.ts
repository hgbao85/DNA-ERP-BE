import { ApiPropertyOptional, PartialType, OmitType } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsIn, IsNumberString, IsOptional } from 'class-validator';
import { MfgStage } from '../../../generated/prisma/client';
import { STATS_ENTRY_STAGES } from '../../floor/floor-actor';
import { CreateUserDto } from './create-user.dto';

const STATS_STAGES_MESSAGE = 'Chỉ chọn tổ Phôi, Hàn, Sơn';

export class UpdateUserDto extends PartialType(OmitType(CreateUserDto, ['password'] as const)) {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({
    enum: STATS_ENTRY_STAGES,
    isArray: true,
    description:
      'Gói 2: tổ được nhập sản lượng THAY công nhân (tài khoản thống kê). Chỉ ADMIN gán. [] = không nhập thay.',
  })
  @IsOptional()
  @IsArray({ message: STATS_STAGES_MESSAGE })
  @IsIn(STATS_ENTRY_STAGES, { each: true, message: STATS_STAGES_MESSAGE })
  statsStages?: MfgStage[];

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'Gói 2: xưởng của tài khoản công nhân (FLOOR_WORKER) hoặc tài khoản thống kê (có statsStages - chỉ nhập cho xưởng này); null = bỏ gắn xưởng. Chỉ ADMIN gán. QLSX / KCS gắn xưởng qua PATCH /users/:id/mfg-attributes.',
  })
  @IsOptional()
  @IsNumberString()
  workshopId?: string | null;
}
