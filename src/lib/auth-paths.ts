const routes = {
  session: { backend: '/api/auth/session', website: '/api/auth/website/session' },
  login: { backend: '/api/auth/login', website: '/api/auth/website/login' },
  logout: { backend: '/api/auth/logout', website: '/api/auth/website/logout' },
};

const backendAliases = new Map(Object.values(routes).map(route => [route.website, route.backend]));

// The VM portal imports the same session client but uses its own API host.
declare const __CHUTES_WEBSITE_BUILD__: boolean | undefined;
export function browserAuthPath(operation: keyof typeof routes): string {
  const useWebsitePaths = typeof __CHUTES_WEBSITE_BUILD__ !== 'undefined' && __CHUTES_WEBSITE_BUILD__;
  return useWebsitePaths ? routes[operation].website : routes[operation].backend;
}

/** Accept the three website aliases at the edge while keeping the backend contract stable. */
export function backendAuthPath(pathOrQuery: string): string {
  const queryStart = pathOrQuery.indexOf('?');
  const pathname = queryStart < 0 ? pathOrQuery : pathOrQuery.slice(0, queryStart);
  const backendPath = backendAliases.get(pathname);
  return backendPath ? backendPath + pathOrQuery.slice(pathname.length) : pathOrQuery;
}

export function isSessionReadPath(path: string): boolean {
  return backendAuthPath(path) === routes.session.backend;
}
