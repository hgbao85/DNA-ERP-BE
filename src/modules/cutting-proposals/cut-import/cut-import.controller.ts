import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { CutImportService } from './cut-import.service';

/** Lớn hơn giới hạn 4 MB của bộ kiểm để người dùng nhận câu tiếng Việt thay vì lỗi của multer. */
const UPLOAD_LIMIT_BYTES = 5 * 1024 * 1024;

const JsonFile = () =>
  FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: UPLOAD_LIMIT_BYTES },
  });

const FILE_BODY = {
  schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } },
};

export function readJsonFile(file: Express.Multer.File | undefined): unknown {
  if (!file) throw new BadRequestException('Chưa gửi dữ liệu bảng cắt');
  try {
    return JSON.parse(file.buffer.toString('utf8')) as unknown;
  } catch {
    throw new BadRequestException('Dữ liệu gửi lên sai định dạng, tải lại file');
  }
}

/** Quyền nhập theo `statsStages` (kiểm ở service), không theo ma trận module:action. */
@ApiTags('Cutting Imports')
@ApiBearerAuth()
@Controller({ path: 'cutting-imports', version: '1' })
export class CutImportController {
  constructor(private readonly cutImport: CutImportService) {}

  @Get('status')
  status(@CurrentUser('id') userId: string) {
    return this.cutImport.status(userId);
  }

  @Get('options')
  options(@CurrentUser('id') userId: string) {
    return this.cutImport.options(userId);
  }

  @Post('match')
  @HttpCode(HttpStatus.OK)
  @ApiConsumes('multipart/form-data')
  @ApiBody(FILE_BODY)
  @UseInterceptors(JsonFile())
  match(@CurrentUser('id') userId: string, @UploadedFile() file?: Express.Multer.File) {
    return this.cutImport.match(userId, readJsonFile(file));
  }

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @ApiConsumes('multipart/form-data')
  @ApiBody(FILE_BODY)
  @UseInterceptors(JsonFile())
  preview(@CurrentUser('id') userId: string, @UploadedFile() file?: Express.Multer.File) {
    return this.cutImport.preview(userId, readJsonFile(file));
  }

  @Post()
  @ApiConsumes('multipart/form-data')
  @ApiBody(FILE_BODY)
  @UseInterceptors(JsonFile())
  save(
    @CurrentUser('id') userId: string,
    @Headers('Idempotency-Key') idempotencyKey: string | undefined,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.cutImport.save(userId, idempotencyKey, readJsonFile(file));
  }

  @Get()
  list(@CurrentUser('id') userId: string) {
    return this.cutImport.list(userId);
  }

  @Get(':id')
  detail(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.cutImport.detail(userId, id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.cutImport.remove(userId, id);
  }
}
