/**
 * Page controller for all server-rendered screens (login pages and /workspace/...).
 *
 * For a workspace URL it: checks the session, parses the route
 * (/workspace/<businessId>/<view>/<action>/<id>), enforces admin-only pages, loads the
 * page data (src/services/pages/workspace-data.js), picks the EJS view and its
 * stylesheets, and renders views/layouts/workspace.ejs. CSV downloads are streamed here too.
 */

import { helpers } from './view-helpers.js';
import { readWorkspaceRoute, safeWorkspaceReturn } from '../../../public/js/core/workspace-route.js';
import { paymentRequired } from '../../services/billing/subscriptions.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Browser tab / page heading for each workspace view.
const titles = {
  overview: 'Overview',
  finance: 'Finance dashboard',
  invoices: 'Invoices',
  quotations: 'Quotations',
  proformas: 'Proforma invoices',
  shipping: 'Delivery challans',
  customers: 'Contacts',
  ledger: 'Customer ledger',
  gst_returns: 'GST returns (GSTR-1)',
  expenses: 'Expenses',
  credit_notes: 'Credit & debit notes',
  e_invoice: 'E-invoice & e-way bill',
  reports: 'Reports',
  reminders: 'Payment reminders',
  recurring: 'Recurring invoices',
  organizations: 'Businesses',
  catalog: 'Products & services',
  stock: 'Stock',
  letterhead: 'Letterhead',
  formats: 'Document formats',
  business_products: 'Business products',
  team: 'Team access',
  sessions: 'My sessions',
  security: 'Security activity',
  integrations: 'Payments & email',
  backups: 'Database backups',
  business_settings: 'Business settings',
  dashboard_branding: 'Workspace branding',
  help: 'Workspace help',
};
// Views only administrators may open.
const adminViews = new Set([
  'team',
  'security',
  'backups',
  'business_settings',
  'dashboard_branding',
  'letterhead',
  'integrations',
]);
// Admin pages a Business owner login may open for its own business.
const ownerViews = new Set(['business_settings', 'letterhead', 'integrations', 'team']);
// Document screens share one ordered set; the order matches the former single documents.css cascade.
const documentStyles = [
  'documents/editor',
  'documents/paper',
  'documents/pages',
  'documents/pricing',
  'documents/payments',
  'documents/online-payments',
  'documents/messaging',
  'documents/forms',
];
/** Page-specific stylesheets, loaded after the global app.css and management.css. */
const pageStylesheets = {
  'documents/editor': documentStyles,
  'documents/preview': documentStyles,
  'documents/email': documentStyles,
  'payments/panel': documentStyles,
  'workspace/documents': ['document-list'],
  'ledger/index': ['receivables'],
  'gst/gstr1': ['receivables'],
  'expenses/index': ['receivables'],
  'credit-notes/index': ['receivables'],
  'credit-notes/print': ['receivables'],
  'einvoice/index': ['receivables'],
  'reports/index': ['receivables'],
  'stock/index': ['receivables'],
  'letterhead/index': ['receivables'],
  'finance/index': ['receivables'],
  'ledger/statement': ['receivables'],
  'reminders/index': ['receivables'],
  'recurring/index': ['recurring'],
  'team/index': ['security'],
  'security/sessions': ['security'],
  'security/activity': ['security'],
};
// Workspace sections that show documents, mapped to the stored document kind.
const documentKinds = {
  invoices: 'invoice',
  quotations: 'quotation',
  proformas: 'proforma',
  shipping: 'delivery_note',
};

