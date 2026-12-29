import { randomUUID } from 'node:crypto';
import type { Response } from 'supertest';
import { loadAvailableStockLengths } from '../../src/modules/cutting-proposals/steel-stock-lengths.util';
import { StockLedgerService } from '../../src/modules/stock/stock-ledger.service';
import {
  CountBody,
  ListBody,
  OffcutCtx,
  OffcutLine,
  Who,
  createOffcutCtx,
  dataOf,
  errorNameOf,
  messageOf,
} from './khuc-thua-kho-phoi.fixture';

/**
 * Khúc thừa kho Phôi (`/phoi-offcuts`, quản lý chốt 28/12/2026) trên DB thật, gọi qua HTTP.
 * Mỗi ca dùng chiều dài riêng (nextLen) nên số tồn của ca này không lẫn ca khác.
 */

jest.setTimeout(120_000);

let c: OffcutCtx;
let lenSeq = 1000;
const nextLen = (): number => (lenSeq += 50);

beforeAll(async () => {
  c = await createOffcutCtx();
});
afterAll(async () => {
  await c?.cleanup();
});

const line = (materialId: bigint, stockLengthMm: number, barCount: number): OffcutLine => ({
  materialId: materialId.toString(),
  stockLengthMm,
  barCount,
});
const addBody = (warehouseId: bigint, lines: OffcutLine[], note?: string) => ({
  warehouseId: warehouseId.toString(),
  lines,
  ...(note === undefined ? {} : { note }),
});
const countBody = (
  warehouseId: bigint,
  materialId: bigint,
  stockLengthMm: number,
  countedBarCount: number,
  expectedBarCount: number,
  note = 'đếm lại cuối ca',
): CountBody => ({
  warehouseId: warehouseId.toString(),
  materialId: materialId.toString(),
  stockLengthMm,
  countedBarCount,
  expectedBarCount,
  note,
});

/** Mã HTTP kèm câu lỗi khi không như mong đợi, để dòng đỏ nói được lý do. */
const result = (res: Response): string =>
  res.status < 300 ? String(res.status) : `${res.status} ${messageOf(res)}`;

const addOk = async (
  who: Who,
  warehouseId: bigint,
  lines: OffcutLine[],
  key: string = randomUUID(),
) => {
  const res = await c.add(who, addBody(warehouseId, lines), key);
  expect(result(res)).toBe('201');
  return dataOf<{ saved: number }>(res);
};

const listOk = async (who: Who): Promise<ListBody> => {
  const res = await c.list(who);
  expect(result(res)).toBe('200');
  return dataOf<ListBody>(res);
};

const rowOf = (body: ListBody, warehouseId: bigint, materialId: bigint, len: number) =>
  body.rows.find(
    (r) =>
      r.warehouseId === warehouseId.toString() &&
      r.materialId === materialId.toString() &&
      r.stockLengthMm === len,
  );

const ENGLISH_FIELDS =
  /materialId|stockLengthMm|barCount|warehouseId|countedBarCount|expectedBarCount|\blines\b|\bnote\b|must |should /;
const VIETNAMESE = /[À-ỹ]/;

const availableOf = async (materialId: bigint, workshopId: bigint) =>
  (
    await loadAvailableStockLengths(
      c.prisma,
      [materialId],
      { minMm: 50, maxMm: 20000, standardLengths: [6000] },
      workshopId,
    )
  ).get(materialId.toString()) ?? [];

describe('1. Nhập khúc thừa: tồn, sổ kho, GET, phần tính cắt', () => {
  it('2 loại sắt x vài chiều dài: tồn đúng ô, sổ kho ADJUST đối ứng kho cân đối, đúng người ghi', async () => {
    const { v15, h25, nullSub } = c.steel;
    const [l1, l2, l3] = [nextLen(), nextLen(), nextLen()];
    const lines = [line(v15, l1, 3), line(v15, l2, 2), line(h25, l1, 5), line(nullSub, l3, 1)];
    const res = await c.add('statsA', addBody(c.wa.phoiWhId, lines, '  cuối ca  '), randomUUID());
    expect(result(res)).toBe('201');
    expect(dataOf(res)).toEqual({ saved: 4 });

    expect(await c.qtyOf(c.wa.phoiWhId, v15, l1)).toBe(3);
    expect(await c.qtyOf(c.wa.phoiWhId, v15, l2)).toBe(2);
    expect(await c.qtyOf(c.wa.phoiWhId, h25, l1)).toBe(5);
    expect(await c.qtyOf(c.wa.phoiWhId, nullSub, l3)).toBe(1);
    expect(await c.qtyOf(c.wb.phoiWhId, v15, l1)).toBe(0);

    const rows = await c.ledgerOf({ stockLengthMm: { in: [l1, l2, l3] } });
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(r.refType).toBe('ADJUST');
      expect(r.fromWarehouseId).toBe(c.adjustWhId);
      expect(r.toWarehouseId).toBe(c.wa.phoiWhId);
      expect(r.createdById).toBe(c.users.statsA);
      expect(r.note).toBe('Khúc thừa giữ lại: cuối ca');
      expect(r.idempotencyKey).toContain(':offcut:');
    }

    const body = await listOk('statsA');
    expect(rowOf(body, c.wa.phoiWhId, v15, l1)).toMatchObject({
      warehouseCode: c.wa.phoiWhCode,
      warehouseName: 'Kho Phoi A',
      qty: 3,
      heldQty: 0,
      canCount: true,
      label: expect.stringContaining('· 15x15') as unknown,
    });
    expect(rowOf(body, c.wa.phoiWhId, h25, l1)).toMatchObject({ qty: 5, canCount: true });
    // Ô chọn loại sắt: chỉ sắt phần mềm đang dùng, kho mặc định là kho Phôi.
    const ids = body.steels.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining([v15, h25, nullSub].map(String)));
    for (const bad of ['selfCalc', 'notSteel', 'inactive', 'deleted', 'outKho'] as const) {
      expect([bad, ids.includes(c.steel[bad].toString())]).toEqual([bad, false]);
    }
    // Cùng loại sắt thì cây dài xếp trước.
    const v15Lengths = body.rows
      .filter((r) => r.materialId === v15.toString())
      .map((r) => r.stockLengthMm);
    expect(v15Lengths).toEqual([...v15Lengths].sort((a, b) => b - a));
  });

  it('phần tính cắt thấy đúng cây lẻ ở đúng xưởng, đã trừ phần đang giữ; GET báo heldQty', async () => {
    const material = c.steel.h25;
    const [la, lb] = [nextLen(), nextLen()];
    await addOk('admin', c.wa.phoiWhId, [line(material, la, 7)]);
    await addOk('admin', c.wb.phoiWhId, [line(material, lb, 4)]);
    await c.hold(c.wa.phoiWhId, material, la, 3);

    const inA = await availableOf(material, c.wa.id);
    expect(inA).toContainEqual({ length: la, count: 4 });
    expect(inA.map((x) => x.length)).not.toContain(lb);
    const inB = await availableOf(material, c.wb.id);
    expect(inB).toContainEqual({ length: lb, count: 4 });
    expect(inB.map((x) => x.length)).not.toContain(la);

    expect(rowOf(await listOk('admin'), c.wa.phoiWhId, material, la)).toMatchObject({
      qty: 7,
      heldQty: 3,
    });
  });

  it('GET không liệt kê cây chuẩn, sắt không phải phần mềm, kho xưởng gia công ngoài, ô tồn 0', async () => {
    const len = nextLen();
    await c.openingBars(c.wa.phoiWhId, c.steel.v15, 6000, 9);
    await c.openingBars(c.wa.phoiWhId, c.steel.selfCalc, len, 2);
    await c.openingBars(c.wa.phoiWhId, c.steel.notSteel, len, 2);
    await c.openingBars(c.wc.phoiWhId, c.steel.v15, len, 2);
    await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 1)]);
    expect(result(await c.count('admin', countBody(c.wa.phoiWhId, c.steel.v15, len, 0, 1)))).toBe(
      '204',
    );

    const body = await listOk('admin');
    expect(rowOf(body, c.wa.phoiWhId, c.steel.v15, 6000)).toBeUndefined();
    expect(rowOf(body, c.wa.phoiWhId, c.steel.selfCalc, len)).toBeUndefined();
    expect(rowOf(body, c.wa.phoiWhId, c.steel.notSteel, len)).toBeUndefined();
    expect(rowOf(body, c.wc.phoiWhId, c.steel.v15, len)).toBeUndefined();
    expect(rowOf(body, c.wa.phoiWhId, c.steel.v15, len)).toBeUndefined();
    expect(body.editableWarehouses.map((x) => x.id)).not.toContain(c.wc.phoiWhId.toString());
  });
});

