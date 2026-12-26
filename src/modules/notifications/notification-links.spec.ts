import { NOTIFICATION_TYPES, khoLabel } from './notification-types';

/** Phân hệ FE thật (resolveDefaultModule.ts / app/page.tsx) - link trỏ ngoài danh sách này là link chết. */
const FE_MODULES = [
  'admin',
  'boss',
  'sales',
  'production',
  'production_plan',
  'purchasing',
  'materials_manager',
  'inbound_warehouse',
  // Điều phối đan (25/11/2026)
  'weaving_coordination',
];

/** Type CỐ Ý không có link, kèm lý do - thêm type mới vào đây phải có lý do rõ ràng. */
const INTENTIONALLY_NO_LINK: Record<string, string> = {
  CUTTING_PROPOSAL_AUTO_APPROVED: 'luồng cũ (tự duyệt) - solve-trước-PI không còn phát',
  CUTTING_WASTE_DEFAULT_CHANGED: 'BOSS/QLSX nhận, không có màn cấu hình ngưỡng ở phân hệ của họ',
};

describe('NOTIFICATION_TYPES - link', () => {
  const entries = Object.entries(NOTIFICATION_TYPES) as [
    string,
    { link?: (p: never) => unknown },
  ][];

  it('mọi type có link đều trỏ phân hệ FE có thật (cả link chính và link thay thế)', () => {
    for (const [name, def] of entries) {
      if (!def.link) continue;
      let link: {
        module?: string;
        page?: string;
        alternatives?: { module: string; page: string }[];
      } | null;
      try {
        link = def.link({ stage: 'PHOI' } as never) as typeof link;
      } catch {
        continue; // link phụ thuộc params riêng - đã có test riêng
      }
      if (!link) continue;
      expect(FE_MODULES).toContain(link.module);
      expect(link.page).toBeTruthy();
      for (const alt of link.alternatives ?? []) {
        expect(FE_MODULES).toContain(alt.module);
        expect(alt.module).not.toBe(link.module);
      }
      expect(name).toBeTruthy();
    }
  });

  it('type không có link phải nằm trong danh sách "cố ý" (kèm lý do)', () => {
    const noLink = entries
      .filter(([, d]) => !d.link)
      .map(([n]) => n)
      .sort();
    expect(noLink).toEqual(Object.keys(INTENTIONALLY_NO_LINK).sort());
  });
});

describe('NOTIFICATION_TYPES - thông báo mua hàng gửi QLSX', () => {
  it.each([
    'PURCHASE_PROPOSAL_APPROVED',
    'PURCHASE_PROPOSAL_ITEM_RECEIVED',
    'PURCHASE_PROPOSAL_PURCHASED',
  ] as const)(
    '%s trỏ "Tổng hợp lệnh SX" và nháy đúng PI theo mã PI (không phải lenh-sx chỉ có PI chờ duyệt)',
    (name) => {
      const link = NOTIFICATION_TYPES[name].link?.({ piCode: 'PI-2026-038', count: 1 }) as {
        module: string;
        page: string;
        params?: Record<string, string>;
      };
      expect(link.module).toBe('production');
      expect(link.page).toBe('ke-hoach');
      expect(link.params?.focus).toBe('PI_CODE:PI-2026-038');
    },
  );
});

describe('NOTIFICATION_TYPES - PURCHASE_PROPOSAL_CREATED người nhận', () => {
  const recipients = NOTIFICATION_TYPES.PURCHASE_PROPOSAL_CREATED.recipients;

  it('có buyerIds -> chỉ báo đúng người mua', () => {
    expect(recipients({ piCode: 'PI-1', count: 2, buyerIds: ['u1'] })).toEqual({ userIds: ['u1'] });
  });

  it('không có buyerIds -> báo cả nhóm Mua hàng (hành vi cũ)', () => {
    expect(recipients({ piCode: 'PI-1', count: 2 })).toEqual({ roles: ['PURCHASER'] });
  });
});

