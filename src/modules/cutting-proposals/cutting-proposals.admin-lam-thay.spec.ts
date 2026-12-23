/* eslint-disable @typescript-eslint/unbound-method -- đọc metadata decorator từ prototype */
import { Reflector } from '@nestjs/core';
import { ROLE_KEY } from '../../common/decorators/require-role.decorator';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { CuttingProposalsController } from './cutting-proposals.controller';

/** Admin làm thay (22/12/2026): Admin làm phần KHSX; phần Tính cắt vẫn chỉ QLSX; Duyệt vẫn chỉ Admin. */
describe('CuttingProposalsController - quyền Admin làm thay', () => {
  const reflector = new Reflector();
  const proto = CuttingProposalsController.prototype;
  const roles = (handler: (...args: never[]) => unknown): string[] =>
    [...(reflector.get<string[]>(ROLE_KEY, handler) ?? [])].sort();

  it('MỚI: reworkForWorkshop = KHSX + ADMIN', () => {
    expect(roles(proto.reworkForWorkshop)).toEqual(
      [BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN].sort(),
    );
  });

  it('MỚI: returnBatchSolve (Trả lại) = KHSX + ADMIN', () => {
    expect(roles(proto.returnBatchSolve)).toEqual(
      [BUSINESS_ROLES.PRODUCTION_PLANNER, DEFAULT_ROLES.ADMIN].sort(),
    );
  });

  it.each(['requestBatch', 'discardBatchSolve', 'cancelBatchSolve'] as const)(
    'KHÔNG ĐỔI: %s chỉ QLSX, Admin không bấm Tính',
    (name) => {
      expect(roles(proto[name])).toEqual([BUSINESS_ROLES.PRODUCTION_MANAGER]);
    },
  );

  it('KHÔNG ĐỔI: approve vẫn chỉ ADMIN', () => {
    expect(roles(proto.approve)).toEqual([DEFAULT_ROLES.ADMIN]);
  });
});