describe('2. Hai dòng trùng loại sắt + chiều dài', () => {
  it('cộng gộp thành 1 bút toán', async () => {
    const len = nextLen();
    const data = await addOk('statsA', c.wa.phoiWhId, [
      line(c.steel.v15, len, 3),
      line(c.steel.h25, len, 1),
      line(c.steel.v15, len, 4),
    ]);
    expect(data.saved).toBe(2);
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len)).toBe(7);
    const rows = await c.ledgerOf({ stockLengthMm: len, materialId: c.steel.v15 });
    expect(rows.map((r) => r.qty.toNumber())).toEqual([7]);
  });
});

describe('3. Idempotency-Key của lần nhập', () => {
  it('gửi lại cùng khoá cùng nội dung (kể cả đảo thứ tự dòng): 201, không ghi thêm', async () => {
    const len = nextLen();
    const lines = [line(c.steel.v15, len, 2), line(c.steel.h25, len, 6)];
    const key = randomUUID();
    await addOk('statsA', c.wa.phoiWhId, lines, key);
    const before = await c.snapshot();
    expect(await addOk('statsA', c.wa.phoiWhId, lines, key)).toEqual({ saved: 2 });
    expect(await addOk('statsA', c.wa.phoiWhId, [...lines].reverse(), key)).toEqual({ saved: 2 });
    expect(await c.snapshot()).toEqual(before);
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.h25, len)).toBe(6);
  });

  describe('cùng khoá khác nội dung', () => {
    const variants: Record<string, Response> = {};
    let unchanged = false;

    beforeAll(async () => {
      const [len, other] = [nextLen(), nextLen()];
      const { v15, h25 } = c.steel;
      const lines = [line(v15, len, 2), line(h25, len, 6)];
      const key = randomUUID();
      await addOk('admin', c.wa.phoiWhId, lines, key);
      const before = await c.snapshot();
      const send = (who: Who, warehouseId: bigint, l: OffcutLine[]) =>
        c.add(who, addBody(warehouseId, l), key);
      variants['bớt dòng'] = await send('admin', c.wa.phoiWhId, [lines[0]]);
      variants['thêm dòng'] = await send('admin', c.wa.phoiWhId, [...lines, line(v15, other, 1)]);
      variants['đổi số'] = await send('admin', c.wa.phoiWhId, [line(v15, len, 3), lines[1]]);
      variants['đổi chiều dài'] = await send('admin', c.wa.phoiWhId, [
        line(v15, other, 2),
        lines[1],
      ]);
      variants['đổi kho'] = await send('admin', c.wb.phoiWhId, lines);
      variants['người khác'] = await send('keeperA', c.wa.phoiWhId, lines);
      unchanged = JSON.stringify(await c.snapshot()) === JSON.stringify(before);
    });

    it('bị từ chối và tồn / sổ kho không đổi', () => {
      expect(Object.keys(variants)).toHaveLength(6);
      for (const [name, res] of Object.entries(variants)) {
        expect([name, res.status >= 400 && res.status < 500]).toEqual([name, true]);
        expect(messageOf(res)).toMatch(VIETNAMESE);
      }
      expect(unchanged).toBe(true);
    });

    it('mã trả về là 422 như mọi đường dùng Idempotency-Key', () => {
      const statuses = Object.fromEntries(
        Object.entries(variants).map(([name, res]) => [name, `${res.status} ${errorNameOf(res)}`]),
      );
      expect(statuses).toEqual(
        Object.fromEntries(
          Object.keys(variants).map((name) => [name, expect.stringMatching(/^422 /) as unknown]),
        ),
      );
    });
  });

  it('thiếu khoá / khoá toàn khoảng trắng / khoá quá 255 ký tự: 400, không ghi (nhập và đếm lại)', async () => {
    const len = nextLen();
    await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 2)]);
    const before = await c.snapshot();
    for (const key of [null, '   ', 'k'.repeat(256)]) {
      const added = await c.add('admin', addBody(c.wa.phoiWhId, [line(c.steel.v15, len, 1)]), key);
      const counted = await c.count('admin', countBody(c.wa.phoiWhId, c.steel.v15, len, 5, 2), key);
      expect([added.status, counted.status]).toEqual([400, 400]);
      expect(messageOf(added)).toMatch(VIETNAMESE);
      expect(messageOf(counted)).toMatch(VIETNAMESE);
    }
    expect(await c.snapshot()).toEqual(before);
  });
});

