import type { MaterialsDueRow } from '../materials-due/materials-due.types';
import type {
  MaterialsShortageResponse,
  MaterialsShortageRow,
} from '../materials-shortage/materials-shortage.types';
import { DailyJobsService } from './daily-jobs.service';

/**
 * Số lẻ hàng đếm - P2 (tin sáng): chỉ đọc cờ roundUp / materialRemainingTotal gắn sẵn trên từng dòng nên hàm static
 * không đổi chữ ký. Trường mới khai ở đây là tuỳ chọn để spec biên dịch được trên code cũ.
 */
type ShortView = MaterialsShortageRow & { roundUp?: boolean };
type DueView = MaterialsDueRow & { roundUp?: boolean; materialRemainingTotal?: number };

const shortRow = (over: Partial<ShortView> = {}): ShortView => ({
  key: '500|0|',
  materialId: '500',
  code: 'VT-01',
  name: 'Giấy A4',
  unit: 'Cái',
  stockLengthMm: null,
  spec: null,
  groupName: null,
  onHand: 0,
  incomingOrdered: 0,
  incomingNotOrdered: 0,
  demandInHorizon: 10,
  firstShortDay: '2026-10-31',
  shortQty: 10,
  overdueOrdered: 0,
  timeline: [],
  lenhs: [],
  pool: 'LENH',
  warehouseName: null,
  negativeStock: false,
  roundUp: false,
  ...over,
});

const shortageOf = (rows: ShortView[]): MaterialsShortageResponse => ({
  today: '2026-10-29',
  horizonDays: 14,
  rows: rows,
  notes: [],
});

const dueRow = (lenh: string, over: Partial<DueView> = {}): DueView =>
  ({
    lineId: lenh,
    piId: lenh,
    lenhCode: lenh,
    materialId: '31',
    materialName: 'Sơn ABC',
    unit: 'Cuộn',
    group: 'FRAME',
    needQty: 0.4,
    orderQty: 0.4,
    receivedQty: 0,
    remainingQty: 0.4,
    purchaseStatus: 'PURCHASING',
    deadline: '2026-10-27',
    earliestArrival: '2026-10-23',
    daysLeft: -2,
    state: 'OVERDUE',
    skus: [{ itemId: lenh, lenhCode: lenh, skuCode: 'SKU', deadline: '2026-10-27' }],
    supplierName: null,
    supplierOrderCode: null,
    buyerId: 'b1',
    buyerName: 'Lan',
    warehouseCode: null,
    roundUp: true,
    materialRemainingTotal: 1.2,
    ...over,
  }) as DueView;

const linesOfBuyer = (rows: DueView[]): string =>
  DailyJobsService.materialsDigests(rows as MaterialsDueRow[]).find(
    (d) => d.recipientKey === 'u:b1',
  )!.params.lines;

