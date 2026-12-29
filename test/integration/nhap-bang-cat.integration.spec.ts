import { randomUUID } from 'node:crypto';
import { BUSINESS_ROLES } from '../../src/common/constants/roles.constant';
import { PaginationQueryDto } from '../../src/common/dto/pagination-query.dto';
import {
  CuttingProposalStatus,
  MfgStage,
  ProcessStep,
  ProductionInvoiceStatus,
  WorkstationKind,
} from '../../src/generated/prisma/client';
import { CutImportContextService } from '../../src/modules/cutting-proposals/cut-import/cut-import-context.service';
import { CutAllocationService } from '../../src/modules/floor/cut-allocation.service';
import { ProductionOrdersService } from '../../src/modules/production-orders/production-orders.service';
import { SteelIssuesService } from '../../src/modules/steel-issues/steel-issues.service';
import { propose } from '../../src/modules/cutting-proposals/solver-ts';
import { ProposeRequest } from '../../src/modules/cutting-proposals/solver-ts/types';
import { SheetDef, buildFile } from '../fixtures/cut-grid.fixture';
import {
  Batch,
  CutImportCtx,
  Who,
  createCutImportCtx,
  cutFiles,
  cutSheet,
  dataOf,
  eventually,
  exactFiles,
  messageOf,
} from './nhap-bang-cat.fixture';
import { msg } from './p1-kcs.fixture';

/**
 * 26/12/2026 - "Nhập bảng cắt từ tool" trên Postgres TEST, gọi qua HTTP thật (tiêu chí mục 11 của thiết kế: AC3, 6, 16, 17, 19-28,
 * 30, 31, 37, 38). Bước KHSX tạo lệnh / gửi Sếp / Sếp duyệt gọi service thật. Bộ giải bị theo dõi để chứng minh có / không gọi.
 */
jest.setTimeout(120_000);

interface Preview {
  checkHash: string;
  canSave: boolean;
  blocks: { code: string; message: string }[];
  warnings: { code: string; message: string }[];
  summary: { bars: number; wastePct: number };
  lines: {
    materialId: string;
    purchaseLengthMm: number;
    lengths: {
      stockLengthMm: number;
      bars: number;
      fromStock: boolean;
      stockFree: number | null;
    }[];
  }[];
  segments: { cutLengthMm: number; delta: number; fromStock: number; stockFree: number }[];
}

interface Status {
  workshops: { id: string; code: string; name: string; source: string }[];
  canImport: boolean;
  reimportCount: number;
}

interface HistoryRow {
  id: string;
  status: string;
  returnReason: string | null;
  canDelete: boolean;
}

