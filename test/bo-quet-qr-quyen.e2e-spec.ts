import { randomUUID } from 'crypto';
import request from 'supertest';
import {
  MaterialYieldIssueStatus,
  MfgStage,
  ProcessStep,
  ProductionOrderFloorStage,
  SteelIssueStatus,
  WorkshopCapacityMode,
  WorkstationKind,
} from '../src/generated/prisma/client';
import {
  CkdgCtx,
  MSG,
  bodyText,
  createCkdgCtx,
  dataOf,
  messageOf,
} from './integration/ck-dg-ghi-ten.fixture';
import {
  CutWorld,
  TkCtx,
  cutBody,
  createTkCtx,
  floorRows,
  messageOf as tkMessageOf,
  scanReport,
  MSG as TK_MSG,
} from './integration/thong-ke-nhap.fixture';

/**
 * Bỏ quét QR của công nhân (09/12/2026) - Phần II, qua HTTP thật (AppModule + supertest, DB test chung). Kế hoạch QA: AC30-AC34, AC39,
 * AC40, AC42, AC43, AC45, AC48-AC53 + R2 (nhận sắt qua tem bị đóng) + R3 (Admin đặt lại mật khẩu). App dựng y `main.ts`.
 * Công nhân dùng mật khẩu QLSX đặt (tối thiểu 8); mọi xưởng là "thống kê nhập" (công nhân không tự báo); nhận sắt do thống kê làm.
 */
jest.setTimeout(180_000);

const ok = (res: request.Response, status: number) =>
  expect({ status: res.status, body: bodyText(res).slice(0, 300) }).toMatchObject({ status });

