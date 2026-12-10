/* eslint-disable @typescript-eslint/unbound-method, @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument -- service / user mock */
import { BadRequestException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionAction } from '../../../generated/prisma/client';
import { PERMISSIONS_KEY } from '../../../common/decorators/require-permissions.decorator';
import { ROLE_KEY } from '../../../common/decorators/require-role.decorator';
import { PERMISSION_MODULES } from '../../../common/constants/permission-modules.constant';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../../common/constants/roles.constant';
import { PlanFileController } from './plan-file.controller';

describe('PlanFileController', () => {
  const reflector = new Reflector();
  const proto = PlanFileController.prototype;
  const planFile = { preview: jest.fn(), commit: jest.fn() };
  const controller = new PlanFileController(planFile as any);
  const file = (text: string) => ({ buffer: Buffer.from(text, 'utf8') }) as Express.Multer.File;

  beforeEach(() => jest.clearAllMocks());

  it('preview + commit: UPDATE + (KHSX, ADMIN)', () => {
    for (const h of [proto.preview, proto.commit]) {
      expect(reflector.get(PERMISSIONS_KEY, h)).toEqual([
        { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.UPDATE },
      ]);
      expect(reflector.get(ROLE_KEY, h)).toEqual([
        BUSINESS_ROLES.PRODUCTION_PLANNER,
        DEFAULT_ROLES.ADMIN,
      ]);
    }
  });

  it('preview: thiếu file / JSON hỏng / sai hình dạng → 400; đúng → gọi service với nội dung đã chuẩn hoá', () => {
    expect(() => controller.preview(undefined)).toThrow(BadRequestException);
    expect(() => controller.preview(file('{x'))).toThrow('Không đọc được nội dung file gửi lên');
    expect(() => controller.preview(file('{"fileName":"a.xlsx","sheets":[]}'))).toThrow(
      'File không có sheet nào',
    );
    void controller.preview(
      file(
        JSON.stringify({ fileName: 'a.xlsx', sheets: [{ name: 'T12-2026', rows: [[1, 'GP-1']] }] }),
      ),
    );
    expect(planFile.preview).toHaveBeenCalledWith({
      fileName: 'a.xlsx',
      sheets: [{ name: 'T12-2026', rows: [['1', 'GP-1']] }],
    });
  });

  it('commit: chuyển người dùng + tên file + dòng cho service', () => {
    const items = [{ itemId: '1', newValues: { 'stage.PACKAGING': '2026-12-20' } }];
    void controller.commit({ fileName: 'a.xlsx', items }, {
      id: 'u1',
      roles: ['PRODUCTION_PLANNER'],
    } as any);
    expect(planFile.commit).toHaveBeenCalledWith(
      { id: 'u1', roles: ['PRODUCTION_PLANNER'] },
      'a.xlsx',
      items,
    );
  });
});
