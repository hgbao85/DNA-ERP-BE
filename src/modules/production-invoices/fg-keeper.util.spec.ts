import { ForbiddenException } from '@nestjs/common';
import { assertFinishedGoodsKeeper, isFinishedGoodsKeeper } from './fg-keeper.util';

const ACTION = 'ghi đóng gói';

describe('assertFinishedGoodsKeeper', () => {
  it('Admin qua, kể cả SKU chưa có kho', () => {
    const admin = { roles: ['ADMIN'], warehouseScope: null };
    expect(() =>
      assertFinishedGoodsKeeper(admin, { warehouseCode: null }, null, ACTION),
    ).not.toThrow();
    expect(() =>
      assertFinishedGoodsKeeper(admin, { warehouseCode: 'tp2' }, 'Kho thành phẩm 2', ACTION),
    ).not.toThrow();
  });

  it('thủ kho đúng kho qua', () => {
    const keeper = { roles: ['WAREHOUSE_STAFF'], warehouseScope: 'tp2' };
    expect(() =>
      assertFinishedGoodsKeeper(keeper, { warehouseCode: 'tp2' }, 'Kho thành phẩm 2', ACTION),
    ).not.toThrow();
    expect(isFinishedGoodsKeeper(keeper, { warehouseCode: 'tp2' })).toBe(true);
  });

  it('khác kho -> 403 có tên kho', () => {
    const keeper = { roles: ['WAREHOUSE_STAFF'], warehouseScope: 'tp1' };
    const call = () =>
      assertFinishedGoodsKeeper(keeper, { warehouseCode: 'tp2' }, 'Kho thành phẩm 2', ACTION);
    expect(call).toThrow(ForbiddenException);
    expect(call).toThrow(
      'Chỉ thủ kho của Kho thành phẩm 2 hoặc Admin được ghi đóng gói cho SKU này (nếu bạn phụ trách kho đó, đổi kho đang làm sang kho đó rồi thử lại)',
    );
  });

  it('khác kho, không tra được tên -> dùng kho mã', () => {
    const keeper = { roles: ['WAREHOUSE_STAFF'], warehouseScope: 'tp1' };
    expect(() => assertFinishedGoodsKeeper(keeper, { warehouseCode: 'tp2' }, null, ACTION)).toThrow(
      "Chỉ thủ kho của kho 'tp2' hoặc Admin được ghi đóng gói cho SKU này (nếu bạn phụ trách kho đó, đổi kho đang làm sang kho đó rồi thử lại)",
    );
  });

  it('KHSX thuần (không có vai thủ kho) có scope đúng kho vẫn 403', () => {
    const khsx = { roles: ['PLANNER'], warehouseScope: 'tp2' };
    expect(() =>
      assertFinishedGoodsKeeper(khsx, { warehouseCode: 'tp2' }, 'Kho thành phẩm 2', ACTION),
    ).toThrow(ForbiddenException);
    expect(isFinishedGoodsKeeper(khsx, { warehouseCode: 'tp2' })).toBe(false);
  });

  it('không gắn kho -> 403', () => {
    const user = { roles: ['PLANNER'], warehouseScope: null };
    expect(() =>
      assertFinishedGoodsKeeper(user, { warehouseCode: 'tp2' }, 'Kho thành phẩm 2', ACTION),
    ).toThrow(ForbiddenException);
  });

  it('SKU chưa có kho, không phải Admin -> 403 câu riêng (kể cả người không gắn kho)', () => {
    const user = { roles: ['WAREHOUSE_STAFF'], warehouseScope: null };
    const call = () => assertFinishedGoodsKeeper(user, { warehouseCode: null }, null, ACTION);
    expect(call).toThrow(ForbiddenException);
    expect(call).toThrow(
      'SKU này chưa chọn kho thành phẩm - chỉ Admin được ghi đóng gói; nhờ QLSX chọn kho thành phẩm cho SKU',
    );
  });
});