describe('4. Đồng thời', () => {
  it('(a) 5 lượt cùng khoá song song: cộng đúng 1 lần, không 500', async () => {
    for (let round = 0; round < 3; round += 1) {
      const len = nextLen();
      const key = randomUUID();
      const body = addBody(c.wa.phoiWhId, [line(c.steel.v15, len, 2), line(c.steel.h25, len, 3)]);
      const all = await Promise.all(Array.from({ length: 5 }, () => c.add('statsA', body, key)));
      expect(all.filter((r) => r.status === 201).length).toBeGreaterThanOrEqual(1);
      for (const r of all) {
        if (r.status === 201) continue;
        expect([r.status, errorNameOf(r)]).toEqual([409, 'IdempotencyKeyInUseException']);
      }
      expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len)).toBe(2);
      expect(await c.qtyOf(c.wa.phoiWhId, c.steel.h25, len)).toBe(3);
      expect(await c.ledgerOf({ stockLengthMm: len })).toHaveLength(2);
      expect(result(await c.add('statsA', body, key))).toBe('201');
      expect(await c.ledgerOf({ stockLengthMm: len })).toHaveLength(2);
    }
  });

  it('(b) 6 lượt khác khoá, cùng ô nhưng đảo thứ tự dòng: không deadlock, tổng đúng', async () => {
    for (let round = 0; round < 3; round += 1) {
      const [l1, l2] = [nextLen(), nextLen()];
      const lines = [
        line(c.steel.v15, l1, 1),
        line(c.steel.v15, l2, 2),
        line(c.steel.h25, l1, 3),
        line(c.steel.h25, l2, 4),
      ];
      const all = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          c.add(
            i % 2 ? 'statsA' : 'admin',
            addBody(c.wa.phoiWhId, i % 2 ? [...lines].reverse() : lines),
          ),
        ),
      );
      expect(all.map(result)).toEqual(Array(6).fill('201'));
      expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, l1)).toBe(6);
      expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, l2)).toBe(12);
      expect(await c.qtyOf(c.wa.phoiWhId, c.steel.h25, l1)).toBe(18);
      expect(await c.qtyOf(c.wa.phoiWhId, c.steel.h25, l2)).toBe(24);
    }
  });

  it('(b2) nhập thêm song song với đếm giảm cùng ô (2 kho dùng chung kho cân đối): không 500, số khớp sổ', async () => {
    for (let round = 0; round < 5; round += 1) {
      const len = nextLen();
      const { v15, h25 } = c.steel;
      await addOk('admin', c.wa.phoiWhId, [line(v15, len, 10), line(h25, len, 10)]);
      const [added, addedB, counted] = await Promise.all([
        c.add('statsA', addBody(c.wa.phoiWhId, [line(h25, len, 1), line(v15, len, 1)])),
        c.add('statsB', addBody(c.wb.phoiWhId, [line(v15, len, 1), line(h25, len, 1)])),
        c.count('keeperA', countBody(c.wa.phoiWhId, v15, len, 4, 10)),
      ]);
      expect([result(added), result(addedB)]).toEqual(['201', '201']);
      expect([204, 409]).toContain(counted.status);
      // Đếm lại thắng trước: 4 + 1 = 5. Nhập trước: đếm bị 409, còn 11.
      expect(await c.qtyOf(c.wa.phoiWhId, v15, len)).toBe(counted.status === 204 ? 5 : 11);
      expect(await c.qtyOf(c.wa.phoiWhId, h25, len)).toBe(11);
      expect(await c.qtyOf(c.wb.phoiWhId, v15, len)).toBe(1);
    }
  });

  it('(c) 2 người đếm lại cùng ô, cùng expectedBarCount: đúng 1 người được, người kia 409', async () => {
    for (let round = 0; round < 8; round += 1) {
      const len = nextLen();
      await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 10)]);
      const [a, b] = await Promise.all([
        c.count('admin', countBody(c.wa.phoiWhId, c.steel.v15, len, 7, 10)),
        c.count('keeperA', countBody(c.wa.phoiWhId, c.steel.v15, len, 14, 10)),
      ]);
      expect([a.status, b.status].sort()).toEqual([204, 409]);
      expect(messageOf(a.status === 409 ? a : b)).toMatch(VIETNAMESE);
      expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len)).toBe(a.status === 204 ? 7 : 14);
      expect(await c.ledgerOf({ stockLengthMm: len })).toHaveLength(2);
    }
  });
});

