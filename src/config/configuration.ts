export interface AppConfig {
  env: string;
  port: number;
  apiPrefix: string;
  database: {
    url: string;
  };
  jwt: {
    accessSecret: string;
    accessExpiresIn: string;
    refreshExpiresIn: string;
  };
  cors: {
    origin: string;
  };
  throttle: {
    ttl: number;
    limit: number;
    /** Trần chung theo IP (cả nhà máy chung 1 IP) - B3 17/11. Bộ đếm `limit` ở trên giờ đếm theo người. */
    ipLimit: number;
  };
  logLevel: string;
  /** Bật header `Server-Timing` (đo total/db/solver mỗi request). Mặc định bật. */
  serverTiming: {
    enabled: boolean;
  };
  /**
   * Số lớp proxy/CDN đứng TRƯỚC app (Render = 1, thêm Cloudflare = 2...). 0 = không tin header X-Forwarded-For (chạy local). Cần đúng
   * để BE thấy IP THẬT của client (giới hạn mạng công ty đọc IP này) - sai thì thấy IP của proxy, hoặc bị giả mạo header.
   */
  trustProxyHops: number;
  /** Bỏ trống = 1 instance (adapter bộ nhớ). Có giá trị = Redis adapter để nhiều instance cùng phát event. */
  realtime: {
    redisUrl: string;
  };
  solver: {
    /** Trần cho CẢ 1 lần gọi solver (giây): chờ hàng đợi + chạy trong worker. */
    timeoutSeconds: number;
    /** (30/11/2026) Số lượt tính tối đa được CHỜ trong hàng đợi (không kể lượt đang chạy) - đủ thì từ chối lượt
     *  KHSX bấm mới, tránh xếp hàng vô hạn trên máy chủ yếu (Render free 512 MB). */
    maxQueued: number;
    /** HiGHS WASM trong worker thread - xem solver-ts/solver-worker-host.ts. */
    ts: {
      /** số worker thread chạy song song (1 = đúng "1 lượt giải tại 1 thời điểm") */
      workers: number;
      /** trần heap V8 mỗi worker (MB), 0 = mặc định Node */
      heapMb: number;
      /** trần RSS toàn tiến trình (MB) khi đang giải, 0 = tắt */
      maxRssMb: number;
    };
  };
  cloudinary: {
    cloudName: string;
    apiKey: string;
    apiSecret: string;
  };
}

export default (): AppConfig => ({
  env: process.env.NODE_ENV ?? 'development',
  port: parseInt(process.env.PORT ?? '3000', 10),
  apiPrefix: process.env.API_PREFIX ?? 'api',
  database: {
    url: process.env.DATABASE_URL ?? '',
  },
  jwt: {
    accessSecret: process.env.JWT_ACCESS_SECRET ?? '',
    accessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN ?? '15m',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN ?? '7d',
  },
  cors: {
    origin: process.env.CORS_ORIGIN ?? '*',
  },
  throttle: {
    ttl: parseInt(process.env.THROTTLE_TTL ?? '60', 10),
    limit: parseInt(process.env.THROTTLE_LIMIT ?? '100', 10),
    ipLimit: parseInt(process.env.THROTTLE_IP_LIMIT ?? '3000', 10),
  },
  logLevel: process.env.LOG_LEVEL ?? 'info',
  serverTiming: {
    enabled: (process.env.SERVER_TIMING_ENABLED ?? 'true').toLowerCase() !== 'false',
  },
  trustProxyHops: parseInt(process.env.TRUST_PROXY_HOPS ?? '0', 10),
  realtime: {
    redisUrl: process.env.REDIS_URL ?? '',
  },
  solver: {
    timeoutSeconds: parseInt(process.env.SOLVER_TIMEOUT_SECONDS ?? '300', 10),
    maxQueued: parseInt(process.env.SOLVER_MAX_QUEUED ?? '3', 10),
    ts: {
      workers: parseInt(process.env.SOLVER_TS_WORKERS ?? '1', 10),
      heapMb: parseInt(process.env.SOLVER_TS_HEAP_MB ?? '0', 10),
      maxRssMb: parseInt(process.env.SOLVER_TS_MAX_RSS_MB ?? '0', 10),
    },
  },
  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME ?? '',
    apiKey: process.env.CLOUDINARY_API_KEY ?? '',
    apiSecret: process.env.CLOUDINARY_API_SECRET ?? '',
  },
});
