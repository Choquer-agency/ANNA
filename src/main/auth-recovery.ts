/** Browser-assisted renewal for desktop sessions handed off by the website. */
export function createAuthRecovery(options: {
  getToken: () => string | null
  isExpired: () => boolean
  onTokenChanged: (listener: () => void) => () => void
  openSignIn: () => Promise<void>
  timeoutMs?: number
}) {
  let pending: Promise<void> | null = null
  let lastFailure = 0
  const message = 'Your Anna sign-in needs refreshing. Complete sign-in in your browser, choose Open Anna, then retry. Your recording is saved.'

  function ensureFresh(force = false, rejectedToken?: string | null): Promise<void> {
    const token = options.getToken()
    if (!token) return Promise.reject(new Error(message))
    // Another request may already have replaced the rejected token.
    if (force && rejectedToken && token !== rejectedToken && !options.isExpired()) return Promise.resolve()
    if (!force && !options.isExpired()) return Promise.resolve()
    if (pending) return pending
    if (lastFailure && Date.now() - lastFailure < 30_000) return Promise.reject(new Error(message))

    const renewal = new Promise<void>((resolve, reject) => {
      let unsubscribe = (): void => {}
      let timer: ReturnType<typeof setTimeout> | undefined
      let finished = false
      const finish = (error?: Error): void => {
        if (finished) return
        finished = true
        unsubscribe()
        if (timer) clearTimeout(timer)
        if (error) { lastFailure = Date.now(); reject(error) }
        else { lastFailure = 0; resolve() }
      }
      unsubscribe = options.onTokenChanged(() => {
        const next = options.getToken()
        if (!next) finish(new Error(message))
        else if (next !== token && !options.isExpired()) finish()
      })
      timer = setTimeout(() => finish(new Error(message)), options.timeoutMs ?? 90_000)
      Promise.resolve().then(options.openSignIn).catch(() => finish(new Error(message)))
    })
    pending = renewal.finally(() => { pending = null })
    return pending
  }

  async function withFreshAuth<T>(operation: () => Promise<T>): Promise<T> {
    await ensureFresh()
    const token = options.getToken()
    try { return await operation() }
    catch (error) {
      if (!isAuthenticationError(error)) throw error
      await ensureFresh(true, token)
      try { return await operation() }
      catch (retryError) {
        if (isAuthenticationError(retryError)) throw new Error(message)
        throw retryError
      }
    }
  }
  return { ensureFresh, withFreshAuth }
}

function isAuthenticationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /Unauthenticated|Could not verify OIDC token claim/i.test(message)
}