describe('5. Đếm lại', () => {
  it('tăng, giảm, về 0: đúng chiều bút toán, đúng ghi chú', async () => {
    const len = nextLen();
    const material = c.steel.v15;
    await addOk('admin', c.wa.phoiWhId, [line(material, len, 5)]);
    for (const [counted, expected] of [
      [8, 5],
      [2, 8],
      [0, 2],
    ]) {
      const res = await c.count(
        'statsA',
        countBody(c.wa.phoiWhId, material, len, counted, expected, '  đếm lại  '),
      );
      expect(result(res)).toBe('204');
      expect(await c.qtyOf(c.wa.phoiWhId, material, len)).toBe(counted);
    }
    const rows = (await c.ledgerOf({ stockLengthMm: len })).slice(1);
    expect(rows.map((r) => [r.fromWarehouseId, r.toWarehouseId, r.qty.toNumber(), r.note])).toEqual(
      [
        [c.adjustWhId, c.wa.phoiWhId, 3, 'Đếm lại cây lẻ: 5 → 8. đếm lại'],
        [c.wa.phoiWhId, c.adjustWhId, 6, 'Đếm lại cây lẻ: 8 → 2. đếm lại'],
        [c.wa.phoiWhId, c.adjustWhId, 2, 'Đếm lại cây lẻ: 2 → 0. đếm lại'],
      ],
    );
    for (const r of rows) {
      expect(r.refType).toBe('ADJUST');
      expect(r.createdById).toBe(c.users.statsA);
    }
  });

  it('expectedBarCount sai: 409, không ghi', async () => {
    const len = nextLen();
    await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 5)]);
    const before = await c.snapshot();
    for (const [counted, expected] of [
      [9, 4],
      [1, 6],
      [0, 3],
    ]) {
      const res = await c.count(
        'statsA',
        countBody(c.wa.phoiWhId, c.steel.v15, len, counted, expected),
      );
      expect(res.status).toBe(409);
      expect(messageOf(res)).toMatch(VIETNAMESE);
    }
    expect(await c.snapshot()).toEqual(before);
  });

  it('đếm bằng số cũ: 204 không thêm bút toán; tồn thật đã khác thì 409', async () => {
    const len = nextLen();
    await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 5)]);
    const before = await c.snapshot();
    const same = countBody(c.wa.phoiWhId, c.steel.v15, len, 5, 5);
    expect(result(await c.count('statsA', same))).toBe('204');
    expect(await c.snapshot()).toEqual(before);

    await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 1)]);
    const res = await c.count('statsA', same);
    expect(res.status).toBe(409);
    expect(messageOf(res)).toContain('đang là 6');
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len)).toBe(6);
  });

  it('gửi lại cùng khoá không ghi lần hai; cùng khoá khác số bị từ chối', async () => {
    const len = nextLen();
    await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 5)]);
    const key = randomUUID();
    const body = countBody(c.wa.phoiWhId, c.steel.v15, len, 2, 5);
    expect(result(await c.count('statsA', body, key))).toBe('204');
    const before = await c.snapshot();
    expect(result(await c.count('statsA', body, key))).toBe('204');
    const changed = await c.count('statsA', { ...body, countedBarCount: 1 }, key);
    const otherUser = await c.count('admin', body, key);
    expect([changed.status, otherUser.status].every((s) => s >= 400 && s < 500)).toBe(true);
    expect(await c.snapshot()).toEqual(before);
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len)).toBe(2);
  });

  it('5 lượt đếm cùng khoá song song: ghi đúng 1 lần, không 500', async () => {
    const len = nextLen();
    await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 5)]);
    const key = randomUUID();
    const body = countBody(c.wa.phoiWhId, c.steel.v15, len, 9, 5);
    const all = await Promise.all(Array.from({ length: 5 }, () => c.count('statsA', body, key)));
    expect(all.filter((r) => r.status === 204).length).toBeGreaterThanOrEqual(1);
    expect(all.every((r) => r.status === 204 || r.status === 409)).toBe(true);
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len)).toBe(9);
    expect(await c.ledgerOf({ stockLengthMm: len })).toHaveLength(2);
  });

  it('đếm thấp hơn phần đang giữ: vẫn ghi', async () => {
    const len = nextLen();
    await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 8)]);
    await c.hold(c.wa.phoiWhId, c.steel.v15, len, 6);
    expect(result(await c.count('statsA', countBody(c.wa.phoiWhId, c.steel.v15, len, 2, 8)))).toBe(
      '204',
    );
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len)).toBe(2);
    expect(rowOf(await listOk('statsA'), c.wa.phoiWhId, c.steel.v15, len)).toMatchObject({
      qty: 2,
      heldQty: 6,
    });
    const available = await availableOf(c.steel.v15, c.wa.id);
    expect(available.map((x) => x.length)).not.toContain(len);
  });

  it('dữ liệu đếm sai (ghi chú < 3 ký tự, số âm / lẻ, id chữ, cây chuẩn, không phải sắt phần mềm): 400, không ghi', async () => {
    const len = nextLen();
    const { v15, selfCalc, notSteel } = c.steel;
    await addOk('admin', c.wa.phoiWhId, [line(v15, len, 5)]);
    await c.openingBars(c.wa.phoiWhId, v15, 6000, 1);
    const before = await c.snapshot();
    const ok = countBody(c.wa.phoiWhId, v15, len, 3, 5);
    const { note, ...noNote } = ok;
    expect(note).toBeTruthy();
    const bad: Record<string, unknown> = {
      'ghi chú 2 ký tự': { ...ok, note: 'ab' },
      'ghi chú toàn khoảng trắng': { ...ok, note: '      ' },
      'ghi chú đệm khoảng trắng': { ...ok, note: '  a   ' },
      'thiếu ghi chú': noNote,
      'ghi chú 501 ký tự': { ...ok, note: 'x'.repeat(501) },
      'số đếm âm': { ...ok, countedBarCount: -1 },
      'số đếm lẻ': { ...ok, countedBarCount: 2.5 },
      'số đếm quá lớn': { ...ok, countedBarCount: 100001 },
      'thiếu số đang thấy': { ...ok, expectedBarCount: undefined },
      'id vật tư chữ': { ...ok, materialId: 'abc' },
      'id kho chữ': { ...ok, warehouseId: 'abc' },
      'dài 0': { ...ok, stockLengthMm: 0 },
      'cây chuẩn': countBody(c.wa.phoiWhId, v15, 6000, 0, 1),
      'sắt tự tính': countBody(c.wa.phoiWhId, selfCalc, len, 3, 0),
      'không phải sắt': countBody(c.wa.phoiWhId, notSteel, len, 3, 0),
      'trường lạ': { ...ok, spec: 'x' },
    };
    for (const [name, body] of Object.entries(bad)) {
      const res = await c.count('admin', body);
      expect([name, res.status]).toEqual([name, 400]);
      expect([name, VIETNAMESE.test(messageOf(res))]).toEqual([name, true]);
    }
    expect(await c.snapshot()).toEqual(before);
  });

  it('đếm một ô chưa có cây: 400, không tạo tồn (tránh lách luật bội 50 / 20.000 mm của đường nhập)', async () => {
    const before = await c.snapshot();
    const odd = await c.count('admin', countBody(c.wa.phoiWhId, c.steel.v15, 1237, 3, 0));
    const long = await c.count('admin', countBody(c.wa.phoiWhId, c.steel.v15, 30000, 3, 0));
    const after = await c.snapshot();
    expect({
      odd: odd.status,
      long: long.status,
      tonOdd: await c.qtyOf(c.wa.phoiWhId, c.steel.v15, 1237),
      tonLong: await c.qtyOf(c.wa.phoiWhId, c.steel.v15, 30000),
      doiSoKho: after.ledger.length - before.ledger.length,
    }).toEqual({ odd: 400, long: 400, tonOdd: 0, tonLong: 0, doiSoKho: 0 });
  });

  it('ô cây mua về có chiều dài lẻ (không bội 50) vẫn đếm lại được (hạ về 0)', async () => {
    await c.openingBars(c.wa.phoiWhId, c.steel.h25, 5873, 2);
    expect(
      result(await c.count('keeperA', countBody(c.wa.phoiWhId, c.steel.h25, 5873, 0, 2))),
    ).toBe('204');
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.h25, 5873)).toBe(0);
  });
});