describe('DailyJobsService - tin sáng số lẻ hàng đếm (P2)', () => {
  describe('shortageDigest (dòng TỔNG theo vật tư)', () => {
    it('P2-AC1: Cái roundUp, thiếu 1.053,57 -> tin ghi "thiếu 1.054 Cái", số trong dữ liệu vẫn 1053.57', () => {
      const row = shortRow({ shortQty: 1053.57, roundUp: true });
      const r = DailyJobsService.shortageDigest(shortageOf([row]))!;
      expect(r.lines).toContain('thiếu 1.054 Cái');
      expect(r.lines).not.toContain('1.053,57');
      expect(row.shortQty).toBe(1053.57);
    });

    it('P2-AC2: Kg (roundUp false) giữ "12,4"; sắt cây (roundUp false, đơn vị cây) giữ "1.234,5 cây"', () => {
      const r = DailyJobsService.shortageDigest(
        shortageOf([
          shortRow({ name: 'Sơn bột', unit: 'Kg', shortQty: 12.4, roundUp: false }),
          shortRow({
            name: 'Sắt V',
            spec: '30x30',
            stockLengthMm: 6000,
            unit: 'cây',
            shortQty: 1234.5,
            roundUp: false,
          }),
        ]),
      )!;
      expect(r.lines).toContain('Sơn bột: thiếu 12,4 Kg');
      expect(r.lines).toContain('Sắt V 30x30 (cây 6000): thiếu 1.234,5 cây');
    });

    it('P2-AC4: dòng tồn chung (roundUp false) giữ "2,6"', () => {
      const r = DailyJobsService.shortageDigest(
        shortageOf([
          shortRow({
            name: 'Chốt',
            unit: 'cái',
            pool: 'TON_CHUNG_RA',
            warehouseName: 'Phước An',
            shortQty: 2.6,
            roundUp: false,
          }),
        ]),
      )!;
      expect(r.lines).toContain('thiếu 2,6 cái');
    });

    it('số đã nguyên và roundUp: in nguyên (không thêm ",00")', () => {
      const r = DailyJobsService.shortageDigest(
        shortageOf([shortRow({ unit: 'tờ', shortQty: 3, roundUp: true })]),
      )!;
      expect(r.lines).toContain('thiếu 3 tờ');
    });

    it('thiếu 0,24 roundUp: tin ghi 1 (làm tròn lên, không bao giờ ghi 0)', () => {
      const r = DailyJobsService.shortageDigest(
        shortageOf([shortRow({ shortQty: 0.24, roundUp: true })]),
      )!;
      expect(r.lines).toContain('thiếu 1 Cái');
    });
  });

  describe('materialsDigests (dòng theo lệnh + số tổng theo vật tư)', () => {
    it('P2-AC3: 3 lệnh, mỗi dòng còn 0,4 Cuộn: mỗi dòng giữ "còn thiếu 0,4", phần tổng "2 Cuộn" in đúng 1 lần', () => {
      const lines = linesOfBuyer([dueRow('MY-1'), dueRow('MY-2'), dueRow('MY-3')]);
      expect(lines.match(/còn thiếu 0,4 Cuộn/g)).toHaveLength(3);
      expect(lines.match(/cả vật tư còn thiếu 2 Cuộn/g)).toHaveLength(1);
    });

    it('roundUp false (Kg): không có phần tổng, số giữ lẻ', () => {
      const lines = linesOfBuyer([
        dueRow('MY-1', {
          unit: 'Kg',
          roundUp: false,
          remainingQty: 12.4,
          materialRemainingTotal: 24.8,
        }),
        dueRow('MY-2', {
          unit: 'Kg',
          roundUp: false,
          remainingQty: 12.4,
          materialRemainingTotal: 24.8,
        }),
      ]);
      expect(lines).toContain('còn thiếu 12,4 Kg');
      expect(lines).not.toContain('cả vật tư');
    });

    it('1 dòng duy nhất nhưng tổng lẻ (0,24) và roundUp: vẫn ghi tổng 1 Cuộn', () => {
      const lines = linesOfBuyer([
        dueRow('MY-1', { remainingQty: 0.24, materialRemainingTotal: 0.24 }),
      ]);
      expect(lines).toContain('còn thiếu 0,24 Cuộn');
      expect(lines).toContain('cả vật tư còn thiếu 1 Cuộn');
    });

    it('1 dòng duy nhất, tổng đã nguyên: không thêm phần tổng', () => {
      const lines = linesOfBuyer([dueRow('MY-1', { remainingQty: 3, materialRemainingTotal: 3 })]);
      expect(lines).not.toContain('cả vật tư');
    });
  });

  describe('materialsDeadlineAlert (cảnh báo hạn chót)', () => {
    it('2 dòng cùng vật tư quá hạn: giữ lẻ từng dòng, phần tổng in 1 lần', () => {
      const params = DailyJobsService.materialsDeadlineAlert([
        dueRow('MY-1', { materialRemainingTotal: 0.8 }),
        dueRow('MY-2', { materialRemainingTotal: 0.8 }),
      ] as MaterialsDueRow[]);
      expect(params.lines.match(/còn thiếu 0,4 Cuộn/g)).toHaveLength(2);
      expect(params.lines.match(/cả vật tư còn thiếu 1 Cuộn/g)).toHaveLength(1);
    });
  });

  describe('D13: vật tư về từ 2 kho', () => {
    const kho = (lenh: string, code: string, name: string) =>
      dueRow(lenh, {
        warehouseCode: code,
        warehouseName: name,
        remainingQty: 0.5,
        materialRemainingTotal: 0.5,
      });

    it('mỗi kho 1 phần tổng, câu kèm tên kho', () => {
      const lines = linesOfBuyer([kho('MY-1', 'k1', 'Kho 1'), kho('MY-2', 'k2', 'Kho 2')]);
      expect(lines).toContain('cả vật tư còn thiếu 1 Cuộn tại Kho 1');
      expect(lines).toContain('cả vật tư còn thiếu 1 Cuộn tại Kho 2');
    });

    it('chỉ 1 kho: câu như cũ, không kèm tên kho', () => {
      const lines = linesOfBuyer([kho('MY-1', 'k1', 'Kho 1')]);
      expect(lines).toContain('(cả vật tư còn thiếu 1 Cuộn)');
    });
  });
});
