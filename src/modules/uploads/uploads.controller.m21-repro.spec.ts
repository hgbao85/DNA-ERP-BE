import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import type { CloudinaryService } from './cloudinary.service';
import { UploadsController } from './uploads.controller';

// M21: tổ KCS chuyền kiểm ghi mảnh lỗi (bắt buộc ảnh) phải tải được ẢNH dù cờ CK_DG_QR_ENABLED tắt (tài liệu giữ như cũ).
describe('UploadsController - KCS chuyền kiểm tải ảnh bất kể cờ (M21)', () => {
  const prev = process.env.CK_DG_QR_ENABLED;
  afterEach(() => {
    if (prev === undefined) delete process.env.CK_DG_QR_ENABLED;
    else process.env.CK_DG_QR_ENABLED = prev;
  });
  const controller = new UploadsController({} as CloudinaryService);
  const worker = (mfgRole: string): AuthenticatedUser => ({
    id: 'u',
    username: 'u',
    email: null,
    roles: ['FLOOR_WORKER'],
    permissions: [],
    mfgRole,
    warehouseScope: null,
  });

  it('M21: cờ TẮT, KCS_CHUYEN_KIEM tải ảnh -> qua cổng (thiếu tệp = 400, không 403)', async () => {
    delete process.env.CK_DG_QR_ENABLED;
    await expect(
      controller.uploadImage(undefined, worker('KCS_CHUYEN_KIEM')),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // Lead 16/12 (QA soát độc lập): màn KCS chỉ dùng ảnh -> chỉ mở cổng ẢNH khi cờ tắt; tài liệu giữ như cũ (chỉ khi bật cờ).
  it('M21: cờ TẮT, KCS_CHUYEN_KIEM tải tài liệu -> vẫn 403 (chỉ mở cổng ảnh)', async () => {
    delete process.env.CK_DG_QR_ENABLED;
    await expect(
      controller.uploadDocument(undefined, worker('KCS_CHUYEN_KIEM')),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('M21: cờ BẬT, KCS_CHUYEN_KIEM tải tài liệu -> qua cổng như cũ (thiếu tệp = 400)', async () => {
    process.env.CK_DG_QR_ENABLED = 'true';
    await expect(
      controller.uploadDocument(undefined, worker('KCS_CHUYEN_KIEM')),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('giữ cũ: cờ TẮT, CHUYEN_KIEM vẫn 403', async () => {
    delete process.env.CK_DG_QR_ENABLED;
    await expect(controller.uploadImage(undefined, worker('CHUYEN_KIEM'))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('giữ cũ: cờ TẮT, công nhân tổ khác (HAN) vẫn 403', async () => {
    delete process.env.CK_DG_QR_ENABLED;
    await expect(controller.uploadImage(undefined, worker('HAN'))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('giữ cũ: cờ BẬT, CHUYEN_KIEM qua cổng (thiếu tệp = 400)', async () => {
    process.env.CK_DG_QR_ENABLED = 'true';
    await expect(controller.uploadImage(undefined, worker('CHUYEN_KIEM'))).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