describe('6. Quyền', () => {
  type Box = 'A' | 'B';
  const matrix: { who: Who; editable: Box[]; get: 200 | 403 }[] = [
    { who: 'admin', editable: ['A', 'B'], get: 200 },
    { who: 'keeperA', editable: ['A'], get: 200 },
    { who: 'keeperB', editable: ['B'], get: 200 },
    { who: 'keeperOther', editable: [], get: 200 },
    { who: 'keeperHan', editable: [], get: 200 },
    { who: 'viewerA', editable: [], get: 200 },
    { who: 'statsA', editable: ['A'], get: 200 },
    { who: 'statsB', editable: ['B'], get: 200 },
    { who: 'statsFree', editable: ['A', 'B'], get: 200 },
    { who: 'statsHan', editable: [], get: 200 },
    { who: 'worker', editable: [], get: 403 },
    { who: 'khsx', editable: [], get: 200 },
    { who: 'qlsx', editable: [], get: 200 },
    { who: 'boss', editable: [], get: 200 },
  ];

  it.each(matrix)(
    '$who: GET / nhập / đếm đúng phạm vi $editable',
    async ({ who, editable, get }) => {
      const len = nextLen();
      const material = c.steel.v15;
      const whs = { A: c.wa.phoiWhId, B: c.wb.phoiWhId };
      for (const box of ['A', 'B'] as const) {
        await addOk('admin', whs[box], [line(material, len, 5)]);
      }

      const seen = await c.list(who);
      expect(seen.status).toBe(get);
      if (get === 200) {
        const body = dataOf<ListBody>(seen);
        const mine = body.editableWarehouses
          .map((x) => x.id)
          .filter((id) => [c.wa.phoiWhId, c.wb.phoiWhId, c.wc.phoiWhId].map(String).includes(id));
        expect(mine).toEqual(editable.map((box) => whs[box].toString()));
        if (editable.length === 0) {
          expect(body.editableWarehouses).toEqual([]);
          expect(body.steels).toEqual([]);
          expect(body.rows.filter((r) => r.canCount)).toEqual([]);
        }
        for (const box of ['A', 'B'] as const) {
          const row = rowOf(body, whs[box], material, len);
          if (row) expect([box, row.canCount]).toEqual([box, editable.includes(box)]);
          if (editable.includes(box)) expect(row).toBeDefined();
        }
      }

      for (const box of ['A', 'B'] as const) {
        const allowed = editable.includes(box);
        const before = await c.snapshot();
        const added = await c.add(who, addBody(whs[box], [line(material, len, 1)]));
        expect([box, added.status]).toEqual([box, allowed ? 201 : 403]);
        const counted = await c.count(who, countBody(whs[box], material, len, 2, allowed ? 6 : 5));
        expect([box, counted.status]).toEqual([box, allowed ? 204 : 403]);
        expect(await c.qtyOf(whs[box], material, len)).toBe(allowed ? 2 : 5);
        if (!allowed) {
          expect(messageOf(added)).toMatch(VIETNAMESE);
          expect(await c.snapshot()).toEqual(before);
        }
      }
    },
  );

  it('thủ kho khác họ kho không thấy tồn kho Phôi; thủ kho cùng họ thấy kho kia nhưng không đếm được', async () => {
    const len = nextLen();
    await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 1)]);
    await addOk('admin', c.wb.phoiWhId, [line(c.steel.v15, len, 1)]);
    const other = await listOk('keeperOther');
    expect(rowOf(other, c.wa.phoiWhId, c.steel.v15, len)).toBeUndefined();
    expect(rowOf(other, c.wb.phoiWhId, c.steel.v15, len)).toBeUndefined();
    const keeper = await listOk('keeperA');
    expect(rowOf(keeper, c.wa.phoiWhId, c.steel.v15, len)?.canCount).toBe(true);
    expect(rowOf(keeper, c.wb.phoiWhId, c.steel.v15, len)?.canCount).toBe(false);
  });

  it('thống kê: ô cây nguyên mua về thì 403; ô đã có khúc thừa nhập thì 204, không lan sang kho khác', async () => {
    const len = nextLen();
    const material = c.steel.v15;
    await c.openingBars(c.wa.phoiWhId, material, len, 4);
    await c.openingBars(c.wb.phoiWhId, material, len, 4);
    let body = await listOk('statsFree');
    expect(rowOf(body, c.wa.phoiWhId, material, len)?.canCount).toBe(false);
    expect(rowOf(await listOk('keeperA'), c.wa.phoiWhId, material, len)?.canCount).toBe(true);

    const before = await c.snapshot();
    const denied = await c.count('statsFree', countBody(c.wa.phoiWhId, material, len, 1, 4));
    expect(denied.status).toBe(403);
    expect(messageOf(denied)).toContain('cây nguyên');
    // Đếm bằng số cũ cũng không được.
    expect((await c.count('statsFree', countBody(c.wa.phoiWhId, material, len, 4, 4))).status).toBe(
      403,
    );
    expect(await c.snapshot()).toEqual(before);

    await addOk('statsA', c.wa.phoiWhId, [line(material, len, 1)]);
    body = await listOk('statsFree');
    expect(rowOf(body, c.wa.phoiWhId, material, len)?.canCount).toBe(true);
    expect(rowOf(body, c.wb.phoiWhId, material, len)?.canCount).toBe(false);
    expect((await c.count('statsFree', countBody(c.wb.phoiWhId, material, len, 1, 4))).status).toBe(
      403,
    );
    // Mới nhập 1 khúc nên chỉ bớt được 1: bớt 2 bị từ chối, bớt 1 được, hết phần đã nhập thì khoá lại.
    expect((await c.count('statsFree', countBody(c.wa.phoiWhId, material, len, 3, 5))).status).toBe(
      403,
    );
    expect(result(await c.count('statsFree', countBody(c.wa.phoiWhId, material, len, 4, 5)))).toBe(
      '204',
    );
    expect(await c.qtyOf(c.wa.phoiWhId, material, len)).toBe(4);
    expect(rowOf(await listOk('statsFree'), c.wa.phoiWhId, material, len)?.canCount).toBe(false);
    expect(await c.qtyOf(c.wb.phoiWhId, material, len)).toBe(4);
  });

  it('Admin và thủ kho đếm được ô cây nguyên mua về', async () => {
    const len = nextLen();
    await c.openingBars(c.wa.phoiWhId, c.steel.v15, len, 4);
    expect(result(await c.count('admin', countBody(c.wa.phoiWhId, c.steel.v15, len, 3, 4)))).toBe(
      '204',
    );
    expect(result(await c.count('keeperA', countBody(c.wa.phoiWhId, c.steel.v15, len, 1, 3)))).toBe(
      '204',
    );
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len)).toBe(1);
  });

  it('thống kê không gắn xưởng nhưng đang gắn kho Phôi A: chỉ kho A', async () => {
    const body = await listOk('statsScopeOnly');
    const mine = body.editableWarehouses.map((x) => x.id);
    expect(mine).toEqual([c.wa.phoiWhId.toString()]);
  });

  it('vai tổ Hàn không có quyền xem kho: 403, dù được giao thêm tổ Phôi', async () => {
    const len = nextLen();
    const seen = await c.list('statsHanRole');
    const added = await c.add('statsHanRole', addBody(c.wa.phoiWhId, [line(c.steel.v15, len, 1)]));
    expect({
      get: seen.status,
      post: added.status,
      ton: await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len),
    }).toEqual({ get: 403, post: 403, ton: 0 });
  });

  it('chưa đăng nhập: 401 cả 3 đường', async () => {
    const anon = c.anonymous();
    const all = await Promise.all([anon.list, anon.add, anon.count]);
    expect(all.map((r) => r.status)).toEqual([401, 401, 401]);
    for (const r of all) expect(messageOf(r)).toMatch(VIETNAMESE);
  });
});

