/**
 * The system prompt the browser sends as `system_prompt` on
 * `/messages/send`: the user's custom instructions, then the chat's own
 * system prompt, both decrypted in the browser. The server prepends the date
 * line and never stores this text.
 */
export function composeSystemPrompt(parts: {
  customInstructions?: string | null
  chatSystemPrompt?: string | null
}): string | null {
  const sections = [parts.customInstructions, parts.chatSystemPrompt]
    .map((section) => (typeof section === 'string' ? section.trim() : ''))
    .filter((section) => section.length > 0)
  return sections.length > 0 ? sections.join('\n\n') : null
}

/** Upper bound the settings UI enforces on each section (characters). */
export const MAX_SYSTEM_PROMPT_SECTION_CHARS = 20_000
