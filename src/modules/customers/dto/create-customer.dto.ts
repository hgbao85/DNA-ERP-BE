import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

export class CreateCustomerDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  name!: string;

  @ApiPropertyOptional({
    description: 'Nới lỏng NOT NULL - khách xuất khẩu thường không có SĐT nội địa',
  })
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  address?: string;

  @ApiPropertyOptional({ description: 'Chỉ có ý nghĩa với khách xuất khẩu' })
  @IsOptional()
  @IsString()
  country?: string;

  @ApiPropertyOptional({
    description: "Thị trường/kênh bán, vd 'Amazon/Walmart' - chỉ khách xuất khẩu",
  })
  @IsOptional()
  @IsString()
  market?: string;

  @ApiPropertyOptional({ description: 'Người liên hệ phía khách - chỉ khách xuất khẩu' })
  @IsOptional()
  @IsString()
  contactName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  /** Lượt 6c (02/12/2026): Sales phụ trách khách (id tài khoản Sales). null = bỏ trống (mọi Sales gán hàng "chưa rõ PO" được). */
  @ApiPropertyOptional({
    nullable: true,
    description: 'Id tài khoản Sales phụ trách; null = bỏ trống',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(64)
  salesOwnerId?: string | null;
}
