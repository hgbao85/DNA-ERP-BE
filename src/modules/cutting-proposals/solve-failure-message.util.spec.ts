import { CuttingProposalStatus } from '../../generated/prisma/client';
import {
  fallbackSolveLabel,
  isUsableSolveLabel,
  userFacingSolveFailure,
} from './solve-failure-message.util';

describe('solve-failure-message.util', () => {
  it('nhãn rỗng hoặc "—" không dùng được', () => {
    expect(isUsableSolveLabel('—')).toBe(false);
    expect(isUsableSolveLabel('')).toBe(false);
    expect(isUsableSolveLabel(undefined)).toBe(false);
    expect(isUsableSolveLabel('GP-193')).toBe(true);
  });

  it('nhãn thay thế: mã SKU, hoặc "lượt tính #id"', () => {
    expect(fallbackSolveLabel(64n, ['I3', 'J55', 'I3'])).toBe('I3, J55');
    expect(fallbackSolveLabel(64n, ['A', 'B', 'C', 'D', 'E'])).toBe('A, B, C và 2 SKU khác');
    expect(fallbackSolveLabel(64n, [])).toBe('lượt tính #64');
  });

  it('lỗi bộ giải không lộ chữ kỹ thuật / id', () => {
    const msg = userFacingSolveFailure(
      CuttingProposalStatus.FAILED,
      'Solver lỗi: Bản định mức 64 không có dòng định mức mảnh nào để tính đề xuất - tính lại.',
      'Bản định mức 64 không có dòng định mức mảnh nào để tính đề xuất',
    );
    expect(msg).toContain('chưa có định mức mảnh');
    expect(msg).not.toMatch(/solver|bomrevision|64/i);
    const generic = userFacingSolveFailure(
      CuttingProposalStatus.FAILED,
      'Solver lỗi: x',
      'ECONNRESET',
    );
    expect(generic).not.toMatch(/solver|ECONNRESET/i);
    expect(
      userFacingSolveFailure(CuttingProposalStatus.FAILED, 'x', 'Solver timeout after 300s'),
    ).toContain('quá thời gian');
  });

  it('lý do đã là câu cho người dùng thì giữ nguyên; trạng thái lạ thì đổi câu', () => {
    const r = 'Có SKU đã bị xoá kể từ lúc tính - tính lại.';
    expect(userFacingSolveFailure(CuttingProposalStatus.DRAFT, r, null)).toBe(r);
    expect(
      userFacingSolveFailure(
        CuttingProposalStatus.SUPERSEDED,
        'Phương án ở trạng thái SUPERSEDED - chỉ phương án DRAFT mới dùng được.',
        null,
      ),
    ).not.toContain('SUPERSEDED');
  });
});
