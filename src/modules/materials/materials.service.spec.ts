import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { Prisma, StockLedgerRefType } from '../../generated/prisma/client';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { MaterialsService } from './materials.service';

/** `code` truyền cho lệnh gọi `create()`/`update()` gần nhất trên 1 jest.Mock chưa gõ kiểu
 * (jest.Mock trần -> .mock.calls là any[][]) - cast tường minh 1 chỗ duy nhất thay vì lặp lại
 * `expect.objectContaining` lồng nhau ở từng test (bị @typescript-eslint/no-unsafe-assignment
 * chặn commit vì TS không suy được kiểu qua nhiều lớp objectContaining lồng nhau). */
function createdCode(mock: jest.Mock): unknown {
  const calls = mock.mock.calls as Array<[{ data?: { code?: unknown } }]>;
  return calls.at(-1)?.[0]?.data?.code;
}

describe('MaterialsService', () => {
  let service: MaterialsService;
  let prisma: {
    material: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      delete: jest.Mock;
    };
    materialGroup: { findUnique: jest.Mock; findMany: jest.Mock };
    warehouse: { findUniqueOrThrow: jest.Mock; findUnique: jest.Mock };
    segmentSpec: { deleteMany: jest.Mock };
    materialSupplier: { deleteMany: jest.Mock };
    pieceBom: { findMany: jest.Mock };
    partBom: { findMany: jest.Mock };
    pieceMaterialItem: { findMany: jest.Mock };
    pieceMaterialYield: { findMany: jest.Mock };
    consumableBom: { findMany: jest.Mock };
    bomAccessoryItem: { findMany: jest.Mock };
    bomOption: { findMany: jest.Mock };
    $transaction: jest.Mock;
  };
  let cloudinary: { deleteByUrl: jest.Mock };
  let stockLedger: { postEntry: jest.Mock };

  const existingMaterial = {
    id: 1n,
    code: 'SAT-01',
    name: 'Sat cay',
    unit: 'kg',
    materialGroupId: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    prisma = {
      material: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        delete: jest.fn(),
      },
      materialGroup: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      warehouse: {
        findUniqueOrThrow: jest.fn(),
        // 19/11: kiểm phạm vi kho khi ghi tồn đầu - kho 9 = kho Phụ kiện.
        findUnique: jest.fn().mockResolvedValue({ code: 'vat-tu-tp', name: 'Kho Phụ kiện' }),
      },
      segmentSpec: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      materialSupplier: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      pieceBom: { findMany: jest.fn().mockResolvedValue([]) },
      partBom: { findMany: jest.fn().mockResolvedValue([]) },
      pieceMaterialItem: { findMany: jest.fn().mockResolvedValue([]) },
      pieceMaterialYield: { findMany: jest.fn().mockResolvedValue([]) },
      consumableBom: { findMany: jest.fn().mockResolvedValue([]) },
      bomAccessoryItem: { findMany: jest.fn().mockResolvedValue([]) },
      bomOption: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(),
    };
    // remove() truyền 1 callback (tx) => Promise, bulkUpdateWaste() truyền 1 mảng Promise
    // (overload "sequential array" của Prisma $transaction) - mock phải xử lý được cả 2 dạng.
    prisma.$transaction.mockImplementation((arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: typeof prisma) => Promise<unknown>)(prisma)
        : Promise.all(arg as Promise<unknown>[]),
    );
    cloudinary = { deleteByUrl: jest.fn().mockResolvedValue(undefined) };
    stockLedger = { postEntry: jest.fn().mockResolvedValue(undefined) };
    service = new MaterialsService(
      prisma as unknown as PrismaServiceType,
      cloudinary as unknown as CloudinaryService,
      stockLedger as unknown as StockLedgerService,
    );
  });

  describe('create', () => {
    it('creates a material when the code is free', async () => {
      prisma.material.findUnique.mockResolvedValue(null);
      prisma.material.create.mockResolvedValue(existingMaterial);

      const result = await service.create({ code: 'SAT-01', name: 'Sat cay', unit: 'kg' });

      expect(result.id).toBe('1');
      expect(prisma.material.create).toHaveBeenCalled();
    });

    it('rejects a duplicate code with 409, does not write', async () => {
      prisma.material.findUnique.mockResolvedValue(existingMaterial);

      await expect(
        service.create({ code: 'SAT-01', name: 'Trung code', unit: 'kg' } as any),
      ).rejects.toThrow(ConflictException);
      expect(prisma.material.create).not.toHaveBeenCalled();
    });

    // Trung bình, audit toàn diện 09/09/2026: findUnique() pre-check chỉ chặn trường hợp thường -
    // 2 request tạo cùng code gần như đồng thời đều đọc thấy "chưa tồn tại" rồi cùng tới create(),
    // request thua bị DB unique constraint chặn thật (P2002) - trước đây lỗi này thoát thẳng ra
    // AllExceptionsFilter thành "Duplicate value for: code" chung chung thay vì đúng lỗi nghiệp vụ
    // 409 rõ ràng như nhánh pre-check phía trên.
    it('race: rejects with the SAME friendly 409 when create() loses the DB unique constraint (P2002)', async () => {
      prisma.material.findUnique.mockResolvedValue(null); // pre-check: chưa thấy (thua race)
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.9.0',
      });
      prisma.material.create.mockRejectedValue(p2002);

      await expect(
        service.create({ code: 'SAT-01', name: 'Trung code', unit: 'kg' } as any),
      ).rejects.toThrow(new ConflictException('Vật tư "SAT-01" đã tồn tại'));
    });

    it('auto-generates a code when none is given (no group -> fallback prefix VT)', async () => {
      prisma.material.findMany.mockResolvedValue([]);
      prisma.material.findUnique.mockResolvedValue(null);
      prisma.material.create.mockResolvedValue({ ...existingMaterial, code: 'VT-001' });

      await service.create({ name: 'Khong co ma', unit: 'kg' });

      expect(prisma.materialGroup.findUnique).not.toHaveBeenCalled();
      expect(prisma.material.findMany).toHaveBeenCalledWith({
        where: { code: { startsWith: 'VT-' } },
        select: { code: true },
      });
      expect(createdCode(prisma.material.create)).toBe('VT-001');
    });

    it('treats a whitespace-only code as absent and auto-generates instead (no blank code written)', async () => {
      prisma.material.findMany.mockResolvedValue([]);
      prisma.material.findUnique.mockResolvedValue(null);
      prisma.material.create.mockResolvedValue({ ...existingMaterial, code: 'VT-001' });

      await service.create({ code: '   ', name: 'Whitespace code', unit: 'kg' });

      expect(createdCode(prisma.material.create)).toBe('VT-001');
    });

    it("auto-generates a code from the group's codePrefix, continuing past the highest used sequence", async () => {
      prisma.materialGroup.findUnique.mockResolvedValue({
        id: 7n,
        name: 'Sắt',
        systemKey: 'STEEL_BAR',
        codePrefix: 'SAT',
      });
      prisma.material.findMany.mockResolvedValue([{ code: 'SAT-001' }, { code: 'SAT-003' }]);
      prisma.material.findUnique.mockResolvedValue(null);
      prisma.material.create.mockResolvedValue({ ...existingMaterial, code: 'SAT-004' });

      await service.create({
        name: 'Sat vuong',
        unit: 'cay',
        materialGroupId: '7',
        steelSubGroup: 'SOFTWARE',
      });

      expect(prisma.material.findMany).toHaveBeenCalledWith({
        where: { code: { startsWith: 'SAT-' } },
        select: { code: true },
      });
      expect(createdCode(prisma.material.create)).toBe('SAT-004');
    });

    it('28/12: nhóm Sắt không đánh dấu xuất dùng chung được', async () => {
      prisma.materialGroup.findUnique.mockResolvedValue({
        id: 7n,
        systemKey: 'STEEL_BAR',
        codePrefix: 'SAT',
      });
      prisma.material.findUnique.mockResolvedValue(null);
      await expect(
        service.create({
          code: 'SAT-09',
          name: 'Sat vuong',
          unit: 'cay',
          materialGroupId: '7',
          steelSubGroup: 'SOFTWARE',
          sharedIssue: true,
        }),
      ).rejects.toThrow(/nhóm Sắt xuất theo lệnh/);
      expect(prisma.material.create).not.toHaveBeenCalled();
    });

    it('rejects a missing name/unit with a clean 400', async () => {
      await expect(service.create({ code: 'SAT-03' } as any)).rejects.toThrow(BadRequestException);
      expect(prisma.material.create).not.toHaveBeenCalled();
    });

    it('posts an OPENING_BALANCE stock-ledger entry when openingQty + warehouseId are given', async () => {
      prisma.material.findUnique.mockResolvedValue(null);
      prisma.material.create.mockResolvedValue({ ...existingMaterial, id: 5n, warehouseId: 9n });
      prisma.warehouse.findUniqueOrThrow.mockResolvedValue({ id: 99n, code: 'OPENING_BALANCE' });

      await service.create({
        code: 'BULONG-01',
        name: 'Bu long',
        unit: 'cai',
        warehouseId: '9',
        openingQty: 50,
      });

      expect(prisma.warehouse.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { code: 'OPENING_BALANCE' },
      });
      // 20/11: ghi CÙNG transaction với tạo vật tư (tham số thứ 2 = tx).
      expect(stockLedger.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          fromWarehouseId: 99n,
          toWarehouseId: 9n,
          materialId: 5n,
          qty: 50,
          refType: StockLedgerRefType.OPENING_BALANCE,
        }),
        expect.anything(),
      );
    });

    describe('19/11: tồn đầu chỉ ghi vào kho mình phụ trách', () => {
      const input = {
        code: 'BULONG-01',
        name: 'Bu long',
        unit: 'cai',
        warehouseId: '9',
        openingQty: 50,
      };
      beforeEach(() => {
        prisma.material.findUnique.mockResolvedValue(null);
        prisma.material.create.mockResolvedValue({ ...existingMaterial, id: 5n, warehouseId: 9n });
        prisma.warehouse.findUniqueOrThrow.mockResolvedValue({ id: 99n, code: 'OPENING_BALANCE' });
      });

      it('thủ kho kho khác -> 403, không tạo vật tư, không ghi tồn', async () => {
        await expect(
          service.create(input, { roles: ['WAREHOUSE_STAFF'], warehouseScope: 'thanh-pham' }),
        ).rejects.toThrow(ForbiddenException);
        expect(prisma.material.create).not.toHaveBeenCalled();
        expect(stockLedger.postEntry).not.toHaveBeenCalled();
      });

      it('tài khoản văn phòng chưa gán kho -> 403', async () => {
        await expect(
          service.create(input, { roles: ['WAREHOUSE_STAFF'], warehouseScope: null }),
        ).rejects.toThrow(ForbiddenException);
        expect(stockLedger.postEntry).not.toHaveBeenCalled();
      });

      it('thủ kho đúng kho -> ghi được; Admin / Giám đốc -> mọi kho', async () => {
        await service.create(input, {
          id: 'u-kho',
          roles: ['WAREHOUSE_STAFF'],
          warehouseScope: 'vat-tu-tp',
        });
        // 20/11: dòng tồn đầu ghi người tạo (sổ kho trước đây hiện "Người sửa: —").
        expect(stockLedger.postEntry).toHaveBeenLastCalledWith(
          expect.objectContaining({ createdById: 'u-kho' }),
          expect.anything(),
        );
        await service.create(input, { roles: ['ADMIN'], warehouseScope: null });
        await service.create(input, { roles: ['BOSS'], warehouseScope: null });
        expect(stockLedger.postEntry).toHaveBeenCalledTimes(3);
      });

      it('không kèm tồn đầu -> ai có quyền tạo vật tư cũng tạo được như cũ', async () => {
        await service.create(
          { code: 'BULONG-02', name: 'Bu long', unit: 'cai', warehouseId: '9' },
          { roles: ['WAREHOUSE_STAFF'], warehouseScope: null },
        );
        expect(prisma.material.create).toHaveBeenCalled();
        expect(stockLedger.postEntry).not.toHaveBeenCalled();
      });
    });

    it('does not post any stock-ledger entry when openingQty is absent', async () => {
      prisma.material.findUnique.mockResolvedValue(null);
      prisma.material.create.mockResolvedValue(existingMaterial);

      await service.create({
        code: 'SAT-01',
        name: 'Sat cay',
        unit: 'kg',
        warehouseId: '9',
      });

      expect(stockLedger.postEntry).not.toHaveBeenCalled();
    });

    it('rejects openingQty without warehouseId with a clean 400, does not write', async () => {
      await expect(
        service.create({ code: 'SAT-05', name: 'Sat cay', unit: 'kg', openingQty: 10 } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.material.create).not.toHaveBeenCalled();
      expect(stockLedger.postEntry).not.toHaveBeenCalled();
    });

    // % hao hụt mang 2 nghĩa ngược chiều tuỳ nhóm (xem resolveWasteFields) - group STEEL_BAR
    // giữ maxCuttingWastePercentage, ép purchaseWastePercentage về null dù dto có gửi.
    it('vật tư nhóm Sắt (STEEL_BAR): BỎ QUA maxCuttingWastePercentage (KHSX quyết ngưỡng cắt), ép purchaseWastePercentage về null (2026-09-30)', async () => {
      prisma.materialGroup.findUnique.mockResolvedValue({
        id: 7n,
        systemKey: 'STEEL_BAR',
        codePrefix: 'SAT',
      });
      prisma.material.findUnique.mockResolvedValue(null);
      prisma.material.create.mockResolvedValue(existingMaterial);

      await service.create({
        code: 'SAT-01',
        name: 'Sat cay',
        unit: 'kg',
        materialGroupId: '7',
        steelSubGroup: 'SOFTWARE',
        maxCuttingWastePercentage: 2, // client cũ còn gửi - phải bị bỏ qua, không lọt xuống DB
        purchaseWastePercentage: 5, // gửi nhầm cho Sắt - phải bị ép null
      });

      const call = prisma.material.create.mock.calls[0] as unknown as [
        {
          data: {
            maxCuttingWastePercentage?: number | null;
            purchaseWastePercentage?: number | null;
          };
        },
      ];
      expect(call[0].data.maxCuttingWastePercentage).toBeUndefined();
      expect(call[0].data.purchaseWastePercentage).toBeNull();
    });

    it('vật tư nhóm khác Sắt: giữ purchaseWastePercentage, ép maxCuttingWastePercentage về null (D.hao-hut-sat)', async () => {
      prisma.materialGroup.findUnique.mockResolvedValue({
        id: 8n,
        systemKey: 'WIRE',
        codePrefix: 'DAY',
      });
      prisma.material.findUnique.mockResolvedValue(null);
      prisma.material.create.mockResolvedValue(existingMaterial);

      await service.create({
        code: 'DAY-01',
        name: 'Day thep',
        unit: 'kg',
        materialGroupId: '8',
        maxCuttingWastePercentage: 2, // gửi nhầm cho vật tư khác Sắt - phải bị ép null
        purchaseWastePercentage: 5,
      });

      const call = prisma.material.create.mock.calls[0] as unknown as [
        {
          data: {
            maxCuttingWastePercentage?: number | null;
            purchaseWastePercentage?: number | null;
          };
        },
      ];
      expect(call[0].data.maxCuttingWastePercentage).toBeNull();
      expect(call[0].data.purchaseWastePercentage).toBe(5);
    });

    it('2026-10-10: purchaseRoundUp truyền thẳng (plain passthrough, không qua resolveWasteFields)', async () => {
      prisma.materialGroup.findUnique.mockResolvedValue({
        id: 8n,
        systemKey: 'WIRE',
        codePrefix: 'DAY',
      });
      prisma.material.findUnique.mockResolvedValue(null);
      prisma.material.create.mockResolvedValue(existingMaterial);

      await service.create({
        code: 'DAY-01',
        name: 'Day thep',
        unit: 'kg',
        materialGroupId: '8',
        purchaseRoundUp: true,
      });

      const call = prisma.material.create.mock.calls[0] as unknown as [
        { data: { purchaseRoundUp?: boolean | null } },
      ];
      expect(call[0].data.purchaseRoundUp).toBe(true);
    });
  });

  describe('findOne', () => {
    it('throws 404 for a non-existent id', async () => {
      prisma.material.findUnique.mockResolvedValue(null);

      await expect(service.findOne('999')).rejects.toThrow(NotFoundException);
    });

    it('trả purchaseWastePercentage dạng number; maxCuttingWastePercentage LUÔN null dù DB còn dữ liệu cũ (ngưỡng cắt không còn theo vật tư)', async () => {
      prisma.material.findUnique.mockResolvedValue({
        ...existingMaterial,
        maxCuttingWastePercentage: { toNumber: () => 2.5 }, // dữ liệu cũ Admin từng nhập cho Sắt
        purchaseWastePercentage: { toNumber: () => 4 },
      });

      const result = await service.findOne('1');

      expect(result.maxCuttingWastePercentage).toBeNull();
      expect(result.purchaseWastePercentage).toBe(4);
    });

    it('2026-10-10: trả purchaseRoundUp nguyên trạng (true/false/null)', async () => {
      prisma.material.findUnique.mockResolvedValue({
        ...existingMaterial,
        purchaseRoundUp: false,
      });

      const result = await service.findOne('1');

      expect(result.purchaseRoundUp).toBe(false);
    });
  });

  describe('update', () => {
    it('rejects renaming to a code already used by a different material', async () => {
      prisma.material.findUnique
        .mockResolvedValueOnce(existingMaterial) // findOneOrThrow(id)
        .mockResolvedValueOnce({ ...existingMaterial, id: 2n, code: 'SAT-02' }); // code clash check

      await expect(service.update('1', { code: 'SAT-02' } as any)).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.material.update).not.toHaveBeenCalled();
    });

    it('allows keeping the same code on the same record (no false-positive clash)', async () => {
      prisma.material.findUnique
        .mockResolvedValueOnce(existingMaterial)
        .mockResolvedValueOnce(existingMaterial);
      prisma.material.update.mockResolvedValue(existingMaterial);

      await expect(
        service.update('1', { code: 'SAT-01', name: 'Renamed' } as any),
      ).resolves.toBeDefined();
    });

    it('deletes the old Cloudinary image when imageUrl is replaced by a different one', async () => {
      const withImage = {
        ...existingMaterial,
        imageUrl: 'https://res.cloudinary.com/x/image/upload/v1/old.jpg',
      };
      prisma.material.findUnique.mockResolvedValueOnce(withImage);
      prisma.material.update.mockResolvedValue({
        ...withImage,
        imageUrl: 'https://res.cloudinary.com/x/image/upload/v1/new.jpg',
      });

      await service.update('1', {
        imageUrl: 'https://res.cloudinary.com/x/image/upload/v1/new.jpg',
      });

      expect(cloudinary.deleteByUrl).toHaveBeenCalledWith(
        'https://res.cloudinary.com/x/image/upload/v1/old.jpg',
      );
    });

    it('deletes the old Cloudinary image when imageUrl is cleared (set to null)', async () => {
      const withImage = {
        ...existingMaterial,
        imageUrl: 'https://res.cloudinary.com/x/image/upload/v1/old.jpg',
      };
      prisma.material.findUnique.mockResolvedValueOnce(withImage);
      prisma.material.update.mockResolvedValue({ ...withImage, imageUrl: null });

      await service.update('1', { imageUrl: null } as any);

      expect(cloudinary.deleteByUrl).toHaveBeenCalledWith(
        'https://res.cloudinary.com/x/image/upload/v1/old.jpg',
      );
    });

    it('does not touch Cloudinary when imageUrl is left untouched', async () => {
      prisma.material.findUnique.mockResolvedValueOnce(existingMaterial);
      prisma.material.update.mockResolvedValue(existingMaterial);

      await service.update('1', { name: 'Renamed only' });

      expect(cloudinary.deleteByUrl).not.toHaveBeenCalled();
    });

    // Đính chính audit độc lập 09/09 (Cao/H1): trước đây materialGroupId/warehouseId/buyerId dùng
    // ternary falsy (`dto.x ? ... : undefined`) - null (chủ động gỡ gán qua Admin > Vật tư, chọn
    // "— Không —") và undefined (field không có trong body) đều bị coi như nhau, luôn ghi
    // `undefined` (Prisma hiểu là "không đụng field") nên gỡ gán báo lưu thành công nhưng không
    // có tác dụng gì. Giờ phải phân biệt `!== undefined` trước khi quyết định null hay giữ nguyên.
    it('gỡ gán Nhóm vật tư/Kho/Người phụ trách khi dto gửi null tường minh (ghi NULL thật vào DB, không phải bỏ qua field)', async () => {
      prisma.material.findUnique.mockResolvedValueOnce({
        ...existingMaterial,
        materialGroupId: 7n,
        warehouseId: 3n,
        buyerId: 'user-mua-hang',
      });
      prisma.material.update.mockResolvedValue(existingMaterial);

      await service.update('1', {
        materialGroupId: null,
        warehouseId: null,
        buyerId: null,
      });

      const call = prisma.material.update.mock.calls[0] as unknown as [
        { data: { materialGroupId?: unknown; warehouseId?: unknown; buyerId?: unknown } },
      ];
      expect(call[0].data.materialGroupId).toBeNull();
      expect(call[0].data.warehouseId).toBeNull();
      expect(call[0].data.buyerId).toBeNull();
    });

    it('KHÔNG đụng Nhóm vật tư/Kho/Người phụ trách khi dto không gửi field đó (PATCH giữ nguyên, không phải xoá)', async () => {
      prisma.material.findUnique.mockResolvedValueOnce({
        ...existingMaterial,
        materialGroupId: 7n,
        warehouseId: 3n,
        buyerId: 'user-mua-hang',
      });
      prisma.material.update.mockResolvedValue(existingMaterial);

      await service.update('1', { name: 'Renamed only' });

      const call = prisma.material.update.mock.calls[0] as unknown as [
        { data: { materialGroupId?: unknown; warehouseId?: unknown; buyerId?: unknown } },
      ];
      expect(call[0].data.materialGroupId).toBeUndefined();
      expect(call[0].data.warehouseId).toBeUndefined();
      expect(call[0].data.buyerId).toBeUndefined();
    });

    it('đổi nhóm STEEL_BAR -> nhóm khác thì tự ép maxCuttingWastePercentage về null dù dto không nhắc tới (D.hao-hut-sat)', async () => {
      prisma.material.findUnique.mockResolvedValueOnce({
        ...existingMaterial,
        materialGroupId: 7n,
        maxCuttingWastePercentage: { toNumber: () => 2 },
      });
      prisma.materialGroup.findUnique.mockResolvedValue({ id: 8n, systemKey: 'WIRE' });
      prisma.material.update.mockResolvedValue(existingMaterial);

      await service.update('1', { materialGroupId: '8' });

      const call = prisma.material.update.mock.calls[0] as unknown as [
        { data: { maxCuttingWastePercentage?: number | null } },
      ];
      expect(call[0].data.maxCuttingWastePercentage).toBeNull();
    });

    it('sửa vật tư mà không đụng field hao hụt thì giữ nguyên giá trị cũ (không ghi đè) (D.hao-hut-sat)', async () => {
      prisma.material.findUnique.mockResolvedValueOnce({
        ...existingMaterial,
        materialGroupId: 7n,
        steelSubGroup: 'SOFTWARE',
        maxCuttingWastePercentage: { toNumber: () => 2 },
      });
      prisma.materialGroup.findUnique.mockResolvedValue({ id: 7n, systemKey: 'STEEL_BAR' });
      prisma.material.update.mockResolvedValue(existingMaterial);

      await service.update('1', { name: 'Renamed only' });

      const call = prisma.material.update.mock.calls[0] as unknown as [
        { data: { maxCuttingWastePercentage?: number | null } },
      ];
      // undefined = Prisma KHÔNG đưa field này vào SET, giá trị cũ trong DB giữ nguyên -
      // khác hẳn ghi đè lại đúng giá trị cũ (2), vì service không có "giá trị cũ" ở dạng number
      // sẵn để so sánh tại đây - tin tưởng Prisma bỏ qua field undefined là đủ.
      expect(call[0].data.maxCuttingWastePercentage).toBeUndefined();
    });
  });

  describe('bulkUpdateWaste', () => {
    it('rejects when neither materialIds nor materialGroupId is given', async () => {
      await expect(service.bulkUpdateWaste({ value: 5 })).rejects.toThrow(BadRequestException);
      expect(prisma.material.updateMany).not.toHaveBeenCalled();
    });

    it('rejects when BOTH materialIds and materialGroupId are given (ambiguous scope)', async () => {
      await expect(
        service.bulkUpdateWaste({ materialIds: ['1'], materialGroupId: '7', value: 5 }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.material.updateMany).not.toHaveBeenCalled();
    });

    it('rejects when value is missing (undefined) - null is a valid "xoá hao hụt" request, not the same as absent', async () => {
      await expect(service.bulkUpdateWaste({ materialIds: ['1'] } as any)).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.material.updateMany).not.toHaveBeenCalled();
    });

    it('throws when the selected ids/group resolve to 0 materials', async () => {
      prisma.material.findMany.mockResolvedValueOnce([]);

      await expect(service.bulkUpdateWaste({ materialIds: ['1', '2'], value: 5 })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('chọn tay lẫn Sắt: BỎ QUA Sắt (không có % hao hụt để sửa), chỉ ghi % dự trù mua cho vật tư còn lại và báo số Sắt đã bỏ qua', async () => {
      prisma.material.findMany.mockResolvedValueOnce([
        { id: 1n, materialGroupId: 7n }, // Sắt -> bỏ qua
        { id: 2n, materialGroupId: 8n }, // Dây
        { id: 3n, materialGroupId: null }, // không nhóm -> coi như "không phải Sắt"
      ]);
      prisma.materialGroup.findMany.mockResolvedValueOnce([
        { id: 7n, systemKey: 'STEEL_BAR' },
        { id: 8n, systemKey: 'WIRE' },
      ]);

      const result = await service.bulkUpdateWaste({ materialIds: ['1', '2', '3'], value: 3 });

      expect(result).toEqual({ updated: 2, skippedSteel: 1 });
      expect(prisma.material.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.material.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [2n, 3n] } },
        data: { purchaseWastePercentage: 3, maxCuttingWastePercentage: null },
      });
    });

    it('chọn nguyên nhóm Sắt: 400 nêu rõ ngưỡng do KHSX quyết - không ghi gì', async () => {
      prisma.material.findMany.mockResolvedValueOnce([
        { id: 10n, materialGroupId: 7n },
        { id: 11n, materialGroupId: 7n },
      ]);
      prisma.materialGroup.findMany.mockResolvedValueOnce([{ id: 7n, systemKey: 'STEEL_BAR' }]);

      await expect(service.bulkUpdateWaste({ materialGroupId: '7', value: 1.5 })).rejects.toThrow(
        /KHSX quyết định/,
      );
      expect(prisma.material.updateMany).not.toHaveBeenCalled();
    });

    it('chọn nhóm Sắt tự tính (SAT_TU_TINH - không qua solver): vẫn ghi % hao hụt (dự trù mua) cho cả nhóm', async () => {
      prisma.material.findMany.mockResolvedValueOnce([
        { id: 20n, materialGroupId: 9n },
        { id: 21n, materialGroupId: 9n },
      ]);
      prisma.materialGroup.findMany.mockResolvedValueOnce([{ id: 9n, systemKey: 'SAT_TU_TINH' }]);

      const result = await service.bulkUpdateWaste({ materialGroupId: '9', value: 2 });

      expect(result).toEqual({ updated: 2, skippedSteel: 0 });
      expect(prisma.material.findMany).toHaveBeenCalledWith({
        where: { materialGroupId: 9n },
        select: { id: true, materialGroupId: true, steelSubGroup: true },
      });
      expect(prisma.material.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [20n, 21n] } },
        data: { purchaseWastePercentage: 2, maxCuttingWastePercentage: null },
      });
    });

    it('value = null xoá % hao hụt hiện có (không phải "giữ nguyên" như update() từng vật tư)', async () => {
      prisma.material.findMany.mockResolvedValueOnce([{ id: 1n, materialGroupId: 8n }]);
      prisma.materialGroup.findMany.mockResolvedValueOnce([{ id: 8n, systemKey: 'WIRE' }]);

      await service.bulkUpdateWaste({ materialIds: ['1'], value: null });

      expect(prisma.material.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [1n] } },
        data: { purchaseWastePercentage: null, maxCuttingWastePercentage: null },
      });
    });
  });

  it('"Không nệm" là lựa chọn của phần mềm: không sửa, không xoá được (26/12/2026)', async () => {
    prisma.material.findUnique.mockResolvedValue({ ...existingMaterial, code: 'KHONG-NEM' });
    await expect(service.update('1', { name: 'x' } as any)).rejects.toThrow(/không sửa \/ xoá/);
    await expect(service.remove('1')).rejects.toThrow(/không sửa \/ xoá/);
    expect(prisma.material.update).not.toHaveBeenCalled();
    expect(prisma.material.delete).not.toHaveBeenCalled();
  });

  describe('remove', () => {
    it('calls a real Prisma delete() - hard delete, not a manual isActive flip (soft-delete pending)', async () => {
      prisma.material.findUnique.mockResolvedValue(existingMaterial);

      await service.remove('1');

      expect(prisma.material.delete).toHaveBeenCalledWith({ where: { id: 1n } });
      expect(prisma.material.update).not.toHaveBeenCalled();
    });

    it('deletes the material image from Cloudinary when it has one', async () => {
      const withImage = {
        ...existingMaterial,
        imageUrl: 'https://res.cloudinary.com/x/image/upload/v1/old.jpg',
      };
      prisma.material.findUnique.mockResolvedValue(withImage);

      await service.remove('1');

      expect(cloudinary.deleteByUrl).toHaveBeenCalledWith(
        'https://res.cloudinary.com/x/image/upload/v1/old.jpg',
      );
    });

    it('throws 404 when the material does not exist', async () => {
      prisma.material.findUnique.mockResolvedValue(null);

      await expect(service.remove('999')).rejects.toThrow(NotFoundException);
      expect(prisma.material.delete).not.toHaveBeenCalled();
    });

    it('cleans up unused segment specs and supplier links in the same transaction', async () => {
      prisma.material.findUnique.mockResolvedValue(existingMaterial);

      await service.remove('1');

      expect(prisma.segmentSpec.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ materialId: 1n, pieceBoms: { none: {} } }) as unknown,
      });
      expect(prisma.materialSupplier.deleteMany).toHaveBeenCalledWith({
        where: { materialId: 1n },
      });
    });

    it('refuses with 409 naming the SKU/piece when the material is still in a BOM', async () => {
      prisma.material.findUnique.mockResolvedValue(existingMaterial);
      prisma.pieceBom.findMany.mockResolvedValue([
        {
          bomRevision: { revNo: 1, mfgProduct: { factoryCode: 'SKU-A' } },
          piece: { code: 'MANH-TAY' },
        },
      ]);

      await expect(service.remove('1')).rejects.toThrow(/"SKU-A" \(rev 1, mảnh MANH-TAY\)/);
      expect(prisma.material.delete).not.toHaveBeenCalled();
    });

    it('maps a remaining FK violation (P2003) to a readable 409', async () => {
      prisma.material.findUnique.mockResolvedValue(existingMaterial);
      prisma.material.delete.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('fk', { code: 'P2003', clientVersion: 'x' }),
      );

      await expect(service.remove('1')).rejects.toThrow(ConflictException);
    });
  });
});
