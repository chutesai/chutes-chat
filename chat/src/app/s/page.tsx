import { ShareViewer } from '@/components/share/share-viewer'
import { shareIdFromPath } from '@/lib/share-path'

/**
 * A shared chat, decrypted in the browser: `/s/<id>#k=<key>`. The id comes from the path; the key from the fragment,
 * which never reaches a server. The root sends only share paths here (app/root.tsx).
 */
export default function SharedChatPage({ pathname }: { pathname: string }) {
  return <ShareViewer shareId={shareIdFromPath(pathname) ?? ''} />
}
