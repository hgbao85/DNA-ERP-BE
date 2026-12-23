-- AlterTable
ALTER TABLE "system_config" ADD COLUMN     "countableUnits" TEXT[] DEFAULT ARRAY['Cái', 'Con', 'Tấm', 'Thùng', 'Bộ', 'Cuộn', 'Cây', 'Tờ', 'Nhãn', 'Hộp', 'Lon', 'Chân', 'Đôi', 'Can', 'Dây', 'Bình', 'Hũ', 'Đoạn', 'Gói']::TEXT[];
