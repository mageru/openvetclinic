import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json, type Request, type Response, type NextFunction } from 'express';
import { fileURLToPath } from 'node:url';
import { AdminController } from './admin.js';
import { AiScribeSettingsController, AiSoapDraftsController } from './ai-scribe.js';
import { AccountsReceivableController } from './ar.js';
import { AttachmentsController } from './attachments.js';
import { estimateLinkPath, messagePath } from './appointment-message-links.js';
import { AppointmentMessagesController } from './appointment-messages.js';
import { AuditController } from './audit.js';
import { AuthController, AuthGuard, checkSession, hashToken, readSessionToken } from './auth.js';
import { OidcController } from './oidc.js';
import { BackupsController, recoveryHoldActive } from './backups.js';
import { BoardingController } from './boarding.js';
import { CatalogController, ClientEstimateController, EstimateController, ReconciliationController } from './billing.js';
import { PatientChartController } from './chart.js';
import { ClinicSettingsController } from './clinic-settings.js';
import { ClinicalAlertsController } from './clinical-alerts.js';
import { ClientDischargeController, ClinicalDocumentsController, DocumentTemplatesController } from './clinical-documents.js';
import { ClinicalExportController, SharedRecordController } from './clinical-export.js';
import { ClinicalOrdersController } from './clinical-orders.js';
import { ClinicalTasksController } from './clinical-tasks.js';
import { ClinicImportController } from './clinic-import.js';
import { ImagingController, PacsSettingsController, PatientImagingController } from './imaging.js';
import { CommunicationsController } from './communications.js';
import { ControlledDrugsController } from './controlled-drugs.js';
import { DentalAnesthesiaController } from './dental-anesthesia.js';
import { GroomingController } from './grooming.js';
import { ComplianceController } from './compliance.js';
import { OnboardingController } from './onboarding.js';
import { InventoryController } from './inventory.js';
import { IntegrationsController } from './integrations.js';
import { InsuranceClaimsController, InsurancePoliciesController } from './insurance.js';
import { PurchasingController } from './purchasing.js';
import { InpatientController } from './inpatient.js';
import { IntakeFormsController, intakePath } from './intake-forms.js';
import { LabsController } from './labs.js';
import { MarketingController, marketingUnsubscribePath } from './marketing.js';
import { PaymentsController } from './payments.js';
import { PortalAppointmentsController } from './portal-appointments.js';
import { StaffPortalMessagesController } from './portal-messages.js';
import { PortalController } from './portal.js';
import { OnlineBookingController } from './online-booking.js';
import { RefillsController } from './refills.js';
import { PrescriptionsController } from './prescriptions.js';
import { PublicApiController } from './public-api.js';
import { recallPostcardRoute, RecallRulesController, RecallsController } from './recalls.js';
import { RegistryController } from './registry.js';
import { ReminderSettingsController } from './reminder-settings.js';
import { ReportsController } from './reports.js';
import { RosterController } from './roster.js';
import { CoverageRulesController } from './coverage-rules.js';
import { MyRosterController, OnCallRotaController } from './on-call-rota.js';
import { StaffRotationsController } from './staff-rotations.js';
import { PortalStripeController, StripePublicController, TextToPayController } from './stripe-payments.js';
import { SchedulingController, listenForBoardChanges } from './scheduling.js';
import { SmsInboxController } from './sms-inbox.js';
import { SearchController } from './search.js';
import { SpeciesController } from './species.js';
import { ShiftSwapsController, StaffCredentialsController, TimeClockController, TimeOffRequestsController } from './staff-workforce.js';
import { SurveysController, surveyPath } from './surveys.js';
import { VaccinesController } from './vaccines.js';
import { VisitActionsController } from './visit-actions.js';
import { VisitsController } from './visits.js';
import { AttendanceController } from './attendance.js';
import { TriageController } from './triage.js';
import { WaitlistController } from './waitlist.js';
import { WellnessEnrollmentsController, WellnessPlansController } from './wellness.js';
import { processDueWebhookDeliveries, reportDeliveryError } from './webhooks.js';

