/**
 * Yearly subscription for customer logins: ₹2,500 per login per year, paid to the company
 * (Venturecore Solutions Private Limited) through a Razorpay payment link on the company's
 * own keys (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET).
 *
 * - Internal logins (the group's own staff) and administrators never pay.
 * - A customer login can use the workspace while paid_until is in the future.
 * - A payment counts only after Razorpay confirms the link is paid for the full amount; the
 *   return URL signature is checked, and pending links are re-checked whenever /billing opens.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { PLAN_PRICE_RUPEES } from '../../../shared/types.js';
import { discardProviderResponse, readProviderJson } from '../integrations/provider-http.js';

export const PLAN_PRICE_PAISE = PLAN_PRICE_RUPEES * 100;
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/** True when a customer login has no paid year running at `time` (ms). */
export function paymentRequired(user, time) {
  return Boolean(
    user && user.role !== 'admin' && user.plan === 'customer' && !(Date.parse(user.paidUntil ?? '') > time),
  );
}

class BillingError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function createSubscriptions({
  db,
  env = process.env,
  fetch: request = fetch,
  now = Date.now,
  logger,
}) {
  const payments = () => db.collection('subscription_payments');
  const options = () => db.options();
  const configured = () => Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
  const publicOrigin = env.PUBLIC_APP_URL ? new URL(env.PUBLIC_APP_URL).origin : undefined;

  async function api(path, method = 'GET', body) {
    if (!configured())
      throw new BillingError('Online payment is not set up yet. Please contact support@pirento.com.', 503);
    let response;
    try {
      response = await request(`https://api.razorpay.com/v1${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          Authorization: `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new BillingError('Razorpay could not be reached. Please try again in a minute.', 502);
    }
    if (!response.ok) {
      discardProviderResponse(response);
      throw new BillingError('Razorpay could not start this payment. Please try again later.', 502);
    }
    try {
      return await readProviderJson(response);
    } catch {
      throw new BillingError('Razorpay returned an invalid response.', 502);
    }
  }

  const present = (row) => ({
    id: row.id,
    userId: row.user_id,
    email: row.email,
    name: row.name,
    amount: row.amount_paise / 100,
    status: row.status,
    url: row.status === 'created' ? row.short_url : undefined,
    paymentId: row.payment_id ?? null,
    periodEnd: row.period_end ?? null,
    createdAt: row.created_at,
    paidAt: row.paid_at ?? null,
  });

  /** Asks Razorpay for the link's state; a full payment adds one year to the login. */
  async function syncRow(row) {
    if (row.status !== 'created') return row;
    const link = await api(`/payment_links/${encodeURIComponent(row.link_id)}`);
    if (link.id !== row.link_id || link.reference_id !== row.reference_id)
      throw new BillingError('Razorpay returned a different payment.', 502);
    if (['cancelled', 'expired'].includes(link.status)) {
      await payments().updateOne(
        { id: row.id, status: 'created' },
        { $set: { status: link.status } },
        options(),
      );
      return { ...row, status: link.status };
    }
    if (link.status !== 'paid' || link.currency !== 'INR' || Number(link.amount_paid) !== row.amount_paise)
      return row;
    const paymentId = link.payments?.find((item) => item.status === 'captured')?.payment_id ?? null;
    return db.transaction(async () => {
      const latest = await payments().findOne({ id: row.id }, options());
      if (latest.status !== 'created') return latest;
      const user = await db.collection('auth_users').findOne({ id: row.user_id }, options());
      const time = now();
      const start = Math.max(time, Date.parse(user?.paid_until ?? '') || 0);
      const paidUntil = new Date(start + YEAR_MS).toISOString();
      const paidAt = new Date(time).toISOString();
      await payments().updateOne(
        { id: row.id },
        { $set: { status: 'paid', paid_at: paidAt, payment_id: paymentId, period_end: paidUntil } },
        options(),
      );
      await db
        .collection('auth_users')
        .updateOne({ id: row.user_id }, { $set: { paid_until: paidUntil, updated_at: paidAt } }, options());
      await db.models.auth.audit(
        randomUUID(),
        row.user_id,
        'subscription-paid',
        row.user_id,
        {
          amount: row.amount_paise / 100,
          paidUntil,
          paymentId,
        },
        paidAt,
      );
      return { ...latest, status: 'paid', paid_at: paidAt, payment_id: paymentId, period_end: paidUntil };
    });
  }

  /** Re-checks a login's open links; a provider outage leaves them open for the next look. */
  async function syncUser(userId) {
    const open = await payments().find({ user_id: userId, status: 'created' }, options()).toArray();
    for (const row of open)
      try {
        await syncRow(row);
      } catch (error) {
        logger?.warn?.('subscription_sync_failed', { error });
      }
  }

  async function status(user) {
    await syncUser(user.id);
    const fresh = await db.collection('auth_users').findOne({ id: user.id }, options());
    const rows = await payments()
      .find({ user_id: user.id }, options())
      .sort({ created_at: -1 })
      .limit(20)
      .toArray();
    return {
      plan: fresh?.plan ?? 'internal',
      paidUntil: fresh?.paid_until ?? null,
      paymentRequired: paymentRequired({ ...user, paidUntil: fresh?.paid_until }, now()),
      price: PLAN_PRICE_RUPEES,
      configured: configured(),
      payments: rows.map(present),
    };
  }

  async function checkout(user, origin) {
    if (user.role === 'admin' || user.plan !== 'customer')
      throw new BillingError('Your login is on the internal plan and does not need a subscription.', 409);
    await syncUser(user.id);
    const time = now();
    // Reuse a link made in the last day instead of piling up open links.
    const recent = await payments().findOne(
      { user_id: user.id, status: 'created', created_at: { $gt: new Date(time - 86_400_000).toISOString() } },
      options(),
    );
    if (recent) return { url: recent.short_url };
    const reference = `sub_${randomUUID().replaceAll('-', '')}`;
    const link = await api('/payment_links', 'POST', {
      amount: PLAN_PRICE_PAISE,
      currency: 'INR',
      accept_partial: false,
      description: 'Pirento INV: one login for one year',
      reference_id: reference,
      customer: { name: user.name.slice(0, 200), email: user.email },
      notify: { sms: false, email: true },
      reminder_enable: false,
      callback_url: `${publicOrigin ?? origin}/billing/return`,
      callback_method: 'get',
      notes: { purpose: 'subscription', user_id: user.id },
    });
    const url = typeof link.short_url === 'string' ? link.short_url : '';
    if (
      !/^plink_[A-Za-z0-9]+$/.test(link.id ?? '') ||
      link.reference_id !== reference ||
      Number(link.amount) !== PLAN_PRICE_PAISE ||
      !/^https:\/\/([a-z0-9-]+\.)*(rzp\.io|razorpay\.com)\//.test(url)
    )
      throw new BillingError('Razorpay returned an unexpected payment link.', 502);
    await payments().insertOne(
      {
        id: randomUUID(),
        user_id: user.id,
        email: user.email,
        name: user.name,
        reference_id: reference,
        link_id: link.id,
        short_url: url,
        amount_paise: PLAN_PRICE_PAISE,
        status: 'created',
        created_at: new Date(time).toISOString(),
      },
      options(),
    );
    return { url };
  }

  /** Razorpay's return redirect: checks its signature, then confirms the payment with Razorpay. */
  async function confirmReturn(query) {
    const read = (name) => (typeof query[name] === 'string' ? query[name] : '');
    const [linkId, reference, state, paymentId, signature] = [
      'razorpay_payment_link_id',
      'razorpay_payment_link_reference_id',
      'razorpay_payment_link_status',
      'razorpay_payment_id',
      'razorpay_signature',
    ].map(read);
    if (!configured() || !/^[a-f0-9]{64}$/i.test(signature)) return false;
    const expected = createHmac('sha256', env.RAZORPAY_KEY_SECRET)
      .update(`${linkId}|${reference}|${state}|${paymentId}`)
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return false;
    const row = await payments().findOne({ link_id: linkId, reference_id: reference }, options());
    if (!row) return false;
    return (await syncRow(row)).status === 'paid';
  }

  /** Every subscription payment, newest first, with the total collected (admin panel). */
  async function overview() {
    const rows = await payments().find({}, options()).sort({ created_at: -1 }).limit(500).toArray();
    const [total] = await payments()
      .aggregate(
        [{ $match: { status: 'paid' } }, { $group: { _id: null, paise: { $sum: '$amount_paise' } } }],
        options(),
      )
      .toArray();
    return { payments: rows.map(present), collected: (total?.paise ?? 0) / 100, configured: configured() };
  }

  const router = Router();
  const handle = (fn) => async (req, res) => {
    try {
      res.json(await fn(req, res));
    } catch (error) {
      if (!(error instanceof BillingError)) logger?.error?.('subscription_failed', { error });
      res
        .status(error instanceof BillingError ? error.status : 500)
        .json({ error: error instanceof BillingError ? error.message : 'The payment could not be started.' });
    }
  };
  router.get(
    '/',
    handle((_req, res) => status(res.locals.user)),
  );
  router.post(
    '/checkout',
    handle((req, res) => checkout(res.locals.user, `${req.protocol}://${req.get('host')}`)),
  );

  return { router, status, checkout, confirmReturn, overview, syncUser };
}
