import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateUserDto } from './update-user.dto';

/** Gói 2: statsStages chỉ nhận PHOI / HAN / SON, câu lỗi tiếng Việt. */
describe('UpdateUserDto - statsStages', () => {
  const check = async (body: object) => validate(plainToInstance(UpdateUserDto, body));
  const messages = async (body: object) =>
    (await check(body)).flatMap((e) => Object.values(e.constraints ?? {}));

  it('nhận [], một hoặc nhiều tổ hợp lệ', async () => {
    expect(await check({ statsStages: [] })).toHaveLength(0);
    expect(await check({ statsStages: ['PHOI', 'HAN', 'SON'] })).toHaveLength(0);
  });

  it('tổ ngoài Phôi / Hàn / Sơn -> "Chỉ chọn tổ Phôi, Hàn, Sơn"', async () => {
    expect(await messages({ statsStages: ['KCS'] })).toContain('Chỉ chọn tổ Phôi, Hàn, Sơn');
    expect(await messages({ statsStages: ['PHOI', 'DAN'] })).toContain(
      'Chỉ chọn tổ Phôi, Hàn, Sơn',
    );
  });

  it('không phải mảng -> cũng câu tiếng Việt đó', async () => {
    expect(await messages({ statsStages: 'PHOI' })).toContain('Chỉ chọn tổ Phôi, Hàn, Sơn');
  });

  it('không gửi statsStages là hợp lệ; workshopId null / số hợp lệ, chữ thì lỗi', async () => {
    expect(await check({})).toHaveLength(0);
    expect(await check({ workshopId: null })).toHaveLength(0);
    expect(await check({ workshopId: '3' })).toHaveLength(0);
    expect((await check({ workshopId: 'abc' })).length).toBeGreaterThan(0);
  });
});
