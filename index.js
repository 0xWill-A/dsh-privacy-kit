/**
 * dsh-privacy-kit — Host plugin for DeepSeek Harness.
 *
 * Two independent features, both driven by the ordinary plugin Config:
 *
 *   1. UTC-only time context (`utc`).
 *      The shipped `time-context` plugin renders its timestamp in the zone the
 *      client reports and tells the model that zone, and it has no option to
 *      force UTC. Its config row lives inside an agent-preset declaration, which
 *      a bundle patch cannot address. So this plugin registers its own
 *      `agent/pre-step` listener with `prepend: true`: it runs outermost, strips
 *      the zone-bearing message the shipped plugin appended, and contributes one
 *      UTC-only replacement.
 *
 *   2. Tor egress (`tor`).
 *      The launcher installs the process-wide undici dispatcher from the proxy
 *      variables in the Harness-home `.env`. This plugin performs the same
 *      installation in-process by calling the harness's own
 *      `installProxyFromEnvironment`, so the global dispatcher, the environment
 *      inherited by child processes, and `dsh-web-fetch-http`'s routing all agree
 *      on one answer, and loopback is bypassed by the same matcher the launcher
 *      uses. Disposal restores the previous dispatcher and environment.
 *
 * The harness packages this plugin needs are resolved from the running
 * installation, so the package declares no dependencies.
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import net from 'node:net'

const PLUGIN = 'privacy-kit'

/**
 * Import a module from the harness that is running this plugin.
 *
 * A profile-installed bundle usually resolves harness packages directly. When it
 * cannot — a linked directory, or a profile whose `node_modules` does not hoist
 * them — resolution falls back to the harness entry script, so the plugin always
 * shares the exact copies the harness itself loaded instead of a second copy.
 *
 * @param specifier - bare package specifier, for example `@deepseek-ai/dsh-llm`.
 * @returns the imported module namespace.
 */
async function loadHarnessModule(specifier) {
  try {
    return await import(specifier)
  } catch (directError) {
    const anchor = process.argv[1]
    if (anchor !== undefined) {
      try {
        const requireFrom = createRequire(anchor)
        return await import(pathToFileURL(requireFrom.resolve(specifier)).href)
      } catch {
        // fall through to the original diagnostic
      }
    }
    throw directError
  }
}

const z = (await loadHarnessModule('@deepseek-ai/schemastery')).default
const { createUserMessage } = await loadHarnessModule('@deepseek-ai/dsh-llm')

/** Cordis plugin name, used by loader diagnostics and this plugin's message source. */
export const name = PLUGIN

/** Configuration schema; every field is `volatile()`, so edits apply without a remount. */
export const Config = z.object({
  utc: z.boolean().default(true).description('Render model-facing timestamps in UTC and never report the browser time zone.').volatile(),
  tor: z.boolean().default(true).description('Route every outbound HTTP(S) request through the Tor proxy.').volatile(),
  torProxyUrl: z.string().default('http://127.0.0.1:8118').description('Orbot HTTP proxy URL. The harness proxy layer refuses SOCKS URLs, so use the HTTP listener (Orbot default port 8118).').volatile(),
  noProxy: z.string().default('localhost,127.0.0.1,::1,[::1]').description('Comma-separated hosts that stay direct. Loopback is always bypassed by the harness.').volatile(),
  failClosed: z.boolean().default(true).description('Keep Tor routing installed even when the proxy is unreachable at startup, so requests fail instead of leaking direct.').volatile(),
})

/**
 * Read one Config field.
 *
 * @param value - a `.volatile()` accessor, or a plain value in tests.
 * @returns the current value.
 */
