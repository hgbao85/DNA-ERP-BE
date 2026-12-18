import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { INTERCEPTORS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { MFG_ROLE_KEY } from '../../common/decorators/require-mfg-role.decorator';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { ROLE_KEY } from '../../common/decorators/require-role.decorator';
import { FloorEntryController } from './floor-entry.controller';
import { FloorRealtimeInterceptor } from './floor-realtime.interceptor';

/**
 * Gói 2: họ route /floor/entry KHÔNG gắn guard theo vai / quyền module (tài khoản thống kê là thủ kho, không mfgRole, không có
 * FLOOR_REPORT) - quyền kiểm trong FloorEntryService. Test này khoá điều đó + danh sách route + realtime.
 */
describe('FloorEntryController', () => {
  const proto = FloorEntryController.prototype as unknown as Record<string, unknown>;
  const names = Object.getOwnPropertyNames(FloorEntryController.prototype).filter(
    (n) => n !== 'constructor',
  );
  const verb = (h: unknown) =>
    RequestMethod[Reflect.getMetadata(METHOD_METADATA, h as object) as number];
  const path = (h: unknown) => Reflect.getMetadata(PATH_METADATA, h as object) as string;
  const routes = names.map((n) => `${verb(proto[n])} ${path(proto[n])}`).sort();

  it('đường dẫn gốc floor/entry, đúng danh sách route', () => {
    expect(Reflect.getMetadata(PATH_METADATA, FloorEntryController)).toBe('floor/entry');
    expect(routes).toEqual(
      [
        'GET scope',
        'GET workstations',
        'GET workers',
        'GET workers/unassigned-count',
        'GET recent',
        'GET steel-to-receive',
        'POST steel-issues/:id/receive',
        'GET by-token/:token',
        'GET workstations/:id/context',
        'POST workstations/:id/reports',
        'GET workstations/:id/pallets',
        'POST workstations/:id/pallets/:palletId/paint',
        'POST manual/production-orders/:id/piece-step-batches',
        'POST manual/production-orders/:id/piece-step-bundles',
        'POST manual/production-orders/:id/production-batches/record',
        'POST manual/production-orders/:id/production-batches',
        'POST manual/production-batches/:id/finish',
        'POST manual/production-invoices/:id/material-yield-step-batches',
        'POST manual/production-invoices/:id/material-yield-step-bundles',
        'POST manual/material-yield-recipes/shared-pool/step-batches',
        'POST manual/material-yield-recipes/shared-pool/step-bundles',
      ].sort(),
    );
  });

  it('không route nào gắn @RequirePermissions / @RequireMfgRole / @RequireRole (quyền ở service)', () => {
    for (const key of [PERMISSIONS_KEY, MFG_ROLE_KEY, ROLE_KEY]) {
      expect(Reflect.getMetadata(key, FloorEntryController)).toBeUndefined();
      for (const n of names) expect(Reflect.getMetadata(key, proto[n] as object)).toBeUndefined();
    }
  });

  it('phát realtime như FloorController (FloorRealtimeInterceptor)', () => {
    expect(Reflect.getMetadata(INTERCEPTORS_METADATA, FloorEntryController)).toContain(
      FloorRealtimeInterceptor,
    );
  });

  it('chuyển id người đăng nhập, id máy, thân và khoá chống trùng cho service', async () => {
    const entry = { report: jest.fn().mockResolvedValue('r'), getScope: jest.fn() };
    const ctrl = new FloorEntryController(entry as never);
    const dto = { productionInvoiceId: '1', productionOrderId: '2', workerId: 'w' };
    await expect(ctrl.report('11', dto, 'u1', 'key')).resolves.toBe('r');
    expect(entry.report).toHaveBeenCalledWith('u1', '11', dto, 'key');
  });
});
