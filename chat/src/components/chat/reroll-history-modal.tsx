import React, { memo, useEffect, useMemo, useState } from 'react'
import { ArrowRight, Check, GitBranch } from 'lucide-react'
import { shortModelName } from '@/lib/chutes-pricing'
import { useIsStreaming, useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { loadSiblings, switchBranch } from '@/lib/stores/messageOperations'
import { getActivePath, getSiblingIds } from '@/lib/utils/messageGraph'
import { extractThinkingContent } from '@/lib/utils/thinkingContent'
import { hasMessageExtras } from '@/lib/message-payload'
import { MessageExtrasView } from './message-extras'
import { ChatMarkdown } from './markdown'
import { Modal, SmallButton, Spinner, cn } from '../ui'

interface RerollHistoryModalProps {
  messageId: string
  isOpen: boolean
  onClose: () => void
  onError?: (message: string) => void
}

function relativeTime(timestamp: string): string {
  const then = new Date(timestamp).getTime()
  if (Number.isNaN(then)) return ''
  const seconds = Math.round((Date.now() - then) / 1000)
  if (seconds < 60) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return new Date(then).toLocaleDateString()
}

/**
 * Every version at one point of the conversation, with a preview of each
 * and "Switch to this branch".
 */
export const RerollHistoryModal = memo(function RerollHistoryModal({ messageId, isOpen, onClose, onError }: RerollHistoryModalProps) {
  const [activating, setActivating] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  // structuralVersion, not the `nodes` Map: the Map changes on every
  // streaming chunk, which would re-parse every preview per chunk.
  const structuralVersion = useMessageGraphStore((s) => s.structuralVersion)
  const activeLeafId = useMessageGraphStore((s) => s.activeLeafId)
  const isStreaming = useIsStreaming()
  const nodes = useMemo(() => {
    void structuralVersion
    return useMessageGraphStore.getState().nodes
  }, [structuralVersion])

  // Fetch the versions the graph doesn't have yet.
  useEffect(() => {
    if (!isOpen || !messageId) return
    if (getSiblingIds(useMessageGraphStore.getState().nodes, messageId).length > 1) return
    setLoading(true)
    loadSiblings(messageId)
      .catch(() => onError?.('Failed to load the other versions.'))
      .finally(() => setLoading(false))
  }, [isOpen, messageId, onError])

  const activePath = useMemo(() => new Set(getActivePath(nodes, activeLeafId)), [nodes, activeLeafId])

  const versions = useMemo(() => {
    const siblingIds = getSiblingIds(nodes, messageId)
    return siblingIds
      .map((id, index) => {
        const node = nodes.get(id)
        if (!node) return null
        return {
          id,
          index,
          content: extractThinkingContent(node.message.content || '').cleanContent,
          extras: node.message,
          sender: node.message.sender,
          timestamp: node.message.timestamp,
          model: node.message.model,
          isActive: activePath.has(id),
          hasChildren: node.childIds.length > 0 || Boolean(node.message.has_children),
        }
      })
      .filter((v): v is NonNullable<typeof v> => v !== null)
  }, [nodes, messageId, activePath])

  const activate = async (id: string) => {
    setActivating(id)
    try {
      await switchBranch(id)
      onClose()
    } catch {
      onError?.('Failed to switch to this version.')
    } finally {
      setActivating(null)
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Message versions" className="max-w-2xl" testId="reroll-history-modal">
      <div className="space-y-3 p-5">
        {loading && versions.length <= 1 ? (
          <div className="flex justify-center py-8"><Spinner /></div>
        ) : versions.length <= 1 ? (
          <div className="py-8 text-center text-sm text-muted">
            <GitBranch className="mx-auto mb-2 h-8 w-8 opacity-40" />
            <p>No other versions at this point.</p>
            <p className="mt-1 text-xs">Regenerate or edit this message to create one.</p>
          </div>
        ) : (
          <>
            <p className="text-sm text-muted">
              {versions.length} versions at this point. Select one to switch branches.
            </p>
            <ul className="space-y-3">
              {versions.map((v) => (
                <li
                  key={v.id}
                  className={cn('border p-3', v.isActive ? 'border-fg bg-elevated' : 'border-border')}
                  data-testid="reroll-version"
                >
                  <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-medium text-fg">{v.index === 0 ? 'Original' : `Version ${v.index + 1}`}</span>
                    {v.sender === 'assistant' ? <span className="text-muted">{shortModelName(v.model)}</span> : null}
                    {v.isActive ? (
                      <span className="inline-flex items-center gap-1 border border-fg px-1.5 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.06em] text-fg">
                        <Check className="h-3 w-3" /> Current
                      </span>
                    ) : null}
                    {v.hasChildren && !v.isActive ? (
                      <span className="inline-flex items-center gap-1 border border-border px-1.5 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted">
                        <ArrowRight className="h-3 w-3" /> Has continuation
                      </span>
                    ) : null}
                    <span className="ml-auto text-muted">{relativeTime(v.timestamp)}</span>
                  </div>
                  <div className="mb-2 max-h-40 overflow-y-auto border-l-2 border-border px-3 py-2">
                    <MessageExtrasView extras={{ attachments: v.extras.attachments, images: v.extras.images }} position="before" />
                    {v.content ? (
                      <ChatMarkdown content={v.content.length > 400 ? `${v.content.slice(0, 400)}…` : v.content} />
                    ) : hasMessageExtras(v.extras) ? null : (
                      <p className="text-sm italic text-muted">Message content unavailable</p>
                    )}
                  </div>
                  {!v.isActive ? (
                    <SmallButton
                      className="w-full"
                      onClick={() => void activate(v.id)}
                      disabled={activating !== null || isStreaming}
                    >
                      {activating === v.id ? <Spinner className="h-3.5 w-3.5" /> : <GitBranch className="h-3.5 w-3.5" />}
                      {activating === v.id ? 'Switching…' : 'Switch to this branch'}
                    </SmallButton>
                  ) : null}
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="flex justify-end border-t border-border pt-3">
          <SmallButton onClick={onClose}>Close</SmallButton>
        </div>
      </div>
    </Modal>
  )
})
