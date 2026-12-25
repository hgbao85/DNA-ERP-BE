import { PurchaseProposalStatus } from '../../generated/prisma/client';
import { floorCountQty } from '../../common/utils/countable-unit.util';
import {
  PurchaseRecomputeItem,
  planPurchaseRecompute,
} from '../../common/utils/purchase-recompute.util';
import { nonSteelBuyQty } from './non-steel-demand.util';

/** 24/12/2026: mua theo cây / tấm - giữ phần lẻ ở mọi số hạng, chỉ làm tròn lên 1 lần ở phần thiếu cuối. */
describe('floorCountQty - tồn nguyên để hiển thị', () => {
  it.each([
    [0, 0],
    [40, 40],
    [40.0005, 40],
    [40.27, 40],
    [40.999, 40], // hụt đúng 0,001 -> còn lẻ thật
    [40.9991, 41],
    [99.9999, 100],
    [0.9999, 1],
    [0.5, 0],
    [-5, -5],
  ])('%p -> %p', (qty, expected) => {
    expect(floorCountQty(qty)).toBe(expected);
  });
});

const line = (
  id: bigint,
  buyQty: number,
  receivedQty: number,
  status: PurchaseProposalStatus = PurchaseProposalStatus.PURCHASING,
): PurchaseRecomputeItem => ({ id, status, buyQty, orderQty: null, receivedQty });

describe('planPurchaseRecompute({ wholeUnits: true }) - nhận phần thiếu CHƯA làm tròn', () => {
  const whole = { wholeUnits: true };

  it('không có cờ: vẫn tách phần lẻ như cũ, nhưng không đẻ dòng mua số 0 do sai số phép trừ', () => {
    expect(planPurchaseRecompute([line(1n, 100, 40.27)], 60).create?.buyQty).toBe(0.27);
    expect(planPurchaseRecompute([line(1n, 101.5, 64.9)], 36.6).create).toBeNull();
  });

  it('nhiều dòng đã ký: làm tròn trên TỔNG, không cộng dư từng dòng', () => {
    const items = [line(1n, 10, 0.5), line(2n, 10, 0.5)]; // chờ về 19
    expect(planPurchaseRecompute(items, 19, whole).create).toBeNull();
    expect(planPurchaseRecompute(items, 19.2, whole).create?.buyQty).toBe(1);
  });

  it('phần chờ về < 0,001 không được tính là còn 1 cây sắp về', () => {
    expect(planPurchaseRecompute([line(1n, 100, 99.9995)], 1, whole).create?.buyQty).toBe(1);
  });

  it('dòng mua lẻ 0,27 đẻ ra trước bản sửa -> tự đóng ở lần tính lại', () => {
    const items = [line(1n, 100, 40.27), line(2n, 0.27, 0, PurchaseProposalStatus.NEW)];
    expect(planPurchaseRecompute(items, 59.73, whole).update).toMatchObject({
      itemId: 2n,
      buyQty: 0,
      toPurchased: true,
    });
  });

  it('chưa có dòng nào / chỉ còn dòng đã đóng: mua số nguyên', () => {
    expect(planPurchaseRecompute([], 59.73, whole).create?.buyQty).toBe(60);
    const closed = [line(1n, 40, 40.27, PurchaseProposalStatus.PURCHASED)];
    expect(planPurchaseRecompute(closed, 59.73, whole).create?.buyQty).toBe(60);
    expect(planPurchaseRecompute(closed, 0.0004, whole).create).toBeNull();
  });
});

describe('nhu cầu giảm và huỷ SKU (wholeUnits)', () => {
  const cancel = { wholeUnits: true, lowerSignedOnDrop: true };
  const lowered = (plan: ReturnType<typeof planPurchaseRecompute>) =>
    plan.signedLower.map(({ buyQty, orderQty }) => ({ buyQty, orderQty }));

  it('tin báo ghi số cây nguyên; dòng đã ký hạ về số thật để "Đóng phần thiếu" không mua dư', () => {
    // Cần 90, tồn 40,87 (0,6 có sẵn + 40,27 vừa nhận) -> thiếu 49,13.
    const plan = planPurchaseRecompute([line(1n, 100, 40.27)], 49.13, cancel);
    expect(plan.demandDropped).toEqual({ neededQty: 90, signedQty: 100 });
    expect(lowered(plan)).toEqual([{ buyQty: 89.4, orderQty: 100 }]);
  });

  it('chờ về dưới 1 cây: không báo giảm nhưng vẫn hạ', () => {
    const plan = planPurchaseRecompute([line(1n, 100, 99.3)], 0, cancel);
    expect(plan.demandDropped).toBeNull();
    expect(lowered(plan)).toEqual([{ buyQty: 99.3, orderQty: 100 }]);
  });

  it('không phải luồng huỷ SKU: không bao giờ hạ dòng đã ký', () => {
    const items = [line(1n, 100, 40.27)];
    expect(planPurchaseRecompute(items, 0, { wholeUnits: true }).signedLower).toEqual([]);
  });

  it('vật tư mua lẻ: số trong tin báo không có đuôi 60,900000000000006', () => {
    const plan = planPurchaseRecompute([line(1n, 100, 40.27)], 60 * 1.015 - 40.27);
    expect(plan.demandDropped?.neededQty).toBe(60.9);
  });
});

