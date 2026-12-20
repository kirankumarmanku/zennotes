/**
 * Google sign-in for Drive sync: OAuth 2.0 with PKCE, the flow Google gives
 * installed apps. The Mac uses a "Desktop app" client and a loopback
 * redirect (http://127.0.0.1:<port>/); the iPhone uses an "iOS" client and
 * its reversed client id as a URL scheme. Neither ships a secret worth the
 * name (Google's desktop clients carry one it says is not confidential), so
 * the refresh token is the only thing kept, in the system's secure storage.
 *
 * Scope: full Drive (`drive`), because the person picks an existing folder.
 * `drive.file` only reaches folders the app made or that Google's web Picker
 * handed it, and the Picker does not run on phones.
 */

export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive'
const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
const ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)'
/** Refresh a little before Google's expiry, so a request never carries a dead token. */
const EXPIRY_MARGIN_MS = 60_000

export interface GoogleOAuthClient {
  clientId: string
  /** Desktop clients only; Google calls it non-confidential. */
  clientSecret?: string | null
  redirectUri: string
}

export interface GoogleOAuthPending {
  state: string
  codeVerifier: string
  redirectUri: string
  expiresAt: number
}

/** The sign-in ended at Google (revoked, expired, password changed). */
export class GoogleSignInExpiredError extends Error {
  constructor() {
    super('Your Google sign-in for Drive sync ended. Sign in to Google again in Settings.')
    this.name = 'GoogleSignInExpiredError'
  }
}

export class GoogleOAuthError extends Error {
  constructor(
    message: string,
    readonly code: string | null
  ) {
    super(message)
    this.name = 'GoogleOAuthError'
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function randomString(bytes = 32): string {
  const buffer = new Uint8Array(bytes)
  crypto.getRandomValues(buffer)
  return base64Url(buffer)
}

async function challengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return base64Url(new Uint8Array(digest))
}

/** A new sign-in: the page to open and what to keep until Google sends the person back. */
export async function beginGoogleOAuth(
  client: GoogleOAuthClient,
  options: { now?: number; lifetimeMs?: number; loginHint?: string | null } = {}
): Promise<{ url: string; pending: GoogleOAuthPending }> {
  const state = randomString(24)
  const codeVerifier = randomString(48)
  const params = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    response_type: 'code',
    scope: GOOGLE_DRIVE_SCOPE,
    state,
    code_challenge: await challengeFor(codeVerifier),
    code_challenge_method: 'S256',
    access_type: 'offline',
    // Asks again even for an account that agreed before, so Google always
    // sends a refresh token.
    prompt: 'consent',
    include_granted_scopes: 'true'
  })
  if (options.loginHint) params.set('login_hint', options.loginHint)
  return {
    url: `${AUTHORIZE_URL}?${params}`,
    pending: {
      state,
      codeVerifier,
      redirectUri: client.redirectUri,
      expiresAt: (options.now ?? Date.now()) + (options.lifetimeMs ?? 10 * 60 * 1000)
    }
  }
}

/** The code and state Google sent back, or why it did not send one. */
export function parseGoogleOAuthCallback(url: string): { code: string; state: string } {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new GoogleOAuthError('That sign-in link from Google could not be read.', 'bad_callback')
  }
  const error = parsed.searchParams.get('error')
  if (error) {
    throw new GoogleOAuthError(
      error === 'access_denied' ? 'Google sign-in was cancelled.' : `Google sign-in failed (${error}).`,
      error
    )
  }
  const code = parsed.searchParams.get('code')
  const state = parsed.searchParams.get('state')
  if (!code || !state) throw new GoogleOAuthError('Google sent the person back without a sign-in code.', 'bad_callback')
  return { code, state }
}

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  scope?: string
  error?: string
  error_description?: string
}