describe('NOTIFICATION_TYPES - trạng thái xưởng của lệnh (P1 mục 31)', () => {
  const names = [
    'PRODUCTION_ORDER_FLOOR_STARTED',
    'PRODUCTION_ORDER_FLOOR_PAUSED',
    'PRODUCTION_ORDER_FLOOR_RESUMED',
    'PRODUCTION_ORDER_FLOOR_FINISHED',
  ] as const;

  it.each(names)('%s báo các tổ xưởng, loại Mua hàng, nháy đúng PI', (name) => {
    const def = NOTIFICATION_TYPES[name];
    const rec = def.recipients({ piCode: 'PI-9', poNumber: 'PO-9-1' });
    expect(rec.roles).toEqual(['PHOI_STAFF', 'HAN_STAFF', 'SON_STAFF', 'KCS_STAFF']);
    // thủ kho theo warehouseScope + role, KHÔNG theo role WAREHOUSE_STAFF đơn thuần (khsx/sales demo cũng giữ role này)
    expect(rec.warehouseIds).toEqual(['phoi-son-han', 'vat-tu-tp', 'thanh-pham']);
    expect(rec.warehouseScopeRoles).toEqual(['WAREHOUSE_STAFF']);
    expect(rec.excludeRoles).toEqual(['PURCHASER']);
    const link = def.link?.({ piCode: 'PI-9', poNumber: 'PO-9-1' }) as {
      params?: Record<string, string>;
    };
    expect(link.params?.focus).toBe('PI_CODE:PI-9');
  });

  it('Tạm dừng là ALERT/WARNING (cần chú ý), các trạng thái còn lại là RESULT', () => {
    expect(NOTIFICATION_TYPES.PRODUCTION_ORDER_FLOOR_PAUSED.category).toBe('ALERT');
    expect(NOTIFICATION_TYPES.PRODUCTION_ORDER_FLOOR_PAUSED.severity).toBe('WARNING');
    expect(NOTIFICATION_TYPES.PRODUCTION_ORDER_FLOOR_FINISHED.category).toBe('RESULT');
  });
});

describe('NOTIFICATION_TYPES - PURCHASE_PROPOSAL_READY_TO_RECEIVE (P1 mục 31)', () => {
  it('báo thủ kho nhận của đúng kho, loại Mua hàng, trỏ "Nhập kho"', () => {
    const def = NOTIFICATION_TYPES.PURCHASE_PROPOSAL_READY_TO_RECEIVE;
    expect(def.recipients({ piCode: 'PI-1', count: 2, warehouseCodes: ['vat-tu-tp'] })).toEqual({
      warehouseIds: ['vat-tu-tp'],
      warehouseScopeRoles: ['WAREHOUSE_STAFF'],
      warehouseScopeExcludeRoles: ['PURCHASER'],
    });
    expect(def.link?.({ piCode: 'PI-1', count: 2 })).toMatchObject({
      module: 'inbound_warehouse',
      page: 'nhap-kho',
    });
  });
});