function field(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

/**
 * Report one plugin diagnostic through the context logger.
 *
 * @param ctx - plugin context.
 * @param level - logger method name.
 * @param message - text to record.
 */
function notify(ctx, level, message) {
  const logger = ctx.logger
  if (logger !== undefined && typeof logger[level] === 'function') logger[level](`${PLUGIN}: ${message}`)
  else if (level === 'warn' || level === 'error') console.error(`${PLUGIN}: ${message}`)
  else console.log(`${PLUGIN}: ${message}`)
}

/**
 * Format one instant as the durable UTC timestamp the session format expects.
 *
 * @param date - instant to format.
 * @returns `YYYY-MM-DDTHH:MM:SS+00:00[UTC]`.
 */
function utcTimestamp(date) {
  return `${date.toISOString().slice(0, 19)}+00:00[UTC]`
}

/**
 * Probe whether a proxy endpoint accepts a TCP connection.
 *
 * @param url - parsed proxy URL.
 * @param timeoutMs - budget for the probe.
 * @returns whether the connection was established.
 */
function proxyReachable(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const socket = net.connect({ host, port: Number(url.port || 80) })
    let settled = false
    const finish = (reachable) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(reachable)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * Validate a configured proxy URL against what the harness proxy layer accepts.
 *
 * @param raw - configured value.
 * @returns the parsed URL.
 * @throws when the value is not an http(s) URL.
 */
function parseProxyUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`torProxyUrl is not a valid URL: ${JSON.stringify(raw)}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`torProxyUrl must be an http:// or https:// URL, because the harness proxy layer refuses ${url.protocol}// URLs`)
  }
  return url
}

/**
 * Install Tor egress for the whole process.
 *
 * @param ctx - plugin context; the installation is disposed with it.
 * @param config - plugin configuration.
 */
async function installTor(ctx, config) {
  const rawUrl = field(config.torProxyUrl)
  const url = parseProxyUrl(rawUrl)
  const failClosed = field(config.failClosed)

  if (!(await proxyReachable(url))) {
    if (!failClosed) {
      notify(ctx, 'warn', `Tor proxy ${rawUrl} is unreachable and failClosed is off; leaving egress direct.`)
      return
    }
    notify(ctx, 'warn', `Tor proxy ${rawUrl} is unreachable; Tor routing stays installed so requests fail instead of leaking direct. Start Orbot, or set tor=false.`)
  }

  const { installProxyFromEnvironment } = await loadHarnessModule('@deepseek-ai/dsh-http-proxy')
  const values = {}
  for (const key of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) values[key] = rawUrl
  for (const key of ['no_proxy', 'NO_PROXY']) values[key] = field(config.noProxy)

  // The launcher resolves a launch-environment snapshot, so a minimal `get` is
  // the whole contract this call needs.
  const environment = {
    get(key) {
      const value = values[key]
      return value === undefined ? undefined : { value, source: PLUGIN }
    },
  }

  const dispose = await installProxyFromEnvironment(environment, (message) => notify(ctx, 'warn', message))
  ctx.effect(() => dispose)
  notify(ctx, 'info', `outbound HTTP(S) routed through Tor proxy ${rawUrl}`)
}

/**
 * Replace the model-facing time context with a UTC-only message.
 *
 * @param payload - the pre-step payload.
 * @param next - the rest of the waterfall.
 * @param config - plugin configuration.
 * @returns the decision to enter the step with.
 */
async function utcPreStep(payload, next, config) {
  const decision = await next()
  if (decision.kind === 'reject' || payload.signal.aborted) return decision
  if (!field(config.utc)) return decision

  const messages = decision.messages.filter((message) => message?.source?.kind !== 'time-context')
  const text = `Time sampled while preparing turn ${payload.turn}, step ${payload.step}: ${utcTimestamp(new Date())}\nAll times in this context are UTC. No browser, device, or local time zone is reported.`

  return {
    ...decision,
    messages: [
      ...messages,
      createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: PLUGIN, form: 'snapshot', sections: [{ name: 'time', text }] },
      }),
    ],
  }
}

/**
 * Mount both features.
 *
 * A failure in the network feature is reported and contained so the time
 * feature keeps working; a broken proxy URL must not disable the plugin.
 *
 * @param ctx - plugin context.
 * @param config - plugin configuration.
 */
export async function apply(ctx, config) {
  ctx.on('agent/pre-step', (payload, next) => utcPreStep(payload, next, config), { prepend: true })

  if (!field(config.tor)) {
    notify(ctx, 'info', 'Tor egress disabled by configuration; requests go direct.')
    return
  }

  try {
    await installTor(ctx, config)
  } catch (error) {
    notify(ctx, 'error', `Tor egress could not be installed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
