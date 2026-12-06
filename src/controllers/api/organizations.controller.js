/**
 * Businesses API (/api/organizations). Staff see only their assigned businesses.
 * Administrators create, edit and delete any business. A Business owner login edits its own
 * businesses, adds new ones (independent, owned by that login) and deletes the ones made for it.
 * The group's own businesses (not made for a customer) are never deleted.
 * A new business gets the default invoice formats (models/workspace-seed.js) and its document
 * number prefixes must be unique.
 */

import { randomUUID } from 'node:crypto';
import { HttpError } from '../../middleware/errors.js';
import { isIndependentBusiness, organizationGateway } from '../../../shared/business-identity.js';
import { billingProfileFor } from '../../../shared/billing-presets.js';
import { transaction } from '../../config/database.js';
import { seedDefaultFormat } from '../../models/workspace-seed.js';
import { organizationSchema } from '../../services/validation/validation.js';
export function createController(context) {
  const { db, auth, online, now, getOrganization, assertPrefixesAvailable } = context;
  return {
    // GET /api/organizations
    list: async (_req, res) => {
      const user = res.locals.user;
      const rows = await db.models.organizations.list();
      res.json(
        auth && user?.role !== 'admin' ? rows.filter((org) => user?.organizationIds.includes(org.id)) : rows,
      );
    },
    // POST /api/organizations
    create: async (req, res) => {
      const input = organizationSchema.parse(req.body);
      const organization = await transaction(db, async () => {
        await assertPrefixesAvailable(input);
        const user = res.locals.user;
        const owner = auth && user?.role !== 'admin';
        const base = {
          ...input,
          id: randomUUID(),
          // A customer's own business: independent (its own keys and email) and deletable by that login.
          ...(owner ? { businessType: 'independent', createdForUserId: user.id } : {}),
        };
        const profile = billingProfileFor(base);
        const result = {
          ...base,
          billingProfile: profile,
          enableProductSelection: input.enableProductSelection ?? profile === 'ecosystem',
        };
        await db.models.organizations.insert(result);
        await seedDefaultFormat(db, result, now().toISOString());
        if (owner)
          await db
            .collection('auth_users')
            .updateOne({ id: user.id }, { $addToSet: { organization_ids: result.id } }, db.options());
        return result;
      });
      res.status(201).json(organization);
    },
    // PUT /api/organizations/:id
    update: async (req, res) => {
      const input = organizationSchema.parse(req.body);
      const organization = await transaction(db, async () => {
        const current = await getOrganization(req.params.id);
        await assertPrefixesAvailable(input, current.id);
        const result = {
          ...current,
          ...input,
          id: current.id,
        };
        // Division or independent decides whether the company's shared gateway and email keys apply,
        // so only an administrator may change it (a Business owner edits everything else).
        if (auth && res.locals.user?.role !== 'admin') result.businessType = current.businessType;
        if (
          organizationGateway(result) !== organizationGateway(current) ||
          isIndependentBusiness(result) !== isIndependentBusiness(current)
        ) {
          const rows = await db.models.documents.list(current.id);
          for (const row of rows) await online.assertManualChangesAllowed(row.id);
        }
        if (current.id === 'shri-sarraf') result.businessType = 'independent';
        await db.models.organizations.save(result);
        return result;
      });
      res.json(organization);
    },
    // DELETE /api/organizations/:id
    remove: async (req, res) => {
      const user = res.locals.user;
      await transaction(db, async () => {
        const current = await getOrganization(req.params.id);
        if (!current.createdForUserId)
          throw new HttpError(409, "The group's own businesses are kept and cannot be deleted.");
        if (auth && user?.role !== 'admin' && user.organizationIds.length < 2)
          throw new HttpError(409, 'This is your only business. Add another business before deleting it.');
        // GST law requires keeping issued invoices and receipts, so only a business without them goes.
        for (const name of ['documents', 'payments', 'credit_notes', 'expenses'])
          if (await db.collection(name).countDocuments({ organizationId: current.id }, db.options()))
            throw new HttpError(
              409,
              'This business has invoices, receipts, notes or expenses, which must be kept for GST. It cannot be deleted.',
            );
        for (const name of [
          'customers',
          'catalog',
          'formats',
          'business_products',
          'letterheads',
          'stock_adjustments',
          'sequences',
          'recurring_invoice_schedules',
        ])
          await db.collection(name).deleteMany({ organizationId: current.id }, db.options());
        await db.collection('payment_reminder_policies').deleteOne({ _id: current.id }, db.options());
        await db
          .collection('auth_users')
          .updateMany(
            { organization_ids: current.id },
            { $pull: { organization_ids: current.id } },
            db.options(),
          );
        await db.models.organizations.remove(current.id);
      });
      res.json({ ok: true });
    },
  };
}
