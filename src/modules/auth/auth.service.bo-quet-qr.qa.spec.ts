import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { AppConfig } from '../../config/configuration';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { NetworkAccessService } from '../../common/network/network-access.service';
import { UsersService } from '../users/users.service';
import { AuthService } from './auth.service';

/**
 * QA 09/12/2026 - bỏ quét QR của công nhân: đăng nhập web bằng mật khẩu QLSX đặt.
 * AC33 (tài khoản chờ đặt mật khẩu), AC34 (đếm lần sai / khoá nói "mật khẩu", không còn chữ PIN), AC32 (PIN 6 số cũ vẫn vào).
 * Câu lỗi viết thẳng bằng chuỗi (không import hằng mới) để chạy được trên bản nền và cho thấy đỏ đúng lý do.
 */
describe('AuthService - bỏ quét QR của công nhân (AC32, AC33, AC34)', () => {
  let service: AuthService;
  let usersService: { findAuthProfileByUsername: jest.Mock; findAuthProfileById: jest.Mock };
  let prisma: {
    refreshToken: { create: jest.Mock };
    user: { update: jest.Mock };
  };
  let network: { assertAccountAllowed: jest.Mock; isAccountAllowed: jest.Mock };
  let hashed: string;
  const PW = 'MatKhauThu-12345';

  beforeAll(async () => {
    hashed = await argon2.hash(PW);
  });

  const worker = (o: Partial<Record<string, unknown>> = {}) => ({
    id: 'w-1',
    username: 'cn.a',
    email: 'cn.a@dna-erp.local',
    password: hashed,
    isActive: true,
    mfgRole: 'PHOI',
    roles: [{ role: { name: 'FLOOR_WORKER', permissions: [] } }],
    failedLoginCount: 0,
    lockedUntil: null,
    pinPending: false,
    pinClaimExpiresAt: null,
    ...o,
  });

  beforeEach(() => {
    usersService = { findAuthProfileByUsername: jest.fn(), findAuthProfileById: jest.fn() };
    prisma = {
      refreshToken: { create: jest.fn().mockResolvedValue({ id: 'rt-1' }) },
      user: { update: jest.fn() },
    };
    network = {
      assertAccountAllowed: jest.fn().mockResolvedValue(undefined),
      isAccountAllowed: jest.fn().mockResolvedValue(true),
    };
    const config = {
      get: jest.fn((k: string) =>
        k === 'jwt.accessSecret' ? 's' : k.includes('Expires') ? '15m' : undefined,
      ),
    };
    service = new AuthService(
      usersService as unknown as UsersService,
      prisma as unknown as PrismaServiceType,
      { signAsync: jest.fn().mockResolvedValue('tok') } as unknown as JwtService,
      config as unknown as ConfigService<AppConfig, true>,
      network as unknown as NetworkAccessService,
    );
  });

  it('AC33: công nhân chờ đặt mật khẩu -> 403 đúng câu tiếng Việt (không phải mã PIN_SETUP_REQUIRED), không kiểm mật khẩu', async () => {
    usersService.findAuthProfileByUsername.mockResolvedValue(
      // password không phải hash argon2: nếu code lỡ gọi verify thì lỗi sẽ khác ForbiddenException
      worker({
        password: 'khong-phai-hash',
        pinPending: true,
        pinClaimExpiresAt: new Date(Date.now() + 1e6),
      }),
    );
    const err: unknown = await service
      .login({ username: 'cn.a', password: PW })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).message).toBe(
      'Tài khoản chưa có mật khẩu - báo QLSX đặt mật khẩu',
    );
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it('AC33: tài khoản KHÔNG phải công nhân có cờ pinPending vẫn đăng nhập bình thường', async () => {
    usersService.findAuthProfileByUsername.mockResolvedValue(
      worker({ pinPending: true, roles: [{ role: { name: 'ADMIN', permissions: [] } }] }),
    );
    const r = await service.login({ username: 'cn.a', password: PW });
    expect(r.accessToken).toBe('tok');
  });

  it('AC34: sai lần 3 báo "còn 2 lần", lần 4 báo "còn 1 lần" - câu nói "mật khẩu", không chữ PIN', async () => {
    usersService.findAuthProfileByUsername.mockResolvedValue(worker());
    for (const [count, left] of [
      [3, 2],
      [4, 1],
    ] as const) {
      prisma.user.update.mockResolvedValue({ failedLoginCount: count });
      const err: unknown = await service
        .login({ username: 'cn.a', password: 'sai-mat-khau' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      const msg = (err as UnauthorizedException).message;
      expect(msg).toContain(`Sai mật khẩu - còn ${left} lần thử`);
      expect(msg).not.toContain('PIN');
    }
  });

  it('AC34: sai lần thứ 5 -> câu khoá nói "mật khẩu", không chứa PIN, có số phút + báo QLSX mở khoá', async () => {
    usersService.findAuthProfileByUsername.mockResolvedValue(worker());
    prisma.user.update.mockResolvedValue({ failedLoginCount: 5 });
    const err: unknown = await service
      .login({ username: 'cn.a', password: 'sai-mat-khau' })
      .catch((e: unknown) => e);
    const msg = (err as UnauthorizedException).message;
    expect(msg).toMatch(
      /^Nhập sai mật khẩu quá 5 lần - tài khoản bị khoá tạm, thử lại sau \d+ phút hoặc báo QLSX mở khoá$/,
    );
    expect(msg).not.toContain('PIN');
  });

  it('AC34: đang khoá tạm mà đăng nhập tiếp (kể cả đúng mật khẩu) -> cùng câu khoá, không chữ PIN', async () => {
    usersService.findAuthProfileByUsername.mockResolvedValue(
      worker({ lockedUntil: new Date(Date.now() + 7 * 60_000) }),
    );
    const err: unknown = await service
      .login({ username: 'cn.a', password: PW })
      .catch((e: unknown) => e);
    const msg = (err as UnauthorizedException).message;
    expect(msg).toContain('mật khẩu');
    expect(msg).not.toContain('PIN');
    expect(msg).toMatch(/thử lại sau [67] phút/);
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  it('AC32: công nhân cũ có hash PIN 6 số (pinPending false) vẫn vào được', async () => {
    const pin = await argon2.hash('483920');
    usersService.findAuthProfileByUsername.mockResolvedValue(worker({ password: pin }));
    const r = await service.login({ username: 'cn.a', password: '483920' });
    expect(r.accessToken).toBe('tok');
    expect(r.refreshToken).toEqual(expect.any(String));
  });
});
