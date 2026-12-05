/** Browser tests (`npm run test:browser`): real sign-in, navigation, contacts/catalog, invoices, drafts and payments in Chromium. */

import { readFile } from 'node:fs/promises';
import { xlsx } from '../../src/services/exports/xlsx.js';
import {
  test,
  expect,
  signIn,
  api,
  catalogInput,
  customerInput,
  invoiceInput,
  seedDirectory,
} from './fixtures.js';

const workspace = (app, suffix) => `${app.base}/workspace/${app.organizationId}/${suffix}`;

async function fillInvoice(page, app, customer) {
  await page.goto(workspace(app, 'invoices/new'));
  await page.locator('#doc-customer').selectOption(customer.id);
  await page.locator('[name="placeOfSupply"]').selectOption('09');
  await page.locator('[data-line="description"]').first().fill('Decimal boundary service');
  await page.locator('[data-line="quantity"]').first().fill('0.5');
  await page.locator('[data-line="rate"]').first().fill('20.15');
}

test('real login and mobile navigation open, trap focus and close with Escape', async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${app.base}/login`);
  await page.locator('[name="email"]').fill(app.credentials.email);
  await page.locator('[name="password"]').fill(app.credentials.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  // Administrators land on the admin panel and open a business from there.
  await expect(page).toHaveURL(`${app.base}/admin`);
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('dialog').getByRole('link', { name: 'Open workspace' }).click();
  await expect(page).toHaveURL(/\/workspace\/.+\/overview$/);
  const toggle = page.locator('[data-toggle-sidebar]');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const close = page.locator('[data-close-sidebar]');
  await expect(close).toBeVisible();
  await expect(close).toBeFocused();
  await close.press('Shift+Tab');
  await expect(page.locator('#workspace-navigation [data-logout]')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

test('contact and catalog saves, then logout, succeed when optional browser storage throws', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  await page.addInitScript(() => {
    Storage.prototype.setItem = function () {
      throw new DOMException('Unavailable test storage', 'QuotaExceededError');
    };
    Storage.prototype.removeItem = function () {
      throw new DOMException('Unavailable test storage', 'SecurityError');
    };
  });
  await page.goto(workspace(app, 'customers/new'));
  await page.locator('#contact-form [name="name"]').fill('Storage-safe contact');
  await page.locator('#contact-form [name="email"]').fill('storage@example.test');
  await page.locator('#contact-form [name="stateCode"]').selectOption('09');
  await page.locator('#contact-form button[type="submit"]').click();
  await expect(page).toHaveURL(workspace(app, 'customers'));
  expect(await app.backend.db.collection('customers').countDocuments({ name: 'Storage-safe contact' })).toBe(
    1,
  );

  await page.goto(workspace(app, 'catalog/new'));
  await page.locator('#catalog-form [name="name"]').fill('Storage-safe catalog item');
  await page.locator('#catalog-form [name="rate"]').fill('20');
  await page.locator('#catalog-form [name="gstRate"]').selectOption('0');
  await page.locator('#catalog-form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/catalog(?:\?.*)?$/);
  expect(
    await app.backend.db.collection('catalog').countDocuments({ name: 'Storage-safe catalog item' }),
  ).toBe(1);
  await page.locator('[data-logout]').click();
  await expect(page).toHaveURL(`${app.base}/login`);
  expect((await page.request.get(`${app.base}/api/organizations`)).status()).toBe(401);
});

test('password reset redirects and accepts the new password despite blocked toast storage', async ({
  page,
  app,
}) => {
  await page.addInitScript(() => {
    Storage.prototype.setItem = function () {
      throw new DOMException('Unavailable test storage', 'QuotaExceededError');
    };
  });
  await page.goto(`${app.base}/forgot-password`);
  await page.locator('[name="email"]').fill(app.credentials.email);
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect.poll(() => app.resetMessages.length).toBe(1);
  await page.goto(`${app.base}/reset-password?token=${app.resetMessages[0].token}`);
  const password = 'ReplacementBrowserTestPassword2026!';
  await page.locator('[name="password"]').fill(password);
  await page.locator('[name="confirmPassword"]').fill(password);
  await page.getByRole('button', { name: 'Update password' }).click();
  await expect(page).toHaveURL(`${app.base}/login`);
  await page.locator('[name="email"]').fill(app.credentials.email);
  await page.locator('[name="password"]').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(`${app.base}/admin`);
});

test('new decimal invoice agrees across editor, MongoDB, preview and receipts, with a downloadable PDF', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  const customer = await api(page, app, '/customers', 'POST', customerInput(app.organizationId));
  await fillInvoice(page, app, customer);
  await page.locator('[name="status"]').selectOption('sent');
  await expect(page.locator('[data-total="total"]')).toHaveText('₹10.08');
  await page.locator('#doc-save-button').click();
  await expect(page).toHaveURL(/\/invoices\/preview\//);
  const id = page.url().split('/').at(-1);
  const saved = await app.backend.db.models.documents.findById(id);
  expect(saved.totals.total).toBe(10.08);
  expect(saved.totals.roundingPolicy).toBe('decimal-half-up-v1');
  await expect(page.locator('.doc-paper')).toContainText('10.08');
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download PDF', exact: true }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toMatch(/\.pdf$/i);
  const contents = await readFile(await download.path());
  expect(contents.subarray(0, 4).toString()).toBe('%PDF');
  expect(contents.length).toBeGreaterThan(1000);

  await page.goto(workspace(app, `invoices/payments/${id}`));
  await expect(page.locator('#payment-record-fields')).toBeEnabled();
  await page.locator('#payment-amount').fill('5.00');
  await page.locator('#payment-record-form [name="method"]').selectOption('bank_transfer');
  await page.locator('#payment-record-button').click();
  await expect(page.locator('[data-payment-total="received"]')).toHaveText('₹5.00');
  await expect(page.locator('[data-payment-total="remaining"]')).toHaveText('₹5.08');
  expect((await app.backend.db.models.documents.findById(id)).balanceDue).toBe(5.08);
});

test('stale tabs keep unsaved input and cannot overwrite a newer draft', async ({ page, context, app }) => {
  await signIn(page, app);
  const customer = await api(page, app, '/customers', 'POST', customerInput(app.organizationId));
  const invoice = await api(page, app, '/documents', 'POST', invoiceInput(app.organizationId, customer.id));
  const stale = await context.newPage();
  try {
    await page.goto(workspace(app, `invoices/edit/${invoice.id}`));
    await stale.goto(workspace(app, `invoices/edit/${invoice.id}`));
    await page.locator('[name="notes"]').fill('Saved from the first tab');
    await page.locator('#doc-save-button').click();
    await expect(page).toHaveURL(/\/preview\//);
    await stale.locator('[name="title"]').fill('Unsaved second-tab title');
    await stale.locator('#doc-save-button').click();
    await expect(stale.locator('#doc-save-conflict')).toBeVisible();
    await expect(stale.locator('[name="title"]')).toHaveValue('Unsaved second-tab title');
    const saved = await app.backend.db.models.documents.findById(invoice.id);
    expect(saved.notes).toBe('Saved from the first tab');
    expect(saved.title).toBe('Browser Invoice');
  } finally {
    await stale.close();
  }
});

test('legacy invoice amounts survive browser edits until a draft is financially changed', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  const customer = await api(page, app, '/customers', 'POST', customerInput(app.organizationId));
  const invoice = await api(
    page,
    app,
    '/documents',
    'POST',
    invoiceInput(app.organizationId, customer.id, {
      items: [{ description: 'Legacy fractional service', quantity: 0.5, rate: 20.15, hsn: '', gstRate: 0 }],
    }),
  );
  const legacyTotals = {
    subtotal: 10.07,
    discount: 0,
    taxable: 10.07,
    cgst: 0,
    sgst: 0,
    igst: 0,
    total: 10.07,
  };
  await app.backend.db.collection('documents').updateOne(
    { id: invoice.id },
    {
      $set: { totals: legacyTotals, balanceDue: 10.07 },
    },
  );
  await page.goto(workspace(app, `invoices/edit/${invoice.id}`));
  await page.locator('[name="notes"]').fill('Keep the existing agreed amount');
  await expect(page.locator('[data-line-amount]').first()).toHaveText('₹10.07');
  await expect(page.locator('[data-total="total"]')).toHaveText('₹10.07');
  await page.locator('#doc-save-button').click();
  await expect(page).toHaveURL(/\/invoices\/preview\//);
  const savedLegacy = await app.backend.db.models.documents.findById(invoice.id);
  expect(savedLegacy.notes).toBe('Keep the existing agreed amount');
  expect(savedLegacy.totals).toEqual(legacyTotals);

  await page.goto(workspace(app, `invoices/edit/${invoice.id}`));
  await page.locator('[data-line="quantity"]').first().fill('1.25');
  await page.locator('[data-line="rate"]').first().fill('8.06');
  await expect(page.locator('[data-line-amount]').first()).toHaveText('₹10.08');
  await expect(page.locator('[data-total="total"]')).toHaveText('₹10.08');
  await page.locator('#doc-save-button').click();
  await expect(page).toHaveURL(/\/invoices\/preview\//);
  const repriced = await app.backend.db.models.documents.findById(invoice.id);
  expect(repriced.totals.total).toBe(10.08);
  expect(repriced.totals.roundingPolicy).toBe('decimal-half-up-v1');
});

test('a lost successful save response retries the same invoice without duplicating records', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  const customer = await api(page, app, '/customers', 'POST', customerInput(app.organizationId));
  await fillInvoice(page, app, customer);
  let dropped = false;
  await page.route('**/api/documents', async (route) => {
    if (!dropped && route.request().method() === 'POST') {
      dropped = true;
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      await route.abort('failed');
    } else await route.continue();
  });
  await page.locator('#doc-save-button').click();
  await expect(page.locator('#doc-save-button')).toHaveText('Retry save');
  expect(
    await app.backend.db.collection('documents').countDocuments({ organizationId: app.organizationId }),
  ).toBe(1);
  await page.locator('#doc-save-button').click();
  await expect(page).toHaveURL(/\/invoices\/preview\//);
  expect(
    await app.backend.db.collection('documents').countDocuments({ organizationId: app.organizationId }),
  ).toBe(1);
  expect(
    await app.backend.db
      .collection('document_requests')
      .countDocuments({ organizationId: app.organizationId }),
  ).toBe(1);
});

test('directory pages, editor search and CSV export keep results complete and page payloads bounded', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  const { customers } = await seedDirectory(app);
  await page.goto(workspace(app, 'customers'));
  await expect(page.locator('[data-contact-row]')).toHaveCount(50);
  let data = await page.locator('#page-data').textContent();
  expect(JSON.parse(data).customers.length).toBe(50);
  await page.getByRole('navigation', { name: 'Contact pages' }).locator('[rel="next"]').click();
  await expect(page).toHaveURL(/page=2/);
  await expect(page.locator('[data-contact-row]')).toHaveCount(50);
  const search = page.locator('[data-directory-filters] [name="q"]');
  await search.fill('Customer 121');
  await search.press('Enter');
  await expect(page.locator('[data-contact-row]')).toHaveCount(1);
  await expect(page.locator('[data-contact-row]')).toContainText('Directory Customer 121');

  const exported = await page.request.get(
    `${app.base}/api/customers/export?organizationId=${app.organizationId}`,
  );
  expect(exported.status()).toBe(200);
  const csv = await exported.text();
  expect(csv).toContain('Directory Customer 001');
  expect(csv).toContain('Directory Customer 121');
  expect(csv.trim().split(/\r?\n/)).toHaveLength(122);

  await page.goto(workspace(app, 'catalog'));
  data = await page.locator('#page-data').textContent();
  expect(JSON.parse(data).catalog.length).toBe(50);
  await page.getByRole('navigation', { name: 'Catalog pages' }).locator('[rel="next"]').click();
  await expect(page).toHaveURL(/page=2/);
  await page.goto(workspace(app, 'invoices/new'));
  data = JSON.parse(await page.locator('#page-data').textContent());
  expect(data.customers.length).toBeLessThanOrEqual(20);
  expect(data.catalog.length).toBeLessThanOrEqual(20);
  await page.getByRole('searchbox', { name: 'Search saved contacts' }).fill('Customer 121');
  await expect(page.locator('#doc-customer option')).toContainText([
    'Select a saved contact',
    'Directory Customer 121',
  ]);
  await page.locator('#doc-customer').selectOption(customers.at(-1).id);
  await page.locator('#doc-catalog-panel > summary').click();
  await page.locator('#doc-catalog-search').fill('Product 121');
  await expect(page.locator('#doc-catalog-results [data-catalog-id]')).toHaveCount(1);
  await expect(page.locator('#doc-catalog-results')).toContainText('Directory Product 121');
});

test('adding a contact returns to the exact draft and selects a new contact outside the first lookup page', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  await seedDirectory(app, 60);
  await page.goto(workspace(app, 'invoices/new'));
  await page.locator('[name="title"]').fill('Return to this specific draft');
  await page.locator('a[data-manager-link][href*="/customers/new"]').click();
  await expect(page).toHaveURL(/\/customers\/new\?/);
  await page.locator('#contact-form [name="name"]').fill('ZZZ Newly Added Contact');
  await page.locator('#contact-form [name="stateCode"]').selectOption('09');
  await page.locator('#contact-form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/invoices\/new/);
  await expect(page.locator('[name="title"]')).toHaveValue('Return to this specific draft');
  const customer = await app.backend.db.collection('customers').findOne({ name: 'ZZZ Newly Added Contact' });
  await expect(page.locator('#doc-customer')).toHaveValue(customer.id);
  await expect(page.locator('#doc-customer-card')).toContainText('ZZZ Newly Added Contact');
});

test('an expense fills from a vendor contact, previews its GST, saves, edits and deletes', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  const vendor = await api(page, app, '/customers', 'POST', {
    ...customerInput(app.organizationId, 'Browser Vendor'),
    roles: ['vendor'],
    gstin: '27AAACR5055K1Z7',
    stateCode: '27',
  });
  await page.goto(workspace(app, 'expenses?month=2026-09'));
  const form = page.locator('[data-expense-form]');
  await form.locator('[name="vendorId"]').selectOption(vendor.id);
  await expect(form.locator('[name="vendorName"]')).toHaveValue('Browser Vendor');
  await expect(form.locator('[name="interstate"]')).toHaveValue('true');
  await form.locator('[name="billDate"]').fill('2026-09-05');
  await form.locator('[name="taxable"]').fill('0.1');
  await form.locator('[name="gstRate"]').selectOption('18');
  await expect(form.locator('[data-expense-preview]')).toContainText('IGST');
  await form.locator('[name="interstate"]').selectOption('false');
  const preview = await form.locator('[data-expense-preview]').textContent();
  await form.getByRole('button', { name: 'Add expense' }).click();
  await expect(page).toHaveURL(/\/expenses\?month=2026-09$/);
  // The page is already on this address before saving, so wait for the saved row itself.
  await expect
    .poll(() => app.backend.db.collection('expenses').countDocuments({ vendorId: vendor.id }))
    .toBe(1);
  const saved = await app.backend.db.collection('expenses').findOne({ vendorId: vendor.id });
  expect([saved.cgst, saved.sgst, saved.total]).toEqual([0.01, 0.01, 0.12]);
  expect(preview).toContain('Total ₹0.12');

  await page.getByRole('link', { name: 'Edit', exact: true }).click();
  await form.locator('[name="taxable"]').fill('100');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await expect(page).toHaveURL(/\/expenses\?month=2026-09$/);
  await expect(page.locator('.finance-table')).toContainText('₹118.00');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('No expenses this month')).toBeVisible();
  await page.getByRole('link', { name: 'Reports' }).click();
  await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
});

test('credit and debit notes are issued from an invoice; the credit lowers its balance and prints', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  const customer = await api(page, app, '/customers', 'POST', customerInput(app.organizationId));
  const invoice = await api(
    page,
    app,
    '/documents',
    'POST',
    invoiceInput(app.organizationId, customer.id, { status: 'sent' }),
  );
  await page.goto(workspace(app, `invoices/preview/${invoice.id}`));
  await page.getByRole('link', { name: 'Credit / debit note', exact: true }).click();
  const form = page.locator('[data-credit-note-form]');
  await form.locator('[name="reason"]').selectOption('Sales return');
  await form.locator('[name="taxable"]').fill('30');
  await expect(form.locator('[data-credit-note-preview]')).toContainText('Balance after credit ₹70.00');
  await form.getByRole('button', { name: 'Issue credit note' }).click();
  await expect(page).toHaveURL(/\/credit_notes\/preview\/[^/]+$/);
  await expect(page.locator('article')).toContainText('Rupees Thirty Only');
  const saved = await app.backend.db.collection('documents').findOne({ id: invoice.id });
  expect([saved.balanceDue, saved.status]).toEqual([70, 'partially_paid']);

  await page.goto(workspace(app, `credit_notes?documentId=${invoice.id}`));
  const debit = page.locator('[data-debit-note-form]');
  await debit.locator('[name="taxable"]').fill('15');
  await expect(debit.locator('[data-note-preview]')).toContainText('Debit note total ₹15.00');
  await debit.getByRole('button', { name: 'Issue debit note' }).click();
  await expect(page).toHaveURL(/\/invoices\/preview\/[^/]+$/);
  await expect(page.getByRole('heading', { name: 'DEBIT NOTE', level: 1 })).toBeVisible();
});

test('a GSTR-2B JSON file is matched with the month expenses in the browser', async ({ page, app }) => {
  await signIn(page, app);
  await api(page, app, '/expenses', 'POST', {
    organizationId: app.organizationId,
    vendorName: 'Paper Mart',
    vendorGstin: '27AAACR5055K1Z7',
    billNumber: 'PM/007',
    billDate: '2026-09-12',
    category: 'Office supplies',
    taxable: 1000,
    gstRate: 18,
    interstate: true,
  });
  await page.goto(workspace(app, 'expenses?month=2026-09'));
  const portal = {
    data: {
      rtnprd: '092026',
      docdata: {
        b2b: [
          {
            ctin: '27AAACR5055K1Z7',
            trdnm: 'Paper Mart',
            inv: [
              { inum: 'PM-7', dt: '12-09-2026', txval: 1000, igst: 180 },
              { inum: 'PM-9', dt: '20-09-2026', txval: 200, igst: 36 },
            ],
          },
        ],
      },
    },
  };
  await page.locator('[data-gstr2b-file]').setInputFiles({
    name: 'GSTR2B.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(portal)),
  });
  const result = page.locator('[data-gstr2b-result]');
  await expect(result).toContainText('1 matched · 0 with different amounts · 1 not in your expenses');
  await expect(result.locator('tbody tr')).toHaveCount(2);
  await page.locator('[data-gstr2b-file]').setInputFiles({
    name: 'bad.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{oops'),
  });
  await expect(page.locator('[data-gstr2b-error]')).toHaveText('This file is not valid JSON.');
});

test('stock entries saved on the Stock page change stock in hand', async ({ page, app }) => {
  await signIn(page, app);
  const product = await api(page, app, '/catalog', 'POST', catalogInput(app.organizationId, 'Stock chair'));
  await page.goto(workspace(app, 'stock'));
  const form = page.locator('[data-stock-form]');
  await form.locator('[name="catalogItemId"]').selectOption(product.id);
  await form.locator('[name="quantity"]').fill('5');
  await form.getByRole('button', { name: 'Save stock entry' }).click();
  const row = page.getByRole('region', { name: 'Stock in hand' }).getByRole('row', { name: /Stock chair/ });
  await expect(row).toContainText('5 Nos');
  await form.locator('[name="catalogItemId"]').selectOption(product.id);
  await form.locator('[name="direction"]').selectOption('-1');
  await form.locator('[name="quantity"]').fill('2');
  await form.getByRole('button', { name: 'Save stock entry' }).click();
  await expect(row).toContainText('3 Nos');
});

test('the IRN and signed QR saved on the e-invoice page print on the invoice', async ({ page, app }) => {
  await signIn(page, app);
  const customer = await api(page, app, '/customers', 'POST', customerInput(app.organizationId));
  const invoice = await api(
    page,
    app,
    '/documents',
    'POST',
    invoiceInput(app.organizationId, customer.id, { status: 'sent' }),
  );
  await page.goto(workspace(app, `invoices/preview/${invoice.id}`));
  await page.getByRole('link', { name: 'E-invoice / e-way bill' }).click();
  const form = page.locator('[data-einvoice-form="einvoice"]');
  await form.locator('[name="irn"]').fill('b'.repeat(64));
  await form.locator('[name="ackNo"]').fill('112610012345678');
  await form.locator('[name="ackDate"]').fill('17/10/2026 11:32:00');
  await form.locator('[name="signedQr"]').fill('eyJhbGciOiJSUzI1NiJ9.browser-test-payload.signature');
  await form.getByRole('button', { name: 'Save e-invoice details' }).click();
  await expect(page.getByRole('button', { name: 'Remove the saved IRN' })).toBeVisible();
  await page.goto(workspace(app, `invoices/preview/${invoice.id}`));
  await expect(page.getByText(`IRN: ${'b'.repeat(64)}`)).toBeVisible();
  await expect(page.getByRole('img', { name: 'E-invoice QR code' })).toBeVisible();
});

test('on a phone, an invoice copies the last bill, warns about credit and is saved and issued', async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, app);
  const customer = await api(page, app, '/customers', 'POST', {
    ...customerInput(app.organizationId, 'Phone Customer'),
    creditLimit: 150,
  });
  const last = await api(
    page,
    app,
    '/documents',
    'POST',
    invoiceInput(app.organizationId, customer.id, {
      status: 'sent',
      items: [{ description: 'Monthly service', quantity: 2, rate: 50, hsn: '', gstRate: 0 }],
    }),
  );
  await page.goto(workspace(app, 'invoices/new'));
  await page.locator('#doc-customer').selectOption(customer.id);
  const summary = page.locator('#doc-customer-summary');
  await expect(summary).toContainText('Owes ₹100.00 on 1 invoice(s)');
  await page
    .getByRole('button', {
      name: new RegExp('Copy 1 item\\(s\\) from ' + last.number.replaceAll('/', '\\/')),
    })
    .click();
  await expect(page.locator('[data-line="description"]').first()).toHaveValue('Monthly service');
  await expect(page.locator('.doc-line-pricing summary').first()).toContainText('standard');
  await page.locator('[name="placeOfSupply"]').selectOption('09');
  const total = page.locator('.doc-footer-total');
  await expect(total).toBeInViewport();
  await expect(total).toContainText('₹100.00');
  await expect(summary).toContainText('Over the credit limit of ₹150.00');
  await page.screenshot({
    path: '/tmp/claude-0/-home-user-pirento-iv/24cb3550-63a0-5ffd-a5e3-0f8bc870052d/scratchpad/shots-now/phone-editor-after.png',
  });
  await page.getByRole('button', { name: 'Save & issue' }).click();
  await expect(page).toHaveURL(/\/invoices\/preview\/[^/]+$/);
  const saved = await app.backend.db
    .collection('documents')
    .findOne({ customerId: customer.id, id: { $ne: last.id } });
  expect([saved.status, saved.totals.total]).toEqual(['sent', 100]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  const manifest = await page.request.get(`${app.base}/manifest.webmanifest`);
  expect((await manifest.json()).display).toBe('standalone');
  await page.screenshot({
    path: '/tmp/claude-0/-home-user-pirento-iv/24cb3550-63a0-5ffd-a5e3-0f8bc870052d/scratchpad/shots-now/phone-preview-after.png',
    fullPage: true,
  });
});

test('a letterhead uploaded for a business is used for new documents and can be switched off', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  const customer = await api(page, app, '/customers', 'POST', customerInput(app.organizationId));
  await page.goto(workspace(app, 'letterhead'));
  const form = page.locator('[data-letterhead-form]');
  await form.locator('[data-letterhead-file]').setInputFiles(
    process.env.LETTERHEAD_IMAGE || {
      name: 'letterhead.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    },
  );
  await form.locator('[name="top"]').fill('40');
  await form.locator('[name="defaultOn"]').check();
  await form.getByRole('button', { name: 'Save letterhead' }).click();
  await expect(page.getByRole('button', { name: 'Remove letterhead' })).toBeVisible();

  await page.goto(workspace(app, 'invoices/new'));
  await expect(page.locator('#doc-catalog-panel')).not.toHaveAttribute('open', '');
  await expect(page.locator('[name="useLetterhead"]')).toHaveValue('true');
  await page.locator('#doc-customer').selectOption(customer.id);
  await page.locator('[name="placeOfSupply"]').selectOption('09');
  await page.locator('[data-line="description"]').first().fill('Annual maintenance');
  await page.locator('[data-line="rate"]').first().fill('1000');
  await page.locator('#doc-save-button').click();
  await expect(page).toHaveURL(/\/invoices\/preview\/[^/]+$/);
  await expect(page.locator('.doc-paper')).toHaveClass(/doc-on-letterhead/);
  if (process.env.SHOTS)
    await page.screenshot({ path: `${process.env.SHOTS}/letterhead-preview.png`, fullPage: true });
  const saved = await app.backend.db.collection('documents').findOne({ customerId: customer.id });
  expect(saved.letterhead.top).toBe(40);
});

test('an administrator creates a login, and the finance dashboard matches a bank statement', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  await page.goto(workspace(app, 'team'));
  const create = page.locator('[data-create-login]');
  await create.locator('summary').click();
  const form = create.locator('[data-create-form]');
  await form.locator('[name="name"]').fill('Group Accountant');
  await form.locator('[name="email"]').fill('accounts@example.test');
  await form.getByRole('button', { name: 'Generate' }).click();
  await expect(form.locator('[name="password"]')).toHaveValue(/^[A-Za-z0-9]{16}$/);
  await form.locator('[name="permission"]').selectOption('accounts');
  await form.locator(`[name="organizationIds"][value="${app.organizationId}"]`).check();
  await form.getByRole('button', { name: 'Create login' }).click();
  await expect(page.locator('[data-notice]')).toContainText('Login created for Group Accountant');
  const saved = await app.backend.db.collection('auth_users').findOne({ email: 'accounts@example.test' });
  expect([saved.status, saved.permission]).toEqual(['active', 'accounts']);

  const customer = await api(page, app, '/customers', 'POST', customerInput(app.organizationId));
  const invoice = await api(
    page,
    app,
    '/documents',
    'POST',
    invoiceInput(app.organizationId, customer.id, { status: 'sent' }),
  );
  const today = invoice.issueDate;
  await api(page, app, `/documents/${invoice.id}/payments`, 'POST', {
    amount: 100,
    paidOn: today,
    method: 'upi',
    reference: 'UPI123456',
    notes: '',
    requestId: 'bank-match',
  });
  await page.goto(workspace(app, 'finance'));
  await expect(page.getByRole('heading', { name: 'Finance dashboard', level: 1 })).toBeVisible();
  await expect(page.locator('[data-register]').first()).toContainText(invoice.number);
  const [year, month, day] = today.split('-');
  await page.locator('[data-bank-file]').setInputFiles({
    name: 'statement.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      `Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance\n${day}/${month}/${year},UPI-CUSTOMER,UPI123456,${day}/${month}/${year},,100.00,100.00\n${day}/${month}/${year},CHARGES,,${day}/${month}/${year},5.90,,94.10\n`,
    ),
  });
  const result = page.locator('[data-bank-result]');
  await expect(result).toContainText('1 matched · 1 only in the bank · 0 only in the books');
  await expect(result.locator('tbody tr').first()).toContainText(invoice.number);
  await page.locator('[data-bank-file]').setInputFiles({
    name: 'statement.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: xlsx([
      {
        name: 'Statement',
        rows: [
          ['Txn Date', 'Description', 'Ref No', 'Debit', 'Credit'],
          [`${day}-${month}-${year}`, 'UPI CUSTOMER', 'UPI123456', '', 100],
        ],
      },
    ]),
  });
  await expect(result).toContainText('1 matched · 0 only in the bank · 0 only in the books');

  // AI assistant: the admin saves the OpenAI key, then a PDF statement is read by AI and the
  // line it cannot match (a receipt less TDS) gets a suggestion.
  await page.goto(workspace(app, 'integrations'));
  const aiForm = page.locator('[data-ai-form]');
  await aiForm.locator('[name="apiKey"]').fill('sk-test-key-1234');
  await aiForm.getByRole('button', { name: 'Save AI settings' }).click();
  await expect(page.locator('[data-ai-state]')).toHaveText('Key ending 1234');
  await page.goto(workspace(app, 'finance'));
  app.ai.answer = {
    lines: [{ date: today, narration: 'NEFT CUSTOMER LESS TDS', reference: '', credit: 98, debit: 0 }],
  };
  await page.locator('[data-bank-file]').setInputFiles({
    name: 'statement.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4 synthetic statement'),
  });
  await expect(result).toContainText('0 matched · 1 only in the bank · 1 only in the books');
  expect(app.ai.requests.at(-1).input[0].content[0]).toMatchObject({
    type: 'input_file',
    filename: 'statement.pdf',
  });
  app.ai.answer = { suggestions: [{ line: 0, books: [0], reason: 'Receipt less 2% TDS' }] };
  await result.getByRole('button', { name: 'Suggest matches with AI' }).click();
  await expect(result.locator('[data-ai-suggestions]')).toContainText('Receipt less 2% TDS');
  await expect(result.locator('[data-ai-suggestions]')).toContainText(invoice.number);
});

test('an administrator sets a business gateway and SMTP email on Payments & email', async ({ page, app }) => {
  await signIn(page, app);
  await page.goto(workspace(app, 'integrations'));
  const form = page.locator('[data-settings-form]');
  await form.locator('[name="paymentGateway"]').selectOption('razorpay');
  await form.locator('[name="RAZORPAY_KEY_ID"]').fill('rzp_test_browser1');
  await form.locator('[name="RAZORPAY_KEY_SECRET"]').fill('browser-razor-secret');
  await form.locator('[name="RAZORPAY_WEBHOOK_SECRET"]').fill('browser-hook-secret');
  await form.locator('[name="EMAIL_FROM"]').fill('billing@elevator.example');
  await form.locator('[name="SMTP_HOST"]').fill('smtp.example.test');
  await form.locator('[name="SMTP_PORT"]').selectOption('465');
  await form.locator('[name="SMTP_SECURE"]').selectOption('true');
  await form.locator('[name="SMTP_USER"]').fill('billing@elevator.example');
  await form.locator('[name="SMTP_PASSWORD"]').fill('browser-smtp-pass');
  await form.getByRole('button', { name: 'Save settings' }).click();
  await expect(form.locator('[name="SMTP_PASSWORD"]')).toHaveAttribute('placeholder', /Saved, ending pass/);
  const row = page.locator('#all-businesses tr', { hasText: 'A T Elevator' });
  await expect(row).toContainText('SMTP · ready');
  await expect(row).toContainText('Razorpay · ready');
  // The test email reports what the SMTP server says (this test server does not exist).
  const testEmail = page.locator('[data-test-email]');
  await testEmail.locator('[name="to"]').fill('owner@example.test');
  await testEmail.getByRole('button', { name: 'Send test email' }).click();
  await expect(page.locator('[data-test-message]')).toContainText('The test email was not sent', {
    timeout: 30_000,
  });
});

test('an invoice line picks unit and GST from lists, takes GST from the HSN, and a customer is added in place', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  const organization = await app.backend.db.models.organizations.findById(app.organizationId);
  await app.backend.db.models.organizations.save({ ...organization, gstin: '09AAJCV6240P1ZL' });
  await api(page, app, '/catalog', 'POST', {
    ...catalogInput(app.organizationId, 'Passenger lift'),
    hsn: '8428',
    gstRate: 18,
  });
  await page.goto(workspace(app, 'invoices/new'));

  // A new customer without leaving the invoice: the GSTIN fills the state and PAN.
  await page.getByRole('button', { name: '+ New customer' }).click();
  const quick = page.locator('[data-quick-contact]');
  await quick.locator('[data-quick="name"]').fill('Quick Buyer Private Limited');
  await quick.locator('[data-quick="gstin"]').fill('09ADAFS7767B1ZW');
  await expect(quick.locator('[data-quick="stateCode"]')).toHaveValue('09');
  await quick.getByRole('button', { name: 'Save and select' }).click();
  await expect(quick).toBeHidden();
  const buyer = await app.backend.db.collection('customers').findOne({ name: 'Quick Buyer Private Limited' });
  expect([buyer.pan, buyer.stateCode, buyer.roles]).toEqual(['ADAFS7767B', '09', ['b2b_buyer']]);
  await expect(page.locator('#doc-customer')).toHaveValue(buyer.id);

  // Unit and GST are lists; the HSN brings the GST rate from the saved item.
  const line = page.locator('.doc-line-card').first();
  await expect(line.locator('[data-line="gstRate"] option')).toHaveCount(10);
  await line.locator('[data-line="unit"]').selectOption('Box');
  await line.locator('[data-line="description"]').fill('Passenger lift, 8 persons');
  await line.locator('[data-line="hsn"]').fill('8428');
  await line.locator('[data-line="hsn"]').press('Tab');
  await expect(line.locator('[data-line="gstRate"]')).toHaveValue('18');
  await expect(line.locator('[data-gst-hint]')).toContainText(
    'GST 18% — from your saved item “Passenger lift”',
  );
  await expect(line.locator('[data-line="unit"]')).toHaveValue('Box');
  // A rate chosen by hand stays; the hint offers the suggested one.
  await line.locator('[data-line="gstRate"]').selectOption('5');
  await line.locator('[data-line="hsn"]').fill('84281');
  await line.locator('[data-line="hsn"]').press('Tab');
  await expect(line.locator('[data-gst-hint]')).toContainText('HSN / SAC has 4, 6 or 8 digits.');
  await line.locator('[data-line="hsn"]').fill('8428');
  await line.locator('[data-line="hsn"]').press('Tab');
  await expect(line.locator('[data-line="gstRate"]')).toHaveValue('5');
  await line.getByRole('button', { name: 'Use 18%' }).click();
  await expect(line.locator('[data-line="gstRate"]')).toHaveValue('18');
});

test('on a phone every page fits the screen and every button is at least 40px tall', async ({
  page,
  app,
}) => {
  await signIn(page, app);
  const organization = await app.backend.db.models.organizations.findById(app.organizationId);
  await app.backend.db.models.organizations.save({ ...organization, gstin: '09AAJCV6240P1ZL' });
  const customer = await api(page, app, '/customers', 'POST', customerInput(app.organizationId));
  const invoice = await api(
    page,
    app,
    '/documents',
    'POST',
    invoiceInput(app.organizationId, customer.id, { status: 'sent' }),
  );
  await page.setViewportSize({ width: 390, height: 860 });
  for (const path of [
    'overview',
    'invoices',
    'invoices/new',
    `invoices/preview/${invoice.id}`,
    `invoices/payments/${invoice.id}`,
    'customers/new',
    'catalog/new',
    'team',
    'integrations',
    'finance',
  ]) {
    await page.goto(workspace(app, path));
    await page.waitForLoadState('networkidle');
    const problems = await page.evaluate(() => {
      const found = [];
      if (document.documentElement.scrollWidth > window.innerWidth) found.push('scrolls sideways');
      for (const el of document.querySelectorAll(
        'button, a.button, .text-button, .doc-text-button, summary, select',
      )) {
        const box = el.getBoundingClientRect();
        if (!box.width || el.closest('[hidden]')) continue;
        if (box.height < 40)
          found.push(`${el.textContent.trim().slice(0, 30)} is ${Math.round(box.height)}px`);
      }
      return found;
    });
    expect(problems, path).toEqual([]);
  }
});

test('the home page fits a phone and its form sends a request for a new business', async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 860 });
  await page.goto(`${app.base}/`);
  const problems = await page.evaluate(() => {
    const found = [];
    if (document.documentElement.scrollWidth > window.innerWidth) found.push('scrolls sideways');
    for (const el of document.querySelectorAll('button, a.home-button, a.home-signin, .home-choice label')) {
      const box = el.getBoundingClientRect();
      if (box.width && !el.closest('[hidden]') && box.height < 40)
        found.push(`${el.textContent.trim().slice(0, 30)} is ${Math.round(box.height)}px`);
    }
    return found;
  });
  expect(problems).toEqual([]);
  await expect(page.locator('#pricing')).toContainText('₹2,500');
  const request = page.locator('[data-mode="signup"]');
  await request.getByLabel('Join an existing business').check();
  await expect(request.getByLabel('GSTIN')).toBeHidden();
  await request.getByLabel('Register my business').check();
  await request.getByLabel('Full name').fill('Rohit Verma');
  await request.getByLabel('Email address').fill('rohit@example.test');
  await request.getByLabel('New business name').fill('Verma Traders');
  await request.getByLabel('GSTIN').fill('09aajcv6240p1zl');
  await expect(request.getByLabel('GSTIN')).toHaveValue('09AAJCV6240P1ZL');
  await request.getByRole('button', { name: 'Send request' }).click();
  await expect(request.locator('[data-auth-success]')).toContainText('administrator approval');
  const saved = await app.backend.db.collection('auth_users').findOne({ email: 'rohit@example.test' });
  expect([saved.status, saved.company, saved.access_request.type]).toEqual([
    'pending',
    'Verma Traders',
    'new-business',
  ]);
  // The header's Sign in opens the Sign in tab of the same card, and signing in there works.
  await page.locator('a.home-signin').click();
  const signIn = page.getByRole('tabpanel', { name: 'Sign in' });
  await expect(page.getByRole('tab', { name: 'Sign in' })).toHaveAttribute('aria-selected', 'true');
  await expect(request).toBeHidden();
  await signIn.getByLabel('Email address').fill(app.credentials.email);
  await signIn.locator('[name="password"]').fill(app.credentials.password);
  await signIn.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${app.base}/admin`);
});

