import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateFloorWorkerDto, ResetFloorWorkerPasswordDto } from './floor-worker.dto';

/** 09/12/2026: QLSX đặt mật khẩu cho công nhân - tối thiểu 8 ký tự, bắt buộc khi tạo. */
describe('mật khẩu công nhân (DTO)', () => {
  const create = (password?: string) =>
    plainToInstance(CreateFloorWorkerDto, {
      username: 'phoi.b',
      firstName: 'B',
      lastName: 'C',
      stage: 'PHOI',
      password,
    });

  it('tạo: thiếu hoặc ngắn hơn 8 ký tự thì lỗi "Mật khẩu tối thiểu 8 ký tự"', async () => {
    const short = await validate(create('1234567'));
    expect(JSON.stringify(short)).toContain('Mật khẩu tối thiểu 8 ký tự');
    expect((await validate(create(undefined))).length).toBeGreaterThan(0);
  });

  it('tạo: đủ 8 ký tự thì hợp lệ', async () => {
    expect(await validate(create('12345678'))).toHaveLength(0);
  });

  it('đặt lại: cùng luật >= 8', async () => {
    const bad = await validate(
      plainToInstance(ResetFloorWorkerPasswordDto, { password: 'abcdefg' }),
    );
    expect(JSON.stringify(bad)).toContain('Mật khẩu tối thiểu 8 ký tự');
    expect(
      await validate(plainToInstance(ResetFloorWorkerPasswordDto, { password: 'abcdefgh' })),
    ).toHaveLength(0);
  });
});