describe('Nhập bảng cắt từ tool (integration, HTTP + real Postgres)', () => {
  let c: CutImportCtx;
  let solve: jest.SpyInstance;

  beforeAll(async () => {
    c = await createCutImportCtx('nbc');
    solve = jest
      .spyOn(c.solver, 'propose')
      .mockImplementation((body) => propose(body as ProposeRequest));
  }, 180_000);

  beforeEach(async () => {
    await c.resetConfig();
    solve.mockClear();
  });

  afterAll(async () => {
    solve?.mockRestore();
    if (c) await c.cleanup();
  }, 120_000);

  const previewOk = async (who: Who, payload: Parameters<CutImportCtx['preview']>[1]) => {
    const res = await c.preview(who, payload);
    expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([expect.toBeOk(), '']);
    return dataOf<Preview>(res);
  };
  const history = async () => {
    const res = await c.http('statsA', 'get', '/cutting-imports');
    expect(res.status).toBe(200);
    return dataOf<HistoryRow[]>(res);
  };
  const plateBought = (b: Batch) => c.bought(b.plateId);
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => ({ ok: true, message: '' }),
      (e: unknown) => ({ ok: false, message: msg(e) }),
    );

  /** Xưởng đã Bắt đầu các lệnh sản xuất: mới xuất sắt / chia máy được. */
  const activateFloor = async (piId: bigint) => {
    await c.prisma.productionOrder.updateMany({
      where: { id: { in: await c.orderIdsOf(piId) } },
      data: { floorStage: 'ACTIVE', floorStartedAt: new Date() },
    });
  };

  // ===================================================================================
  describe('Lưu bảng cắt', () => {
    it('AC3: lưu -> KHSX tạo lệnh -> Sếp duyệt: giữ sắt trong kho, dòng mua đúng số cây thiếu và dài cây 5850', async () => {
      const b = await c.mkBatch({ qty: 10 });
      await c.opening({
        materialId: b.materialId,
        qty: 4,
        stockLengthMm: 5850,
        warehouseId: c.wa.phoiWhId,
      });
      const key = randomUUID();
      const payload = c.payloadFor(b, exactFiles(10, 10, 5850));
      const seen = await previewOk('statsA', payload);
      expect(seen.warnings.map((x) => x.code)).toContain('LENGTH_CUSTOM');
      // Xem trước không ghi gì.
      expect(await c.plansOf(b)).toHaveLength(0);

      const res = await c.save('statsA', { ...payload, checkHash: seen.checkHash }, key);
      expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([expect.toBeOk(), '']);
      const saved = dataOf<{ id: string; status: string }>(res);
      expect(saved.status).toBe('WAITING');

      const draft = await c.planOf(saved.id);
      expect(draft).toMatchObject({
        status: CuttingProposalStatus.DRAFT,
        source: 'IMPORT',
        requestedById: c.users.statsA,
        totalBarsAll: 10,
      });
      expect(draft.requestParams).toMatchObject({ machine: 'tu_dong' });
      expect(draft.solverOptions).toMatchObject({ workshopId: c.wa.id.toString() });
      expect(draft.importInfo).toMatchObject({ fileNames: ['LENH_CAT_f1.xlsx'] });
      expect(draft.lines).toHaveLength(1);
      expect(draft.lines[0]).toMatchObject({ totalBars: 10, bestStockLengthMm: 5850 });
      expect(draft.lines[0].patterns).toHaveLength(1);
      expect(draft.lines[0].patterns[0]).toMatchObject({ barCount: 10, stockLengthMm: 5850 });

      const piId = await c.createInvoice(b, saved.id);
      await c.sendToBoss(piId);
      await c.bossApprove(b, piId);

      expect((await c.planOf(saved.id)).status).toBe(CuttingProposalStatus.APPROVED);
      expect(await c.holds(b.materialId)).toEqual([{ qty: 4, length: 5850 }]);
      expect(await c.buyLines(b.materialId)).toEqual([{ buy: 6, length: 5850 }]);
      expect(await plateBought(b)).toBe(10);
      expect(solve).not.toHaveBeenCalled();
    });

    it('AC6: file thiếu 5 đoạn, kho Phôi dư 5: chưa khai thì chặn; khai lấy từ kho thì lưu được, Sếp duyệt giữ 5 đoạn', async () => {
      const b = await c.mkBatch({ qty: 10 });
      await c.opening({ segmentSpecId: b.specA, qty: 5, warehouseId: c.wa.phoiWhId });
      const files = cutFiles(
        cutSheet([
          { a: 5, b: 6, bars: 9 },
          { b: 6, bars: 1 },
        ]),
      );
      const bare = await previewOk('statsA', c.payloadFor(b, files));
      expect(bare.canSave).toBe(false);
      expect(bare.blocks.map((x) => x.code)).toEqual(['SEGMENT_SHORT']);
      expect(bare.blocks[0].message).toMatch(/thiếu 5/);
      expect(bare.blocks[0].message).toMatch(/còn dư 5/);

      const payload = c.payloadFor(b, files, {
        edits: { stockUse: [{ segmentSpecId: b.specA.toString(), qty: 5 }] },
      });
      const saved = await c.importOk(payload);
      // Lưu nháp chưa giữ đoạn nào.
      const held = () =>
        c.prisma.segmentReservation.findMany({ where: { segmentSpecId: b.specA } });
      expect(await held()).toHaveLength(0);

      const piId = await c.createInvoice(b, saved.id);
      await c.sendToBoss(piId);
      await c.bossApprove(b, piId);

      expect((await c.planOf(saved.id)).status).toBe(CuttingProposalStatus.APPROVED);
      const rows = await held();
      expect(rows.reduce((s, r) => s + r.reservedQty.toNumber(), 0)).toBe(5);
      expect(rows.every((r) => r.productionInvoiceId === piId)).toBe(true);
      expect(await c.bought(b.materialId)).toBe(10);
    });

    it('AC16: hai dài cây 6000 + 5850: thiếu cây lẻ trong kho thì chặn; đủ thì 6000 là cây mua, 5850 giữ từ kho', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const files = cutFiles(
        cutSheet([{ a: 5, b: 6, bars: 8 }]),
        cutSheet([{ a: 5, b: 6, bars: 2 }], 5850),
      );
      const payload = c.payloadFor(b, files);
      const short = await previewOk('statsA', payload);
      expect(short.canSave).toBe(false);
      expect(short.blocks.map((x) => x.code)).toEqual(['ODD_BAR_SHORT']);
      const refused = await c.save('statsA', { ...payload, checkHash: short.checkHash });
      expect(refused.status).toBe(400);
      expect(await c.plansOf(b)).toHaveLength(0);

      await c.opening({
        materialId: b.materialId,
        qty: 2,
        stockLengthMm: 5850,
        warehouseId: c.wa.phoiWhId,
      });
      const ok = await previewOk('statsA', payload);
      expect(ok.lines[0].purchaseLengthMm).toBe(6000);
      expect(ok.lines[0].lengths).toEqual([
        expect.objectContaining({ stockLengthMm: 6000, bars: 8, fromStock: false }),
        expect.objectContaining({ stockLengthMm: 5850, bars: 2, fromStock: true, stockFree: 2 }),
      ]);
      const saved = await c.importOk(payload);
      const piId = await c.createInvoice(b, saved.id);
      await c.sendToBoss(piId);
      await c.bossApprove(b, piId);

      expect((await c.planOf(saved.id)).status).toBe(CuttingProposalStatus.APPROVED);
      expect(await c.holds(b.materialId)).toEqual([{ qty: 2, length: 5850 }]);
      expect(await c.buyLines(b.materialId)).toEqual([{ buy: 8, length: 6000 }]);
    });

    it('AC17 + AC24 + C1: bảng nhập hao 1,2%: chỉ có số hao, không cảnh báo vượt ngưỡng ở xem trước, chờ tạo lệnh, lệnh, chi tiết, tin báo', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const payload = c.payloadFor(b, exactFiles(10, 72));
      const seen = await previewOk('statsA', payload);
      expect(seen.summary.wastePct).toBe(1.2);
      expect(seen.summary).not.toHaveProperty('over');
      expect(seen.summary).not.toHaveProperty('wasteUsedPct');
      expect(seen.warnings.map((x) => x.code)).not.toContain('WASTE');

      const saved = await c.importOk(payload);
      expect(await c.planOf(saved.id)).toMatchObject({
        hasOverThreshold: false,
      });
      expect((await c.planOf(saved.id)).importInfo).not.toHaveProperty('waste');
      expect((await c.planOf(saved.id)).lines[0]).toMatchObject({
        overThreshold: null,
        maxWastePctThreshold: null,
      });
      const detail = await c.http('statsA', 'get', `/cutting-imports/${saved.id}`);
      expect(dataOf(detail)).toMatchObject({
        cutSource: 'IMPORT',
        lines: [{ normalWastePctThreshold: null, usedWasteOverride: false }],
      });
      const list = await c.http('khsx', 'get', '/cutting-batch-solves');
      expect(list.status).toBe(200);
      const row = dataOf<Array<Record<string, unknown>>>(list).find((r) => r.id === saved.id);
      expect(row).toMatchObject({
        source: 'IMPORT',
        cutSource: 'IMPORT',
        importedByName: expect.stringContaining('statsA') as unknown,
        importFileNames: ['LENH_CAT_f1.xlsx'],
      });
      expect(row?.invoiceReadiness).toMatchObject({ ready: true });
      expect(JSON.stringify(row?.invoiceReadiness)).not.toMatch(/hao hụt|vượt/i);
      expect((await history()).find((r) => r.id === saved.id)).toMatchObject({
        status: 'WAITING',
        wastePct: 1.2,
      });
      await eventually(async () => {
        const [notice] = await c.notices('CUTTING_DRAFT_READY', saved.id);
        expect(notice.message).toContain('1.20%');
        expect(notice.message).not.toMatch(/vượt/i);
      });

      const piId = await c.createInvoice(b, saved.id);
      await c.sendToBoss(piId);
      const pi = await c.http('boss', 'get', `/production-invoices/${piId}`);
      expect(pi.status).toBe(200);
      expect(dataOf<Record<string, unknown>>(pi).cuttingPlan).toMatchObject({
        hasOverThreshold: false,
        source: 'IMPORT',
      });
      await c.bossApprove(b, piId);
      expect((await c.planOf(saved.id)).status).toBe(CuttingProposalStatus.APPROVED);
      expect((await history()).find((r) => r.id === saved.id)).toMatchObject({
        status: 'ORDERED',
      });
    });

    it('AC4 + AC5: file có cả sheet laser và máy tự động (có đoạn dập): giữ đúng máy theo file tới bảng chia máy cắt', async () => {
      const b = await c.mkBatch({ qty: 10, stepsA: [ProcessStep.DAP] });
      await c.opening({
        materialId: b.materialId,
        qty: 10,
        stockLengthMm: 6000,
        warehouseId: c.wa.phoiWhId,
      });
      const laser: SheetDef = {
        ...cutSheet([{ a: 5, b: 6, bars: 4 }]),
        name: 'LAZE V15x0.6 6000',
        machine: 'LASER',
      };
      const auto: SheetDef = {
        ...cutSheet([{ a: 5, b: 6, bars: 6 }]),
        name: 'TD V15x0.6 6000',
      };
      const saved = await c.importOk(c.payloadFor(b, cutFiles(laser, auto)));

      expect((await c.planOf(saved.id)).requestParams).toMatchObject({ machine: 'laser_tu_dong' });
      const detail = await c.cutting.findOne(saved.id);
      const withPatterns = (detail.lines ?? []).filter((l) => l.patterns.length > 0);
      expect(withPatterns.length).toBeGreaterThan(0);
      for (const line of withPatterns) {
        expect(line.bundleSummary?.laserBars).toEqual(expect.any(Number));
      }
      expect(withPatterns.reduce((n, l) => n + (l.bundleSummary?.laserBars ?? 0), 0)).toBe(4);
      const barsOf = (machine: string) =>
        withPatterns
          .flatMap((l) => l.patterns)
          .flatMap((p) => p.machineGroups ?? [])
          .filter((g) => g.machineClass === machine)
          .reduce((n, g) => n + g.bars, 0);
      expect({ laser: barsOf('LASER'), auto: barsOf('TU_DONG') }).toEqual({ laser: 4, auto: 6 });

      const piId = await c.createInvoice(b, saved.id);
      await c.sendToBoss(piId);
      await c.bossApprove(b, piId);
      expect((await c.invoices.findOne(piId.toString())).cuttingPlan).toMatchObject({
        machine: 'laser_tu_dong',
      });
      await activateFloor(piId);
      const machine = (type: 'laser' | 'tu_dong') =>
        c.prisma.workstation.create({
          data: {
            code: c.w.code(`NBCMC${type}`),
            name: `May ${type}`,
            stage: MfgStage.PHOI,
            kind: WorkstationKind.CUT,
            qrToken: c.w.code(`NBCQR${type}`),
            workshopId: c.wa.id,
            cutMachineType: type,
          },
        });
      const laserMachine = await machine('laser');
      const autoMachine = await machine('tu_dong');
      const allocation = c.app.get(CutAllocationService, { strict: false });
      await allocation.auto(c.users.admin, { workshopId: c.wa.id.toString(), mode: 'append' });

      const rowsOn = async (machineId: bigint) =>
        (await allocation.getMachineWork(machineId)).rows
          .filter((r) => r.productionInvoiceId === piId.toString())
          .map((r) => ({ machineClass: r.machineClass, bars: r.barCount }));
      expect(await rowsOn(laserMachine.id)).toEqual([{ machineClass: 'LASER', bars: 4 }]);
      expect(await rowsOn(autoMachine.id)).toEqual([{ machineClass: 'TU_DONG', bars: 6 }]);
    });
  });

  // ===================================================================================
  describe('Quyền, gửi lặp, đua, dữ liệu hỏng', () => {
    it('status: thống kê Phôi nhập được; vai khác canImport=false, không có số đếm nào; mọi tài khoản đều gọi được', async () => {
      const workshops = expect.arrayContaining([
        expect.objectContaining({ id: c.wa.id.toString(), code: c.codes.a, source: 'IMPORT' }),
        expect.objectContaining({ id: c.wb.id.toString(), code: c.codes.b, source: 'IMPORT' }),
      ]) as unknown;
      for (const who of ['statsA', 'admin'] as const) {
        const res = await c.http(who, 'get', '/cutting-imports/status');
        expect([who, res.status]).toEqual([who, 200]);
        expect(dataOf(res)).toMatchObject({ workshops, canImport: true });
      }
      for (const who of ['keeper', 'worker', 'qlsx', 'khsx', 'boss'] as const) {
        const res = await c.http(who, 'get', '/cutting-imports/status');
        expect([who, res.status]).toEqual([who, 200]);
        expect([who, dataOf(res)]).toEqual([
          who,
          { workshops, canImport: false, reimportCount: 0, openCount: 0 },
        ]);
      }
    });

    it('AC19: thủ kho không có tổ Phôi, công nhân, QLSX (và KHSX, Sếp) gọi thẳng preview / lưu / match / options: 403, không ghi', async () => {
      const b = await c.mkBatch();
      const payload = c.payloadFor(b, exactFiles(10));
      const { checkHash } = await previewOk('statsA', payload);
      for (const who of ['keeper', 'worker', 'qlsx', 'khsx', 'boss'] as const) {
        const saved = await c.save(who, { ...payload, checkHash });
        expect([who, saved.status]).toEqual([who, 403]);
        expect([who, (await c.preview(who, payload)).status]).toEqual([who, 403]);
        const match = await c.multipart(who, '/cutting-imports/match', { files: payload.files });
        expect([who, match.status]).toEqual([who, 403]);
        const options = await c.http(who, 'get', '/cutting-imports/options');
        expect([who, options.status]).toEqual([who, 403]);
      }
      expect(await c.plansOf(b)).toHaveLength(0);
    });

    it('AC20: thống kê gắn xưởng B nhập cho xưởng A: 403; options chỉ trả xưởng của mình', async () => {
      const b = await c.mkBatch();
      const payload = c.payloadFor(b, exactFiles(10));
      const { checkHash } = await previewOk('statsA', payload);

      const saved = await c.save('statsB', { ...payload, checkHash });
      expect(saved.status).toBe(403);
      expect((await c.preview('statsB', payload)).status).toBe(403);
      expect(await c.plansOf(b)).toHaveLength(0);

      const options = await c.http('statsB', 'get', '/cutting-imports/options');
      expect(options.status).toBe(200);
      expect(dataOf<{ workshops: { id: string }[] }>(options).workshops.map((x) => x.id)).toEqual([
        c.wb.id.toString(),
      ]);
      // Admin nhập được mọi xưởng.
      expect((await c.save('admin', { ...payload, checkHash })).status).toEqual(expect.toBeOk());
    });

    it('AC21: 5 lượt lưu cùng mã hàng chạy song song: không lỗi 500, đúng 3 bảng nháp còn lại', async () => {
      const b = await c.mkBatch();
      const payload = c.payloadFor(b, exactFiles(10));
      const { checkHash } = await previewOk('statsA', payload);

      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          c.save(i % 2 ? 'admin' : 'statsA', { ...payload, checkHash }),
        ),
      );

      expect(results.map((r) => (r.status < 300 ? 'ok' : `${r.status} ${messageOf(r)}`))).toEqual(
        Array(5).fill('ok'),
      );
      const plans = await c.plansOf(b);
      expect(plans.filter((p) => p.status === CuttingProposalStatus.DRAFT)).toHaveLength(3);
      expect(plans.filter((p) => p.status === CuttingProposalStatus.CALCULATING)).toHaveLength(0);
    });

    it('AC22: bấm Lưu nhiều lần cùng khoá (lần lượt và song song): đúng 1 bảng; thiếu Idempotency-Key: 400', async () => {
      const b = await c.mkBatch();
      const payload = c.payloadFor(b, exactFiles(10));
      const { checkHash } = await previewOk('statsA', payload);
      const full = { ...payload, checkHash };

      expect((await c.save('statsA', full, null)).status).toBe(400);
      expect(await c.plansOf(b)).toHaveLength(0);

      const key = randomUUID();
      const parallel = await Promise.all([1, 2, 3].map(() => c.save('statsA', full, key)));
      expect(parallel.map((r) => (r.status < 300 ? 'ok' : `${r.status} ${messageOf(r)}`))).toEqual([
        'ok',
        'ok',
        'ok',
      ]);
      const again = await c.save('statsA', full, key);
      expect(again.status).toEqual(expect.toBeOk());
      const ids = [...parallel, again].map((r) => dataOf<{ id: string }>(r).id);
      expect(new Set(ids).size).toBe(1);
      expect(await c.plansOf(b)).toHaveLength(1);
    });

    it('AC23: định mức đổi sau khi xem trước: lưu trả 409, không ghi; xem lại thì thấy số mới', async () => {
      const b = await c.mkBatch();
      const payload = c.payloadFor(b, exactFiles(10));
      const before = await previewOk('statsA', payload);
      await c.mkRevision({ ...b.skus[0], revNo: 2 }, b, 6, 6);

      const res = await c.save('statsA', { ...payload, checkHash: before.checkHash });

      expect(res.status).toBe(409);
      expect(messageOf(res)).toMatch(/Số liệu vừa thay đổi/);
      expect(await c.plansOf(b)).toHaveLength(0);
      const after = await previewOk('statsA', payload);
      expect(after.checkHash).not.toBe(before.checkHash);
      expect(after.blocks.map((x) => x.code)).toContain('SEGMENT_SHORT');
    });

    it('AC24: KHSX trả lại kèm lý do: người nhập nhận tin, thấy lý do ở danh sách đã nhập', async () => {
      const b = await c.mkBatch();
      const saved = await c.importOk(c.payloadFor(b, exactFiles(10)));

      const res = await c
        .http('khsx', 'post', `/cutting-batch-solves/${saved.id}/return`)
        .send({ reason: 'Sai xưởng, nhập lại' });

      expect(res.status).toBe(204);
      expect((await history()).find((r) => r.id === saved.id)).toMatchObject({
        status: 'RETURNED',
        returnReason: 'Sai xưởng, nhập lại',
      });
      await eventually(async () => {
        const [notice] = await c.notices('CUTTING_DRAFT_RETURNED', saved.id);
        expect(notice.message).toContain('Sai xưởng, nhập lại');
        expect(notice.recipients.map((r) => r.userId)).toContain(c.users.statsA);
      });
    });

    it('DELETE: người khác 403, người nhập xoá được; bảng đã lên lệnh thì 409', async () => {
      const b = await c.mkBatch();
      const payload = c.payloadFor(b, exactFiles(10));
      const saved = await c.importOk(payload);
      for (const who of ['statsB', 'keeper', 'khsx', 'qlsx'] as const) {
        const res = await c.http(who, 'delete', `/cutting-imports/${saved.id}`);
        expect([who, res.status]).toEqual([who, 403]);
      }
      expect((await c.planOf(saved.id)).status).toBe(CuttingProposalStatus.DRAFT);

      const res = await c.http('statsA', 'delete', `/cutting-imports/${saved.id}`);
      expect([200, 204]).toContain(res.status);
      expect((await c.planOf(saved.id)).status).toBe(CuttingProposalStatus.SUPERSEDED);

      const second = await c.importOk(payload);
      await c.createInvoice(b, second.id);
      const attached = await c.http('admin', 'delete', `/cutting-imports/${second.id}`);
      expect(attached.status).toBe(409);
    });

    it('dữ liệu hỏng (thiếu file, không phải JSON, rỗng, quá 4 MB, file không phải lệnh cắt): 400 / 413 câu tiếng Việt, không 500', async () => {
      const b = await c.mkBatch();
      const huge = buildFile('big', [{ name: 'x', rows: [['a'.repeat(5 * 1024 * 1024)]] }]);
      const cases = [
        ['thiếu file', c.http('statsA', 'post', '/cutting-imports/preview')],
        [
          'không phải JSON',
          c
            .http('statsA', 'post', '/cutting-imports/preview')
            .attach('file', Buffer.from('%%%'), 'bang-cat.json'),
        ],
        ['không file nào', c.preview('statsA', c.payloadFor(b, []))],
        ['quá 4 MB', c.preview('statsA', c.payloadFor(b, [huge]))],
      ] as const;
      for (const [label, req] of cases) {
        const res = await req;
        expect([label, [400, 413].includes(res.status)]).toEqual([label, true]);
        expect([label, messageOf(res)]).toEqual([label, expect.stringMatching(/[àáảãạăâđêôơư]/i)]);
      }
      const plan = buildFile(
        'khsx',
        [{ name: 'KẾ HOẠCH', rows: [['Kế hoạch SX'], ['Mã hàng']] }],
        'KE_HOACH.xlsx',
      );
      const bad = await previewOk('statsA', c.payloadFor(b, [plan]));
      expect(bad.canSave).toBe(false);
      expect(bad.blocks[0]).toMatchObject({ code: 'FILE_UNREADABLE' });
      expect(bad.blocks[0].message).toContain('KE_HOACH.xlsx');
    });
  });

  // ===================================================================================
  describe('Nhập lại cho lệnh đã có', () => {
    const openReimports = async () => {
      const res = await c.http('statsA', 'get', '/cutting-imports/options');
      expect(res.status).toBe(200);
      return dataOf<{
        reimports: {
          target: Record<string, string>;
          currentBars: number | null;
        }[];
      }>(res).reimports;
    };
    const cancelSecondSku = async (piId: bigint) => {
      const orderId = (await c.orderIdsOf(piId))[1];
      const req = await c.cancellation.request(
        { id: c.users.khsx, roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] },
        { productionOrderId: orderId.toString(), reason: 'thu huy' },
      );
      await c.cancellation.decide({ id: c.users.boss, roles: [BUSINESS_ROLES.BOSS] }, req.id, {
        approve: true,
      });
    };

    it('AC25 + AC26: huỷ 1 mã của lệnh gộp: không gọi HiGHS, giữ bảng cũ, vào "Cần nhập lại"; nhập lại thì thay bảng, hạ số mua', async () => {
      const b = await c.mkBatch({ skus: 2, qty: 10 });
      const { piId, planId } = await c.approvedInvoice(b);
      expect(await c.bought(b.materialId)).toBe(20);
      expect(await plateBought(b)).toBe(20);

      await cancelSecondSku(piId);

      expect(solve).not.toHaveBeenCalled();
      expect((await c.planOf(planId)).status).toBe(CuttingProposalStatus.APPROVED);
      expect(await c.plansOf(b)).toHaveLength(1);
      expect(await c.markOf(piId)).not.toBeNull();
      await eventually(async () => expect(await plateBought(b)).toBe(10));
      expect(await c.bought(b.materialId)).toBe(20);
      const open = await openReimports();
      expect(open).toContainEqual(
        expect.objectContaining({
          target: { productionInvoiceId: piId.toString() },
          currentBars: 20,
        }),
      );
      const status = await c.http('statsA', 'get', '/cutting-imports/status');
      expect(dataOf<{ reimportCount: number }>(status).reimportCount).toBeGreaterThanOrEqual(1);
      await eventually(async () => {
        const [notice] = await c.notices('CUT_REIMPORT_NEEDED', piId);
        expect(notice.recipients.map((r) => r.userId)).toContain(c.users.statsA);
      });

      const saved = await c.importOk(
        c.payloadFor(b, exactFiles(10), { target: { productionInvoiceId: piId.toString() } }),
      );

      expect(saved.status).toBe('ORDERED');
      expect(await c.planOf(saved.id)).toMatchObject({
        status: CuttingProposalStatus.APPROVED,
        source: 'IMPORT',
        productionInvoiceId: piId,
        totalBarsAll: 10,
      });
      expect((await c.planOf(planId)).status).toBe(CuttingProposalStatus.SUPERSEDED);
      expect(await c.bought(b.materialId)).toBe(10);
      expect(await c.markOf(piId)).toBeNull();
      expect((await openReimports()).map((r) => r.target)).not.toContainEqual({
        productionInvoiceId: piId.toString(),
      });
      await eventually(async () => {
        const list = await c.notices('CUT_REIMPORT_NEEDED', piId);
        const pending = list.flatMap((n) => n.recipients).filter((r) => r.resolvedAt === null);
        expect(pending).toHaveLength(0);
      });
      expect(solve).not.toHaveBeenCalled();
    });

    it('lệnh đơn không còn phương án neo cả lệnh: neo theo lệnh sản xuất, nhập xong duyệt luôn và đóng dấu', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const piId = await c.orphanInvoice(b, false);
      const [orderId] = await c.orderIdsOf(piId);
      await c.reimport.mark(piId, 'Thử nhập lại');
      expect((await openReimports()).map((r) => r.target)).toContainEqual({
        productionOrderId: orderId.toString(),
      });

      const saved = await c.importOk(
        c.payloadFor(b, exactFiles(10), { target: { productionOrderId: orderId.toString() } }),
      );

      expect(await c.planOf(saved.id)).toMatchObject({
        status: CuttingProposalStatus.APPROVED,
        productionOrderId: orderId,
      });
      expect(await c.bought(b.materialId)).toBe(10);
      expect(await c.markOf(piId)).toBeNull();
    });

    it('AC31: lệnh chưa có bảng nào được duyệt, bảng nhập hao cao: dùng luôn, không cờ vượt ngưỡng', async () => {
      const b = await c.mkBatch({ skus: 2, qty: 10 });
      const piId = await c.orphanInvoice(b, true);
      await c.reimport.mark(piId, 'Thử nhập lại');

      const saved = await c.importOk(
        c.payloadFor(b, exactFiles(20, 72), { target: { productionInvoiceId: piId.toString() } }),
      );

      expect(saved.status).toBe('ORDERED');
      expect(await c.planOf(saved.id)).toMatchObject({
        status: CuttingProposalStatus.APPROVED,
        hasOverThreshold: false,
      });
      expect(await c.bought(b.materialId)).toBe(20);
      expect(await c.markOf(piId)).toBeNull();
    });

    /** Bảng 12 cây hao 1,2% (lệnh 10 bộ). */
    const twelveBars = () =>
      cutFiles(
        cutSheet([
          { a: 5, b: 6, bars: 10, offcut: 72 },
          { a: 5, b: 6, bars: 2, offcut: 72 },
        ]),
      );
    const retry = (piId: bigint, b: Batch) =>
      c.http(
        'admin',
        'post',
        `/production-invoices/${piId}/items/${b.itemIds[0]}/retry-production-order`,
      );
    /** Lưu bảng nhập lại mà bước duyệt lỗi hệ thống; trả id bảng đã lưu. */
    const saveButFail = async (b: Batch, payload: Parameters<CutImportCtx['preview']>[1]) => {
      const { checkHash } = await previewOk('statsA', payload);
      const spy = jest
        .spyOn(c.cutting, 'approve')
        .mockRejectedValueOnce(new Error('giả lập lỗi duyệt'));
      try {
        const res = await c.save('statsA', { ...payload, checkHash });
        expect([res.status, messageOf(res)]).toEqual([
          409,
          expect.stringContaining('Đã lưu bảng cắt nhưng chưa duyệt được do lỗi hệ thống'),
        ]);
      } finally {
        spy.mockRestore();
      }
      const drafts = (await c.plansOf(b)).filter((p) => p.status === CuttingProposalStatus.DRAFT);
      expect(drafts).toHaveLength(1);
      return drafts[0].id.toString();
    };
    /** Lệnh đã duyệt 10 cây, bảng nhập lại 12 cây đã lưu mà chưa duyệt được. */
    const notApplied = async () => {
      const b = await c.mkBatch({ qty: 10 });
      const { piId, planId } = await c.approvedInvoice(b);
      await c.reimport.mark(piId, 'Định mức đổi');
      const savedId = await saveButFail(
        b,
        c.payloadFor(b, twelveBars(), { target: { productionInvoiceId: piId.toString() } }),
      );
      return { b, piId, planId, savedId };
    };
    const reimportCount = async () => {
      const res = await c.http('statsA', 'get', '/cutting-imports/status');
      expect(res.status).toBe(200);
      return dataOf<Status>(res).reimportCount;
    };
    /** Bỏ dấu các ca trước để lại ở xưởng A, cho số đếm chính xác. */
    const clearMarks = () =>
      c.prisma.productionInvoice.updateMany({
        where: { items: { some: { workshopId: c.wa.id } } },
        data: { cutReimportAt: null, cutReimportReason: null },
      });

    it('AC30 + B1: lệnh đã duyệt nhập lại bảng hao cao: thay ngay, bảng cũ SUPERSEDED, giữ chỗ và dòng mua theo bảng mới, dấu mất', async () => {
      const b = await c.mkBatch({ qty: 10 });
      await c.opening({
        materialId: b.materialId,
        qty: 4,
        stockLengthMm: 6000,
        warehouseId: c.wa.phoiWhId,
      });
      const { piId, planId } = await c.approvedInvoice(b);
      expect(await c.bought(b.materialId)).toBe(6);
      await c.reimport.mark(piId, 'Định mức đổi');

      const saved = await c.importOk(
        c.payloadFor(b, twelveBars(), { target: { productionInvoiceId: piId.toString() } }),
      );

      expect(saved.status).toBe('ORDERED');
      expect(await c.planOf(saved.id)).toMatchObject({
        status: CuttingProposalStatus.APPROVED,
        hasOverThreshold: false,
        totalBarsAll: 12,
      });
      expect((await c.planOf(planId)).status).toBe(CuttingProposalStatus.SUPERSEDED);
      const approved = (await c.plansOf(b)).filter(
        (p) => p.status === CuttingProposalStatus.APPROVED,
      );
      expect(approved.map((p) => p.id.toString())).toEqual([saved.id]);
      expect(await c.holds(b.materialId)).toEqual([{ qty: 4, length: 6000 }]);
      expect(await c.bought(b.materialId)).toBe(8);
      expect(await c.markOf(piId)).toBeNull();
      expect((await history()).find((r) => r.id === saved.id)).toMatchObject({
        status: 'ORDERED',
      });
      const pi = await c.http('khsx', 'get', `/production-invoices/${piId}`);
      expect(dataOf(pi)).toMatchObject({
        cutReimport: null,
        cuttingPlan: { proposalId: saved.id, totalBars: 12, source: 'IMPORT' },
      });
      expect(solve).not.toHaveBeenCalled();
    });

    it('NOT_APPLIED: bước duyệt lỗi thì bảng "Chưa dùng được", giữ bảng cũ và dấu; Admin "Tạo lại" thì duyệt, dấu mất', async () => {
      const x = await notApplied();
      expect((await history()).find((r) => r.id === x.savedId)).toMatchObject({
        status: 'NOT_APPLIED',
      });
      expect((await c.planOf(x.planId)).status).toBe(CuttingProposalStatus.APPROVED);
      expect(await c.bought(x.b.materialId)).toBe(10);
      expect(await c.markOf(x.piId)).not.toBeNull();
      for (const who of ['keeper', 'worker', 'qlsx'] as const) {
        const res = await c.http(who, 'get', `/cutting-imports/${x.savedId}`);
        expect([who, res.status]).toEqual([who, 403]);
      }

      const res = await retry(x.piId, x.b);

      expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([expect.toBeOk(), '']);
      expect((await c.planOf(x.savedId)).status).toBe(CuttingProposalStatus.APPROVED);
      expect((await c.planOf(x.planId)).status).toBe(CuttingProposalStatus.SUPERSEDED);
      expect(await c.bought(x.b.materialId)).toBe(12);
      expect(await c.markOf(x.piId)).toBeNull();
      expect((await history()).find((r) => r.id === x.savedId)).toMatchObject({
        status: 'ORDERED',
      });
      expect(solve).not.toHaveBeenCalled();
    });

    it('đua: 2 lượt nhập lại cùng lệnh chạy song song: không 500, đúng 1 bảng đang dùng, số mua không nhân đôi', async () => {
      const b = await c.mkBatch({ skus: 2, qty: 10 });
      const piId = await c.orphanInvoice(b, true);
      await c.reimport.mark(piId, 'Thử nhập lại');
      const payload = c.payloadFor(b, exactFiles(20), {
        target: { productionInvoiceId: piId.toString() },
      });
      const { checkHash } = await previewOk('statsA', payload);

      const results = await Promise.all(
        (['statsA', 'admin'] as const).map((who) => c.save(who, { ...payload, checkHash })),
      );

      expect(results.filter((r) => r.status >= 500).map(messageOf)).toEqual([]);
      expect(results.some((r) => r.status < 300)).toBe(true);
      const plans = await c.plansOf(b);
      expect(plans.filter((p) => p.status === CuttingProposalStatus.APPROVED)).toHaveLength(1);
      expect(await c.bought(b.materialId)).toBe(20);
      expect(await c.markOf(piId)).toBeNull();
    });

    it('lệnh đã xuất sắt: nhập lại 409 "giữ bảng cắt cũ", xoá dấu, đóng tin', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const { piId, planId } = await c.approvedInvoice(b);
      await c.reimport.mark(piId, 'Định mức đổi');
      const payload = c.payloadFor(b, exactFiles(10), {
        target: { productionInvoiceId: piId.toString() },
      });
      const { checkHash } = await previewOk('statsA', payload);
      await c.w.newIssue(piId, b.materialId);

      const res = await c.save('statsA', { ...payload, checkHash });

      expect(res.status).toBe(409);
      expect(messageOf(res)).toMatch(/đã xuất sắt/);
      expect((await c.planOf(planId)).status).toBe(CuttingProposalStatus.APPROVED);
      expect(await c.plansOf(b)).toHaveLength(1);
      expect(await c.markOf(piId)).toBeNull();
      await eventually(async () => {
        const list = await c.notices('CUT_REIMPORT_NEEDED', piId);
        const pending = list.flatMap((n) => n.recipients).filter((r) => r.resolvedAt === null);
        expect(pending).toHaveLength(0);
      });
    });

    // ---------- Bảng nhập lại bị bỏ không được che bảng đang dùng ----------
    it('bảng nhập lại "Chưa dùng được" bị người nhập xoá: findOne / findAll vẫn hiện bảng đang dùng, dấu còn', async () => {
      const x = await notApplied();
      expect((await history()).find((r) => r.id === x.savedId)).toMatchObject({
        status: 'NOT_APPLIED',
        canDelete: true,
      });

      const res = await c.http('statsA', 'delete', `/cutting-imports/${x.savedId}`);

      expect([200, 204]).toContain(res.status);
      expect((await c.planOf(x.savedId)).status).toBe(CuttingProposalStatus.SUPERSEDED);
      const one = await c.invoices.findOne(x.piId.toString());
      const { code } = await c.prisma.productionInvoice.findUniqueOrThrow({
        where: { id: x.piId },
        select: { code: true },
      });
      const query = Object.assign(new PaginationQueryDto(), { search: code });
      const listed = (await c.invoices.findAll(query)).data.find((p) => p.id === x.piId.toString());
      for (const dto of [one, listed]) {
        expect(dto?.cuttingPlan).toMatchObject({
          proposalId: x.planId.toString(),
          status: CuttingProposalStatus.APPROVED,
        });
        expect(dto?.items.map((i) => i.cuttingProposalStatus)).toEqual([
          CuttingProposalStatus.APPROVED,
        ]);
        expect(dto?.cutReimport).toEqual({
          reason: 'Định mức đổi',
          at: expect.anything() as unknown,
          source: 'IMPORT',
        });
      }
    });

    // ---------- Đua ----------
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** Độ trễ của thao tác chen so với lượt lưu; âm = thao tác chen đi trước. */
    const DELAYS = [-100, 0, 30, 80, 150];
    const staggered = <A, B>(save: () => PromiseLike<A>, other: () => Promise<B>, delay: number) =>
      Promise.all([
        sleep(Math.max(-delay, 0)).then(save),
        sleep(Math.max(delay, 0)).then(other),
      ] as const);

    /** Lệnh gộp 2 mã đã duyệt 20 cây, đang chờ nhập lại; kèm đề nghị huỷ mã thứ 2 chờ Sếp. */
    const cancelRace = async () => {
      const b = await c.mkBatch({ skus: 2, qty: 10 });
      const { piId, planId } = await c.approvedInvoice(b);
      await c.reimport.mark(piId, 'Định mức đổi');
      const payload = c.payloadFor(b, exactFiles(20), {
        target: { productionInvoiceId: piId.toString() },
      });
      const { checkHash } = await previewOk('statsA', payload);
      const orderId = (await c.orderIdsOf(piId))[1];
      const req = await c.cancellation.request(
        { id: c.users.khsx, roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] },
        { productionOrderId: orderId.toString(), reason: 'thu huy' },
      );
      const cancel = () =>
        outcome(
          c.cancellation.decide({ id: c.users.boss, roles: [BUSINESS_ROLES.BOSS] }, req.id, {
            approve: true,
          }),
        );
      const save = () => c.save('statsA', { ...payload, checkHash });
      return { b, piId, planId, save, cancel };
    };

    /** Trạng thái cuối; `bad` = bảng đang dùng còn tính mã đã huỷ mà lệnh không còn dấu cần nhập lại. */
    const afterCancelRace = async (x: Awaited<ReturnType<typeof cancelRace>>) => {
      await sleep(1500);
      const approved = (await c.plansOf(x.b)).filter(
        (p) => p.status === CuttingProposalStatus.APPROVED,
      );
      const bars = approved.map((p) => p.totalBarsAll);
      const marked = (await c.markOf(x.piId)) !== null;
      const bought = await c.bought(x.b.materialId);
      return {
        bars,
        marked,
        bought,
        bad: !marked && (bars.some((n) => n !== 10) || bought !== 10),
      };
    };

    it('đua: nhập lại và Sếp duyệt huỷ 1 mã cùng lúc (5 lần): không 500, còn tính mã huỷ thì phải còn dấu', async () => {
      const runs: object[] = [];
      for (const delay of DELAYS) {
        const x = await cancelRace();
        const [res, cancelled] = await staggered(x.save, x.cancel, delay);
        const end = await afterCancelRace(x);
        runs.push({
          delay,
          save: res.status,
          message: res.status < 300 ? '' : messageOf(res),
          cancel: cancelled.ok ? 'ok' : cancelled.message,
          ...end,
        });
      }
      process.stdout.write(`[dua huy] ${JSON.stringify(runs)}\n`);
      expect(runs).toHaveLength(5);
      expect(runs.filter((r) => (r as { save: number }).save >= 500)).toEqual([]);
      expect(runs.filter((r) => (r as { cancel: string }).cancel !== 'ok')).toEqual([]);
      expect(runs.filter((r) => (r as { bad: boolean }).bad)).toEqual([]);
    });

    /** Chạy `during` chen vào đúng một điểm của lượt lưu; chờ tối đa 8 giây để không treo nếu bị khoá. */
    const inject = async <T>(during: () => Promise<T>): Promise<() => Promise<T>> => {
      const running = during();
      await Promise.race([running, sleep(8000)]);
      return () => running;
    };

    it('chen: huỷ 1 mã commit NGAY TRƯỚC bước duyệt của lượt nhập lại: không được mất dấu khi bảng còn tính mã huỷ', async () => {
      const x = await cancelRace();
      let cancelled: (() => Promise<{ ok: boolean; message: string }>) | undefined;
      const original = c.cutting.approve.bind(c.cutting);
      const spy = jest.spyOn(c.cutting, 'approve').mockImplementationOnce(async (...args) => {
        cancelled = await inject(x.cancel);
        return original(...args);
      });
      try {
        const res = await x.save();
        expect(await cancelled?.()).toEqual({ ok: true, message: '' });
        expect(res.status).toBeLessThan(500);
        const end = await afterCancelRace(x);
        process.stdout.write(`[chen Cancel] ${res.status} ${JSON.stringify(end)}\n`);
        expect({ save: res.status, ...end }).toMatchObject({ bad: false });
      } finally {
        spy.mockRestore();
      }
    });

    it('chen: huỷ 1 mã commit giữa lúc kiểm và lúc ghi bảng nhập lại: không được mất dấu khi bảng còn tính mã huỷ', async () => {
      const x = await cancelRace();
      let cancelled: (() => Promise<{ ok: boolean; message: string }>) | undefined;
      const contexts = c.app.get(CutImportContextService, { strict: false });
      const original = contexts.build.bind(contexts);
      const spy = jest.spyOn(contexts, 'build').mockImplementation(async (...args) => {
        const built = await original(...args);
        if (args[1] && !cancelled) cancelled = await inject(x.cancel);
        return built;
      });
      try {
        const res = await x.save();
        expect(await cancelled?.()).toEqual({ ok: true, message: '' });
        expect(res.status).toBeLessThan(500);
        const end = await afterCancelRace(x);
        process.stdout.write(`[chen Cancel] ${res.status} ${JSON.stringify(end)}\n`);
        expect({ save: res.status, ...end }).toMatchObject({ bad: false });
      } finally {
        spy.mockRestore();
      }
    });

    /** Lệnh đã duyệt 10 cây (kho có 20 cây thật), đang chờ nhập lại; thủ kho sắp xuất 4 cây. */
    const issueRace = async () => {
      const b = await c.mkBatch({ qty: 10 });
      await c.opening({
        materialId: b.materialId,
        qty: 20,
        stockLengthMm: 6000,
        warehouseId: c.wa.phoiWhId,
      });
      const { piId, planId } = await c.approvedInvoice(b);
      await activateFloor(piId);
      await c.reimport.mark(piId, 'Định mức đổi');
      const payload = c.payloadFor(b, exactFiles(10), {
        target: { productionInvoiceId: piId.toString() },
      });
      const { checkHash } = await previewOk('statsA', payload);
      const issues = c.app.get(SteelIssuesService, { strict: false });
      /** Bảng đang dùng ngay sau khi phiếu xuất commit. */
      const seen: { oldAtCommit?: CuttingProposalStatus } = {};
      const original = issues.afterCreate.bind(issues);
      const spy = jest.spyOn(issues, 'afterCreate').mockImplementation(async (...args) => {
        seen.oldAtCommit = (await c.planOf(planId)).status;
        return original(...args);
      });
      const issue = () =>
        outcome(
          issues.create(
            piId.toString(),
            { materialId: b.materialId.toString(), barLengthMm: 6000, barCount: 4 },
            c.users.keeper,
            null,
          ),
        );
      const save = () => c.save('statsA', { ...payload, checkHash });
      return { b, piId, planId, save, issue, seen, restore: () => spy.mockRestore() };
    };

    const afterIssueRace = async (x: Awaited<ReturnType<typeof issueRace>>) => {
      await sleep(1000);
      const issued = (
        await c.prisma.steelIssue.findMany({ where: { productionInvoiceId: x.piId } })
      ).reduce((sum, i) => sum + i.barCount, 0);
      const old = (await c.planOf(x.planId)).status;
      const stock = (
        await c.prisma.stockQuant.findMany({
          where: { materialId: x.b.materialId, warehouseId: c.wa.phoiWhId },
        })
      ).reduce((sum, q) => sum + Number(q.qty), 0);
      /** Còn giữ = hứa trừ phần Phôi đã lấy. */
      const held = (
        await c.prisma.stockReservation.findMany({
          where: { materialId: x.b.materialId, status: 'ACTIVE' },
        })
      ).reduce((sum, r) => sum + Number(r.quantity) - Number(r.consumedQty), 0);
      return {
        issued,
        old,
        oldAtCommit: x.seen.oldAtCommit,
        stock,
        held,
        /** Phiếu lập khi bảng cũ còn đang dùng, sau đó bảng cũ vẫn bị thay. */
        bad:
          issued > 0 &&
          x.seen.oldAtCommit === CuttingProposalStatus.APPROVED &&
          old !== CuttingProposalStatus.APPROVED,
        stockOk: stock === 20 - issued && held === 10 - issued,
      };
    };

    it('đua: nhập lại và thủ kho xuất sắt cùng lúc (5 lần): không 500, không vừa xuất theo bảng cũ vừa thay bảng, tồn + giữ chỗ khớp', async () => {
      const runs: object[] = [];
      for (const delay of DELAYS) {
        const x = await issueRace();
        try {
          const [res, issued] = await staggered(x.save, x.issue, delay);
          runs.push({
            delay,
            save: res.status,
            message: res.status < 300 ? '' : messageOf(res),
            issue: issued.ok ? 'ok' : issued.message,
            ...(await afterIssueRace(x)),
          });
        } finally {
          x.restore();
        }
      }
      process.stdout.write(`[dua xuat sat] ${JSON.stringify(runs)}\n`);
      type Run = { save: number; bad: boolean; stockOk: boolean };
      expect(runs.filter((r) => (r as Run).save >= 500)).toEqual([]);
      // Phiếu xuất hoặc được lập, hoặc bị chặn bằng câu nghiệp vụ; không lỗi hệ thống (khoá chéo).
      const systemErrors = runs.filter((r) =>
        /deadlock|prisma/i.test((r as { issue: string }).issue),
      );
      expect(systemErrors).toEqual([]);
      expect(runs.filter((r) => (r as Run).bad)).toEqual([]);
      expect(runs.filter((r) => !(r as Run).stockOk)).toEqual([]);
    });

    it('chen: thủ kho xuất sắt commit NGAY TRƯỚC bước duyệt của lượt nhập lại: không được thay bảng đã xuất', async () => {
      const x = await issueRace();
      let issued: (() => Promise<{ ok: boolean; message: string }>) | undefined;
      const original = c.cutting.approve.bind(c.cutting);
      const spy = jest.spyOn(c.cutting, 'approve').mockImplementationOnce(async (...args) => {
        issued = await inject(x.issue);
        return original(...args);
      });
      try {
        const res = await x.save();
        const result = await issued?.();
        expect(res.status).toBeLessThan(500);
        const end = await afterIssueRace(x);
        process.stdout.write(`[chen Issue] ${res.status} ${JSON.stringify(end)}\n`);
        expect({ save: res.status, issue: result, ...end }).toMatchObject({
          bad: false,
          stockOk: true,
        });
      } finally {
        spy.mockRestore();
        x.restore();
      }
    });

    // ---------- "Tạo lại" bảng chưa dùng được với xuất sắt ----------
    /** Gỡ theo dõi phiếu xuất sau mỗi ca: theo dõi chồng lên theo dõi cũ sẽ tự gọi chính nó mãi. */
    let restoreSeen: (() => void) | undefined;
    const unwatchIssue = () => {
      restoreSeen?.();
      restoreSeen = undefined;
    };
    afterEach(unwatchIssue);

    /** Lệnh đã duyệt 10 cây (kho 20 cây thật, xưởng đã Bắt đầu), bảng nhập lại 12 cây đã lưu mà chưa duyệt được. */
    const notAppliedWithStock = async () => {
      const b = await c.mkBatch({ qty: 10 });
      await c.opening({
        materialId: b.materialId,
        qty: 20,
        stockLengthMm: 6000,
        warehouseId: c.wa.phoiWhId,
      });
      const { piId, planId } = await c.approvedInvoice(b);
      await activateFloor(piId);
      await c.reimport.mark(piId, 'Định mức đổi');
      const waitingId = await saveButFail(
        b,
        c.payloadFor(b, twelveBars(), { target: { productionInvoiceId: piId.toString() } }),
      );
      const issues = c.app.get(SteelIssuesService, { strict: false });
      /** Bảng đang dùng ngay sau khi phiếu xuất commit. */
      const seen: { oldAtCommit?: CuttingProposalStatus } = {};
      unwatchIssue();
      const original = issues.afterCreate.bind(issues);
      const spy = jest.spyOn(issues, 'afterCreate').mockImplementation(async (...args) => {
        seen.oldAtCommit = (await c.planOf(planId)).status;
        return original(...args);
      });
      restoreSeen = () => spy.mockRestore();
      const issue = () =>
        outcome(
          issues.create(
            piId.toString(),
            { materialId: b.materialId.toString(), barLengthMm: 6000, barCount: 4 },
            c.users.keeper,
            null,
          ),
        );
      const apply = () => retry(piId, b);
      return { b, piId, planId, waitingId, issue, apply, seen };
    };
    type Waiting = Awaited<ReturnType<typeof notAppliedWithStock>>;

    const stateOf = async (x: Waiting) => ({
      old: (await c.planOf(x.planId)).status,
      waiting: (await c.planOf(x.waitingId)).status,
      marked: (await c.markOf(x.piId)) !== null,
      issued: (
        await c.prisma.steelIssue.findMany({ where: { productionInvoiceId: x.piId } })
      ).reduce((sum, i) => sum + i.barCount, 0),
      held: (
        await c.prisma.stockReservation.findMany({
          where: { materialId: x.b.materialId, status: 'ACTIVE' },
        })
      ).reduce((sum, r) => sum + Number(r.quantity) - Number(r.consumedQty), 0),
    });
    /** Xuất trước: giữ bảng cũ (10 giữ - 4 đã xuất). Đổi bảng trước: giữ theo bảng mới (12 - 4). */
    const ISSUE_WON = {
      old: CuttingProposalStatus.APPROVED,
      waiting: CuttingProposalStatus.SUPERSEDED,
      marked: false,
      issued: 4,
      held: 6,
    };
    const APPLY_WON = {
      old: CuttingProposalStatus.SUPERSEDED,
      waiting: CuttingProposalStatus.APPROVED,
      marked: false,
      issued: 4,
      held: 8,
    };
    /** Bảng đổi giữa lúc thủ kho đang lập phiếu: phiếu bị từ chối, chưa lấy cây nào (giữ đủ 12 của bảng mới). */
    const APPLY_WON_ISSUE_REJECTED = { ...APPLY_WON, issued: 0, held: 12 };

    it('"Tạo lại" sau khi thủ kho đã xuất: giữ bảng cắt cũ, bảng chưa dùng được bị bỏ, dấu mất', async () => {
      const x = await notAppliedWithStock();
      expect(await x.issue()).toEqual({ ok: true, message: '' });

      const res = await x.apply();

      expect(res.status).toBeLessThan(500);
      expect(await stateOf(x)).toEqual(ISSUE_WON);
    });

    it('"Tạo lại" xong rồi mới xuất: xuất theo bảng mới', async () => {
      const x = await notAppliedWithStock();
      expect((await x.apply()).status).toEqual(expect.toBeOk());

      expect(await x.issue()).toEqual({ ok: true, message: '' });

      expect(await stateOf(x)).toEqual(APPLY_WON);
    });

    it('đua: "Tạo lại" và thủ kho xuất sắt cùng lúc (5 lần): không lỗi hệ thống, không thay bảng đã xuất, giữ chỗ khớp', async () => {
      const runs: { delay: number; status: number; message: string; issue: string }[] = [];
      const wrong: object[] = [];
      for (const delay of DELAYS) {
        const x = await notAppliedWithStock();
        const [res, issued] = await staggered(x.apply, x.issue, delay);
        const run = {
          delay,
          status: res.status,
          message: res.status < 300 ? '' : messageOf(res),
          issue: issued.message,
        };
        runs.push(run);
        const state = await stateOf(x);
        const replaced = state.old !== CuttingProposalStatus.APPROVED;
        const bad = replaced && x.seen.oldAtCommit === CuttingProposalStatus.APPROVED;
        const rejected = replaced && issued.message.includes('vừa đổi trong lúc xuất');
        const appliedState = rejected ? APPLY_WON_ISSUE_REJECTED : APPLY_WON;
        const expected = replaced ? appliedState : ISSUE_WON;
        if (issued.ok === rejected || bad || JSON.stringify(state) !== JSON.stringify(expected)) {
          wrong.push({ ...run, oldAtCommit: x.seen.oldAtCommit, ...state });
        }
      }
      process.stdout.write(`[dua tao lai] ${JSON.stringify(runs)}\n`);
      expect(runs.filter((r) => r.status >= 500 || /deadlock|40P01|prisma/i.test(r.issue))).toEqual(
        [],
      );
      expect(wrong).toEqual([]);
    });

    it('chen: thủ kho xuất xong NGAY TRƯỚC bước duyệt của "Tạo lại": 409 đã xuất sắt, giữ bảng cũ, bảng kia bị bỏ, dấu mất', async () => {
      const x = await notAppliedWithStock();
      let issued: (() => Promise<{ ok: boolean; message: string }>) | undefined;
      const original = c.cutting.approve.bind(c.cutting);
      const spy = jest.spyOn(c.cutting, 'approve').mockImplementationOnce(async (...args) => {
        issued = await inject(x.issue);
        return original(...args);
      });
      try {
        const res = await x.apply();
        expect(await issued?.()).toEqual({ ok: true, message: '' });
        expect([res.status, messageOf(res)]).toEqual([409, expect.stringContaining('đã xuất sắt')]);
        expect(await stateOf(x)).toEqual(ISSUE_WON);
      } finally {
        spy.mockRestore();
      }
    });

    // ---------- "Nạp lại định mức" với lượt lưu ----------
    /** Lệnh có lệnh sản xuất, có dấu, chưa có bảng nào được duyệt; kho có sẵn 4 cây. */
    const markedOrphan = async () => {
      const b = await c.mkBatch({ qty: 10 });
      await c.opening({
        materialId: b.materialId,
        qty: 4,
        stockLengthMm: 6000,
        warehouseId: c.wa.phoiWhId,
      });
      const piId = await c.orphanInvoice(b, false);
      const [orderId] = await c.orderIdsOf(piId);
      await c.reimport.mark(piId, 'Thử nhập lại');
      const payload = c.payloadFor(b, exactFiles(10), {
        target: { productionOrderId: orderId.toString() },
      });
      const { checkHash } = await previewOk('statsA', payload);
      const key = randomUUID();
      const save = () => c.save('statsA', { ...payload, checkHash }, key);
      const resync = async () => {
        await c.mkRevision({ ...b.skus[0], revNo: 2 }, b, 6, 6);
        await c.orders.resyncBom(orderId.toString(), { reason: 'thu nap lai' }, c.users.admin);
      };
      return { b, piId, save, resync };
    };

    it('nạp lại định mức chen giữa lúc ghi bảng và lúc duyệt: lưu 409, bảng bị bỏ, dấu còn, không giữ / mua sắt', async () => {
      const x = await markedOrphan();
      const original = c.cutting.approve.bind(c.cutting);
      const spy = jest.spyOn(c.cutting, 'approve').mockImplementationOnce(async (...args) => {
        await x.resync();
        return original(...args);
      });
      try {
        const res = await x.save();

        expect([res.status, messageOf(res)]).toEqual([409, expect.stringContaining('đã bị bỏ')]);
        expect((await c.plansOf(x.b)).map((p) => p.status)).toEqual([
          CuttingProposalStatus.SUPERSEDED,
        ]);
        expect(await c.markOf(x.piId)).not.toBeNull();
        expect(await c.holds(x.b.materialId)).toEqual([]);
        expect(await c.bought(x.b.materialId)).toBe(0);
        // Gửi lại cùng mã không được trả về bảng đã bỏ.
        expect((await x.save()).status).toBe(409);
      } finally {
        spy.mockRestore();
      }
    });

    it('nạp lại định mức xong trước: lưu với checkHash cũ bị 409, không ghi bảng', async () => {
      const x = await markedOrphan();
      await x.resync();

      const res = await x.save();

      expect([res.status, messageOf(res)]).toEqual([409, 'Số liệu vừa thay đổi, xem lại rồi lưu']);
      expect(await c.plansOf(x.b)).toHaveLength(0);
      expect(await c.markOf(x.piId)).not.toBeNull();
      expect(await c.holds(x.b.materialId)).toEqual([]);
      expect(await c.bought(x.b.materialId)).toBe(0);
    });

    // ---------- Lệnh xong / đã xuất sắt trong lúc bảng "Chưa dùng được" ----------
    it('Kết thúc hết mã hàng lúc bảng nhập lại chưa dùng được: "Tạo lại" 409, không giữ chỗ / mua thêm, bảng bị bỏ, dấu mất', async () => {
      const x = await notAppliedWithStock();
      const orders = c.app.get(ProductionOrdersService, { strict: false });
      for (const id of await c.orderIdsOf(x.piId)) {
        await orders.finishFloor(id.toString(), c.users.admin);
      }
      const bought = await c.bought(x.b.materialId);
      expect(await c.holds(x.b.materialId)).toEqual([]);

      const res = await x.apply();

      expect(res.status).toBe(409);
      expect(await c.holds(x.b.materialId)).toEqual([]);
      expect(await c.bought(x.b.materialId)).toBe(bought);
      // Thống kê mở màn nhập thì lệnh đã xong được dọn.
      await reimportCount();
      expect(await stateOf(x)).toEqual({
        old: CuttingProposalStatus.APPROVED,
        waiting: CuttingProposalStatus.SUPERSEDED,
        marked: false,
        issued: 0,
        held: 0,
      });
    });

    it.each([
      ['dấu còn', false],
      ['dấu đã mất', true],
    ])(
      '"Tạo lại" lệnh đã xuất sắt có bảng chưa dùng được (%s): không đánh dấu lại, không có tin CUT_REIMPORT_NEEDED mới',
      async (_label, cleared) => {
        const x = await notAppliedWithStock();
        expect(await x.issue()).toEqual({ ok: true, message: '' });
        if (cleared) {
          await c.prisma.productionInvoice.update({
            where: { id: x.piId },
            data: { cutReimportAt: null, cutReimportReason: null },
          });
        }
        const before = (await c.notices('CUT_REIMPORT_NEEDED', x.piId)).length;
        const mark = jest.spyOn(c.reimport, 'mark');
        try {
          const res = await x.apply();

          expect(res.status).toBeLessThan(500);
          expect(mark).not.toHaveBeenCalled();
          expect(await stateOf(x)).toEqual(ISSUE_WON);
          expect(await c.notices('CUT_REIMPORT_NEEDED', x.piId)).toHaveLength(before);
        } finally {
          mark.mockRestore();
        }
      },
    );

    // ---------- Bước sau huỷ không đánh dấu lại ----------
    it('huỷ 1 mã, bảng mới được lưu + duyệt trước khi bước sau huỷ tới chỗ đánh dấu: không bị đánh dấu lại', async () => {
      const b = await c.mkBatch({ skus: 2, qty: 10 });
      const { piId, planId } = await c.approvedInvoice(b);
      await c.reimport.mark(piId, 'Định mức đổi');
      const orderId = (await c.orderIdsOf(piId))[1];
      const req = await c.cancellation.request(
        { id: c.users.khsx, roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] },
        { productionOrderId: orderId.toString(), reason: 'thu huy' },
      );
      const orders = c.app.get(ProductionOrdersService, { strict: false });
      const original = orders.releaseReservationsIfPiFinished.bind(orders);
      let saved: { id: string; status: string } | undefined;
      const spy = jest
        .spyOn(orders, 'releaseReservationsIfPiFinished')
        .mockImplementationOnce(async (itemId) => {
          saved = await c.importOk(
            c.payloadFor(b, exactFiles(10), { target: { productionInvoiceId: piId.toString() } }),
          );
          return original(itemId);
        });
      const mark = jest.spyOn(c.reimport, 'mark');
      try {
        await c.cancellation.decide({ id: c.users.boss, roles: [BUSINESS_ROLES.BOSS] }, req.id, {
          approve: true,
        });

        expect(saved?.status).toBe('ORDERED');
        expect(mark).not.toHaveBeenCalled();
        expect(await c.markOf(piId)).toBeNull();
        expect(await c.planOf(saved!.id)).toMatchObject({
          status: CuttingProposalStatus.APPROVED,
          totalBarsAll: 10,
        });
        expect((await c.planOf(planId)).status).toBe(CuttingProposalStatus.SUPERSEDED);
        expect(await c.bought(b.materialId)).toBe(10);
      } finally {
        spy.mockRestore();
        mark.mockRestore();
      }
    });

    // ---------- Công tắc gạt về "ERP tự tính" khi lệnh còn dấu ----------
    const pendingNotices = async (piId: bigint) =>
      (await c.notices('CUT_REIMPORT_NEEDED', piId))
        .flatMap((n) => n.recipients)
        .filter((r) => r.resolvedAt === null).length;

    it.each([
      ['SAU lúc đánh dấu', 0, false],
      ['TRƯỚC lúc đánh dấu', -60_000, true],
    ])(
      'công tắc SOLVER, duyệt phương án tính %s: dấu và tin đúng theo mốc',
      async (_label, offset, kept) => {
        const b = await c.mkBatch({ skus: 2, qty: 10 });
        const piId = await c.orphanInvoice(b, true);
        await c.reimport.mark(piId, 'Thử nhập lại');
        await eventually(async () => expect(await pendingNotices(piId)).toBeGreaterThan(0));
        await c.setSources({});
        const markedAt = (await c.markOf(piId))!;
        const draft = await c.prisma.cuttingProposal.create({
          data: {
            productionInvoiceId: piId,
            status: CuttingProposalStatus.DRAFT,
            requestedById: c.users.admin,
            requestedAt: offset ? new Date(markedAt.getTime() + offset) : new Date(),
            completedAt: new Date(),
          },
        });

        await c.cutting.approve(draft.id.toString(), c.users.admin);

        expect((await c.planOf(draft.id)).status).toBe(CuttingProposalStatus.APPROVED);
        expect((await c.markOf(piId)) !== null).toBe(kept);
        if (kept) expect(await pendingNotices(piId)).toBeGreaterThan(0);
        else await eventually(async () => expect(await pendingNotices(piId)).toBe(0));
      },
    );

    it.each([
      ['lệnh gộp (phương án neo cả lệnh)', true],
      ['lệnh cắt riêng từng SKU (phương án neo theo lệnh sản xuất)', false],
    ])(
      'A8: xưởng về "ERP tự tính", %s có bảng duyệt + dấu, Admin "Tạo lại": ERP tính lại, dấu mất, reimportCount về 0',
      async (_label, merged) => {
        await clearMarks();
        const b = await c.mkBatch({ skus: 2, qty: 10 });
        let piId: bigint;
        if (merged) {
          ({ piId } = await c.approvedInvoice(b));
        } else {
          piId = await c.orphanInvoice(b, false);
          await c.reimport.mark(piId, 'Thử nhập lại');
          for (const orderId of await c.orderIdsOf(piId)) {
            await c.importOk(
              c.payloadFor(b, exactFiles(10), {
                target: { productionOrderId: orderId.toString() },
              }),
            );
          }
          expect(await c.markOf(piId)).toBeNull();
        }
        const approvedPlans = async () =>
          (await c.plansOf(b)).filter((p) => p.status === CuttingProposalStatus.APPROVED);
        const old = (await approvedPlans()).map((p) => p.id);
        expect(old).toHaveLength(merged ? 1 : 2);
        await c.reimport.mark(piId, 'Định mức đổi');
        expect(await reimportCount()).toBe(merged ? 1 : 2);

        // Ngưỡng rộng: ca này kiểm đường thay phương án, không kiểm mức hao của bộ giải.
        await c.setSources({});
        await c.setConfig({ solverMaxWastePercentage: 30 });
        solve.mockClear();
        const res = await retry(piId, b);

        expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([expect.toBeOk(), '']);
        await eventually(async () => {
          for (const id of old) {
            expect((await c.planOf(id)).status).toBe(CuttingProposalStatus.SUPERSEDED);
          }
          expect(await c.markOf(piId)).toBeNull();
        }, 30_000);
        expect(solve).toHaveBeenCalled();
        const after = await approvedPlans();
        expect(after.map((p) => p.source)).toEqual(Array(old.length).fill('SOLVER'));
        await c.resetConfig();
        expect(await reimportCount()).toBe(0);
      },
    );
  });

  // ===================================================================================
  describe('Theo từng xưởng', () => {
    const aImportBSolver = () => c.setSources({ [c.codes.a]: 'IMPORT', [c.codes.b]: 'SOLVER' });
    const solveBatch = (body: Record<string, unknown>) =>
      c.http('qlsx', 'post', '/cutting-batch-solve').send(body);
    const solved = async (body: Record<string, unknown>) => {
      const res = await solveBatch(body);
      expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([expect.toBeOk(), '']);
      const id = dataOf<{ id: string }>(res).id;
      await eventually(async () => {
        expect((await c.planOf(id)).status).toBe(CuttingProposalStatus.DRAFT);
      }, 30_000);
      return id;
    };
    const refusedForA = () =>
      expect.stringMatching(new RegExp(`${c.wa.name}.* đang nhập bảng cắt từ tool`)) as unknown;

    it('A1: xưởng A nhập từ tool, xưởng B ERP tính: tính cho A bị 409 không tạo phương án, tính cho B chạy bộ giải; status / options đúng xưởng', async () => {
      await aImportBSolver();
      const b = await c.mkBatch({ qty: 10 });
      const ids = b.itemIds.map(String);

      const refused = await solveBatch({
        productionInvoiceItemIds: ids,
        workshopId: c.wa.id.toString(),
        solverMachine: 'tu_dong',
      });
      expect([refused.status, messageOf(refused)]).toEqual([409, refusedForA()]);
      expect(await c.plansOf(b)).toHaveLength(0);
      expect(solve).not.toHaveBeenCalled();

      const status = await c.http('qlsx', 'get', '/cutting-imports/status');
      const sourceOf = new Map(dataOf<Status>(status).workshops.map((w) => [w.id, w.source]));
      expect([sourceOf.get(c.wa.id.toString()), sourceOf.get(c.wb.id.toString())]).toEqual([
        'IMPORT',
        'SOLVER',
      ]);
      const options = await c.http('admin', 'get', '/cutting-imports/options');
      expect(dataOf<{ workshops: { id: string }[] }>(options).workshops.map((w) => w.id)).toEqual([
        c.wa.id.toString(),
      ]);

      const id = await solved({
        productionInvoiceItemIds: ids,
        workshopId: c.wb.id.toString(),
        solverMachine: 'tu_dong',
      });
      expect(solve).toHaveBeenCalled();
      expect(await c.planOf(id)).toMatchObject({ source: 'SOLVER' });
    });

    it('A2: máy laser không gửi xưởng mà Phú An nhập từ tool: 409 nêu tên Xưởng Phú An, không tạo phương án', async () => {
      await c.setSources({ PHU_AN: 'IMPORT' });
      const b = await c.mkBatch({ qty: 10 });

      const res = await solveBatch({
        productionInvoiceItemIds: b.itemIds.map(String),
        solverMachine: 'laser',
      });

      expect([res.status, messageOf(res)]).toEqual([
        409,
        expect.stringMatching(/Phú An đang nhập bảng cắt từ tool/),
      ]);
      expect(await c.plansOf(b)).toHaveLength(0);
      expect(solve).not.toHaveBeenCalled();
    });

    it('A3: phương án MC Tự động chưa có xưởng: KHSX "Tính lại theo xưởng" nhập từ tool 409, xưởng ERP tính thì được', async () => {
      await aImportBSolver();
      const b = await c.mkBatch({ qty: 10 });
      const id = await solved({
        productionInvoiceItemIds: b.itemIds.map(String),
        solverMachine: 'tu_dong',
      });
      const rework = (workshopId: bigint) =>
        c
          .http('khsx', 'post', `/cutting-batch-solves/${id}/rework-for-workshop`)
          .send({ workshopId: workshopId.toString() });

      const refused = await rework(c.wa.id);
      expect([refused.status, messageOf(refused)]).toEqual([
        409,
        expect.stringMatching(
          new RegExp(
            `${c.wa.name}.* đang nhập bảng cắt từ tool - bấm "Trả lại" để thống kê Phôi nhập cho xưởng này`,
          ),
        ),
      ]);
      expect((await c.planOf(id)).status).toBe(CuttingProposalStatus.DRAFT);

      const ok = await rework(c.wb.id);
      expect([ok.status, ok.status < 300 ? '' : messageOf(ok)]).toEqual([expect.toBeOk(), '']);
      const newId = dataOf<{ id: string }>(ok).id;
      await eventually(async () => {
        expect((await c.planOf(newId)).status).toBe(CuttingProposalStatus.DRAFT);
      }, 30_000);
    });

    it('A6 + A7: nạp lại định mức: lệnh ở xưởng ERP tính được tính lại, không dấu; lệnh ở xưởng nhập từ tool không gọi bộ giải, có dấu + tin', async () => {
      await aImportBSolver();
      const marked = async (workshopId: bigint) => {
        const b = await c.mkBatch({ qty: 10 });
        const piId = await c.orphanInvoice(b, false, true, workshopId);
        const [orderId] = await c.orderIdsOf(piId);
        // Có nháp tính theo định mức cũ thì nạp lại mới phải tính lại.
        await c.prisma.cuttingProposal.create({
          data: {
            productionOrderId: orderId,
            status: CuttingProposalStatus.DRAFT,
            requestedById: c.users.admin,
            completedAt: new Date(),
          },
        });
        await c.mkRevision({ ...b.skus[0], revNo: 2 }, b, 5, 5);
        const resync = () =>
          c.orders.resyncBom(orderId.toString(), { reason: 'thu nap lai' }, c.users.admin);
        return { b, piId, orderId, resync };
      };
      const atB = await marked(c.wb.id);
      const atA = await marked(c.wa.id);

      await atB.resync();

      await eventually(async () => {
        const plans = await c.prisma.cuttingProposal.findMany({
          where: {
            productionOrderId: atB.orderId,
            status: { not: CuttingProposalStatus.SUPERSEDED },
          },
        });
        expect(plans.map((p) => p.source)).toEqual(['SOLVER']);
        expect(plans[0].status).not.toBe(CuttingProposalStatus.CALCULATING);
      }, 30_000);
      expect(solve).toHaveBeenCalled();
      expect(await c.markOf(atB.piId)).toBeNull();
      expect(await c.notices('CUT_REIMPORT_NEEDED', atB.piId)).toHaveLength(0);
      solve.mockClear();

      await atA.resync();

      await eventually(async () => {
        expect(await c.markOf(atA.piId)).not.toBeNull();
        const [notice] = await c.notices('CUT_REIMPORT_NEEDED', atA.piId);
        expect(notice.recipients.map((r) => r.userId)).toContain(c.users.statsA);
      });
      expect(solve).not.toHaveBeenCalled();
    });

    it('SKU còn mang xưởng B của lệnh cũ bị trả lại: vẫn nhập được cho xưởng A, tạo lệnh xong SKU thuộc A', async () => {
      await aImportBSolver();
      const b = await c.mkBatch({ qty: 10 });
      await c.prisma.productionInvoiceItem.update({
        where: { id: b.itemIds[0] },
        data: { workshopId: c.wb.id },
      });

      const saved = await c.importOk(c.payloadFor(b, exactFiles(10)));
      await c.createInvoice(b, saved.id);

      expect(
        await c.prisma.productionInvoiceItem.findUniqueOrThrow({ where: { id: b.itemIds[0] } }),
      ).toMatchObject({ workshopId: c.wa.id });
    });

    it('SKU có bảng nhập chờ tạo lệnh, QLSX tính cùng SKU 4 lần cho xưởng B: bảng nhập vẫn còn chờ', async () => {
      await aImportBSolver();
      const b = await c.mkBatch({ qty: 10 });
      const saved = await c.importOk(c.payloadFor(b, exactFiles(10)));

      for (let i = 0; i < 4; i += 1) {
        await solved({
          productionInvoiceItemIds: b.itemIds.map(String),
          workshopId: c.wb.id.toString(),
          solverMachine: 'tu_dong',
        });
      }

      expect((await c.planOf(saved.id)).status).toBe(CuttingProposalStatus.DRAFT);
      expect((await history()).find((r) => r.id === saved.id)).toMatchObject({
        status: 'WAITING',
      });
      const drafts = (await c.plansOf(b)).filter((p) => p.status === CuttingProposalStatus.DRAFT);
      expect(drafts.filter((p) => p.source === 'SOLVER')).toHaveLength(3);
    });
  });

  // ===================================================================================
  describe('Chỗ trước đây ERP tự gọi HiGHS', () => {
    it('AC27: nạp lại định mức (có nháp bị bỏ): không gọi HiGHS, đánh dấu, dòng mua ngoài sắt ra ngay', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const piId = await c.orphanInvoice(b, false);
      await c.prisma.cuttingProposal.create({
        data: {
          productionInvoiceId: piId,
          status: CuttingProposalStatus.DRAFT,
          requestedById: c.users.statsA,
          completedAt: new Date(),
        },
      });
      await c.mkRevision({ ...b.skus[0], revNo: 2 }, b, 6, 6);
      const [orderId] = await c.orderIdsOf(piId);

      await c.orders.resyncBom(orderId.toString(), { reason: 'thu nap lai' }, c.users.admin);

      await eventually(async () => {
        expect(await plateBought(b)).toBe(10);
        expect(await c.markOf(piId)).not.toBeNull();
      });
      expect(solve).not.toHaveBeenCalled();
    });

    it.each([
      ['lệnh đơn', 1],
      ['lệnh gộp', 2],
    ])(
      'AC27: Sếp duyệt %s không có phương án cắt: không gọi HiGHS, đánh dấu, mua ngoài sắt ra ngay',
      async (_label, skus) => {
        const b = await c.mkBatch({ skus, qty: 10 });
        const piId = await c.orphanInvoice(b, skus > 1, false);

        await c.bossApprove(b, piId);

        await eventually(async () => {
          expect(await plateBought(b)).toBe(10 * skus);
          expect(await c.markOf(piId)).not.toBeNull();
        });
        expect(solve).not.toHaveBeenCalled();
        expect(await c.plansOf(b)).toHaveLength(0);
      },
    );

    it('AC37: lệnh gộp mất phương án, Admin bấm "Tạo lại": không gọi HiGHS, vào "Cần nhập lại", mua ngoài sắt vẫn ra', async () => {
      const b = await c.mkBatch({ skus: 2, qty: 10 });
      const piId = await c.orphanInvoice(b, true);
      await c.prisma.productionInvoice.update({
        where: { id: piId },
        data: { status: ProductionInvoiceStatus.PRODUCING },
      });

      const res = await c.http(
        'admin',
        'post',
        `/production-invoices/${piId}/items/${b.itemIds[0]}/retry-production-order`,
      );

      expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([expect.toBeOk(), '']);
      expect(solve).not.toHaveBeenCalled();
      expect(await c.plansOf(b)).toHaveLength(0);
      expect(await c.markOf(piId)).not.toBeNull();
      expect(await plateBought(b)).toBe(20);
    });

    it('AC38: mọi xưởng nhập từ tool: mọi đường ERP tự tính trả 409 chỉ sang "Nhập bảng cắt", không câu nào bảo "Tính lại"', async () => {
      await c.allImport();
      const b = await c.mkBatch();
      const ids = b.itemIds.map(String);
      const orphan = await c.mkBatch();
      const piId = await c.orphanInvoice(orphan, false);
      const [orderId] = await c.orderIdsOf(piId);
      const merged = await c.mkBatch({ skus: 2 });
      const mergedPi = await c.orphanInvoice(merged, true);
      const ofA = new RegExp(
        `${c.wa.name}.* đang nhập bảng cắt từ tool nên ERP không tự tính cắt - thống kê Phôi nhập ở mục "Nhập bảng cắt"`,
      );
      const ofAll =
        /^Các xưởng đều đang nhập bảng cắt từ tool nên ERP không tự tính cắt - thống kê Phôi nhập ở mục "Nhập bảng cắt"$/;
      const calls = [
        [
          'solve',
          c
            .http('qlsx', 'post', '/cutting-batch-solve')
            .send({ productionInvoiceItemIds: ids, workshopId: c.wa.id.toString() }),
          ofA,
        ],
        [
          'solve MC Tự động chưa có xưởng',
          c
            .http('qlsx', 'post', '/cutting-batch-solve')
            .send({ productionInvoiceItemIds: ids, solverMachine: 'tu_dong' }),
          ofAll,
        ],
        [
          'preview',
          c.http('qlsx', 'post', '/cutting-batch-preview').send({ productionInvoiceItemIds: ids }),
          ofAll,
        ],
        [
          'fix-options',
          c
            .http('qlsx', 'post', '/cutting-batch-fix-options')
            .send({ productionInvoiceItemIds: ids }),
          ofAll,
        ],
        ['suggestions', c.http('qlsx', 'get', '/cutting-batch-suggestions'), ofAll],
        ['candidates', c.http('qlsx', 'get', '/cutting-batch-candidates'), ofAll],
        [
          'tính lại lệnh SX',
          c.http('admin', 'post', `/production-orders/${orderId}/cutting-proposals`),
          ofA,
        ],
        [
          'tính lại lệnh gộp',
          c.http('admin', 'post', `/production-invoices/${mergedPi}/cutting-proposals`),
          ofA,
        ],
      ] as const;
      for (const [label, req, expected] of calls) {
        const res = await req;
        expect([label, res.status]).toEqual([label, 409]);
        expect([label, messageOf(res)]).toEqual([label, expect.stringMatching(expected)]);
      }
      expect(await c.plansOf(b)).toHaveLength(0);
      expect(solve).not.toHaveBeenCalled();
    });

    it('AC38: định mức đổi sau khi lưu: Sếp duyệt / "Tạo lại" chỉ sang nhập lại bảng cắt, đánh dấu lệnh', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const saved = await c.importOk(c.payloadFor(b, exactFiles(10)));
      const piId = await c.createInvoice(b, saved.id);
      await c.sendToBoss(piId);
      await c.mkRevision({ ...b.skus[0], revNo: 2 }, b, 6, 6);

      const approve = await outcome(c.bossApprove(b, piId));
      expect(approve.ok).toBe(false);
      expect(approve.message).toContain('Nhập bảng cắt');
      expect(approve.message).not.toContain('Tính lại');

      // SKU đã duyệt mà chưa có lệnh sản xuất (tạo lệnh lỗi), rồi Admin "Tạo lại".
      await c.prisma.productionInvoiceItem.update({
        where: { id: b.itemIds[0] },
        data: { prodApprovalStatus: 'APPROVED', decidedAt: new Date() },
      });
      const retried = await outcome(
        c.invoices.retryProductionOrder(piId.toString(), b.itemIds[0].toString(), c.users.admin),
      );
      expect(retried.ok).toBe(false);
      expect(retried.message).toContain('Nhập bảng cắt');
      expect(retried.message).not.toContain('Tính lại');
      expect((await c.planOf(saved.id)).status).toBe(CuttingProposalStatus.DRAFT);
      expect(await c.markOf(piId)).not.toBeNull();
      expect(solve).not.toHaveBeenCalled();
    });

    it('AC38: cây lẻ bị lấy mất sau khi lưu: gửi Sếp bị chặn, câu không bảo "Tính lại"', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const odd = {
        materialId: b.materialId,
        qty: 2,
        stockLengthMm: 5850,
        warehouseId: c.wa.phoiWhId,
      };
      await c.opening(odd);
      const files = cutFiles(
        cutSheet([{ a: 5, b: 6, bars: 8 }]),
        cutSheet([{ a: 5, b: 6, bars: 2 }], 5850),
      );
      const saved = await c.importOk(c.payloadFor(b, files));
      const piId = await c.createInvoice(b, saved.id);
      await c.opening({ ...odd, out: true });

      const sent = await outcome(c.sendToBoss(piId));

      expect(sent.ok).toBe(false);
      expect(sent.message).toContain('5850');
      expect(sent.message).not.toContain('Tính lại');
      expect(sent.message).toContain('Nhập bảng cắt');
    });
  });

  // ===================================================================================
  describe('Công tắc "ERP tự tính"', () => {
    it('AC28 + A5: xưởng để "ERP tự tính": match / preview / lưu trả 409 nêu tên xưởng; nút Tính chạy HiGHS, phương án source=SOLVER', async () => {
      const b = await c.mkBatch({ qty: 10 });
      const payload = c.payloadFor(b, exactFiles(10));
      const { checkHash } = await previewOk('statsA', payload);
      await c.setSources({});

      for (const req of [
        c.preview('statsA', payload),
        c.save('statsA', { ...payload, checkHash }),
        c.multipart('statsA', '/cutting-imports/match', { files: payload.files }),
      ]) {
        const res = await req;
        expect([res.status, messageOf(res)]).toEqual([
          409,
          expect.stringMatching(
            new RegExp(
              `${c.wa.name}.* đang để ERP tự tính cắt - bật "Nhập từ tool" cho xưởng này ở Cấu hình hệ thống`,
            ),
          ),
        ]);
      }
      for (const who of ['statsA', 'admin'] as const) {
        const status = await c.http(who, 'get', '/cutting-imports/status');
        expect([who, dataOf<Status>(status).canImport]).toEqual([who, false]);
        expect(dataOf<Status>(status).workshops).toContainEqual(
          expect.objectContaining({ id: c.wa.id.toString(), source: 'SOLVER' }),
        );
        const options = await c.http(who, 'get', '/cutting-imports/options');
        expect(dataOf(options)).toMatchObject({ workshops: [], items: [] });
      }
      expect(await c.plansOf(b)).toHaveLength(0);

      const res = await c.http('qlsx', 'post', '/cutting-batch-solve').send({
        productionInvoiceItemIds: b.itemIds.map(String),
        workshopId: c.wa.id.toString(),
        solverMachine: 'tu_dong',
      });
      expect([res.status, res.status < 300 ? '' : messageOf(res)]).toEqual([expect.toBeOk(), '']);
      const id = dataOf<{ id: string }>(res).id;
      await eventually(async () => {
        expect((await c.planOf(id)).status).toBe(CuttingProposalStatus.DRAFT);
      }, 60_000);
      expect(solve).toHaveBeenCalled();
      expect(await c.planOf(id)).toMatchObject({ source: 'SOLVER', importInfo: null });
    });
  });

  // ===================================================================================
  describe('Nhắc kho Phôi còn cây lẻ', () => {
    const oddStock = (b: Batch, stockLengthMm: number, qty = 5) =>
      c.opening({ materialId: b.materialId, qty, stockLengthMm, warehouseId: c.wa.phoiWhId });
    const leftWarnings = (p: Preview) => p.warnings.filter((w) => w.code === 'STOCK_LEFT');
    const leftText = (p: Preview) =>
      leftWarnings(p)
        .map((w) => w.message)
        .join(' | ');
    const CON_1200 = /5 cây[^|]*1\.200 mm/;

    it('bảng đủ đoạn, không dùng cây lẻ 1.200 đang có: nhắc còn 5 cây 1.200 mm, vẫn lưu được', async () => {
      const b = await c.mkBatch({ qty: 10 });
      await oddStock(b, 1200);
      const payload = c.payloadFor(b, exactFiles(10));

      const seen = await previewOk('statsA', payload);

      expect(seen.blocks).toEqual([]);
      expect(leftText(seen)).toMatch(CON_1200);
      // Lưu ý chung phía trên bảng: không gắn vào loại sắt nào.
      for (const w of leftWarnings(seen)) expect(w).not.toHaveProperty('materialId');
      await c.importOk(payload);
    });

    it('bảng thiếu đoạn vẫn nhắc kho còn cây lẻ 1.200', async () => {
      const b = await c.mkBatch({ qty: 10 });
      await oddStock(b, 1200);

      const seen = await previewOk('statsA', c.payloadFor(b, exactFiles(9)));

      expect(seen.blocks.map((x) => x.code)).toContain('SEGMENT_SHORT');
      expect(leftText(seen)).toMatch(CON_1200);
    });

    it('bảng đã dùng cây 1.200 thì không nhắc cỡ đó, cỡ 900 chưa dùng vẫn nhắc', async () => {
      const b = await c.mkBatch({ qty: 10 });
      await oddStock(b, 1200);
      await oddStock(b, 900, 3);
      const files = cutFiles(
        cutSheet([
          { a: 5, b: 6, bars: 9 },
          { b: 1, bars: 1 },
        ]),
        cutSheet([{ a: 1, b: 1, bars: 5 }], 1200),
      );

      const seen = await previewOk('statsA', c.payloadFor(b, files));

      expect(seen.blocks).toEqual([]);
      expect(leftText(seen)).not.toContain('1.200 mm');
      expect(leftText(seen)).toMatch(/3 cây[^|]*900 mm/);
    });

    it('cây ngắn hơn mọi đoạn cần và cây chuẩn 6.000 còn trong kho thì không nhắc', async () => {
      const b = await c.mkBatch({ qty: 10 });
      await oddStock(b, 400, 4);
      await oddStock(b, 6000, 7);
      const payload = c.payloadFor(b, exactFiles(10));
      expect(leftWarnings(await previewOk('statsA', payload))).toEqual([]);

      // Thêm cỡ dùng được thì chỉ nhắc đúng cỡ đó.
      await oddStock(b, 1200);
      const text = leftText(await previewOk('statsA', payload));
      expect(text).toMatch(CON_1200);
      expect(text).not.toContain('400 mm');
      expect(text).not.toContain('6.000 mm');
    });
  });

  // ===================================================================================
  describe('Nguồn bảng cắt theo xưởng: cấu hình, chờ kiểm lại, huỷ mã', () => {
    const putSources = async (value: unknown) => {
      // PUT bắt buộc có tên công ty: gửi lại đúng tên đang lưu.
      const { companyName } = await c.prisma.systemConfig.findUniqueOrThrow({ where: { id: 1 } });
      return c
        .http('admin', 'put', '/system-config')
        .send({ companyName, cutPlanSourceByWorkshop: value });
    };
    const storedSources = async () =>
      (await c.prisma.systemConfig.findUniqueOrThrow({ where: { id: 1 } })).cutPlanSourceByWorkshop;

    it('PUT system-config nhận { PHU_AN: IMPORT }; giá trị lạ, mã xưởng lạ, không phải object: 400, không ghi', async () => {
      const ok = await putSources({ PHU_AN: 'IMPORT' });
      expect([ok.status, ok.status < 300 ? '' : messageOf(ok)]).toEqual([expect.toBeOk(), '']);
      expect(await storedSources()).toEqual({ PHU_AN: 'IMPORT' });

      for (const [label, value] of [
        ['giá trị lạ', { PHU_AN: 'TOOL' }],
        ['mã xưởng lạ', { XUONG_KHONG_CO: 'IMPORT' }],
        ['chuỗi', 'IMPORT'],
        ['mảng', ['IMPORT']],
        ['số', 1],
        ['null', null],
      ] as const) {
        const res = await putSources(value);
        expect([label, res.status]).toEqual([label, 400]);
        expect([label, messageOf(res)]).toEqual([label, expect.stringMatching(/[À-ỹ]/)]);
        // Bị từ chối đúng vì trường nơi lấy bảng cắt.
        expect([label, messageOf(res)]).toEqual([
          label,
          expect.stringMatching(/cutPlanSourceByWorkshop|bảng cắt|xưởng/i),
        ]);
      }
      expect(await storedSources()).toEqual({ PHU_AN: 'IMPORT' });
    });

    it('lệnh chờ kiểm lại phương án: mỗi dòng có cutSource đúng nguồn hiện tại của xưởng', async () => {
      const waiting = async (workshopId: bigint) => {
        const b = await c.mkBatch({ qty: 10 });
        const piId = await c.orphanInvoice(b, false, true, workshopId);
        await c.prisma.productionInvoice.update({
          where: { id: piId },
          data: { cuttingRecheckRequired: true, cuttingRecheckRequiredAt: new Date() },
        });
        return piId.toString();
      };
      const ofA = await waiting(c.wa.id);
      const ofB = await waiting(c.wb.id);
      const sources = async () => {
        const res = await c.http('khsx', 'get', '/production-invoices/cutting-recheck/pending');
        expect(res.status).toBe(200);
        const rows = dataOf<{ productionInvoiceId: string; cutSource: string }[]>(res);
        return [ofA, ofB].map((id) => rows.find((r) => r.productionInvoiceId === id)?.cutSource);
      };

      await c.setSources({ [c.codes.a]: 'IMPORT', [c.codes.b]: 'SOLVER' });
      expect(await sources()).toEqual(['IMPORT', 'SOLVER']);
      await c.setSources({ [c.codes.b]: 'IMPORT' });
      expect(await sources()).toEqual(['SOLVER', 'IMPORT']);
    });

    it('huỷ 1 mã của lệnh ở xưởng ERP tính khi xưởng khác nhập từ tool: vẫn gọi bộ giải, không đánh dấu cần nhập lại', async () => {
      await c.setSources({ [c.codes.a]: 'IMPORT', [c.codes.b]: 'SOLVER' });
      await c.setConfig({ solverMaxWastePercentage: 30 });
      const b = await c.mkBatch({ skus: 2, qty: 10 });
      const solved = await c.http('qlsx', 'post', '/cutting-batch-solve').send({
        productionInvoiceItemIds: b.itemIds.map(String),
        workshopId: c.wb.id.toString(),
        solverMachine: 'tu_dong',
      });
      expect([solved.status, solved.status < 300 ? '' : messageOf(solved)]).toEqual([
        expect.toBeOk(),
        '',
      ]);
      const planId = dataOf<{ id: string }>(solved).id;
      await eventually(async () => {
        expect((await c.planOf(planId)).status).toBe(CuttingProposalStatus.DRAFT);
      }, 30_000);
      const piId = await c.createInvoice(b, planId);
      await c.sendToBoss(piId);
      await c.bossApprove(b, piId);
      expect((await c.planOf(planId)).status).toBe(CuttingProposalStatus.APPROVED);
      solve.mockClear();

      const orderId = (await c.orderIdsOf(piId))[1];
      const req = await c.cancellation.request(
        { id: c.users.khsx, roles: [BUSINESS_ROLES.PRODUCTION_PLANNER] },
        { productionOrderId: orderId.toString(), reason: 'thu huy' },
      );
      await c.cancellation.decide({ id: c.users.boss, roles: [BUSINESS_ROLES.BOSS] }, req.id, {
        approve: true,
      });

      await eventually(async () => {
        expect(solve).toHaveBeenCalled();
        const live = (await c.plansOf(b)).filter(
          (p) => p.status === CuttingProposalStatus.APPROVED,
        );
        expect(live.map((p) => [p.source, p.id.toString() === planId])).toEqual([
          ['SOLVER', false],
        ]);
      }, 30_000);
      expect(await c.markOf(piId)).toBeNull();
      expect(await c.notices('CUT_REIMPORT_NEEDED', piId)).toHaveLength(0);
    });
  });
});