/** 24/12/2026: lệnh có từ 2 dòng CHƯA ký cùng vật tư (thêm SKU, rồi "Đóng phần thiếu") - tổng phải đúng bằng phần còn phải mua. */
describe('nhiều dòng chưa ký cùng vật tư', () => {
  const S = PurchaseProposalStatus;
  const open = (
    id: bigint,
    buyQty: number,
    extra: Partial<PurchaseRecomputeItem> = {},
  ): PurchaseRecomputeItem => ({ ...line(id, buyQty, 0, S.NEW), ...extra });
  /** Số cần mua của từng dòng sau khi áp plan. */
  const after = (
    items: PurchaseRecomputeItem[],
    need: number,
    opts: Parameters<typeof planPurchaseRecompute>[2] = {},
  ) => {
    const plan = planPurchaseRecompute(items, need, opts);
    const writes = [...(plan.update ? [plan.update] : []), ...plan.otherUpdates];
    return items.map((i) => writes.find((w) => w.itemId === i.id)?.buyQty ?? i.buyQty);
  };

  it('dòng 20 (thêm SKU) + dòng 60 (mua lại phần thiếu), còn cần 80: giữ 20 + 60, không ra 80 + 60', () => {
    const items = [line(1n, 100, 40, S.PURCHASED), open(2n, 20), open(3n, 60)];
    expect(after(items, 80)).toEqual([100, 20, 60]);
    expect(planPurchaseRecompute(items, 80).needQty).toBe(80);
  });

  it('nhu cầu tăng: phần thêm vào dòng chưa nằm trong đơn, không đổi dòng đã in phiếu', () => {
    const items = [open(1n, 20, { inSupplierOrder: true }), open(2n, 60)];
    expect(after(items, 95)).toEqual([20, 75]);
  });

  it('nhu cầu giảm: hạ dòng chưa vào đơn trước, về 0 thì đóng; còn thừa mới hạ dòng trong đơn', () => {
    const items = [open(1n, 20, { inSupplierOrder: true }), open(2n, 60)];
    expect(after(items, 25)).toEqual([20, 5]);
    expect(after(items, 12)).toEqual([12, 0]);
    expect(planPurchaseRecompute(items, 12).update).toMatchObject({
      itemId: 2n,
      toPurchased: true,
    });
    const none = planPurchaseRecompute(items, 0);
    expect([none.update, ...none.otherUpdates]).toEqual([
      expect.objectContaining({ itemId: 2n, buyQty: 0, toPurchased: true }),
      expect.objectContaining({ itemId: 1n, buyQty: 0, toPurchased: true }),
    ]);
  });

  it('tính lại lần 2 không đổi gì', () => {
    const items = [open(1n, 20), open(2n, 29.73), open(3n, 5, { inSupplierOrder: true })];
    const once = after(items, 49.13, { wholeUnits: true });
    const again = items.map((i, k) => ({ ...i, buyQty: once[k] })).filter((i) => i.buyQty > 0);
    expect(after(again, 49.13, { wholeUnits: true })).toEqual(again.map((i) => i.buyQty));
  });

  it('mua theo cây: từng dòng là số cây nguyên và tổng đúng số cây còn thiếu', () => {
    expect(after([open(1n, 20), open(2n, 29.2)], 49.9, { wholeUnits: true })).toEqual([20, 30]);
  });

  it('người mua đã nhập số mua dư ở dòng khác: phần dư phủ nhu cầu và ghi vào số cần của dòng đó', () => {
    const items = [open(1n, 20), open(2n, 60, { orderQty: 70, inSupplierOrder: true })];
    expect(after(items, 80)).toEqual([10, 70]);
    // Còn cần 65: dòng trong đơn (cần 60, mua 70) phủ đủ - số cần lên 65 để hàng về giữ chỗ đủ, số mua 70 giữ nguyên.
    const plan = planPurchaseRecompute(items, 65);
    expect(plan.update).toMatchObject({ itemId: 1n, buyQty: 0 });
    expect(plan.otherUpdates).toEqual([
      { itemId: 2n, buyQty: 65, clearOrderQty: false, toPurchased: false },
    ]);
    // Nhu cầu không đổi thì không ghi gì vào dòng mua dư.
    expect(planPurchaseRecompute([items[1], open(3n, 5)], 60).otherUpdates).toEqual([]);
  });

  it('hạ dòng trong đơn có số mua người mua nhập: bỏ số mua cũ và báo nhập lại', () => {
    const items = [open(1n, 20), open(2n, 60, { orderQty: 70, inSupplierOrder: true })];
    const plan = planPurchaseRecompute(items, 50);
    expect(plan.otherUpdates).toEqual([
      { itemId: 2n, buyQty: 50, clearOrderQty: true, toPurchased: false },
    ]);
    expect(plan.orderQtyReset).toEqual({
      itemId: 2n,
      oldOrderQty: 70,
      newBuyQty: 50,
      slipPrinted: true,
    });
  });

  it('2 dòng cùng đặt dư: tính lại lần 2 không đổi cách chia, không xoá số người mua đã nhập', () => {
    const items = [open(1n, 10, { orderQty: 40 }), open(2n, 10, { orderQty: 40 })];
    const plan = planPurchaseRecompute(items, 60);
    expect([plan.update?.buyQty, plan.otherUpdates[0]?.buyQty]).toEqual([40, 20]);
    const again = planPurchaseRecompute(
      [open(1n, 40, { orderQty: 40 }), open(2n, 20, { orderQty: 40 })],
      60,
    );
    expect(again.update).toMatchObject({ itemId: 1n, buyQty: 40, clearOrderQty: false });
    expect(again.otherUpdates).toEqual([]);
    expect(again.orderQtyReset).toBeNull();
  });

  it('quét ngẫu nhiên 1-4 dòng chưa ký: tổng đúng, tính lại lần 2 không đổi gì', () => {
    let seed = 7;
    const int = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    for (let k = 0; k < 20_000; k++) {
      const wholeUnits = int(2) === 0;
      const items = Array.from({ length: 1 + int(4) }, (_, i) => {
        const buyQty = 1 + int(40);
        return open(BigInt(i + 1), buyQty, {
          orderQty: int(2) === 0 ? buyQty + int(30) : null,
          inSupplierOrder: int(3) === 0,
        });
      });
      const total = int(120);
      const plan = planPurchaseRecompute(items, total, { wholeUnits });
      const writes = [plan.update!, ...plan.otherUpdates];
      const next = items
        .map((i) => {
          const w = writes.find((x) => x.itemId === i.id);
          if (!w) return i;
          return { ...i, buyQty: w.buyQty, orderQty: w.clearOrderQty ? null : i.orderQty };
        })
        .filter((i) => i.buyQty > 0);
      const info = JSON.stringify({
        total,
        wholeUnits,
        items: items.map((i) => [i.buyQty, i.orderQty, i.inSupplierOrder]),
      });
      expect([info, next.reduce((s, i) => s + i.buyQty, 0)]).toEqual([info, total]);
      if (next.length === 0) continue;
      const again = planPurchaseRecompute(next, total, { wholeUnits });
      const same = next.find((i) => i.id === again.update!.itemId)!;
      expect([info, again.update!.buyQty, again.update!.clearOrderQty, again.otherUpdates]).toEqual(
        [info, same.buyQty, false, []],
      );
    }
  });

  it('có dòng đã ký chờ về: trừ phần chờ về trước, dòng tồn chung không bị đụng', () => {
    const items = [
      line(1n, 50, 10),
      open(2n, 20),
      open(3n, 30),
      open(4n, 99, { sharedPool: true }),
    ];
    expect(after(items, 90)).toEqual([50, 20, 30, 99]);
  });
});

