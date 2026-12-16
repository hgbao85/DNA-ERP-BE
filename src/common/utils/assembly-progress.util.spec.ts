import {
  assemblyReadyCap,
  capReadyByAssembly,
  loadAssemblyPieceCap,
  loadWoodRevisionIds,
} from './assembly-progress.util';

/** Hàng gỗ/sofa (12/12/2026, quản lý câu 6a): chuyền kiểm mỗi mảnh ≤ số bộ lắp xong × số mảnh / bộ. */
describe('assembly-progress.util', () => {
  it('SKU không có mảnh gỗ: không chặn', () => {
    expect(capReadyByAssembly(50, assemblyReadyCap(false, 0, 4))).toBe(50);
  });

  it('SKU có mảnh gỗ: Hiện có = min(đã về kho, đã lắp × mảnh/bộ)', () => {
    expect(capReadyByAssembly(50, assemblyReadyCap(true, 3, 4))).toBe(12);
    expect(capReadyByAssembly(5, assemblyReadyCap(true, 3, 4))).toBe(5);
    expect(capReadyByAssembly(50, assemblyReadyCap(true, 0, 1))).toBe(0);
  });

  it('loadWoodRevisionIds chỉ lấy dòng needsGo=true', async () => {
    const db = {
      bomPiece: {
        findMany: jest.fn().mockResolvedValue([
          { bomRevisionId: 1n, needsGo: true },
          { bomRevisionId: 2n, needsGo: false },
        ]),
      },
    };
    const out = await loadWoodRevisionIds(db as never, [1n, 2n]);
    expect([...out]).toEqual(['1']);
  });

  it('loadAssemblyPieceCap: có mảnh gỗ thì = đã lắp × qtyPerUnit của mảnh; không có thì vô hạn', async () => {
    const mk = (wood: boolean) => ({
      bomPiece: {
        findFirst: jest.fn().mockResolvedValue(wood ? { id: 9n, needsGo: true } : null),
        findUnique: jest.fn().mockResolvedValue({ qtyPerUnit: 4 }),
      },
      assemblyRecord: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { setsAssembled: 3 } }),
      },
    });
    const input = { itemId: 7n, bomRevisionId: 55n, pieceId: 10n };
    expect(await loadAssemblyPieceCap(mk(true) as never, input)).toBe(12);
    expect(await loadAssemblyPieceCap(mk(false) as never, input)).toBe(Number.POSITIVE_INFINITY);
  });
});