describe('NOTIFICATION_TYPES - PI_WORKSHOP_CHANGED (16/11/2026)', () => {
  const def = NOTIFICATION_TYPES.PI_WORKSHOP_CHANGED;
  const base = {
    piCode: 'PI-7',
    displayCode: 'MY-313',
    fromWorkshop: 'Phú An',
    toWorkshop: 'Mỹ Yến',
    reason: 'Phú An quá tải',
    count: 2,
  };

  it('câu trung lập, không nhắc hàng đợi (hàng đợi xưởng đã bỏ 23/11/2026)', () => {
    expect(def.message(base)).toBe('Lệnh PI-7 (2 SKU) đã đổi xưởng cơ khí. Lý do: Phú An quá tải.');
    expect(def.message(base)).not.toContain('Hàng đợi');
  });

  it('người nhận gồm Sếp, KHSX và QLSX', () => {
    expect(def.recipients(base).roles).toEqual([
      'BOSS',
      'PRODUCTION_PLANNER',
      'PRODUCTION_MANAGER',
    ]);
  });

  it('nhắc việc kiểm lại phương án cắt / đặt lại mốc vẫn tới người bấm (KHSX tự đổi xưởng)', () => {
    expect(NOTIFICATION_TYPES.PI_CUTTING_RECHECK_REQUIRED.notifyActor).toBe(true);
    expect(NOTIFICATION_TYPES.PI_TIMELINE_NEEDS_REPLAN.notifyActor).toBe(true);
  });

  it('lý do đã có dấu chấm cuối thì không thành ".."', () => {
    expect(def.message({ ...base, reason: 'Phú An quá tải. ' })).toBe(
      'Lệnh PI-7 (2 SKU) đã đổi xưởng cơ khí. Lý do: Phú An quá tải.',
    );
  });

  it('QLSX mở được link: đích là màn hàng đợi "Sản lượng xưởng" của phân hệ Sản xuất', () => {
    const link = def.link?.(base) as { alternatives?: unknown[] } | undefined;
    expect(link?.alternatives).toContainEqual({
      module: 'production',
      page: 'san-luong-xuong',
    });
  });

  it('KHSX vẫn mở được "Tổng hợp lệnh SX" của phân hệ Kế hoạch, focus đúng lệnh (đích đứng trước đích của QLSX)', () => {
    const link = def.link?.(base) as
      { module?: string; alternatives?: { module: string }[] } | undefined;
    expect(link?.module).toBe('boss');
    expect(link?.alternatives?.[0]).toEqual({
      module: 'production_plan',
      page: 'thongke',
      params: { focus: 'PI_CODE:PI-7' },
    });
  });

  it('thông báo cũ không có approved, hoặc approved = true: link như cũ (Tổng hợp lệnh SX theo mã lệnh)', () => {
    for (const p of [base, { ...base, approved: true }]) {
      const link = def.link?.(p) as { module?: string; page?: string; params?: unknown };
      expect(link.module).toBe('boss');
      expect(link.page).toBe('thong-ke');
      expect(link.params).toEqual({ focus: 'PI_CODE:PI-7' });
    }
  });

  it('lệnh CHƯA duyệt hết (approved = false): link tới màn chờ duyệt, thay thế là màn lệnh SX của KHSX / QLSX', () => {
    expect(def.link?.({ ...base, approved: false })).toEqual({
      module: 'boss',
      page: 'cho-duyet',
      alternatives: [
        { module: 'production_plan', page: 'lenh-sx' },
        { module: 'production', page: 'lenh-sx' },
      ],
    });
  });
});

describe('NOTIFICATION_TYPES - KCS_BATCH_STALE (P1, MF1)', () => {
  const def = NOTIFICATION_TYPES.KCS_BATCH_STALE;

  it.each([
    ['PHOI', 'kcs-phoi'],
    ['HAN', 'kcs-han'],
    ['SON', 'kcs-son'],
  ] as const)('tổ %s: link về tab %s của KCS, KHÔNG có alternatives', (stage, page) => {
    const link = def.link?.({ stage, count: 1, hours: 4 });
    expect(link).toEqual({ module: 'production', page });
    expect(link).not.toHaveProperty('alternatives');
  });

  it('FLOOR_BATCH_STALE (đã ngừng phát) vẫn link về san-luong-xuong như cũ', () => {
    expect(
      NOTIFICATION_TYPES.FLOOR_BATCH_STALE.link?.({ stage: 'HAN', count: 1, hours: 4 }),
    ).toEqual({ module: 'production', page: 'san-luong-xuong' });
  });
});

describe('BOOKING_SHIPPED (lượt 6, 30/11/2026)', () => {
  const def = NOTIFICATION_TYPES.BOOKING_SHIPPED;
  const base = {
    bookingId: '5',
    bookingNo: 'BK-5',
    customerName: 'KH',
    bookedQty: 10,
    createdById: 'sale1',
  };
  it('xuất đủ: chỉ báo người tạo booking', () => {
    expect(def.recipients({ ...base, shippedQty: 10 })).toEqual({ userIds: ['sale1'] });
  });
  it('load thiếu: báo thêm cả nhóm Sales + KHSX', () => {
    expect(def.recipients({ ...base, shippedQty: 7 })).toEqual({
      userIds: ['sale1'],
      roles: ['SALES_STAFF', 'PRODUCTION_PLANNER'],
    });
    expect(def.message({ ...base, shippedQty: 7 })).toMatch(/Thiếu 3 bộ/);
  });
});

