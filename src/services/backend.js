/**
 * Composition root: creates every service once and wires them together.
 *
 * Order: database -> logging/readiness -> backups -> GST provider -> workspace service ->
 * mailer -> accounts (auth) -> payment gateways -> ledger, reminders, recurring invoices ->
 * page data -> API controllers and routes. The resulting object (app + services + close())
 * is used by src/app.js, the tests and the preview launcher.
 */

import { createApiControllers } from '../controllers/api/index.js';
import { registerApiRoutes } from '../routes/api.js';
import { createWorkspaceService } from './workspace-service.js';
import { createErrorReporter, createRequestDiagnostics } from '../middleware/errors.js';
import { createApiErrorHandler } from '../middleware/api-errors.js';
export { HttpError } from '../middleware/errors.js';
import express from 'express';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createAuth } from './auth/auth.js';
import { createWorkspacePageData } from './pages/workspace-data.js';
import { createMailer } from './integrations/email/mailer.js';
import { createPaymentGateways } from './integrations/payments/payment-gateways.js';
import { renderInvoiceAttachment } from './documents/invoice-pdf.js';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { initDb } from '../config/database.js';
import { configureTrustedProxy } from '../config/trusted-proxy.js';
import { organizationSchema, paymentSchema, validGstin } from './validation/validation.js';
import { billingProfileFor } from '../../shared/billing-presets.js';
import { createSubscriptions } from './billing/subscriptions.js';
import { createGstIntegration } from './integrations/gst/gst-config.js';
import { createDatabaseBackupService, parseDatabaseBackupConfig } from './operations/database-backup.js';
import { createBackupManager } from './operations/backup-scheduler.js';
import { assertDatabaseRecoveryReviewed } from './operations/recovery.js';
import { createLogger } from './operations/logger.js';
import { createReadiness } from './operations/readiness.js';
import { createAutomationRunner } from './operations/automation-runner.js';
import { createCustomerLedger } from './ledger/customer-ledger.js';
import { createPaymentReminders } from './integrations/email/payment-reminders.js';
import { createRecurringInvoices } from './recurring/recurring-invoices.js';
import { migrateStoredImages } from '../models/image-store.js';
import { applyBrandLogos, migrateFormatsToTeal, seedDefaultFormat } from '../models/workspace-seed.js';
import { createAiAssistant } from './integrations/ai/openai.js';
import { createIntegrationSettings } from './integrations/integration-settings.js';

/**
 * Builds the API application: returns the Express app with the services on app.locals.services
 * and startup work on app.locals.initialize(). createBackend() below wraps it for callers.
 */
export async function createApp(options = {}) {
  const environment = options.environment ?? process.env;
  const db =
    options.db ??
    (await initDb({
      environment,
    }));
  try {
    return await initializeApplication(options, environment, db);
  } catch (error) {
    // The caller retains ownership of a supplied database context. A connection
    // opened here must be released even when recovery or configuration rejects startup.
    if (!options.db) await db.close().catch(() => {});
    throw error;
  }
}