describe('7. Dữ liệu nhập sai: 400, không ghi gì', () => {
  const badLines = (): Record<string, OffcutLine> => {
    const { v15, selfCalc, notSteel, inactive, deleted, outKho } = c.steel;
    const len = 9000;
    return {
      'số cây 0': line(v15, len, 0),
      'số cây âm': line(v15, len, -1),
      'số cây lẻ': line(v15, len, 1.5),
      'số cây quá 100.000': line(v15, len, 100001),
      'dài 0': line(v15, 0, 1),
      'dài âm': line(v15, -50, 1),
      'dài không bội 50': line(v15, 1025, 1),
      'dài lẻ mm': line(v15, 1000.5, 1),
      'dài 20.050': line(v15, 20050, 1),
      'dài 100.050': line(v15, 100050, 1),
      'dài đúng cây chuẩn': line(v15, 6000, 1),
      'sắt tự tính': line(selfCalc, len, 1),
      'vật tư nhóm khác': line(notSteel, len, 1),
      'sắt ngừng dùng': line(inactive, len, 1),
      'sắt đã xoá': line(deleted, len, 1),
      'sắt không ở kho Phôi': line(outKho, len, 1),
      'sắt không tồn tại': { materialId: '999999999', stockLengthMm: len, barCount: 1 },
      'id vật tư chữ': { materialId: 'abc', stockLengthMm: len, barCount: 1 },
      'thiếu id vật tư': { stockLengthMm: len, barCount: 1 } as OffcutLine,
      'thiếu số cây': { materialId: v15.toString(), stockLengthMm: len } as OffcutLine,
      'số cây là chữ': {
        materialId: v15.toString(),
        stockLengthMm: len,
        barCount: 'hai' as unknown as number,
      },
    };
  };

  it('một dòng đúng + một dòng sai: cả lần gửi bị từ chối bằng câu tiếng Việt', async () => {
    const before = await c.snapshot();
    const wrong: string[] = [];
    for (const [name, badLine] of Object.entries(badLines())) {
      const res = await c.add(
        'admin',
        addBody(c.wa.phoiWhId, [line(c.steel.v15, 9050, 1), badLine]),
      );
      const text = messageOf(res);
      if (res.status !== 400 || !VIETNAMESE.test(text) || ENGLISH_FIELDS.test(text)) {
        wrong.push(`${name}: ${res.status} ${text}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(await c.snapshot()).toEqual(before);
  });

  it('thân yêu cầu sai: 0 dòng, 51 dòng, không phải danh sách, thiếu kho, kho chữ, ghi chú dài, trường lạ', async () => {
    const before = await c.snapshot();
    const good = line(c.steel.v15, 9100, 1);
    const wh = c.wa.phoiWhId.toString();
    const bad: Record<string, unknown> = {
      '0 dòng': { warehouseId: wh, lines: [] },
      '51 dòng': { warehouseId: wh, lines: Array(51).fill(good) },
      'thiếu danh sách': { warehouseId: wh },
      'không phải danh sách': { warehouseId: wh, lines: 'x' },
      'thiếu kho': { lines: [good] },
      'id kho chữ': { warehouseId: 'abc', lines: [good] },
      'ghi chú 501 ký tự': { warehouseId: wh, lines: [good], note: 'x'.repeat(501) },
      'trường lạ': { warehouseId: wh, lines: [good], spec: 'x' },
    };
    const wrong: string[] = [];
    for (const [name, body] of Object.entries(bad)) {
      const res = await c.add('admin', body);
      const text = messageOf(res);
      if (res.status !== 400 || !VIETNAMESE.test(text) || ENGLISH_FIELDS.test(text)) {
        wrong.push(`${name}: ${res.status} ${text}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(await c.snapshot()).toEqual(before);
  });

  it('đúng 50 dòng và đúng 20.000 mm thì nhận', async () => {
    const lines = Array.from({ length: 49 }, (_, i) => line(c.steel.h25, 10000 + i * 50, 1));
    lines.push(line(c.steel.h25, 20000, 2));
    const data = await addOk('admin', c.wa.phoiWhId, lines);
    expect(data.saved).toBe(50);
    expect(
      await c.ledgerOf({ stockLengthMm: { in: lines.map((l) => l.stockLengthMm) } }),
    ).toHaveLength(50);
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.h25, 20000)).toBe(2);
  });

  it('kho không tồn tại / kho Phôi của xưởng gia công ngoài: 403', async () => {
    const before = await c.snapshot();
    const lines = [line(c.steel.v15, 9150, 1)];
    const missing = await c.add('admin', addBody(999999999n, lines));
    const outsourced = await c.add('admin', addBody(c.wc.phoiWhId, lines));
    expect(await c.snapshot()).toEqual(before);
    expect({ missing: missing.status, outsourced: outsourced.status }).toEqual({
      missing: 403,
      outsourced: 403,
    });
  });

  it('id vật tư vượt khoảng bigint: 400, không được 500', async () => {
    const before = await c.snapshot();
    const huge = '99999999999999999999';
    const added = await c.add(
      'admin',
      addBody(c.wa.phoiWhId, [{ materialId: huge, stockLengthMm: 9200, barCount: 1 }]),
    );
    const counted = await c.count('admin', {
      ...countBody(c.wa.phoiWhId, c.steel.v15, 9200, 2, 1),
      materialId: huge,
    });
    expect(await c.snapshot()).toEqual(before);
    expect({ add: added.status, count: counted.status }).toEqual({ add: 400, count: 400 });
  });
});

describe('8. Lỗi giữa chừng không ghi dở', () => {
  it('postEntry ném lỗi ở dòng 2: dòng 1 không vào tồn; gửi lại cùng khoá thì ghi đủ', async () => {
    const len = nextLen();
    const lines = [line(c.steel.v15, len, 2), line(c.steel.h25, len, 3)];
    const key = randomUUID();
    const before = await c.snapshot();
    const eventsBefore = c.published().length;
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = StockLedgerService.prototype.postEntry;
    let calls = 0;
    const spy = jest.spyOn(StockLedgerService.prototype, 'postEntry').mockImplementation(function (
      this: StockLedgerService,
      input,
      tx,
    ) {
      calls += 1;
      if (calls === 2) return Promise.reject(new Error('lỗi giả lập ở dòng 2'));
      return original.call(this, input, tx);
    });
    try {
      const res = await c.add('statsA', addBody(c.wa.phoiWhId, lines), key);
      expect(res.status).toBe(500);
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
    expect(await c.snapshot()).toEqual(before);
    expect(c.published().length).toBe(eventsBefore);

    await addOk('statsA', c.wa.phoiWhId, lines, key);
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len)).toBe(2);
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.h25, len)).toBe(3);
  });
});

