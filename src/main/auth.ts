import { getSetting, setSetting } from './db'
import { ConvexHttpClient } from 'convex/browser'
import { safeStorage } from 'electron'
import { anyApi } from 'convex/server'
import { createAuthRecovery } from './auth-recovery'

const tokenListeners = new Set<() => void>()
export function onAuthTokensChanged(listener: () => void): () => void {
  tokenListeners.add(listener)
  return () => { tokenListeners.delete(listener) }
}
let requireSignIn = (): void => {}
export function onSignInRequired(listener: () => void): void { requireSignIn = listener }
const TOKEN_KEY = 'auth_token'
const REFRESH_TOKEN_KEY = 'auth_refresh_token'

export function getStoredToken(): string | null {
  return getSetting(TOKEN_KEY) ?? null
}

export function getStoredRefreshToken(): string | null {
  const stored = getSetting(REFRESH_TOKEN_KEY)
  if (!stored || !safeStorage.isEncryptionAvailable()) return null
  try {
    if (stored.startsWith('encrypted:')) return safeStorage.decryptString(Buffer.from(stored.slice(10), 'base64'))
    // Upgrade any credential saved by an older development build.
    setSetting(REFRESH_TOKEN_KEY, 'encrypted:' + safeStorage.encryptString(stored).toString('base64'))
    return stored
  } catch { return null }
}

export function storeAuthTokens(token: string, refreshToken?: string): void {
  if (refreshToken) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable. Please restart Anna.')
    setSetting(REFRESH_TOKEN_KEY, 'encrypted:' + safeStorage.encryptString(refreshToken).toString('base64'))
  } else {
    // A browser handoff must never inherit another session's refresh credential.
    setSetting(REFRESH_TOKEN_KEY, '')
  }
  setSetting(TOKEN_KEY, token)
  for (const listener of tokenListeners) listener()
  console.log('[auth] Tokens stored')
}

export function clearAuthTokens(): void {
  setSetting(TOKEN_KEY, '')
  setSetting(REFRESH_TOKEN_KEY, '')
  setSetting('google_desktop_pending', '')
  for (const listener of tokenListeners) listener()
  console.log('[auth] Tokens cleared')
}

export function isAuthenticated(): boolean {
  const token = getStoredToken()
  return !!token && (!isTokenExpired(0) || !!getStoredRefreshToken())
}

/** Check if the stored JWT token is expired */
export function isTokenExpired(safetyWindowMs = 5 * 60 * 1000): boolean {
  const token = getStoredToken()
  if (!token) return true
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString())
    // Consider expired if within 5 minutes of expiry
    return !Number.isFinite(payload.exp) || payload.exp * 1000 <= Date.now() + safetyWindowMs
  } catch {
    return true
  }
}

export function applyAuthToClient(client: ConvexHttpClient): void {
  const token = getStoredToken()
  if (token) {
    client.setAuth(token)
  } else {
    client.clearAuth()
  }
}

const AUTH_USER_ID_KEY = 'convex_auth_user_id'

/**
 * Extract the userId from the locally stored JWT (the part of `sub` before `|`).
 * Does NOT validate signature or expiry — this is just an identity hint we can
 * pass as `args.userId` to mutations. Server still prefers its own auth check;
 * this only matters when that check silently fails (e.g. after a Convex
 * deployment/team migration that invalidates outstanding tokens).
 */
export function getUserIdFromToken(): string | null {
  const token = getStoredToken()
  if (!token) return null
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString())
    const sub = String(payload?.sub ?? '')
    const userId = sub.split('|')[0]
    return userId || null
  } catch {
    return null
  }
}

/**
 * Stable userId for sync mutations. Prefers the JWT `sub`, falls back to a
 * previously-cached value, finally falls back to the legacy random UUID.
 * Always returns a non-empty string so sync mutations never have to guess.
 */
