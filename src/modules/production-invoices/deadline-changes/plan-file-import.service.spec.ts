/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- prisma / port giả trong test */
import { PrismaServiceType } from '../../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { DeadlineChangesPort } from './deadline-changes.port';
import { DeadlineEntryCheck, DeadlineEntryInput, PlanFileInput } from './deadline-changes.types';
import { PlanFileImportService } from './plan-file-import.service';

/** Nửa đêm VN của ngày (như DB lưu mốc). */
const vn = (s: string) => new Date(new Date(`${s}T00:00:00.000Z`).getTime() - 7 * 3_600_000);

const HEADER = [
  'Lệnh',
  'Màu dây',
  'Màu nệm',
  'Mã khách (SKU / PO)',
  'Số bộ / lệnh',
  'Xưởng',
  'Bắt đầu cắt (N1)',
  'Sắt–dây–đinh–nút về',
  'Phôi xong',
  'Thu mảnh đủ',
  'Đóng gói',
  'Hạn giao',
];
/** Dòng file: lệnh, dây, nệm, PO, số bộ, xưởng, N1, sắt về, phôi xong, thu mảnh, đóng gói, hạn giao. */
const row = (lenh: string, over: Partial<Record<number, string>> = {}) => {
  const base = [
    lenh,
    'nâu',
    'be',
    'PO-1',
    '300',
    'Phú An',
    '01/12',
    '26/11 → 30/11',
    '03/12',
    '13/12',
    '15/12',
    '25/12',
  ];
  for (const [i, v] of Object.entries(over)) base[Number(i)] = v ?? '';
  return base;
};

interface FakeItem {
  id: bigint;
  lsxCode: string;
  quantity: number;
  status?: string;
  deliveryDeadline: Date | null;
  materialDeadline: Date | null;
  finishedMaterialDeadline: Date | null;
  stages: { stageType: string; deadline: Date }[];
  mfgProduct: { factoryCode: string };
  workshop: { name: string } | null;
  salesOrder: { orderCode: string } | null;
  wireMaterial: { name: string } | null;
  cushionMaterial: { name: string } | null;
  productionInvoice: { deadline: Date | null; status: string } | null;
}

/** Mốc hiện tại khớp dòng file mặc định (N1 01/12 ... đóng gói 15/12). */
const makeItem = (id: bigint, lsxCode: string, over: Partial<FakeItem> = {}): FakeItem => ({
  id,
  lsxCode,
  quantity: 300,
  deliveryDeadline: vn('2026-12-25'),
  materialDeadline: vn('2026-11-30'),
  finishedMaterialDeadline: null,
  stages: [
    { stageType: 'PHOI_START', deadline: vn('2026-12-01') },
    { stageType: 'FRAME_PHOI', deadline: vn('2026-12-03') },
    { stageType: 'FRAME_HAN', deadline: vn('2026-12-05') },
    { stageType: 'WEAVING', deadline: vn('2026-12-13') },
    { stageType: 'TRANSFER_CHECK', deadline: vn('2026-12-14') },
    { stageType: 'PACKAGING_START', deadline: vn('2026-12-15') },
    { stageType: 'PACKAGING', deadline: vn('2026-12-15') },
  ],
  mfgProduct: { factoryCode: `SKU-${id}` },
  workshop: { name: 'Xưởng Phú An' },
  salesOrder: { orderCode: 'PO-1' },
  wireMaterial: { name: 'Dây nâu SHT08' },
  cushionMaterial: { name: 'Nệm màu be' },
  productionInvoice: { deadline: null, status: 'PLANNING' },
  ...over,
});