describe('9. Realtime chỉ phát khi thật sự ghi', () => {
  it('nhập: 1 tin mỗi loại sắt; gửi lại / bị từ chối không phát. Đếm: 1 tin; số cũ / gửi lại không phát', async () => {
    const len = nextLen();
    const { v15, h25 } = c.steel;
    const lines = [line(v15, len, 2), line(v15, len + 10000, 1), line(h25, len, 3)];
    const key = randomUUID();
    const events = async (run: () => PromiseLike<Response>) => {
      c.publish.mockClear();
      const res = await run();
      return { status: res.status, events: c.published() };
    };

    const first = await events(() => c.add('statsA', addBody(c.wa.phoiWhId, lines), key));
    expect(first.status).toBe(201);
    expect(first.events.map((e) => String(e.entityId)).sort()).toEqual(
      [v15, h25].map(String).sort(),
    );
    for (const e of first.events) {
      expect(e).toMatchObject({ action: 'ADJUSTED', actorId: c.users.statsA });
    }

    const replay = await events(() => c.add('statsA', addBody(c.wa.phoiWhId, lines), key));
    expect(replay).toEqual({ status: 201, events: [] });
    const reused = await events(() => c.add('statsA', addBody(c.wa.phoiWhId, [lines[0]]), key));
    expect(reused.events).toEqual([]);

    const countKey = randomUUID();
    const body = countBody(c.wa.phoiWhId, v15, len, 1, 2);
    const counted = await events(() => c.count('statsA', body, countKey));
    expect(counted.status).toBe(204);
    expect(counted.events.map((e) => String(e.entityId))).toEqual([v15.toString()]);
    expect(await events(() => c.count('statsA', body, countKey))).toEqual({
      status: 204,
      events: [],
    });
    expect(await events(() => c.count('statsA', countBody(c.wa.phoiWhId, v15, len, 1, 1)))).toEqual(
      { status: 204, events: [] },
    );
    const conflict = await events(() =>
      c.count('statsA', countBody(c.wa.phoiWhId, v15, len, 5, 9)),
    );
    expect(conflict).toEqual({ status: 409, events: [] });
  });
});

