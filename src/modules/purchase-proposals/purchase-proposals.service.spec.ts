import { DEFAULT_COUNTABLE_UNITS } from '../../common/utils/countable-unit.util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { PrismaServiceType } from '../../prisma/prisma.service';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import {
  Prisma,
  PurchaseProposalSource,
  PurchaseProposalStatus,
} from '../../generated/prisma/client';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { CloudinaryService } from '../uploads/cloudinary.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { StockReservationsService } from '../stock/stock-reservations.service';
import { PURCHASE_TX_OPTIONS } from '../production-invoices/purchase-tx-options';
import { PurchaseProposalsService } from './purchase-proposals.service';
import { RealtimeService } from '../../realtime/realtime.service';

// Prisma.Decimal thật (không phải stub { toNumber }) - Prisma trả về đúng kiểu này cho cột Decimal
// kể cả qua $queryRaw (xem receiveItem() dùng .plus() để cộng dồn không qua binary float, audit
// toàn diện 09/09/2026, mục Trung bình "tích luỹ sai số thập phân") - stub cũ thiếu .plus().
const decimal = (n: number) => new Prisma.Decimal(n);

describe('PurchaseProposalsService', () => {
  let service: PurchaseProposalsService;
  let prisma: {
    purchaseProposal: {
      findMany: jest.Mock;
      count: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
      create: jest.Mock;
    };
    purchaseProposalItem: {
      findFirst: jest.Mock;
      findMany: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      count: jest.Mock;
    };
    purchaseReceiptLog: { create: jest.Mock };
    supplierOrder: { updateMany: jest.Mock; count: jest.Mock };
    purchaseReceipt: { count: jest.Mock };
    warehouse: { findUniqueOrThrow: jest.Mock; findUnique: jest.Mock };
    systemConfig: { findUnique: jest.Mock };
    auditLog: { create: jest.Mock };
    cuttingProposalLine: { findFirst: jest.Mock };
    productionInvoice: { findMany: jest.Mock };
    productionInvoiceItem: { findMany: jest.Mock };
    notification: { findMany: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let stockLedgerService: { postEntry: jest.Mock };
  let stockReservationsService: {
    creditPool: jest.Mock;
    releaseIfProductionInvoiceFinished: jest.Mock;
  };
  let cls: { isActive: jest.Mock; get: jest.Mock; getId: jest.Mock };
  let cloudinaryService: { deleteByUrl: jest.Mock };
  let notificationsService: {
    emit: jest.Mock;
    resolve: jest.Mock;
    resolveByDedupeKey: jest.Mock;
    updateOpenContent: jest.Mock;
    resolveByDedupeKeyExcept: jest.Mock;
  };

  const material = (overrides: Record<string, unknown> = {}) => ({
    code: 'SAT-25',
    name: 'Sắt hộp 25x25',
    unit: 'cây',
    warehouseId: 800n,
    warehouse: { code: 'phoi-son-han' },
    buyerId: null as string | null,
    ...overrides,
  });

  const quote = (overrides: Record<string, unknown> = {}) => ({
    id: 900n,
    itemId: 400n,
    supplierId: null,
    supplierName: 'Minh Thành',
    unitPrice: { toNumber: () => 45000 },
    expectedDate: null,
    note: null,
    isChosen: false,
    ...overrides,
  });

  // status mặc định NEW (2026-08-25, "duyệt riêng từng người mua hàng") - state machine THẬT giờ
  // nằm ở CẤP ITEM, không còn ở proposal. material() mặc định buyerId=null (chưa gán ai) - mọi
  // actor đều coi là "của mình" theo đúng luật assertActorMayHandle, trừ khi test tự override
  // buyerId để kiểm tra phân quyền.
  const item = (overrides: Record<string, unknown> = {}) => ({
    id: 400n,
    proposalId: 300n,
    materialId: 30n,
    actualStock: decimal(0),
    buyQty: decimal(8),
    receivedQty: decimal(0),
    status: PurchaseProposalStatus.NEW,
    submittedAt: null,
    approvedAt: null,
    approvedById: null,
    rejectedAt: null,
    rejectionReason: null,
    purchasedAt: null,
    approvalFileUrl: null,
    receiveWarehouseCode: null as string | null,
    material: material(),
    // Luồng cũ (gỡ 2026-08-27) - giữ mảng rỗng vì toItemResponseDto vẫn map field này để tra cứu
    // lịch sử; không còn đường nào ghi thêm báo giá mới.
    quotes: [],
    // toItemResponseDto() map field này (2026-10-16) - mảng rỗng mặc định, test riêng cho
    // PurchaseReceiptLog tự override.
    receiptLogs: [],
    ...overrides,
  });

  const proposal = (overrides: Record<string, unknown> = {}) => ({
    id: 300n,
    cuttingProposalId: 200n,
    idempotencyKey: null,
    warehouseCode: 'phoi-son-han',
    // ROLLUP (2026-08-25) - phần lớn test không còn đọc field này để quyết định hành vi (đã
    // chuyển xuống item.status), chỉ còn dùng cho findAll()/toResponseDto() mapping thuần.
    status: PurchaseProposalStatus.NEW,
    createdAt: new Date(),
    submittedAt: null,
    approvedAt: null,
    approvedById: null,
    rejectedAt: null,
    rejectionReason: null,
    purchasedAt: null,
    cuttingProposal: {
      productionOrder: {
        poNumber: 'PO-9',
        mfgProduct: { factoryCode: 'JSE-55', name: 'Ghế J55' },
        // A3: nguồn deadline (frameDeadlineOf) - mặc định "không SKU nào có hạn nào" để giữ
        // hành vi cũ (deadline null) ở mọi test không nói riêng về A3.
        productionInvoiceItem: {
          materialDeadline: null,
          stages: [],
          // code này lên field piCode của DTO (2026-08-18) - productionOrder.poNumber (dòng 97)
          // vẫn giữ nguyên vai trò tra cứu nội bộ, không còn là mã hiển thị.
          productionInvoice: { code: 'PI-2026-014', deadline: null },
        },
      },
    },
    items: [item()],
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      purchaseProposal: {
        findMany: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
      },
      purchaseProposalItem: {
        findFirst: jest.fn(),
        // recomputeProposalStatus() (purchase-proposal-status.util.ts) đọc TƯƠI status của mọi
        // item trong proposal sau MỌI thao tác ghi - mặc định 1 dòng PURCHASING (chưa xong hẳn),
        // test nào cần kiểm đúng giá trị rollup cuối cùng (vd "flips to PURCHASED") tự override.
        // D10 / E10 (26/12): lượt đọc số mua trước khi ký (select.buyQty) mặc định không dòng nào số 0; lượt đọc dòng còn chờ
        // cho tin "n vật tư cần mua" (select.material) trả đúng số dòng mà count() đang giả lập.
        findMany: jest
          .fn()
          .mockImplementation(
            async (args?: { select?: { buyQty?: boolean; material?: unknown } }) => {
              if (args?.select?.buyQty) return [];
              if (args?.select?.material) {
                const n = (await prisma.purchaseProposalItem.count()) as number;
                return Array.from({ length: n }, () => ({ material: { buyerId: null } }));
              }
              return [{ status: PurchaseProposalStatus.PURCHASING }];
            },
          ),
        findUniqueOrThrow: jest.fn(),
        update: jest.fn(),
        // D.p12-item-status-race (2026-08-26): bossApprove() đọc `count` trả về từ updateMany để
        // phát hiện race (item đã bị đổi trạng thái bởi thao tác khác giữa lúc đọc snapshot và lúc
        // ghi). Mặc định coi MỌI id trong where đều khớp status
        // mong đợi (đúng "happy path" - không có race) bằng cách đếm chính số id được truyền vào;
        // test nào cần mô phỏng race (count lệch) tự override bằng mockResolvedValueOnce({count:...}).
        updateMany: jest.fn().mockImplementation((args: { where?: { id?: unknown } }) => {
          const idWhere = args?.where?.id;
          const count =
            idWhere && typeof idWhere === 'object' && idWhere !== null && 'in' in idWhere
              ? ((idWhere as { in?: unknown[] }).in?.length ?? 0)
              : 1;
          return Promise.resolve({ count });
        }),
        // Đếm vật tư còn PENDING_APPROVAL_STATUSES sau bossApprove() (mục 7.4 changelog 2026-09-26)
        // để quyết định có resolve() PURCHASE_PROPOSAL_CREATED không - mặc định 0 (đóng hồ sơ),
        // test riêng cho ca "còn người mua khác chưa duyệt" tự override.
        count: jest.fn().mockResolvedValue(0),
      },
      // Lịch sử từng lần nhận hàng (2026-10-16) - receiveItem() ghi 1 dòng mỗi lần gọi, trong cùng
      // transaction ngay sau postEntry(). Test không soi dữ liệu trả về nên stub rỗng là đủ.
      purchaseReceiptLog: { create: jest.fn() },
      // updateApprovalFile() (13/11/2026): đổi file cho cả đơn + đếm chỗ còn dùng file cũ trước khi xoá trên Cloudinary.
      supplierOrder: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn().mockResolvedValue(0),
      },
      purchaseReceipt: { count: jest.fn().mockResolvedValue(0) },
      // findUniqueOrThrow: tra kho ảo SUPPLIER trong receiveItem(). findUnique (2026-09-04): tra
      // kho GHI ĐÈ khi item.receiveWarehouseCode có giá trị (vật tư đóng gói) - mặc định null vì
      // hầu hết test không dùng nhánh này (item() factory mặc định receiveWarehouseCode=null).
      warehouse: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 700n }),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      // Dung sai giao thừa - mặc định 0 (không cho nhận thừa), test nào cần nới tự override.
      systemConfig: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ purchaseOverReceiptTolerancePercent: decimal(0) }),
      },
      // Audit ghi tay ở bossApprove() - xem auditProposalDecision().
      auditLog: { create: jest.fn() },
      // receiveItem() soi CuttingProposalLine để biết dòng đang nhận có phải sắt của ĐÚNG phương
      // án cắt gắn trên đề xuất không (2026-08-25, thay cho check cấp-đề-xuất cũ theo sourceType -
      // 1 đề xuất giờ có thể gộp cả sắt lẫn vật tư khác của cùng PI). Mặc định trả về 1 dòng khớp
      // (coi là sắt) - khớp với `proposal()`/`item()` factory mặc định (cuttingProposalId=200n,
      // materialId=30n) vốn đại diện cho ca sắt ở phần lớn test cũ; test nào cần mô phỏng "dòng
      // này KHÔNG phải sắt của phương án đó" (đề xuất gộp) tự override bằng mockResolvedValueOnce(null).
      cuttingProposalLine: { findFirst: jest.fn().mockResolvedValue({ id: 1n }) },
      // Mã lệnh hiển thị (loadLenhDisplayCodes của người A) - mặc định chưa PI nào có số LSX.
      productionInvoice: { findMany: jest.fn().mockResolvedValue([]) },
      productionInvoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
      notification: { findMany: jest.fn().mockResolvedValue([]) },
      // receiveItem() khoá dòng item rồi đọc lại receivedQty MỚI NHẤT bên trong transaction (C3,
      // xem receiveItem() và ghi chú D.c3-receive-race-not-atomic) - mặc định "chưa nhận gì" (0),
      // test nào cần giá trị khác (đã nhận 1 phần/đủ) tự override bằng mockResolvedValueOnce.
      $queryRaw: jest.fn().mockResolvedValue([
        {
          receivedQty: decimal(0),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]),
      // lockBusinessKey() (khoá chung "purchase-proposal-mutate:<id>" cho MỌI method ghi status,
      // 2026-08-25) dùng $executeRaw - no-op ở test.
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    stockLedgerService = { postEntry: jest.fn() };
    stockReservationsService = {
      creditPool: jest.fn(),
      releaseIfProductionInvoiceFinished: jest.fn().mockResolvedValue(0),
    };
    cls = { isActive: jest.fn().mockReturnValue(false), get: jest.fn(), getId: jest.fn() };
    cloudinaryService = { deleteByUrl: jest.fn().mockResolvedValue(undefined) };
    notificationsService = {
      emit: jest.fn().mockResolvedValue(undefined),
      resolve: jest.fn().mockResolvedValue(undefined),
      resolveByDedupeKey: jest.fn().mockResolvedValue(undefined),
      updateOpenContent: jest.fn().mockResolvedValue(true),
      resolveByDedupeKeyExcept: jest.fn().mockResolvedValue(undefined),
    };
    const realtimeStub = { publishEntityChanged: jest.fn(), publishNotificationCreated: jest.fn() };
    service = new PurchaseProposalsService(
      prisma as unknown as PrismaServiceType,
      stockLedgerService as unknown as StockLedgerService,
      stockReservationsService as unknown as StockReservationsService,
      cls as unknown as ClsService<AppClsStore>,
      cloudinaryService as unknown as CloudinaryService,
      notificationsService as unknown as NotificationsService,
      realtimeStub as unknown as RealtimeService,
    );
  });

  // A5: findAll() dùng DETAIL_INCLUDE (không phải LIST_INCLUDE) - trước 2026-08-15 danh sách
  // không mang items, FE phải gọi thêm 1 GET :id CHO MỖI dòng (limit 100 -> tối đa 101
  // request/lần tải), xem D.a5-n-plus-one.
  describe('findAll', () => {
    it('trả kèm items ngay trong danh sách, không cần GET :id riêng cho từng dòng', async () => {
      prisma.purchaseProposal.findMany.mockResolvedValue([
        proposal({ items: [item({ quotes: [quote()] })] }),
      ]);
      prisma.purchaseProposal.count.mockResolvedValue(1);

      const result = await service.findAll(new PaginationQueryDto());

      expect(result.data[0].items?.[0].materialCode).toBe('SAT-25');
      expect(result.data[0].items?.[0].quotes[0].unitPrice).toBe(45000);
      // 2026-08-25: status THẬT giờ ở cấp item (rollup cấp proposal không còn dùng để gate).
      expect(result.data[0].items?.[0].status).toBe(PurchaseProposalStatus.NEW);
    });

    // Audit 2026-08-20 (Medium "FE hard-code limit=100"): activeOnly phải lọc where ở tầng DB
    // (không phải client-side) để phiếu PURCHASED tích luỹ không đẩy phiếu đang xử lý khỏi trang.
    it('activeOnly=true loại PURCHASED khỏi where, không truyền activeOnly giữ nguyên hành vi cũ', async () => {
      prisma.purchaseProposal.findMany.mockResolvedValue([]);
      prisma.purchaseProposal.count.mockResolvedValue(0);

      const query = new PaginationQueryDto() as PaginationQueryDto & { activeOnly?: boolean };
      query.activeOnly = true;
      await service.findAll(query);

      expect(prisma.purchaseProposal.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { status: { not: PurchaseProposalStatus.PURCHASED } } }),
      );
      expect(prisma.purchaseProposal.count).toHaveBeenCalledWith(
        expect.objectContaining({ where: { status: { not: PurchaseProposalStatus.PURCHASED } } }),
      );

      await service.findAll(new PaginationQueryDto());

      expect(prisma.purchaseProposal.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: undefined }),
      );
    });
  });

  describe('findOne', () => {
    it('maps a detail row into the response dto with nested items/quotes', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ quotes: [quote()] })] }),
      );

      const result = await service.findOne('300');

      expect(result.id).toBe('300');
      // 2026-08-18: poNumber quay về mã nội bộ (tra cứu), piCode mới là mã PI hiển thị - xem
      // trao đổi cùng ngày, DTO comment tại purchase-proposal-response.dto.ts.
      expect(result.poNumber).toBe('PO-9');
      expect(result.piCode).toBe('PI-2026-014');
      expect(result.mfgProductCode).toBe('JSE-55');
      expect(result.items?.[0].materialCode).toBe('SAT-25');
      expect(result.items?.[0].quotes[0].unitPrice).toBe(45000);
    });

    it('V22: PURCHASED mà purchasedAt mức đề xuất còn null (dữ liệu cũ) -> lấy mốc lớn nhất của các dòng; đã có thì giữ', async () => {
      const early = new Date('2026-12-01T03:00:00Z');
      const late = new Date('2026-12-03T09:30:00Z');
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          status: PurchaseProposalStatus.PURCHASED,
          items: [
            item({ status: PurchaseProposalStatus.PURCHASED, purchasedAt: early }),
            item({ id: 401n, status: PurchaseProposalStatus.PURCHASED, purchasedAt: late }),
          ],
        }),
      );
      expect((await service.findOne('300')).purchasedAt).toEqual(late);

      const own = new Date('2026-12-04T00:00:00Z');
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          status: PurchaseProposalStatus.PURCHASED,
          purchasedAt: own,
          items: [item({ status: PurchaseProposalStatus.PURCHASED, purchasedAt: late })],
        }),
      );
      expect((await service.findOne('300')).purchasedAt).toEqual(own);

      // Chưa PURCHASED: không suy ra gì.
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ purchasedAt: late })] }),
      );
      expect((await service.findOne('300')).purchasedAt).toBeNull();
    });

    it('2026-10-08: purchaseWastePercentage đọc LIVE từ Material.purchaseWastePercentage (không snapshot)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [item({ material: material({ purchaseWastePercentage: decimal(5) }) })],
        }),
      );

      const result = await service.findOne('300');

      expect(result.items?.[0].purchaseWastePercentage).toBe(5);
    });

    it('purchaseWastePercentage=null (chưa cấu hình, hoặc Sắt phần mềm) - trả null, không crash', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(proposal()); // material() mặc định không set field này

      const result = await service.findOne('300');

      expect(result.items?.[0].purchaseWastePercentage).toBeNull();
    });

    it('cuttingProposal=null (CuttingProposal gốc đã bị xóa, FK ON DELETE SET NULL) - trả về "—" thay vì crash 500', async () => {
      // Phát hiện 2026-08-19 khi dọn CuttingProposal test cho J55/Ghế tình yêu: `row.cuttingProposal!`
      // giả định luôn tồn tại, nhưng schema cho phép NULL (PurchaseProposal.cuttingProposalId
      // BigInt?) - hồ sơ mua hàng vẫn là dữ liệu THẬT (đã đặt/đã mua), chỉ mất dấu vết ngược.
      prisma.purchaseProposal.findUnique.mockResolvedValue(proposal({ cuttingProposal: null }));

      const result = await service.findOne('300');

      expect(result.poNumber).toBe('—');
      expect(result.piCode).toBe('—');
      expect(result.salesOrderCode).toBeNull();
      expect(result.deadline).toBeNull();
      expect(result.mfgProductName).toBeNull();
    });

    it('2026-11-05: lenhCode = số LSX của lệnh (điểm ghép ①); lệnh chưa có LSX thì bằng piCode', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(proposal({ productionInvoiceId: 50n }));
      prisma.productionInvoice.findMany.mockResolvedValueOnce([{ id: 50n, code: 'PI-2026-014' }]);
      prisma.productionInvoiceItem.findMany.mockResolvedValueOnce([
        { productionInvoiceId: 50n, lsxCode: 'MY-313' },
      ]);

      expect(await service.findOne('300')).toMatchObject({
        piCode: 'PI-2026-014',
        lenhCode: 'MY-313',
      });

      prisma.productionInvoice.findMany.mockResolvedValueOnce([{ id: 50n, code: 'PI-2026-014' }]);
      expect((await service.findOne('300')).lenhCode).toBe('PI-2026-014');
    });

    it('throws NotFoundException when the proposal does not exist', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(null);

      await expect(service.findOne('999')).rejects.toThrow(NotFoundException);
    });

    // 2026-08-22: sourceType=PIECE_MATERIAL_YIELD không đi qua CuttingProposal nào (cuttingProposal
    // null CỐ Ý, không phải "dữ liệu hỏng" như test ở trên) nhưng vẫn ghim thẳng productionInvoiceId
    // - Mua hàng phải vẫn thấy piCode/poNumber thay vì "—" trống trơn không biết đề xuất thuộc PI nào.
    it('sourceType=PIECE_MATERIAL_YIELD (cuttingProposal null CỐ Ý) - lấy piCode/poNumber từ row.productionInvoice trực tiếp', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ cuttingProposal: null, productionInvoice: { code: 'PI-2026-099' } }),
      );

      const result = await service.findOne('300');

      expect(result.poNumber).toBe('PI-2026-099');
      expect(result.piCode).toBe('PI-2026-099');
      expect(result.mfgProductName).toBe('Vật tư thành phẩm');
      // Không có `items` (PI trực tiếp không kèm dòng SKU nào trong mock) - vẫn phải null-safe,
      // không throw hay trả '' rỗng khó phân biệt với "có nhưng trống".
      expect(result.salesOrderCode).toBeNull();
      expect(result.mfgProductCode).toBe('');
    });

    // 2026-09-11: piCode/mfgProductName đã có fallback từ row.productionInvoice từ trước, nhưng
    // salesOrderCode/mfgProductCode thì KHÔNG - cột "PO"/"SKU" trên UI Nhập kho trống trơn cho mọi
    // đề xuất sourceType=PIECE_MATERIAL_YIELD/CONSUMABLE_MATERIAL dù đề xuất thừa dữ liệu để tính
    // (phát hiện qua browser thật: NhapKhoPage hiện "—" ở cột PO cho PI có dòng Sơn/vật tư thành
    // phẩm tự sinh). LIST_INCLUDE.productionInvoice giờ kèm `items.salesOrder`/`items.mfgProduct`.
    it('sourceType=PIECE_MATERIAL_YIELD/CONSUMABLE_MATERIAL - salesOrderCode/mfgProductCode lấy từ row.productionInvoice.items, không còn trống', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposal: null,
          productionInvoice: {
            code: 'PI-2026-099',
            items: [
              {
                mfgProduct: { factoryCode: 'WVTEST249311' },
                salesOrder: { orderCode: 'PO-WVTEST249311' },
              },
            ],
          },
        }),
      );

      const result = await service.findOne('300');

      expect(result.salesOrderCode).toBe('PO-WVTEST249311');
      expect(result.mfgProductCode).toBe('WVTEST249311');
    });

    it('sourceType=PIECE_MATERIAL_YIELD - PI gộp nhiều SKU thuộc nhiều đơn Sales khác nhau: gộp mã duy nhất bằng ", "', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposal: null,
          productionInvoice: {
            code: 'PI-2026-099',
            items: [
              { mfgProduct: { factoryCode: 'SKU-A' }, salesOrder: { orderCode: 'PO-1' } },
              { mfgProduct: { factoryCode: 'SKU-B' }, salesOrder: { orderCode: 'PO-2' } },
            ],
          },
        }),
      );

      const result = await service.findOne('300');

      expect(result.salesOrderCode).toBe('PO-1, PO-2');
      expect(result.mfgProductCode).toBe('SKU-A, SKU-B');
    });

    it('đề xuất tự tính theo PI: hạn RIÊNG từng dòng theo nhóm vật tư (cùng Bảng mốc), dây theo SKU đã chọn nó; hạn đề xuất = dòng gấp nhất', async () => {
      const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
      const sku = (wire: bigint | null, materialDeadline: string, packaging: string) => ({
        prodApprovalStatus: 'APPROVED',
        materialDeadline: day(materialDeadline),
        finishedMaterialDeadline: null,
        wireMaterialId: wire,
        cushionMaterialId: null,
        stages: [{ stageType: 'PACKAGING', deadline: day(packaging) }],
        mfgProduct: { factoryCode: `SKU-${String(wire)}` },
        salesOrder: null,
      });
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposal: null,
          productionInvoice: {
            code: 'PI-2026-001',
            deadline: day('2026-11-30'),
            items: [sku(41n, '2026-10-27', '2026-11-10'), sku(42n, '2026-10-29', '2026-11-05')],
          },
          items: [
            item({ id: 401n, materialId: 30n, material: material({ detailKind: null }) }),
            item({ id: 402n, materialId: 42n, material: material({ detailKind: null }) }),
            item({ id: 403n, materialId: 70n, material: material({ detailKind: 'PACKAGING' }) }),
          ],
        }),
      );

      const result = await service.findOne('300');

      const byId = new Map(result.items!.map((i) => [i.id, i.deadline]));
      expect(byId.get('401')).toEqual(day('2026-10-27')); // vật tư chung -> SKU gấp nhất
      expect(byId.get('402')).toEqual(day('2026-10-29')); // dây của SKU 2 -> chỉ hạn SKU 2
      expect(byId.get('403')).toEqual(day('2026-11-05')); // bao bì -> hạn Đóng gói gấp nhất
      expect(result.deadline).toEqual(day('2026-10-27'));
    });

    it('hạn vật tư chung bỏ SKU đã Kết thúc (như Bảng mốc); dây của SKU đã Kết thúc vẫn theo hạn chính nó', async () => {
      const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
      const sku = (wire: bigint | null, materialDeadline: string, floorStage: string) => ({
        prodApprovalStatus: 'APPROVED',
        materialDeadline: day(materialDeadline),
        finishedMaterialDeadline: null,
        wireMaterialId: wire,
        cushionMaterialId: null,
        stages: [],
        productionOrder: { floorStage },
        mfgProduct: { factoryCode: `SKU-${String(wire)}` },
        salesOrder: null,
      });
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposal: null,
          productionInvoice: {
            code: 'PI-2026-001',
            deadline: day('2026-11-30'),
            items: [sku(41n, '2026-10-20', 'FINISHED'), sku(42n, '2026-11-02', 'ACTIVE')],
          },
          items: [
            item({ id: 401n, materialId: 30n, material: material({ detailKind: null }) }),
            item({ id: 402n, materialId: 41n, material: material({ detailKind: null }) }),
          ],
        }),
      );

      const result = await service.findOne('300');

      const byId = new Map(result.items!.map((i) => [i.id, i.deadline]));
      expect(byId.get('401')).toEqual(day('2026-11-02'));
      expect(byId.get('402')).toEqual(day('2026-10-20'));
      // Hạn cấp đề xuất bỏ dòng chỉ thuộc SKU đã Kết thúc (dây của SKU 41).
      expect(result.deadline).toEqual(day('2026-11-02'));
    });

    // ── A3: deadline (frameDeadlineOf) ──────────────────────────────────────────
    it('deadline ưu tiên materialDeadline trước mốc FRAME và hạn cả PI (nhánh lệnh SX đơn)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposal: {
            productionOrder: {
              poNumber: 'PO-9',
              mfgProduct: { factoryCode: 'JSE-55', name: 'Ghế J55' },
              productionInvoiceItem: {
                materialDeadline: new Date('2026-08-20'),
                stages: [{ stageType: 'FRAME', deadline: new Date('2026-08-25') }],
                productionInvoice: { code: 'PI-2026-014', deadline: new Date('2026-08-30') },
              },
            },
          },
        }),
      );

      const result = await service.findOne('300');

      expect(result.deadline).toEqual(new Date('2026-08-20'));
    });

    it('deadline rơi về mốc FRAME khi không có materialDeadline riêng', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposal: {
            productionOrder: {
              poNumber: 'PO-9',
              mfgProduct: { factoryCode: 'JSE-55', name: 'Ghế J55' },
              productionInvoiceItem: {
                materialDeadline: null,
                stages: [{ stageType: 'FRAME', deadline: new Date('2026-08-25') }],
                productionInvoice: { code: 'PI-2026-014', deadline: new Date('2026-08-30') },
              },
            },
          },
        }),
      );

      const result = await service.findOne('300');

      expect(result.deadline).toEqual(new Date('2026-08-25'));
    });

    it('deadline = null khi không SKU nào trong đề xuất có hạn nào', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(proposal()); // factory mặc định: mọi hạn null

      const result = await service.findOne('300');

      expect(result.deadline).toBeNull();
    });

    it('nhánh PI gộp: deadline = hạn SỚM NHẤT trong cả nhóm SKU, không phải SKU đầu tiên', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposal: {
            productionOrder: null, // PI gộp không có 1 lệnh SX đơn lẻ nào
            productionInvoice: {
              code: 'PI-2026-015',
              items: [
                {
                  mfgProduct: { factoryCode: 'JSE-55' },
                  materialDeadline: new Date('2026-09-10'), // muộn hơn
                  stages: [],
                },
                {
                  mfgProduct: { factoryCode: 'JSE-56' },
                  materialDeadline: new Date('2026-08-15'), // gấp nhất trong nhóm
                  stages: [],
                },
              ],
              deadline: new Date('2026-09-30'),
            },
          },
        }),
      );

      const result = await service.findOne('300');

      expect(result.deadline).toEqual(new Date('2026-08-15'));
    });
  });

  // ── 2026-08-27: "Sếp duyệt ngoài hệ thống" - bỏ báo giá nhiều NCC + màn So sánh giá ──────────
  // acknowledge/addQuote/submit/approve/reject/requote đã gỡ khỏi service; toàn bộ chặng giữa gộp
  // vào đúng 1 thao tác này.
  describe('bossApprove', () => {
    const FILE = 'https://res.cloudinary.com/x/image/upload/v1/dna-erp/approvals/ky.jpg';

    /** Danh sách id item mà lượt updateMany đầu tiên thật sự đụng tới. */
    const approvedItemIds = (): bigint[] => {
      const calls = prisma.purchaseProposalItem.updateMany.mock.calls as {
        where: { id: { in: bigint[] } };
      }[][];
      return calls[0][0].where.id.in;
    };

    it('duyệt dòng sang PURCHASING: đóng PURCHASE_ORDER_QTY_RESET của các dòng được duyệt, KHÔNG đóng PURCHASE_DEMAND_DROPPED (04/12/2026)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          productionInvoiceId: 50n,
          items: [
            item({ id: 400n, materialId: 30n, material: material({ buyerId: 'user-1' }) }),
            item({ id: 401n, materialId: 31n, material: material({ buyerId: 'user-2' }) }),
          ],
        }),
      );

      await service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE });

      expect(notificationsService.resolveByDedupeKey.mock.calls).toEqual([
        ['PURCHASE_ORDER_QTY_RESET', 'PURCHASE_ORDER_QTY_RESET:50:30'],
      ]);
    });

    it('chuyển NEW -> PURCHASING cho đúng dòng của actor, ghi đủ file duyệt + người duyệt', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({ id: 400n, material: material({ buyerId: 'user-1' }) }),
            item({ id: 401n, material: material({ buyerId: 'user-2' }) }),
          ],
        }),
      );

      await service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE });

      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: [400n] },
          status: {
            in: [
              PurchaseProposalStatus.NEW,
              PurchaseProposalStatus.QUOTING,
              PurchaseProposalStatus.SUBMITTED,
              PurchaseProposalStatus.REJECTED,
            ],
          },
        },
        data: {
          status: PurchaseProposalStatus.PURCHASING,
          approvedAt: expect.any(Date) as Date,
          approvedById: 'user-1',
          approvalFileUrl: FILE,
        },
      });
    });

    it('MUA4 19/11: duyệt theo đơn -> điều kiện dòng VẪN thuộc đơn; dòng vừa bị gỡ khỏi đơn (count thiếu) -> 409', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n, material: material({ buyerId: 'user-1' }) })] }),
      );
      const prepared = await service.prepareBossApprove('300', 'user-1', ['PURCHASER'], [400n]);
      await service.applyBossApproveTx(prisma as never, prepared, 'user-1', FILE, 90n);
      const where = (prisma.purchaseProposalItem.updateMany.mock.calls as unknown[][])[0][0] as {
        where: Record<string, unknown>;
      };
      expect(where.where).toMatchObject({ id: { in: [400n] }, supplierOrderId: 90n });

      prisma.purchaseProposalItem.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.applyBossApproveTx(prisma as never, prepared, 'user-1', FILE, 90n),
      ).rejects.toThrow(ConflictException);
    });

    // Ca sống-còn của đợt cắt luồng: lúc gỡ màn duyệt của Sếp, production còn 36 dòng nằm ở
    // QUOTING/SUBMITTED (đã bấm Tiếp nhận, hoặc đã gửi Sếp theo luồng cũ). bossApprove() là đường
    // ra DUY NHẤT của chúng - siết lại chỉ nhận NEW là treo vĩnh viễn 36 dòng hàng thật.
    it('2026-11-04: duyệt theo đơn đặt hàng NCC - chỉ đúng các dòng truyền vào, dòng khác giữ nguyên', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n }), item({ id: 401n })] }),
      );

      await service.bossApprove(
        '300',
        'buyer-1',
        ['PURCHASER'],
        { approvalFileUrl: 'https://f/ky.pdf' },
        [401n],
      );

      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: [401n] } }) as unknown,
        }),
      );
    });

    it('nhận LUÔN dòng đang QUOTING/SUBMITTED/REJECTED của luồng cũ, không chỉ NEW', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({ id: 400n, status: PurchaseProposalStatus.QUOTING }),
            item({ id: 401n, status: PurchaseProposalStatus.SUBMITTED }),
            item({ id: 402n, status: PurchaseProposalStatus.REJECTED }),
            item({ id: 403n, status: PurchaseProposalStatus.NEW }),
          ],
        }),
      );

      await service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE });

      expect(approvedItemIds()).toEqual([400n, 401n, 402n, 403n]);
    });

    it('KHÔNG đụng dòng đã PURCHASING/PURCHASED (đã duyệt rồi, duyệt lại là sai)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({ id: 400n, status: PurchaseProposalStatus.NEW }),
            item({ id: 401n, status: PurchaseProposalStatus.PURCHASING }),
            item({ id: 402n, status: PurchaseProposalStatus.PURCHASED }),
          ],
        }),
      );

      await service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE });

      expect(approvedItemIds()).toEqual([400n]);
    });

    it('báo lỗi rõ ràng khi actor không còn dòng nào chờ duyệt trong đề xuất', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ status: PurchaseProposalStatus.PURCHASING })] }),
      );

      await expect(
        service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.purchaseProposalItem.updateMany).not.toHaveBeenCalled();
    });

    // A4: cổng VÀO ĐỀ XUẤT (assertActorMayHandle) giữ nguyên như luồng cũ - actor phải sở hữu >=1
    // dòng vật tư hoặc dòng đó chưa gán ai; BOSS/ADMIN qua hết.
    it('chặn PURCHASER không được phân công mua vật tư nào trong đề xuất', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ material: material({ buyerId: 'user-2' }) })] }),
      );

      await expect(
        service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE }),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.purchaseProposalItem.updateMany).not.toHaveBeenCalled();
    });

    // 13/11/2026: duyệt theo đơn - quyền đã kiểm theo người tạo đơn ở SupplierOrdersService; dòng đã chuyển sang người
    // mua khác sau khi tạo đơn vẫn phải được duyệt cùng đơn, không bị bỏ qua (kẹt ở chờ duyệt trong đơn đã ký).
    it('duyệt theo đơn (onlyItemIds): duyệt cả dòng đã chuyển sang người mua khác', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({ id: 400n, material: material({ buyerId: 'user-1' }) }),
            item({ id: 401n, material: material({ buyerId: 'user-2' }) }),
          ],
        }),
      );

      await service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE }, [
        400n,
        401n,
      ]);

      expect(approvedItemIds()).toEqual([400n, 401n]);
    });

    it('duyệt theo đơn: người tạo đơn không còn phụ trách vật tư nào vẫn duyệt được đơn của mình', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n, material: material({ buyerId: 'user-2' }) })] }),
      );

      await expect(
        service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE }, [400n]),
      ).resolves.toBeDefined();
      expect(approvedItemIds()).toEqual([400n]);
    });

    it('cho phép BOSS duyệt hộ MỌI dòng của bất kỳ ai (isPrivilegedActor)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ material: material({ buyerId: 'user-2' }) })] }),
      );

      await expect(
        service.bossApprove('300', 'boss-1', ['BOSS'], { approvalFileUrl: FILE }),
      ).resolves.toBeDefined();
      expect(approvedItemIds()).toEqual([400n]);
    });

    // D.p12-item-status-race (2026-08-26): snapshot đọc NGOÀI transaction có thể đã cũ nếu thao tác
    // khác vừa đổi status giữa lúc đọc và lúc transaction kịp khoá + ghi.
    it('ném ConflictException nếu item vừa bị đổi trạng thái bởi thao tác khác (race)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ status: PurchaseProposalStatus.NEW })] }),
      );
      prisma.purchaseProposalItem.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE }),
      ).rejects.toThrow(ConflictException);
    });

    // Bắt buộc: updateMany KHÔNG được extension audit tự ghi, nên nếu không ghi tay thì quyết định
    // "đẩy lô hàng sang mua" không để lại dấu vết nào. Trước đây phần này do approve() của Sếp ghi.
    it('ghi audit tay kèm file duyệt và trạng thái cũ của từng dòng', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n, status: PurchaseProposalStatus.SUBMITTED })] }),
      );

      await service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE });

      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tableName: 'PurchaseProposalItem',
          recordId: '300',
          newValue: expect.objectContaining({
            event: 'boss-approve',
            approvalFileUrl: FILE,
            items: [
              {
                itemId: '400',
                materialCode: 'SAT-25',
                buyQty: 8,
                orderQty: null,
                previousStatus: PurchaseProposalStatus.SUBMITTED,
              },
            ],
          }) as unknown,
        }) as unknown,
      });
    });

    // Phase 3a, mục 7.4 changelog 2026-09-25/26.
    it('emit PURCHASE_PROPOSAL_APPROVED và resolve PURCHASE_PROPOSAL_CREATED khi không còn vật tư nào khác đang chờ', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n, status: PurchaseProposalStatus.NEW })] }),
      );
      prisma.purchaseProposalItem.count.mockResolvedValue(0);

      await service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE });

      expect(notificationsService.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          entityType: 'PURCHASE_PROPOSAL',
          entityId: '300',
          types: ['PURCHASE_PROPOSAL_CREATED'],
        }),
      );
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_APPROVED',
        expect.objectContaining({
          entityId: '300',
          actorId: 'user-1',
          // gộp thông báo trùng của nhiều người mua cùng duyệt 1 đề xuất (N-3)
          dedupeKey: 'PURCHASE_PROPOSAL_APPROVED:300',
          params: expect.objectContaining({ piCode: 'PI-2026-014', count: 1 }) as unknown,
        }),
      );
    });

    it('báo THỦ KHO (PURCHASE_PROPOSAL_READY_TO_RECEIVE) kho nhận của các vật tư vừa được duyệt - gộp theo đề xuất', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({ id: 400n, status: PurchaseProposalStatus.NEW }),
            item({
              id: 401n,
              status: PurchaseProposalStatus.NEW,
              material: material({ code: 'VTK-1', warehouse: { code: 'vat-tu-tp' } }),
            }),
          ],
        }),
      );
      prisma.purchaseProposalItem.count.mockResolvedValue(0);

      await service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE });

      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_READY_TO_RECEIVE',
        expect.objectContaining({
          entityId: '300',
          dedupeKey: 'PURCHASE_PROPOSAL_READY_TO_RECEIVE:300',
          params: expect.objectContaining({
            warehouseCodes: ['phoi-son-han', 'vat-tu-tp'],
          }) as unknown,
        }),
      );
    });

    it('KHÔNG resolve PURCHASE_PROPOSAL_CREATED khi còn vật tư của người mua khác chưa duyệt', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({ id: 400n, material: material({ buyerId: 'user-1' }) }),
            item({ id: 401n, material: material({ buyerId: 'user-2' }) }),
          ],
        }),
      );
      prisma.purchaseProposalItem.count.mockResolvedValue(1);

      await service.bossApprove('300', 'user-1', ['PURCHASER'], { approvalFileUrl: FILE });

      expect(notificationsService.resolve).not.toHaveBeenCalled();
      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_APPROVED',
        expect.objectContaining({ params: expect.objectContaining({ count: 1 }) as unknown }),
      );
    });
  });

  describe('updateOrderQty (YC7 mục 7.2 - người mua tăng số mua)', () => {
    const setItem = (overrides: Record<string, unknown> = {}) => {
      const it = item(overrides);
      prisma.purchaseProposal.findUnique.mockResolvedValue(proposal({ items: [it] }));
      prisma.purchaseProposalItem.findUniqueOrThrow.mockResolvedValue(it);
      return it;
    };

    it('lưu số mua lớn hơn số cần mua, chỉ trên dòng còn chờ duyệt', async () => {
      setItem({ buyQty: decimal(6) });

      await service.updateOrderQty('300', '400', { orderQty: 10 }, 'buyer-1', ['PURCHASER']);
      // Chờ được người khác đang đóng phần thiếu cùng đề xuất (giữ khoá tới 30 giây).
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), PURCHASE_TX_OPTIONS);

      expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith({
        where: { id: 400n, status: { in: expect.any(Array) as unknown } },
        data: { orderQty: 10 },
      });
      expect(prisma.auditLog.create).toHaveBeenCalled();
    });

    it('đóng PURCHASE_ORDER_QTY_RESET của đúng (lệnh, vật tư) - kể cả khi số nhập = số cần mua (04/12/2026)', async () => {
      const it = item({ buyQty: decimal(6), materialId: 30n });
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ productionInvoiceId: 50n, items: [it] }),
      );
      prisma.purchaseProposalItem.findUniqueOrThrow.mockResolvedValue(it);

      await service.updateOrderQty('300', '400', { orderQty: 6 }, 'buyer-1', ['PURCHASER']);

      expect(notificationsService.resolveByDedupeKey).toHaveBeenCalledTimes(1);
      expect(notificationsService.resolveByDedupeKey).toHaveBeenCalledWith(
        'PURCHASE_ORDER_QTY_RESET',
        'PURCHASE_ORDER_QTY_RESET:50:30',
      );
    });

    it('đóng thông báo lỗi thì vẫn lưu số mua bình thường', async () => {
      const it = item({ buyQty: decimal(6) });
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ productionInvoiceId: 50n, items: [it] }),
      );
      prisma.purchaseProposalItem.findUniqueOrThrow.mockResolvedValue(it);
      notificationsService.resolveByDedupeKey.mockRejectedValue(new Error('db'));

      await expect(
        service.updateOrderQty('300', '400', { orderQty: 10 }, 'buyer-1', ['PURCHASER']),
      ).resolves.toBeDefined();
    });

    it('chặn (400) số mua nhỏ hơn số cần mua', async () => {
      setItem({ buyQty: decimal(6) });

      await expect(
        service.updateOrderQty('300', '400', { orderQty: 5 }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.purchaseProposalItem.updateMany).not.toHaveBeenCalled();
    });

    it('bằng đúng số cần mua hoặc null -> lưu null (không có mua dư)', async () => {
      setItem({ buyQty: decimal(6) });

      await service.updateOrderQty('300', '400', { orderQty: 6 }, 'buyer-1', ['PURCHASER']);
      await service.updateOrderQty('300', '400', { orderQty: null }, 'buyer-1', ['PURCHASER']);

      const calls = prisma.purchaseProposalItem.updateMany.mock.calls as [{ data: unknown }][];
      expect(calls.map((c) => c[0].data)).toEqual([{ orderQty: null }, { orderQty: null }]);
    });

    // Lưu số mua 0 rồi ký thì dòng "Đang mua" 0 kẹt lại: kho không nhận được, Đóng phần thiếu cũng từ chối.
    it.each([0, null])(
      'dòng không còn cần mua: số mua %s bị từ chối, chỉ người mua gỡ dòng khỏi đơn (25/12/2026)',
      async (orderQty) => {
        setItem({ buyQty: decimal(0), orderQty: decimal(12), supplierOrderId: 90n });

        await expect(
          service.updateOrderQty('300', '400', { orderQty }, 'buyer-1', ['PURCHASER']),
        ).rejects.toThrow(/không còn cần mua.*Gỡ khỏi đơn/);
        expect(prisma.purchaseProposalItem.updateMany).not.toHaveBeenCalled();
      },
    );

    it('dòng không còn cần mua và không nằm trong đơn nào: không bảo bấm nút X (dòng đó không có nút X)', async () => {
      setItem({ buyQty: decimal(0), orderQty: decimal(12), supplierOrderId: null });

      const saving = service.updateOrderQty('300', '400', { orderQty: 0 }, 'buyer-1', [
        'PURCHASER',
      ]);
      await expect(saving).rejects.toThrow(/không còn cần mua.*không cần lập đơn/);
      await expect(saving).rejects.not.toThrow(/nút X/);
    });

    it('khoá (409) khi dòng đã qua "Sếp đã duyệt" (đã có phiếu ký)', async () => {
      setItem({ status: PurchaseProposalStatus.PURCHASING });

      await expect(
        service.updateOrderQty('300', '400', { orderQty: 10 }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(ConflictException);
    });

    it('409 nếu dòng vừa được duyệt bởi thao tác khác giữa lúc đọc và lúc khoá', async () => {
      setItem();
      prisma.purchaseProposalItem.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        service.updateOrderQty('300', '400', { orderQty: 10 }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(ConflictException);
    });

    it('chặn (403) người mua không phụ trách vật tư; Sếp sửa hộ được', async () => {
      setItem({ material: material({ buyerId: 'buyer-2' }) });

      await expect(
        service.updateOrderQty('300', '400', { orderQty: 10 }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.updateOrderQty('300', '400', { orderQty: 10 }, 'boss-1', ['BOSS']),
      ).resolves.toBeDefined();
    });

    it('sắt (có chiều dài cây) chỉ nhận số cây nguyên', async () => {
      setItem({ stockLengthMm: 6000 });

      await expect(
        service.updateOrderQty('300', '400', { orderQty: 9.5 }, 'buyer-1', ['PURCHASER']),
      ).rejects.toThrow(BadRequestException);
    });

    it('trả về purchaseQty = số mua và orderQty đã lưu', async () => {
      setItem({ buyQty: decimal(6), orderQty: decimal(10) });

      const res = await service.updateOrderQty('300', '400', { orderQty: 10 }, 'buyer-1', [
        'PURCHASER',
      ]);

      expect(res).toMatchObject({ buyQty: 6, orderQty: 10, purchaseQty: 10 });
    });
  });

  describe('applyItemReceipt (lõi nhận hàng, Đợt 5d)', () => {
    // Đợt 5d (2026-11-05): nhận hàng đi qua PurchaseReceiptsService (phiếu nhận, chứng từ, chia nhiều lệnh). Các test dưới
    // giữ nguyên kịch bản của `receiveItem()` cũ, chạy đúng chuỗi mới cho 1 dòng: loadReceiveLines -> applyItemReceipt
    // trong transaction -> afterItemReceipt. Kiểm trạng thái/phạm vi kho trước khi nhận nằm ở purchase-receipts.service.spec.
    const receiveItem = async (
      proposalId: string,
      itemId: string,
      dto: { unitRateQty: number; supplierUnitQty?: number },
      userId: string,
      key: string,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- giữ chữ ký receiveItem cũ, kịch bản test không đổi
      _scope: string | null,
    ) => {
      const p: unknown = await prisma.purchaseProposal.findUnique({
        where: { id: BigInt(proposalId) },
      });
      prisma.purchaseProposal.findMany.mockResolvedValueOnce(p ? [p] : []);
      const [line] = await service.loadReceiveLines([BigInt(itemId)]);
      const qty = dto.unitRateQty * (dto.supplierUnitQty ?? 1);
      const supplier = (await prisma.warehouse.findUniqueOrThrow({
        where: { code: 'SUPPLIER' },
      })) as { id: bigint };
      const saved = await (
        prisma.$transaction as unknown as (
          cb: (tx: unknown) => Promise<unknown>,
        ) => Promise<Parameters<PurchaseProposalsService['afterItemReceipt']>[2]>
      )((tx) =>
        service.applyItemReceipt(tx as never, {
          line,
          qty,
          unitRateQty: dto.unitRateQty,
          supplierUnitShare: dto.supplierUnitQty ?? 1,
          receiptId: 1n,
          supplierWarehouseId: supplier.id,
          userId,
          idempotencyKey: key,
        }),
      );
      await service.afterItemReceipt(line, qty, saved, userId);
      return service['toItemResponseDto'](saved, null, DEFAULT_COUNTABLE_UNITS);
    };

    it('throws NotFoundException when the item does not belong to this proposal', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n, status: PurchaseProposalStatus.PURCHASING })] }),
      );

      await expect(
        receiveItem('300', '999', { unitRateQty: 1 }, 'user-1', 'key-1', null),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
    });

    it('cộng dồn receivedQty qua nhiều đợt và ghi đúng phần tăng (increment) vào StockLedger (PURCHASE)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(3),
            }),
          ],
        }),
      );
      // Số MỚI NHẤT tại thời điểm khoá dòng (đã nhận 3 từ đợt trước) - xem C3.
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(3),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(8), quotes: [] }),
      );

      const result = await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ receivedQty: decimal(8) }) as unknown,
        }),
      );
      expect(result.receivedQty).toBe(8);
      // Chỉ ghi đúng phần MỚI của đợt này (5), không ghi lại 3 cây đã nhận đợt trước.
      // Tham số thứ 2 là `tx` của chính transaction receiveItem() đang giữ khoá (C3) - bút toán
      // PHẢI nằm trong đó, không post trước rồi mới mở transaction cập nhật receivedQty như cũ.
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        {
          fromWarehouseId: 700n,
          toWarehouseId: 800n,
          materialId: 30n,
          qty: 5,
          refType: 'PURCHASE',
          refId: '300',
          createdById: 'user-1',
          idempotencyKey: 'key-1:400',
          stockLengthMm: 0,
          spec: '',
        },
        expect.anything(),
      );
    });

    // 2026-10-16: thay cho hệ số quy đổi cố định Material.khoUnitFactor đã xoá - Ô1 (unitRateQty)
    // × Ô2 (supplierUnitQty) nhập tay mỗi lô, backend tự nhân (không tin số client gửi sẵn).
    it('nhân Ô1 × Ô2 ra đúng receivedQty cộng vào StockLedger và ghi 1 dòng PurchaseReceiptLog', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(10000),
              receivedQty: decimal(0),
            }),
          ],
        }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(10000), receivedQty: decimal(6500), quotes: [] }),
      );

      await receiveItem(
        '300',
        '400',
        { unitRateQty: 130, supplierUnitQty: 50 },
        'user-1',
        'key-1',
        null,
      );

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ qty: 6500 }),
        expect.anything(),
      );
      expect(prisma.purchaseReceiptLog.create).toHaveBeenCalledWith({
        data: {
          itemId: 400n,
          receiptId: 1n,
          unitRateQty: 130,
          supplierUnitQty: 50,
          receivedQty: 6500,
          receivedById: 'user-1',
        },
      });
    });

    it('vật tư không chênh lệch đơn vị: bỏ trống supplierUnitQty mặc định = 1, receivedQty = unitRateQty', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(10),
              receivedQty: decimal(0),
            }),
          ],
        }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(10), receivedQty: decimal(4), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 4 }, 'user-1', 'key-1', null);

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ qty: 4 }),
        expect.anything(),
      );
      expect(prisma.purchaseReceiptLog.create).toHaveBeenCalledWith({
        data: {
          itemId: 400n,
          receiptId: 1n,
          unitRateQty: 4,
          supplierUnitQty: 1,
          receivedQty: 4,
          receivedById: 'user-1',
        },
      });
    });

    // Trung bình, audit toàn diện 09/09/2026: trước đây cộng dồn bằng .toNumber() + phép + của JS
    // (binary float) - qua nhiều đợt nhận nhỏ lẻ, sai số nhị phân kinh điển (0.1 + 0.2 =
    // 0.30000000000000004, KHÔNG PHẢI 0.3) có thể bị ghi thẳng vào cột Decimal, tồn tại vĩnh viễn.
    it('cộng dồn bằng Decimal - không dính sai số nhị phân kinh điển (0.2 + 0.1 = 0.3, không phải 0.30000000000000004)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(10),
              receivedQty: decimal(0.2),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(0.2),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(10), receivedQty: decimal(0.3), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 0.1 }, 'user-1', 'key-1', null);

      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- jest mock.calls typing
      const call = prisma.purchaseProposalItem.update.mock.calls[0][0];
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- jest mock.calls typing
      const writtenReceivedQty = call.data.receivedQty as Prisma.Decimal;
      // "0.3" đúng thập phân, KHÔNG PHẢI "0.30000000000000004" (kết quả nếu cộng bằng phép + của
      // JS number thường: 0.2 + 0.1 trong JS thật sự cho ra double gần nhất với
      // 0.30000000000000004, khác hẳn double của literal 0.3).
      expect(writtenReceivedQty.toString()).toBe('0.3');
    });

    it('item.stockLengthMm có giá trị (mua theo phương án cắt sắt) -> postEntry ghi ĐÚNG chiều dài đó', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(0),
              stockLengthMm: 5900,
            }),
          ],
        }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(5), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ stockLengthMm: 5900 }),
        expect.anything(),
      );
    });

    // 2026-09-04 (xác nhận nghiệp vụ với user): vật tư đóng gói phải về ĐÚNG kho thành phẩm QLSX
    // đã chọn cho PI, không phải kho vật tư-TP chung như sắt/nguyên liệu khác.
    it('item.receiveWarehouseCode có giá trị -> StockLedger ghi vào kho ĐÓ, không phải Material.warehouseId', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 90n,
              buyQty: decimal(3),
              receivedQty: decimal(0),
              receiveWarehouseCode: 'thanh-pham-1788485485362', // "Kho thành phẩm 2"
              material: material({ warehouseId: 5n, warehouse: { code: 'vat-tu-tp' } }),
            }),
          ],
        }),
      );
      prisma.warehouse.findUnique.mockResolvedValue({ id: 212n, code: 'thanh-pham-1788485485362' });
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(3), receivedQty: decimal(3), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 3 }, 'user-1', 'key-1', null);

      expect(prisma.warehouse.findUnique).toHaveBeenCalledWith({
        where: { code: 'thanh-pham-1788485485362' },
      });
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ toWarehouseId: 212n, materialId: 90n, qty: 3 }),
        expect.anything(),
      );
    });

    it('ném BadRequestException khi item.receiveWarehouseCode trỏ tới kho không còn tồn tại', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              receiveWarehouseCode: 'thanh-pham-da-xoa',
            }),
          ],
        }),
      );
      prisma.warehouse.findUnique.mockResolvedValue(null);

      await expect(
        receiveItem('300', '400', { unitRateQty: 3 }, 'user-1', 'key-1', null),
      ).rejects.toThrow(BadRequestException);
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
    });

    // B4 Đợt 3 (lỗ #3, mục 13.4 changelog) / L5 (2026-08-26): hàng về phải "có chủ" ngay - cộng
    // vào ĐÚNG pool giữ chỗ của (PI, vật tư), không phải 1 cuttingProposalId cụ thể (đã ĐỔI Ở L5:
    // proposal.cuttingProposalId bị ghi đè khi merge nên không còn tin cậy được - nguồn xác thực
    // giờ là proposal.productionInvoiceId, KHÔNG đổi sau khi tạo).
    it('B4 Đợt 3 / L5: hàng về gọi creditPool() đúng (PI, vật tư, kho), đúng số tăng', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposalId: 200n,
          productionInvoiceId: 50n,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(3),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(3),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(8), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(stockReservationsService.creditPool).toHaveBeenCalledWith(expect.anything(), {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 5,
        spec: '',
        stockLengthMm: 0,
      });
    });

    it('sau khi ghi nhận thì nhả phần giữ nếu lệnh vừa Kết thúc; bước nhả lỗi không làm hỏng lượt nhận', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          productionInvoiceId: 50n,
          items: [item({ status: PurchaseProposalStatus.PURCHASING, buyQty: decimal(8) })],
        }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(5), quotes: [] }),
      );
      stockReservationsService.releaseIfProductionInvoiceFinished.mockRejectedValue(
        new Error('db down'),
      );

      await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      const release = stockReservationsService.releaseIfProductionInvoiceFinished;
      expect(release).toHaveBeenCalledWith(50n);
      expect(release.mock.invocationCallOrder[0]).toBeGreaterThan(
        stockReservationsService.creditPool.mock.invocationCallOrder[0],
      );
    });

    // Phú Tài 14/12/2026: hàng mua của lệnh vừa về -> nhắc chuyển sang xưởng gia công ngoài (WorkshopMoveService tự bỏ qua lệnh thường).
    it('hàng về cho lệnh -> gọi nhắc chuyển sắt xưởng gia công ngoài SAU khi đã ghi nhận (best-effort, sau commit)', async () => {
      const workshopMove = { notifyOutsourceMovesNeeded: jest.fn().mockResolvedValue(undefined) };
      service = new PurchaseProposalsService(
        prisma as unknown as PrismaServiceType,
        stockLedgerService as unknown as StockLedgerService,
        stockReservationsService as unknown as StockReservationsService,
        cls as unknown as ClsService<AppClsStore>,
        cloudinaryService as unknown as CloudinaryService,
        notificationsService as unknown as NotificationsService,
        {
          publishEntityChanged: jest.fn(),
          publishNotificationCreated: jest.fn(),
        } as unknown as RealtimeService,
        workshopMove as never,
      );
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          productionInvoiceId: 50n,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(3),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(3),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(8), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(workshopMove.notifyOutsourceMovesNeeded).toHaveBeenCalledWith(50n);
      expect(workshopMove.notifyOutsourceMovesNeeded.mock.invocationCallOrder[0]).toBeGreaterThan(
        stockReservationsService.creditPool.mock.invocationCallOrder[0],
      );
    });

    // Lỗi 2026-10-28: creditPool không nhận chiều dài -> dòng giữ chỗ mới nằm ngăn 0 trong khi tồn sắt ở ngăn thật.
    it('item.stockLengthMm có giá trị -> creditPool() nhận ĐÚNG chiều dài đó', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          productionInvoiceId: 50n,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(0),
              stockLengthMm: 5080,
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(0),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(5), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(stockReservationsService.creditPool).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ materialId: 30n, qty: 5, stockLengthMm: 5080 }),
      );
    });

    // 2026-10-23: nệm khác quy cách là các dòng mua riêng - hàng về phải vào ĐÚNG bucket quy cách của dòng đó
    // (sổ kho + giữ chỗ), không đổ chung vào tồn "không quy cách".
    it('dòng mua có quy cách (nệm): ghi sổ kho và cộng giữ chỗ đúng bucket quy cách', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          productionInvoiceId: 50n,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              spec: 'Đôi 870x450x50',
              buyQty: decimal(8),
              receivedQty: decimal(3),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(3),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(8), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ materialId: 30n, qty: 5, spec: 'Đôi 870x450x50' }),
        expect.anything(),
      );
      expect(stockReservationsService.creditPool).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ materialId: 30n, qty: 5, spec: 'Đôi 870x450x50' }),
      );
    });

    it('lỗi C: dòng mua tồn chung (sharedPool) nhận hàng -> KHÔNG creditPool (không giữ cho lệnh nào), tồn vẫn tăng', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposalId: null,
          productionInvoiceId: 50n,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(3),
              sharedPool: true,
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(3),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(8), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(stockLedgerService.postEntry).toHaveBeenCalled();
      expect(stockReservationsService.creditPool).not.toHaveBeenCalled();
    });

    it('B4 Đợt 3 / L5: không gọi creditPool() khi không có gì tăng thật (incrementQty=0, ca hiếm nhận trùng)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          productionInvoiceId: 50n,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(8),
            }),
          ],
        }),
      );
      // Khoá được: đã nhận đủ 8 từ đợt trước, lần nhập này báo 0 -> incrementQty=0.
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(8),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(8), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 0 }, 'user-1', 'key-1', null);

      expect(stockReservationsService.creditPool).not.toHaveBeenCalled();
    });

    // 2026-08-25: trước đây thiếu cuttingProposalId + sourceType khác PIECE_MATERIAL_YIELD bị coi
    // là "dữ liệu hỏng" -> throw (BUG THẬT: mọi đề xuất CONSUMABLE_AUTO_CALC luôn có
    // cuttingProposalId=null nhưng KHÔNG phải PIECE_MATERIAL_YIELD, nên receiveItem() cho đề xuất
    // vật tư tiêu hao luôn throw, không ai từng nhận hàng được qua đường này). Từ khi 1 đề xuất có
    // thể GỘP cả sắt lẫn vật tư khác của cùng PI (CuttingProposalsService.approve()), sourceType
    // cấp đề xuất không còn mô tả đúng nguồn của từng dòng nữa - bỏ hẳn check này, cứ thiếu
    // cuttingProposalId (hoặc có nhưng dòng đang nhận không phải sắt của đúng phương án đó) là bỏ
    // qua bước cộng giữ chỗ, nhập kho bình thường.
    it('không neo PI nào (dữ liệu hỏng, ca cực hiếm) - vẫn nhập kho thành công, không gọi creditPool', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposalId: null,
          productionInvoiceId: null,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(0),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(0),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(5), quotes: [] }),
      );

      const result = await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(result.receivedQty).toBe(5);
      // Không neo PI nào -> không có pool nào để soi (creditPool cần productionInvoiceId).
      // cuttingProposalLine không còn được service này gọi tới nữa (xem đính chính 2026-09-23,
      // gate riêng cho sắt đã gỡ) - assertion giữ lại chỉ để xác nhận không có query thừa nào phát
      // sinh ở nhánh này.
      expect(prisma.cuttingProposalLine.findFirst).not.toHaveBeenCalled();
      expect(stockReservationsService.creditPool).not.toHaveBeenCalled();
    });

    // Đính chính 2026-09-23 (xem doc comment receiveItem()): trước đây CHỈ cộng pool khi đúng vật
    // tư SẮT (kiểm bằng CuttingProposalLine) - "nhánh khác (VTTP/tiêu hao) không có pool nào để
    // cộng vào". Sai từ khi ConsumableMaterialPurchaseService/PieceMaterialYieldPurchaseService
    // cũng giữ chỗ cho đúng vật tư 2 nhánh đó - bỏ sót credit khiến hàng vừa mua về vẫn "chưa có
    // chủ" trong giữ chỗ, PI khác tính đề xuất ngay sau đó đọc trùng đúng phần hàng vừa về (race
    // condition tái hiện ở lúc NHẬN thay vì lúc TÍNH). Test này xác nhận creditPool() giờ được gọi
    // VÔ ĐIỀU KIỆN cho mọi vật tư có PI neo, không còn cổng riêng cho sắt / không còn query
    // cuttingProposalLine nào cả.
    it('đề xuất gộp: dòng đang nhận là vật tư tiêu hao (KHÔNG phải sắt) - VẪN gọi creditPool() (đính chính 2026-09-23, gỡ cổng riêng cho sắt)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposalId: 200n,
          productionInvoiceId: 50n,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 99n,
              buyQty: decimal(8),
              receivedQty: decimal(0),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(0),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ materialId: 99n, buyQty: decimal(8), receivedQty: decimal(5), quotes: [] }),
      );

      const result = await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(result.receivedQty).toBe(5);
      expect(prisma.cuttingProposalLine.findFirst).not.toHaveBeenCalled();
      expect(stockReservationsService.creditPool).toHaveBeenCalledWith(expect.anything(), {
        productionInvoiceId: 50n,
        materialId: 99n,
        warehouseId: 800n,
        qty: 5,
        spec: '',
        stockLengthMm: 0,
      });
    });

    // 2026-08-22: sourceType=PIECE_MATERIAL_YIELD (đề xuất mua thanh nhôm theo PieceMaterialYield,
    // xem PieceMaterialYieldPurchaseService) CỐ Ý luôn có cuttingProposalId null - khác hẳn ca
    // "dữ liệu hỏng" ở trên (không có sourceType, mặc định coi như CUTTING_PROPOSAL). Đính chính
    // 2026-09-23: vật tư thanh nhôm này VẪN có pool riêng (PIECE_MATERIAL_YIELD_PURCHASE) từ khi
    // PieceMaterialYieldPurchaseService bắt đầu giữ chỗ - creditPool() giờ CŨNG được gọi, không
    // còn "không có pool nào để cộng" như trước.
    it('sourceType=PIECE_MATERIAL_YIELD - creditPool() VẪN được gọi (đính chính 2026-09-23, vật tư này giờ có pool riêng)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          cuttingProposalId: null,
          productionInvoiceId: 50n,
          sourceType: PurchaseProposalSource.PIECE_MATERIAL_YIELD,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(0),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(0),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(5), quotes: [] }),
      );

      const result = await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(result.receivedQty).toBe(5);
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ materialId: 30n, qty: 5, refType: 'PURCHASE' }),
        expect.anything(),
      );
      expect(stockReservationsService.creditPool).toHaveBeenCalledWith(expect.anything(), {
        productionInvoiceId: 50n,
        materialId: 30n,
        warehouseId: 800n,
        qty: 5,
        spec: '',
        stockLengthMm: 0,
      });
    });

    // C3: dùng receivedQty KHOÁ ĐƯỢC bên trong transaction, KHÔNG dùng giá trị đọc trước đó ở
    // findDetailOrThrow (có thể đã cũ nếu 1 lượt nhận khác vừa commit xong trong lúc request này
    // đang xử lý). Mô phỏng đúng race mà D.c3-receive-race-not-atomic mô tả: proposal.findUnique
    // (đọc TRƯỚC tx) vẫn thấy 0, nhưng dòng thật trong DB (đọc SAU KHI khoá) đã là 3 vì một lượt
    // nhận khác vừa commit. Trước fix, code cũ dùng thẳng snapshot 0 -> tính tăng SAI (5 thay vì
    // 2) và đè mất 3 cây đã ghi trước đó.
    it('dùng receivedQty KHOÁ ĐƯỢC trong tx, không dùng snapshot cũ đọc trước transaction', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(0),
            }),
          ], // snapshot CŨ
        }),
      );
      // Nhưng khi khoá được dòng, DB thật đã là 3 (lượt nhận khác vừa commit song song).
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(3),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(5), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 2 }, 'user-1', 'key-1', null);

      // 3 (khoá được) + 2 (nhập lần này) = 5, KHÔNG PHẢI 0 + 2 = 2 (nếu lỡ dùng snapshot cũ).
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ receivedQty: decimal(5) }) as unknown,
        }),
      );
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ qty: 2 }), // tăng đúng 2 (lần nhập này), không phải 5
        expect.anything(),
      );
    });

    // ── B3: nhận thừa ─────────────────────────────────────────────────────────────
    // Trước 2026-08-15: Math.min(buyQty, ...) cắt âm thầm - đặt 10, giao 12, nhập 12 thì sổ ghi
    // 10 và 2 cây kia biến mất khỏi sổ dù vẫn nằm trong kho thật. 2026-08-15 → 2026-09-19: chặn
    // hẳn nếu vượt dung sai % cấu hình ở System Config. Từ 2026-09-19 (theo yêu cầu người dùng):
    // bỏ hẳn chặn ở BE - cảnh báo + bắt xác nhận đã chuyển sang FE (popup ở NhapKhoPage.tsx). BE
    // luôn ghi đúng số thật nhận về, không bao giờ cắt hay chặn im lặng.
    it('CHO PHÉP tổng nhận vượt buyQty, ghi ĐÚNG số thật (không còn chặn/cắt về buyQty)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(3),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(3),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(13), quotes: [] }),
      );

      // 3 đã nhận + 10 nhập thêm = 13 > 8 -> vẫn ghi đúng 13, KHÔNG chặn, KHÔNG cắt về 8.
      await receiveItem('300', '400', { unitRateQty: 10 }, 'user-1', 'key-1', null);

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ receivedQty: decimal(13) }) as unknown,
        }),
      );
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ qty: 10 }),
        expect.anything(),
      );
    });

    it('CHO PHÉP nhập thêm dù item đã nhận đủ (không còn chặn, không lặng lẽ bỏ qua)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              buyQty: decimal(8),
              receivedQty: decimal(8),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(8),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(13), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ receivedQty: decimal(13) }) as unknown,
        }),
      );
      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ qty: 5 }),
        expect.anything(),
      );
    });

    // 2026-08-25: item nhận đủ (>=buyQty) tự chuyển PURCHASED NGAY trong data của chính update()
    // này (không còn 1 vòng riêng đọc lại "freshItems" như code cũ) - recomputeProposalStatus()
    // (đọc TƯƠI status mọi item qua purchaseProposalItem.findMany) mới suy ra rollup cấp proposal.
    it('YC7 7.2: có số mua dư -> nhận đủ số CẦN mua chưa đóng hồ sơ, phải nhận đủ SỐ MUA', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              buyQty: decimal(6),
              orderQty: decimal(10),
            }),
          ],
        }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(item({ receivedQty: decimal(6) }));

      await receiveItem('300', '400', { unitRateQty: 6 }, 'user-1', 'key-1', null);

      const call = prisma.purchaseProposalItem.update.mock.calls[0] as [{ data: object }];
      expect(call[0].data).not.toHaveProperty('status');
    });

    it('YC7 7.4 / 4.12: chỉ phần còn thiếu so với số cần mua vào giữ chỗ của PI, phần vượt về tồn chưa giữ', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          productionInvoiceId: 50n,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              buyQty: decimal(8),
              orderQty: decimal(12),
              receivedQty: decimal(3),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(3),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(item({ receivedQty: decimal(12) }));

      // 3 đã nhận + 9 về = 12: cần 8 nên chỉ 5 vào giữ chỗ, 4 mua dư về tồn tự do; kho vẫn ghi đủ 9.
      await receiveItem('300', '400', { unitRateQty: 9 }, 'user-1', 'key-1', null);

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ qty: 9 }),
        expect.anything(),
      );
      expect(stockReservationsService.creditPool).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ qty: 5 }),
      );
      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: PurchaseProposalStatus.PURCHASED }) as unknown,
        }),
      );
    });

    it('đã nhận đủ số cần mua, lượt nhận sau (mua dư) không gọi creditPool', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          productionInvoiceId: 50n,
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              buyQty: decimal(8),
              orderQty: decimal(12),
            }),
          ],
        }),
      );
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(8),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASING,
        },
      ]);
      prisma.purchaseProposalItem.update.mockResolvedValue(item({ receivedQty: decimal(12) }));

      await receiveItem('300', '400', { unitRateQty: 4 }, 'user-1', 'key-1', null);

      expect(stockLedgerService.postEntry).toHaveBeenCalled();
      expect(stockReservationsService.creditPool).not.toHaveBeenCalled();
    });

    it('item nhận đủ -> tự chuyển status=PURCHASED ngay trong update(), và rollup cấp proposal PURCHASED khi MỌI item đã vậy', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              id: 400n,
              status: PurchaseProposalStatus.PURCHASING,
              buyQty: decimal(8),
              receivedQty: decimal(0),
            }),
          ],
        }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ buyQty: decimal(8), receivedQty: decimal(8), quotes: [] }),
      );
      // recomputeProposalStatus() đọc TƯƠI - mô phỏng đúng dòng vừa PURCHASED ở trên.
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        { status: PurchaseProposalStatus.PURCHASED },
      ]);

      await receiveItem('300', '400', { unitRateQty: 8 }, 'user-1', 'key-1', null);

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: PurchaseProposalStatus.PURCHASED,
            purchasedAt: expect.any(Date) as Date,
          }) as unknown,
        }),
      );
      expect(prisma.purchaseProposal.update).toHaveBeenCalledWith({
        where: { id: 300n },
        data: { status: PurchaseProposalStatus.PURCHASED },
      });
    });

    it('rollup KHÔNG lên PURCHASED khi item khác trong cùng đề xuất vẫn còn PURCHASING (chưa nhận đủ)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              id: 400n,
              status: PurchaseProposalStatus.PURCHASING,
              buyQty: decimal(8),
              receivedQty: decimal(0),
            }),
          ],
        }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ id: 400n, buyQty: decimal(8), receivedQty: decimal(8), quotes: [] }),
      );
      // item 401n (không nằm trong lượt nhận này) vẫn PURCHASING - rollup không nên nhảy PURCHASED.
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        { status: PurchaseProposalStatus.PURCHASED },
        { status: PurchaseProposalStatus.PURCHASING },
      ]);

      await receiveItem('300', '400', { unitRateQty: 8 }, 'user-1', 'key-1', null);

      expect(prisma.purchaseProposal.update).toHaveBeenCalledWith({
        where: { id: 300n },
        data: { status: PurchaseProposalStatus.PURCHASING },
      });
    });

    it('nhập đúng vào kho RIÊNG của vật tư đang nhận (Material.warehouseId), không phải proposal.warehouseCode (Sếp chốt 2026-08-15)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          // Kho tóm tắt cấp cả đề xuất cố tình khác kho thật của vật tư dưới đây, để chứng minh
          // receiveItem() không còn đọc field này.
          warehouseCode: 'phoi-son-han',
          items: [
            item({
              id: 400n,
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 40n,
              buyQty: decimal(5),
              receivedQty: decimal(0),
              material: material({
                code: 'VTP-40',
                warehouseId: 810n,
                warehouse: { code: 'vat-tu-tp' },
              }),
            }),
          ],
        }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ materialId: 40n, buyQty: decimal(5), receivedQty: decimal(5), quotes: [] }),
      );

      await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(stockLedgerService.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({ toWarehouseId: 810n, materialId: 40n, qty: 5 }),
        expect.anything(),
      );
    });

    it('chặn nhận hàng (400) nếu vật tư của dòng đó chưa được gán Kho', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              status: PurchaseProposalStatus.PURCHASING,
              material: material({ warehouseId: null, warehouse: null }),
            }),
          ],
        }),
      );

      await expect(
        receiveItem('300', '400', { unitRateQty: 1 }, 'user-1', 'key-1', null),
      ).rejects.toThrow(BadRequestException);
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
    });

    // Đính chính 2026-08-29 (audit độc lập 28/08 mục Trung bình): trước đây chỉ kiểm item.status
    // TRÊN SNAPSHOT đọc TRƯỚC transaction, không tái kiểm bên trong FOR UPDATE - 2 lượt nhận hàng
    // gần đồng thời cho cùng dòng vẫn cộng dồn được dù dòng đã đóng hồ sơ PURCHASED ở lượt trước.
    it('CHẶN (409) khi status đã đổi (không còn PURCHASING) ngay lúc vừa khoá được dòng - race 2 lượt nhận đồng thời', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [item({ status: PurchaseProposalStatus.PURCHASING, materialId: 30n })],
        }),
      );
      // Lượt nhận khác đã commit xong TRONG lúc request này chờ khoá FOR UPDATE - dòng thật trong DB
      // giờ đã PURCHASED, khác hẳn snapshot PURCHASING đọc trước transaction.
      prisma.$queryRaw.mockResolvedValue([
        {
          receivedQty: decimal(8),
          receivedQtyPurchaseUnit: null,
          status: PurchaseProposalStatus.PURCHASED,
        },
      ]);

      await expect(
        receiveItem('300', '400', { unitRateQty: 1 }, 'user-1', 'key-1', null),
      ).rejects.toThrow(ConflictException);
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
      expect(stockLedgerService.postEntry).not.toHaveBeenCalled();
    });

    // Phase 3a, mục 7.4 changelog 2026-09-25/26.
    it('emit PURCHASE_PROPOSAL_ITEM_RECEIVED cho mọi lần nhận (kể cả nhận một phần, chưa đủ)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [
            item({
              id: 400n,
              status: PurchaseProposalStatus.PURCHASING,
              materialId: 30n,
              buyQty: decimal(8),
              receivedQty: decimal(0),
            }),
          ],
        }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({
          buyQty: decimal(8),
          receivedQty: decimal(5),
          status: PurchaseProposalStatus.PURCHASING,
        }),
      );

      await receiveItem('300', '400', { unitRateQty: 5 }, 'user-1', 'key-1', null);

      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_ITEM_RECEIVED',
        expect.objectContaining({
          entityId: '300',
          actorId: 'user-1',
          params: expect.objectContaining({
            piCode: 'PI-2026-014',
            materialCode: 'SAT-25',
            qty: 5,
            unit: 'cây',
            warehouseCode: 'phoi-son-han',
          }) as unknown,
        }),
      );
      // Chưa đủ (5 < buyQty 8) - KHÔNG emit "đủ hàng".
      expect(notificationsService.emit).not.toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_PURCHASED',
        expect.anything(),
      );
    });

    it('emit THÊM PURCHASE_PROPOSAL_PURCHASED khi rollup cấp đề xuất vừa chuyển PURCHASED', async () => {
      const fullProposal = proposal({
        items: [
          item({
            id: 400n,
            status: PurchaseProposalStatus.PURCHASING,
            buyQty: decimal(8),
            receivedQty: decimal(0),
          }),
        ],
      });
      prisma.purchaseProposal.findUnique
        .mockResolvedValueOnce(fullProposal) // #1: findDetailOrThrow() đầu hàm receiveItem()
        .mockResolvedValueOnce(fullProposal) // #2: resolvePiCodeFor() -> findOne() -> findDetailOrThrow()
        // #3: notifyIfFullyPurchased() refetch SAU transaction để biết rollup vừa lên PURCHASED chưa (best-effort).
        .mockResolvedValueOnce({ status: PurchaseProposalStatus.PURCHASED, _count: { items: 1 } })
        // #4: notifyIfFullyPurchased() -> resolvePiCodeFor() -> findOne() -> findDetailOrThrow()
        .mockResolvedValueOnce(fullProposal);
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({
          buyQty: decimal(8),
          receivedQty: decimal(8),
          status: PurchaseProposalStatus.PURCHASED,
        }),
      );
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        { status: PurchaseProposalStatus.PURCHASED },
      ]);

      await receiveItem('300', '400', { unitRateQty: 8 }, 'user-1', 'key-1', null);

      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_PURCHASED',
        expect.objectContaining({
          entityId: '300',
          params: expect.objectContaining({ piCode: 'PI-2026-014' }) as unknown,
        }),
      );
      // Rà soát 14/11 MH4: đủ hàng thì "Kho từ chối nhận" của đề xuất cũng hết giá trị.
      expect(notificationsService.resolve).toHaveBeenCalledWith({
        entityType: 'PURCHASE_PROPOSAL',
        entityId: '300',
        types: ['PURCHASE_RECEIPT_REJECTED'],
      });
    });
  });

  // Admin-override (2026-09-11, sửa lại lần 2 cùng ngày - cho phép XÓA HẲN, xem doc comment
  // updateApprovalFile()/UpdateApprovalFileDto vì sao đổi ý) - THAY hoặc XÓA approvalFileUrl khi lỡ
  // upload nhầm file.
  describe('updateApprovalFile', () => {
    const OLD_FILE = 'https://res.cloudinary.com/x/image/upload/v1/dna-erp/approvals/old.jpg';
    const NEW_FILE = 'https://res.cloudinary.com/x/image/upload/v1/dna-erp/approvals/new.jpg';

    it('cập nhật approvalFileUrl, ghi audit tay và dọn file cũ trên Cloudinary (cả 2 resourceType)', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n, approvalFileUrl: OLD_FILE })] }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ id: 400n, approvalFileUrl: NEW_FILE }),
      );

      const result = await service.updateApprovalFile(
        '300',
        '400',
        {
          approvalFileUrl: NEW_FILE,
        },
        'user-admin',
        ['ADMIN'],
      );

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 400n },
          data: { approvalFileUrl: NEW_FILE },
        }),
      );
      expect(prisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest matcher typing
          data: expect.objectContaining({ tableName: 'PurchaseProposalItem', recordId: '300' }),
        }),
      );
      expect(cloudinaryService.deleteByUrl).toHaveBeenCalledWith(OLD_FILE, 'raw');
      expect(cloudinaryService.deleteByUrl).toHaveBeenCalledWith(OLD_FILE, 'image');
      expect(result.approvalFileUrl).toBe(NEW_FILE);
    });

    it('KHÔNG gọi Cloudinary nếu chưa từng có file cũ', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n, approvalFileUrl: null })] }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ id: 400n, approvalFileUrl: NEW_FILE }),
      );

      await service.updateApprovalFile('300', '400', { approvalFileUrl: NEW_FILE }, 'user-admin', [
        'ADMIN',
      ]);

      expect(cloudinaryService.deleteByUrl).not.toHaveBeenCalled();
    });

    it('ném NotFoundException nếu item không thuộc đề xuất', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n })] }),
      );

      await expect(
        service.updateApprovalFile('300', '999', { approvalFileUrl: NEW_FILE }, 'user-admin', [
          'ADMIN',
        ]),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
    });

    it('xóa hẳn (approvalFileUrl: null) - vẫn cập nhật, ghi audit và dọn file cũ trên Cloudinary', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n, approvalFileUrl: OLD_FILE })] }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ id: 400n, approvalFileUrl: null }),
      );

      const result = await service.updateApprovalFile(
        '300',
        '400',
        { approvalFileUrl: null },
        'user-admin',
        ['ADMIN'],
      );

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 400n },
          data: { approvalFileUrl: null },
        }),
      );
      expect(cloudinaryService.deleteByUrl).toHaveBeenCalledWith(OLD_FILE, 'raw');
      expect(cloudinaryService.deleteByUrl).toHaveBeenCalledWith(OLD_FILE, 'image');
      expect(result.approvalFileUrl).toBeNull();
    });

    it('body không gửi approvalFileUrl (undefined) cũng coi như xóa hẳn, không phải "giữ nguyên"', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n, approvalFileUrl: OLD_FILE })] }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ id: 400n, approvalFileUrl: null }),
      );

      await service.updateApprovalFile('300', '400', {}, 'user-admin', ['ADMIN']);

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { approvalFileUrl: null } }),
      );
    });

    it('người ĐÃ DUYỆT file này tự sửa được, không cần ADMIN/BOSS', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [item({ id: 400n, approvalFileUrl: OLD_FILE, approvedById: 'user-mua-hang' })],
        }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ id: 400n, approvalFileUrl: NEW_FILE, approvedById: 'user-mua-hang' }),
      );

      await service.updateApprovalFile(
        '300',
        '400',
        { approvalFileUrl: NEW_FILE },
        'user-mua-hang',
        ['PURCHASER'],
      );

      expect(prisma.purchaseProposalItem.update).toHaveBeenCalled();
    });

    describe('dòng thuộc đơn đặt hàng (13/11/2026)', () => {
      it('đổi file cho cả đơn: đơn + mọi dòng của đơn đang dùng file cũ', async () => {
        prisma.purchaseProposal.findUnique.mockResolvedValue(
          proposal({
            items: [item({ id: 400n, approvalFileUrl: OLD_FILE, supplierOrderId: 90n })],
          }),
        );
        prisma.purchaseProposalItem.update.mockResolvedValue(
          item({ id: 400n, approvalFileUrl: NEW_FILE, supplierOrderId: 90n }),
        );

        await service.updateApprovalFile(
          '300',
          '400',
          { approvalFileUrl: NEW_FILE },
          'user-admin',
          ['ADMIN'],
        );

        expect(prisma.supplierOrder.updateMany).toHaveBeenCalledWith({
          where: { id: 90n, approvalFileUrl: OLD_FILE },
          data: { approvalFileUrl: NEW_FILE },
        });
        expect(prisma.purchaseProposalItem.updateMany).toHaveBeenCalledWith({
          where: { supplierOrderId: 90n, approvalFileUrl: OLD_FILE },
          data: { approvalFileUrl: NEW_FILE },
        });
      });

      it('không cho xoá file phiếu ký của dòng thuộc đơn', async () => {
        prisma.purchaseProposal.findUnique.mockResolvedValue(
          proposal({
            items: [item({ id: 400n, approvalFileUrl: OLD_FILE, supplierOrderId: 90n })],
          }),
        );

        await expect(
          service.updateApprovalFile('300', '400', { approvalFileUrl: null }, 'user-admin', [
            'ADMIN',
          ]),
        ).rejects.toThrow(BadRequestException);
        expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
        expect(cloudinaryService.deleteByUrl).not.toHaveBeenCalled();
      });
    });

    it('KHÔNG xoá file cũ trên Cloudinary khi phiếu nhập đã lưu file đó làm chứng từ', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({ items: [item({ id: 400n, approvalFileUrl: OLD_FILE })] }),
      );
      prisma.purchaseProposalItem.update.mockResolvedValue(
        item({ id: 400n, approvalFileUrl: NEW_FILE }),
      );
      prisma.purchaseReceipt.count.mockResolvedValueOnce(1);

      await service.updateApprovalFile('300', '400', { approvalFileUrl: NEW_FILE }, 'user-admin', [
        'ADMIN',
      ]);

      expect(prisma.purchaseReceipt.count).toHaveBeenCalledWith({
        where: { approvalFileUrls: { has: OLD_FILE } },
      });
      expect(cloudinaryService.deleteByUrl).not.toHaveBeenCalled();
    });

    it('ném ForbiddenException nếu KHÔNG phải người đã duyệt file này và KHÔNG phải Admin/Sếp', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(
        proposal({
          items: [item({ id: 400n, approvalFileUrl: OLD_FILE, approvedById: 'user-mua-hang' })],
        }),
      );

      await expect(
        service.updateApprovalFile(
          '300',
          '400',
          { approvalFileUrl: NEW_FILE },
          'user-mua-hang-khac',
          ['PURCHASER'],
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.purchaseProposalItem.update).not.toHaveBeenCalled();
    });
  });
  describe('notifyIfFullyPurchased - đóng thông báo cần xử lý (04/12/2026)', () => {
    const purchasedProposal = () =>
      proposal({
        status: PurchaseProposalStatus.PURCHASED,
        productionInvoiceId: 50n,
        items: [item({ materialId: 30n, status: PurchaseProposalStatus.PURCHASED })],
        _count: { items: 1 },
      });

    it('đóng DEMAND_DROPPED của vật tư trong đề xuất; lệnh hết dòng chưa PURCHASED thì đóng luôn RECEIVE_WAREHOUSE_CHANGED', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(purchasedProposal());
      prisma.purchaseProposalItem.count.mockResolvedValue(0);

      await service.notifyIfFullyPurchased(300n, 'user-1');

      expect(notificationsService.resolveByDedupeKey).toHaveBeenCalledWith(
        'PURCHASE_DEMAND_DROPPED',
        'PURCHASE_DEMAND_DROPPED:50:30',
      );
      expect(notificationsService.resolveByDedupeKey).toHaveBeenCalledWith(
        'PURCHASE_RECEIVE_WAREHOUSE_CHANGED',
        'PURCHASE_RECEIVE_WAREHOUSE_CHANGED:50',
      );
    });

    it('lệnh còn dòng mua chưa PURCHASED (đề xuất khác) thì RECEIVE_WAREHOUSE_CHANGED vẫn mở', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(purchasedProposal());
      prisma.purchaseProposalItem.count.mockResolvedValue(1);

      await service.notifyIfFullyPurchased(300n, 'user-1');

      expect(notificationsService.resolveByDedupeKey).not.toHaveBeenCalledWith(
        'PURCHASE_RECEIVE_WAREHOUSE_CHANGED',
        expect.anything(),
      );
    });

    const openDropNotices = (...keys: string[]) =>
      prisma.notification.findMany.mockResolvedValue(
        keys.map((k) => ({
          dedupeKey: `PURCHASE_DEMAND_DROPPED:${k}`,
          data: {
            neededQty: 25,
            signedQty: 40,
            drops: [{ neededQty: 25, signedQty: 40, lines: [{ id: '400', need: 40 }] }],
          },
        })),
      );

    it('afterSupplierOrderRevised: đóng DEMAND_DROPPED của từng (lệnh, vật tư) dòng bị đưa về chờ duyệt', async () => {
      prisma.purchaseProposalItem.count.mockResolvedValue(1);
      prisma.purchaseProposal.findUnique.mockResolvedValue(null);
      prisma.purchaseProposalItem.findMany.mockResolvedValue([]);
      openDropNotices('50:30', '51:31');

      await service.afterSupplierOrderRevised([300n], 'user-1', [
        { productionInvoiceId: 50n, materialId: 30n },
        { productionInvoiceId: 51n, materialId: 31n },
        { productionInvoiceId: null, materialId: 32n },
      ]);

      expect(notificationsService.resolveByDedupeKey.mock.calls).toEqual([
        ['PURCHASE_DEMAND_DROPPED', 'PURCHASE_DEMAND_DROPPED:50:30'],
        ['PURCHASE_DEMAND_DROPPED', 'PURCHASE_DEMAND_DROPPED:51:31'],
      ]);
    });

    it('afterSupplierOrderRevised: dòng đã ký ở đơn khác vẫn nhiều hơn số cần thì giữ tin DEMAND_DROPPED', async () => {
      prisma.purchaseProposalItem.count.mockResolvedValue(1);
      prisma.purchaseProposal.findUnique.mockResolvedValue(null);
      prisma.purchaseProposalItem.findMany.mockResolvedValue([
        {
          id: 400n,
          materialId: 30n,
          spec: null,
          status: PurchaseProposalStatus.PURCHASING,
          buyQty: decimal(40),
          orderQty: null,
          receivedQty: decimal(0),
        },
      ]);
      openDropNotices('50:30', '50:31');

      await service.afterSupplierOrderRevised([300n], 'user-1', [
        { productionInvoiceId: 50n, materialId: 30n },
        { productionInvoiceId: 50n, materialId: 31n },
      ]);

      expect(notificationsService.resolveByDedupeKey.mock.calls).toEqual([
        ['PURCHASE_DEMAND_DROPPED', 'PURCHASE_DEMAND_DROPPED:50:31'],
      ]);
    });

    it('đóng lỗi không làm hỏng việc báo "đủ hàng"', async () => {
      prisma.purchaseProposal.findUnique.mockResolvedValue(purchasedProposal());
      prisma.purchaseProposalItem.count.mockResolvedValue(0);
      notificationsService.resolveByDedupeKey.mockRejectedValue(new Error('db'));

      await service.notifyIfFullyPurchased(300n, 'user-1');

      expect(notificationsService.emit).toHaveBeenCalledWith(
        'PURCHASE_PROPOSAL_PURCHASED',
        expect.anything(),
      );
    });
  });
});
