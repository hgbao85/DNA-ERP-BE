import { PlanFormStatus } from '../src/generated/prisma/client';
import { ApiEnvelope } from './api-envelope.type';
import { bodyText, messageOf } from './integration/ck-dg-ghi-ten.fixture';
import { ManSepCtx, createManSepCtx } from './integration/man-sep.fixture';

/**
 * Gói màn Sếp - quyền + hợp đồng qua HTTP thật (AppModule + supertest, DB test): 3 route mới (approval-preview, boss/overview,
 * boss/rejections) + gửi lại tin sáng + chặn số bộ / cont + từ chối / duyệt SKU của Giám đốc. Câu lỗi đúng nguyên văn hợp đồng.
 */
jest.setTimeout(180_000);

const FORBID_BOSS = 'Chỉ Giám đốc hoặc Admin xem được phần này';

describe('Gói màn Sếp - quyền và hợp đồng HTTP (e2e, DB test thật)', () => {
  let m: ManSepCtx;
  const tag = `msq-${Date.now()}`;

  beforeAll(async () => {
    m = await createManSepCtx(tag);
  });

  afterAll(async () => {
    if (m) await m.cleanup();
  });

  const get = (who: string, path: string) => m.c.call(who, 'get', path);
  const data = <T>(res: { body: unknown }): T => (res.body as ApiEnvelope<T>).data;

  describe('GET /production-invoices/:id/approval-preview', () => {
    let l: Awaited<ReturnType<ManSepCtx['mkLenh']>>;
    let wireCode: string;

    beforeAll(async () => {
      const wire = await m.mkMaterial('QW', 'm', { wastePct: 5 });
      wireCode = wire.code;
      await m.L.stock(wire.id, m.L.wsX.phoiWhId, 10);
      l = await m.mkLenh({
        workshopId: m.L.wsX.id,
        skus: [{ qty: 40, consumables: [{ materialId: wire.id, qtyPerPiece: 1 }] }],
      });
    });

    it('Giám đốc và Admin -> 200, đúng số (Mua thêm 32) và đủ dạng dữ liệu', async () => {
      for (const who of ['boss', 'admin']) {
        const res = await get(who, `/production-invoices/${l.piId}/approval-preview`);
        expect({ who, status: res.status, body: bodyText(res).slice(0, 200) }).toMatchObject({
          who,
          status: 200,
        });
        const d = data<{
          piId: string;
          displayCode: string;
          nonSteel: { rows: Array<Record<string, unknown>>; errors: unknown[]; allEnough: boolean };
        }>(res);
        expect(d.displayCode).toBe(l.code);
        expect(d.nonSteel.rows[0]).toMatchObject({
          materialCode: wireCode,
          needQty: 40,
          availableQty: 10,
          buyQty: 32,
          estimate: true,
        });
        // AC-1.5: không có khoá giá / tiền / nhà cung cấp ở bất kỳ tầng nào.
        const keys: string[] = [];
        const walk = (v: unknown): void => {
          if (Array.isArray(v)) v.forEach(walk);
          else if (v && typeof v === 'object') {
            for (const [k, x] of Object.entries(v)) {
              keys.push(k);
              walk(x);
            }
          }
        };
        walk(res.body);
        expect(keys.filter((k) => /price|amount|cost|supplier|ncc|total/i.test(k))).toEqual([]);
      }
    });

    it('KHSX / QLSX / Mua hàng / Sales -> 403 (KHSX cũng bị chặn: route chỉ Giám đốc + Admin); không đăng nhập -> 401', async () => {
      for (const who of ['khsx', 'qlsx', 'mua', 'sales']) {
        const res = await get(who, `/production-invoices/${l.piId}/approval-preview`);
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
      }
      for (const who of ['khsx', 'qlsx']) {
        const res = await get(who, `/production-invoices/${l.piId}/approval-preview`);
        expect(messageOf(res)).toBe(FORBID_BOSS);
      }
      const server = m.c.app.getHttpServer() as Parameters<typeof import('supertest')>[0];
      const noAuth = await (
        await import('supertest')
      )
        .default(server)
        .get(`/api/v1/production-invoices/${l.piId}/approval-preview`);
      expect(noAuth.status).toBe(401);
    });

    it('id không phải số -> 400 "Mã lệnh không hợp lệ"; id không có -> 404 "Không tìm thấy lệnh sản xuất"; lệnh đã duyệt hết -> 409 có mã lệnh', async () => {
      const bad = await get('boss', '/production-invoices/abc/approval-preview');
      expect(bad.status).toBe(400);
      expect(messageOf(bad)).toBe('Mã lệnh không hợp lệ');
      const missing = await get('boss', '/production-invoices/9000000000000/approval-preview');
      expect(missing.status).toBe(404);
      expect(messageOf(missing)).toBe('Không tìm thấy lệnh sản xuất');
      const done = await m.mkLenh({ workshopId: m.L.wsX.id, skus: [{ qty: 2 }] });
      await m.approve(done, m.c.ids.boss);
      const conflict = await get('boss', `/production-invoices/${done.piId}/approval-preview`);
      expect(conflict.status).toBe(409);
      expect(messageOf(conflict)).toBe(`Lệnh ${done.code} không còn chờ Giám đốc duyệt`);
    });
  });

  describe('GET /boss/overview, GET /boss/rejections, POST /boss/digest/resend', () => {
    it('overview: Giám đốc + Admin -> 200 có 3 phần; KHSX / QLSX / Mua hàng / Sales -> 403 đúng câu', async () => {
      for (const who of ['boss', 'admin']) {
        const res = await get(who, '/boss/overview');
        expect({ who, status: res.status }).toEqual({ who, status: 200 });
        const d = data<Record<string, unknown>>(res);
        expect(Object.keys(d)).toEqual(
          expect.arrayContaining(['pendingApprovals', 'delivery', 'materialsDue']),
        );
      }
      for (const who of ['khsx', 'qlsx', 'mua', 'sales']) {
        const res = await get(who, '/boss/overview');
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
        expect(messageOf(res)).toBe(FORBID_BOSS);
      }
    });

    it('rejections: Giám đốc + Admin -> 200; KHSX / QLSX -> 403; thiếu kind / from > to -> 400 tiếng Việt', async () => {
      for (const who of ['boss', 'admin']) {
        const res = await get(who, '/boss/rejections?kind=SKU');
        expect({ who, status: res.status }).toEqual({ who, status: 200 });
        expect(data<{ rows: unknown[] }>(res).rows).toBeInstanceOf(Array);
      }
      for (const who of ['khsx', 'qlsx', 'mua']) {
        const res = await get(who, '/boss/rejections?kind=SKU');
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
        expect(messageOf(res)).toBe(FORBID_BOSS);
      }
      const noKind = await get('boss', '/boss/rejections');
      expect(noKind.status).toBe(400);
      const range = await get('boss', '/boss/rejections?kind=LENH&from=2031-03-16&to=2031-03-15');
      expect(range.status).toBe(400);
      expect(messageOf(range)).toMatch(/[À-ỹ]/);
    });

    it('digest/resend: chỉ Admin -> 200; Giám đốc / KHSX -> 403 "Chỉ Admin gửi lại được tin sáng Giám đốc"', async () => {
      const vnToday = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
      m.trackBossDigestDay(vnToday);
      for (const who of ['boss', 'khsx', 'qlsx']) {
        const res = await m.c.call(who, 'post', '/boss/digest/resend');
        expect({ who, status: res.status }).toEqual({ who, status: 403 });
        expect(messageOf(res)).toBe('Chỉ Admin gửi lại được tin sáng Giám đốc');
      }
      const ok = await m.c.call('admin', 'post', '/boss/digest/resend');
      expect(ok.status).toBe(200);
      expect(data<{ dayKey: string }>(ok).dayKey).toBe(vnToday);
    });
  });

  describe('SKU: chặn số bộ / cont + từ chối / duyệt của Giám đốc qua HTTP', () => {
    it('AC-6.1 / 6.2: xác nhận chi tiết khi load cont trống -> 400 đúng câu có mã SKU; người làm định mức nhập load cont (PATCH) -> xác nhận lại 200, SKU sang chờ Giám đốc', async () => {
      const pf = await m.mkPlanForm({ manhForwarded: true });

      const blocked = await m.c.call('khsx', 'post', `/skus/${pf.id}/approve-detail`);
      expect(blocked.status).toBe(400);
      expect(messageOf(blocked)).toContain(`SKU ${pf.skuCode} chưa có số bộ / cont`);
      expect((await m.c.prisma.planForm.findUniqueOrThrow({ where: { id: pf.id } })).status).toBe(
        PlanFormStatus.IN_PROGRESS,
      );

      const noRole = await m.c.call('sales', 'patch', `/skus/${pf.id}/container-load`, {
        loadContManual: 40,
      });
      expect(noRole.status).toBe(403);
      const set = await m.c.call('spec', 'patch', `/skus/${pf.id}/container-load`, {
        loadContManual: 40,
      });
      expect(set.status).toBe(200);

      const ok = await m.c.call('khsx', 'post', `/skus/${pf.id}/approve-detail`);
      expect({ status: ok.status, body: bodyText(ok).slice(0, 200) }).toMatchObject({
        status: 201,
      });
      expect((await m.c.prisma.planForm.findUniqueOrThrow({ where: { id: pf.id } })).status).toBe(
        PlanFormStatus.WAITING_BOSS_APPROVAL,
      );
    });

    it('Từ chối: KHSX -> 403; Giám đốc -> 201 và ghi lịch sử (đọc lại qua /boss/rejections); gọi lại lần 2 -> 409 (không ghi dòng thứ 2)', async () => {
      const pf = await m.mkPlanForm({
        status: PlanFormStatus.WAITING_BOSS_APPROVAL,
        manhForwarded: true,
        detailForwarded: true,
      });

      const denied = await m.c.call('khsx', 'post', `/skus/${pf.id}/reject-boss`, { reason: 'x' });
      expect(denied.status).toBe(403);
      const ok = await m.c.call('boss', 'post', `/skus/${pf.id}/reject-boss`, {
        reason: 'Sai màu',
      });
      expect({ status: ok.status, body: bodyText(ok).slice(0, 200) }).toMatchObject({
        status: 201,
      });
      const again = await m.c.call('boss', 'post', `/skus/${pf.id}/reject-boss`, {
        reason: 'Sai màu',
      });
      expect(again.status).toBe(409);

      expect(await m.c.prisma.bossRejection.count({ where: { planFormId: pf.id } })).toBe(1);
      const list = data<{
        rows: Array<{ skus: Array<{ skuCode: string }>; reason: string | null }>;
      }>(await get('boss', '/boss/rejections?kind=SKU'));
      expect(list.rows.find((r) => r.skus[0]?.skuCode === pf.skuCode)?.reason).toBe('Sai màu');
    });

    it('Duyệt SKU: thiếu header Idempotency-Key -> 400; gửi lặp cùng khoá -> cùng kết quả, SKU duyệt 1 lần', async () => {
      const pf = await m.mkPlanForm({
        status: PlanFormStatus.WAITING_BOSS_APPROVAL,
        manhForwarded: true,
        detailForwarded: true,
      });
      const key = `ms-${tag}-${pf.id}`;

      const noKey = await m.c.call('boss', 'post', `/skus/${pf.id}/approve`);
      expect(noKey.status).toBe(400);
      expect(messageOf(noKey)).toBe('Header Idempotency-Key là bắt buộc');
      const first = await m.c.call('boss', 'post', `/skus/${pf.id}/approve`, undefined, {
        'Idempotency-Key': key,
      });
      const second = await m.c.call('boss', 'post', `/skus/${pf.id}/approve`, undefined, {
        'Idempotency-Key': key,
      });

      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect((await m.c.prisma.planForm.findUniqueOrThrow({ where: { id: pf.id } })).status).toBe(
        PlanFormStatus.APPROVED,
      );
    });
  });
});
