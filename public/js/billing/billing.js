/** Plan & billing page (views/billing/index.ejs): starts a Razorpay payment for the yearly plan. */

import { api, sendJson, showError, setBusy } from '../core/api.js';

const form = document.getElementById('billing-form');
form?.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(form, '');
  const button = form.querySelector('[type="submit"]');
  if (!button) return;
  setBusy(button, true, 'Opening Razorpay…');
  try {
    const { url } = await api('/billing/checkout', sendJson('POST', {}));
    location.assign(url);
  } catch (error) {
    showError(form, error.message);
    setBusy(button, false);
  }
});
