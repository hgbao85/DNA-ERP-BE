import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { NOTIFICATION_TYPES } from './notification-types';

/**
 * Đợt 1 sửa thông báo (thử E2E 05/12/2026): câu chữ dùng tên hiển thị, hết ".." ghép, người nhận đúng kho / người mua.
 * Mỗi ca ghi mã lỗi E.. trong tổng hợp lỗi. Tham số mới đều TUỲ CHỌN và có fallback về câu cũ.
 */

interface RenderDef {
  title: (p: never) => string;
  message: (p: never) => string;
  recipients: (p: never) => Record<string, unknown>;
}

const def = (name: string): RenderDef => {
  const d = (NOTIFICATION_TYPES as unknown as Record<string, RenderDef | undefined>)[name];
  if (!d) throw new Error(`Thiếu type ${name}`);
  return d;
};
const title = (name: string, p: Record<string, unknown>) => def(name).title(p as never);
const message = (name: string, p: Record<string, unknown>) => def(name).message(p as never);
const recipients = (name: string, p: Record<string, unknown>) => def(name).recipients(p as never);

describe('E21: lý do trả lại định mức không ghép ".."', () => {
  it.each(['SKU_MANH_QUOTA_REJECTED', 'SKU_DETAIL_QUOTA_REJECTED'])(
    '%s: lý do kết thúc bằng dấu chấm thì message không chứa ".."',
    (name) => {
      const msg = message(name, { skuCode: 'SKU-1', reason: 'Thiếu quy cách sắt.' });
      expect(msg).toContain('Thiếu quy cách sắt');
      expect(msg).not.toContain('..');
    },
  );
});

describe('E22: PI_APPROVED_BY_BOSS không hứa "bắt đầu cắt sắt"', () => {
  it('message không chứa "bắt đầu cắt sắt", có ý chờ QLSX', () => {
    const msg = message('PI_APPROVED_BY_BOSS', { piCode: 'PI-1' });
    expect(msg).not.toContain('bắt đầu cắt sắt');
    expect(msg).toContain('QLSX');
  });
});

describe('E04: tên vật tư + đơn vị hiển thị trong tin nhận hàng / xuất sắt', () => {
  it('PURCHASE_PROPOSAL_ITEM_RECEIVED: tên vật tư, "2 cây", "3 dòng"; không lộ mã SAT-001 / đơn vị Mm', () => {
    const params = {
      piCode: 'PI-1',
      materialCode: 'SAT-001',
      materialName: 'Sắt hộp 6zem',
      qty: 2,
      unit: 'Mm',
      unitLabel: 'cây',
      linesToday: 3,
    };
    const msg = message('PURCHASE_PROPOSAL_ITEM_RECEIVED', params);
    expect(msg).toContain('Sắt hộp 6zem');
    expect(msg).toContain('2 cây');
    expect(msg).toContain('3 dòng');
    expect(msg).not.toContain('SAT-001');
    expect(msg).not.toContain('Mm');
  });

  it('PURCHASE_PROPOSAL_ITEM_RECEIVED: thiếu materialName / unitLabel thì dùng mã + đơn vị cũ (tin cũ trong DB không vỡ)', () => {
    const msg = message('PURCHASE_PROPOSAL_ITEM_RECEIVED', {
      piCode: 'PI-1',
      materialCode: 'SAT-001',
      qty: 2,
      unit: 'Mm',
    });
    expect(msg).toContain('SAT-001');
    expect(msg).toContain('2 Mm');
    expect(msg).not.toContain('undefined');
  });

  it('PURCHASE_PROPOSAL_ITEM_RECEIVED: linesToday = 1 thì không nhắc "dòng"', () => {
    const msg = message('PURCHASE_PROPOSAL_ITEM_RECEIVED', {
      piCode: 'PI-1',
      materialCode: 'SAT-001',
      materialName: 'Sắt hộp 6zem',
      qty: 2,
      unit: 'Mm',
      unitLabel: 'cây',
      linesToday: 1,
    });
    expect(msg).not.toContain('dòng');
  });

  it('STEEL_ISSUE_TO_PHOI: 1 phiếu nhiều loại sắt -> 1 câu liệt kê cả 2 loại, theo tên + số cây', () => {
    const params = {
      piCode: 'PI-1',
      materialCode: 'SAT-001',
      barCount: 4,
      lines: [
        { materialName: 'Sắt hộp 6zem', materialCode: 'SAT-001', qty: 2, unitLabel: 'cây' },
        { materialName: 'Sắt phi 6', materialCode: 'SAT-002', qty: 2, unitLabel: 'cây' },
      ],
    };
    const msg = message('STEEL_ISSUE_TO_PHOI', params);
    expect(msg).toContain('Sắt hộp 6zem');
    expect(msg).toContain('Sắt phi 6');
    expect(msg).toContain('2 cây');
    expect(msg).not.toContain('SAT-001');
    expect(msg).not.toContain('SAT-002');
  });

  // 09/12/2026 (bỏ quét QR của công nhân): chưa nhận -> người thống kê xác nhận ở "Nhập sản lượng › Nhận sắt" (không còn tem Khu nhận sắt).
  it('STEEL_ISSUE_TO_PHOI 07/12 (gộp xuất + nhận sắt): received -> "cắt được ngay", không bảo quét Khu nhận sắt; thiếu cờ -> thống kê nhận ở Nhận sắt', () => {
    const base = { piCode: 'PI-1', materialCode: 'SAT-001', barCount: 4 };
    const t = title('STEEL_ISSUE_TO_PHOI', { ...base, received: true });
    expect(t).toContain('cắt được ngay');
    expect(t).not.toContain('Khu nhận sắt');
    const chuaNhan = title('STEEL_ISSUE_TO_PHOI', base);
    expect(chuaNhan).toContain('Nhận sắt');
    expect(chuaNhan).not.toContain('Khu nhận sắt');
  });
});

