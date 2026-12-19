import historicalModelRedirects from '../src/content/historical-model-redirects.json';
import historicalModelViewRedirects from '../src/content/historical-model-view-redirects.json';

import { hasOnlyTrackingParameters } from './legacy-tracking';

const destinations = new Map(Object.entries(historicalModelRedirects));
const viewDestinations = new Map(Object.entries(historicalModelViewRedirects));

export function historicalModelRedirect(method: string, url: URL): Response | undefined {
  if (method !== 'GET' && method !== 'HEAD') return;
  const source = url.pathname.replace(/\/$/, '');
  // Only exact archived read-only views may take precedence over the legacy app.
  const viewDestination = viewDestinations.get(source + url.search);
  if (viewDestination) return new Response(null, { status: 301, headers: { location: viewDestination } });
  if (!hasOnlyTrackingParameters(url)) return;
  const destination = destinations.get(source);
  if (destination) return new Response(null, { status: 301, headers: { location: destination + url.search } });
}
