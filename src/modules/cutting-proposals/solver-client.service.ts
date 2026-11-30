import {
  Injectable,
  Logger,
  Optional,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { performance } from 'node:perf_hooks';
import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../../common/interfaces/cls-store.interface';
import { AppConfig } from '../../config/configuration';
import { ExternalApiHttpError } from '../external/external-api.service';
import {
  SolverJobPriority,
  SolverWorkerCancelledError,
  SolverWorkerHost,
} from './solver-ts/solver-worker-host';
import { ProposeResponse } from './solver-ts/types';

/** Đệm trước khi hết thời gian chờ: bộ giải trả kết quả kịp, không bị ngắt giữa chừng. */
export const SOLVER_DEADLINE_MARGIN_MS = 2_000;

/**
 * Review IT 26/11 mục 2: gắn hạn chót tuyệt đối (`deadline_at_ms`) = lúc hết thời gian chờ − đệm. Lượt cây mua cuối của bộ giải chỉ
 * dùng phần còn lại tới hạn này (time_limit_seconds là cho TỪNG lần giải, 2 lượt có thể vượt thời gian chờ). Nơi gọi đã đặt hạn thì giữ.
 */
export function withDeadline(body: unknown, expiresAtMs: number): unknown {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return body;
  if ('deadline_at_ms' in body) return body;
  return { ...body, deadline_at_ms: expiresAtMs - SOLVER_DEADLINE_MARGIN_MS };
}

/**
 * Lớp gọi bộ giải "Đề xuất thanh sắt" - 1 hàm `propose(body, timeoutMs)`.
 *
 * HiGHS (WASM) là bộ giải DUY NHẤT của ERP (người dùng chốt 2026-10-23, changelog 2026-10-20 mục 9):
 * solver TypeScript chạy NGAY TRONG tiến trình BE, trên worker thread (solver-ts/solver-worker-host.ts)
 * nên lượt giải nặng không chặn event loop của API. Không còn đường gọi DNA-DEXUAT qua mạng.
 *
 * Lỗi được ép về ĐÚNG 2 kiểu mà CuttingProposalsService đã xử lý từ thời còn gọi DEXUAT
 * (saveFailure/extractErrorMessage, verifyExactStandaloneWaste catch -> null) nên service đó không phải
 * đổi: `propose()` trả `status: 'error'` (400 INVALID_INPUT / 500 SOLVER_ERROR) -> ExternalApiHttpError
 * (http_status, body); worker hết giờ/chết/tràn RAM -> ServiceUnavailableException.
 *
 * Hợp đồng dữ liệu (tên trường request/response) theo solver-ts/types.ts - nguồn gốc là
 * `api_de_xuat_propose` của DEXUAT, nay là hợp đồng riêng của BE.
 */
@Injectable()
export class SolverClientService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SolverClientService.name);
  private host: SolverWorkerHost | null = null;

  constructor(
    private readonly configService: ConfigService<AppConfig, true>,
    // Optional: chỉ để cộng số đo vào Server-Timing; thiếu (vd test dựng tay) thì bỏ qua.
    @Optional() private readonly cls?: ClsService<AppClsStore>,
  ) {}

  onModuleInit(): void {
    const ts = this.tsConfig();
    this.logger.log(
      `Solver HiGHS WASM trong worker thread: workers=${ts.workers}, heap=${ts.heapMb} MB, maxRss=${ts.maxRssMb || 'không giới hạn'} MB`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.host?.close();
    this.host = null;
  }

  private tsConfig(): { workers: number; heapMb: number; maxRssMb: number } {
    const ts = this.configService.get('solver.ts', { infer: true });
    return {
      workers: ts?.workers ?? 1,
      heapMb: ts?.heapMb ?? 0,
      maxRssMb: ts?.maxRssMb ?? 0,
    };
  }

  /** Tạo host worker (lazy, chỉ khi thật sự có lượt giải). Tách ra để spec thay bằng host giả. */
  protected createWorkerHost(): SolverWorkerHost {
    const ts = this.tsConfig();
    return new SolverWorkerHost({
      poolSize: ts.workers,
      maxOldGenerationSizeMb: ts.heapMb,
      maxRssMb: ts.maxRssMb,
    });
  }

  /**
   * (30/11/2026) Bộ giải đang bận lượt giải chính thức: lượt chỉ-đọc ('low') gọi lúc này sẽ phải chờ tới khi lượt đó xong (có khi vài
   * phút). Chưa có worker nào (chưa từng giải) = rảnh.
   */
  isBusyWithMainSolve(): boolean {
    return this.host?.isBusyWithNormal() ?? false;
  }

  /**
   * Gọi solver với body (xem solver-ts/types.ts `ProposeRequest`). `timeoutMs` là trần cho CẢ lần gọi,
   * gồm cả thời gian chờ hàng đợi worker + chạy. `priority: 'low'` cho lượt chỉ-đọc (xếp sau lượt giải chính thức - C3 16/11).
   */
  async propose<T>(
    body: unknown,
    timeoutMs: number,
    /** signal (30/11/2026): huỷ lượt giải - xem SolverWorkerHost.run. */
    opts: { priority?: SolverJobPriority; signal?: AbortSignal } = {},
  ): Promise<T> {
    const timing = this.cls?.isActive() ? this.cls.get('timing') : undefined;
    const measuredAt = performance.now();
    try {
      return await this.proposeInner<T>(body, timeoutMs, opts.priority ?? 'normal', opts.signal);
    } finally {
      // Đo cả khi lỗi/hết giờ: thời gian chờ + chạy bộ giải vẫn là thời gian request đã tốn.
      if (timing) {
        timing.solverMs += performance.now() - measuredAt;
        timing.solverCount += 1;
      }
    }
  }

  private async proposeInner<T>(
    body: unknown,
    timeoutMs: number,
    priority: SolverJobPriority,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.host) this.host = this.createWorkerHost();
    const startedAt = Date.now();
    let res: ProposeResponse;
    try {
      res = await this.host.run(
        withDeadline(body, startedAt + timeoutMs),
        timeoutMs,
        priority,
        signal,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // (30/11/2026) KHSX tự huỷ: không phải lỗi máy chủ, giữ nguyên lỗi để nơi gọi nhận ra.
      if (e instanceof SolverWorkerCancelledError) {
        this.logger.warn(`Solver bị huỷ sau ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
        throw e;
      }
      this.logger.error(
        `Solver thất bại sau ${((Date.now() - startedAt) / 1000).toFixed(1)}s: ${msg}`,
      );
      throw new ServiceUnavailableException(msg);
    }
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (res.status === 'error') {
      // Cùng dạng Django trả cho 400/500 -> extractErrorMessage đọc body.message như cũ.
      const { http_status, ...djangoBody } = res;
      this.logger.warn(`Solver trả lỗi ${http_status} sau ${elapsed}s: ${res.message}`);
      throw new ExternalApiHttpError(http_status, djangoBody);
    }
    this.logger.log(`Solver xong sau ${elapsed}s (${res.purchase_plan.length} loại sắt)`);
    return res as unknown as T;
  }
}
