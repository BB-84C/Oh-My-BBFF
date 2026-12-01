/** Own the registration from the exact mounting fiber, not the shared server. */
export function registerOwnedRoute(ctx, server, route) {
  let release
  const dispose = () => {
    const current = release
    release = undefined
    return current?.()
  }
  const mount = () => {
    release = server.register(route)
    return dispose
  }
  if (typeof ctx.effect === 'function') ctx.effect(mount, `memory:web-route:${route.path}`)
  else mount() // Direct callers own the returned disposer.
  return dispose
}
