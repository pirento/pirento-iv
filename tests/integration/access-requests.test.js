/** Integration tests: the home page Request access form, approval, and the login ID and password email. */

import assert from 'node:assert/strict';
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
    assert.doesNotMatch(html, /name="password"/, 'no password is chosen on the form');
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
