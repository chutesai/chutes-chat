import trackingQueryParameters from '../src/content/tracking-query-parameters.json';

const trackingParameters = new Set(trackingQueryParameters);

export function isTrackingParameter(parameter: string): boolean {
  const key = parameter.toLowerCase();
  return key.startsWith('utm_') || trackingParameters.has(key);
}

export function hasOnlyTrackingParameters(url: URL): boolean {
  return [...url.searchParams.keys()].every(isTrackingParameter);
}
