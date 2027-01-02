/**
 * A sign-in page's `?error=` (the IdP's, the site's refusal, the edge's limit) as a fixed sentence. Never the
 * URL's own text: anyone can craft a sign-in or callback link, and `error_description` would let them put words in the
 * page's mouth. Shared by /signin/ and /auth/callback/.
 */
export function signInErrorMessage(error: string): string {
  switch (error) {
    case 'access_denied':
      return 'Sign-in was cancelled at Chutes.'
    case 'login_required':
    case 'interaction_required':
    case 'consent_required':
      return 'Chutes needs you to sign in again. Please try again.'
    case 'temporarily_unavailable':
    case 'server_error':
      return 'Chutes couldn’t complete the sign-in right now. Please try again in a moment.'
    case 'rate_limited':
      return 'Too many sign-in attempts. Try again in a minute.'
    case 'expired':
      return 'The sign-in took too long, or this session ended. Please try again.'
    case 'other_account':
      return 'Chutes signed in a different account. Sign out at chutes.ai first, then confirm with the Chutes account you use here.'
    case 'blocked':
      return 'This Chutes account can’t use Chutes Chat.'
    case 'unavailable':
      return 'Sign-in with Chutes isn’t available right now. Please try again later.'
    default:
      return 'Chutes couldn’t complete the sign-in. Please try again.'
  }
}

/** Shown on /signin/ when the server didn't confirm a sign-out (lib/api.ts `signOut`). */
export const SIGN_OUT_INCOMPLETE_MESSAGE =
  'This browser is signed out, but Chutes Chat couldn’t confirm the sign-out with the server. On a shared computer, sign in and sign out again.'
