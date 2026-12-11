/* eslint-disable @typescript-eslint/unbound-method, @typescript-eslint/no-floating-promises -- đọc metadata decorator từ prototype; service mock trả undefined */
import { Reflector } from '@nestjs/core';
import { MfgRole, PermissionAction } from '../../generated/prisma/client';
import { MFG_ROLE_KEY } from '../../common/decorators/require-mfg-role.decorator';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { ROLE_KEY } from '../../common/decorators/require-role.decorator';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { BUSINESS_ROLES, DEFAULT_ROLES } from '../../common/constants/roles.constant';
import { ProductionInvoicesController } from './production-invoices.controller';
import { ProductionInvoicesService } from './production-invoices.service';
import { PieceMaterialYieldPurchaseService } from './piece-material-yield-purchase.service';

/** Phần A – Đợt 2: kiểm metadata quyền của 2 route mới (số LSX, đổi xưởng) và việc truyền workshopId/roles xuống service. */
describe('ProductionInvoicesController (Phần A – Đợt 2)', () => {
  const reflector = new Reflector();
  const proto = ProductionInvoicesController.prototype;
  const meta = <T>(key: string, handler: (...args: never[]) => unknown): T | undefined =>
    reflector.get<T>(key, handler);

  it('PATCH :id/items/:itemId/lsx - UPDATE + (KHSX hoặc ADMIN)', () => {
    expect(meta(PERMISSIONS_KEY, proto.updateItemLsx)).toEqual([
      { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.UPDATE },
    ]);
    expect(meta(ROLE_KEY, proto.updateItemLsx)).toEqual([
      BUSINESS_ROLES.PRODUCTION_PLANNER,
      DEFAULT_ROLES.ADMIN,
    ]);
  });

  // 16/11/2026: đổi xưởng là việc của KHSX (+ Admin); QLSX (mfgRole) mất quyền, send-to-boss vẫn của QLSX.
  it('PATCH :id/workshop - UPDATE + (KHSX hoặc ADMIN), KHÔNG còn mfgRole QLSX', () => {
    expect(meta(PERMISSIONS_KEY, proto.changeWorkshop)).toEqual([
      { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.UPDATE },
    ]);
    expect(meta(ROLE_KEY, proto.changeWorkshop)).toEqual([
      BUSINESS_ROLES.PRODUCTION_PLANNER,
      DEFAULT_ROLES.ADMIN,
    ]);
    expect(meta(MFG_ROLE_KEY, proto.changeWorkshop)).toBeUndefined();
    expect(meta(MFG_ROLE_KEY, proto.sendItemToBoss)).toEqual([MfgRole.PRODUCTION_MANAGER]);
  });

  describe('truyền tham số xuống service', () => {
    const service = {
      updateItemLsx: jest.fn(),
      changeWorkshop: jest.fn(),
      sendItemToBoss: jest.fn(),
      sendBatchToBoss: jest.fn(),
    };
    const controller = new ProductionInvoicesController(
      service as unknown as ProductionInvoicesService,
      {} as PieceMaterialYieldPurchaseService,
    );

    it('updateItemLsx truyền id + roles của người gọi', () => {
      controller.updateItemLsx('7', '20', { lsxCode: 'MY-313' }, {
        id: 'u1',
        roles: ['ADMIN'],
      } as never);
      expect(service.updateItemLsx).toHaveBeenCalledWith('7', '20', 'MY-313', {
        id: 'u1',
        roles: ['ADMIN'],
      });
    });

    it('changeWorkshop / send-to-boss / send-to-boss-batch truyền workshopId', () => {
      controller.changeWorkshop('7', { workshopId: '4', reason: 'quá tải' }, 'u1');
      expect(service.changeWorkshop).toHaveBeenCalledWith('7', '4', 'quá tải', 'u1');

      controller.sendItemToBoss(
        '7',
        '20',
        { warehouseCode: 'tp', warehouseName: 'Kho', workshopId: '3' },
        'u1',
      );
      expect(service.sendItemToBoss).toHaveBeenCalledWith('7', '20', 'tp', 'Kho', '3', 'u1');

      controller.sendBatchToBoss(
        '7',
        { warehouseCode: 'tp', warehouseName: 'Kho', workshopId: '3', itemIds: ['20'] },
        'u1',
      );
      expect(service.sendBatchToBoss).toHaveBeenCalledWith('7', 'tp', 'Kho', '3', 'u1', ['20']);
    });
  });

  // Phần A – Đợt 9 (YC2): 2 route sửa mốc chỉ còn KHSX (+ Admin); thủ kho (có UPDATE) không gọi được nữa.
  it('PATCH :id/items-deadlines và :id/items/:itemId - UPDATE + (KHSX hoặc ADMIN)', () => {
    for (const handler of [proto.updateItemsDeadlines, proto.updateItem]) {
      expect(meta(PERMISSIONS_KEY, handler)).toEqual([
        { module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.UPDATE },
      ]);
      expect(meta(ROLE_KEY, handler)).toEqual([
        BUSINESS_ROLES.PRODUCTION_PLANNER,
        DEFAULT_ROLES.ADMIN,
      ]);
    }
  });
});

/** Việc 1 gói màn Sếp: GET :id/approval-preview - kiểm id, vai và việc chuyển xuống service. */
describe('ProductionInvoicesController.getApprovalPreview', () => {
  const service = { getApprovalPreview: jest.fn().mockResolvedValue({ piId: '123' }) };
  const controller = new ProductionInvoicesController(
    service as unknown as ProductionInvoicesService,
    {} as PieceMaterialYieldPurchaseService,
  );
  const boss = { id: 'u1', roles: [BUSINESS_ROLES.BOSS] } as never;
  const admin = { id: 'u2', roles: [DEFAULT_ROLES.ADMIN] } as never;

  beforeEach(() => service.getApprovalPreview.mockClear());

  it('id số hợp lệ -> chuyển bigint xuống service (BOSS và ADMIN)', () => {
    controller.getApprovalPreview('123', boss);
    controller.getApprovalPreview('123', admin);
    expect(service.getApprovalPreview).toHaveBeenCalledTimes(2);
    expect(service.getApprovalPreview).toHaveBeenCalledWith(123n);
  });

  it.each(['abc', 'ddd', '', '12a', '-5', '99999999999999999999'])(
    'id "%s" -> 400 "Mã lệnh không hợp lệ", không gọi service',
    (id) => {
      expect(() => controller.getApprovalPreview(id, boss)).toThrow('Mã lệnh không hợp lệ');
      expect(service.getApprovalPreview).not.toHaveBeenCalled();
    },
  );

  it('KHSX (và vai khác) -> 403 đúng câu, không gọi service', () => {
    const khsx = { id: 'u3', roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] } as never;
    expect(() => controller.getApprovalPreview('123', khsx)).toThrow(
      'Chỉ Giám đốc hoặc Admin xem được phần này',
    );
    expect(service.getApprovalPreview).not.toHaveBeenCalled();
  });

  it('metadata: cần VIEW lệnh sản xuất', () => {
    expect(
      new Reflector().get(
        PERMISSIONS_KEY,
        ProductionInvoicesController.prototype.getApprovalPreview,
      ),
    ).toEqual([{ module: PERMISSION_MODULES.PRODUCTION_INVOICE, action: PermissionAction.VIEW }]);
  });
});
