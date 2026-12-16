import { randomUUID } from 'crypto';
import request from 'supertest';
import {
  CkdgCtx,
  Lenh,
  MSG,
  bodyText,
  createCkdgCtx,
  dataOf,
  messageOf,
} from './integration/ck-dg-ghi-ten.fixture';
import { ProductionOrderFloorStage } from '../src/generated/prisma/client';

/**
 * Thủ kho thành phẩm nhập thay công nhân chuyền kiểm / đóng gói, GHI TÊN (09/12/2026) - Phần I, qua HTTP thật (AppModule + supertest,
 * DB test chung). Kế hoạch QA: AC1-AC7, AC9-AC21, AC24, AC29. App dựng y `main.ts` (forbidNonWhitelisted + câu lỗi tiếng Việt).
 *
 * Số cố định mỗi SKU "S" (kho TP1, 20 bộ): mảnh M1 Hiện có 10 đã kiểm 2 (còn 8), mảnh M2 Hiện có 10, đã đóng 5 (còn 15).
 * Mỗi ca tự dựng lệnh mới để số không trôi theo ca trước. Kho TP1 bật / tắt bằng prisma (trừ ca AC2, AC3 thử route Admin).
 */
describe('CK / ĐG ghi tên: Phần I - quyền, hợp đồng, kho bật / tắt (e2e, DB test thật)', () => {
  let c: CkdgCtx;
  const prevCloud = process.env.CLOUDINARY_CLOUD_NAME;
  const PHOTO = 'https://res.cloudinary.com/demo/image/upload/dna-erp/loi-ck.jpg';

  beforeAll(async () => {
    process.env.CLOUDINARY_CLOUD_NAME = 'demo';
    c = await createCkdgCtx('f2');
  }, 180_000);

  afterAll(async () => {
    if (prevCloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME;
    else process.env.CLOUDINARY_CLOUD_NAME = prevCloud;
    if (c) await c.cleanup();
  }, 180_000);

  // ---------------------------------------------------------------------------------------------
  const base = (l: Lenh) => `/production-invoices/${l.piId}/items/${l.itemId}`;
  const ckBody = (qty: number, workerId?: string, extra: Record<string, unknown> = {}) => ({
    pieceId: c.pieces.m1.toString(),
    checkedQty: qty,
    ...(workerId ? { workerId } : {}),
    ...extra,
  });
  const pkBody = (qty: number, workerId?: string) => ({
    boxesPacked: qty,
    ...(workerId ? { workerId } : {}),
  });
  const postCk = (who: string, l: Lenh, body: object) =>
    c.call(who, 'post', `${base(l)}/transfer-check`, body);
  const postPk = (who: string, l: Lenh, body: object) =>
    c.call(who, 'post', `${base(l)}/packaging`, body);
  const fgWorkers = (who: string, l: Lenh, kind: string) =>
    c.call(who, 'get', `${base(l)}/fg-workers?kind=${kind}`);
  const recent = (who: string, qs: string) =>
    c.call(who, 'get', `/production-invoices/fg-entry/recent?${qs}`);

  /** SKU "S" của kho `code` (mặc định TP1): đã kiểm 2 M1 + đã đóng 5, dòng cũ không có tên người làm, nhập bởi Admin. */
  const freshS = async (
    opts: { warehouseCode?: string | null; floorStage?: ProductionOrderFloorStage } = {},
  ): Promise<Lenh> => {
    const l = await c.newLenh(opts);
    await c.prisma.transferCheckResult.create({
      data: {
        productionInvoiceItemId: l.itemId,
        pieceId: c.pieces.m1,
        checkedQty: 2,
        checkedById: c.ids.admin,
      },
    });
    await c.prisma.packagingRecord.create({
      data: { productionInvoiceItemId: l.itemId, boxesPacked: 5, packedById: c.ids.admin },
    });
    return l;
  };

  const lastCheck = (l: Lenh) =>
    c.prisma.transferCheckResult.findFirstOrThrow({
      where: { productionInvoiceItemId: l.itemId },
      orderBy: { id: 'desc' },
    });
  const lastPack = (l: Lenh) =>
    c.prisma.packagingRecord.findFirstOrThrow({
      where: { productionInvoiceItemId: l.itemId },
      orderBy: { id: 'desc' },
    });
  const piCodeOf = async (l: Lenh): Promise<string> =>
    (await c.prisma.productionInvoice.findUniqueOrThrow({ where: { id: l.piId } })).code;
  /** Nhật ký đổi công tắc của 1 kho (dòng có dấu WAREHOUSE_STATS_ENTRY_TOGGLE; dòng UPDATE tự động của lớp nhật ký chung không tính). */
  const toggleLogs = async (whId: bigint) =>
    (
      await c.prisma.auditLog.findMany({
        where: { tableName: 'Warehouse', recordId: whId.toString() },
        orderBy: { id: 'desc' },
      })
    ).filter((x) =>
      JSON.stringify([x.oldValue, x.newValue]).includes('WAREHOUSE_STATS_ENTRY_TOGGLE'),
    );
  const ok = (res: request.Response, status: number) =>
    expect({ status: res.status, body: bodyText(res).slice(0, 300) }).toMatchObject({ status });

  // =============================================================================================
  describe('Công tắc kho (AC1, AC2, AC3)', () => {
    it('AC1: kho TẮT, thủ kho nhập CK 3 + ĐG 2 như cũ -> 201, dòng sổ không có tên người làm, người nhập = thủ kho', async () => {
      await c.setWh(c.wh.tp1, false);
      const l = await freshS();
      ok(await postCk('tk1', l, ckBody(3)), 201);
      ok(await postPk('tk1', l, pkBody(2)), 201);
      const ck = await lastCheck(l);
      expect(ck).toMatchObject({ checkedQty: 3, workerId: null, checkedById: c.ids.tk1 });
      const pk = await lastPack(l);
      expect(pk).toMatchObject({ boxesPacked: 2, workerId: null, packedById: c.ids.tk1 });
      expect(await c.counts(l.itemId)).toMatchObject({ checkedQty: 5, packedQty: 7 });
    });

    it('AC2 (đổi 09/12): Admin BẬT TP1 -> 400 "Chuyền kiểm / đóng gói không ghi tên công nhân (chốt 09/12)...", DB không đổi, không thêm nhật ký; TP2 vẫn tắt, thủ kho TP2 nhập không cần công nhân', async () => {
      await c.setWh(c.wh.tp1, false);
      const auditBefore = await c.prisma.auditLog.count({
        where: { tableName: 'Warehouse', recordId: c.wh.tp1.id.toString() },
      });
      const rowBefore = await c.prisma.warehouse.findUniqueOrThrow({ where: { id: c.wh.tp1.id } });
      const res = await c.call('admin', 'patch', `/warehouses/${c.wh.tp1.id}/stats-entry`, {
        enabled: true,
      });
      expect(res.status).toBe(400);
      expect(messageOf(res)).toBe(
        'Chuyền kiểm / đóng gói không ghi tên công nhân (chốt 09/12) - không bật nhập thay theo kho thành phẩm',
      );

      const row = await c.prisma.warehouse.findUniqueOrThrow({ where: { id: c.wh.tp1.id } });
      expect(row.statsEntryEnabled).toBe(false);
      expect(row.statsEntryChangedAt).toEqual(rowBefore.statsEntryChangedAt);
      expect(row.statsEntryChangedById).toBe(rowBefore.statsEntryChangedById);
      expect(
        await c.prisma.auditLog.count({
          where: { tableName: 'Warehouse', recordId: c.wh.tp1.id.toString() },
        }),
      ).toBe(auditBefore);
      const two = await c.call('admin', 'get', `/warehouses/${c.wh.tp2.id}`);
      expect(dataOf<{ statsEntryEnabled: boolean }>(two).statsEntryEnabled).toBe(false);

      const s2 = await freshS({ warehouseCode: c.wh.tp2.code });
      ok(await postCk('tk2', s2, ckBody(1)), 201);
      expect((await lastCheck(s2)).workerId).toBeNull();
    });

    it('AC3: chỉ Admin (QLSX, thủ kho, Giám đốc 403); kho Phôi 400; thân sai 400 tiếng Việt; đặt lại cùng giá trị không thêm nhật ký', async () => {
      for (const who of ['qlsx', 'tk1', 'boss']) {
        const res = await c.call(who, 'patch', `/warehouses/${c.wh.tp1.id}/stats-entry`, {
          enabled: false,
        });
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
      }
      const phoi = await c.call('admin', 'patch', `/warehouses/${c.wh.phoi.id}/stats-entry`, {
        enabled: true,
      });
      expect(phoi.status).toBe(400);
      expect(messageOf(phoi)).toContain('Chỉ kho thành phẩm có công tắc nhập thay công nhân');

      const missing = await c.call('admin', 'patch', `/warehouses/${c.wh.tp1.id}/stats-entry`, {});
      expect(missing.status).toBe(400);
      expect(messageOf(missing)).toMatch(/[À-ỹ]/);
      const extra = await c.call('admin', 'patch', `/warehouses/${c.wh.tp1.id}/stats-entry`, {
        enabled: true,
        la: 1,
      });
      expect(extra.status).toBe(400);
      expect(messageOf(extra)).toContain('Không được gửi');

      // kho lỡ đang bật (đặt bằng prisma): TẮT được + ghi nhật ký; tắt lại lần nữa không thêm nhật ký
      await c.setWh(c.wh.tp1, true);
      const countLogs = () =>
        c.prisma.auditLog.count({
          where: { tableName: 'Warehouse', recordId: c.wh.tp1.id.toString() },
        });
      const logsBefore = (await toggleLogs(c.wh.tp1.id)).length;
      const off = await c.call('admin', 'patch', `/warehouses/${c.wh.tp1.id}/stats-entry`, {
        enabled: false,
      });
      ok(off, 200);
      expect(dataOf<{ statsEntryEnabled: boolean }>(off).statsEntryEnabled).toBe(false);
      const row = await c.prisma.warehouse.findUniqueOrThrow({ where: { id: c.wh.tp1.id } });
      expect(row.statsEntryEnabled).toBe(false);
      expect(row.statsEntryChangedById).toBe(c.ids.admin);
      const logs = await toggleLogs(c.wh.tp1.id);
      expect(logs.length).toBe(logsBefore + 1);
      expect(logs[0].oldValue).toMatchObject({
        action: 'WAREHOUSE_STATS_ENTRY_TOGGLE',
        statsEntryEnabled: true,
      });
      expect(logs[0].newValue).toMatchObject({
        action: 'WAREHOUSE_STATS_ENTRY_TOGGLE',
        statsEntryEnabled: false,
      });

      const before = await countLogs();
      const same = await c.call('admin', 'patch', `/warehouses/${c.wh.tp1.id}/stats-entry`, {
        enabled: false,
      });
      ok(same, 200);
      expect(await countLogs()).toBe(before);
    });
  });

  // =============================================================================================
  describe('Tài khoản công nhân CK / ĐG (AC4, AC5, AC6)', () => {
    const newWorker = (over: Record<string, unknown> = {}) => ({
      username: `ckdg-n${randomUUID().slice(0, 8)}`,
      firstName: 'Tạo',
      lastName: 'Mới',
      stage: 'CHUYEN_KIEM',
      password: `Mk-${randomUUID()}`,
      fgWarehouseCode: c.wh.tp1.code,
      ...over,
    });

    it('AC4: QLSX tạo CK + ĐG gắn kho TP khi quét tắt -> 201, danh sách có mã + tên kho; thiếu kho / kho Phôi / kho ảo -> 400; KCS chuyền kiểm -> 201', async () => {
      for (const stage of ['CHUYEN_KIEM', 'DONG_GOI']) {
        const body = newWorker({ stage });
        const res = await c.call('qlsx', 'post', '/floor/workers', body);
        ok(res, 201);
        const w = dataOf<{ id: string; fgWarehouseCode: string | null; fgWarehouseName: string }>(
          res,
        );
        c.trackUser(w.id);
        expect(w.fgWarehouseCode).toBe(c.wh.tp1.code);
        expect(w.fgWarehouseName).toBe(c.wh.tp1.name);
        const list = dataOf<Array<{ id: string; fgWarehouseCode: string | null }>>(
          await c.call('qlsx', 'get', '/floor/workers'),
        );
        expect(list.find((x) => x.id === w.id)?.fgWarehouseCode).toBe(c.wh.tp1.code);
      }
      const noWh = await c.call('qlsx', 'post', '/floor/workers', {
        ...newWorker(),
        fgWarehouseCode: undefined,
      });
      expect(noWh.status).toBe(400);
      expect(messageOf(noWh)).toContain(MSG.needFgWarehouse);
      for (const code of [c.wh.phoi.code, 'SUPPLIER', 'khong-co-kho']) {
        const res = await c.call(
          'qlsx',
          'post',
          '/floor/workers',
          newWorker({ fgWarehouseCode: code }),
        );
        expect({ code, status: res.status, msg: messageOf(res) }).toMatchObject({
          status: 400,
          msg: MSG.needFgWarehouse,
        });
      }
      const kcs = await c.call(
        'qlsx',
        'post',
        '/floor/workers',
        newWorker({ stage: 'KCS_CHUYEN_KIEM' }),
      );
      // Luật mới (16/12): tổ KCS chuyền kiểm tạo được kể cả khi tắt công tắc, KHÔNG gắn kho thành phẩm (bỏ qua fgWarehouseCode
      // gửi kèm), kho về phoi-son-han như công nhân xưởng.
      ok(kcs, 201);
      const kcsW = dataOf<{ id: string; fgWarehouseCode: string | null }>(kcs);
      c.trackUser(kcsW.id);
      expect(kcsW.fgWarehouseCode).toBeNull();
    });

    it('AC5: đổi kho -> đăng xuất; sang Phôi -> kho về phoi-son-han; chỉ đổi tên giữ kho + phiên; form Admin không ghi đè kho', async () => {
      const mk = async (who: string, scope: string) =>
        c.addUser(who, {
          role: 'FLOOR_WORKER',
          mfg: who.startsWith('dg') ? 'DONG_GOI' : 'CHUYEN_KIEM',
          scope,
          ws: true,
        });
      const eId = await mk('ckE', c.wh.tp1.code);
      const fId = await mk('ckF', c.wh.tp1.code);
      const gId = await mk('ckG', c.wh.tp1.code);

      // đổi kho TP1 -> TP2: phiên cũ bị thu hồi
      const moved = await c.call('qlsx', 'patch', `/floor/workers/${eId}`, {
        fgWarehouseCode: c.wh.tp2.code,
      });
      ok(moved, 200);
      expect(dataOf<{ fgWarehouseCode: string }>(moved).fgWarehouseCode).toBe(c.wh.tp2.code);
      const stale = await request(c.app.getHttpServer() as Parameters<typeof request>[0])
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: c.refreshTokens.ckE });
      expect(stale.status).toBe(401);

      // sang tổ Phôi: kho về phoi-son-han, không còn tên kho TP
      const toPhoi = await c.call('qlsx', 'patch', `/floor/workers/${fId}`, { stage: 'PHOI' });
      ok(toPhoi, 200);
      expect(dataOf<{ fgWarehouseCode: string | null }>(toPhoi).fgWarehouseCode).toBeNull();
      expect((await c.prisma.user.findUniqueOrThrow({ where: { id: fId } })).warehouseScope).toBe(
        'phoi-son-han',
      );

      // chỉ đổi tên: giữ kho + giữ phiên
      const renamed = await c.call('qlsx', 'patch', `/floor/workers/${gId}`, {
        firstName: 'DoiTen',
      });
      ok(renamed, 200);
      expect((await c.prisma.user.findUniqueOrThrow({ where: { id: gId } })).warehouseScope).toBe(
        c.wh.tp1.code,
      );
      const alive = await request(c.app.getHttpServer() as Parameters<typeof request>[0])
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: c.refreshTokens.ckG });
      expect(alive.status).toBe(200);

      // form thuộc tính sản xuất của Admin gửi phoi-son-han: công nhân CK / ĐG giữ kho TP
      const mfg = await c.call('admin', 'patch', `/users/${gId}/mfg-attributes`, {
        mfgRole: 'CHUYEN_KIEM',
        warehouseScope: 'phoi-son-han',
      });
      ok(mfg, 200);
      expect((await c.prisma.user.findUniqueOrThrow({ where: { id: gId } })).warehouseScope).toBe(
        c.wh.tp1.code,
      );

      // thiếu kho khi đổi sang tổ CK / ĐG từ tổ khác -> 400; trường lạ -> 400
      const noWh = await c.call('qlsx', 'patch', `/floor/workers/${fId}`, { stage: 'DONG_GOI' });
      expect(noWh.status).toBe(400);
      expect(messageOf(noWh)).toContain(MSG.needFgWarehouse);
      const lạ = await c.call('qlsx', 'patch', `/floor/workers/${gId}`, { warehouseScope: 'x' });
      expect(lạ.status).toBe(400);
    });

    it('AC5 (T1): sau khi công nhân đổi kho, "Sản lượng của tôi" vẫn thấy dòng đã ghi tên mình', async () => {
      await c.setWh(c.wh.tp1, true);
      const id = await c.addUser('ckH', {
        role: 'FLOOR_WORKER',
        mfg: 'CHUYEN_KIEM',
        scope: c.wh.tp1.code,
        ws: true,
      });
      const l = await freshS();
      ok(await postCk('tk1', l, ckBody(3, id)), 201);
      const moved = await c.call('qlsx', 'patch', `/floor/workers/${id}`, {
        fgWarehouseCode: c.wh.tp2.code,
      });
      ok(moved, 200);
      await c.login('ckH');
      const mine = await c.call('ckH', 'get', '/floor/my-fg-output');
      ok(mine, 200);
      const rows = dataOf<{ rows: Array<{ piCode: string; qty: number }> }>(mine).rows;
      const code = await piCodeOf(l);
      expect(rows.filter((r) => r.piCode === code).map((r) => r.qty)).toEqual([3]);
    });

    it('AC6: công nhân CK / ĐG chỉ xem - 2 route quét báo -> 403 "Công nhân không tự báo nữa" (cờ tắt hay bật), 2 route ghi CK / ĐG của thủ kho -> 403, dữ liệu không đổi', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      const before = await c.counts(l.itemId);
      const noSelf = 'Công nhân không tự báo nữa - thủ kho thành phẩm nhập ở màn kho';
      const prevFlag = process.env.CK_DG_QR_ENABLED;
      try {
        for (const flag of ['false', 'true']) {
          process.env.CK_DG_QR_ENABLED = flag;
          const scanCk = await c.call('ckA', 'post', '/ck-dg/scan/khong-co-tem/transfer-check', {
            itemId: l.itemId.toString(),
            pieceId: c.pieces.m1.toString(),
            passedQty: 1,
            defectQty: 0,
          });
          expect({ flag, status: scanCk.status }).toEqual({ flag, status: 403 });
          expect(messageOf(scanCk)).toContain(noSelf);
          const scanDg = await c.call('dgA', 'post', '/ck-dg/scan/khong-co-tem/packing', {
            itemId: l.itemId.toString(),
            qty: 1,
          });
          expect({ flag, status: scanDg.status }).toEqual({ flag, status: 403 });
          expect(messageOf(scanDg)).toContain(noSelf);
        }
      } finally {
        if (prevFlag === undefined) delete process.env.CK_DG_QR_ENABLED;
        else process.env.CK_DG_QR_ENABLED = prevFlag;
      }
      expect((await postCk('ckA', l, ckBody(1, c.ids.ckA))).status).toBe(403);
      expect((await postPk('dgA', l, pkBody(1, c.ids.dgA))).status).toBe(403);
      expect(await c.counts(l.itemId)).toEqual(before);
    });

    it('AC6 (cờ CK_DG_QR_ENABLED bật): thủ kho thành phẩm vẫn nhập tay chuyền kiểm được (201, ghi người làm + người nhập), vượt Hiện có -> 400; thủ kho kho khác / công nhân -> 403', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      const prevFlag = process.env.CK_DG_QR_ENABLED;
      process.env.CK_DG_QR_ENABLED = 'true';
      try {
        const before = await c.counts(l.itemId);
        const res = await postCk('tk1', l, ckBody(3, c.ids.ckA));
        ok(res, 201);
        const after = await c.counts(l.itemId);
        expect(after.checkedQty).toBe(before.checkedQty + 3);
        const row = await c.prisma.transferCheckResult.findFirstOrThrow({
          where: { productionInvoiceItemId: l.itemId, workerId: c.ids.ckA },
          orderBy: { id: 'desc' },
        });
        expect(row).toMatchObject({ checkedQty: 3, checkedById: c.ids.tk1 });
        // vượt Hiện có: câu của số lượng, không phải câu khoá nhập tay
        const over = await postCk('tk1', l, ckBody(500, c.ids.ckA));
        expect(over.status).toBe(400);
        expect(messageOf(over)).not.toContain('không nhập tay');
        // thiếu người làm ở kho bật ghi tên
        const noWorker = await postCk('tk1', l, ckBody(1));
        expect(noWorker.status).toBe(400);
        expect(messageOf(noWorker)).toContain('Chọn công nhân đã làm');
        // quyền không đổi
        expect((await postCk('tk2', l, ckBody(1, c.ids.ckA))).status).toBe(403);
        expect((await postCk('ckA', l, ckBody(1, c.ids.ckA))).status).toBe(403);
      } finally {
        if (prevFlag === undefined) delete process.env.CK_DG_QR_ENABLED;
        else process.env.CK_DG_QR_ENABLED = prevFlag;
      }
    });
  });

  // =============================================================================================
  describe('Danh sách người làm (AC7, AC10)', () => {
    it('AC7: fg-workers CHUYỀN KIỂM = công nhân CK đúng kho (kể cả chờ mật khẩu / khoá tạm), sắp theo tên; sai tổ / kho / đã khoá không có', async () => {
      await c.setWh(c.wh.tp1, true);
      const pinId = await c.addUser('ckPin', {
        role: 'FLOOR_WORKER',
        mfg: 'CHUYEN_KIEM',
        scope: c.wh.tp1.code,
        ws: true,
        pinPending: true,
      });
      const lockId = await c.addUser('ckLock', {
        role: 'FLOOR_WORKER',
        mfg: 'CHUYEN_KIEM',
        scope: c.wh.tp1.code,
        ws: true,
        noLogin: true,
      });
      await c.prisma.user.update({
        where: { id: lockId },
        data: { lockedUntil: new Date(Date.now() + 3_600_000) },
      });
      const l = await freshS();
      const res = await fgWorkers('tk1', l, 'TRANSFER_CHECK');
      ok(res, 200);
      const d = dataOf<{
        enabled: boolean;
        warehouseCode: string;
        warehouseName: string;
        workers: Array<{ id: string; name: string; username: string; pinPending: boolean }>;
      }>(res);
      expect(d).toMatchObject({
        enabled: true,
        warehouseCode: c.wh.tp1.code,
        warehouseName: c.wh.tp1.name,
      });
      const got = d.workers.map((x) => x.id);
      for (const who of ['ckA', 'ckB', 'ckPin', 'ckLock']) expect(got).toContain(c.ids[who]);
      for (const who of ['ckC', 'ckD', 'dgA', 'p1', 'tk1']) expect(got).not.toContain(c.ids[who]);
      expect(d.workers.find((x) => x.id === pinId)?.pinPending).toBe(true);
      expect(d.workers.find((x) => x.id === c.ids.ckA)?.name).toBe(c.nameOf('ckA'));
      const names = d.workers.map((x) => x.name);
      expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'vi')));

      const bad = await fgWorkers('tk1', l, 'ABC');
      expect(bad.status).toBe(400);
      expect(messageOf(bad)).toContain('Loại không hợp lệ (TRANSFER_CHECK / PACKAGING)');
      const other = await fgWorkers('tk2', l, 'TRANSFER_CHECK');
      expect(other.status).toBe(403);
      expect(messageOf(other)).toContain(MSG.keeperOnly);
    });

    it('AC10: fg-workers ĐÓNG GÓI = công nhân ĐG đúng kho (không có CK, không có kho khác)', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      const res = await fgWorkers('tk1', l, 'PACKAGING');
      ok(res, 200);
      const got = dataOf<{ workers: Array<{ id: string }> }>(res).workers.map((x) => x.id);
      for (const who of ['dgA', 'dgB']) expect(got).toContain(c.ids[who]);
      for (const who of ['ckA', 'dgD', 'dgLech']) expect(got).not.toContain(c.ids[who]);
    });
  });

  // =============================================================================================
  describe('Lưu đúng người làm (AC9, AC10, AC11, AC17)', () => {
    it('AC9: kho bật, thủ kho chọn CK-a, kiểm 3 mảnh M1 -> dòng sổ ghi CK-a + người nhập; "Đã kiểm" 2 -> 5; lần nhập gần đây ghi tên; lỗi vẫn tạo dòng lỗi + tin', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      c.emitSpy.mockClear();
      const res = await postCk(
        'tk1',
        l,
        ckBody(3, c.ids.ckA, { defects: [{ reason: 'Móp méo' }] }),
      );
      ok(res, 201);
      expect(dataOf<{ checkedQty: number }>(res).checkedQty).toBe(5);
      const row = await lastCheck(l);
      expect(row).toMatchObject({ checkedQty: 3, workerId: c.ids.ckA, checkedById: c.ids.tk1 });
      expect(
        await c.prisma.transferCheckDefect.count({ where: { transferCheckResultId: row.id } }),
      ).toBe(1);
      expect(c.emitted().map((x) => x.type)).toContain('TRANSFER_CHECK_DEFECT_FOUND');

      const rec = await recent('tk1', 'kind=TRANSFER_CHECK');
      ok(rec, 200);
      const first = dataOf<
        Array<{
          kind: string;
          qty: number;
          workerId: string | null;
          workerName: string | null;
          enteredById: string;
          enteredByName: string;
          itemId: string;
        }>
      >(rec)[0];
      expect(first).toMatchObject({
        kind: 'TRANSFER_CHECK',
        qty: 3,
        workerId: c.ids.ckA,
        workerName: c.nameOf('ckA'),
        enteredById: c.ids.tk1,
        enteredByName: c.nameOf('tk1'),
        itemId: l.itemId.toString(),
      });
    });

    it('AC10: kho bật, thủ kho chọn DG-a, đóng 4 thùng -> ghi DG-a + người nhập; "Đã đóng gói" 5 -> 9', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      const res = await postPk('tk1', l, pkBody(4, c.ids.dgA));
      ok(res, 201);
      expect(dataOf<{ packedQty: number }>(res).packedQty).toBe(9);
      expect(await lastPack(l)).toMatchObject({
        boxesPacked: 4,
        workerId: c.ids.dgA,
        packedById: c.ids.tk1,
      });
    });

    it('AC11: làm nhóm nhập tách - DG-a 4 + DG-b 2 -> 2 dòng, tổng +6; "Sản lượng của tôi" mỗi người đúng số', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      ok(await postPk('tk1', l, pkBody(4, c.ids.dgA)), 201);
      ok(await postPk('tk1', l, pkBody(2, c.ids.dgB)), 201);
      expect((await c.counts(l.itemId)).packedQty).toBe(11);
      const code = await piCodeOf(l);
      const mine = async (who: string) =>
        dataOf<{ rows: Array<{ piCode: string; kind: string; qty: number }> }>(
          await c.call(who, 'get', '/floor/my-fg-output'),
        ).rows.filter((r) => r.piCode === code);
      expect((await mine('dgA')).map((r) => [r.kind, r.qty])).toEqual([['PACKAGING', 4]]);
      expect((await mine('dgB')).map((r) => [r.kind, r.qty])).toEqual([['PACKAGING', 2]]);
    });

    it('AC17: Admin nhập thay: ĐG chọn DG-b 3 -> ghi DG-b, người nhập Admin; không chọn -> 400 "Chọn công nhân đã làm"', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      ok(await postPk('admin', l, pkBody(3, c.ids.dgB)), 201);
      expect(await lastPack(l)).toMatchObject({ workerId: c.ids.dgB, packedById: c.ids.admin });
      const none = await postPk('admin', l, pkBody(3));
      expect(none.status).toBe(400);
      expect(messageOf(none)).toBe(MSG.chooseWorker);
      expect((await c.counts(l.itemId)).packedQty).toBe(8);
    });
  });

  // =============================================================================================
  describe('Kiểm người làm khi kho bật (AC12, AC13)', () => {
    type Case = {
      name: string;
      ck: () => string | undefined;
      pk: () => string | undefined;
      msg: (kind: 'ck' | 'pk') => string | RegExp;
    };
    const lockedDg = async () =>
      c.ids.dgC ??
      (await c.addUser('dgC', {
        role: 'FLOOR_WORKER',
        mfg: 'DONG_GOI',
        scope: c.wh.tp1.code,
        ws: true,
        inactive: true,
      }));

    it.each(['ck', 'pk'] as const)(
      'AC12 (%s): kho bật - thiếu / sai tổ / sai kho / khoá / không phải công nhân / UUID sai -> 400 đúng câu, sổ không đổi',
      async (kind) => {
        await c.setWh(c.wh.tp1, true);
        await lockedDg();
        const l = await freshS();
        const send = (workerId?: string) =>
          kind === 'ck'
            ? postCk('tk1', l, ckBody(1, workerId))
            : postPk('tk1', l, pkBody(1, workerId));
        const tpName = c.wh.tp1.name;
        const groupLabel = kind === 'ck' ? 'Chuyền kiểm' : 'Đóng gói';
        const rightWho = kind === 'ck' ? 'ckA' : 'dgA';
        const otherGroup = kind === 'ck' ? 'dgA' : 'ckA';
        const otherWh = kind === 'ck' ? 'ckD' : 'dgD';
        const locked = kind === 'ck' ? 'ckC' : 'dgC';
        const cases: Array<[string, string | undefined, string]> = [
          ['(a) thiếu người làm', undefined, MSG.chooseWorker],
          [
            '(b) sai tổ',
            c.ids[otherGroup],
            `${c.nameOf(otherGroup)} không thuộc tổ ${groupLabel} của ${tpName}`,
          ],
          [
            '(b2) công nhân Phôi',
            c.ids.p1,
            `${c.nameOf('p1')} không thuộc tổ ${groupLabel} của ${tpName}`,
          ],
          [
            '(c) sai kho',
            c.ids[otherWh],
            `${c.nameOf(otherWh)} không thuộc tổ ${groupLabel} của ${tpName}`,
          ],
          ['(d) đã khoá', c.ids[locked], `Công nhân ${c.nameOf(locked)} đã bị khoá`],
          ['(e) không phải công nhân', c.ids.tk1, 'Công nhân đã chọn không tồn tại'],
          ['(e2) không tồn tại', randomUUID(), 'Công nhân đã chọn không tồn tại'],
        ];
        const before = await c.counts(l.itemId);
        for (const [label, workerId, message] of cases) {
          const res = await send(workerId);
          expect({ label, status: res.status, msg: messageOf(res) }).toEqual({
            label,
            status: 400,
            msg: message,
          });
        }
        const bad = await send('abc');
        expect(bad.status).toBe(400);
        expect(messageOf(bad)).toContain('UUID');
        expect(messageOf(bad)).not.toMatch(/must be/);
        expect(await c.counts(l.itemId)).toEqual(before);
        // đối chứng: người đúng thì ghi được
        ok(await send(c.ids[rightWho]), 201);
        expect((await c.counts(l.itemId)).checks + (await c.counts(l.itemId)).packs).toBe(
          before.checks + before.packs + 1,
        );
      },
    );
    void (null as unknown as Case);

    it('AC13: số vượt trần giữ nguyên 400 câu cũ; vai sai vẫn 403 trước; lệnh tạm dừng bị chặn như cũ; không ghi dòng nào', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      const before = await c.counts(l.itemId);
      const ckOver = await postCk('tk1', l, ckBody(9, c.ids.ckA));
      expect(ckOver.status).toBe(400);
      expect(messageOf(ckOver)).toContain('Số lượng kiểm (9) vượt quá số hiện có (8)');
      const pkOver = await postPk('tk1', l, pkBody(16, c.ids.dgA));
      expect(pkOver.status).toBe(400);
      expect(messageOf(pkOver)).toContain('Số thùng đóng (16) vượt quá số còn có thể đóng');

      for (const body of [pkBody(1, c.ids.dgA), pkBody(1)]) {
        const res = await postPk('khsx', l, body);
        expect(res.status).toBe(403);
        expect(messageOf(res)).toContain(MSG.keeperOnly);
      }
      const other = await postCk('tk2', l, ckBody(1, c.ids.ckA));
      expect(other.status).toBe(403);

      const paused = await freshS({ floorStage: ProductionOrderFloorStage.PAUSED });
      const pausedBefore = await c.counts(paused.itemId);
      const p1 = await postCk('tk1', paused, ckBody(1, c.ids.ckA));
      const p2 = await postPk('tk1', paused, pkBody(1, c.ids.dgA));
      for (const res of [p1, p2]) {
        expect(res.status).toBe(409);
        expect(messageOf(res)).toContain('Bắt đầu');
      }
      expect(await c.counts(l.itemId)).toEqual(before);
      expect(await c.counts(paused.itemId)).toEqual(pausedBefore);
    });
  });

  // =============================================================================================
  describe('Kho tắt, thủ kho giữ 2 kho, SKU chưa chọn kho (AC14, AC15, AC16)', () => {
    it('AC14: thủ kho giữ 2 kho - kho đang làm TP2 gọi SKU TP1 -> 403; nhập SKU TP2 không cần công nhân; đổi sang TP1 thì xem được danh sách', async () => {
      await c.setWh(c.wh.tp1, true);
      await c.setWh(c.wh.tp2, false);
      const s1 = await freshS();
      const s2 = await freshS({ warehouseCode: c.wh.tp2.code });
      const denied = await fgWorkers('tk12', s1, 'TRANSFER_CHECK');
      expect(denied.status).toBe(403);
      expect(messageOf(denied)).toContain(MSG.keeperOnly);
      ok(await postCk('tk12', s2, ckBody(1)), 201);
      expect((await lastCheck(s2)).workerId).toBeNull();

      const sw = await request(c.app.getHttpServer() as Parameters<typeof request>[0])
        .post('/api/v1/auth/switch-warehouse')
        .set('Authorization', `Bearer ${c.tokens.tk12}`)
        .send({ warehouseCode: c.wh.tp1.code, refreshToken: c.refreshTokens.tk12 });
      ok(sw, 200);
      c.tokens.tk12b = dataOf<{ accessToken: string }>(sw).accessToken;
      const list = await fgWorkers('tk12b', s1, 'TRANSFER_CHECK');
      ok(list, 200);
      const ids = dataOf<{ workers: Array<{ id: string }> }>(list).workers.map((x) => x.id);
      expect(ids).toContain(c.ids.ckA);
      expect(ids).not.toContain(c.ids.ckD);
    });

    it('AC15: kho TẮT + có gửi người làm: kiểm rồi lưu; không gửi -> null; người kho khác -> 400', async () => {
      await c.setWh(c.wh.tp2, false);
      const s2 = await freshS({ warehouseCode: c.wh.tp2.code });
      ok(await postCk('tk2', s2, ckBody(1)), 201);
      expect((await lastCheck(s2)).workerId).toBeNull();
      ok(await postCk('tk2', s2, ckBody(1, c.ids.ckD)), 201);
      expect((await lastCheck(s2)).workerId).toBe(c.ids.ckD);
      ok(await postPk('tk2', s2, pkBody(1, c.ids.dgD)), 201);
      expect((await lastPack(s2)).workerId).toBe(c.ids.dgD);
      const before = await c.counts(s2.itemId);
      const wrong = await postCk('tk2', s2, ckBody(1, c.ids.ckA));
      expect(wrong.status).toBe(400);
      expect(messageOf(wrong)).toContain('không thuộc tổ Chuyền kiểm');
      expect(await c.counts(s2.itemId)).toEqual(before);
    });

    it('AC16: SKU chưa chọn kho - Admin nhập không cần công nhân (như kho tắt); fg-workers Admin = tắt + rỗng; thủ kho 403 "chưa chọn kho thành phẩm"', async () => {
      const s3 = await freshS({ warehouseCode: null });
      ok(await postCk('admin', s3, ckBody(1)), 201);
      expect((await lastCheck(s3)).workerId).toBeNull();
      const res = await fgWorkers('admin', s3, 'TRANSFER_CHECK');
      ok(res, 200);
      expect(dataOf<{ enabled: boolean; workers: unknown[] }>(res)).toMatchObject({
        enabled: false,
        workers: [],
      });
      const keeper = await postCk('tk1', s3, ckBody(1));
      expect(keeper.status).toBe(403);
      expect(messageOf(keeper)).toContain(MSG.noWarehouse);
      expect((await fgWorkers('tk1', s3, 'TRANSFER_CHECK')).status).toBe(403);
    });
  });

  // =============================================================================================
  describe('Lần nhập gần đây (AC18)', () => {
    type Rec = {
      id: string;
      kind: string;
      qty: number;
      itemId: string;
      workerName: string | null;
      warehouseCode: string | null;
    };

    it('AC18: mới nhất trước, limit mặc định 20 / 0 và 51 -> 400; thủ kho chỉ kho mình, giữ 2 kho thấy cả hai, Admin thấy hết; dòng đầu kỳ không có; dòng cũ "chưa rõ người"; KHSX / Giám đốc 403', async () => {
      await c.setWh(c.wh.tp1, true);
      const s1 = await freshS();
      const s2 = await freshS({ warehouseCode: c.wh.tp2.code });
      ok(await postPk('tk1', s1, pkBody(1, c.ids.dgA)), 201);
      ok(await postPk('tk1', s1, pkBody(2, c.ids.dgB)), 201);
      ok(await postPk('tk1', s1, pkBody(3, c.ids.dgA)), 201);
      ok(await postPk('tk2', s2, pkBody(1)), 201);
      await c.prisma.packagingRecord.create({
        data: {
          productionInvoiceItemId: s1.itemId,
          boxesPacked: 4,
          packedById: c.ids.admin,
          isOpening: true,
        },
      });

      const mineRes = await recent('tk1', 'kind=PACKAGING');
      ok(mineRes, 200);
      const mine = dataOf<Rec[]>(mineRes);
      expect(mine.length).toBeLessThanOrEqual(20);
      expect(mine.slice(0, 3).map((r) => r.qty)).toEqual([3, 2, 1]);
      expect(mine.slice(0, 3).map((r) => r.workerName)).toEqual([
        c.nameOf('dgA'),
        c.nameOf('dgB'),
        c.nameOf('dgA'),
      ]);
      expect(mine.every((r) => r.kind === 'PACKAGING' && r.warehouseCode === c.wh.tp1.code)).toBe(
        true,
      );
      expect(mine.some((r) => r.itemId === s2.itemId.toString())).toBe(false);
      // dòng đầu kỳ (4 thùng, sinh sau cùng) không hiện; dòng cũ (5 thùng, không người làm) hiện với tên null
      expect(mine.slice(0, 3).some((r) => r.qty === 4)).toBe(false);
      const old = mine.find((r) => r.itemId === s1.itemId.toString() && r.qty === 5);
      expect(old).toBeDefined();
      expect(old?.workerName).toBeNull();

      const limited = dataOf<Rec[]>(await recent('tk1', 'kind=PACKAGING&limit=2'));
      expect(limited.map((r) => r.qty)).toEqual([3, 2]);
      for (const limit of [0, 51]) {
        const bad = await recent('tk1', `kind=PACKAGING&limit=${limit}`);
        expect({ limit, status: bad.status }).toEqual({ limit, status: 400 });
        expect(messageOf(bad)).toMatch(/[À-ỹ]/);
      }
      expect((await recent('tk1', 'kind=ABC')).status).toBe(400);

      const both = dataOf<Rec[]>(await recent('tk12', 'kind=PACKAGING&limit=50'));
      expect(both.some((r) => r.itemId === s1.itemId.toString())).toBe(true);
      expect(both.some((r) => r.itemId === s2.itemId.toString())).toBe(true);
      const onlyTp2 = dataOf<Rec[]>(await recent('tk2', 'kind=PACKAGING&limit=50'));
      expect(onlyTp2.every((r) => r.warehouseCode === c.wh.tp2.code)).toBe(true);
      const admin = dataOf<Rec[]>(await recent('admin', 'kind=PACKAGING&limit=50'));
      expect(admin.some((r) => r.itemId === s2.itemId.toString())).toBe(true);

      for (const who of ['khsx', 'boss']) {
        const res = await recent(who, 'kind=PACKAGING');
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
        expect(messageOf(res)).toContain('Chỉ thủ kho thành phẩm hoặc Admin xem được');
      }
    });

    it('AC18: chuyền kiểm - dòng ghi qua kiểm mảnh hiện tên mảnh, người làm, người nhập', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      ok(await postCk('tk1', l, ckBody(2, c.ids.ckB)), 201);
      const rec = dataOf<
        Array<{ qty: number; pieceName: string | null; workerName: string | null }>
      >(await recent('tk1', 'kind=TRANSFER_CHECK'));
      expect(rec[0].qty).toBe(2);
      expect(rec[0].workerName).toBe(c.nameOf('ckB'));
      expect(rec[0].pieceName).toContain('M1');
      const old = rec.find((r) => r.workerName === null);
      expect(old?.pieceName).toContain('M1');
    });
  });

  // =============================================================================================
  describe('Sản lượng của tôi (AC19, AC20, AC21)', () => {
    type Mine = {
      rows: Array<{
        kind: string;
        piCode: string;
        qty: number;
        pieceName: string | null;
        enteredByName: string;
      }>;
      totals: Array<{ kind: string; unit: string; qty: number }>;
    };
    const mine = async (who: string, qs = ''): Promise<Mine> => {
      const res = await c.call(who, 'get', `/floor/my-fg-output${qs}`);
      ok(res, 200);
      return dataOf<Mine>(res);
    };
    const total = (m: Mine, kind: string) => m.totals.find((t) => t.kind === kind);

    it('AC19: CK-a thấy 2 lần của mình (3 M1 + 5 M2, nhập bởi thủ kho), tổng +8 mảnh; không thấy lần của CK-b, dòng không có tên; thêm dòng lỗi không đổi tổng', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      const code = await piCodeOf(l);
      const before = await mine('ckA');
      ok(await postCk('tk1', l, ckBody(3, c.ids.ckA)), 201);
      ok(
        await postCk('tk1', l, {
          pieceId: c.pieces.m2.toString(),
          checkedQty: 5,
          workerId: c.ids.ckA,
        }),
        201,
      );
      ok(await postCk('tk1', l, ckBody(1, c.ids.ckB)), 201);
      const after = await mine('ckA');
      const rows = after.rows.filter((r) => r.piCode === code);
      expect(rows.map((r) => r.qty).sort()).toEqual([3, 5]);
      expect(
        rows.every((r) => r.kind === 'TRANSFER_CHECK' && r.enteredByName === c.nameOf('tk1')),
      ).toBe(true);
      expect(rows.map((r) => r.pieceName ?? '').join('|')).toMatch(/M1.*M2|M2.*M1/);
      const delta =
        (total(after, 'TRANSFER_CHECK')?.qty ?? 0) - (total(before, 'TRANSFER_CHECK')?.qty ?? 0);
      expect(delta).toBe(8);
      expect(total(after, 'TRANSFER_CHECK')?.unit).toBe('mảnh');

      // thêm dòng lỗi vào 1 lần kiểm của mình: tổng + số dòng không đổi
      const mineRow = await c.prisma.transferCheckResult.findFirstOrThrow({
        where: { productionInvoiceItemId: l.itemId, workerId: c.ids.ckA },
      });
      await c.prisma.transferCheckDefect.create({
        data: { transferCheckResultId: mineRow.id, reason: 'Cong vênh' },
      });
      const again = await mine('ckA');
      expect(total(again, 'TRANSFER_CHECK')?.qty).toBe(total(after, 'TRANSFER_CHECK')?.qty);
      expect(again.rows.length).toBe(after.rows.length);
    });

    it('AC20: DG-a thấy tổng thùng của mình (4 + 4), đơn vị "thùng"; công nhân CK không có thùng của người khác', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      const code = await piCodeOf(l);
      const before = await mine('dgA');
      ok(await postPk('tk1', l, pkBody(4, c.ids.dgA)), 201);
      ok(await postPk('tk1', l, pkBody(4, c.ids.dgA)), 201);
      const after = await mine('dgA');
      expect(after.rows.filter((r) => r.piCode === code).map((r) => r.qty)).toEqual([4, 4]);
      expect((total(after, 'PACKAGING')?.qty ?? 0) - (total(before, 'PACKAGING')?.qty ?? 0)).toBe(
        8,
      );
      expect(total(after, 'PACKAGING')?.unit).toBe('thùng');
      expect((await mine('ckA')).rows.filter((r) => r.piCode === code)).toEqual([]);
    });

    it('AC21: không xem được số người khác (workerId lạ -> 400); Phôi / thủ kho / QLSX 403; quá 62 ngày 400; ngày sai 400', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      ok(await postCk('tk1', l, ckBody(2, c.ids.ckB)), 201);
      const code = await piCodeOf(l);
      const spy = await c.call('ckA', 'get', `/floor/my-fg-output?workerId=${c.ids.ckB}`);
      if (spy.status === 200) {
        expect(dataOf<Mine>(spy).rows.filter((r) => r.piCode === code)).toEqual([]);
      } else {
        expect(spy.status).toBe(400);
        expect(messageOf(spy)).toContain('Không được gửi');
      }
      for (const who of ['p1', 'tk1', 'qlsx']) {
        const res = await c.call(who, 'get', '/floor/my-fg-output');
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
      }
      const day = (offset: number) =>
        new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const long = await c.call('ckA', 'get', `/floor/my-fg-output?from=${day(-89)}&to=${day(0)}`);
      expect(long.status).toBe(400);
      expect(messageOf(long)).toContain('Chỉ xem tối đa 62 ngày');
      const edge = await c.call('ckA', 'get', `/floor/my-fg-output?from=${day(-61)}&to=${day(0)}`);
      ok(edge, 200);
      const rev = await c.call('ckA', 'get', `/floor/my-fg-output?from=${day(0)}&to=${day(-3)}`);
      expect(rev.status).toBe(400);
      const bad = await c.call('ckA', 'get', '/floor/my-fg-output?from=hom-qua');
      expect(bad.status).toBe(400);
      expect(messageOf(bad)).toMatch(/[À-ỹ]/);
    });
  });

  // =============================================================================================
  describe('Ảnh lỗi theo người nhập (AC24)', () => {
    it('AC24: lần kiểm của CK-a do thủ kho nhập - CK-a không sửa ảnh (403), thủ kho sửa được, Admin thấy người ghi = thủ kho', async () => {
      await c.setWh(c.wh.tp1, true);
      const l = await freshS();
      ok(
        await postCk(
          'tk1',
          l,
          ckBody(2, c.ids.ckA, {
            defects: [{ reason: 'Có ảnh', imageUrl: PHOTO }, { reason: 'Không ảnh' }],
          }),
        ),
        201,
      );
      const row = await lastCheck(l);
      expect(row).toMatchObject({ workerId: c.ids.ckA, checkedById: c.ids.tk1 });
      const defects = await c.prisma.transferCheckDefect.findMany({
        where: { transferCheckResultId: row.id },
        orderBy: { id: 'asc' },
      });
      expect(defects.map((d) => d.imageUrl)).toEqual([PHOTO, null]);
      const noPhoto = defects[1].id.toString();
      const denied = await c.call(
        'ckA',
        'patch',
        `/production-invoices/transfer-check/defects/${noPhoto}/photo`,
        {
          imageUrl: null,
        },
      );
      expect(denied.status).toBe(403);
      const keeper = await c.call(
        'tk1',
        'patch',
        `/production-invoices/transfer-check/defects/${noPhoto}/photo`,
        {
          imageUrl: null,
        },
      );
      ok(keeper, 200);

      const list = await c.call(
        'admin',
        'get',
        '/production-invoices/transfer-check/defects?limit=100',
      );
      ok(list, 200);
      const body = list.body as { data: unknown };
      const payload = body.data as { data?: unknown[] } | unknown[];
      const rows = (Array.isArray(payload) ? payload : (payload.data ?? [])) as Array<{
        id: string;
        checkedById: string;
      }>;
      const hit = rows.find((r) => r.id === defects[0].id.toString());
      expect(hit?.checkedById).toBe(c.ids.tk1);
    });
  });

  // =============================================================================================
  describe('Kiểm tra dữ liệu (AC29)', () => {
    it('AC29: SQL thật - ĐG còn phoi-son-han, CK kho Phôi, CK kho TP đã ngừng có trong mục; CK đúng kho và công nhân đã khoá không có', async () => {
      const phoiId = await c.addUser('ckPhoi', {
        role: 'FLOOR_WORKER',
        mfg: 'CHUYEN_KIEM',
        scope: c.wh.phoi.code,
        ws: true,
        noLogin: true,
      });
      const mineKeys = () => Object.values(c.ids).map((id) => `user:${id}`);
      c.onCleanup(async () => {
        await c.prisma.dataHealthFinding.deleteMany({ where: { entityKey: { in: mineKeys() } } });
        await c.prisma.dataHealthRun.deleteMany({ where: { triggeredById: c.ids.admin } });
      });
      const run = await c.call('admin', 'post', '/data-health/run');
      ok(run, 200);
      const rep = await c.call('admin', 'get', '/data-health');
      ok(rep, 200);
      const check = dataOf<{
        checks: Array<{ code: string; findings: Array<{ entityKey: string }> }>;
      }>(rep).checks.find((x) => x.code === 'fg-workers-without-warehouse');
      expect(check).toBeDefined();
      const keys = (check?.findings ?? []).map((f) => f.entityKey);
      for (const id of [c.ids.dgLech, c.ids.ckOff, phoiId]) expect(keys).toContain(`user:${id}`);
      for (const id of [c.ids.ckA, c.ids.ckB, c.ids.dgA, c.ids.ckC]) {
        expect(keys).not.toContain(`user:${id}`);
      }
    });
  });
});
