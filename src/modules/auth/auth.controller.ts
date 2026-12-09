import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { UsersService } from '../users/users.service';
import { UserResponseDto } from '../users/dto/user-response.dto';
import { AuthService } from './auth.service';
import { AuthTokensDto } from './dto/auth-tokens.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { LoginDto } from './dto/login.dto';
import { PinStatusDto } from './dto/pin-status.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { SwitchWarehouseDto } from './dto/switch-warehouse.dto';

@ApiTags('Auth')
@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly usersService: UsersService,
  ) {}

  // Chặt hơn ThrottlerGuard global - brute-force mật khẩu khả thi hơn ở endpoint này vì chính sách mật khẩu chỉ yêu cầu tối
  // thiểu 8 ký tự. B3 17/11: `default` đếm theo (IP, tên đăng nhập) - 8 lần/phút cho MỖI tài khoản, không còn của cả nhà máy
  // chung 1 IP; `perIp` 120/phút chặn dò mật khẩu rải trên nhiều tài khoản từ 1 IP.
  @Throttle({ default: { limit: 8, ttl: 60_000 }, perIp: { limit: 120, ttl: 60_000 } })
  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() dto: LoginDto, @Ip() ip: string): Promise<AuthTokensDto> {
    return this.authService.login(dto, ip);
  }

  // Màn đăng nhập công nhân hỏi trước khi hiện ô PIN: đã có PIN hay phải tự đặt. Kết quả đồng nhất cho người lạ (xem
  // AuthService.pinStatus) nên không cần chặt như /login; nhưng công nhân cả xưởng dùng chung 1 IP công cộng (NAT) nên
  // giới hạn rộng hơn 8/phút (mỗi route có bộ đếm riêng).
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Public()
  @Post('pin-status')
  @HttpCode(HttpStatus.OK)
  pinStatus(
    @Body() dto: PinStatusDto,
    @Ip() ip: string,
  ): Promise<{ needsPin: boolean; expired: boolean }> {
    return this.authService.pinStatus(dto.username, ip);
  }

  // Luồng "công nhân tự đặt PIN lần đầu" đã bỏ (QLSX đặt mật khẩu): chặn TRƯỚC khi đụng DB (cũng không kiểm body, nên body sai vẫn nhận 403) - không đổi gì, không lộ tài khoản có tồn
  // tại không. Vẫn giữ giới hạn chặt như /login. AuthService.pinSetup còn nguyên (spec cũ), chỉ route bị chặn.
  @Throttle({ default: { limit: 8, ttl: 60_000 }, perIp: { limit: 120, ttl: 60_000 } })
  @Public()
  @Post('pin-setup')
  @HttpCode(HttpStatus.OK)
  pinSetup(): Promise<AuthTokensDto> {
    throw new ForbiddenException('Đặt PIN lần đầu đã bỏ - báo QLSX đặt mật khẩu');
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  refresh(@Body() dto: RefreshTokenDto, @Ip() ip: string): Promise<AuthTokensDto> {
    return this.authService.refresh(dto.refreshToken, ip);
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  logout(@Body() dto: RefreshTokenDto, @Ip() ip: string): Promise<void> {
    return this.authService.logout(dto.refreshToken, ip);
  }

  // Not @Public() - requires a valid access token, same as any other endpoint.
  // FE calls this right after login (and again on every app reload) to restore the
  // session: it's the one place that returns roles[]/mfgRole/warehouseScope/flags as
  // plain JSON - the access token also carries them, but only inside its JWT payload.
  @ApiBearerAuth()
  @Get('me')
  me(@CurrentUser('id') userId: string): Promise<UserResponseDto> {
    return this.usersService.findOne(userId);
  }

  // Đợt 7 (9 kho): người giữ nhiều kho đổi "kho đang làm", nhận cặp token mới mang phạm vi kho mới.
  @ApiBearerAuth()
  @Post('switch-warehouse')
  @HttpCode(HttpStatus.OK)
  switchWarehouse(
    @CurrentUser('id') userId: string,
    @Body() dto: SwitchWarehouseDto,
    @Ip() ip: string,
  ): Promise<AuthTokensDto> {
    return this.authService.switchWarehouse(userId, dto.warehouseCode, dto.refreshToken, ip);
  }

  // Self-service only - a user changes their own password, verified against the
  // current one. Admin-reset-for-another-user is a separate concern, not covered here.
  @ApiBearerAuth()
  @Post('change-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  changePassword(@CurrentUser('id') userId: string, @Body() dto: ChangePasswordDto): Promise<void> {
    return this.authService.changePassword(userId, dto);
  }
}
