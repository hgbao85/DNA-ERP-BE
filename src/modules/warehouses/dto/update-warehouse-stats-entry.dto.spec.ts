import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateWorkshopStatsEntryDto } from '../../workshops/dto/update-workshop-stats-entry.dto';
import { UpdateWarehouseStatsEntryDto } from './update-warehouse-stats-entry.dto';

/**
 * 09/12/2026 (tester-api phát hiện): ValidationPipe chạy `enableImplicitConversion` nên `{ enabled: 'x' }` từng bị ép thành true và
 * BẬT công tắc. Hai DTO công tắc (kho thành phẩm, xưởng) phải giữ giá trị gốc để `@IsBoolean` chặn 400.
 */
describe.each([
  ['kho thành phẩm', UpdateWarehouseStatsEntryDto],
  ['xưởng', UpdateWorkshopStatsEntryDto],
] as const)('DTO công tắc %s', (_name, Dto) => {
  const check = async (body: Record<string, unknown>) => {
    const dto = plainToInstance(Dto, body, { enableImplicitConversion: true });
    return { dto, errors: await validate(dto) };
  };

  it.each([['x'], ['true'], [1], [null]])(
    'enabled = %p -> lỗi, không bị ép thành boolean',
    async (v) => {
      const { errors } = await check({ enabled: v });
      expect(errors).toHaveLength(1);
      expect(Object.values(errors[0].constraints ?? {})).toContain(
        'Giá trị bật / tắt phải là true hoặc false',
      );
    },
  );

  it.each([[true], [false]])('enabled = %p -> hợp lệ, giữ nguyên', async (v) => {
    const { dto, errors } = await check({ enabled: v });
    expect(errors).toHaveLength(0);
    expect(dto.enabled).toBe(v);
  });
});
