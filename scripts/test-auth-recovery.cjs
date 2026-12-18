const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { runInNewContext } = require('node:vm')
const { transformSync } = require('esbuild')
const moduleRef = { exports: {} }
runInNewContext(transformSync(readFileSync('src/main/auth-recovery.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module: moduleRef, exports: moduleRef.exports, setTimeout, clearTimeout, Error })
function setup({ expired = false, timeoutMs = 50, failOpen = false } = {}) {
  let token = 'original', opens = 0
  const listeners = new Set()
  const recovery = moduleRef.exports.createAuthRecovery({
    getToken: () => token,
    isExpired: () => expired,
    onTokenChanged: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    renewSession: async () => { opens++; if (failOpen) throw Error('Connection unavailable') },
    timeoutMs,
  })
  return { ...recovery, get opens() { return opens }, get listenerCount() { return listeners.size }, change(next, isExpired = false) { token = next; expired = isExpired; for (const listener of listeners) listener() } }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
test('fresh sessions authorize immediately without opening the browser', async () => {
  const state = setup(); assert.equal(await state.withFreshAuth(async () => 'success'), 'success'); assert.equal(state.opens, 0)
})
test('expired session waits for a fresh handoff before requesting speech access', async () => {
  const state = setup({ expired: true }); let calls = 0
  const request = state.withFreshAuth(async () => { calls++; return 'authorized' })
  await tick(); assert.equal(state.opens, 1); assert.equal(calls, 0)
  state.change('renewed'); assert.equal(await request, 'authorized'); assert.equal(state.listenerCount, 0)
})
test('simultaneous requests share one session refresh and resume together', async () => {
  const state = setup({ expired: true }); const requests = [state.withFreshAuth(async () => 'me'), state.withFreshAuth(async () => 'them')]
  await tick(); assert.equal(state.opens, 1); state.change('renewed'); assert.deepEqual(await Promise.all(requests), ['me', 'them'])
})
test('server-rejected unexpired token is refreshed and the original request is retried exactly once', async () => {
  const state = setup(); let calls = 0
  const request = state.withFreshAuth(async () => { if (++calls === 1) throw Error('{"code":"Unauthenticated","message":"Could not verify OIDC token claim"}'); return 'success' })
  await tick(); assert.equal(state.opens, 1); state.change('renewed'); assert.equal(await request, 'success'); assert.equal(calls, 2)
})
test('repeated rejection gives recovery guidance and never loops', async () => {
  const state = setup(); let calls = 0
  const request = state.withFreshAuth(async () => { calls++; throw Error('Unauthenticated') })
  const rejected = assert.rejects(request, /sign-in needs refreshing/)
  await tick(); state.change('renewed'); await rejected; assert.equal(calls, 2); assert.equal(state.opens, 1)
})
test('non-authentication failures preserve their original error without refreshing', async () => {
  const state = setup(); await assert.rejects(state.withFreshAuth(async () => { throw Error('Speech authorization failed (429)') }), /429/); assert.equal(state.opens, 0)
})
test('timeout clears listeners and prevents repeated refresh requests', async () => {
  const state = setup({ expired: true, timeoutMs: 5 }); await assert.rejects(state.ensureFresh(), /recording is saved/)
  assert.equal(state.listenerCount, 0); await assert.rejects(state.ensureFresh(), /sign-in needs refreshing/); assert.equal(state.opens, 1)
})
test('renewal failure is bounded and clears its subscription', async () => {
  const state = setup({ expired: true, failOpen: true }); await assert.rejects(state.ensureFresh(), /sign-in needs refreshing/); assert.equal(state.listenerCount, 0)
})
test('signing out during refresh cancels the request without requesting speech access', async () => {
  const state = setup({ expired: true }); let calls = 0
  const request = state.withFreshAuth(async () => { calls++ }); const rejected = assert.rejects(request, /sign-in needs refreshing/)
  await tick(); state.change(null); await rejected; assert.equal(calls, 0)
})
test('a concurrent request reuses an already-renewed token instead of opening another tab', async () => {
  const state = setup(); state.change('renewed'); await state.ensureFresh(true, 'original'); assert.equal(state.opens, 0)
})
test('desktop auth permits a still-valid token inside the startup safety window', async () => {
  const settings = new Map(); let opens = 0
  const module = { exports: {} }
  const code = transformSync(readFileSync('src/main/auth.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code
  runInNewContext(code, { module, exports: module.exports, Buffer, process: { env: {} }, console, require: name => ({
    './db': { getSetting: key => settings.get(key), setSetting: (key, value) => settings.set(key, value) },
    'electron': { shell: { openExternal: async () => { opens++ } } },
    './auth-recovery': moduleRef.exports,
  }[name] || require(name)) })
  settings.set('auth_token', 'header.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 120 })).toString('base64url') + '.signature')
  assert.equal(module.exports.isTokenExpired(), true)
  assert.equal(module.exports.isTokenExpired(0), false)
  assert.equal(await module.exports.withFreshAuthentication(async () => 'authorized'), 'authorized')
  assert.equal(opens, 0)
  let cleared = false; module.exports.clearAuthTokens(); module.exports.applyAuthToClient({ clearAuth: () => { cleared = true } })
  assert.equal(cleared, true)
})
test('desktop refresh rotates encrypted credentials once across simultaneous requests', async () => {
  const settings = new Map(); let calls = 0
  const jwt = exp => 'header.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.signature'
  const fresh = jwt(Math.floor(Date.now() / 1000) + 3600)
  class Client {
    async action(_ref, args) {
      calls++; assert.equal(args.refreshToken, 'old-refresh')
      return { tokens: { token: fresh, refreshToken: 'rotated-refresh' } }
    }
  }
  const module = { exports: {} }
  runInNewContext(transformSync(readFileSync('src/main/auth.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, console, process: { env: { CONVEX_URL: 'https://test.convex.cloud' } },
    require: name => ({
      './db': { getSetting: key => settings.get(key), setSetting: (key, value) => settings.set(key, value) },
      'electron': { safeStorage: { isEncryptionAvailable: () => true, encryptString: text => Buffer.from('sealed:' + text), decryptString: bytes => bytes.toString().slice(7) } },
      'convex/browser': { ConvexHttpClient: Client }, 'convex/server': { anyApi: { auth: { signIn: 'auth:signIn' } } },
      './auth-recovery': moduleRef.exports,
    }[name] || require(name)),
  })
  module.exports.storeAuthTokens(jwt(1), 'old-refresh')
  assert.notEqual(settings.get('auth_refresh_token'), 'old-refresh')
  assert.equal(module.exports.isAuthenticated(), true)
  await Promise.all([module.exports.ensureFreshAuthentication(), module.exports.ensureFreshAuthentication()])
  assert.equal(calls, 1); assert.equal(module.exports.getStoredRefreshToken(), 'rotated-refresh')
  assert.equal(module.exports.getStoredToken(), fresh)
  module.exports.clearAuthTokens(); assert.equal(module.exports.getStoredRefreshToken(), null)
  settings.set('auth_token', jwt(1)); assert.equal(module.exports.isAuthenticated(), false)
})