describe('E05: STAGE_HANDOVER_OVERRIDE title không ngoặc lồng', () => {
  it('title không chứa "((" và vẫn có tên mảnh', () => {
    const t = title('STAGE_HANDOVER_OVERRIDE', {
      piCode: 'LSX-0001',
      stageLabel: 'Hàn',
      target: 'PB mảnh đan, SKU PB-SP1',
      qty: 3,
      unit: 'mảnh',
      reason: 'x',
    });
    expect(t).not.toContain('((');
    expect(t).toContain('PB mảnh đan');
    expect(t).toContain('LSX-0001');
  });
});

describe('E06: tin KCS nói rõ công đoạn, số lượng, tên mảnh', () => {
  it('QC_PASSED đủ tham số mới: title có "KCS Hàn", số đạt, tên mảnh', () => {
    const t = title('QC_PASSED', {
      piCode: 'LSX-1',
      stageLabel: 'Hàn',
      itemLabel: 'PB mảnh đan',
      passedQty: 4,
      passedToday: 2,
    });
    expect(t).toContain('KCS Hàn');
    expect(t).toContain('4');
    expect(t).toContain('PB mảnh đan');
  });

  it('QC_PASSED: nhiều đợt đạt trong ngày thì message nhắc số đợt', () => {
    const m = message('QC_PASSED', {
      piCode: 'LSX-1',
      stageLabel: 'Hàn',
      itemLabel: 'PB mảnh đan',
      passedQty: 4,
      passedToday: 2,
    });
    expect(m).toContain('2 đợt');
  });

  it('QC_FAILED đủ tham số mới: title "chấm lỗi 1 PB mảnh đan"', () => {
    const t = title('QC_FAILED', {
      piCode: 'LSX-1',
      stageLabel: 'Hàn',
      itemLabel: 'PB mảnh đan',
      failedQty: 1,
      senderRole: 'HAN_STAFF',
    });
    expect(t).toContain('chấm lỗi 1 PB mảnh đan');
    expect(t).toContain('KCS Hàn');
  });

  it('thiếu tham số mới thì giữ câu cũ (tin cũ trong DB không vỡ)', () => {
    expect(title('QC_PASSED', { piCode: 'PI-1' })).toBe('PI-1: KCS duyệt đạt');
    expect(title('QC_FAILED', { piCode: 'PI-1', failedQty: 2, senderRole: 'HAN_STAFF' })).toBe(
      'PI-1: KCS chấm lỗi 2',
    );
  });
});

describe('E08: người nhận đúng kho / đúng người mua', () => {
  it.each(['PRODUCTION_ORDER_FLOOR_STARTED', 'PRODUCTION_ORDER_FLOOR_FINISHED'])(
    '%s có warehouseCodes -> chỉ thủ kho của các kho đó (warehouseIds) + vai thủ kho theo scope',
    (name) => {
      const rec = recipients(name, { piCode: 'PI-9', warehouseCodes: ['a', 'b'] });
      expect(rec.warehouseIds).toEqual(['a', 'b']);
      expect(rec.warehouseScopeRoles).toContain(BUSINESS_ROLES.WAREHOUSE_STAFF);
    },
  );

  it.each(['PRODUCTION_ORDER_FLOOR_STARTED', 'PRODUCTION_ORDER_FLOOR_FINISHED'])(
    '%s không có warehouseCodes -> giữ danh sách kho cũ',
    (name) => {
      const rec = recipients(name, { piCode: 'PI-9' });
      expect(rec.warehouseIds).toEqual(['phoi-son-han', 'vat-tu-tp', 'thanh-pham']);
      expect(rec.warehouseScopeRoles).toEqual(['WAREHOUSE_STAFF']);
    },
  );

  it('PI_ITEM_DEADLINE_CHANGED có buyerIds -> báo đúng người mua, không báo cả nhóm Mua hàng', () => {
    const rec = recipients('PI_ITEM_DEADLINE_CHANGED', {
      piCode: 'PI-1',
      factoryCode: 'F1',
      changes: ['x'],
      roles: [BUSINESS_ROLES.PURCHASER, BUSINESS_ROLES.PRODUCTION_PLANNER],
      warehouseIds: [],
      buyerIds: ['u1'],
    });
    expect(rec.userIds).toContain('u1');
    expect((rec.roles as string[] | undefined) ?? []).not.toContain(BUSINESS_ROLES.PURCHASER);
  });

  it('PI_ITEM_DEADLINE_CHANGED không có buyerIds -> như cũ (role Mua hàng)', () => {
    const rec = recipients('PI_ITEM_DEADLINE_CHANGED', {
      piCode: 'PI-1',
      factoryCode: 'F1',
      changes: ['x'],
      roles: [BUSINESS_ROLES.PURCHASER],
      warehouseIds: [],
    });
    expect(rec.roles).toContain(BUSINESS_ROLES.PURCHASER);
  });
});
