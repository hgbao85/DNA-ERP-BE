import { ForbiddenException } from '@nestjs/common';
import { CkDgQrController } from './ck-dg-qr.controller';
import type { CkDgQrService } from './ck-dg-qr.service';

const WORKER_NO_REPORT = 'Công nhân không tự báo nữa - thủ kho thành phẩm nhập ở màn kho';

/** 09/12/2026: công nhân chuyền kiểm / đóng gói không còn quét báo - thủ kho thành phẩm nhập thay ở màn kho. */
describe('CkDgQrController - công nhân quét báo chuyền kiểm / đóng gói', () => {
  const service = { reportTransferCheck: jest.fn(), reportPacking: jest.fn() };
  const controller = new CkDgQrController(service as unknown as CkDgQrService);

  beforeEach(() => jest.clearAllMocks());

  it('POST ck-dg/scan/:token/transfer-check -> 403 đúng câu, không gọi service (không đụng DB)', () => {
    expect(() => controller.reportTransferCheck()).toThrow(
      new ForbiddenException(WORKER_NO_REPORT),
    );
    expect(service.reportTransferCheck).not.toHaveBeenCalled();
  });

  it('POST ck-dg/scan/:token/packing -> 403 đúng câu, không gọi service (không đụng DB)', () => {
    expect(() => controller.reportPacking()).toThrow(new ForbiddenException(WORKER_NO_REPORT));
    expect(service.reportPacking).not.toHaveBeenCalled();
  });
});