export function getEffectiveUserId(): string {
  const fromToken = getUserIdFromToken()
  if (fromToken) {
    if (getSetting(AUTH_USER_ID_KEY) !== fromToken) {
      setSetting(AUTH_USER_ID_KEY, fromToken)
    }
    return fromToken
  }
  const cached = getSetting(AUTH_USER_ID_KEY)
  if (cached) return cached
  let legacy = getSetting('convex_user_id')
  if (!legacy) {
    const { randomUUID } = require('crypto')
    legacy = randomUUID()
    setSetting('convex_user_id', legacy!)
  }
  return legacy!
}

const recovery = createAuthRecovery({
  getToken: getStoredToken,
  // A browser handoff may return the same still-valid token near expiry.
  // Only block speech for actual expiry; server rejections still force recovery.
  isExpired: () => isTokenExpired(0),
  onTokenChanged: listener => {
    tokenListeners.add(listener)
    return () => { tokenListeners.delete(listener) }
  },
  renewSession: async () => {
    const refreshToken = getStoredRefreshToken()
    if (!refreshToken) { requireSignIn(); throw new Error('Please sign in inside Anna to enable automatic session renewal.') }
    const result = await authClient().action(anyApi.auth.signIn, { refreshToken })
    if (!result?.tokens?.token || !result.tokens.refreshToken) { clearAuthTokens(); requireSignIn(); throw new Error('Your session has ended. Please sign in inside Anna again.') }
    storeAuthTokens(result.tokens.token, result.tokens.refreshToken)
  }
})

export const ensureFreshAuthentication = recovery.ensureFresh
export const withFreshAuthentication = recovery.withFreshAuth

function authClient(): ConvexHttpClient {
  if (!process.env.CONVEX_URL) throw new Error('Account service is unavailable.')
  // Refresh and password sign-in must not carry an expired access token.
  return new ConvexHttpClient(process.env.CONVEX_URL)
}

export async function signInWithPassword(email: string, password: string): Promise<void> {
  if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password || email.length > 320 || password.length > 4096) throw new Error('Enter your email and password.')
  const result = await authClient().action(anyApi.auth.signIn, { provider: 'password', params: { email: email.trim(), password, flow: 'signIn' } })
  if (!result?.tokens?.token || !result.tokens.refreshToken) throw new Error('Could not sign in. Check your email and password.')
  storeAuthTokens(result.tokens.token, result.tokens.refreshToken)
}

const GOOGLE_PENDING = 'google_desktop_pending'
export async function startGoogleSignIn(): Promise<string> {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable.')
  const callback = '/api/desktop-auth/callback'
  const result = await authClient().action(anyApi.auth.signIn, { provider: 'google', params: { redirectTo: callback } })
  if (typeof result?.redirect !== 'string' || typeof result.verifier !== 'string' || new URL(result.redirect).protocol !== 'https:') throw new Error('Could not start Google sign-in.')
  setSetting(GOOGLE_PENDING, safeStorage.encryptString(JSON.stringify({ verifier: result.verifier, expires: Date.now() + 10 * 60_000 })).toString('base64'))
  return result.redirect
}

export async function finishGoogleSignIn(code: string): Promise<string> {
  const stored = getSetting(GOOGLE_PENDING)
  if (!stored || !safeStorage.isEncryptionAvailable() || !code || code.length > 4096) throw new Error('Start Google sign-in inside Anna again.')
  const pending = JSON.parse(safeStorage.decryptString(Buffer.from(stored, 'base64')))
  if (!Number.isFinite(pending.expires) || pending.expires < Date.now() || typeof pending.verifier !== 'string') {
    setSetting(GOOGLE_PENDING, '')
    throw new Error('Google sign-in expired. Please try again.')
  }
  const result = await authClient().action(anyApi.auth.signIn, { params: { code }, verifier: pending.verifier })
  if (!result?.tokens?.token || !result.tokens.refreshToken) throw new Error('Could not complete Google sign-in. Please try again.')
  setSetting(GOOGLE_PENDING, '')
  storeAuthTokens(result.tokens.token, result.tokens.refreshToken)
  return result.tokens.token
}