describe('NOTIFICATION_TYPES - PO_CANCELLED_SALES (01/12/2026)', () => {
  const def = NOTIFICATION_TYPES.PO_CANCELLED_SALES;
  const params = {
    salesOrderCode: 'DH-A-01',
    factoryCode: 'SKU-01',
    lenhCode: 'LSX-9',
    quantity: 12,
    reason: 'Khách đổi mẫu',
  };

  it('báo cả vai SALES_STAFF, link tới màn đơn hàng của Sales và nháy theo mã đơn', () => {
    expect(def.recipients(params)).toEqual({ roles: ['SALES_STAFF'] });
    expect(def.link?.(params)).toEqual({
      module: 'sales',
      page: 'orders',
      params: { focus: 'SALES_ORDER_CODE:DH-A-01' },
    });
    expect(def.entityType).toBe('PRODUCTION_ORDER');
  });

  it('tiêu đề / nội dung có lý do; chỉ thêm ghi chú của Sếp khi có', () => {
    expect(def.title(params)).toBe('Đơn DH-A-01: SKU-01 bị huỷ lệnh LSX-9');
    const without = def.message(params);
    expect(without).toContain('Lý do: Khách đổi mẫu');
    expect(without).not.toContain('Ghi chú của Sếp');
    expect(def.message({ ...params, note: 'Làm lại đi' })).toContain('Ghi chú của Sếp: Làm lại đi');
  });
});

/** 05/12/2026 (rà thông báo chuông): link phải mở được với đúng vai nhận. */
describe('NOTIFICATION_TYPES - link mở được theo vai nhận (rà 04/12)', () => {
  type Def = {
    link?: (p: never) => {
      module: string;
      page?: string;
      alternatives?: { module: string; page?: string }[];
    } | null;
  };
  const linkOf = (type: string) =>
    (NOTIFICATION_TYPES as unknown as Record<string, Def>)[type].link!({} as never)!;
  const modulesOf = (type: string) => {
    const l = linkOf(type);
    return [l.module, ...(l.alternatives ?? []).map((a) => a.module)];
  };

  it.each(['CUT_MACHINE_LOW_WORK', 'CUT_MACHINE_IDLE', 'CUT_ORDER_PULLED'])(
    '%s: KHSX mở được (có đích production_plan)',
    (t) => {
      expect(modulesOf(t)).toEqual(expect.arrayContaining(['production', 'production_plan']));
    },
  );

  it('PO_CANCELLED: đủ đích cho KHSX, QLSX và Mua hàng', () => {
    expect(modulesOf('PO_CANCELLED')).toEqual(
      expect.arrayContaining(['production_plan', 'production', 'purchasing']),
    );
  });

  it('SKU_REJECTED_BY_BOSS: có đích cho Spec và Sales như SKU_APPROVED', () => {
    expect(modulesOf('SKU_REJECTED_BY_BOSS')).toEqual(
      expect.arrayContaining(['production_plan', 'production', 'sales']),
    );
  });

  it.each(['MORNING_PHOI_DIGEST_FAILED', 'MORNING_SHORTAGE_DIGEST_FAILED'])(
    '%s: Admin nhận nên link tới phân hệ admin',
    (t) => {
      expect(linkOf(t).module).toBe('admin');
    },
  );

  it('PI_PRODUCTION_ORDER_FAILED: link tới Admin > Module nghiệp vụ > Lệnh sản xuất, chữ không còn "FE chưa có nút"', () => {
    expect(linkOf('PI_PRODUCTION_ORDER_FAILED')).toMatchObject({
      module: 'admin',
      page: 'business-data',
      params: { tab: 'production-invoices' },
    });
    const def = NOTIFICATION_TYPES.PI_PRODUCTION_ORDER_FAILED;
    expect(def.message({ piCode: 'PI-1', count: 1, errorMessage: 'x' })).not.toContain('FE chưa');
  });

  it('QC_FAILED: link tới Lệnh sản xuất của tổ', () => {
    expect(linkOf('QC_FAILED')).toMatchObject({ module: 'production', page: 'phoi-lenh-sx' });
  });

  it('STAGE_HANDOVER_OVERRIDE: có đích cho Giám đốc (Tổng hợp lệnh SX)', () => {
    expect(modulesOf('STAGE_HANDOVER_OVERRIDE')).toEqual(['production', 'boss']);
  });
});