describe('quét ngẫu nhiên: 1-3 lệnh chung 1 vật tư, nhận lẻ, xuất lẻ, có hao, có tồn lẻ sẵn, huỷ SKU', () => {
  const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
  /** Số thực đặt với NCC. */
  const ordered = (l: PurchaseRecomputeItem) => Math.max(l.buyQty, l.orderQty ?? 0);
  /** Đổi bigint sang chuỗi: jest chạy nhiều tiến trình không in được bigint khi test đỏ. */
  const show = (o: object) =>
    JSON.parse(
      JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
    ) as object;
  const ceil = (n: number) => (n < 0.001 ? 0 : Math.ceil(r4(n - 0.00095)));

  it('mua đúng phần thiếu thật làm tròn lên, không báo giảm sai, không giữ chỗ quá tồn', () => {
    let seed = 20261224;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const int = (n: number) => Math.floor(rnd() * n);
    const wrong: object[] = [];
    let recomputes = 0;
    let closedAfterCancel = 0;
    let nextId = 1n;

    for (let k = 0; k < 6_000; k++) {
      let stock = int(3) === 0 ? r4(rnd() * 60) : 0;
      const waste = [0, 0, 1.5, 5][int(4)];
      const pis = Array.from({ length: 1 + int(3) }, () => ({
        need: 1 + int(150),
        hold: 0,
        consumed: 0,
        lines: [] as PurchaseRecomputeItem[],
      }));
      const recompute = (i: number, cancel = false) => {
        recomputes++;
        const pi = pis[i];
        const others = pis.reduce((s, p, j) => (j === i ? s : s + p.hold), 0);
        const available = Math.max(0, r4(stock - others));
        const calc = nonSteelBuyQty({
          required: pi.need,
          available,
          ownConsumedQty: pi.consumed,
          inTransitQty: 0,
          wastePct: waste,
          purchaseRoundUp: null,
          defaultRoundUp: true,
        });
        const signed = pi.lines.filter((l) => l.status === PurchaseProposalStatus.PURCHASING);
        const pending = signed.reduce((s, l) => s + Math.max(0, ordered(l) - l.receivedQty), 0);
        const short = r4(pi.need * (1 + waste / 100) - available - pi.consumed);
        const expected = ceil(r4(short - pending));
        const plan = planPurchaseRecompute(pi.lines, calc.shortQty, {
          wholeUnits: true,
          lowerSignedOnDrop: cancel,
        });
        const bought = plan.update?.buyQty ?? plan.create?.buyQty ?? 0;
        pi.hold = calc.consumeQty;
        const held = pis.reduce((s, p) => s + p.hold, 0);
        if (
          bought !== expected ||
          held > stock + 1e-6 ||
          (pis.length === 1 && !cancel && plan.demandDropped !== null)
        ) {
          wrong.push(show({ k, waste, stock, others, bought, expected, held, pi, plan }));
        }
        for (const low of plan.signedLower) {
          const target = pi.lines.find((l) => l.id === low.itemId)!;
          target.buyQty = low.buyQty;
          target.orderQty = low.orderQty ?? target.orderQty;
        }
        if (plan.update) {
          const target = pi.lines.find((l) => l.id === plan.update!.itemId)!;
          target.buyQty = plan.update.buyQty;
          if (plan.update.toPurchased) target.status = PurchaseProposalStatus.PURCHASED;
        } else if (plan.create && plan.create.buyQty > 0) {
          pi.lines.push(line(nextId++, plan.create.buyQty, 0, PurchaseProposalStatus.NEW));
        }
        return short;
      };

      pis.forEach((_, i) => recompute(i));
      for (let step = 0; step < 10; step++) {
        const i = int(pis.length);
        const pi = pis[i];
        const action = int(5);
        if (action === 0) {
          for (const l of pi.lines) {
            if (l.status !== PurchaseProposalStatus.NEW) continue;
            l.status = PurchaseProposalStatus.PURCHASING;
            if (!Number.isInteger(l.buyQty)) l.orderQty = Math.ceil(l.buyQty); // duyệt đơn làm tròn lên
          }
        } else if (action === 1) {
          const l = pi.lines.find((x) => x.status === PurchaseProposalStatus.PURCHASING);
          if (!l) continue;
          const left = r4(ordered(l) - l.receivedQty);
          const got = int(3) === 0 ? left : r4(rnd() * left);
          l.receivedQty = r4(l.receivedQty + got);
          stock = r4(stock + got);
          pi.hold = r4(pi.hold + got);
          if (ordered(l) - l.receivedQty < 0.001) l.status = PurchaseProposalStatus.PURCHASED;
        } else if (action === 2) {
          const used = r4(rnd() * Math.min(pi.hold, stock));
          pi.hold = r4(pi.hold - used);
          pi.consumed = r4(pi.consumed + used);
          stock = r4(stock - used);
        } else if (action === 3) {
          // Huỷ bớt SKU, tính lại, rồi người mua bấm "Đóng phần thiếu": mua lại đúng số cây còn thiếu thật.
          pi.need = Math.max(1, pi.need - int(60));
          const short = recompute(i, true);
          const waiting = pi.lines.filter((l) => l.status !== PurchaseProposalStatus.PURCHASED);
          const l = waiting[0];
          if (waiting.length !== 1 || l.status !== PurchaseProposalStatus.PURCHASING) continue;
          l.status = PurchaseProposalStatus.PURCHASED;
          const reorder = r4(Math.max(0, l.buyQty - l.receivedQty));
          if (ceil(reorder) !== ceil(short)) wrong.push(show({ k, waste, short, reorder, pi }));
          if (reorder > 0) pi.lines.push(line(nextId++, reorder, 0, PurchaseProposalStatus.NEW));
          closedAfterCancel++;
        } else {
          recompute(i);
        }
      }
      pis.forEach((_, i) => recompute(i));
    }
    expect(recomputes).toBeGreaterThan(20_000);
    expect(closedAfterCancel).toBeGreaterThan(1_000);
    expect(wrong.slice(0, 2)).toEqual([]);
  });
});