test('an administrator approves a request in the admin panel and its business is created', async ({
  page,
  app,
}) => {
  await app.backend.db.collection('auth_users').insertOne({
    id: 'request-browser',
    name: 'Neha Gupta',
    email: 'neha@example.test',
    company: 'Gupta Sweets',
    password_hash: 'unusable',
    role: 'staff',
    status: 'pending',
    organization_ids: [],
    access_request: { phone: '', type: 'new-business', gstin: '', message: 'Sweet shop in Agra.' },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  await page.setViewportSize({ width: 390, height: 860 });
  await page.goto(`${app.base}/login`);
  await page.locator('[name="email"]').fill(app.credentials.email);
  await page.locator('[name="password"]').fill(app.credentials.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(`${app.base}/admin`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.locator('.admin-panels')).toContainText('Neha Gupta');
  // The side menu opens on a phone and leads to each admin page.
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page
    .getByRole('dialog')
    .getByRole('link', { name: /Access requests/ })
    .click();
  await expect(page).toHaveURL(`${app.base}/admin/requests`);
  await expect(page.locator('h1')).toHaveText('Access requests');
  const request = page.locator('[data-request="request-browser"]');
  await expect(request).toContainText('Sweet shop in Agra.');
  await expect(request.getByLabel('Plan')).toHaveValue('customer');
  await expect(request.getByLabel('Business', { exact: true })).toBeHidden();
  await request.getByRole('button', { name: 'Approve and email login' }).click();
  await expect(request.locator('.alert-success')).toContainText('their business is created');
  await page.goto(`${app.base}/admin/businesses`);
  await expect(page.locator('main')).toContainText('Gupta Sweets');
  await page.goto(`${app.base}/admin/logins`);
  await expect(page.locator('main')).toContainText('Not paid');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const saved = await app.backend.db.collection('auth_users').findOne({ id: 'request-browser' });
  expect([saved.status, saved.plan, saved.permission, saved.must_change_password]).toEqual([
    'active',
    'customer',
    'owner',
    true,
  ]);
  await page.goto(`${app.base}/legal#refunds`);
  await expect(page.locator('#refunds')).toContainText('within 7 days');
});
