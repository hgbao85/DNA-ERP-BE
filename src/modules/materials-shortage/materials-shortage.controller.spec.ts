import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PERMISSION_MODULES } from '../../common/constants/permission-modules.constant';
import { MaterialsShortageQueryDto } from './dto/materials-shortage-query.dto';
import { MaterialsShortageController } from './materials-shortage.controller';

describe('MaterialsShortageController', () => {
  it('chuyển horizonDays sang service, trả nguyên kết quả', async () => {
    const response = { rows: [] };
    const service = { get: jest.fn().mockResolvedValue(response) };
    const controller = new MaterialsShortageController(service as never);
    await expect(controller.get({ horizonDays: 21 })).resolves.toBe(response);
    expect(service.get).toHaveBeenCalledWith(21);
  });

  it('gắn quyền PURCHASE_PROPOSAL:VIEW', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- chỉ đọc metadata của handler, không gọi
    const handler = MaterialsShortageController.prototype.get;
    const meta = Reflect.getMetadataKeys(handler)
      .map((k) => Reflect.getMetadata(k, handler) as unknown)
      .flat();
    expect(JSON.stringify(meta)).toContain(PERMISSION_MODULES.PURCHASE_PROPOSAL);
    expect(JSON.stringify(meta)).toContain('VIEW');
  });

  describe('horizonDays', () => {
    const errorsFor = async (raw: unknown) =>
      (await validate(plainToInstance(MaterialsShortageQueryDto, { horizonDays: raw }))).flatMap(
        (e) => Object.values(e.constraints ?? {}),
      );

    it('chấp nhận 7..60 (chuỗi từ query) và bỏ trống', async () => {
      expect(await errorsFor('7')).toEqual([]);
      expect(await errorsFor('60')).toEqual([]);
      expect(await errorsFor(undefined)).toEqual([]);
    });

    it('sai thì báo tiếng Việt', async () => {
      expect(await errorsFor('6')).toEqual(['Số ngày nhìn trước tối thiểu là 7']);
      expect(await errorsFor('61')).toEqual(['Số ngày nhìn trước tối đa là 60']);
      expect(await errorsFor('abc')).toContain('Số ngày nhìn trước phải là số nguyên');
      expect(await errorsFor('10.5')).toContain('Số ngày nhìn trước phải là số nguyên');
    });
  });
});
