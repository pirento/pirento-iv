/**
 * Admin panel (views/admin/*.ejs): approves or declines access requests and changes a login's
 * plan, through PATCH /api/auth/users/:id. An approval shows the emailed password once.
 * Businesses page: deletes a customer business (DELETE /api/organizations/:id).
 */

import { api, sendJson, showError, showToast, setBusy } from '../core/api.js';
import { getPageData } from '../core/page.js';

const people = new Map(getPageData().people.map((person) => [person.id, person]));

for (const card of document.querySelectorAll('[data-request]')) {
  const form = card.querySelector('[data-approve-form]');
  const create = form.elements.createBusiness;
  const syncJoin = () => {
    form.querySelector('[data-join]').hidden = Boolean(create?.checked);
  };
  create?.addEventListener('change', syncJoin);
  const send = async (button, body, busyText) => {
    showError(form, '');
    setBusy(button, true, busyText);
    try {
      return await api(`/auth/users/${encodeURIComponent(card.dataset.request)}`, sendJson('PATCH', body));
    } catch (error) {
      showError(form, error.message);
      setBusy(button, false);
      return null;
    }
  };
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const createBusiness = Boolean(create?.checked);
    const saved = await send(
      form.querySelector('[type="submit"]'),
      {
        role: 'staff',
        status: 'active',
        plan: form.elements.plan.value,
        ...(createBusiness
          ? { createBusiness: true, organizationIds: [] }
          : {
              organizationIds: [form.elements.organizationId.value],
              permission: form.elements.permission.value,
            }),
      },
      'Approving…',
    );
    if (!saved) return;
    const { password, emailed } = saved.approval ?? {};
    const done = document.createElement('div');
    done.className = 'alert alert-success';
    done.setAttribute('role', 'status');
    done.textContent = `${saved.name} is approved${createBusiness ? ' and their business is created' : ''}. ${
      emailed
        ? 'The login ID and password were emailed.'
        : 'The email could not be sent: share the login yourself.'
    } Password, shown once: ${password}`;
    form.replaceWith(done);
  });
  card.querySelector('[data-decline]').addEventListener('click', async (event) => {
    if (!confirm('Decline this request? The person cannot sign in.')) return;
    const saved = await send(
      event.currentTarget,
      { role: 'staff', status: 'disabled', organizationIds: [] },
      'Declining…',
    );
    if (saved) card.remove();
  });
}

for (const select of document.querySelectorAll('[data-plan]')) {
  select.addEventListener('change', async () => {
    const row = select.closest('[data-login]');
    const person = people.get(row.dataset.login);
    select.disabled = true;
    try {
      await api(
        `/auth/users/${encodeURIComponent(person.id)}`,
        sendJson('PATCH', {
          role: person.role,
          status: person.status,
          organizationIds: person.organizationIds,
          permission: person.permission,
          plan: select.value,
        }),
      );
      person.plan = select.value;
      showToast(`${person.name} is now on the ${select.value} plan.`);
    } catch (error) {
      select.value = person.plan;
      showToast(error.message, 'error');
    } finally {
      select.disabled = false;
    }
  });
}

for (const button of document.querySelectorAll('[data-delete-business]'))
  button.addEventListener('click', async () => {
    if (!confirm(`Delete ${button.dataset.name}? Its contacts, products and formats are removed too.`))
      return;
    setBusy(button, true, 'Deleting…');
    try {
      await api(`/organizations/${encodeURIComponent(button.dataset.deleteBusiness)}`, sendJson('DELETE'));
      button.closest('tr').remove();
      showToast('Business deleted.');
    } catch (error) {
      showToast(error.message, 'error');
      setBusy(button, false);
    }
  });