@Module({
  controllers: [AuthController, OidcController, AdminController, AppointmentMessagesController, RegistryController, ReminderSettingsController, SchedulingController, RosterController, BoardingController, VisitsController,
    AuditController, CatalogController, ClientEstimateController, EstimateController, ReconciliationController, ClinicalOrdersController, PatientChartController, PaymentsController, ReportsController, AccountsReceivableController,
    VaccinesController, RecallRulesController, RecallsController, InventoryController, PurchasingController, DocumentTemplatesController, ClinicalDocumentsController,
    ClientDischargeController, ClinicalTasksController, ClinicalExportController, SharedRecordController, PrescriptionsController, ControlledDrugsController,
    InpatientController, LabsController, AttachmentsController, DentalAnesthesiaController, SearchController, AttendanceController, TriageController, WaitlistController,
    StaffCredentialsController, TimeOffRequestsController, ShiftSwapsController, TimeClockController, ClinicSettingsController,
    CoverageRulesController, MyRosterController, OnCallRotaController, StaffRotationsController,
    CommunicationsController, IntakeFormsController, ClinicImportController, SmsInboxController, SurveysController, MarketingController,
    SpeciesController, GroomingController, ComplianceController, OnboardingController, BackupsController,
    PortalController, PortalAppointmentsController, StaffPortalMessagesController, RefillsController, OnlineBookingController,
    InsuranceClaimsController, InsurancePoliciesController, WellnessEnrollmentsController, WellnessPlansController,
    IntegrationsController, AiScribeSettingsController, AiSoapDraftsController, PublicApiController, VisitActionsController, ClinicalAlertsController,
    PortalStripeController, StripePublicController, TextToPayController,
    PacsSettingsController, ImagingController, PatientImagingController],
  providers: [{ provide: APP_GUARD, useClass: AuthGuard }],
})
class AppModule {}

const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
// Staff with clinical.write may post larger bodies for DICOM uploads; everyone else keeps the global limit.
const dicomUpload = json({ limit: '44mb' });
app.use('/api/v1/patients/:patientId/attachments', (req: Request, res: Response, next: NextFunction) => {
  const token = req.method === 'POST' ? readSessionToken(req) : null;
  if (!token) { next(); return; }
  void checkSession(hashToken(token), false).then(
    ({ user }) => user.permissions.includes('clinical.write') ? dicomUpload(req, res, next) : next(), () => next());
});
app.useBodyParser('json', { limit: '6mb' });
app.useBodyParser('urlencoded', { limit: '128kb', extended: false });
const prefix = 'api/v1';
app.setGlobalPrefix(prefix);
app.use(async (req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.path.toLowerCase().startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
    const safeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const crossSite = req.get('sec-fetch-site') === 'cross-site';
    const stripeWebhook = req.method === 'POST' && req.path.toLowerCase().replace(/\/$/, '') === '/api/v1/webhooks/stripe';
    const publicPath = req.path.startsWith(messagePath + '/') ? req.path.slice(messagePath.length + 1) : '';
    const provider = /^twilio\/(?:inbound|status\/[A-Za-z0-9-]+)$/.test(publicPath);
    const messageForm = /^(?:manage|unsubscribe)\/[A-Za-z0-9_.-]+$/.test(publicPath);
    const intakeForm = req.path.startsWith(intakePath + '/') && /^[A-Za-z0-9_.-]+$/.test(req.path.slice(intakePath.length + 1));
    const estimateForm = req.path.startsWith(estimateLinkPath + '/') &&
      /^[a-f0-9-]{36}\.[0-9]{10}\.[A-Za-z0-9_-]{43}\/decision$/.test(req.path.slice(estimateLinkPath.length + 1));
    const feedbackForm = [surveyPath, marketingUnsubscribePath].some(path =>
      req.path.startsWith(path + '/') && /^[a-f0-9-]{36}\.[0-9]{10}\.[A-Za-z0-9_-]{43}$/.test(req.path.slice(path.length + 1)));
    const accepted = provider || (messageForm && !crossSite)
      ? req.is('application/x-www-form-urlencoded')
      : stripeWebhook || req.path.toLowerCase().startsWith('/api/v1/public/') ? req.is('application/json')
        : !publicPath && !crossSite && (req.is('application/json') || ((intakeForm || feedbackForm || estimateForm) && req.is('application/x-www-form-urlencoded')));
    if (!safeMethod && !accepted) {
      res.status(415).json({ message: 'Use a same-origin JSON request.' });
      return;
    }
    const exportsPostcards = req.method === 'GET' && req.path.toLowerCase().replace(/\/$/, '') === '/' + prefix + '/' + recallPostcardRoute;
    if (exportsPostcards || (!safeMethod && !/^\/api\/v1\/auth\/(login|logout|mfa\/verify)\/?$/i.test(req.path))) {
      try {
        if (await recoveryHoldActive()) {
          res.status(503).json({ message: 'Recovery hold is active. Reconcile delivery and payments before reopening the clinic.' });
          return;
        }
      } catch (error) { next(error); return; }
    }
  }
  next();
});
app.useStaticAssets(fileURLToPath(new URL('../web/', import.meta.url)));
SwaggerModule.setup('api/docs', app, () => SwaggerModule.createDocument(app,
  new DocumentBuilder().setTitle('OpenVetClinic API').setVersion('1').build()));
await listenForBoardChanges();
await app.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? '127.0.0.1');
setInterval(() => void recoveryHoldActive().then(held => held ? 0 : processDueWebhookDeliveries()).catch(reportDeliveryError), 1_000).unref();
