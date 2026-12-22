import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { IsSystemUploadUrl } from '../../../common/validators/system-upload-url.validator';
import {
  CancelledGoodsKind,
  CancelledGoodsReceiveStatus,
  ProductionOrderCancelStatus,
  ProductionOrderCutDecision,
} from '../../../generated/prisma/client';

/** KHSX đề nghị huỷ 1 SKU (1 lệnh sản xuất) - huỷ lệnh theo SKU đợt 1 (23/11/2026). */
export class CreateOrderCancelRequestDto {
  @ApiProperty({ description: 'Id lệnh sản xuất (ProductionOrder) của SKU cần huỷ' })
  @IsString()
  @Matches(/^\d+$/)
  productionOrderId!: string;

  @ApiProperty()
  @IsString()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @MinLength(1)
  @MaxLength(1000)
  reason!: string;
}

export class DecideOrderCancelRequestDto {
  @ApiProperty({ description: 'true = duyệt huỷ, false = từ chối (bắt buộc ghi note)' })
  @IsBoolean()
  approve!: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

/** 1 dòng cây nhập trả: loại sắt + chiều dài (cây nguyên = dài cây xuất; cây lẻ = phần còn lại) + số cây. */
export class SteelReturnLineDto {
  @ApiProperty()
  @IsString()
  @Matches(/^\d+$/)
  materialId!: string;

  @ApiProperty({ description: 'Chiều dài cây trả (mm)' })
  @IsInt()
  @Min(1)
  @Max(20000)
  lengthMm!: number;

  @ApiProperty()
  @IsInt()
  @Min(1)
  @Max(10000)
  bars!: number;
}

/** Huỷ lệnh đợt 2 - Q3 (nghiệp vụ 24/11/2026): QLSX quyết sắt đã xuất chưa cắt của SKU đã huỷ. */
export class DecideCutDto {
  @ApiProperty({ enum: ProductionOrderCutDecision })
  @IsEnum(ProductionOrderCutDecision)
  decision!: ProductionOrderCutDecision;

  @ApiPropertyOptional({
    type: [SteelReturnLineDto],
    description: 'Chỉ khi STOP: cây nhập trả kho Phôi',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SteelReturnLineDto)
  returns?: SteelReturnLineDto[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

/** Huỷ lệnh đợt 2 - Q5/Q6: KHSX chuyển hàng của SKU đã huỷ sang 1 dòng SKU đang chạy. */
export class TransferCancelledGoodsDto {
  @ApiProperty({ enum: CancelledGoodsKind })
  @IsEnum(CancelledGoodsKind)
  kind!: CancelledGoodsKind;

  @ApiProperty({ description: 'Dòng SKU (ProductionInvoiceItem) nhận hàng' })
  @IsString()
  @Matches(/^\d+$/)
  targetItemId!: string;

  @ApiPropertyOptional({ description: 'Chỉ WOVEN: mảnh khung đan' })
  @IsOptional()
  @IsString()
  @Matches(/^\d+$/)
  pieceId?: string;

  @ApiProperty()
  @IsInt()
  @Min(1)
  @Max(100000)
  qty!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class ListOrderCancelRequestsQueryDto {
  @ApiPropertyOptional({ enum: ProductionOrderCancelStatus })
  @IsOptional()
  @IsEnum(ProductionOrderCancelStatus)
  status?: ProductionOrderCancelStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^\d+$/)
  productionInvoiceId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^\d+$/)
  productionOrderId?: string;
}

/** Nghiệp vụ 26/11 câu 2: 1 dòng sắt tổ cắt trả về chờ thủ kho Phôi xác nhận. */
export interface PendingSteelReturnDto {
  id: string;
  productionInvoiceId: string;
  lenhCode: string;
  factoryCode: string;
  materialCode: string;
  materialName: string;
  lengthMm: number;
  bars: number;
  warehouseName: string;
  createdByName: string;
  createdAt: string;
}

export class ConfirmSteelReturnDto {
  /** Số cây thủ kho đếm thực nhận (≤ số QLSX ghi trả). */
  @IsInt()
  @Min(0)
  countedBars!: number;
}

/** Nghiệp vụ 28/11 (phương án a): QLSX ghi trả thêm cây thủ kho đếm thiếu (≤ phần thiếu còn treo). */
export class MakeupSteelReturnDto {
  @IsInt()
  @Min(1)
  bars!: number;
}

/** Nghiệp vụ 28/11 (phương án a): QLSX xác nhận mất phần cây thiếu - bắt buộc lý do. */
export class MarkSteelReturnLostDto {
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3, { message: 'Ghi lý do xác nhận mất (ít nhất 3 ký tự)' })
  @MaxLength(500)
  note!: string;
}

/** Nghiệp vụ 26/11 câu 1: khung đan lấy tồn khác kho thành phẩm, đang chuyển - chờ thủ kho nơi nhận xác nhận. */
export interface WovenInTransitDto {
  id: string;
  qty: number;
  pieceCode: string;
  pieceName: string;
  targetLenhCode: string;
  targetFactoryCode: string;
  sourceLenhCode: string;
  sourceFactoryCode: string;
  fromWarehouseName: string;
  toWarehouseName: string;
  createdAt: string;
  /** Lệnh nhận đã huỷ khi khung còn đang chuyển: nhận bao nhiêu thành tồn ở kho này, phần không nhận về lại kho nguồn. */
  targetCancelled: boolean;
}

/** Phiếu chuyển hàng đã đóng gói giữa 2 kho thành phẩm (22/12/2026). */
export interface PackedTransferDto {
  id: string;
  slipCode: string;
  status: CancelledGoodsReceiveStatus;
  /** Số bộ ghi trên phiếu. */
  sentQty: number;
  /** Chờ = số gửi, đã nhận = số thực nhận, huỷ = 0. */
  qty: number;
  factoryCode: string;
  productName: string;
  wireName: string | null;
  cushionName: string | null;
  sourceLenhCode: string;
  targetLenhCode: string;
  fromWarehouseCode: string;
  fromWarehouseName: string;
  toWarehouseCode: string;
  toWarehouseName: string;
  note: string | null;
  createdByName: string;
  createdAt: string;
  /** Lệnh nhận đã huỷ khi hàng còn đang chuyển: nhận bao nhiêu thành hàng của SKU đã huỷ ở kho này. */
  targetCancelled: boolean;
}

export class ReceivePackedTransferDto {
  /** Ảnh phiếu chuyển đã ký (bắt buộc ≥ 1 khi nhận > 0 bộ) - chỉ tệp do hệ thống tải lên. */
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @IsSystemUploadUrl({ each: true })
  signedSlipUrls!: string[];

  @ApiProperty({ description: 'Số bộ thực nhận (0..số gửi). Phần không nhận về lại kho giao.' })
  @IsInt()
  @Min(0)
  receivedQty!: number;

  @ApiPropertyOptional({ description: 'Bắt buộc khi nhận ít hơn số gửi' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class CancelPackedTransferDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason!: string;
}

export class ConfirmWovenReceivedDto {
  /** Ảnh phiếu chuyển đã ký (bắt buộc ≥ 1 khi nhận > 0 khung). */
  @IsArray()
  @IsString({ each: true })
  signedSlipUrls!: string[];

  /** Số khung thực nhận (0..số đang chuyển); bỏ trống = nhận đủ. Phần không nhận về lại kho nguồn. */
  @IsOptional()
  @IsInt()
  @Min(0)
  receivedQty?: number;
}
