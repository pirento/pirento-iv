/** Integration tests: the home page Request access form, approval, and the login ID and password email. */

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { attachPageRoutes } from '../../src/routes/pages.js';
import { createFixture, integrationEnabled } from './fixture.js';

const options = {
  skip: !integrationEnabled && 'Set MONGODB_TEST_URI to run against a test replica set.',
  timeout: 180_000,
};
const admin = { email: 'request-admin@example.test', password: 'RequestAdminPassword2026!' };

test(
  'a request from the home page is approved and its login ID and password are emailed',
  options,
  async (t) => {
    const { base, backend } = await createFixture(t, {
      environment: {
        INITIAL_ADMIN_EMAIL: admin.email,
        INITIAL_ADMIN_PASSWORD: admin.password,
        EMAIL_AUTOMATION: 'false',
        PUBLIC_APP_URL: 'https://billing.example.test',
      },
    });
    attachPageRoutes(backend);
    const call = async (path, { method = 'GET', body, cookie = '', status = 200 } = {}) => {
      const response = await fetch(`${base}/api${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
      return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? cookie };
    };

    // The home page carries the form; the old sign-up address leads to it.
    const home = await fetch(`${base}/`, { redirect: 'manual' });
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /id="request"/);
    assert.match(html, /data-mode="signup"/);
    const requestForm = html.slice(html.indexOf('data-mode="signup"'), html.indexOf('data-mode="login"'));
    assert.match(html, /data-mode="login"/, 'the same card has a Sign in tab');
    assert.doesNotMatch(requestForm, /name="password"/, 'no password is chosen on the request form');
    const signup = await fetch(`${base}/signup`, { redirect: 'manual' });
    assert.equal(signup.headers.get('location'), '/#request');

    const request = {
      name: 'Rohit Verma',
      email: 'Rohit@Example.test',
      phone: '98765 43210',
      company: 'Verma Traders',
      type: 'new-business',
      gstin: '09aajcv6240p1zl',
      message: 'I run Verma Traders in Lucknow.',
    };
    await call('/auth/signup', { method: 'POST', body: { ...request, company: '' }, status: 400 });
    // Joining an existing business is not a request: its owner makes the login.
    await call('/auth/signup', { method: 'POST', body: { ...request, type: 'join' }, status: 400 });
    await call('/auth/signup', {
      method: 'POST',
      body: { ...request, password: 'x'.repeat(12) },
      status: 400,
    });
    await call('/auth/signup', { method: 'POST', body: { ...request, gstin: 'ABC' }, status: 400 });
    await call('/auth/signup', { method: 'POST', body: request, status: 202 });
    // A second request for the same email changes nothing and says the same.
    await call('/auth/signup', { method: 'POST', body: { ...request, name: 'Someone Else' }, status: 202 });

    const adminCookie = (await call('/auth/login', { method: 'POST', body: admin })).cookie;
    const listed = (await call('/auth/users', { cookie: adminCookie })).data.find(
      (user) => user.email === 'rohit@example.test',
    );
    assert.equal(listed.name, 'Rohit Verma');
    assert.equal(listed.status, 'pending');
    assert.equal(listed.company, 'Verma Traders');
    assert.deepEqual(listed.request, {
      phone: '98765 43210',
      type: 'new-business',
      gstin: '09AAJCV6240P1ZL',
      message: 'I run Verma Traders in Lucknow.',
    });

    // Approval sets a password, shows it once to the administrator and emails it.
    const approved = (
      await call(`/auth/users/${listed.id}`, {
        method: 'PATCH',
        cookie: adminCookie,
        body: { role: 'staff', status: 'active', organizationIds: ['at-elevators'], permission: 'owner' },
      })
    ).data;
    assert.equal(approved.status, 'active');
    assert.equal(approved.approval.emailed, true);
    const { password } = approved.approval;
    assert.equal(password.length, 16);
    const [email] = await backend.db.collection('email_outbox').find({ kind: 'account_approved' }).toArray();
    assert.equal(email.recipient, 'rohit@example.test');
    assert.match(email.payload.text, /Login ID: rohit@example\.test/);
    assert.ok(email.payload.text.includes(`Password: ${password}`));
    assert.match(email.payload.text, /Sign in: https:\/\/billing\.example\.test\/login/);

    const login = await call('/auth/login', {
      method: 'POST',
      body: { email: 'rohit@example.test', password },
    });
    assert.equal(login.data.user.permission, 'owner');

    // Later access changes do not issue another password.
    const saved = (
      await call(`/auth/users/${listed.id}`, {
        method: 'PATCH',
        cookie: adminCookie,
        body: { role: 'staff', status: 'active', organizationIds: ['at-elevators'], permission: 'full' },
      })
    ).data;
    assert.equal(saved.approval, undefined);
    assert.equal(await backend.db.collection('email_outbox').countDocuments({ kind: 'account_approved' }), 1);
  },
);

test(
  'a new business is created on approval, then its owner chooses a password and pays the yearly plan',
  options,
  async (t) => {
    const secret = 'test_subscription_secret';
    const links = new Map();
    const created = [];
    // Razorpay payment links API stand-in: links start unpaid and are paid by the test.
    const paymentFetch = async (url, init = {}) => {
      const path = new URL(url).pathname;
      if (init.method === 'POST' && path === '/v1/payment_links') {
        const body = JSON.parse(init.body);
        created.push(body);
        const link = {
          id: `plink_${created.length}abc`,
          reference_id: body.reference_id,
          amount: body.amount,
          amount_paid: 0,
          currency: 'INR',
          status: 'created',
          short_url: `https://rzp.io/i/test${created.length}`,
        };
        links.set(link.id, link);
        return Response.json(link);
      }
      const link = links.get(path.split('/').pop());
      return link ? Response.json(link) : new Response('{}', { status: 404 });
    };
    const { base, backend } = await createFixture(t, {
      paymentFetch,
      environment: {
        INITIAL_ADMIN_EMAIL: admin.email,
        INITIAL_ADMIN_PASSWORD: admin.password,
        EMAIL_AUTOMATION: 'false',
        RAZORPAY_KEY_ID: 'rzp_test_subscription',
        RAZORPAY_KEY_SECRET: secret,
      },
    });
    attachPageRoutes(backend);
    const call = async (path, { method = 'GET', body, cookie = '', status = 200, agent } = {}) => {
      const response = await fetch(`${base}/api${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          ...(agent ? { 'User-Agent': agent } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
      return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? cookie };
    };
    const page = (path, cookie) =>
      fetch(`${base}${path}`, { headers: { Cookie: cookie }, redirect: 'manual' });

    await call('/auth/signup', {
      method: 'POST',
      status: 202,
      body: { name: 'Neha Gupta', email: 'neha@example.test', company: 'Gupta Sweets', type: 'new-business' },
    });
    const adminCookie = (await call('/auth/login', { method: 'POST', body: admin })).cookie;
    const before = (await backend.db.models.organizations.list()).length;
    const request = (await call('/auth/users', { cookie: adminCookie })).data.find(
      (user) => user.email === 'neha@example.test',
    );
    const approved = (
      await call(`/auth/users/${request.id}`, {
        method: 'PATCH',
        cookie: adminCookie,
        body: {
          role: 'staff',
          status: 'active',
          organizationIds: [],
          plan: 'customer',
          createBusiness: true,
        },
      })
    ).data;
    assert.equal(approved.permission, 'owner');
    assert.equal(approved.plan, 'customer');
    assert.equal(approved.organizationIds.length, 1);
    const organizations = await backend.db.models.organizations.list();
    assert.equal(organizations.length, before + 1, 'businesses are not limited to the starting six');
    const business = organizations.find((org) => org.id === approved.organizationIds[0]);
    assert.equal(business.name, 'Gupta Sweets');
    assert.equal(business.businessType, 'independent');
    assert.equal(business.invoicePrefix, 'GUPI');
    assert.ok((await backend.db.models.formats.list(business.id)).length > 0);
    // The same request cannot create a second business.
    await call(`/auth/users/${request.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      status: 400,
      body: { role: 'staff', status: 'active', organizationIds: [], createBusiness: true },
    });

    // First sign-in: the emailed password must be replaced before anything else.
    const login = await call('/auth/login', {
      method: 'POST',
      body: { email: 'neha@example.test', password: approved.approval.password },
    });
    assert.equal(login.data.user.mustChangePassword, true);
    const cookie = login.cookie;
    const blocked = await call('/organizations', { cookie, status: 403 });
    assert.equal(blocked.data.code, 'PASSWORD_CHANGE_REQUIRED');
    assert.equal(
      (await page(`/workspace/${business.id}/overview`, cookie)).headers.get('location'),
      '/change-password',
    );
    assert.equal((await page('/change-password', cookie)).status, 200);
    const newPassword = 'GuptaSweetsOwn2026!';
    await call('/auth/password', {
      method: 'POST',
      cookie,
      body: { currentPassword: approved.approval.password, newPassword },
    });

    // Then the yearly plan: nothing opens until it is paid.
    const unpaid = await call('/organizations', { cookie, status: 402 });
    assert.equal(unpaid.data.code, 'PAYMENT_REQUIRED');
    assert.equal(
      (await page(`/workspace/${business.id}/overview`, cookie)).headers.get('location'),
      '/billing',
    );
    const billingPage = await page('/billing', cookie);
    assert.equal(billingPage.status, 200);
    assert.match(await billingPage.text(), /Pay ₹2,500 with Razorpay/);
    const checkout = (await call('/billing/checkout', { method: 'POST', cookie, body: {} })).data;
    assert.equal(checkout.url, 'https://rzp.io/i/test1');
    assert.equal(created[0].amount, 250000);
    assert.equal(created[0].customer.email, 'neha@example.test');
    // Asking again the same day reuses the open link.
    assert.equal(
      (await call('/billing/checkout', { method: 'POST', cookie, body: {} })).data.url,
      checkout.url,
    );
    assert.equal(created.length, 1);

    const link = links.get('plink_1abc');
    const returnUrl = (signature) =>
      `/billing/return?${new URLSearchParams({
        razorpay_payment_id: 'pay_test1',
        razorpay_payment_link_id: link.id,
        razorpay_payment_link_reference_id: link.reference_id,
        razorpay_payment_link_status: 'paid',
        razorpay_signature: signature,
      })}`;
    const signature = createHmac('sha256', secret)
      .update(`${link.id}|${link.reference_id}|paid|pay_test1`)
      .digest('hex');
    // A paid status is not believed until Razorpay itself reports the link paid.
    assert.equal(
      (await page(returnUrl(signature), cookie)).headers.get('location'),
      '/billing?payment=pending',
    );
    Object.assign(link, {
      status: 'paid',
      amount_paid: 250000,
      payments: [{ payment_id: 'pay_test1', status: 'captured' }],
    });
    assert.equal(
      (await page(returnUrl('0'.repeat(64)), cookie)).headers.get('location'),
      '/billing?payment=pending',
    );
    assert.equal((await page(returnUrl(signature), cookie)).headers.get('location'), '/billing?payment=paid');
    const own = (await call('/organizations', { cookie })).data;
    assert.deepEqual(
      own.map((org) => org.id),
      [business.id],
      'a customer sees only its own business',
    );
    const paidUntil = Date.parse((await call('/auth/me', { cookie })).data.user.paidUntil);
    assert.ok(Math.abs(paidUntil - Date.now() - 365 * 86_400_000) < 60_000);
    // A repeated return does not add a second year.
    await page(returnUrl(signature), cookie);
    assert.equal(Date.parse((await call('/auth/me', { cookie })).data.user.paidUntil), paidUntil);

    // A customer's business gets its own dashboard, without a switcher for its single business;
    // the group's businesses keep their dashboard.
    const dashboard = await (await page(`/workspace/${business.id}/overview`, cookie)).text();
    assert.match(dashboard, /class="biz-hero"/);
    assert.doesNotMatch(dashboard, /data-organization-switch/);
    const group = await (await page('/workspace/at-elevators/overview', adminCookie)).text();
    assert.doesNotMatch(group, /class="biz-hero"/);
    assert.match(group, /data-organization-switch/);

    // The owner adds a second business of its own, then deletes it; the group's businesses stay.
    const [first] = (await call('/organizations', { cookie })).data;
    const { id: _id, createdForUserId: _owner, ...fields } = first;
    const second = (
      await call('/organizations', {
        method: 'POST',
        cookie,
        status: 201,
        body: {
          ...fields,
          name: 'Gupta Caterers',
          legalName: 'Gupta Caterers',
          businessType: 'division',
          invoicePrefix: 'GCI',
          quotationPrefix: 'GCQ',
        },
      })
    ).data;
    assert.equal(second.businessType, 'independent', 'an owner cannot make a group division');
    assert.equal(second.createdForUserId, approved.id);
    assert.deepEqual(
      (await call('/auth/me', { cookie })).data.user.organizationIds.sort(),
      [business.id, second.id].sort(),
    );
    await call('/organizations/at-elevators', { method: 'DELETE', cookie, status: 403 });
    await call('/organizations/at-elevators', { method: 'DELETE', cookie: adminCookie, status: 409 });
    await backend.db.collection('expenses').insertOne({ id: 'expense-keep', organizationId: second.id });
    await call(`/organizations/${second.id}`, { method: 'DELETE', cookie, status: 409 });
    await backend.db.collection('expenses').deleteOne({ id: 'expense-keep' });
    await call(`/organizations/${second.id}`, { method: 'DELETE', cookie });
    assert.equal(await backend.db.collection('organizations').countDocuments({ id: second.id }), 0);
    assert.equal(await backend.db.collection('formats').countDocuments({ organizationId: second.id }), 0);
    assert.deepEqual((await call('/auth/me', { cookie })).data.user.organizationIds, [business.id]);
    await call(`/organizations/${business.id}`, { method: 'DELETE', cookie, status: 409 });

    // The admin panel lists the business and the payment.
    const html = async (path) => {
      const response = await page(path, adminCookie);
      assert.equal(response.status, 200);
      return response.text();
    };
    assert.match(await html('/admin'), /pay_test1/);
    assert.match(await html('/admin/businesses'), /Gupta Sweets/);
    assert.match(await html('/admin/payments'), /pay_test1/);
    assert.equal((await page('/admin/unknown', adminCookie)).status, 404);
    assert.equal((await page('/admin', cookie)).status, 403);

    // A sign-in from a new device is emailed to the owner.
    await call('/auth/login', {
      method: 'POST',
      agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0',
      body: { email: 'neha@example.test', password: newPassword },
    });
    const [alert] = await backend.db.collection('email_outbox').find({ kind: 'login_alert' }).toArray();
    assert.equal(alert.recipient, 'neha@example.test');
    assert.match(alert.payload.text, /Firefox on Windows/);
  },
);