describe('10. Thống kê chỉ bớt được phần khúc thừa đã nhập', () => {
  const NHO_THU_KHO = /thủ kho Phôi.*kiểm kê|kiểm kê.*thủ kho Phôi/;

  /** Ô có 10 cây mua về + 1 khúc thống kê nhập (tồn 11). */
  const mixedCell = async () => {
    const len = nextLen();
    await c.openingBars(c.wa.phoiWhId, c.steel.v15, len, 10);
    await addOk('statsA', c.wa.phoiWhId, [line(c.steel.v15, len, 1)]);
    const body = (counted: number, expected: number) =>
      countBody(c.wa.phoiWhId, c.steel.v15, len, counted, expected);
    const qty = () => c.qtyOf(c.wa.phoiWhId, c.steel.v15, len);
    const canCount = async () =>
      rowOf(await listOk('statsA'), c.wa.phoiWhId, c.steel.v15, len)?.canCount;
    return { len, body, qty, canCount };
  };

  it('nhập 1 khúc vào ô có 10 cây mua về: đếm 11 còn 10 được, 10 còn 9 thì 403 và hết nút đếm', async () => {
    const x = await mixedCell();
    expect(await x.canCount()).toBe(true);
    expect(result(await c.count('statsA', x.body(10, 11)))).toBe('204');
    const before = await c.snapshot();

    const denied = await c.count('statsA', x.body(9, 10));

    expect(denied.status).toBe(403);
    expect(messageOf(denied)).toMatch(NHO_THU_KHO);
    expect(await c.snapshot()).toEqual(before);
    expect(await x.qty()).toBe(10);
    expect(await x.canCount()).toBe(false);
  });

  it('đếm một lần 11 còn 5: 403, câu nêu chỉ bớt được tối đa 1, tồn không đổi', async () => {
    const x = await mixedCell();
    const before = await c.snapshot();

    const denied = await c.count('statsA', x.body(5, 11));

    expect(denied.status).toBe(403);
    expect(messageOf(denied)).toMatch(/(tối đa|chỉ)\D*\b1(?![.,]?\d)/);
    expect(messageOf(denied)).toMatch(NHO_THU_KHO);
    expect(await c.snapshot()).toEqual(before);
    expect(await x.qty()).toBe(11);
  });

  it('đếm tăng vẫn được và phần tăng đó bớt lại được, không bớt quá sang cây mua về', async () => {
    const x = await mixedCell();
    expect(result(await c.count('statsA', x.body(12, 11)))).toBe('204');
    expect(result(await c.count('statsA', x.body(10, 12)))).toBe('204');

    const denied = await c.count('statsA', x.body(9, 10));

    expect(denied.status).toBe(403);
    expect(await x.qty()).toBe(10);
  });

  it('ô chỉ có khúc thừa: nhập 5, đếm về 2 rồi về 0 đều được', async () => {
    const len = nextLen();
    await addOk('statsA', c.wa.phoiWhId, [line(c.steel.v15, len, 5)]);
    for (const [counted, expected] of [
      [2, 5],
      [0, 2],
    ]) {
      const res = await c.count(
        'statsA',
        countBody(c.wa.phoiWhId, c.steel.v15, len, counted, expected),
      );
      expect(result(res)).toBe('204');
    }
    expect(await c.qtyOf(c.wa.phoiWhId, c.steel.v15, len)).toBe(0);
  });

  it('thủ kho Phôi và Admin không bị giới hạn mà thống kê phải chịu', async () => {
    const x = await mixedCell();
    expect((await c.count('statsA', x.body(5, 11))).status).toBe(403);
    expect(result(await c.count('keeperA', x.body(5, 11)))).toBe('204');
    expect(result(await c.count('admin', x.body(0, 5)))).toBe('204');
    expect(await x.qty()).toBe(0);
  });

  it('gửi lại cùng khoá lần bớt vừa hết phần được bớt: vẫn 204, chỉ ghi 1 lần; lần mới thì 403', async () => {
    const x = await mixedCell();
    const key = randomUUID();
    expect(result(await c.count('statsA', x.body(10, 11), key))).toBe('204');
    const before = await c.snapshot();

    expect(result(await c.count('statsA', x.body(10, 11), key))).toBe('204');
    expect(await c.snapshot()).toEqual(before);

    expect((await c.count('statsA', x.body(9, 10))).status).toBe(403);
    expect(await c.snapshot()).toEqual(before);
  });
});

describe('11. Thống kê Phôi của xưởng gia công ngoài', () => {
  /** Chuyển tạm tài khoản sang xưởng gia công ngoài (quyền đọc DB mỗi lần gọi) rồi trả lại. */
  const atOutsourced = async (who: Who, run: () => Promise<void>) => {
    const id = c.users[who];
    const { workshopId } = await c.prisma.user.findUniqueOrThrow({ where: { id } });
    await c.prisma.user.update({ where: { id }, data: { workshopId: c.wc.id } });
    try {
      await run();
    } finally {
      await c.prisma.user.update({ where: { id }, data: { workshopId } });
    }
  };

  it('nhập / đếm: 403, câu nói xưởng lấy sắt từ kho xưởng khác, không bảo là thiếu quyền thống kê', async () => {
    const len = nextLen();
    await addOk('admin', c.wa.phoiWhId, [line(c.steel.v15, len, 2)]);
    const before = await c.snapshot();
    await atOutsourced('statsA', async () => {
      for (const res of [
        await c.add('statsA', addBody(c.wc.phoiWhId, [line(c.steel.v15, len, 1)])),
        await c.count('statsA', countBody(c.wa.phoiWhId, c.steel.v15, len, 1, 2)),
      ]) {
        expect(res.status).toBe(403);
        expect(messageOf(res)).toMatch(/lấy sắt.*kho.*xưởng khác/i);
        expect(messageOf(res)).not.toContain('Chỉ thống kê tổ Phôi');
      }
    });
    expect(await c.snapshot()).toEqual(before);
  });

  it('người không có tổ Phôi ở xưởng gia công ngoài vẫn nhận câu cũ', async () => {
    await atOutsourced('statsHan', async () => {
      const res = await c.add('statsHan', addBody(c.wc.phoiWhId, [line(c.steel.v15, 1000, 1)]));
      expect(res.status).toBe(403);
      expect(messageOf(res)).toContain('Chỉ thống kê tổ Phôi');
    });
  });
});
