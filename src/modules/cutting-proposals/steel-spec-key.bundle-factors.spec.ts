import { BadRequestException } from '@nestjs/common';
import { buildBundleFactorsByMaterial } from './steel-spec-key.util';

describe('buildBundleFactorsByMaterial', () => {
  const table = { 'H20-40': [7, 9] };
  const inTable = { id: 1n, name: 'Sắt hộp', spec: '20x40' };
  const outTable = { id: 2n, name: 'Sắt hộp', spec: '25x50' };

  it('quy cách trong bảng -> hệ số của quy cách, khoá = id vật tư', () => {
    expect(
      buildBundleFactorsByMaterial([inTable], table, { splitMode: false, blockMissing: false }),
    ).toEqual({ '1': [7, 9] });
  });

  it('ngoài bảng, MC Tự động thuần, không chặn -> không gửi khoá', () => {
    expect(
      buildBundleFactorsByMaterial([inTable, outTable], table, {
        splitMode: false,
        blockMissing: false,
      }),
    ).toEqual({ '1': [7, 9] });
  });

  it('ngoài bảng, MC Tự động thuần, chặn -> BadRequest tiếng Việt', () => {
    expect(() =>
      buildBundleFactorsByMaterial([outTable], table, { splitMode: false, blockMissing: true }),
    ).toThrow(BadRequestException);
  });

  it('ngoài bảng, chế độ 2 máy -> null, không chặn', () => {
    expect(
      buildBundleFactorsByMaterial([inTable, outTable], table, {
        splitMode: true,
        blockMissing: true,
      }),
    ).toEqual({ '1': [7, 9], '2': null });
  });

  it('bảng rỗng -> {}', () => {
    expect(
      buildBundleFactorsByMaterial([inTable], {}, { splitMode: true, blockMissing: true }),
    ).toEqual({});
  });
});
