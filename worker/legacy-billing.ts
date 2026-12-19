import { isTrackingParameter } from './legacy-tracking';

const billingBookmarks = new Set([
  '/app/api/billing-balance',
  '/app/api/invoices',
  '/app/api/payments',
  '/app/settings/billing',
]);

/**
 * The legacy app's billing page and its aliases go to the Billing page, whatever the query. A legacy Stripe return
 * (`session_id`, `success`, `canceled`, `stripe_return`, …) needs nothing more: the billing service's webhook has
 * already credited a completed checkout. Only tracking keys are kept; the Stripe keys are dropped.
 */
export function legacyBillingRedirect(method: string, url: URL): Response | undefined {
  if (method !== 'GET' && method !== 'HEAD') return;
  if (!billingBookmarks.has(url.pathname.replace(/\/$/, ''))) return;
  const kept = new URLSearchParams();
  for (const [key, value] of url.searchParams) if (isTrackingParameter(key)) kept.append(key, value);
  const search = kept.toString();
  return new Response(null, {
    status: 308,
    headers: {
      location: `/account/billing/${search ? `?${search}` : ''}`,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}
