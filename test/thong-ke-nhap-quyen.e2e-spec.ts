import {
  CutWorld,
  ENTRY,
  MSG,
  TkCtx,
  TkWho,
  bodyText,
  createTkCtx,
  cutBody,
  dataOf,
  entryReport,
  messageOf,
  pieceBody,
  scanReport,
} from './integration/thong-ke-nhap.fixture';

/**
 * HT1 - gói 2 (thống kê nhập thay): ma trận VAI x ROUTE qua HTTP thật + hợp đồng route `/floor/entry/*` (kế hoạch test QA 08/12/2026,
 * mục 4 + 6). Vai tạo THEO hằng số `ROLE_GRANTS` (không tự liệt kê quyền). Mỗi ca gắn mã AC:
 *  AC1  xưởng thử của fixture ghim TẮT (09/12: xưởng thật mới tạo mặc định BẬT); scope của thống kê trả xưởng đều tắt
 *  AC4  GET /floor/my-mode: A1 (xưởng bật) canReport=false + lý do; B1 (xưởng tắt) true
 *  AC6/7/8 scope, danh sách máy, danh sách công nhân (đủ / thiếu từng người, chỉ id + tên), kiểm người làm (400)
 *  AC16 chống trùng: cùng khoá khác công nhân / khác số -> 422; giống hệt -> trả kết quả cũ; màn quét giữ câu cũ
 *  AC23 PATCH /workshops/:id/stats-entry: chỉ Admin; bật ghi AuditLog; TẮT -> 400 (09/12: mọi xưởng đã chuyển sang thống kê nhập)
 *  AC30 quyền /floor/entry/*: chỉ tài khoản có statsStages + Admin; bỏ statsStages -> lời gọi kế tiếp 403 ngay
 *  AC35 GET /floor/entry/recent: lọc xưởng + tổ, limit
 *  AC36 GET /floor/my-output đọc theo người làm (A1 thấy lần nhập thay "nhập bởi", không thấy lần của A2; B1 xưởng tắt vẫn thấy)
 *  D4   câu 403: kiểm bằng câu hợp đồng - nếu guard quyền module chặn trước service thì ca đỏ ở đây để Lead quyết
 * Chưa phủ ở file này: route nhập tay /floor/entry/manual/* (IT3), cờ palletOnly (cần pallet), route Admin gán statsStages / xưởng công nhân
 * (D7c: đường dẫn chưa chốt - dùng prisma để đổi statsStages).
 */
jest.setTimeout(120_000);

const NOT_STATS: TkWho[] = [
  'thuKho',
  'qlsx',
  'qlsxA',
  'khsx',
  'kcs',
  'boss',
  'phoiStaff',
  'hanStaff',
  'sonStaff',
  'A1',
  'B1',
];