/** Reads the last selected business from the vc_organization cookie (validated ID or undefined). */
function rememberedOrganization(req) {
  const value = (req.headers.cookie || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('vc_organization='));
  if (!value) return undefined;
  try {
    const id = decodeURIComponent(value.slice('vc_organization='.length));
    return /^[a-zA-Z0-9_-]{1,100}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

// A Finance login (staff with the 'accounts' access level) sees only the finance dashboard.
const financeOnly = (user) => user.role !== 'admin' && user.permission === 'accounts';

/** Where a signed-in login must go before the workspace: its own password first, then its yearly plan. */
function accountGate(user, time) {
  if (user.mustChangePassword) return '/change-password';
  if (paymentRequired(user, time)) return '/billing';
  return null;
}

/** Returns the Express handlers used by src/routes/pages.js: home, authentication, workspace, notFound, error. */
export function createPageController(backend) {
  const { app, auth, subscriptions, db } = backend;
  const sessionUser = (req) =>
    auth
      ? auth.getSessionUser(req)
      : { id: 'test-user', name: 'Test administrator', role: 'admin', status: 'active', organizationIds: [] };
  const renderError = (res, status, message, data) => {
    const errorData = {
      ...data,
      pageTitle:
        status === 403
          ? 'Access unavailable'
          : status === 404
            ? 'Page not found'
            : 'Unable to open this page',
      status,
      message,
      ...(status >= 500 && typeof res.locals.requestId === 'string'
        ? { requestId: res.locals.requestId }
        : {}),
    };
    return res.status(status).render(data?.organization ? 'layouts/workspace' : 'layouts/public', {
      data: errorData,
      helpers,
      bodyView: 'workspace/error',
    });
  };

  async function home(req, res) {
    const user = await sessionUser(req);
    if (!user)
      return res.render('layouts/public', {
        data: { pageTitle: 'Billing and accounts', home: true },
        helpers,
        bodyView: 'home/index',
      });
    const gate = accountGate(user, Date.now());
    if (gate) return res.redirect(gate);
    if (user.role === 'admin' && !auth?.twoStepSetupRequired(user)) return res.redirect('/admin');
    const data = await app.locals.workspaceData(user, undefined, { view: 'home' });
    const remembered = rememberedOrganization(req);
    const selected = data.organizations.find((org) => org.id === remembered) || data.organization;
    const start = financeOnly(user) ? 'finance' : 'overview';
    return res.redirect(`/workspace/${encodeURIComponent(selected.id)}/${start}`);
  }

  async function authentication(req, res) {
    const authView = req.path.slice(1);
    // Access requests are made with the form on the home page.
    if (authView === 'signup') return res.redirect('/#request');
    const user = await sessionUser(req);
    if (authView === 'change-password' && !user?.mustChangePassword)
      return res.redirect(user ? '/' : '/login');
    if (user && authView === 'login')
      return res.redirect(safeWorkspaceReturn(String(req.query.returnTo || '')) || '/');
    const data = {
      authView,
      pageTitle: {
        login: 'Welcome back',
        'forgot-password': 'Reset your password',
        'reset-password': 'Set a new password',
        'change-password': 'Choose your password',
      }[authView],
      returnTo: safeWorkspaceReturn(String(req.query.returnTo || '')) || '',
      token:
        typeof req.query.token === 'string' && /^[a-f0-9]{64}$/.test(req.query.token) ? req.query.token : '',
    };
    res.set('Cache-Control', 'no-store');
    return res.render('layouts/public', { data, helpers, bodyView: 'auth/index' });
  }

  async function workspace(req, res) {
    const user = await sessionUser(req);
    if (!user) return res.redirect(`/login?returnTo=${encodeURIComponent(req.originalUrl)}`);
    const gate = accountGate(user, Date.now());
    if (gate) return res.redirect(gate);
    const [path, search = ''] = req.originalUrl.split('?');
    const route = readWorkspaceRoute(path, search);
    if (!route || route.view === 'not_found')
      return renderError(res, 404, 'This workspace address is not available.');
    // Administrators who must use two-step login are sent to My sessions until it is on.
    if (auth?.twoStepSetupRequired(user) && route.view !== 'sessions' && route.organizationId)
      return res.redirect(`/workspace/${encodeURIComponent(route.organizationId)}/sessions`);
    if (
      user.role !== 'admin' &&
      !(user.permission === 'owner' && ownerViews.has(route.view)) &&
      (adminViews.has(route.view) ||
        // A Business owner may add a business of its own; editing others' details stays admin-only.
        (route.view === 'organizations' &&
          route.action &&
          !(user.permission === 'owner' && route.action === 'new')) ||
        (route.view === 'recurring' && route.action === 'new'))
    ) {
      return renderError(res, 403, 'Administrator access is required for this page.');
    }
    // Finance logins have their own dashboard: Group finance, document previews and My sessions.
    if (
      financeOnly(user) &&
      !['finance', 'sessions'].includes(route.view) &&
      !(documentKinds[route.view] && route.action === 'preview')
    )
      return res.redirect(`/workspace/${encodeURIComponent(route.organizationId)}/finance`);
    let data;
    try {
      if (route.view === 'finance' && ['xlsx', 'pdf', 'zip'].includes(req.query.download)) {
        const file = await app.locals.financeExport(user, route.organizationId, {
          ...route,
          query: req.query,
        });
        res.set('Cache-Control', 'no-store');
        res.attachment(file.filename);
        res.type(file.type);
        res.send(file.body);
        return;
      }
      if (
        ((documentKinds[route.view] && !route.action) ||
          ['ledger', 'gst_returns', 'expenses'].includes(route.view)) &&
        req.query.download === 'csv'
      ) {
        const exportFile =
          {
            ledger: app.locals.ledgerExport,
            gst_returns: app.locals.gstr1Export,
            expenses: app.locals.expenseExport,
          }[route.view] ?? app.locals.documentExport;
        const exported = await exportFile(user, route.organizationId, {
          ...route,
          query: req.query,
        });
        res.set('Cache-Control', 'no-store');
        res.attachment(exported.filename);
        res.type('text/csv; charset=utf-8');
        await pipeline(Readable.from(exported.lines), res);
        return;
      }
      data = await app.locals.workspaceData(user, route.organizationId, { ...route, query: req.query });
      if (['sessions', 'security'].includes(route.view) && !auth)
        return renderError(res, 403, 'Account security requires an authenticated workspace.', data);
      if (route.view === 'sessions') {
        data.securitySessions = await auth.sessionPage(req);
        data.twoStepSetupRequired = auth.twoStepSetupRequired(user);
      }
      if (route.view === 'security') data.securityAudit = await auth.listAudit(user, req.query);
    } catch (error) {
      if (res.headersSent || res.destroyed) {
        app.locals.reportError?.(error, req, 500);
        if (!res.destroyed) res.destroy();
        return;
      }
      const status = error.status >= 400 && error.status < 500 ? error.status : 500;
      app.locals.reportError?.(error, req, status);
      return renderError(
        res,
        status,
        status < 500 ? error.message : 'The workspace could not be loaded. Please retry.',
      );
    }
    Object.assign(data, { route: { ...route, entityId: route.id }, pageTitle: titles[route.view] });
    const returnTo = typeof req.query.returnTo === 'string' ? safeWorkspaceReturn(req.query.returnTo) : null;
    if (returnTo) data.returnTo = returnTo;
    let bodyView;
    if (documentKinds[route.view]) {
      if (route.id && !data.document)
        return renderError(res, 404, 'This document is unavailable in the selected business.', data);
      bodyView =
        {
          new: 'documents/editor',
          edit: 'documents/editor',
          preview: 'documents/preview',
          payments: 'payments/panel',
          email: 'documents/email',
          delete: 'workspace/delete-document',
        }[route.action] || 'workspace/documents';
    } else {
      bodyView = {
        // The group's businesses keep their dashboard; a customer's business gets its own.
        overview: data.organization?.createdForUserId ? 'workspace/business-overview' : 'workspace/overview',
        customers: 'contacts/index',
        ledger: route.id ? 'ledger/statement' : 'ledger/index',
        gst_returns: 'gst/gstr1',
        expenses: 'expenses/index',
        credit_notes: route.id ? 'credit-notes/print' : 'credit-notes/index',
        reports: 'reports/index',
        stock: 'stock/index',
        letterhead: 'letterhead/index',
        finance: 'finance/index',
        e_invoice: 'einvoice/index',
        reminders: 'reminders/index',
        recurring: 'recurring/index',
        organizations: 'organizations/index',
        business_settings: 'organizations/index',
        dashboard_branding: 'settings/branding',
        catalog: 'catalog/index',
        business_products: 'business-products/index',
        formats: 'formats/index',
        // A Business owner gets its own team page (its businesses only).
        team: !auth || user.role === 'admin' ? 'team/index' : 'team/owner',
        sessions: 'security/sessions',
        security: 'security/activity',
        backups: 'backups/index',
        integrations: 'integrations/index',
        help: 'workspace/help',
      }[route.view];
    }
    if (!bodyView) return renderError(res, 404, 'This page is not available.', data);
    res.set('Cache-Control', 'no-store');
    const stylesheets = (pageStylesheets[bodyView] || []).map((name) => `/css/${name}.css`);
    return res.render('layouts/workspace', { data, helpers, bodyView, stylesheets });
  }

  // A business the signed-in login can open, for the "Workspace" link of the admin and billing pages.
  const workspaceUrl = (user, organizations) => {
    const first = organizations.find((org) => user.role === 'admin' || user.organizationIds.includes(org.id));
    return first ? `/workspace/${encodeURIComponent(first.id)}/overview` : '';
  };
  const signedIn = async (req, res) => {
    const user = auth ? await sessionUser(req) : null;
    if (!auth) renderError(res, 403, 'Accounts are not enabled on this server.');
    else if (!user) res.redirect('/login');
    return auth ? user : null;
  };

  // The admin panel's pages, in side-menu order: /admin and /admin/<section>.
  const adminSections = {
    dashboard: 'Dashboard',
    requests: 'Access requests',
    logins: 'Logins and plans',
    businesses: 'Businesses',
    payments: 'Subscription payments',
  };
  // /admin: the separate admin panel (requests, logins and plans, businesses, subscription payments).
  async function admin(req, res, next) {
    try {
      const section = req.params.section ?? 'dashboard';
      if (!Object.hasOwn(adminSections, section))
        return renderError(res, 404, 'This admin page does not exist.');
      const user = await signedIn(req, res);
      if (!user) return;
      if (user.role !== 'admin')
        return renderError(res, 403, 'Administrator access is required for this page.');
      if (auth.twoStepSetupRequired(user)) return res.redirect('/');
      const [users, organizations, billing] = await Promise.all([
        auth.listUsers(),
        db.models.organizations.list(),
        subscriptions.overview(),
      ]);
      const time = Date.now();
      const names = Object.fromEntries(organizations.map((org) => [org.id, org.name]));
      const people = users.map(
        ({
          id,
          name,
          email,
          company,
          request,
          role,
          status,
          organizationIds,
          permission,
          plan,
          paidUntil,
          createdAt,
          lastLoginAt,
        }) => ({
          id,
          name,
          email,
          company,
          request,
          role,
          status,
          organizationIds,
          permission,
          plan,
          paidUntil,
          createdAt,
          lastLoginAt,
          businesses: organizationIds.map((orgId) => names[orgId]).filter(Boolean),
          paid: Date.parse(paidUntil ?? '') > time,
        }),
      );
      const customers = people.filter(
        (person) => person.status === 'active' && person.role !== 'admin' && person.plan === 'customer',
      );
      const data = {
        pageTitle: adminSections[section],
        section,
        sections: adminSections,
        user,
        workspaceUrl: workspaceUrl(user, organizations),
        // Workspace tools (Team access, backups...) open in the first business.
        adminBase: workspaceUrl(user, organizations).replace(/\/overview$/, ''),
        stats: {
          requests: people.filter((person) => person.status === 'pending').length,
          customers: customers.length,
          paid: customers.filter((person) => person.paid).length,
          // Paid customers whose year ends within 30 days: worth a reminder.
          ending: customers.filter(
            (person) => person.paid && Date.parse(person.paidUntil) < time + 30 * 86_400_000,
          ).length,
          businesses: organizations.length,
          collected: billing.collected,
        },
        people,
        organizations: organizations.map((org) => ({
          id: org.id,
          name: org.name,
          legalName: org.legalName,
          gstin: org.gstin,
          invoicePrefix: org.invoicePrefix,
          // Made for a customer when its access request was approved; the starting businesses are the group's.
          customer: Boolean(org.createdForUserId),
          owners: people
            .filter((person) => person.permission === 'owner' && person.organizationIds.includes(org.id))
            .map((person) => person.name),
          logins: people.filter(
            (person) => person.role === 'admin' || person.organizationIds.includes(org.id),
          ).length,
        })),
        payments: billing.payments,
        billingConfigured: billing.configured,
      };
      res.set('Cache-Control', 'no-store');
      return res.render('layouts/admin', { data, helpers, bodyView: `admin/${section}` });
    } catch (error) {
      next(error);
    }
  }

  // /billing: a customer login's yearly plan and payments.
  async function billing(req, res, next) {
    try {
      const user = await signedIn(req, res);
      if (!user) return;
      if (user.mustChangePassword) return res.redirect('/change-password');
      const organizations = await db.models.organizations.list();
      const data = {
        pageTitle: 'Plan & billing',
        site: 'console',
        user,
        billing: await subscriptions.status(user),
        payment: ['paid', 'pending'].includes(req.query.payment) ? req.query.payment : '',
      };
      // The workspace opens only once the plan is paid, so the link appears then.
      data.workspaceUrl = data.billing.paymentRequired ? '' : workspaceUrl(user, organizations);
      res.set('Cache-Control', 'no-store');
      return res.render('layouts/public', { data, helpers, bodyView: 'billing/index' });
    } catch (error) {
      next(error);
    }
  }

  // Razorpay sends the payer back here; the payment is confirmed with Razorpay before it counts.
  async function billingReturn(req, res) {
    try {
      const paid = await subscriptions.confirmReturn(req.query);
      return res.redirect(`/billing?payment=${paid ? 'paid' : 'pending'}`);
    } catch (error) {
      app.locals.reportError?.(error, req, 502);
      return res.redirect('/billing?payment=pending');
    }
  }

  // /legal: terms, privacy, refunds and contact (Razorpay asks for these on the selling website).
  async function legal(req, res) {
    const user = auth ? await sessionUser(req) : null;
    return res.render('layouts/public', {
      data: {
        pageTitle: 'Terms and policies',
        site: 'legal',
        user: user ? { name: user.name, role: user.role } : null,
        workspaceUrl: user ? '/' : '',
      },
      helpers,
      bodyView: 'legal/index',
    });
  }

  return {
    home,
    admin,
    billing,
    billingReturn,
    legal,
    authentication,
    workspace,
    notFound: (_req, res) => renderError(res, 404, 'Check the address or return to your workspace.'),
    error(error, req, res, _next) {
      if (res.headersSent) return _next(error);
      if (req.path.startsWith('/api/')) return app.locals.errorHandler(error, req, res, _next);
      app.locals.reportError?.(error, req, error.status || 500);
      return renderError(
        res,
        error.status || 500,
        error.status && error.status < 500
          ? error.message
          : 'The workspace could not complete this request. Please retry.',
      );
    },
  };
}
