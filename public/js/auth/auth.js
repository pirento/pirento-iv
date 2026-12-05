/**
 * Login / forgot-password / reset-password / change-password page (views/auth/index.ejs) and the Request access form
 * on the home page (views/home/index.ejs).
 * Shows/hides the password and submits the form to /api/auth/<mode>, then redirects or shows the result.
 * When two-step login is on, the server asks for the authenticator code and the field is shown.
 */

import { api, sendJson, formValues, showError, setBusy } from '../core/api.js';
import { getPageData, safeReturn, rememberToast } from '../core/page.js';
const data = getPageData();
const form = document.getElementById('auth-form');
const mode = form.dataset.mode;
document.querySelector('[data-password-toggle]')?.addEventListener('click', (event) => {
  const field = form.elements.password;
  const visible = field.type === 'password';
  field.type = visible ? 'text' : 'password';
  event.currentTarget.textContent = visible ? 'Hide' : 'Show';
  event.currentTarget.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
});
// Request form on the home page: a new business needs its name, and may give its GSTIN.
function syncRequestType() {
  const newBusiness = form.elements.type?.value === 'new-business';
  form.elements.company.required = newBusiness;
  form.querySelector('[data-company-label]').innerHTML = newBusiness
    ? 'New business name'
    : 'Business name <span class="optional">(optional)</span>';
  form.querySelector('[data-gstin-field]').hidden = !newBusiness;
}
if (mode === 'signup') {
  syncRequestType();
  form.addEventListener('change', (event) => {
    if (event.target.name === 'type') syncRequestType();
  });
  form.elements.gstin.addEventListener('input', (event) => {
    event.target.value = event.target.value.toUpperCase();
  });
}
document.querySelector('[data-sign-out]')?.addEventListener('click', async () => {
  await api('/auth/logout', sendJson('POST', {})).catch(() => {});
  location.replace('/login');
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(form, '');
  const values = formValues(form);
  if (values.confirmPassword !== undefined && values.confirmPassword !== values.password)
    return showError(form, 'Both passwords must match.');
  const button = form.querySelector('[type="submit"]');
  setBusy(button, true, 'Please wait…');
  try {
    let payload;
    if (mode === 'login')
      payload = {
        email: values.email,
        password: values.password,
        ...(values.code ? { code: values.code } : {}),
      };
    if (mode === 'signup')
      payload = {
        name: values.name,
        email: values.email,
        phone: values.phone,
        company: values.company,
        type: values.type,
        gstin: values.gstin,
        message: values.message,
      };
    if (mode === 'forgot-password') payload = { email: values.email };
    if (mode === 'reset-password') payload = { token: data.token, password: values.password };
    if (mode === 'change-password')
      payload = { currentPassword: values.currentPassword, newPassword: values.password };
    const result = await api(
      mode === 'change-password' ? '/auth/password' : `/auth/${mode}`,
      sendJson('POST', payload),
    );
    if (mode === 'login') {
      // An emailed password is replaced by the person's own before anything else.
      location.replace(result.user?.mustChangePassword ? '/change-password' : safeReturn(data.returnTo, '/'));
      return;
    }
    if (mode === 'change-password') {
      rememberToast('Your password is saved.');
      location.replace('/');
      return;
    }
    if (mode === 'reset-password') {
      rememberToast(result.message);
      location.replace('/login');
      return;
    }
    const notice = form.querySelector('[data-auth-success]');
    notice.textContent = result.message;
    notice.hidden = false;
    form.reset();
    if (mode === 'signup') syncRequestType();
  } catch (error) {
    if (mode === 'login' && error.code === 'TWO_STEP_REQUIRED') {
      form.querySelector('[data-two-step]').hidden = false;
      form.elements.code.required = true;
      form.elements.code.value = '';
      form.elements.code.focus();
    }
    showError(form, error.message);
  } finally {
    setBusy(button, false);
  }
});
