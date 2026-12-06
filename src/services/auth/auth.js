/**
 * Accounts and sign-in: the /api/auth routes plus the session middleware used by every API call.
 *
 * - Passwords are stored as scrypt hashes; sessions are random tokens in an HttpOnly cookie
 *   (only a SHA-256 hash of the token is stored in the database). Sessions last 12 hours.
 * - New signups wait for administrator approval; the first administrator comes from
 *   INITIAL_ADMIN_EMAIL / INITIAL_ADMIN_PASSWORD (initializeOwner).
 * - Login/signup/reset requests are rate limited (account-rate-limit.js) and every account
 *   change is written to the security activity log (security.js).
 */

import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { createAccountRateLimiter } from './account-rate-limit.js';
import { SESSION_IDLE_MS, createAuthSecurity, deviceLabel } from './security.js';
import { paymentRequired } from '../billing/subscriptions.js';
import {
  createTwoStepVault,
  newTwoStepSecret,
  qrSvg,
  twoStepSetupUrl,
  verifyTwoStepCode,
} from './two-step.js';
// Session cookie name, session length (12 h, ending sooner after 60 min idle) and password-reset link lifetime (30 min).
const COOKIE = 'venturecore_session';
const SESSION_MS = 12 * 60 * 60 * 1000;
const RESET_MS = 30 * 60 * 1000;
// The same message is shown whether or not the email exists, so accounts cannot be discovered.
const GENERIC_SIGNUP =
  'Your request has been received. New accounts require administrator approval before signing in.';
const GENERIC_RESET =
  'If an active account exists for this email and email delivery is configured, a password reset link will be sent.';
// Request body schemas for /api/auth endpoints.
const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(12, 'Use at least 12 characters for your password.').max(256);
// The access request form on the home page. No password: the login ID and a password are
// emailed when an administrator approves the request.
const signup = z
  .object({
    name: z.string().trim().min(2, 'Enter your full name.').max(120),
    email,
    phone: z
      .string()
      .trim()
      .regex(/^[0-9+\-\s()]{0,20}$/, 'Enter a valid phone number.')
      .default(''),
    company: z.string().trim().min(1, 'Enter the name of your business.').max(180).default(''),
    // Every request is for a new business; people joining one get their login from its owner.
    type: z.literal('new-business').default('new-business'),
    gstin: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^(|[0-9A-Z]{15})$/, 'Enter the 15-character GSTIN, or leave it empty.')
      .default(''),
    message: z.string().trim().max(500).default(''),
  })
  .strict();
// A readable one-time password for an approved request (16 characters).
const temporaryPassword = () => randomBytes(12).toString('base64url');
const login = z
  .object({
    email,
    password: z.string().min(1).max(256),
    code: z.string().max(10).optional(),
  })
  .strict();
// Error code the login page uses to show the authenticator-code field.
const TWO_STEP_REQUIRED = 'TWO_STEP_REQUIRED';
const TWO_STEP_ISSUER = 'Venturecore Workspace';
const twoStepInput = z
  .object({ code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code from your authenticator app.') })
  .strict();
// Staff permission levels (administrators always have full access); a missing value means 'full'.
// 'accounts' is view-only too, and also opens Group finance for the businesses assigned.
// 'owner' (Business owner) has full access to its assigned business and also manages its settings,
// letterhead and Payments & email; it never sees other businesses or the admin pages.
export const STAFF_PERMISSIONS = ['full', 'no-delete', 'view', 'accounts', 'owner'];
const access = z
  .object({
    role: z.enum(['admin', 'staff']),
    status: z.enum(['pending', 'active', 'disabled']),
    organizationIds: z.array(z.string().min(1).max(120)).max(1000),
    permission: z.enum(STAFF_PERMISSIONS).optional(),
    // 'customer' logins pay yearly; 'internal' logins (the group's own staff) do not.
    plan: z.enum(['customer', 'internal']).optional(),
    // Approving a new-business request: create that business and make the requester its owner.
    createBusiness: z.boolean().optional(),
  })
  .strict();
// A login an administrator creates directly (active at once; the administrator shares the password).
const newAccount = z
  .object({
    name: z.string().trim().min(2).max(120),
    email,
    password,
    role: z.enum(['admin', 'staff']),
    organizationIds: z.array(z.string().min(1).max(120)).max(1000),
    permission: z.enum(STAFF_PERMISSIONS).default('full'),
  })
  .strict();
// A login a Business owner makes for its own team: only its own businesses, never owner or admin rights.
const TEAM_PERMISSIONS = ['full', 'no-delete', 'view', 'accounts'];
const teamAccount = z
  .object({
    name: z.string().trim().min(2).max(120),
    email,
    organizationIds: z.array(z.string().min(1).max(120)).min(1).max(1000),
    permission: z.enum(TEAM_PERMISSIONS),
  })
  .strict();
const teamAccess = z
  .object({
    status: z.enum(['active', 'disabled']),
    organizationIds: z.array(z.string().min(1).max(120)).min(1).max(1000),
    permission: z.enum(TEAM_PERMISSIONS),
  })
  .strict();
const tokenHash = (value) => createHash('sha256').update(value).digest('hex');
// scrypt key derivation (memory-hard, so stolen hashes are slow to crack).
function derive(password, salt) {
  return new Promise((resolve, reject) =>
    scrypt(
      password,
      salt,
      64,
      {
        N: 32768,
        r: 8,
        p: 3,
        maxmem: 64 * 1024 * 1024,
      },
      (error, result) => (error ? reject(error) : resolve(result)),
    ),
  );
}
async function hashPassword(password) {
  const salt = randomBytes(16);
  return `scrypt-v1:${salt.toString('hex')}:${(await derive(password, salt)).toString('hex')}`;
}
async function verifyPassword(password, stored) {
  const [version, salt, digest] = stored.split(':');
  if (version !== 'scrypt-v1' || !/^[0-9a-f]{32}$/.test(salt ?? '') || !/^[0-9a-f]{128}$/.test(digest ?? ''))
    return false;
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'hex')), Buffer.from(digest, 'hex'));
}
// The account fields that may be sent to the browser (never the password hash).
function safeUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    company: row.company,
    request: row.access_request ?? null,
    role: row.role,
    status: row.status,
    organizationIds: row.organization_ids,
    permission: row.permission ?? 'full',
    plan: row.plan ?? 'internal',
    paidUntil: row.paid_until ?? null,
    mustChangePassword: Boolean(row.must_change_password),
    twoStepEnabled: Boolean(row.totp_secret),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastLoginAt: row.last_login_at,
  };
}
/**
 * Creates the auth service. Returns { router (mounted at /api/auth), requireSession,
 * requireAdmin, requireTwoStepSetup, twoStepSetupRequired, getSessionUser, initializeOwner, mutationGuard,
 * listUsers, sessionPage, listAudit }.
 */
