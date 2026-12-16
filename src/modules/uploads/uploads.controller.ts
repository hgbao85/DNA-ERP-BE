import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { BUSINESS_ROLES } from '../../common/constants/roles.constant';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../../common/interfaces/jwt-payload.interface';
import { isCkDgQrEnabled } from '../ck-dg-qr/ck-dg-qr.config';
import { CloudinaryService } from './cloudinary.service';
import { contentMatchesDeclaredType } from './file-signature.util';

/**
 * B5 (17/11): tài khoản CHỈ là công nhân xưởng (đăng nhập PIN ở máy quét QR) không có màn nào upload - chặn để tài khoản
 * dùng chung trên xưởng không đẩy được file lên kho lưu trữ. Mọi vai trò nghiệp vụ khác giữ nguyên (KCS, kho, mua hàng,
 * Sales, định mức, KHSX, Admin... đều có màn upload). Ngoại lệ:
 * - KCS chuyền kiểm ghi mảnh lỗi (bắt buộc ≥ 1 ảnh, màn dùng cả khi công tắc CK_DG_QR_ENABLED tắt - sửa 16/12/2026) -> luôn tải
 *   được ẢNH; tài liệu (PDF / Excel) chỉ khi bật công tắc như trước (màn KCS không dùng tài liệu).
 * - Công nhân chuyền kiểm chụp ảnh lỗi bằng điện thoại (C1, 24/11/2026) -> chỉ khi bật công tắc.
 */
function assertMayUpload(user: AuthenticatedUser | undefined, kind: 'image' | 'document'): void {
  const roles = user?.roles ?? [];
  const scanOn = isCkDgQrEnabled();
  if (user?.mfgRole === 'KCS_CHUYEN_KIEM' && (kind === 'image' || scanOn)) return;
  if (scanOn && user?.mfgRole === 'CHUYEN_KIEM') return;
  if (roles.length > 0 && roles.every((r) => r === BUSINESS_ROLES.FLOOR_WORKER)) {
    throw new ForbiddenException('Tài khoản công nhân xưởng không tải file lên được');
  }
}

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/// Phiếu duyệt của Sếp là bản in KÝ TAY rồi chụp/scan - thực tế ra ảnh điện thoại (vài MB) hoặc
/// PDF scan nhiều trang, nên trần rộng hơn ảnh thường.
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const ALLOWED_DOCUMENT_MIME_TYPES = new Set([
  ...ALLOWED_MIME_TYPES,
  'application/pdf',
  'application/vnd.ms-excel', // .xls
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
]);

/**
 * Endpoint upload dùng chung cho mọi form trong app (không riêng module nào) - trả về URL
 * (Cloudinary secure_url) để FE tự gắn vào field tương ứng của entity đang sửa.
 */
@ApiTags('Uploads')
@ApiBearerAuth()
@Controller({ path: 'uploads', version: '1' })
export class UploadsController {
  constructor(private readonly cloudinaryService: CloudinaryService) {}

  @Post('image')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_IMAGE_BYTES },
    }),
  )
  async uploadImage(
    @UploadedFile() file?: Express.Multer.File,
    @CurrentUser() user?: AuthenticatedUser,
  ): Promise<{ imageUrl: string }> {
    assertMayUpload(user, 'image');
    if (!file) {
      throw new BadRequestException('Thiếu file ảnh (field "file")');
    }
    if (
      !ALLOWED_MIME_TYPES.has(file.mimetype) ||
      !contentMatchesDeclaredType(file.buffer, file.mimetype)
    ) {
      throw new BadRequestException('Chỉ chấp nhận ảnh JPEG/PNG/WEBP/GIF');
    }

    const imageUrl = await this.cloudinaryService.uploadBuffer(file.buffer, 'dna-erp');
    return { imageUrl };
  }

  /**
   * Tài liệu đính kèm (ảnh + PDF + Excel) - hiện dùng cho phiếu Sếp đã ký ở luồng duyệt mua hàng
   * (2026-08-27, xem PurchaseProposalsService.bossApprove).
   *
   * Tách khỏi /uploads/image thay vì nới allowlist của nó: 4 màn khác đang dùng route kia và cần
   * giữ contract CHỈ-ẢNH cho chặt (chúng render thẳng vào <img>, nhận PDF vào là hỏng giao diện).
   */
  @Post('document')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_DOCUMENT_BYTES },
    }),
  )
  async uploadDocument(
    @UploadedFile() file?: Express.Multer.File,
    @CurrentUser() user?: AuthenticatedUser,
  ): Promise<{ fileUrl: string }> {
    assertMayUpload(user, 'document');
    if (!file) {
      throw new BadRequestException('Thiếu file (field "file")');
    }
    if (
      !ALLOWED_DOCUMENT_MIME_TYPES.has(file.mimetype) ||
      !contentMatchesDeclaredType(file.buffer, file.mimetype)
    ) {
      throw new BadRequestException('Chỉ chấp nhận ảnh (JPEG/PNG/WEBP/GIF), PDF hoặc Excel');
    }

    // PDF/Excel PHẢI đi resource_type='raw' - pipeline ảnh của Cloudinary từ chối/làm hỏng chúng.
    const isImage = ALLOWED_MIME_TYPES.has(file.mimetype);
    const fileUrl = await this.cloudinaryService.uploadBuffer(
      file.buffer,
      'dna-erp/approvals',
      isImage ? 'image' : 'raw',
    );
    return { fileUrl };
  }
}