describe('NOTIFICATION_TYPES - chữ (rà 04/12)', () => {
  it('PI_TIMELINE_NEEDS_REPLAN là ACTION_REQUIRED', () => {
    expect(NOTIFICATION_TYPES.PI_TIMELINE_NEEDS_REPLAN.category).toBe('ACTION_REQUIRED');
  });

  it('khoLabel không thêm "Kho" khi tên kho đã bắt đầu bằng "Kho"', () => {
    expect(khoLabel('Kho thành phẩm')).toBe('Kho thành phẩm');
    expect(khoLabel('thành phẩm')).toBe('Kho thành phẩm');
    expect(khoLabel('  Kho Sơn ')).toBe('Kho Sơn');
    expect(khoLabel(null)).toBe('Kho');
    const title = NOTIFICATION_TYPES.FG_UNASSIGNED_STOCK.title({
      warehouseName: 'Kho thành phẩm',
      locationCode: 'A1',
      sku: 'J55',
      qty: 4,
      ownerIds: [],
      allSales: true,
    });
    expect(title).toBe('Kho thành phẩm: 4 bộ J55 "chưa rõ PO" ở ô A1');
  });

  it('lý do trả lại kết thúc bằng dấu chấm thì không ra ".."', () => {
    const msgs = [
      NOTIFICATION_TYPES.PI_REJECTED_BY_QLSX.message({
        piCode: 'PI-1',
        count: 1,
        reason: 'Sai mốc.',
      }),
      NOTIFICATION_TYPES.PI_REJECTED_BY_BOSS.message({
        piCode: 'PI-1',
        count: 1,
        reason: 'Sai mốc..',
      }),
      NOTIFICATION_TYPES.PI_REJECTED_BY_QLSX.message({ piCode: 'PI-1', count: 1, reason: '.' }),
    ];
    for (const m of msgs) expect(m).not.toContain('..');
    expect(msgs[0]).toContain('Lý do: Sai mốc. SKU');
    expect(msgs[2]).toContain('Lý do: không nêu lý do.');
  });

  it('CUTTING_SOLVE_FAILED không lộ chữ "Solver" khi thiếu lý do', () => {
    const m = NOTIFICATION_TYPES.CUTTING_SOLVE_FAILED.message({
      label: 'x',
      proposalId: '1',
      requestedById: 'u',
    });
    expect(m).not.toMatch(/solver/i);
  });

  it('CUTTING_SOLVE_FAILED: lý do đã là câu trọn thì không nối thêm lời khuyên chung (05/12)', () => {
    const msg = (reason: string) =>
      NOTIFICATION_TYPES.CUTTING_SOLVE_FAILED.message({
        label: 'x',
        proposalId: '1',
        requestedById: 'u',
        reason,
      });
    expect(msg('Có SKU đã bị xoá kể từ lúc tính - tính lại.')).toBe(
      'Có SKU đã bị xoá kể từ lúc tính - tính lại.',
    );
    expect(msg('Vượt ngưỡng hao hụt')).toBe(
      'Vượt ngưỡng hao hụt - chỉnh tổ hợp/thông số ở "Tối ưu cắt sắt" rồi tính lại.',
    );
  });
});

describe('NON_STEEL_PURCHASE_FAILED - nút làm bù', () => {
  const def = NOTIFICATION_TYPES.NON_STEEL_PURCHASE_FAILED;
  const params = { piCode: 'MY-001', count: 1, errorMessage: 'lỗi thử' };

  it('dòng mua của lệnh: bấm "Tạo lại" ở Lệnh sản xuất', () => {
    expect(def.message(params)).toContain('Vào Module nghiệp vụ > Lệnh sản xuất, bấm "Tạo lại"');
    expect(def.link?.(params)).toEqual({
      module: 'admin',
      page: 'business-data',
      params: { tab: 'production-invoices' },
    });
  });

  it('mua gộp tồn chung: bấm "Tính mua tồn chung" ở Định mức vật tư thành phẩm, không nhắc "Tạo lại"', () => {
    const shared = { ...params, sharedPoolOnly: true };
    expect(def.message(shared)).toContain('Định mức vật tư thành phẩm, bấm "Tính mua tồn chung"');
    expect(def.message(shared)).not.toContain('Tạo lại');
    expect(def.link?.(shared)).toEqual({
      module: 'admin',
      page: 'master-data',
      params: { tab: 'material-yield-recipes' },
    });
  });
});