describe('Thống kê nhập thay: quyền + hợp đồng route /floor/entry (HT1, e2e + DB test thật)', () => {
  let c: TkCtx;

  beforeAll(async () => {
    c = await createTkCtx('ht1');
  }, 180_000);

  afterEach(async () => {
    if (c) {
      await c.setSwitch('A', false);
      await c.setSwitch('B', false);
      await c.prisma.user.update({
        where: { id: c.userIds.tkp2 },
        data: { statsStages: ['PHOI'] },
      });
    }
  });

  afterAll(async () => {
    if (c) await c.cleanup();
  }, 120_000);

  const hanWorld = async (): Promise<CutWorld> => {
    const w = await c.newCutWorld({ allocate: false });
    await c.seedPhoiPass(w);
    return w;
  };
  const get = (who: TkWho, path: string) => c.call(who, 'get', path);

  interface ScopeBody {
    stages: string[];
    isAdmin: boolean;
    workshops: Array<{ id: string; statsEntryEnabled: boolean }>;
  }

  // ===================================================================================
  it('AC1 + AC6 + AC30: scope — Admin isAdmin, TK gộp [PHOI, HAN], TK Sơn [SON]; xưởng thử của fixture (ghim TẮT; xưởng thật mới tạo mặc định BẬT) công tắc TẮT; mọi tài khoản khác 403 đúng câu', async () => {
    const admin = await get('admin', `${ENTRY}/scope`);
    expect(admin.status).toBe(200);
    expect(dataOf<ScopeBody>(admin).isAdmin).toBe(true);
    const gop = await get('tkGop', `${ENTRY}/scope`);
    expect(gop.status).toBe(200);
    expect(new Set(dataOf<ScopeBody>(gop).stages)).toEqual(new Set(['PHOI', 'HAN']));
    expect(dataOf<ScopeBody>(gop).isAdmin).toBe(false);
    const son = await get('tkSon', `${ENTRY}/scope`);
    expect(son.status).toBe(200);
    expect(dataOf<ScopeBody>(son).stages).toEqual(['SON']);
    const ours = dataOf<ScopeBody>(gop).workshops.filter((w) =>
      [c.wa.id.toString(), c.wb.id.toString()].includes(w.id),
    );
    expect(ours).toHaveLength(2);
    expect(ours.every((w) => w.statsEntryEnabled === false)).toBe(true);
    await c.setSwitch('A', true);
    const after = dataOf<ScopeBody>(await get('tkGop', `${ENTRY}/scope`));
    expect(after.workshops.find((w) => w.id === c.wa.id.toString())?.statsEntryEnabled).toBe(true);
    expect(after.workshops.find((w) => w.id === c.wb.id.toString())?.statsEntryEnabled).toBe(false);
    for (const who of NOT_STATS) {
      const res = await get(who, `${ENTRY}/scope`);
      expect([who, res.status]).toEqual([who, 403]);
      expect([who, messageOf(res)]).toEqual([who, expect.stringContaining(MSG.notStats)]);
    }
  });

  it('AC7: /workstations?WA&PHOI = {L1, T1, U1, P1} kèm kind / processStep / cutMachineType (không L2 tắt, HA1, LB1, SR1); ?WA&HAN = {HA1}; ?WB&SON = []; sai tổ -> 403 đúng câu', async () => {
    await c.setSwitch('A', true);
    await c.setSwitch('B', true);
    interface Ws {
      id: string;
      name: string;
      kind: string;
      processStep: string | null;
      cutMachineType: string | null;
    }
    const list = async (who: TkWho, ws: bigint, stage: string) =>
      get(who, `${ENTRY}/workstations?workshopId=${ws}&stage=${stage}`);
    const phoi = await list('tkGop', c.wa.id, 'PHOI');
    expect(phoi.status).toBe(200);
    const items = dataOf<Ws[]>(phoi);
    const idOf = (m: keyof TkCtx['machines']) => c.machines[m].id.toString();
    expect(new Set(items.map((i) => i.id))).toEqual(
      new Set([idOf('L1'), idOf('T1'), idOf('U1'), idOf('P1')]),
    );
    expect(items.find((i) => i.id === idOf('L1'))).toMatchObject({
      kind: 'CUT',
      cutMachineType: 'laser',
    });
    expect(items.find((i) => i.id === idOf('T1'))).toMatchObject({
      kind: 'CUT',
      cutMachineType: 'tu_dong',
    });
    expect(items.find((i) => i.id === idOf('U1'))).toMatchObject({
      kind: 'STEP',
      processStep: 'UON',
    });
    expect(items.find((i) => i.id === idOf('P1'))).toMatchObject({ kind: 'PIECE' });
    const han = dataOf<Ws[]>(await list('tkGop', c.wa.id, 'HAN'));
    expect(han.map((i) => i.id)).toEqual([idOf('HA1')]);
    expect(dataOf<Ws[]>(await list('tkSon', c.wb.id, 'SON'))).toEqual([]);
    const denied = await list('tkSon', c.wa.id, 'PHOI');
    expect(denied.status).toBe(403);
    expect(messageOf(denied)).toContain(MSG.stageDenied('Phôi'));
    const deniedSon = await list('tkGop', c.wa.id, 'SON');
    expect(deniedSon.status).toBe(403);
    expect(messageOf(deniedSon)).toContain(MSG.stageDenied('Sơn'));
    expect((await list('admin', c.wa.id, 'PHOI')).status).toBe(200);
    for (const who of NOT_STATS) {
      const res = await list(who, c.wa.id, 'PHOI');
      expect([who, res.status]).toEqual([who, 403]);
    }
  });

  it('AC8: /workers?WA&PHOI = A1, A2 (+ A4 đang bị khoá tạm, A5 chưa đặt PIN theo Q10); không A3 (bị khoá), H1, B1, N1; chỉ id / tên / username (không trường mật khẩu, PIN)', async () => {
    await c.setSwitch('A', true);
    interface W {
      id: string;
      fullName: string;
      username: string;
      [k: string]: unknown;
    }
    const res = await get('tkGop', `${ENTRY}/workers?workshopId=${c.wa.id}&stage=PHOI`);
    expect(res.status).toBe(200);
    const items = dataOf<W[]>(res);
    const ids = new Set(items.map((i) => i.id));
    for (const who of ['A1', 'A2', 'A4', 'A5'] as const)
      expect([who, ids.has(c.userIds[who])]).toEqual([who, true]);
    for (const who of ['A3', 'H1', 'H2', 'B1', 'N1', 'S1', 'tkGop'] as const) {
      expect([who, ids.has(c.userIds[who])]).toEqual([who, false]);
    }
    for (const i of items) {
      expect(Object.keys(i).sort()).toEqual(['fullName', 'id', 'username']);
    }
    expect(bodyText(res)).not.toMatch(/password|pin|hash/i);
    const hanWorkers = dataOf<W[]>(
      await get('tkGop', `${ENTRY}/workers?workshopId=${c.wa.id}&stage=HAN`),
    );
    expect(new Set(hanWorkers.map((i) => i.id))).toEqual(new Set([c.userIds.H1, c.userIds.H2]));
    const son = dataOf<W[]>(await get('tkSon', `${ENTRY}/workers?workshopId=${c.wa.id}&stage=SON`));
    expect(son.map((i) => i.id)).toEqual([c.userIds.S1]);
    for (const who of NOT_STATS) {
      expect([
        who,
        (await get(who, `${ENTRY}/workers?workshopId=${c.wa.id}&stage=PHOI`)).status,
      ]).toEqual([who, 403]);
    }
  });

  it('AC8: nhập với workerId sai -> 400 đúng câu (công nhân tổ Hàn / xưởng khác / chưa gắn xưởng / bị khoá / id lạ / id QLSX), không ghi gì, không 500', async () => {
    const w = await c.newCutWorld();
    await c.setSwitch('A', true);
    const cases: Array<[string, string, string]> = [
      ['H1', c.userIds.H1, 'không thuộc tổ Phôi'],
      ['B1', c.userIds.B1, 'không thuộc tổ Phôi'],
      ['N1', c.userIds.N1, 'không thuộc tổ Phôi'],
      ['A3', c.userIds.A3, 'đã bị khoá'],
      ['id lạ', 'khong-co-nguoi-nay', ''],
      ['QLSX', c.userIds.qlsx, ''],
    ];
    for (const [label, workerId, text] of cases) {
      const res = await entryReport(
        c,
        'tkGop',
        'L1',
        cutBody(c, w, [{ spec: 'spec441', qty: 1 }], workerId),
      );
      expect([label, res.status]).toEqual([label, 400]);
      if (text) expect(messageOf(res)).toContain(text);
    }
    const noWorker = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 1 }]),
    );
    expect(noWorker.status).toBe(400);
    expect(messageOf(noWorker)).toContain(MSG.pickWorker);
    expect(await c.prisma.floorReport.count({ where: { productionInvoiceId: w.piId } })).toBe(0);
  });

  it('AC6 + AC23 + AC30: POST /workstations/:id/reports — Admin / TK gộp / TKP2 được ghi máy WA (201); TK Sơn máy Phôi 403 "tổ Phôi"; máy WB (tắt) 400 "chưa bật"; thiếu Idempotency-Key 400; vai khác 403', async () => {
    const w = await c.newCutWorld();
    const hw = await hanWorld();
    const wbWorld = await c.newCutWorld({ ws: 'B' });
    await c.setSwitch('A', true);
    const body = (who: 'A1' | 'A2') => cutBody(c, w, [{ spec: 'spec441', qty: 1 }], c.userIds[who]);
    for (const who of ['admin', 'tkGop', 'tkp2'] as const) {
      const res = await entryReport(c, who, 'L1', body('A1'));
      expect([who, res.status]).toEqual([who, 201]);
    }
    const hanOk = await entryReport(
      c,
      'tkGop',
      'HA1',
      pieceBody(hw, c.w.pieceHan, 1, c.userIds.H1),
    );
    expect(hanOk.status).toBe(201);
    const hanNo = await entryReport(c, 'tkp2', 'HA1', pieceBody(hw, c.w.pieceHan, 1, c.userIds.H1));
    expect(hanNo.status).toBe(403);
    expect(messageOf(hanNo)).toContain(MSG.stageDenied('Hàn'));
    const sonOnPhoi = await entryReport(c, 'tkSon', 'L1', body('A1'));
    expect(sonOnPhoi.status).toBe(403);
    expect(messageOf(sonOnPhoi)).toContain(MSG.stageDenied('Phôi'));
    const sonPoint = await entryReport(
      c,
      'tkSon',
      'SA1',
      pieceBody(hw, c.w.pieceHan, 1, c.userIds.S1),
    );
    expect(sonPoint.status).not.toBe(403); // được vào điểm Sơn (lệnh thử không có mảnh Sơn nên có thể 400 / 409)
    for (const who of ['admin', 'tkGop'] as const) {
      const off = await entryReport(
        c,
        who,
        'LB1',
        cutBody(c, wbWorld, [{ spec: 'spec441', qty: 1 }], c.userIds.B1),
      );
      expect([who, off.status]).toEqual([who, 400]);
      expect(messageOf(off)).toContain(MSG.notEnabled(c.wb.name));
    }
    for (const who of ['admin', 'tkGop'] as const) {
      const noKey = await c.call(
        who,
        'post',
        `${ENTRY}/workstations/${c.machines.L1.id}/reports`,
        body('A2'),
      );
      expect([who, noKey.status]).toEqual([who, 400]);
    }
    const before = await c.prisma.floorReport.count({ where: { productionInvoiceId: w.piId } });
    expect(before).toBe(3);
    for (const who of NOT_STATS) {
      const res = await entryReport(c, who, 'L1', body('A2'));
      expect([who, res.status]).toEqual([who, 403]);
    }
    expect(await c.prisma.floorReport.count({ where: { productionInvoiceId: w.piId } })).toBe(
      before,
    );
  });

  it('AC30: bỏ statsStages của TKP2 -> lời gọi kế tiếp 403 ngay (đọc DB mỗi lần, không chờ token / bộ nhớ quyền)', async () => {
    await c.setSwitch('A', true);
    expect((await get('tkp2', `${ENTRY}/scope`)).status).toBe(200);
    await c.prisma.user.update({ where: { id: c.userIds.tkp2 }, data: { statsStages: [] } });
    const res = await get('tkp2', `${ENTRY}/scope`);
    expect(res.status).toBe(403);
    expect(messageOf(res)).toContain(MSG.notStats);
    await c.prisma.user.update({ where: { id: c.userIds.tkp2 }, data: { statsStages: ['HAN'] } });
    expect((await get('tkp2', `${ENTRY}/workers?workshopId=${c.wa.id}&stage=PHOI`)).status).toBe(
      403,
    );
  });

  it('AC23 (đổi 09/12): PATCH /workshops/:id/stats-entry — chỉ Admin; bật 200 (ghi AuditLog + người / giờ đổi); TẮT -> 400 "Mọi xưởng đã chuyển sang thống kê nhập - không tắt được", cột giữ nguyên, công nhân vẫn bị chặn báo; vai khác 403', async () => {
    const w = await c.newCutWorld();
    for (const who of [
      'qlsx',
      'qlsxA',
      'tkGop',
      'kcs',
      'khsx',
      'boss',
      'A1',
      'phoiStaff',
    ] as const) {
      const res = await c.call(who, 'patch', `/workshops/${c.wa.id}/stats-entry`, {
        enabled: true,
      });
      expect([who, res.status]).toEqual([who, 403]);
    }
    // xưởng thử của fixture được ghim TẮT (xưởng thật mới tạo mặc định BẬT)
    expect(
      (await c.prisma.workshop.findUniqueOrThrow({ where: { id: c.wa.id } })).statsEntryEnabled,
    ).toBe(false);
    const on = await c.call('admin', 'patch', `/workshops/${c.wa.id}/stats-entry`, {
      enabled: true,
    });
    expect(on.status).toBe(200);
    expect(bodyText(on)).toMatch(/"statsEntryEnabled":true/);
    const row = await c.prisma.workshop.findUniqueOrThrow({ where: { id: c.wa.id } });
    expect(row.statsEntryEnabled).toBe(true);
    expect(row.statsEntryChangedById).toBe(c.userIds.admin);
    expect(row.statsEntryChangedAt).not.toBeNull();
    const audits = await c.prisma.auditLog.findMany({
      where: { userId: c.userIds.admin, tableName: 'Workshop', recordId: c.wa.id.toString() },
    });
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(audits)).toContain('WORKSHOP_STATS_ENTRY_TOGGLE');
    // lần báo kế tiếp theo trạng thái mới
    const blocked = await scanReport(c, 'A1', 'L1', cutBody(c, w, [{ spec: 'spec441', qty: 1 }]));
    expect(blocked.status).toBe(403);
    // 09/12/2026: không còn tắt được - 400, cột giữ BẬT, công nhân vẫn bị chặn
    const auditsBefore = await c.prisma.auditLog.count({
      where: { tableName: 'Workshop', recordId: c.wa.id.toString() },
    });
    const off = await c.call('admin', 'patch', `/workshops/${c.wa.id}/stats-entry`, {
      enabled: false,
    });
    expect(off.status).toBe(400);
    expect(messageOf(off)).toContain('Mọi xưởng đã chuyển sang thống kê nhập - không tắt được');
    expect(
      (await c.prisma.workshop.findUniqueOrThrow({ where: { id: c.wa.id } })).statsEntryEnabled,
    ).toBe(true);
    expect(
      await c.prisma.auditLog.count({
        where: { tableName: 'Workshop', recordId: c.wa.id.toString() },
      }),
    ).toBe(auditsBefore);
    const stillBlocked = await scanReport(
      c,
      'A1',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 1 }]),
    );
    expect(stillBlocked.status).toBe(403);
  });

  it('AC4: GET /floor/my-mode — A1 (xưởng bật) canReport=false + lý do; B1 (xưởng tắt) true; tài khoản tổ cũ chưa gắn xưởng true (Q8); vai văn phòng 403', async () => {
    await c.setSwitch('A', true);
    interface Mode {
      canReport: boolean;
      reason: string | null;
    }
    const a1 = dataOf<Mode>(await get('A1', '/floor/my-mode').expect(200));
    expect(a1.canReport).toBe(false);
    expect(typeof a1.reason).toBe('string');
    expect((a1.reason ?? '').length).toBeGreaterThan(0);
    // `wsKind` (loại máy, thêm sau gói 2) không thuộc kiểm tra này: chỉ cần được báo + không có lý do chặn.
    expect(dataOf<Mode>(await get('B1', '/floor/my-mode').expect(200))).toMatchObject({
      canReport: true,
      reason: null,
    });
    expect(dataOf<Mode>(await get('phoiStaff', '/floor/my-mode').expect(200)).canReport).toBe(true);
    for (const who of ['admin', 'tkGop', 'tkSon', 'thuKho', 'khsx', 'boss'] as const) {
      expect([who, (await get(who, '/floor/my-mode')).status]).toEqual([who, 403]);
    }
    await c.setSwitch('A', false);
    expect(dataOf<Mode>(await get('A1', '/floor/my-mode').expect(200)).canReport).toBe(true);
  });

  it('AC3 (màn quét) + K11: WA bật — A1 / B1 / tài khoản tổ cũ mở máy WA -> 403 đúng câu (A1) / K4 (B1); khu nhận sắt SR1 vẫn 200 cho A1; vai khác như cũ', async () => {
    await c.setSwitch('A', true);
    const a1 = await get('A1', `/floor/scan/${c.machines.L1.token}`);
    expect(a1.status).toBe(403);
    expect(messageOf(a1)).toContain(MSG.workerBlocked(c.wa.name));
    expect((await get('B1', `/floor/scan/${c.machines.L1.token}`)).status).toBe(403);
    expect((await get('phoiStaff', `/floor/scan/${c.machines.L1.token}`)).status).toBe(403);
    expect((await get('A1', `/floor/scan/${c.machines.SR1.token}`)).status).toBe(200);
    for (const who of ['admin', 'tkGop', 'qlsx', 'kcs', 'boss'] as const) {
      expect([who, (await get(who, `/floor/scan/${c.machines.L1.token}`)).status]).toEqual([
        who,
        403,
      ]);
    }
  });

  it('GET /floor/workers (QLSX, cũ) không đổi: QLSX 200; TK gộp, TK Sơn, công nhân 403', async () => {
    expect((await get('qlsx', '/floor/workers')).status).toBe(200);
    for (const who of ['tkGop', 'tkSon', 'A1', 'thuKho'] as const) {
      expect([who, (await get(who, '/floor/workers')).status]).toEqual([who, 403]);
    }
  });

  // ===================================================================================
  it('AC16: Idempotency-Key — giống hệt trả kết quả cũ (cùng floorReportId, 1 dòng sổ); khác công nhân / khác số -> 422 đúng câu; không ghi thêm', async () => {
    const w = await c.newCutWorld();
    await c.setSwitch('A', true);
    const k = c.key('ht16');
    const first = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
      k,
    );
    expect(first.status).toBe(201);
    const again = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
      k,
    );
    expect(again.status).toBeLessThan(300);
    type E = { entry: { floorReportId: string } };
    expect(dataOf<E>(again).entry.floorReportId).toBe(dataOf<E>(first).entry.floorReportId);
    const otherWorker = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A2),
      k,
    );
    expect(otherWorker.status).toBe(422);
    expect(messageOf(otherWorker)).toContain(MSG.keyReused);
    const otherQty = await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 3 }], c.userIds.A1),
      k,
    );
    expect(otherQty.status).toBe(422);
    expect(messageOf(otherQty)).toContain(MSG.keyReused);
    const otherMachine = await entryReport(
      c,
      'tkGop',
      'T1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
      k,
    );
    expect(otherMachine.status).toBe(422);
    expect(await c.prisma.floorReport.count({ where: { productionInvoiceId: w.piId } })).toBe(1);
  });

  it('AC16 (hồi quy màn quét): khoá dùng lại ở màn quét cho nội dung khác -> 422 câu CŨ "Mã chống trùng ..." (route cũ giữ nguyên)', async () => {
    const w = await c.newCutWorld({ ws: 'B' });
    const k = c.key('ht16s');
    await scanReport(c, 'B1', 'LB1', cutBody(c, w, [{ spec: 'spec441', qty: 1 }]), k).expect(201);
    const reused = await scanReport(
      c,
      'B1',
      'LB1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }]),
      k,
    );
    expect(reused.status).toBe(422);
    expect(messageOf(reused)).toContain('Mã chống trùng của lần gửi này');
  });

  it('AC35: GET /floor/entry/recent — lọc đúng xưởng + tổ, giới hạn limit, lần mới nhất ở trên, có tên người làm / người nhập', async () => {
    const w = await c.newCutWorld();
    const hw = await hanWorld();
    await c.setSwitch('A', true);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 1 }], c.userIds.A1),
    ).expect(201);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A2),
    ).expect(201);
    await entryReport(
      c,
      'tkGop',
      'T1',
      cutBody(c, w, [{ spec: 'spec441', qty: 3 }], c.userIds.A1),
    ).expect(201);
    await entryReport(c, 'tkGop', 'HA1', pieceBody(hw, c.w.pieceHan, 1, c.userIds.H1)).expect(201);
    interface Rec {
      qty: number;
      workerName: string;
      enteredByName: string;
      lsxCode: string;
      workstationName: string;
    }
    const phoi = dataOf<Rec[]>(
      await get('tkGop', `${ENTRY}/recent?workshopId=${c.wa.id}&stage=PHOI&limit=2`).expect(200),
    );
    expect(phoi).toHaveLength(2);
    expect(phoi[0].qty).toBe(3); // mới nhất ở trên
    expect(phoi[1].qty).toBe(2);
    expect(phoi.every((r) => r.lsxCode === w.code)).toBe(true);
    expect(phoi[0].workerName).toContain(c.userName('A1').replace('TK ', ''));
    expect(phoi[0].enteredByName).toContain(c.userName('tkGop').replace('TK ', ''));
    const han = dataOf<Rec[]>(
      await get('tkGop', `${ENTRY}/recent?workshopId=${c.wa.id}&stage=HAN&limit=20`).expect(200),
    );
    expect(han.some((r) => r.lsxCode === hw.code)).toBe(true);
    expect(han.some((r) => r.lsxCode === w.code)).toBe(false);
    for (const who of ['thuKho', 'A1', 'qlsx'] as const) {
      expect([
        who,
        (await get(who, `${ENTRY}/recent?workshopId=${c.wa.id}&stage=PHOI`)).status,
      ]).toEqual([who, 403]);
    }
  });

  it('AC36 + R13: GET /floor/my-output — A1 thấy đúng 2 lần nhập thay cho mình ("nhập bởi" TK gộp), không có lần của A2; B1 (xưởng tắt) vẫn thấy lần tự báo', async () => {
    const w = await c.newCutWorld();
    const wb = await c.newCutWorld({ ws: 'B' });
    await scanReport(c, 'B1', 'LB1', cutBody(c, wb, [{ spec: 'spec441', qty: 2 }])).expect(201);
    await c.setSwitch('A', true);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 1 }], c.userIds.A1),
    ).expect(201);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 2 }], c.userIds.A1),
    ).expect(201);
    await entryReport(
      c,
      'tkGop',
      'L1',
      cutBody(c, w, [{ spec: 'spec441', qty: 4 }], c.userIds.A2),
    ).expect(201);
    const mine = async (who: TkWho, code: string) =>
      dataOf<Array<{ piCode: string }>>(await get(who, '/floor/my-output').expect(200)).filter(
        (r) => r.piCode === code,
      );
    const a1 = await mine('A1', w.code);
    expect(a1).toHaveLength(2);
    expect(JSON.stringify(a1)).toContain(c.userName('tkGop').replace('TK ', ''));
    const a2 = await mine('A2', w.code);
    expect(a2).toHaveLength(1);
    const b1 = await mine('B1', wb.code);
    expect(b1).toHaveLength(1);
    // người nhập (TK gộp) không có số của công nhân ở sổ của mình
    const gop = await get('tkGop', '/floor/my-output');
    if (gop.status === 200) expect(dataOf<unknown[]>(gop)).toHaveLength(0);
  });
});
