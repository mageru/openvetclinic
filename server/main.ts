import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { Request, Response, NextFunction } from 'express';
import { fileURLToPath } from 'node:url';
import { AdminController } from './admin.js';
import { AuthController, AuthGuard } from './auth.js';
import { BoardingController } from './boarding.js';
import { CatalogController, EstimateController, ReconciliationController } from './billing.js';
import { PatientChartController } from './chart.js';
import { PaymentsController } from './payments.js';
import { RegistryController } from './registry.js';
import { ReminderSettingsController } from './reminder-settings.js';
import { RosterController } from './roster.js';
import { SchedulingController, listenForBoardChanges } from './scheduling.js';
import { VisitsController } from './visits.js';

@Module({
  controllers: [AuthController, AdminController, RegistryController, ReminderSettingsController, SchedulingController, RosterController, BoardingController, VisitsController,
    CatalogController, EstimateController, ReconciliationController, PatientChartController, PaymentsController],
  providers: [{ provide: APP_GUARD, useClass: AuthGuard }],
})
class AppModule {}

const app = await NestFactory.create<NestExpressApplication>(AppModule);
app.useBodyParser('json', { limit: '1mb' });
const prefix = 'api/v1';
app.setGlobalPrefix(prefix);
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.path.toLowerCase().startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        (req.get('sec-fetch-site') === 'cross-site' || !req.is('application/json'))) {
      res.status(415).json({ message: 'Use a same-origin JSON request.' });
      return;
    }
  }
  next();
});
app.useStaticAssets(fileURLToPath(new URL('../web/', import.meta.url)));
SwaggerModule.setup('api/docs', app, () => SwaggerModule.createDocument(app,
  new DocumentBuilder().setTitle('OpenVetClinic API').setVersion('1').build()));
await listenForBoardChanges();
await app.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? '127.0.0.1');
