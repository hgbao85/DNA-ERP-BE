import { ForbiddenException } from '@nestjs/common';
import { BossController } from './boss.controller';

describe('BossController', () => {
  const overview = { getOverview: jest.fn().mockResolvedValue({ ok: true }) };
  const rejections = { list: jest.fn().mockResolvedValue({ rows: [], nextCursor: null }) };
  const digest = { resend: jest.fn().mockResolvedValue({ sent: true }) };
  const controller = new BossController(overview as never, rejections as never, digest as never);

  beforeEach(() => jest.clearAllMocks());

  it.each([['BOSS'], ['ADMIN']])('%s xem được Xem nhanh và Đã từ chối', async (role) => {
    await controller.getOverview([role]);
    await controller.listRejections({ kind: 'SKU' }, [role]);
    expect(overview.getOverview).toHaveBeenCalled();
    expect(rejections.list).toHaveBeenCalledWith({ kind: 'SKU' });
  });

  it.each([['PRODUCTION_PLANNER'], ['PRODUCTION_MANAGER']])(
    '%s bị 403 câu chung (AC-3.7, AC-7.8)',
    (role) => {
      expect(() => controller.getOverview([role])).toThrow(ForbiddenException);
      expect(() => controller.getOverview([role])).toThrow(
        'Chỉ Giám đốc hoặc Admin xem được phần này',
      );
      expect(() => controller.listRejections({ kind: 'SKU' }, [role])).toThrow(
        'Chỉ Giám đốc hoặc Admin xem được phần này',
      );
      expect(overview.getOverview).not.toHaveBeenCalled();
    },
  );

  it('gửi lại tin sáng chỉ ADMIN (AC-4.11)', async () => {
    await controller.resendDigest(['ADMIN']);
    expect(digest.resend).toHaveBeenCalledTimes(1);

    expect(() => controller.resendDigest(['BOSS'])).toThrow(
      'Chỉ Admin gửi lại được tin sáng Giám đốc',
    );
    expect(digest.resend).toHaveBeenCalledTimes(1);
  });
});
