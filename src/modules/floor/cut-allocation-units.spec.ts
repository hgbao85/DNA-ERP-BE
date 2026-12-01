import { buildUnits } from './cut-allocation-units';
import type { Snapshot } from './cut-allocation-snapshot';
import type { SegmentProcessInfo } from '../cutting-proposals/proposal-segment-info.util';

// Chế độ 2 máy (01/12/2026): trên dòng MC Tự động, kiểu cắt không mang bó = kiểu bộ giải đã chuyển sang MC Laser.
describe('buildUnits - lớp máy theo bó', () => {
  const pattern = (id: bigint, bundles: Record<string, number> | null, barCount = 20) => ({
    id,
    patternIndex: Number(id),
    barCount,
    wastePerBarMm: 10,
    bundles,
    segments: [{ countPerBar: 2, segmentSpec: { cutLengthMm: 425 } }],
  });

  const snapshotOf = (
    machine: string,
    patterns: ReturnType<typeof pattern>[],
    bundleSummary: unknown = null,
  ): Snapshot => {
    const line = { id: 1n, materialId: 7n, machine, bundleSummary, patterns };
    const proposal = { id: 50n, lines: [line] };
    const metas = new Map(
      patterns.map((p) => [
        p.id.toString(),
        {
          patternId: p.id.toString(),
          proposalId: '50',
          piId: '100',
          materialId: '7',
          line,
          pattern: p,
          segments: [{ cutLengthMm: 425, countPerBar: 2 }],
        },
      ]),
    );
    return {
      orders: [{ id: 100n }],
      proposalsByPi: new Map([['100', [proposal]]]),
      patterns: metas,
    } as unknown as Snapshot;
  };

  const info = new Map<string, SegmentProcessInfo>([
    ['50', { punchedByMaterial: new Map(), stepsByMaterialLength: new Map() }],
  ]);

  const classes = (snap: Snapshot) =>
    buildUnits(snap, info, [], () => true).orders[0].units.map((u) => [
      u.key,
      u.machineClass,
      u.splittable,
    ]);

  it('dòng MC Tự động: kiểu có bó -> TU_DONG không tách; kiểu không bó -> LASER tách được', () => {
    const snap = snapshotOf('tu_dong', [pattern(1n, { '20': 1 }), pattern(2n, null)]);
    expect(classes(snap)).toEqual([
      ['1:TU_DONG', 'TU_DONG', false],
      ['2:LASER', 'LASER', true],
    ]);
  });

  it('dòng Laser: kiểu không bó, không dập vẫn là TU_DONG như trước', () => {
    const snap = snapshotOf('laser', [pattern(1n, null)]);
    expect(classes(snap)).toEqual([['1:TU_DONG', 'TU_DONG', true]]);
  });

  it('dòng chế độ 2 máy đi Laser hết (máy laser, tóm tắt có laserBars): mọi kiểu là LASER', () => {
    const snap = snapshotOf('laser', [pattern(1n, null)], { laserBars: 20, laserPatterns: 1 });
    expect(classes(snap)).toEqual([['1:LASER', 'LASER', true]]);
  });
});
