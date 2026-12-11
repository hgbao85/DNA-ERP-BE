import { Controller, ForbiddenException, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { BossDigestService } from './boss-digest.service';
import { BossOverviewService } from './boss-overview.service';
import { BossRejectionsService } from './boss-rejections.service';
import { BossRejectionsQueryDto } from './dto/boss-rejections-query.dto';

const BOSS_VIEW_FORBIDDEN = 'Chỉ Giám đốc hoặc Admin xem được phần này';
const ADMIN_ONLY_RESEND = 'Chỉ Admin gửi lại được tin sáng Giám đốc';

/**
 * Gói màn Sếp (10/12/2026): trang Xem nhanh, lịch sử từ chối, gửi lại tin sáng. Không gắn `@RequirePermissions` / `@RequireRole` để
 * mọi câu 403 là đúng câu của hợp đồng (RoleGuard mặc định ghi câu khác); vẫn qua JwtAuthGuard toàn cục.
 */
@ApiTags('Boss')
@ApiBearerAuth()
@Controller({ path: 'boss', version: '1' })
export class BossController {
  constructor(
    private readonly overview: BossOverviewService,
    private readonly rejections: BossRejectionsService,
    private readonly digest: BossDigestService,
  ) {}

  @Get('overview')
  getOverview(@CurrentUser('roles') roles: string[]) {
    this.assertBossOrAdmin(roles);
    return this.overview.getOverview();
  }

  @Get('rejections')
  listRejections(@Query() query: BossRejectionsQueryDto, @CurrentUser('roles') roles: string[]) {
    this.assertBossOrAdmin(roles);
    return this.rejections.list(query);
  }

  /** Đường làm bù (AGENTS.md): Admin gửi lại tin sáng hôm nay cho mọi Giám đốc. Cùng khoá `boss-digest` với lượt hẹn giờ. */
  @Post('digest/resend')
  @HttpCode(200)
  resendDigest(@CurrentUser('roles') roles: string[]) {
    if (!(roles ?? []).includes(DEFAULT_ROLES.ADMIN)) {
      throw new ForbiddenException(ADMIN_ONLY_RESEND);
    }
    return this.digest.resend();
  }

  private assertBossOrAdmin(roles: string[] | undefined): void {
    const r = roles ?? [];
    if (!r.includes(BUSINESS_ROLES.BOSS) && !r.includes(DEFAULT_ROLES.ADMIN)) {
      throw new ForbiddenException(BOSS_VIEW_FORBIDDEN);
    }
  }
}
