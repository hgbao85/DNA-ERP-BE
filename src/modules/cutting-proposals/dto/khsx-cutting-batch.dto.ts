import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** Luồng mới 08/12/2026: KHSX chọn xưởng cho phương án MC Tự động chưa có xưởng -> phần mềm tính lại theo xưởng đó. */
export class ReworkForWorkshopDto {
  @ApiProperty({ description: 'Workshop.id xưởng KHSX chọn' })
  @IsString()
  @IsNotEmpty({ message: 'Chọn xưởng' })
  workshopId!: string;
}

/** Gói 1 (câu 2a): KHSX "Trả lại" phương án QLSX tính, bắt buộc ghi lý do. */
export class ReturnBatchSolveDto {
  @ApiProperty({ description: 'Lý do trả lại (hao cao, sai máy, sai chiều dài cây...)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