async function initializeApplication(options, environment, db) {
  await assertDatabaseRecoveryReviewed(db);
  const app = express();
  configureTrustedProxy(app, environment);
  app.disable('x-powered-by');
  const logger = options.logger ?? createLogger();
  const readiness = createReadiness({ db, logger, timeoutMs: options.readinessTimeoutMs });
  const requestDiagnostics = createRequestDiagnostics(logger, readiness);
  const reportError = createErrorReporter(logger);
  app.locals.requestDiagnostics = requestDiagnostics;
  app.locals.reportError = reportError;
  app.use(requestDiagnostics);
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const backupConfig = parseDatabaseBackupConfig(environment, undefined);
  for (const root of ['public', 'shared', 'src', 'views', 'scripts'].map((name) => resolve(name))) {
    const child = relative(resolve(root), backupConfig.directory);
    if (!child || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)))
      throw new Error('Database backups require a private directory outside application and public assets.');
  }
  const backupStorage = createDatabaseBackupService({
    database: db,
    directory: backupConfig.directory,
    retention: backupConfig.retention,
    now,
  });
  const backups = createBackupManager({
    service: backupStorage,
    ...backupConfig,
    now,
    logger,
  });
  const { portal, sandboxGst, gstProvider, gstStatus, lookupUrl, apiKey } = createGstIntegration({
    environment,
    fetcher,
    now,
    lookupUrl: options.gstLookupUrl,
    apiKey: options.gstApiKey,
  });
  let mailer, online;
  const integrationSettings = createIntegrationSettings({
    db,
    environment,
    production: environment.NODE_ENV === 'production',
  });
  const workspace = createWorkspaceService({
    db,
    now,
    get mailer() {
      return mailer;
    },
    get online() {
      return online;
    },
  });
  const {
    getOrganization,
    getDocument,
    activePaidPaise,
    paymentDetails,
    recordPayment,
    assertPrefixesAvailable,
  } = workspace;
  // Approving a new-business access request creates that business (independent, own keys and email)
  // with unique document prefixes taken from its name, e.g. "Verma Traders" -> VERI / VERQ.
  async function createRequestedBusiness(user) {
    const request = user.access_request ?? {};
    const name = user.company.trim().slice(0, 120);
    const gstin = validGstin(request.gstin ?? '') ? request.gstin : '';
    const used = new Set();
    for (const org of await db.models.organizations.list())
      used.add(org.invoicePrefix).add(org.quotationPrefix);
    const letters = `${name.toUpperCase().replace(/[^A-Z0-9]/g, '')}XXX`.slice(0, 3);
    const free = (stem) => !used.has(`${stem}I`) && !used.has(`${stem}Q`);
    let stem = [
      letters,
      ...[...'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => letters.slice(0, 2) + c),
    ].find(free);
    while (!stem) {
      const candidate = randomBytes(4).toString('hex').toUpperCase().slice(0, 3);
      if (free(candidate)) stem = candidate;
    }
    const input = organizationSchema.parse({
      name,
      legalName: name,
      businessType: 'independent',
      paymentGateway: 'none',
      gstin,
      email: user.email,
      phone: (request.phone ?? '').slice(0, 30),
      address: '',
      stateCode: gstin.slice(0, 2),
      accentColor: '#0e4d64',
      logoUrl: '',
      invoicePrefix: `${stem}I`,
      quotationPrefix: `${stem}Q`,
      bankName: '',
      accountName: '',
      accountNumber: '',
      ifsc: '',
      terms: '',
      signature: '',
      template: 'modern',
    });
    await assertPrefixesAvailable(input);
    const base = { ...input, id: randomUUID(), createdForUserId: user.id };
    const profile = billingProfileFor(base);
    const organization = {
      ...base,
      billingProfile: profile,
      enableProductSelection: profile === 'ecosystem',
    };
    await db.models.organizations.insert(organization);
    await seedDefaultFormat(db, organization, now().toISOString());
    return organization;
  }
  mailer = createMailer(db, {
    env: environment,
    fetch: options.emailFetch,
    smtpSend: options.smtpSend,
    integrationSettings: integrationSettings.values,
    now,
    renderInvoiceAttachment,
    getOrganization,
    resolveInvoicePaymentUrl: async (queued) => {
      const current = await getDocument(queued.id);
      if (current.status === 'cancelled' || current.status === 'draft')
        throw new Error('The document is no longer issued for payment.');
      if (
        current.finalizedAt ||
        Math.round(current.totals.total * 100) === (await activePaidPaise(current.id))
      )
        return {
          document: current,
        };
      const result = await online.createPaymentLink(current.id);
      const paymentUrl = result.links.find((link) => ['created', 'partially_paid'].includes(link.state))?.url;
      if (!paymentUrl) throw new Error('No verified payment link is available yet.');
      return {
        document: await getDocument(current.id),
        paymentUrl,
      };
    },
  });
  const auth =
    options.auth === false
      ? null
      : createAuth(db, {
          environment,
          logger,
          now: () => now().getTime(),
          createRequestedBusiness,
          sendLoginAlert: ({ to, name, device, at }) =>
            mailer.enqueueLoginAlert({
              to,
              name,
              device,
              at,
              resetUrl: environment.PUBLIC_APP_URL
                ? `${new URL(environment.PUBLIC_APP_URL).origin}/forgot-password`
                : '',
              eventKey: `login-alert:${randomUUID()}`,
            }),
          sendAccountApproved: ({ to, name, password, plan }) =>
            mailer.enqueueAccountApproved({
              to,
              name,
              password,
              plan,
              loginUrl: environment.PUBLIC_APP_URL
                ? `${new URL(environment.PUBLIC_APP_URL).origin}/login`
                : '',
              eventKey: `account-approved:${randomUUID()}`,
            }),
          ...(options.auth || {}),
          ...((await mailer.status()).configured && environment.PUBLIC_APP_URL
            ? {
                sendPasswordReset: async ({ to, name, token }) => {
                  const resetUrl = `${new URL(environment.PUBLIC_APP_URL).origin}/reset-password?token=${encodeURIComponent(token)}`;
                  await mailer.enqueuePasswordReset({
                    to,
                    name,
                    resetUrl,
                    eventKey: `password-reset:${createHash('sha256').update(token).digest('hex')}`,
                  });
                },
              }
            : {}),
        });
  online = createPaymentGateways({
    db,
    env: environment,
    integrationSettings: integrationSettings.values,
    fetch: options.paymentFetch,
    now,
    getDocument,
    getOrganization,
    listOrganizations: async () => await db.models.organizations.list(),
    recordVerifiedPayment: async (input) =>
      (
        await recordPayment(
          input.documentId,
          paymentSchema.parse({
            ...input,
            method: 'other',
            finalizeWhenPaid: true,
          }),
          { providerPaidAt: input.providerPaidAt },
        )
      ).payment,
    notifyPayment: async (notification) => {
      await mailer.enqueuePayment(notification.document, {
        eventKey: notification.key,
        outcome:
          notification.event === 'payment_failed'
            ? 'failed'
            : notification.document.finalizedAt
              ? 'paid'
              : 'received',
        amount: notification.payment?.amount,
        paidOn: notification.payment?.paidOn,
        reference: notification.payment?.reference,
        paymentUrl: notification.paymentUrl,
        automatic: true,
      });
    },
  });
  const subscriptions = createSubscriptions({
    db,
    env: environment,
    fetch: options.paymentFetch,
    now: () => now().getTime(),
    logger,
  });
  const ledger = createCustomerLedger({ db, now, auth: Boolean(auth) });
  const reminders = createPaymentReminders({ db, mailer, now, logger });
  const recurringInvoices = createRecurringInvoices({ db, now, workspace, logger });
  const automations = createAutomationRunner({ recurringInvoices, reminders, logger });
  app.locals.services = {
    auth,
    subscriptions,
    mailer,
    online,
    db,
    backups,
    backupStorage,
    logger,
    readiness,
    ledger,
    reminders,
    recurringInvoices,
    automations,
  };
  app.locals.initialize = async () => {
    await db.models.email.compactSent();
    await migrateStoredImages(db);
    await migrateFormatsToTeal(db);
    await applyBrandLogos(db);
    const owner = await auth?.initializeOwner();
    await backups.initialize();
    readiness.markReady();
    return owner ?? null;
  };
  const ai = createAiAssistant({
    db,
    environment,
    production: environment.NODE_ENV === 'production',
    fetcher: options.aiFetch,
  });
  const pageData = createWorkspacePageData({
    ai,
    integrationSettings,
    db,
    auth,
    online,
    mailer,
    backups,
    backupStorage,
    gstStatus,
    now,
    logger,
    ledger,
    reminders,
    recurringInvoices,
  });
  app.locals.workspaceData = pageData.load;
  app.locals.documentExport = pageData.exportDocuments;
  app.locals.gstr1Export = pageData.exportGstr1;
  app.locals.expenseExport = pageData.exportExpenses;
  app.locals.financeExport = pageData.exportFinance;
  app.locals.ledgerExport = (user, organizationId, route) =>
    route.id
      ? ledger.exportStatement(user, organizationId, route.id, route.query)
      : ledger.exportCustomers(user, organizationId, route.query);
  app.locals.getDocument = getDocument;
  app.locals.paymentDetails = paymentDetails;
  const errorHandler = createApiErrorHandler(reportError);
  app.locals.errorHandler = errorHandler;
  const controllerContext = {
    ai,
    integrationSettings,
    environment,
    db,
    auth,
    mailer,
    online,
    portal,
    now,
    readiness,
    ledger,
    reminders,
    recurringInvoices,
    backupConfig,
    backupStorage,
    backups,
    gstProvider,
    sandboxGst,
    gstStatus,
    lookupUrl,
    apiKey,
    fetcher,
    // Controllers destructure the workspace helpers they need (getDocument, saveDocument, ...).
    ...workspace,
  };
  const controllers = createApiControllers(controllerContext);
  registerApiRoutes(app, {
    controllers,
    auth,
    subscriptions,
    now,
    online,
    db,
    environment,
    errorHandler,
  });
  return app;
}

/** The HTTP entry point adds EJS page routes after this API application. */
export async function createBackend(options = {}) {
  const app = await createApp(options);
  const services = app.locals.services;
  let closing;
  return {
    app,
    ...services,
    initialize: app.locals.initialize,
    beginShutdown: () => services.readiness.beginDrain(),
    close() {
      if (closing) return closing;
      services.readiness.beginDrain();
      closing = (async () => {
        const workers = await Promise.allSettled([
          services.automations.stop(),
          services.mailer.stop?.(),
          services.backups.stop(),
        ]);
        for (const result of workers)
          if (result.status === 'rejected')
            services.logger.error('shutdown_failed', { error: result.reason });
        try {
          if (!options.db) await services.db.close();
        } finally {
          services.readiness.markStopped();
        }
      })();
      return closing;
    },
  };
}