describe('Bỏ quét QR: mật khẩu công nhân, nhận sắt, công tắc xưởng (e2e, DB test thật)', () => {
  let c: CkdgCtx;
  let wsPA: bigint;
  let wsPhA: bigint;
  let wsEmpty: bigint;
  const server = () => c.app.getHttpServer() as Parameters<typeof request>[0];
  const post = (path: string, body: object) => request(server()).post(`/api/v1${path}`).send(body);
  const newPw = () => `Mk-${randomUUID()}`;

  /** Xưởng tạo bằng prisma KHÔNG ghi cột công tắc: mặc định của cột (migration 09/12) là BẬT. */
  const mkWorkshop = async (tag: string): Promise<bigint> => {
    const ws = await c.prisma.workshop.create({
      data: {
        code: c.w.code(`WS${tag}`),
        name: `Xuong ${tag} ${c.tag}`,
        capacityMode: WorkshopCapacityMode.CONT_PER_DAY,
      },
    });
    c.w.ids.workshops.push(ws.id);
    return ws.id;
  };

  beforeAll(async () => {
    c = await createCkdgCtx('f3');
    wsPA = await mkWorkshop('PA');
    wsPhA = await mkWorkshop('PhA');
    wsEmpty = await mkWorkshop('Rong');
    const STAFF = 'WAREHOUSE_STAFF';
    await c.addUser('tkPh', { role: STAFF, stats: [MfgStage.PHOI, MfgStage.HAN] });
    await c.addUser('tkSonU', { role: STAFF, stats: [MfgStage.SON] });
    await c.addUser('tkPhA', { role: STAFF, stats: [MfgStage.PHOI], workshopId: wsPhA });
    await c.addUser('tPhoi', { role: 'PHOI_STAFF', mfg: 'PHOI' });
    await c.addUser('kcs', { role: 'KCS_STAFF', mfg: 'KCS' });
    // Lô sắt do test dựng ghi người xuất = thủ kho thường: xoá trước khi xoá người dùng.
    c.onCleanup(async () => {
      await c.prisma.steelIssue.deleteMany({ where: { productionInvoiceId: { in: c.w.ids.pis } } });
    });
  });

  afterAll(async () => {
    if (c) await c.cleanup();
  });

  // ===============================================================================================
  describe('Mật khẩu công nhân (AC30-AC34, AC39, R3)', () => {
    const body = (over: Record<string, unknown> = {}) => ({
      username: `ckdg-m${randomUUID().slice(0, 8)}`,
      firstName: 'Mat',
      lastName: 'Khau',
      stage: 'PHOI',
      password: newPw(),
      ...over,
    });

    it('AC30: QLSX tạo công nhân Phôi + Chuyền kiểm có mật khẩu 8 ký tự -> 201, không chờ đặt PIN, đăng nhập được ngay; 7 ký tự / trống / thiếu -> 400', async () => {
      const cases = [
        body({ stage: 'PHOI' }),
        body({ stage: 'CHUYEN_KIEM', fgWarehouseCode: c.wh.tp1.code }),
      ];
      for (const b of cases) {
        const res = await c.call('qlsx', 'post', '/floor/workers', b);
        ok(res, 201);
        const w = dataOf<{ id: string; pinClaimExpiresAt: string | null; pinState: string }>(res);
        c.trackUser(w.id);
        expect(w.pinClaimExpiresAt).toBeNull();
        expect(w.pinState).not.toBe('PENDING');
        const row = await c.prisma.user.findUniqueOrThrow({ where: { id: w.id } });
        expect(row).toMatchObject({ pinPending: false, pinClaimExpiresAt: null });
        expect(row.password).not.toBe(b.password);
        const login = await c.loginRaw(b.username, b.password);
        expect(login.status).toBe(200);
      }
      for (const password of ['1234567', '']) {
        const res = await c.call('qlsx', 'post', '/floor/workers', body({ password }));
        expect({ password, status: res.status }).toEqual({ password, status: 400 });
        expect(messageOf(res)).toContain(MSG.passwordMin8);
      }
      const { password: _omit, ...noPassword } = body();
      void _omit;
      const missing = await c.call('qlsx', 'post', '/floor/workers', noPassword);
      expect(missing.status).toBe(400);
      expect(messageOf(missing)).toMatch(/[À-ỹ]/);
    });

    it('AC31: QLSX đặt lại mật khẩu cho công nhân đang khoá tạm -> mọi phiên cũ bị thu hồi, mở khoá, mật khẩu mới vào được, mật khẩu cũ không; 7 ký tự -> 400', async () => {
      const id = await c.addUser('rstW', {
        role: 'FLOOR_WORKER',
        mfg: 'PHOI',
        scope: 'phoi-son-han',
        ws: true,
      });
      const second = await c.loginRaw(c.usernameOf('rstW'), c.password);
      expect(second.status).toBe(200);
      await c.prisma.user.update({
        where: { id },
        data: { lockedUntil: new Date(Date.now() + 3_600_000), failedLoginCount: 3 },
      });
      const short = await c.call('qlsx', 'post', `/floor/workers/${id}/reset-pin`, {
        password: '1234567',
      });
      expect(short.status).toBe(400);
      expect(messageOf(short)).toContain(MSG.passwordMin8);

      const pw = newPw();
      const res = await c.call('qlsx', 'post', `/floor/workers/${id}/reset-pin`, { password: pw });
      ok(res, 201);
      const row = await c.prisma.user.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({ lockedUntil: null, failedLoginCount: 0, pinPending: false });
      for (const token of [c.refreshTokens.rstW, second.refreshToken]) {
        const r = await post('/auth/refresh', { refreshToken: token });
        expect(r.status).toBe(401);
      }
      expect((await c.loginRaw(c.usernameOf('rstW'), pw)).status).toBe(200);
      expect((await c.loginRaw(c.usernameOf('rstW'), c.password)).status).toBe(401);
    });

    it('AC32: tài khoản công nhân cũ có PIN 6 số vẫn đăng nhập được (form đăng nhập không đòi 8 ký tự)', async () => {
      const res = await c.loginRaw(c.usernameOf('hCu'), c.pin6);
      expect(res.status).toBe(200);
      expect(res.accessToken).toBeTruthy();
    });

    it('AC33: tài khoản chờ đặt PIN cũ -> 403 "Tài khoản chưa có mật khẩu - báo QLSX đặt mật khẩu" (không mã máy); QLSX đặt mật khẩu xong thì vào được', async () => {
      const res = await c.loginRaw(c.usernameOf('sCho'), c.password);
      expect(res.status).toBe(403);
      expect(messageOf({ body: res.body } as request.Response)).toBe(MSG.noPasswordYet);
      expect(JSON.stringify(res.body)).not.toContain('PIN_SETUP_REQUIRED');
      const pw = newPw();
      ok(
        await c.call('qlsx', 'post', `/floor/workers/${c.ids.sCho}/reset-pin`, { password: pw }),
        201,
      );
      expect((await c.loginRaw(c.usernameOf('sCho'), pw)).status).toBe(200);
    });

    it('AC34: sai 5 lần - lần 3, 4 báo số lần còn lại, lần 5 báo khoá; đều nói "mật khẩu", không chữ PIN; QLSX mở khoá thì vào được', async () => {
      const id = await c.addUser('wrongW', {
        role: 'FLOOR_WORKER',
        mfg: 'HAN',
        scope: 'phoi-son-han',
        ws: true,
        noLogin: true,
      });
      const msgs: string[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const r = await c.loginRaw(c.usernameOf('wrongW'), `sai-${randomUUID()}`);
        expect({ i, status: r.status }).toEqual({ i, status: 401 });
        msgs.push(messageOf({ body: r.body } as request.Response));
      }
      expect(msgs[0]).toBe('Tên đăng nhập hoặc mật khẩu không đúng');
      expect(msgs[1]).toBe('Tên đăng nhập hoặc mật khẩu không đúng');
      expect(msgs[2]).toContain('Sai mật khẩu - còn 2 lần');
      expect(msgs[3]).toContain('Sai mật khẩu - còn 1 lần');
      expect(msgs[4]).toContain('Nhập sai mật khẩu quá 5 lần');
      for (const m of msgs) expect(m).not.toMatch(/PIN/);
      // đang khoá: đúng mật khẩu cũng bị chặn, cùng câu khoá
      const locked = await c.loginRaw(c.usernameOf('wrongW'), c.password);
      expect(locked.status).toBe(401);
      expect(messageOf({ body: locked.body } as request.Response)).toContain(
        'Nhập sai mật khẩu quá 5 lần',
      );
      ok(await c.call('qlsx', 'post', `/floor/workers/${id}/unlock`, {}), 201);
      expect((await c.loginRaw(c.usernameOf('wrongW'), c.password)).status).toBe(200);
    });

    it('AC39: công nhân tự đổi mật khẩu - hiện tại sai 401 câu Việt; mới 7 ký tự 400 nêu số 8; đúng thì phiên máy khác bị thu hồi', async () => {
      await c.addUser('chgW', {
        role: 'FLOOR_WORKER',
        mfg: 'HAN',
        scope: 'phoi-son-han',
        ws: true,
      });
      const other = await c.loginRaw(c.usernameOf('chgW'), c.password);
      const wrong = await c.call('chgW', 'post', '/auth/change-password', {
        currentPassword: 'sai-mat-khau-hien-tai',
        newPassword: newPw(),
      });
      // QA V1 (09/12): 400 chứ không 401 - phiên vẫn hợp lệ, 401 làm FE tưởng hết phiên và đăng xuất.
      expect(wrong.status).toBe(400);
      expect(messageOf(wrong)).toContain('Mật khẩu hiện tại không đúng');
      const short = await c.call('chgW', 'post', '/auth/change-password', {
        currentPassword: c.password,
        newPassword: '1234567',
      });
      expect(short.status).toBe(400);
      expect(messageOf(short)).toMatch(/8/);
      expect(messageOf(short)).toMatch(/[À-ỹ]/);
      const pw = newPw();
      const good = await c.call('chgW', 'post', '/auth/change-password', {
        currentPassword: c.password,
        newPassword: pw,
      });
      expect(good.status).toBe(204);
      expect((await post('/auth/refresh', { refreshToken: other.refreshToken })).status).toBe(401);
      expect((await c.loginRaw(c.usernameOf('chgW'), pw)).status).toBe(200);
    });

    it('R3: Admin đặt lại mật khẩu (Người dùng) cho công nhân chờ đặt PIN và công nhân đang khoá -> đăng nhập được ngay', async () => {
      const pendId = await c.addUser('pendW', {
        role: 'FLOOR_WORKER',
        mfg: 'SON',
        scope: 'phoi-son-han',
        ws: true,
        pinPending: true,
      });
      const lockId = await c.addUser('lockW', {
        role: 'FLOOR_WORKER',
        mfg: 'SON',
        scope: 'phoi-son-han',
        ws: true,
        noLogin: true,
      });
      await c.prisma.user.update({
        where: { id: lockId },
        data: { lockedUntil: new Date(Date.now() + 3_600_000), failedLoginCount: 4 },
      });
      for (const [who, id] of [
        ['pendW', pendId],
        ['lockW', lockId],
      ] as const) {
        const pw = newPw();
        const res = await c.call('admin', 'patch', `/users/${id}/reset-password`, {
          newPassword: pw,
        });
        expect({ who, status: res.status }).toEqual({ who, status: 204 });
        const login = await c.loginRaw(c.usernameOf(who), pw);
        expect({ who, status: login.status }).toEqual({ who, status: 200 });
        expect(await c.prisma.user.findUniqueOrThrow({ where: { id } })).toMatchObject({
          pinPending: false,
          lockedUntil: null,
        });
      }
    });
  });

  // ===============================================================================================
  describe('Công tắc xưởng (AC42, AC43)', () => {
    it('AC42: xưởng tạo mới không ghi cột công tắc -> BẬT sẵn', async () => {
      const id = await mkWorkshop('Moi');
      const row = await c.prisma.workshop.findUniqueOrThrow({ where: { id } });
      expect(row.statsEntryEnabled).toBe(true);
    });

    it('AC43: Admin tắt công tắc xưởng -> 400 đúng câu, cột vẫn BẬT, không ghi nhật ký; bật lại -> 200; vai khác 403', async () => {
      const before = await c.prisma.auditLog.count({
        where: { tableName: 'Workshop', recordId: wsPA.toString() },
      });
      const off = await c.call('admin', 'patch', `/workshops/${wsPA}/stats-entry`, {
        enabled: false,
      });
      expect(off.status).toBe(400);
      expect(messageOf(off)).toBe('Mọi xưởng đã chuyển sang thống kê nhập - không tắt được');
      expect(
        (await c.prisma.workshop.findUniqueOrThrow({ where: { id: wsPA } })).statsEntryEnabled,
      ).toBe(true);
      const on = await c.call('admin', 'patch', `/workshops/${wsPA}/stats-entry`, {
        enabled: true,
      });
      ok(on, 200);
      expect(
        await c.prisma.auditLog.count({
          where: { tableName: 'Workshop', recordId: wsPA.toString() },
        }),
      ).toBe(before);
      for (const who of ['qlsx', 'tkPh']) {
        const res = await c.call(who, 'patch', `/workshops/${wsPA}/stats-entry`, { enabled: true });
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
      }
    });
  });

  // ===============================================================================================
  describe('Nhận sắt do thống kê làm (AC48-AC53, R2)', () => {
    interface Lot {
      id: bigint;
      piId: bigint;
      piCode: string;
      barCount: number;
    }
    /** PI của xưởng `ws` + 1 lô sắt đã xuất chờ nhận (`ISSUED`). */
    const newLot = async (
      ws: bigint,
      barCount: number,
      floorStage: ProductionOrderFloorStage = ProductionOrderFloorStage.ACTIVE,
    ): Promise<Lot> => {
      const world = await c.w.newInvoice({ quantities: [10], workshopId: ws, floorStage });
      const issue = await c.prisma.steelIssue.create({
        data: {
          productionInvoiceId: world.piId,
          materialId: c.w.steelId,
          barLengthMm: 6000,
          barCount,
          issuedById: c.ids.tk1,
          status: SteelIssueStatus.ISSUED,
        },
      });
      return { id: issue.id, piId: world.piId, piCode: world.code, barCount };
    };
    const list = (who: string, ws: bigint) =>
      c.call(who, 'get', `/floor/entry/steel-to-receive?workshopId=${ws}`);
    const receive = (who: string, lot: Lot, ws: bigint, extra: Record<string, unknown> = {}) =>
      c.call(who, 'post', `/floor/entry/steel-issues/${lot.id}/receive`, {
        workshopId: ws.toString(),
        ...extra,
      });
    const statusOf = async (lot: Lot) =>
      c.prisma.steelIssue.findUniqueOrThrow({ where: { id: lot.id } });

    interface Row {
      steelIssueId: string;
      piCode: string;
      barCount: number;
      materialCode: string;
      barLengthMm: number;
      issuedByName: string;
    }

    it('AC48: danh sách lô chờ nhận của xưởng đúng 2 lô của xưởng đó, đủ trường; xưởng khác không lẫn; xưởng không lô -> []; mỗi lô trong danh sách nhận được; mã xưởng sai 400', async () => {
      const a1 = await newLot(wsPA, 10);
      const a2 = await newLot(wsPA, 12);
      const b1 = await newLot(wsPhA, 7);
      const res = await list('tkPh', wsPA);
      ok(res, 200);
      const rows = dataOf<Row[]>(res);
      expect(rows.map((r) => r.steelIssueId).sort()).toEqual([a1.id, a2.id].map(String).sort());
      expect(rows.map((r) => r.steelIssueId)).not.toContain(b1.id.toString());
      const first = rows.find((r) => r.steelIssueId === a1.id.toString());
      expect(first).toMatchObject({
        piCode: a1.piCode,
        barCount: 10,
        barLengthMm: 6000,
        issuedByName: c.nameOf('tk1'),
      });
      expect(typeof first?.materialCode).toBe('string');
      expect(dataOf<Row[]>(await list('tkPh', wsEmpty))).toEqual([]);
      const bad = await c.call('tkPh', 'get', '/floor/entry/steel-to-receive?workshopId=abc');
      expect(bad.status).toBe(400);
      expect(messageOf(bad)).toMatch(/[À-ỹ]/);
      // thống kê gắn xưởng PhA chọn xưởng PA -> chặn
      const denied = await list('tkPhA', wsPA);
      expect(denied.status).toBe(403);
      expect(dataOf<Row[]>(await list('tkPhA', wsPhA)).map((r) => r.steelIssueId)).toEqual([
        b1.id.toString(),
      ]);
      // vòng danh sách -> nhận: mọi lô hiện ra nhận được, xong thì danh sách rỗng
      for (const row of rows) {
        const lot = row.steelIssueId === a1.id.toString() ? a1 : a2;
        ok(await receive('tkPh', lot, wsPA), 201);
      }
      expect(dataOf<Row[]>(await list('tkPh', wsPA))).toEqual([]);
    });

    it('AC49: bỏ trống số cây -> nhận đúng số xuất, người nhận = thống kê, lô rời danh sách, tin "sắt đã xuất" của lô được đóng; không tin lệch', async () => {
      const lot = await newLot(wsPA, 10);
      const resolveSpy = jest.spyOn(c.notifications, 'resolve');
      c.emitSpy.mockClear();
      try {
        ok(await receive('tkPh', lot, wsPA), 201);
        const row = await statusOf(lot);
        expect(row).toMatchObject({
          status: SteelIssueStatus.RECEIVED,
          receivedBarCount: 10,
          receivedById: c.ids.tkPh,
        });
        expect(resolveSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            entityType: 'STEEL_ISSUE',
            entityId: lot.id.toString(),
            types: ['STEEL_ISSUE_TO_PHOI'],
          }),
        );
      } finally {
        resolveSpy.mockRestore();
      }
      expect(c.emitted().map((x) => x.type)).not.toContain('STEEL_ISSUE_RECEIVED_MISMATCH');
      expect(dataOf<Row[]>(await list('tkPh', wsPA)).map((r) => r.steelIssueId)).not.toContain(
        lot.id.toString(),
      );
    });

    it('AC50: nhận lệch (11 / xuất 12) -> ghi 11, tin lệch gửi thủ kho đã xuất + QLSX ghi tên người nhận; sổ kho không đổi', async () => {
      const lot = await newLot(wsPA, 12);
      const ledgerBefore = await c.prisma.stockLedger.count({
        where: { materialId: c.w.steelId },
      });
      c.emitSpy.mockClear();
      ok(await receive('tkPh', lot, wsPA, { receivedBarCount: 11 }), 201);
      expect(await statusOf(lot)).toMatchObject({
        status: SteelIssueStatus.RECEIVED,
        receivedBarCount: 11,
        receivedById: c.ids.tkPh,
      });
      const mismatch = c.emitted().filter((x) => x.type === 'STEEL_ISSUE_RECEIVED_MISMATCH');
      expect(mismatch).toHaveLength(1);
      expect(mismatch[0].arg).toMatchObject({
        entityId: lot.id.toString(),
        actorId: c.ids.tkPh,
        params: {
          piCode: lot.piCode,
          barCount: 12,
          receivedBarCount: 11,
          receiverName: c.nameOf('tkPh'),
          issuedById: c.ids.tk1,
        },
      });
      expect(await c.prisma.stockLedger.count({ where: { materialId: c.w.steelId } })).toBe(
        ledgerBefore,
      );
    });

    it('AC51: lô xưởng khác 409; lô đã nhận 409; lệnh tạm dừng bị chặn như cũ; dữ liệu không đổi', async () => {
      const lot = await newLot(wsPA, 10);
      const other = await receive('tkPh', lot, wsPhA);
      expect(other.status).toBe(409);
      expect(messageOf(other)).toBe('Lô sắt này của xưởng khác - chọn đúng xưởng hoặc báo thủ kho');
      expect((await statusOf(lot)).status).toBe(SteelIssueStatus.ISSUED);

      ok(await receive('tkPh', lot, wsPA), 201);
      const again = await receive('tkPh', lot, wsPA);
      expect(again.status).toBe(409);
      expect(messageOf(again)).toContain('chỉ ISSUED mới xác nhận nhận được');

      const paused = await newLot(wsPA, 5, ProductionOrderFloorStage.PAUSED);
      const stopped = await receive('tkPh', paused, wsPA);
      expect(stopped.status).toBe(409);
      expect(messageOf(stopped)).toContain('Bắt đầu');
      expect((await statusOf(paused)).status).toBe(SteelIssueStatus.ISSUED);
    });

    it('AC52: chỉ thống kê tổ Phôi (và Admin) - Sơn / QLSX / KCS / công nhân / thủ kho thường / tổ Phôi cũ đều 403 ở cả 2 route, lô vẫn chờ; Admin được', async () => {
      const lot = await newLot(wsPA, 10);
      for (const who of ['tkSonU', 'qlsx', 'kcs', 'p1', 'tk1', 'tPhoi', 'khsx', 'boss']) {
        const l = await list(who, wsPA);
        expect({ who, route: 'list', status: l.status }).toEqual({
          who,
          route: 'list',
          status: 403,
        });
        const r = await receive(who, lot, wsPA);
        expect({ who, route: 'receive', status: r.status }).toEqual({
          who,
          route: 'receive',
          status: 403,
        });
      }
      const gate = await receive('tkPhA', lot, wsPA);
      expect(gate.status).toBe(403);
      expect((await statusOf(lot)).status).toBe(SteelIssueStatus.ISSUED);
      ok(await list('admin', wsPA), 200);
      ok(await receive('admin', lot, wsPA), 201);
      expect(await statusOf(lot)).toMatchObject({
        status: SteelIssueStatus.RECEIVED,
        receivedById: c.ids.admin,
      });
    });

    it('AC53: số cây không hợp lệ (0, âm, lẻ, chữ) -> 400 câu Việt, không đổi dữ liệu; bỏ trống = nhận đủ', async () => {
      const lot = await newLot(wsPA, 10);
      const cases: Array<[unknown, string]> = [
        [0, 'Số cây nhận phải từ 1'],
        [-1, 'Số cây nhận phải từ 1'],
        [2.5, 'Số cây nhận phải là số nguyên'],
        ['abc', 'Số cây nhận phải là số nguyên'],
      ];
      for (const [value, text] of cases) {
        const res = await receive('tkPh', lot, wsPA, { receivedBarCount: value });
        expect({ value, status: res.status }).toEqual({ value, status: 400 });
        expect(messageOf(res)).toContain(text);
      }
      expect((await statusOf(lot)).status).toBe(SteelIssueStatus.ISSUED);
      ok(await receive('tkPh', lot, wsPA, {}), 201);
      expect((await statusOf(lot)).status).toBe(SteelIssueStatus.RECEIVED);
    });

    it('T1: POST /auth/pin-setup luôn 403 câu Việt, không kiểm body', async () => {
      const res = await c.call('admin', 'post', '/auth/pin-setup', {
        username: 'khong-ton-tai',
        pin: '1234',
        confirmPin: '1234',
      });
      expect(res.status).toBe(403);
      expect(messageOf(res)).toContain('Đặt PIN lần đầu đã bỏ - báo QLSX đặt mật khẩu');
      const empty = await c.call('admin', 'post', '/auth/pin-setup', {});
      expect(empty.status).toBe(403);
    });

    it('R2: nhận sắt qua tem "Khu nhận sắt" thật (đường công nhân) -> 403 đúng câu, lô vẫn chờ nhận, kể cả tài khoản tổ Phôi cũ', async () => {
      // Tem khu nhận sắt của xưởng mặc định của world (xưởng của p1) + lô của xưởng đó: trước 09/12 đường này nhận được (201).
      const token = `ckdg-sr-${randomUUID()}`;
      const station = await c.prisma.workstation.create({
        data: {
          code: c.w.code('SRQ'),
          name: 'Khu nhan sat',
          stage: MfgStage.PHOI,
          kind: WorkstationKind.STEEL_RECEIVE,
          qrToken: token,
          workshopId: c.w.ws.id,
        },
      });
      c.onCleanup(async () => {
        await c.prisma.workstation.deleteMany({ where: { id: station.id } });
      });
      const lot = await newLot(c.w.ws.id, 10);
      for (const who of ['p1', 'tPhoi']) {
        const res = await c.call(
          who,
          'post',
          `/floor/scan/${token}/steel-issues/${lot.id}/receive`,
          {},
        );
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
        expect(messageOf(res)).toBe(MSG.steelReceiveMoved);
      }
      expect((await statusOf(lot)).status).toBe(SteelIssueStatus.ISSUED);
    });
  });
});

