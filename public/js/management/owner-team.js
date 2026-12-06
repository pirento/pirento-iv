/**
 * Business owner's team page (views/team/owner.ejs): creates a login for the owner's own
 * businesses (POST /api/auth/team, shows the emailed password once) and changes a member's
 * access, businesses or status (PATCH /api/auth/team/:id).
 */

import { api, sendJson, showError, setBusy, showToast } from '../core/api.js';

const values = (form) => ({
  ...Object.fromEntries(
    [...form.elements]
      .filter((field) => field.name && field.name !== 'organizationIds' && field.type !== 'submit')
      .map((field) => [field.name, field.value.trim()]),
  ),
  organizationIds: [...form.elements]
    .filter((field) => field.name === 'organizationIds' && (field.type === 'hidden' || field.checked))
    .map((field) => field.value),
});

const create = document.querySelector('[data-team-form]');
create?.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(create, '');
  const issued = create.querySelector('[data-team-issued]');
  issued.hidden = true;
  const input = values(create);
  if (!input.organizationIds.length) return showError(create, 'Choose at least one business.');
  const button = create.querySelector('[type="submit"]');
  setBusy(button, true, 'Creating…');
  try {
    const member = await api('/auth/team', sendJson('POST', input));
    issued.textContent = `${member.name} can now sign in. ${
      member.approval.emailed ? 'The login ID and password were emailed.' : 'The email could not be sent.'
    } Password, shown once: ${member.approval.password}`;
    issued.hidden = false;
    create.reset();
  } catch (error) {
    showError(create, error.message);
  } finally {
    setBusy(button, false);
  }
});

for (const form of document.querySelectorAll('[data-member]'))
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError(form, '');
    const input = values(form);
    if (!input.organizationIds.length) return showError(form, 'Choose at least one business.');
    const button = form.querySelector('[type="submit"]');
    setBusy(button, true, 'Saving…');
    try {
      await api(`/auth/team/${encodeURIComponent(form.dataset.member)}`, sendJson('PATCH', input));
      showToast('Team member saved.');
    } catch (error) {
      showError(form, error.message);
    } finally {
      setBusy(button, false);
    }
  });