export function createAuth(db, options = {}) {
  const environment = options.environment ?? process.env;
  const production = options.production ?? environment.NODE_ENV === 'production';
  const now = options.now ?? Date.now;
  const originInput = options.publicOrigin ?? environment.PUBLIC_APP_URL;
  const publicOrigin = originInput ? new URL(originInput).origin : undefined;
  if (production && (!publicOrigin || !publicOrigin.startsWith('https://')))
    throw new Error('Production account access requires an HTTPS PUBLIC_APP_URL.');
  const vault = createTwoStepVault(environment, production);
  // Administrators must use two-step login in production unless ADMIN_TWO_STEP=optional.
  const adminTwoStep = environment.ADMIN_TWO_STEP?.trim() || (production ? 'required' : 'optional');
  if (!['required', 'optional'].includes(adminTwoStep))
    throw new Error('ADMIN_TWO_STEP must be required or optional.');
  const twoStepSetupRequired = (user) =>
    adminTwoStep === 'required' && user?.role === 'admin' && !user.twoStepEnabled;
  const router = express.Router();
  const cookieOptions = {
    httpOnly: true,
    secure: production,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_MS,
  };
  const audit = async (action, userId, actorId, details = {}) =>
    await db.models.auth.audit(randomUUID(), actorId, action, userId, details, new Date(now()).toISOString());
  const security = createAuthSecurity({ db, now, audit, logger: options.logger });
  const accountRateLimit = createAccountRateLimiter({ db, observe: security.observe });
  const userById = async (id) => await db.models.auth.userById(id);
  const userByEmail = async (address) => await db.models.auth.userByEmail(address);
  // --- Sessions ---
  function sessionToken(req) {
    const values = (req.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(`${COOKIE}=`));
    if (values.length !== 1) return undefined;
    const token = values[0].slice(COOKIE.length + 1);
    return /^[a-f0-9]{64}$/.test(token) ? token : undefined;
  }
  async function getSessionUser(req) {
    const token = sessionToken(req);
    if (!token) return null;
    const time = now();
    const row = await db.models.auth.sessionUser(tokenHash(token), time, 'active', time - SESSION_IDLE_MS);
    return row ? safeUser(row) : null;
  }
  // Middleware: 401 unless a valid session cookie is present; puts the user in res.locals.user.
  const requireSession = async (req, res, next) => {
    const user = await getSessionUser(req);
    res.set('Cache-Control', 'no-store');
    if (!user) {
      res.status(401).json({
        error: 'Please sign in to continue.',
      });
      return;
    }
    res.locals.user = user;
    next();
  };
  // Middleware for /api business routes: an administrator who must use two-step login sets it up first.
  const requireTwoStepSetup = (_req, res, next) => {
    if (!twoStepSetupRequired(res.locals.user)) return next();
    res.status(403).json({
      error: 'Administrators must turn on two-step login on My sessions before using the workspace.',
      code: 'TWO_STEP_SETUP_REQUIRED',
    });
  };
  // Middleware for /api business routes: a login with an emailed password chooses its own first.
  const requirePasswordChanged = (_req, res, next) => {
    if (!res.locals.user?.mustChangePassword) return next();
    res.status(403).json({
      error: 'Choose a new password before using the workspace.',
      code: 'PASSWORD_CHANGE_REQUIRED',
    });
  };
  // Middleware: 403 unless the signed-in user is an administrator.
  const requireAdmin = (_req, res, next) => {
    if (res.locals.user?.role !== 'admin') {
      res.status(403).json({
        error: 'Administrator access is required.',
      });
      return;
    }
    next();
  };
  const rateLimit = (scope) => accountRateLimit.middleware(scope);
  // Cross-site request protection: changes must be JSON and come from this website's own origin.
  const mutationGuard = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      next();
      return;
    }
    if (req.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      res.status(415).json({
        error: 'Use application/json for account changes.',
      });
      return;
    }
    const origin = req.get('Origin');
    const expected = publicOrigin ?? `${req.protocol}://${req.get('host')}`;
    if ((origin && origin !== expected) || req.get('Sec-Fetch-Site') === 'cross-site') {
      res.status(403).json({
        error: 'Account changes must come from this website.',
      });
      return;
    }
    next();
  };
  router.use(mutationGuard);
  // Creates the first administrator from INITIAL_ADMIN_* settings. If that email already belongs to an
  // active administrator nothing changes (the password is never reset); any other existing account is an error.
  async function initializeOwner() {
    const configuredEmail = environment.INITIAL_ADMIN_EMAIL;
    const configuredPassword = environment.INITIAL_ADMIN_PASSWORD;
    if (!configuredEmail && !configuredPassword) return null;
    if (!configuredEmail || !configuredPassword)
      throw new Error(
        'Set both INITIAL_ADMIN_EMAIL and INITIAL_ADMIN_PASSWORD to provision the first owner.',
      );
    const address = email.parse(configuredEmail);
    password.parse(configuredPassword);
    const existing = await userByEmail(address);
    if (existing) {
      if (existing.role !== 'admin' || existing.status !== 'active')
        throw new Error(
          'INITIAL_ADMIN_EMAIL belongs to an existing non-administrator account; choose an unused owner email.',
        );
      return safeUser(existing);
    }
    const hash = await hashPassword(configuredPassword);
    const timestamp = new Date(now()).toISOString();
    const id = randomUUID();
    return db.transaction(async () => {
      const inserted = await db.models.auth.insertUser(
        id,
        environment.INITIAL_ADMIN_NAME?.trim().slice(0, 120) || 'Workspace administrator',
        address,
        '',
        hash,
        'admin',
        'active',
        '[]',
        timestamp,
        timestamp,
      );
      const initialized = await userByEmail(address);
      if (initialized.role !== 'admin' || initialized.status !== 'active')
        throw new Error(
          'INITIAL_ADMIN_EMAIL belongs to an existing non-administrator account; choose an unused owner email.',
        );
      if (inserted.changes) await audit('owner-provisioned', initialized.id, null);
      return safeUser(initialized);
    });
  }

  // --- Routes: /api/auth/... ---
  router.get('/me', async (req, res) =>
    res.json({
      user: await getSessionUser(req),
      signupEnabled: true,
      passwordResetEnabled: Boolean(options.sendPasswordReset),
    }),
  );
  router.post('/signup', rateLimit('signup'), async (req, res) => {
    const input = signup.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({
        error: input.error.issues[0].message,
      });
      return;
    }
    // Unusable until approval sets a real password.
    const hash = await hashPassword(randomBytes(32).toString('hex'));
    await db.transaction(async () => {
      if (await userByEmail(input.data.email)) return;
      const timestamp = new Date(now()).toISOString();
      const id = randomUUID();
      const inserted = await db.models.auth.insertUser(
        id,
        input.data.name,
        input.data.email,
        input.data.company,
        hash,
        'staff',
        'pending',
        [],
        timestamp,
        timestamp,
      );
      const { phone, type, gstin, message } = input.data;
      if (inserted.changes) await db.models.auth.saveAccessRequest({ phone, type, gstin, message }, id);
      if (inserted.changes) await audit('signup-requested', id, null);
    });
    res.status(202).json({
      message: GENERIC_SIGNUP,
    });
  });
  router.post('/login', rateLimit('login'), async (req, res) => {
    const input = login.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({
        error: 'Enter a valid email and password.',
      });
      return;
    }
    const row = await userByEmail(input.data.email);
    const matches = row
      ? await verifyPassword(input.data.password, row.password_hash)
      : (await derive(input.data.password, Buffer.alloc(16)), false);
    if (matches && row.status === 'active' && row.totp_secret && !input.data.code) {
      res.status(401).json({
        error: 'Enter the 6-digit code from your authenticator app.',
        code: TWO_STEP_REQUIRED,
      });
      return;
    }
    const token = randomBytes(32).toString('hex');
    let newDevice = null;
    // A known password mismatch cannot create a session and must not acquire the
    // exclusive workspace transaction used for successful account changes.
    const authenticated = !matches
      ? null
      : await db.transaction(async () => {
          // Password hashing happens outside the transaction. Recheck current access
          // while holding the write snapshot before creating a session.
          const latest = row && (await userById(row.id));
          if (
            !matches ||
            !latest ||
            latest.status !== 'active' ||
            latest.password_hash !== row?.password_hash
          )
            return null;
          if (latest.totp_secret) {
            const secret = vault.open(latest.totp_secret);
            const step = secret
              ? verifyTwoStepCode(secret, input.data.code, now(), latest.totp_last_step ?? -1)
              : null;
            if (step === null || !(await db.models.auth.useTwoStepCode(step, latest.id)).changes)
              return { codeRejected: true };
          }
          const oldToken = sessionToken(req);
          if (oldToken) await db.models.auth.deleteSession(tokenHash(oldToken));
          await db.models.auth.deleteExpiredSessions(now());
          const device = deviceLabel(req.get('user-agent'));
          await security.insertSession(tokenHash(token), row.id, now() + SESSION_MS, now(), device);
          // Only accounts that signed in before get an alert; their first device is just remembered.
          const known = latest.known_devices ?? [];
          if (!known.includes(device)) {
            await db.models.auth.rememberDevice(device, row.id);
            if (latest.last_login_at) newDevice = device;
          }
          await db.models.auth.setLastLogin(new Date(now()).toISOString(), row.id);
          await audit('login', row.id, row.id);
          return safeUser(await userById(row.id));
        });
    if (authenticated?.codeRejected) {
      await accountRateLimit.recordLoginFailure(req.accountAttempt, row.id);
      res.status(401).json({
        error: 'That code is not valid. Enter the newest code from your authenticator app.',
        code: TWO_STEP_REQUIRED,
      });
      return;
    }
    if (!authenticated) {
      await accountRateLimit.recordLoginFailure(req.accountAttempt, row?.id ?? null);
      res.status(401).json({
        error:
          'Sign-in unsuccessful. Check your credentials and ask an administrator if your account is awaiting approval.',
      });
      return;
    }
    res.cookie(COOKIE, token, cookieOptions);
    if (newDevice && options.sendLoginAlert)
      try {
        await options.sendLoginAlert({
          to: authenticated.email,
          name: authenticated.name,
          device: newDevice,
          at: new Date(now()).toISOString(),
        });
      } catch (error) {
        options.logger?.error?.('login_alert_email_failed', { error });
      }
    res.json({ user: authenticated });
  });
  router.post('/logout', async (req, res) => {
    const token = sessionToken(req);
    if (token) await db.models.auth.deleteSession(tokenHash(token));
    res.clearCookie(COOKIE, {
      ...cookieOptions,
      maxAge: undefined,
    });
    res.json({
      message: 'Signed out.',
    });
  });
  // Password reset: emails a one-time link (only when email sending is configured).
  router.post('/forgot-password', rateLimit('forgot'), async (req, res) => {
    const input = z
      .object({
        email,
      })
      .strict()
      .safeParse(req.body);
    if (!input.success) {
      res.status(400).json({
        error: 'Enter a valid email.',
      });
      return;
    }
    const user = await userByEmail(input.data.email);
    if (user?.status === 'active' && options.sendPasswordReset) {
      const token = randomBytes(32).toString('hex');
      const created = await db.transaction(async () => {
        if ((await userById(user.id))?.status !== 'active') return false;
        await db.models.auth.deleteExpiredResets(now());
        await db.models.auth.insertReset(tokenHash(token), user.id, now() + RESET_MS, now());
        return true;
      });
      if (!created) {
        res.status(202).json({ message: GENERIC_RESET });
        return;
      }
      try {
        await options.sendPasswordReset({
          to: user.email,
          name: user.name,
          token,
        });
        await audit('password-reset-requested', user.id, null);
      } catch {
        await db.models.auth.deleteReset(tokenHash(token));
        await audit('password-reset-delivery-failed', user.id, null);
      }
    }
    res.status(202).json({
      message: GENERIC_RESET,
    });
  });
  router.post('/reset-password', rateLimit('reset'), async (req, res) => {
    const input = z
      .object({
        token: z.string().regex(/^[a-f0-9]{64}$/),
        password,
      })
      .strict()
      .safeParse(req.body);
    if (!input.success) {
      res.status(400).json({
        error: 'Use a valid reset link and a password with at least 12 characters.',
      });
      return;
    }
    const digest = tokenHash(input.data.token);
    const current = await db.models.auth.findValidReset(digest, now());
    if (!current || (await userById(current.user_id))?.status !== 'active') {
      res.status(400).json({
        error: 'This reset link has expired or has already been used.',
      });
      return;
    }
    const hash = await hashPassword(input.data.password);
    if (
      !(await db.transaction(async () => {
        const consumed = await db.models.auth.consumeReset(digest, now(), 'active');
        if (!consumed.changes) {
          res.status(400).json({
            error: 'This reset link has expired or has already been used.',
          });
          return false;
        }
        await db.models.auth.updatePassword(hash, new Date(now()).toISOString(), current.user_id);
        await db.models.auth.deleteUserResets(current.user_id);
        await db.models.auth.deleteUserSessions(current.user_id);
        await audit('password-reset-completed', current.user_id, current.user_id);
        return true;
      }))
    )
      return;
    res.clearCookie(COOKIE, {
      ...cookieOptions,
      maxAge: undefined,
    });
    res.json({
      message: 'Password updated. Please sign in with your new password.',
    });
  });
  // --- Team access (administrators): list accounts, approve/disable, assign businesses ---
  router.get('/users', requireSession, requireAdmin, async (_req, res) => {
    const rows = await db.models.auth.listUsers();
    res.json(rows.map(safeUser));
  });
  router.post('/users', requireSession, requireAdmin, async (req, res) => {
    const input = newAccount.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: input.error.issues[0].message });
    const { name, role, password: initialPassword } = input.data;
    const address = input.data.email;
    const organizationIds = [...new Set(input.data.organizationIds)];
    if (role === 'staff' && organizationIds.length === 0)
      return res.status(400).json({ error: 'Assign at least one organization to a staff login.' });
    for (const id of organizationIds)
      if (!(await db.models.organizations.findById(id)))
        return res.status(400).json({ error: 'One or more organizations no longer exist.' });
    const hash = await hashPassword(initialPassword);
    const id = randomUUID();
    const permission = role === 'admin' ? 'full' : input.data.permission;
    const created = await db.transaction(async () => {
      if (await userByEmail(address)) return false;
      const timestamp = new Date(now()).toISOString();
      await db.models.auth.insertUser(
        id,
        name,
        address,
        '',
        hash,
        role,
        'active',
        organizationIds,
        timestamp,
        timestamp,
      );
      await db.models.auth.updateAccess(role, 'active', organizationIds, permission, timestamp, id);
      await audit('account-created', id, res.locals.user.id, { role, organizationIds, permission });
      return true;
    });
    if (!created) return res.status(409).json({ error: 'A login with this email already exists.' });
    res.status(201).json(safeUser(await userById(id)));
  });
  router.patch('/users/:id', requireSession, requireAdmin, async (req, res) => {
    const input = access.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({
        error: 'Choose a valid role, status and organization list.',
      });
      return;
    }
    const target = await userById(String(req.params.id));
    if (!target) {
      res.status(404).json({
        error: 'Account not found.',
      });
      return;
    }
    const actor = res.locals.user;
    if (target.id === actor.id && (input.data.role !== 'admin' || input.data.status !== 'active')) {
      res.status(409).json({
        error: 'You cannot disable or demote your own administrator account.',
      });
      return;
    }
    let organizationIds = [...new Set(input.data.organizationIds)];
    const createBusiness =
      input.data.createBusiness === true &&
      target.status === 'pending' &&
      input.data.status === 'active' &&
      input.data.role === 'staff' &&
      target.access_request?.type === 'new-business' &&
      Boolean(target.company) &&
      typeof options.createRequestedBusiness === 'function';
    if (input.data.createBusiness && !createBusiness) {
      res.status(400).json({ error: 'Only a pending request for a new business can create one.' });
      return;
    }
    if (
      !createBusiness &&
      input.data.status === 'active' &&
      input.data.role === 'staff' &&
      organizationIds.length === 0
    ) {
      res.status(400).json({
        error: 'Assign at least one organization to an active staff account.',
      });
      return;
    }
    for (const id of organizationIds) {
      if (!(await db.models.organizations.findById(id))) {
        res.status(400).json({
          error: 'One or more organizations no longer exist.',
        });
        return;
      }
    }
    // Approving a request sets a fresh password, which is emailed with the login ID.
    const issuedPassword =
      target.status === 'pending' && input.data.status === 'active' ? temporaryPassword() : null;
    const issuedHash = issuedPassword ? await hashPassword(issuedPassword) : null;
    let approved = false;
    if (
      !(await db.transaction(async () => {
        const currentActor = await userById(actor.id);
        const currentTarget = await userById(target.id);
        if (currentActor?.status !== 'active' || currentActor.role !== 'admin') {
          res.status(403).json({
            error: 'Administrator access is required.',
          });
          return false;
        }
        const admins = await db.models.auth.countUsers('admin', 'active');
        if (
          currentTarget.role === 'admin' &&
          currentTarget.status === 'active' &&
          (input.data.role !== 'admin' || input.data.status !== 'active') &&
          admins.count <= 1
        ) {
          res.status(409).json({
            error: 'Keep at least one active administrator.',
          });
          return false;
        }
        const currentPermission = currentTarget.permission ?? 'full';
        let permission = input.data.permission ?? currentPermission;
        if (createBusiness) {
          if (currentTarget.status !== 'pending') {
            res.status(409).json({ error: 'This request was already handled. Refresh the page.' });
            return false;
          }
          const business = await options.createRequestedBusiness(currentTarget);
          organizationIds = [business.id];
          permission = 'owner';
        }
        const plan = input.data.plan ?? currentTarget.plan ?? 'internal';
        if (plan !== (currentTarget.plan ?? 'internal')) await db.models.auth.setPlan(plan, target.id);
        await db.models.auth.updateAccess(
          input.data.role,
          input.data.status,
          organizationIds,
          permission,
          new Date(now()).toISOString(),
          target.id,
        );
        if (
          currentTarget.status !== input.data.status ||
          currentTarget.role !== input.data.role ||
          currentPermission !== permission ||
          JSON.stringify(currentTarget.organization_ids) !== JSON.stringify(organizationIds)
        ) {
          await db.models.auth.deleteUserSessions(target.id);
          await db.models.auth.deleteUserResets(target.id);
        }
        if (issuedHash && currentTarget.status === 'pending' && input.data.status === 'active') {
          await db.models.auth.updatePassword(issuedHash, new Date(now()).toISOString(), target.id, true);
          approved = true;
        }
        await audit('access-updated', target.id, actor.id, {
          before: {
            role: currentTarget.role,
            status: currentTarget.status,
            organizationIds: currentTarget.organization_ids,
            permission: currentPermission,
          },
          after: {
            ...input.data,
            organizationIds,
            permission,
            plan,
          },
        });
        return true;
      }))
    )
      return;
    const account = safeUser(await userById(target.id));
    if (!approved) return res.json(account);
    // The administrator also sees the password once, to share it if the email cannot be sent.
    let emailed = false;
    if (options.sendAccountApproved)
      try {
        await options.sendAccountApproved({
          to: account.email,
          name: account.name,
          password: issuedPassword,
          plan: account.plan,
        });
        emailed = true;
      } catch (error) {
        options.logger?.error?.('account_approval_email_failed', { error });
      }
    res.json({ ...account, approval: { password: issuedPassword, emailed } });
  });

  // --- My team (Business owners): logins for the owner's own businesses only ---
  // A team member is a staff login, not the owner, whose every business is one of the owner's.
  const inTeam = (owner, row) =>
    row.id !== owner.id &&
    row.role === 'staff' &&
    (row.permission ?? 'full') !== 'owner' &&
    row.organization_ids.length > 0 &&
    row.organization_ids.every((id) => owner.organizationIds.includes(id));
  const teamView = (row) => {
    const {
      id,
      name,
      email: address,
      status,
      organizationIds,
      permission,
      plan,
      createdAt,
      lastLoginAt,
    } = safeUser(row);
    return { id, name, email: address, status, organizationIds, permission, plan, createdAt, lastLoginAt };
  };
  const listTeam = async (owner) =>
    (await db.models.auth.listUsers()).filter((row) => inTeam(owner, row)).map(teamView);
  const requireOwner = (_req, res, next) => {
    const user = res.locals.user;
    if (user?.role !== 'staff' || user.permission !== 'owner' || user.status !== 'active')
      return res.status(403).json({ error: 'Only a Business owner can manage its team.' });
    if (user.mustChangePassword || paymentRequired(user, now()))
      return res
        .status(403)
        .json({ error: 'Choose your password and renew your plan before adding your team.' });
    next();
  };
  const ownBusinesses = (owner, ids) => {
    const unique = [...new Set(ids)];
    return unique.every((id) => owner.organizationIds.includes(id)) ? unique : null;
  };
  router.get('/team', requireSession, requireOwner, async (_req, res) => {
    res.json(await listTeam(res.locals.user));
  });
  router.post('/team', requireSession, requireOwner, async (req, res) => {
    const input = teamAccount.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: input.error.issues[0].message });
    const owner = res.locals.user;
    const organizationIds = ownBusinesses(owner, input.data.organizationIds);
    if (!organizationIds) return res.status(403).json({ error: 'Choose only your own businesses.' });
    const issuedPassword = temporaryPassword();
    const hash = await hashPassword(issuedPassword);
    const id = randomUUID();
    // Team logins follow the owner's plan: a customer's team pays per login, the group's does not.
    const plan = owner.plan ?? 'internal';
    const created = await db.transaction(async () => {
      if (await userByEmail(input.data.email)) return false;
      const timestamp = new Date(now()).toISOString();
      await db.models.auth.insertUser(
        id,
        input.data.name,
        input.data.email,
        '',
        hash,
        'staff',
        'active',
        organizationIds,
        timestamp,
        timestamp,
      );
      await db.models.auth.updateAccess(
        'staff',
        'active',
        organizationIds,
        input.data.permission,
        timestamp,
        id,
      );
      await db.models.auth.updatePassword(hash, timestamp, id, true);
      if (plan !== 'internal') await db.models.auth.setPlan(plan, id);
      await audit('account-created', id, owner.id, {
        organizationIds,
        permission: input.data.permission,
        plan,
      });
      return true;
    });
    if (!created) return res.status(409).json({ error: 'A login with this email already exists.' });
    let emailed = false;
    if (options.sendAccountApproved)
      try {
        await options.sendAccountApproved({
          to: input.data.email,
          name: input.data.name,
          password: issuedPassword,
          plan,
        });
        emailed = true;
      } catch (error) {
        options.logger?.error?.('team_login_email_failed', { error });
      }
    res
      .status(201)
      .json({ ...teamView(await userById(id)), approval: { password: issuedPassword, emailed } });
  });
  router.patch('/team/:id', requireSession, requireOwner, async (req, res) => {
    const input = teamAccess.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: input.error.issues[0].message });
    const owner = res.locals.user;
    const organizationIds = ownBusinesses(owner, input.data.organizationIds);
    if (!organizationIds) return res.status(403).json({ error: 'Choose only your own businesses.' });
    const updated = await db.transaction(async () => {
      const target = await userById(String(req.params.id));
      if (!target || !inTeam(owner, target)) return null;
      const timestamp = new Date(now()).toISOString();
      await db.models.auth.updateAccess(
        'staff',
        input.data.status,
        organizationIds,
        input.data.permission,
        timestamp,
        target.id,
      );
      // Changed access takes effect at once: the member signs in again.
      await db.models.auth.deleteUserSessions(target.id);
      await audit('access-updated', target.id, owner.id, {
        before: {
          status: target.status,
          organizationIds: target.organization_ids,
          permission: target.permission ?? 'full',
        },
        after: { ...input.data, organizationIds },
      });
      return userById(target.id);
    });
    if (!updated) return res.status(404).json({ error: 'This person is not in your team.' });
    res.json(teamView(updated));
  });

  // --- My sessions and security activity ---
  const currentTokenHash = (req) => {
    const token = sessionToken(req);
    return token ? tokenHash(token) : undefined;
  };
  const noActionFields = (req, res, next) => {
    if (
      !z
        .object({})
        .strict()
        .safeParse(req.body ?? {}).success
    )
      return res.status(400).json({ error: 'This action does not accept additional fields.' });
    next();
  };
  const sessionResult = (res, result) => {
    if (result.signedOut) res.clearCookie(COOKIE, { ...cookieOptions, maxAge: undefined });
    res.json(result);
  };
  router.get('/sessions', requireSession, async (req, res) => {
    res.json(await security.listSessions(res.locals.user, currentTokenHash(req), req.query));
  });
  router.post('/sessions/revoke-others', requireSession, noActionFields, async (req, res) => {
    sessionResult(res, await security.revokeOthers(res.locals.user, currentTokenHash(req)));
  });
  router.post('/sessions/:id/revoke', requireSession, noActionFields, async (req, res) => {
    sessionResult(res, await security.revokeOne(res.locals.user, currentTokenHash(req), req.params.id));
  });
  router.post(
    '/users/:id/revoke-sessions',
    requireSession,
    requireAdmin,
    noActionFields,
    async (req, res) => {
      sessionResult(
        res,
        await security.revokeUserSessions(res.locals.user, currentTokenHash(req), req.params.id),
      );
    },
  );

  // --- Passwords: change your own (current password required) or, as an administrator, set another person's ---
  router.post('/password', requireSession, rateLimit('login'), async (req, res) => {
    const input = z
      .object({ currentPassword: z.string().min(1).max(256), newPassword: password })
      .strict()
      .safeParse(req.body);
    if (!input.success) {
      const issue = input.error.issues.find((item) => item.path[0] === 'newPassword');
      res.status(400).json({ error: issue?.message ?? 'Enter your current password and a new password.' });
      return;
    }
    const user = res.locals.user;
    const row = await userById(user.id);
    if (!row || !(await verifyPassword(input.data.currentPassword, row.password_hash))) {
      res.status(400).json({ error: 'Your current password is incorrect.' });
      return;
    }
    if (await verifyPassword(input.data.newPassword, row.password_hash)) {
      res.status(400).json({ error: 'Choose a new password that is different from your current one.' });
      return;
    }
    const hash = await hashPassword(input.data.newPassword);
    const changed = await db.transaction(async () => {
      const latest = await userById(user.id);
      if (latest?.status !== 'active' || latest.password_hash !== row.password_hash) return false;
      await db.models.auth.updatePassword(hash, new Date(now()).toISOString(), user.id);
      await db.models.auth.deleteUserResets(user.id);
      await db.models.auth.deleteOtherSessions(user.id, currentTokenHash(req));
      await audit('password-changed', user.id, user.id);
      return true;
    });
    if (!changed) {
      res.status(409).json({ error: 'Your password was changed elsewhere. Sign in again, then retry.' });
      return;
    }
    res.json({ message: 'Password changed. Your other sessions were signed out.' });
  });
  router.post('/users/:id/password', requireSession, requireAdmin, async (req, res) => {
    const input = z.object({ password }).strict().safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ error: input.error.issues[0].message });
      return;
    }
    const actor = res.locals.user;
    const target = await userById(String(req.params.id));
    if (!target) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }
    if (target.id === actor.id) {
      res.status(409).json({ error: 'Change your own password from My sessions.' });
      return;
    }
    const hash = await hashPassword(input.data.password);
    const saved = await db.transaction(async () => {
      const currentActor = await userById(actor.id);
      if (currentActor?.status !== 'active' || currentActor.role !== 'admin') return false;
      await db.models.auth.updatePassword(hash, new Date(now()).toISOString(), target.id);
      await db.models.auth.deleteUserResets(target.id);
      await db.models.auth.deleteUserSessions(target.id);
      await audit('password-set-by-admin', target.id, actor.id);
      return true;
    });
    if (!saved) {
      res.status(403).json({ error: 'Administrator access is required.' });
      return;
    }
    res.json({
      message:
        'New password saved and all of their sessions were signed out. Share it privately and ask them to change it after signing in.',
    });
  });

  // --- Two-step login: authenticator-app codes, turned on and off by the account owner ---
  const codeMismatch = 'That code did not match. Check the time on your phone and use the newest code.';
  router.post('/two-step/setup', requireSession, async (_req, res) => {
    const user = res.locals.user;
    if (user.twoStepEnabled) {
      res.status(409).json({ error: 'Two-step login is already on for your account.' });
      return;
    }
    const secret = newTwoStepSecret();
    await db.models.auth.setTwoStepPending(vault.seal(secret), new Date(now()).toISOString(), user.id);
    const url = twoStepSetupUrl(secret, user.email, TWO_STEP_ISSUER);
    res.json({ secret, url, qrSvg: qrSvg(url) });
  });
  router.post('/two-step/enable', requireSession, rateLimit('login'), async (req, res) => {
    const input = twoStepInput.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ error: input.error.issues[0].message });
      return;
    }
    const user = res.locals.user;
    const enabled = await db.transaction(async () => {
      const row = await userById(user.id);
      const pending = vault.open(row?.totp_pending);
      const step = pending ? verifyTwoStepCode(pending, input.data.code, now()) : null;
      if (step === null) return false;
      await db.models.auth.enableTwoStep(row.totp_pending, step, new Date(now()).toISOString(), user.id);
      await audit('two-step-enabled', user.id, user.id);
      return true;
    });
    if (!enabled) {
      res.status(400).json({ error: codeMismatch });
      return;
    }
    res.json({ message: 'Two-step login is on. You will be asked for a code each time you sign in.' });
  });
  router.post('/two-step/disable', requireSession, rateLimit('login'), async (req, res) => {
    const input = twoStepInput.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ error: input.error.issues[0].message });
      return;
    }
    const user = res.locals.user;
    const disabled = await db.transaction(async () => {
      const row = await userById(user.id);
      const secret = vault.open(row?.totp_secret);
      const step = secret
        ? verifyTwoStepCode(secret, input.data.code, now(), row.totp_last_step ?? -1)
        : null;
      if (step === null) return false;
      await db.models.auth.disableTwoStep(new Date(now()).toISOString(), user.id);
      await audit('two-step-disabled', user.id, user.id);
      return true;
    });
    if (!disabled) {
      res.status(400).json({ error: codeMismatch });
      return;
    }
    res.json({ message: 'Two-step login is off.' });
  });
  // Administrator recovery for a person who lost their phone.
  router.post(
    '/users/:id/two-step/remove',
    requireSession,
    requireAdmin,
    noActionFields,
    async (req, res) => {
      const actor = res.locals.user;
      const target = await userById(String(req.params.id));
      if (!target) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }
      if (target.id === actor.id) {
        res.status(409).json({ error: 'Turn off your own two-step login from My sessions.' });
        return;
      }
      const removed = await db.transaction(async () => {
        const currentActor = await userById(actor.id);
        if (currentActor?.status !== 'active' || currentActor.role !== 'admin') return false;
        await db.models.auth.disableTwoStep(new Date(now()).toISOString(), target.id);
        await audit('two-step-removed-by-admin', target.id, actor.id);
        return true;
      });
      if (!removed) {
        res.status(403).json({ error: 'Administrator access is required.' });
        return;
      }
      res.json({
        message: 'Two-step login removed. They can sign in with their password and set it up again.',
      });
    },
  );
  router.get('/audit', requireSession, requireAdmin, async (req, res) => {
    res.json(await security.listAudit(res.locals.user, req.query));
  });
  return {
    router,
    requireSession,
    requireAdmin,
    getSessionUser,
    initializeOwner,
    mutationGuard,
    requireTwoStepSetup,
    requirePasswordChanged,
    twoStepSetupRequired,
    listUsers: async () => (await db.models.auth.listUsers()).map(safeUser),
    listTeam,
    sessionPage: async (req) =>
      security.listSessions(await getSessionUser(req), currentTokenHash(req), req.query),
    listAudit: (user, query) => security.listAudit(user, query),
  };
}