// =================================================================================================
describe('Bỏ quét QR: đường quét bị chặn ở mọi xưởng + nhập tay bắt chọn công nhân (AC40, AC45)', () => {
  let t: TkCtx;
  const prevPallet = process.env.PALLET_SON_ENABLED;

  beforeAll(async () => {
    process.env.PALLET_SON_ENABLED = 'true';
    t = await createTkCtx('f3q');
    // Cả 2 xưởng ở trạng thái mặc định mới (BẬT) - cột công tắc không còn tắt được (AC43).
    await t.setSwitch('A', true);
    await t.setSwitch('B', true);
  });

  afterAll(async () => {
    if (prevPallet === undefined) delete process.env.PALLET_SON_ENABLED;
    else process.env.PALLET_SON_ENABLED = prevPallet;
    if (t) await t.cleanup();
  });

  it('AC40: công nhân Phôi / Hàn / Sơn của mọi xưởng và tài khoản tổ Phôi cũ gọi báo qua tem + 2 route pallet -> 403 đúng câu, không ghi dòng sổ', async () => {
    const wa = await t.newCutWorld();
    const wb = await t.newCutWorld({ ws: 'B' });
    const aBody = cutBody(t, wa, [{ spec: 'spec441', qty: 1 }]);
    const bBody = cutBody(t, wb, [{ spec: 'spec441', qty: 1 }]);
    const cases: Array<[string, () => request.Test, string]> = [
      ['A1 Phôi WA', () => scanReport(t, 'A1', 'L1', aBody), t.wa.name],
      ['B1 Phôi WB', () => scanReport(t, 'B1', 'LB1', bBody), t.wb.name],
      ['phoiStaff (tổ cũ) máy WA', () => scanReport(t, 'phoiStaff', 'L1', aBody), t.wa.name],
      [
        'H1 Hàn WA',
        () =>
          scanReport(t, 'H1', 'HA1', {
            productionInvoiceId: wa.piId.toString(),
            productionOrderId: wa.orderId.toString(),
            pieceId: t.w.pieceHan.toString(),
            qty: 1,
          }),
        t.wa.name,
      ],
      [
        'HB1 Hàn WB',
        () =>
          scanReport(t, 'HB1', 'HB', {
            productionInvoiceId: wb.piId.toString(),
            productionOrderId: wb.orderId.toString(),
            pieceId: t.w.pieceHan.toString(),
            qty: 1,
          }),
        t.wb.name,
      ],
      [
        'S1 Sơn - pallet (qua tem điểm sơn)',
        () =>
          t.call(
            'S1',
            'post',
            `/floor/scan/${t.machines.SA1.token}/pallets/khong-co/paint`,
            {},
            {
              'Idempotency-Key': t.key('pl'),
            },
          ),
        t.wa.name,
      ],
      [
        'S1 Sơn - pallet (trực tiếp)',
        () =>
          t.call(
            'S1',
            'post',
            '/floor/pallets/khong-co/paint',
            {},
            { 'Idempotency-Key': t.key('pd') },
          ),
        t.wa.name,
      ],
    ];
    for (const [label, pending, wsName] of cases) {
      const res = await pending();
      expect({ label, status: res.status }).toEqual({ label, status: 403 });
      expect(`${label}: ${tkMessageOf(res)}`).toContain(TK_MSG.workerBlocked(wsName));
    }
    expect(await floorRows(t.prisma, wa.piId)).toEqual([]);
    expect(await floorRows(t.prisma, wb.piId)).toEqual([]);
  });

  it('AC45: nhập tay pat ở CẢ 2 xưởng (đều bật): thiếu công nhân 400 "Chọn công nhân đã làm"; có công nhân đúng xưởng -> 201 ghi đúng người làm', async () => {
    for (const ws of ['A', 'B'] as const) {
      const w: CutWorld = await t.newCutWorld({ ws, allocate: false, issues: 0 });
      await t.prisma.materialYieldIssue.create({
        data: {
          productionOrderId: w.orderId,
          materialId: t.w.plateId,
          issuedQty: 1000,
          receivedQty: 1000,
          status: MaterialYieldIssueStatus.RECEIVED,
          issuedById: t.w.admin,
          receivedAt: new Date(),
          receivedById: t.w.workerA,
        },
      });
      const body = (workerId?: string) => ({
        stage: MfgStage.PHOI,
        pieceId: t.w.piecePat.toString(),
        step: ProcessStep.CAT,
        qty: 2,
        ...(workerId ? { workerId } : {}),
      });
      const path = `/production-orders/${w.orderId}/piece-step-batches`;
      const missing = await t.call('phoiStaff', 'post', path, body(), {
        'Idempotency-Key': t.key('m'),
      });
      expect({ ws, status: missing.status }).toEqual({ ws, status: 400 });
      expect(tkMessageOf(missing)).toContain(TK_MSG.pickWorker);
      const worker = ws === 'A' ? t.userIds.A1 : t.userIds.B1;
      const good = await t.call('phoiStaff', 'post', path, body(worker), {
        'Idempotency-Key': t.key('m'),
      });
      expect({ ws, status: good.status }).toEqual({ ws, status: 201 });
      const rows = await t.prisma.pieceStepBatch.findMany({
        where: { productionOrderId: w.orderId },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ workerId: worker, reportedById: t.userIds.phoiStaff });
    }
  });
});
