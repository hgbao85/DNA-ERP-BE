import { randomUUID } from 'crypto';
import request from 'supertest';
import { SteelIssueStatus } from '../../src/generated/prisma/client';
import { TkCtx, TkWho, createTkCtx, dataOf, messageOf, ENTRY } from './thong-ke-nhap.fixture';

/**
 * Tinh gọn UI/UX luồng thống kê nhập thay (09/12/2026), phần BE qua HTTP thật (AppModule + supertest, DB test chung):
 *  U1  POST /floor/workers: xưởng của công nhân (QLSX không gắn xưởng / Admin bắt chọn với Phôi / Hàn / Sơn; QLSX gắn xưởng bị khoá)
 *  U2  PATCH /floor/workers/:id: đổi xưởng thật thu hồi phiên; gửi lại đúng xưởng cũ thì giữ phiên; QLSX gắn xưởng chỉ đặt về xưởng mình
 *  U3  GET /floor/entry/workers/unassigned-count: đúng số công nhân đang hoạt động chưa gắn xưởng của tổ; quyền như họ /floor/entry
 *  U4  context máy: pi.materials[i].receiveState NOT_ISSUED / TO_RECEIVE / RECEIVED + toReceiveIssueIds
 */
jest.setTimeout(180_000);

const MSG = {
  pickWorkshop: 'Chọn xưởng của công nhân',
  ownWorkshopOnly: 'Chỉ tạo công nhân cho xưởng của bạn',
  moveOwnOnly: 'Chỉ đặt công nhân về xưởng của bạn',
} as const;

