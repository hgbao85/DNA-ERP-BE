import { Logger, ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger as PinoLogger } from 'nestjs-pino';
import compression from 'compression';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { validationExceptionFactory } from './common/pipes/validation-exception.factory';
import { AppConfig } from './config/configuration';
import { RealtimeIoAdapter } from './realtime/realtime-io.adapter';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });

  app.useLogger(app.get(PinoLogger));
  const configService = app.get(ConfigService<AppConfig, true>);

  // Sau proxy/CDN (Render, Cloudflare...) phải khai số lớp để req.ip là IP THẬT của client - giới hạn mạng công ty và
  // IP ghi vào refresh token đều dựa vào đó. Đặt đúng số lớp (không dùng `true`): header X-Forwarded-For do client gửi lên có thể giả.
  const trustProxyHops = configService.get('trustProxyHops', { infer: true });
  if (trustProxyHops > 0) {
    app.set('trust proxy', trustProxyHops);
  }

  const corsOrigin = configService.get('cors.origin', { infer: true });
  app.use(helmet());
  // Nén trả về từ 1 KB (rà màn 23/12; brotli nếu trình duyệt nhận, không thì gzip): JSON danh sách còn 1/10 - 1/70 (Đồng bộ
  // Phôi - Hàn 1.270 KB -> 18 KB, danh sách SKU 614 KB -> 40 KB). Socket.IO không đi qua đây.
  app.use(compression({ threshold: 1024 }));
  const allowedOrigins: boolean | string[] =
    corsOrigin === '*' ? true : corsOrigin.split(',').map((origin) => origin.trim());
  // exposedHeaders: FE (khác origin) phải ĐỌC được `Retry-After` của ThrottlerGuard (429) để biết chờ bao lâu rồi tự thử lại
  // (26/11/2026) - mặc định trình duyệt giấu mọi header ngoài danh sách CORS-safelisted.
  // maxAge (rà màn 23/12): trình duyệt nhớ kết quả hỏi trước (OPTIONS) 2 giờ - mặc định chỉ 5 giây nên trên bản FE / BE khác
  // tên miền gần như mọi lần gọi kèm token phải thêm 1 chuyến OPTIONS. Chrome giới hạn tối đa 7.200 giây.
  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
    exposedHeaders: ['Retry-After'],
    maxAge: 7200,
  });
  // Socket.IO dùng cùng danh sách origin với REST - xem realtime-io.adapter.ts.
  const redisUrl = configService.get('realtime.redisUrl', { infer: true });
  app.useWebSocketAdapter(new RealtimeIoAdapter(app, allowedOrigins, redisUrl));

  const apiPrefix = configService.get('apiPrefix', { infer: true });
  app.setGlobalPrefix(apiPrefix);
  app.enableVersioning({ type: VersioningType.URI });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
      // Câu lỗi validate mặc định của class-validator là tiếng Anh - đổi sang tiếng Việt cho người dùng.
      exceptionFactory: validationExceptionFactory,
    }),
  );

  if (configService.get('env', { infer: true }) !== 'production') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('DNA ERP API')
      .setDescription('DNA ERP backend API documentation')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const swaggerDocument = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup(`${apiPrefix}/docs`, app, swaggerDocument);
  }

  app.enableShutdownHooks();

  const port = configService.get('port', { infer: true });
  await app.listen(port);
  Logger.log(`Application listening on port ${port} (prefix: /${apiPrefix})`, 'Bootstrap');
}

void bootstrap();