async function postToken(fetcher: typeof fetch, body: URLSearchParams): Promise<TokenResponse> {
  const response = await fetcher(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  })
  let parsed: TokenResponse = {}
  try {
    parsed = (await response.json()) as TokenResponse
  } catch {
    // Read as an error below.
  }
  if (!response.ok || parsed.error) {
    if (parsed.error === 'invalid_grant') throw new GoogleSignInExpiredError()
    throw new GoogleOAuthError(
      `Google refused the sign-in (${parsed.error ?? response.status}${parsed.error_description ? `: ${parsed.error_description}` : ''}).`,
      parsed.error ?? null
    )
  }
  return parsed
}

/** Trade the code for tokens. */
export async function exchangeGoogleOAuthCode(
  client: GoogleOAuthClient,
  pending: GoogleOAuthPending,
  code: string,
  fetcher: typeof fetch = fetch
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number; scope: string }> {
  const body = new URLSearchParams({
    code,
    client_id: client.clientId,
    code_verifier: pending.codeVerifier,
    redirect_uri: pending.redirectUri,
    grant_type: 'authorization_code'
  })
  if (client.clientSecret) body.set('client_secret', client.clientSecret)
  const tokens = await postToken(fetcher, body)
  if (!tokens.access_token || !tokens.refresh_token) {
    throw new GoogleOAuthError('Google did not send a lasting sign-in. Try signing in again.', 'no_refresh_token')
  }
  const scope = tokens.scope ?? ''
  if (!scope.split(/\s+/).includes(GOOGLE_DRIVE_SCOPE)) {
    throw new GoogleOAuthError(
      'Zotly needs to see your Drive folders to sync with one. Sign in again and leave the Drive box ticked.',
      'scope_denied'
    )
  }
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    scope
  }
}

/** Access tokens from a refresh token, kept until a minute before they run out. */
export function createGoogleTokenSource(
  client: Pick<GoogleOAuthClient, 'clientId' | 'clientSecret'>,
  refreshToken: string,
  options: { fetchImplementation?: typeof fetch; initial?: { accessToken: string; expiresAt: number }; now?: () => number } = {}
): (request?: { forceRefresh?: boolean }) => Promise<string> {
  const fetcher = options.fetchImplementation ?? ((input, init) => fetch(input, init))
  const now = options.now ?? Date.now
  let current = options.initial ?? null
  let pending: Promise<string> | null = null
  return async (request = {}) => {
    if (!request.forceRefresh && current && current.expiresAt - EXPIRY_MARGIN_MS > now()) return current.accessToken
    pending ??= (async () => {
      const body = new URLSearchParams({
        client_id: client.clientId,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
      })
      if (client.clientSecret) body.set('client_secret', client.clientSecret)
      const tokens = await postToken(fetcher, body)
      if (!tokens.access_token) throw new GoogleOAuthError('Google sent no access token.', 'no_access_token')
      current = { accessToken: tokens.access_token, expiresAt: now() + (tokens.expires_in ?? 3600) * 1000 }
      return current.accessToken
    })().finally(() => {
      pending = null
    })
    return pending
  }
}

/** The account a token belongs to, for Settings. */
export async function googleDriveAccount(
  accessToken: string,
  fetcher: typeof fetch = fetch
): Promise<{ email: string; name: string | null }> {
  const response = await fetcher(ABOUT_URL, { headers: { Authorization: `Bearer ${accessToken}` } })
  if (!response.ok) throw new GoogleOAuthError(`Google Drive answered ${response.status} when asked who signed in.`, null)
  const body = (await response.json()) as { user?: { emailAddress?: string; displayName?: string } }
  return { email: body.user?.emailAddress ?? 'your Google account', name: body.user?.displayName ?? null }
}

/** Tell Google to forget the sign-in. Best effort: a sign-out never fails on it. */
export async function revokeGoogleToken(token: string, fetcher: typeof fetch = fetch): Promise<void> {
  try {
    await fetcher(`${REVOKE_URL}?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    })
  } catch {
    // Offline: the token stays valid at Google until it is revoked there.
  }
}
