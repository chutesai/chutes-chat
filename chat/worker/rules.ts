/**
 * The chat Worker's fixed values (chat/worker/index.ts). They live apart from the Worker's main module, whose named
 * exports the Workers runtime reads as entrypoints.
 */

/**
 * The cookies the chat API reads: the session cookie and the sealed OAuth state of Sign in with Chutes, `__Host-`
 * cookies (Secure, Path=/, no Domain), which a sibling `.chutes.ai` host can't plant. The unprefixed names exist only on
 * http://localhost (development and the e2e suite), where a `__Host-` cookie can't be set. Every other cookie the
 * browser sends to the chat origin, the parent domain's among them, is dropped before the API.
 */
export const SESSION_COOKIE = '__Host-chutes_chat_session';
export const OAUTH_STATE_COOKIE = '__Host-chutes_chat_oauth_state';
export const LOCAL_SESSION_COOKIE = 'chutes_chat_session';
export const LOCAL_OAUTH_STATE_COOKIE = 'chutes_chat_oauth_state';

/**
 * How long the backend may take to send its response headers, where the site's 125 seconds are too short: a summary
 * (`/messages/summarize`) can run for up to ten minutes before it answers, and an image generation for up to two.
 * `/messages/send` streams, so its headers come at once.
 */
export const SUMMARIZE_UPSTREAM_TIMEOUT_MS = 610_000;
export const IMAGE_UPSTREAM_TIMEOUT_MS = 160_000;
