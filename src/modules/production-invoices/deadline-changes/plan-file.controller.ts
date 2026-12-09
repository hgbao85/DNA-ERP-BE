/**
 * File Kế hoạch SX của KHSX (09/12/2026): xem trước / xác nhận. FE đọc file Excel (thư viện xlsx) rồi gửi lưới chữ dạng JSON trong phần
 * `file` của multipart - không gửi thân JSON thường vì giới hạn 100 KB của body JSON, file 3 tháng đã gần mức đó.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { PERMISSION_MODULES } from '../../../common/constants/permission-modules.constant';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../../common/constants/roles.constant';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { RequirePermissions } from '../../../common/decorators/require-permissions.decorator';
import { RequireRole } from '../../../common/decorators/require-role.decorator';
import type { AuthenticatedUser } from '../../../common/interfaces/jwt-payload.interface';
import { PermissionAction } from '../../../generated/prisma/client';
import { DeadlineSaveResult, PlanFileInput, PlanFilePreview } from './deadline-changes.types';
import { CommitDeadlinePlanDto } from './deadline-plan.controller';
import { PlanFileImportService } from './plan-file-import.service';
import { parsePlanFileInput, PLAN_FILE_MAX_BYTES } from './plan-file.util';

const UPDATE = { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.UPDATE };

@ApiTags('Deadline Plan')
@ApiBearerAuth()
@Controller({ path: 'deadline-plan/plan-file', version: '1' })
export class PlanFileController {
  constructor(private readonly planFile: PlanFileImportService) {}

  /** Đọc nội dung file Kế hoạch SX, trả bản xem trước (CHƯA ghi gì). */
  @Post('preview')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: PLAN_FILE_MAX_BYTES },
    }),
  )
  preview(@UploadedFile() file?: Express.Multer.File): Promise<PlanFilePreview> {
    if (!file) throw new BadRequestException('Thiếu nội dung file (field "file")');
    let raw: unknown;
    try {
      raw = JSON.parse(file.buffer.toString('utf8'));
    } catch {
      throw new BadRequestException('Không đọc được nội dung file gửi lên');
    }
    let input: PlanFileInput;
    try {
      input = parsePlanFileInput(raw);
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
    return this.planFile.preview(input);
  }

  /**
   * Xác nhận: ghi các dòng của bản xem trước (BE kiểm lại hết). Đổi thẳng cả dòng đã duyệt (file đã ký - Câu 9), báo Sếp. Gửi lại cùng nội
   * dung an toàn (dòng đã đổi thành không đổi) nên không cần Idempotency-Key.
   */
  @Post('commit')
  @RequirePermissions(UPDATE)
  @RequireRole(BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN)
  commit(
    @Body() dto: CommitDeadlinePlanDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DeadlineSaveResult> {
    return this.planFile.commit({ id: user.id, roles: user.roles }, dto.fileName, dto.items);
  }
}