describe('PlanFileImportService', () => {
  let items: FakeItem[];
  let prisma: Record<string, any>;
  let port: { previewEntries: jest.Mock; saveEntries: jest.Mock };
  let notifications: { emit: jest.Mock };
  let service: PlanFileImportService;

  const input = (rows: string[][], sheet = 'T12-2026'): PlanFileInput => ({
    fileName: 'KE_HOACH.xlsx',
    sheets: [{ name: sheet, rows: [['BẢN CHỐT'], HEADER, ...rows] }],
  });

  beforeEach(() => {
    items = [];
    prisma = {
      productionInvoiceItem: {
        findMany: jest.fn((args: { where: Record<string, any> }) => {
          if (args.where.id?.in) {
            const ids = (args.where.id.in as bigint[]).map(String);
            return Promise.resolve(items.filter((i) => ids.includes(String(i.id))));
          }
          return Promise.resolve(
            items.map((i) => ({
              id: i.id,
              lsxCode: i.lsxCode,
              productionInvoice: { status: i.productionInvoice?.status ?? 'PLANNING' },
            })),
          );
        }),
      },
      user: { findUnique: jest.fn().mockResolvedValue({ firstName: 'Lan', lastName: 'Nguyễn' }) },
    };
    // Lõi giả: đổi → APPLY (đánh dấu đã duyệt nếu mã kết thúc bằng "D"); đóng gói sau 25/12 → cảnh báo trễ.
    port = {
      previewEntries: jest.fn((entries: DeadlineEntryInput[]) =>
        Promise.resolve(
          entries.map<DeadlineEntryCheck>((e) => {
            const pack = e.newValues['stage.PACKAGING'];
            const late =
              pack && pack > '2026-12-25'
                ? Math.round((Date.parse(pack) - Date.parse('2026-12-25')) / 86_400_000)
                : 0;
            return {
              itemId: e.itemId,
              lenhCode: '',
              skuCode: `SKU-${e.itemId}`,
              kind: 'APPLY',
              changes: Object.entries(e.newValues).map(([key, to]) => ({
                key: key as never,
                label: key,
                from: e.expectedOld?.[key as never] ?? null,
                to: to ?? null,
              })),
              errors: [],
              warnings: late ? [`Trễ hạn ${late} ngày`] : [],
              approved: false,
              ...(late ? { lateDays: late } : {}),
            };
          }),
        ),
      ),
      saveEntries: jest.fn(),
    };
    notifications = { emit: jest.fn().mockResolvedValue(undefined) };
    service = new PlanFileImportService(
      prisma as unknown as PrismaServiceType,
      port as unknown as DeadlineChangesPort,
      notifications as unknown as NotificationsService,
    );
  });

  describe('preview', () => {
    it('ngày trùng → NO_CHANGE, không gửi lõi; đổi → APPLY, mốc file không có tự dời (Câu 3.4)', async () => {
      items = [makeItem(1n, 'GP-206'), makeItem(2n, 'GP-207')];
      const p = await service.preview(
        input([row('GP-206'), row('GP-207', { 6: '03/12', 8: '05/12', 9: '15/12', 10: '17/12' })]),
      );
      expect(p.rows.map((r) => r.kind)).toEqual(['NO_CHANGE', 'APPLY']);
      expect(port.previewEntries).toHaveBeenCalledTimes(1);
      expect(port.previewEntries.mock.calls[0][1]).toEqual({ planFile: true });
      const [entry] = port.previewEntries.mock.calls[0][0] as DeadlineEntryInput[];
      expect(entry.itemId).toBe('2');
      // N1 +2, Phôi +2 → Hàn tự dời +2; Thu mảnh +2 → Chuyền kiểm tự dời +2; đóng gói gõ 17/12
      expect(entry.newValues).toEqual({
        'stage.PHOI_START': '2026-12-03',
        'stage.FRAME_PHOI': '2026-12-05',
        'stage.FRAME_HAN': '2026-12-07',
        'stage.WEAVING': '2026-12-15',
        'stage.TRANSFER_CHECK': '2026-12-16',
        'stage.PACKAGING_START': '2026-12-17',
        'stage.PACKAGING': '2026-12-17',
      });
      expect(entry.expectedOld?.['stage.FRAME_HAN']).toBe('2026-12-05');
      expect(p.commitPayload).toEqual({ fileName: 'KE_HOACH.xlsx', items: [entry] });
      expect(p.counts).toMatchObject({ rows: 2, apply: 1, noChange: 1, skuApply: 1 });
    });

    it('GP-214 nhiều màu: cùng ngày cho cả 3 dòng SKU (Câu 2.4); số bộ so với tổng', async () => {
      items = [
        makeItem(1n, 'GP-214', { quantity: 300 }),
        makeItem(2n, 'GP-214-2', { quantity: 300 }),
        makeItem(3n, 'GP-214-3', { quantity: 285 }),
      ];
      const p = await service.preview(input([row('GP-214', { 4: '885', 10: '16/12' })]));
      const [r] = p.rows;
      expect(r.kind).toBe('APPLY');
      expect(r.items.map((i) => i.lsxCode)).toEqual(['GP-214', 'GP-214-2', 'GP-214-3']);
      expect(p.commitPayload.items.map((e) => e.itemId)).toEqual(['1', '2', '3']);
      expect(r.mismatches).toEqual([]);
      const p2 = await service.preview(input([row('GP-214', { 4: '900' })]));
      expect(p2.rows[0].mismatches).toEqual([
        { field: 'Số bộ', file: '900', erp: '885 (300 + 300 + 285)' },
      ]);
    });

    it('hàng gỗ bỏ qua đếm riêng; không thấy lệnh → NOT_FOUND; không có ngày → NO_DATES; đóng gói trước thu mảnh → ERROR', async () => {
      items = [makeItem(1n, 'GP-206')];
      const p = await service.preview(
        input([
          row('MY-327', { 5: 'Gỗ (tổ anh Tuấn)' }),
          row('MY-999'),
          row('GP-208', { 6: '', 7: '', 8: '', 9: '', 10: '' }),
          row('GP-206', { 10: '12/12' }),
        ]),
      );
      expect(p.woodLenh).toEqual(['MY-327']);
      expect(p.counts).toMatchObject({ rows: 4, wood: 1, notFound: 1, noDates: 1, error: 1 });
      expect(p.rows.map((r) => [r.lenh, r.kind])).toEqual([
        ['MY-999', 'NOT_FOUND'],
        ['GP-208', 'NO_DATES'],
        ['GP-206', 'ERROR'],
      ]);
      expect(p.rows[0].errors[0]).toMatch(/Không thấy lệnh "MY-999"/);
      expect(p.rows[2].errors[0]).toMatch(/trùng hoặc trước Thu mảnh đủ/);
      expect(p.rows[2].items[0].kind).toBe('ERROR');
      expect(port.previewEntries).not.toHaveBeenCalled();
      expect(p.commitPayload.items).toEqual([]);
    });

    it('cột lệch chỉ báo (Câu 4): xưởng, hạn giao, PO, màu', async () => {
      items = [
        makeItem(1n, 'GP-206', {
          workshop: { name: 'Xưởng Phước An' },
          deliveryDeadline: vn('2026-12-20'),
          salesOrder: { orderCode: 'PO-9' },
          wireMaterial: { name: 'Dây đen' },
        }),
      ];
      const p = await service.preview(input([row('GP-206', { 5: 'Phú An (phôi + hàn)' })]));
      expect(p.rows[0].mismatches).toEqual([
        { field: 'Xưởng', file: 'Phú An (phôi + hàn)', erp: 'Xưởng Phước An' },
        { field: 'Hạn giao', file: '25/12/2026', erp: '20/12/2026' },
        { field: 'Mã khách / PO', file: 'PO-1', erp: 'PO-9' },
        { field: 'Màu dây', file: 'nâu', erp: 'Dây đen' },
      ]);
    });

    it('trễ hạn: dòng đổi lấy từ lõi; dòng không đổi mà đang trễ cũng báo (so với hạn trên phần mềm, Câu 5.1)', async () => {
      items = [
        makeItem(1n, 'GP-206'),
        makeItem(2n, 'GP-207', { deliveryDeadline: vn('2026-12-10') }),
      ];
      const p = await service.preview(
        input([row('GP-206', { 10: '28/12' }), row('GP-207', { 11: '10/12' })]),
      );
      expect(p.rows[0]).toMatchObject({ kind: 'APPLY', lateDays: 3 });
      expect(p.rows[1]).toMatchObject({ kind: 'NO_CHANGE', lateDays: 5 });
      expect(p.rows[1].items[0].warnings).toEqual([
        'Trễ hạn 5 ngày: Đóng gói 15/12 sau hạn giao 10/12',
      ]);
      expect(p.counts.late).toBe(2);
    });
  });

  describe('commit', () => {
    it('ghi qua lõi (planFile, ghi chú tên file), báo Sếp kèm lệnh trễ hạn', async () => {
      port.saveEntries.mockResolvedValue({
        applied: [
          {
            itemId: '1',
            lenhCode: 'GP-206',
            skuCode: 'A',
            kind: 'APPLY',
            changes: [],
            errors: [],
            warnings: [],
            lateDays: 3,
          },
          {
            itemId: '2',
            lenhCode: 'GP-207',
            skuCode: 'B',
            kind: 'APPLY',
            changes: [],
            errors: [],
            warnings: [],
          },
          {
            itemId: '3',
            lenhCode: 'GP-206',
            skuCode: 'C',
            kind: 'APPLY',
            changes: [],
            errors: [],
            warnings: [],
            lateDays: 5,
          },
        ],
        batch: null,
        skipped: [],
      });
      const entries = [{ itemId: '1', newValues: { 'stage.PACKAGING': '2026-12-28' } }];
      await service.commit(
        { id: 'khsx-1', roles: ['PRODUCTION_PLANNER'] },
        'KE_HOACH.xlsx',
        entries,
      );
      expect(port.saveEntries).toHaveBeenCalledWith(
        { id: 'khsx-1', roles: ['PRODUCTION_PLANNER'] },
        entries,
        'EXCEL',
        { strict: false, note: 'File Kế hoạch SX: KE_HOACH.xlsx', planFile: true },
      );
      expect(notifications.emit).toHaveBeenCalledWith('PLAN_FILE_APPLIED', {
        actorId: 'khsx-1',
        params: {
          fileName: 'KE_HOACH.xlsx',
          actorName: 'Lan Nguyễn',
          lenhCount: 2,
          skuCount: 3,
          late: [{ lenhCode: 'GP-206', days: 5 }],
        },
      });
    });

    it('không dòng nào đổi → không báo Sếp', async () => {
      port.saveEntries.mockResolvedValue({ applied: [], batch: null, skipped: [] });
      await service.commit({ id: 'khsx-1', roles: [] }, 'a.xlsx', [
        { itemId: '1', newValues: { 'stage.PACKAGING': '2026-12-28' } },
      ]);
      expect(notifications.emit).not.toHaveBeenCalled();
    });
  });
});