describe('Tinh gọn UX: xưởng của công nhân, đếm chưa gắn xưởng, receiveState (IT, DB test thật)', () => {
  let c: TkCtx;
  const server = () => c.app.getHttpServer() as Parameters<typeof request>[0];

  beforeAll(async () => {
    c = await createTkCtx('ux');
  }, 180_000);

  afterAll(async () => {
    if (c) await c.cleanup();
  });

  const newBody = (over: Record<string, unknown> = {}) => ({
    username: `ux-${randomUUID().slice(0, 8)}`,
    firstName: 'Xuong',
    lastName: 'Moi',
    stage: 'PHOI',
    password: `Mk-${randomUUID()}`,
    ...over,
  });
  interface WorkerRow {
    id: string;
    workshopId: string | null;
    workshopName: string | null;
    stage: string | null;
  }
  const create = (who: TkWho, body: Record<string, unknown>) =>
    c.call(who, 'post', '/floor/workers', body);
  const created = (res: request.Response): WorkerRow => {
    expect({ status: res.status, msg: messageOf(res) }).toMatchObject({ status: 201 });
    const row = dataOf<WorkerRow>(res);
    c.trackUser(row.id);
    return row;
  };
  const userRow = (id: string) => c.prisma.user.findUniqueOrThrow({ where: { id } });
  const countOf = async (who: TkWho, stage: string): Promise<number> => {
    const res = await c.call(who, 'get', `${ENTRY}/workers/unassigned-count?stage=${stage}`);
    expect(res.status).toBe(200);
    return dataOf<{ count: number }>(res).count;
  };

  // ===============================================================================================
  describe('U1: tạo công nhân có xưởng', () => {
    it('QLSX không gắn xưởng tạo Phôi / Hàn / Sơn mà thiếu workshopId -> 400 "Chọn xưởng của công nhân", không tạo người', async () => {
      for (const who of ['qlsx'] as const) {
        for (const stage of ['PHOI', 'HAN', 'SON']) {
          const body = newBody({ stage });
          const res = await create(who, body);
          expect({ who, stage, status: res.status }).toEqual({ who, stage, status: 400 });
          expect(messageOf(res)).toContain(MSG.pickWorkshop);
          expect(await c.prisma.user.count({ where: { username: body.username } })).toBe(0);
        }
      }
    });

    it('route /floor/workers chỉ dành QLSX: Admin / KCS / thủ kho thống kê tạo hoặc sửa công nhân -> 403, không tạo người', async () => {
      for (const who of ['admin', 'kcs', 'tkGop'] as const) {
        const body = newBody({ workshopId: c.wa.id.toString() });
        const res = await create(who, body);
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
        expect(await c.prisma.user.count({ where: { username: body.username } })).toBe(0);
        const patch = await c.call(who, 'patch', `/floor/workers/${c.userIds.A1}`, {
          workshopId: c.wb.id.toString(),
        });
        expect({ who, status: patch.status }).toEqual({ who, status: 403 });
      }
      expect((await userRow(c.userIds.A1)).workshopId).toBe(c.wa.id);
    });

    it('QLSX không gắn xưởng gửi workshopId -> 201, ghi đúng xưởng; GET /floor/workers có workshopId + workshopName', async () => {
      const a = created(await create('qlsx', newBody({ workshopId: c.wa.id.toString() })));
      expect(a).toMatchObject({ workshopId: c.wa.id.toString() });
      const b = created(
        await create('qlsx', newBody({ stage: 'HAN', workshopId: c.wb.id.toString() })),
      );
      expect(b.workshopId).toBe(c.wb.id.toString());
      expect((await userRow(b.id)).workshopId).toBe(c.wb.id);
      const list = dataOf<WorkerRow[]>(await c.call('qlsx', 'get', '/floor/workers'));
      const row = list.find((x) => x.id === b.id);
      expect(row).toMatchObject({ workshopId: c.wb.id.toString() });
      expect(row?.workshopName).toBe(c.wb.name);
    });

    it('xưởng không tồn tại -> 400; mã xưởng không phải số -> 400', async () => {
      const none = await create('qlsx', newBody({ workshopId: '999999999999' }));
      expect(none.status).toBe(400);
      expect(messageOf(none)).toMatch(/không tồn tại/);
      const bad = await create('qlsx', newBody({ workshopId: 'abc' }));
      expect(bad.status).toBe(400);
      expect(messageOf(bad)).toContain('Mã xưởng phải là số nguyên dương');
    });

    it('QLSX gắn xưởng: bỏ trống = xưởng của mình; gửi đúng xưởng mình -> 201; gửi xưởng khác -> 403 "Chỉ tạo công nhân cho xưởng của bạn", không tạo người', async () => {
      const own = created(await create('qlsxA', newBody()));
      expect(own.workshopId).toBe(c.wa.id.toString());
      const same = created(await create('qlsxA', newBody({ workshopId: c.wa.id.toString() })));
      expect(same.workshopId).toBe(c.wa.id.toString());
      const body = newBody({ workshopId: c.wb.id.toString() });
      const other = await create('qlsxA', body);
      expect(other.status).toBe(403);
      expect(messageOf(other)).toContain(MSG.ownWorkshopOnly);
      expect(await c.prisma.user.count({ where: { username: body.username } })).toBe(0);
    });

    it('tổ Chuyền kiểm / Đóng gói: workshopId tuỳ chọn (kho thành phẩm như cũ) - QLSX không gắn xưởng thiếu workshopId KHÔNG bị chặn bởi câu chọn xưởng', async () => {
      const res = await create('qlsx', newBody({ stage: 'CHUYEN_KIEM' }));
      // thiếu kho thành phẩm thì 400 câu kho, nhưng không phải câu chọn xưởng
      expect(res.status).toBe(400);
      expect(messageOf(res)).not.toContain(MSG.pickWorkshop);
    });
  });

  // ===============================================================================================
  describe('U2: đổi xưởng công nhân', () => {
    const loginOf = async (username: string, password: string) =>
      request(server()).post('/api/v1/auth/login').send({ username, password });
    const liveTokens = (id: string) =>
      c.prisma.refreshToken.count({ where: { userId: id, revokedAt: null } });

    it('QLSX không gắn xưởng đổi WA -> WB: thu hồi phiên; gửi lại đúng xưởng hiện có (hoặc chỉ đổi tên) -> giữ phiên', async () => {
      const body = newBody({ workshopId: c.wa.id.toString() });
      const w = created(await create('qlsx', body));
      expect((await loginOf(body.username, body.password)).status).toBe(200);
      expect(await liveTokens(w.id)).toBeGreaterThan(0);

      const same = await c.call('qlsx', 'patch', `/floor/workers/${w.id}`, {
        workshopId: c.wa.id.toString(),
        firstName: 'DoiTen',
      });
      expect(same.status).toBe(200);
      expect(await liveTokens(w.id)).toBeGreaterThan(0);

      const moved = await c.call('qlsx', 'patch', `/floor/workers/${w.id}`, {
        workshopId: c.wb.id.toString(),
      });
      expect(moved.status).toBe(200);
      expect(dataOf<WorkerRow>(moved)).toMatchObject({
        workshopId: c.wb.id.toString(),
        workshopName: c.wb.name,
      });
      expect((await userRow(w.id)).workshopId).toBe(c.wb.id);
      expect(await liveTokens(w.id)).toBe(0);
    });

    it('QLSX không gắn xưởng đặt workshopId = null -> bỏ xưởng + thu hồi phiên; bỏ lại null (đã null) -> giữ nguyên', async () => {
      const body = newBody({ workshopId: c.wa.id.toString() });
      const w = created(await create('qlsx', body));
      await loginOf(body.username, body.password);
      const off = await c.call('qlsx', 'patch', `/floor/workers/${w.id}`, { workshopId: null });
      expect(off.status).toBe(200);
      expect(dataOf<WorkerRow>(off)).toMatchObject({ workshopId: null, workshopName: null });
      expect((await userRow(w.id)).workshopId).toBeNull();
      expect(await liveTokens(w.id)).toBe(0);
      await loginOf(body.username, body.password);
      expect(
        (await c.call('qlsx', 'patch', `/floor/workers/${w.id}`, { workshopId: null })).status,
      ).toBe(200);
      expect(await liveTokens(w.id)).toBeGreaterThan(0);
    });

    it('QLSX gắn xưởng: công nhân chưa gắn xưởng -> đặt sang xưởng khác / bỏ xưởng 403 "Chỉ đặt công nhân về xưởng của bạn", dữ liệu + phiên không đổi; đặt về xưởng mình -> 200 + thu hồi phiên; công nhân xưởng khác -> 403 câu "thuộc xưởng khác"', async () => {
      const body = newBody({ workshopId: c.wa.id.toString() });
      const w = created(await create('qlsx', body));
      await loginOf(body.username, body.password);
      ok(await c.call('qlsx', 'patch', `/floor/workers/${w.id}`, { workshopId: null })); // chưa gắn xưởng (+ thu hồi phiên)
      await loginOf(body.username, body.password);
      const before = await liveTokens(w.id);
      expect(before).toBeGreaterThan(0);
      for (const workshopId of [c.wb.id.toString(), null]) {
        const res = await c.call('qlsxA', 'patch', `/floor/workers/${w.id}`, { workshopId });
        expect({ workshopId, status: res.status }).toEqual({ workshopId, status: 403 });
        expect(messageOf(res)).toContain(MSG.moveOwnOnly);
      }
      expect((await userRow(w.id)).workshopId).toBeNull();
      expect(await liveTokens(w.id)).toBe(before);
      const own = await c.call('qlsxA', 'patch', `/floor/workers/${w.id}`, {
        workshopId: c.wa.id.toString(),
      });
      expect(own.status).toBe(200);
      expect((await userRow(w.id)).workshopId).toBe(c.wa.id);
      expect(await liveTokens(w.id)).toBe(0);

      const other = created(await create('qlsx', newBody({ workshopId: c.wb.id.toString() })));
      const denied = await c.call('qlsxA', 'patch', `/floor/workers/${other.id}`, {
        workshopId: c.wa.id.toString(),
      });
      expect(denied.status).toBe(403);
      expect(messageOf(denied)).toContain('thuộc xưởng khác');
      expect((await userRow(other.id)).workshopId).toBe(c.wb.id);
    });

    it('PATCH không gửi workshopId -> giữ nguyên xưởng', async () => {
      const w = created(await create('qlsx', newBody({ workshopId: c.wa.id.toString() })));
      const res = await c.call('qlsxA', 'patch', `/floor/workers/${w.id}`, { lastName: 'Khac' });
      expect(res.status).toBe(200);
      expect((await userRow(w.id)).workshopId).toBe(c.wa.id);
    });
  });

  // ===============================================================================================
  describe('U3: GET /floor/entry/workers/unassigned-count', () => {
    it('đếm đúng công nhân ĐANG HOẠT ĐỘNG chưa gắn xưởng của tổ: thêm 2 (1 khoá) -> +1; gắn xưởng -> -1; tổ khác không lẫn', async () => {
      const phoi0 = await countOf('tkGop', 'PHOI');
      const han0 = await countOf('tkGop', 'HAN');
      const a = created(
        await create('qlsx', newBody({ stage: 'PHOI', workshopId: c.wa.id.toString() })),
      );
      const b = created(
        await create('qlsx', newBody({ stage: 'PHOI', workshopId: c.wa.id.toString() })),
      );
      // PATCH bỏ xưởng 2 người (Admin) -> chưa gắn xưởng
      for (const id of [a.id, b.id]) {
        ok(await c.call('qlsx', 'patch', `/floor/workers/${id}`, { workshopId: null }));
      }
      expect(await countOf('tkGop', 'PHOI')).toBe(phoi0 + 2);
      expect(await countOf('admin', 'PHOI')).toBe(phoi0 + 2);
      expect(await countOf('tkGop', 'HAN')).toBe(han0);
      // khoá 1 người -> không tính
      ok(await c.call('qlsx', 'patch', `/floor/workers/${b.id}`, { isActive: false }));
      expect(await countOf('tkGop', 'PHOI')).toBe(phoi0 + 1);
      // gắn xưởng cho người còn lại -> về số cũ
      ok(
        await c.call('qlsx', 'patch', `/floor/workers/${a.id}`, {
          workshopId: c.wa.id.toString(),
        }),
      );
      expect(await countOf('tkGop', 'PHOI')).toBe(phoi0);
    });

    it('quyền: thống kê tổ Sơn xem tổ Phôi -> 403; thủ kho thường / công nhân / QLSX -> 403; không đăng nhập -> 401; tổ sai -> 400 câu Việt', async () => {
      const denied = await c.call('tkSon', 'get', `${ENTRY}/workers/unassigned-count?stage=PHOI`);
      expect(denied.status).toBe(403);
      expect(await countOf('tkSon', 'SON')).toBeGreaterThanOrEqual(0);
      for (const who of ['thuKho', 'A1', 'qlsxA', 'kcs'] as const) {
        const res = await c.call(who, 'get', `${ENTRY}/workers/unassigned-count?stage=PHOI`);
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
      }
      const anon = await request(server()).get(
        `/api/v1${ENTRY}/workers/unassigned-count?stage=PHOI`,
      );
      expect(anon.status).toBe(401);
      for (const q of ['stage=KCS', 'stage=', '']) {
        const res = await c.call('tkGop', 'get', `${ENTRY}/workers/unassigned-count?${q}`);
        expect({ q, status: res.status }).toEqual({ q, status: 400 });
        expect(messageOf(res)).toContain('Chỉ chọn tổ Phôi, Hàn, Sơn');
      }
    });
  });

  // ===============================================================================================
  describe('U4: context máy có receiveState', () => {
    interface Ctx {
      pi: {
        materials: Array<{
          materialId: string;
          hasReceivedSteel: boolean;
          receiveState: 'NOT_ISSUED' | 'TO_RECEIVE' | 'RECEIVED';
          toReceiveIssueIds: string[];
        }>;
      } | null;
    }
    const entryCtx = async (piId: bigint) => {
      const res = await c.call(
        'tkGop',
        'get',
        `${ENTRY}/workstations/${c.machines.L1.id}/context?productionInvoiceId=${piId}`,
      );
      expect({ status: res.status, msg: messageOf(res) }).toMatchObject({ status: 200 });
      return dataOf<Ctx>(res);
    };
    const scanCtx = async (piId: bigint) => {
      const res = await c.call(
        'A1',
        'get',
        `/floor/scan/${c.machines.L1.token}?productionInvoiceId=${piId}`,
      );
      expect(res.status).toBe(200);
      return dataOf<Ctx>(res);
    };
    const steel = (d: Ctx) => d.pi?.materials.find((m) => m.materialId === c.w.steelId.toString());

    it('kho chưa xuất -> NOT_ISSUED; lô ISSUED chưa nhận -> TO_RECEIVE + id lô (theo thứ tự xuất); nhận xong -> RECEIVED (cả context thống kê và màn quét)', async () => {
      await c.setSwitch('A', true);
      const w = await c.newCutWorld({ issues: 0 });

      let d = await entryCtx(w.piId);
      expect(steel(d)).toMatchObject({
        hasReceivedSteel: false,
        receiveState: 'NOT_ISSUED',
        toReceiveIssueIds: [],
      });

      const mk = (barCount: number) =>
        c.prisma.steelIssue.create({
          data: {
            productionInvoiceId: w.piId,
            materialId: c.w.steelId,
            barLengthMm: 6000,
            barCount,
            issuedById: c.userIds.admin,
            status: SteelIssueStatus.ISSUED,
          },
        });
      const i1 = await mk(5);
      const i2 = await mk(7);
      d = await entryCtx(w.piId);
      expect(steel(d)).toMatchObject({
        hasReceivedSteel: false,
        receiveState: 'TO_RECEIVE',
        toReceiveIssueIds: [i1.id.toString(), i2.id.toString()],
      });

      // nhận lô 1: đã có lô nhận -> RECEIVED (như cũ), lô 2 không còn nằm ở trạng thái chờ của loại sắt đã nhận
      await c.prisma.steelIssue.update({
        where: { id: i1.id },
        data: {
          status: SteelIssueStatus.RECEIVED,
          receivedAt: new Date(),
          receivedById: c.userIds.A1,
          receivedBarCount: 5,
        },
      });
      d = await entryCtx(w.piId);
      expect(steel(d)).toMatchObject({ hasReceivedSteel: true, receiveState: 'RECEIVED' });

      // màn quét QR của công nhân cùng hàm dựng
      await c.setSwitch('A', false);
      const scan = await scanCtx(w.piId);
      expect(steel(scan)).toMatchObject({ hasReceivedSteel: true, receiveState: 'RECEIVED' });
    });

    it('lệnh đã nhận đủ sắt từ đầu (newCutWorld mặc định) -> RECEIVED, toReceiveIssueIds rỗng', async () => {
      await c.setSwitch('A', true);
      const w = await c.newCutWorld();
      const d = await entryCtx(w.piId);
      expect(steel(d)).toMatchObject({
        hasReceivedSteel: true,
        receiveState: 'RECEIVED',
        toReceiveIssueIds: [],
      });
    });
  });
});

function ok(res: request.Response): void {
  expect({ status: res.status, msg: messageOf(res) }).toMatchObject({ status: 200 });
}
