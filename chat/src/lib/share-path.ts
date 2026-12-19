/** The share id of `/s/<id>` (the chat Worker serves the share page for every such path); null for anything else. */
export function shareIdFromPath(pathname: string): string | null {
  const match = /^\/s\/([^/]+)\/?$/.exec(pathname)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return null
  }
}
