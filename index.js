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
 *   3. String redaction (`redactStrings`).
 *      Configured literal strings are replaced with `[redacted:label]` in every
 *      tool result, and optionally in the messages you send, before the model
 *      ever sees them. Regular expressions configured in `redactPatterns` run
 *      after the literal pass, so a plain word list never needs one. The scrub
 *      runs at `tools/post-execute`, which is the
 *      point the session stores and the model replays, so it cannot be undone by
 *      re-rendering the structured value later.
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
  redactStrings: z.array(z.string()).default([]).description('Strings scrubbed before the model sees them. Write "label=value" to keep a readable label in the placeholder, or just "value". Tool results and, when enabled, your own messages are covered.').volatile(),
  redactList: z.string().default('').description('Same strings as redactStrings, one per line, for clients that edit free text more easily. Both fields are used; duplicates are harmless.').volatile(),
  redactUserMessages: z.boolean().default(true).description('Also scrub the strings out of messages you send, not only out of tool results.').volatile(),
  redactMinLength: z.number().default(4).description('Shortest value that is scrubbed. Shorter entries are ignored so ordinary words are not shredded.').volatile(),
  redactCaseSensitive: z.boolean().default(true).description('Match the configured strings with exact case. Turn this off to also scrub other casings of the same text, at the cost of more false positives.').volatile(),
  redactPatterns: z.array(z.string()).default([]).description('Regular expressions scrubbed in addition to the literal strings, applied after them. Write "label=pattern" or "label=/pattern/flags"; flags default to "g" (plus "i" when case matching is off).').volatile(),
  redactPatternList: z.string().default('').description('The same regular expressions, one per line, for clients that edit free text more easily.').volatile(),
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
 * Build the redaction plan from configuration.
 *
 * Entries are literal, case-sensitive values. `label=value` keeps a readable
 * label in the placeholder; a plain value yields an unlabelled one. Values are
 * matched longest-first so a value that contains another is replaced whole.
 * The plan is cached on its own serialized shape, which makes the per-call cost
 * a comparison while still honouring live `volatile()` edits.
 *
 * @param config - plugin configuration.
 * @returns the plan, or `undefined` when nothing is configured.
 */
function redactionPlan(config) {
  const arrayField = field(config.redactStrings)
  const textField = field(config.redactList)
  const minLength = Number(field(config.redactMinLength) ?? 4)
  const caseSensitive = field(config.redactCaseSensitive) !== false

  // Defensive flattening. The schema declares string entries, but a settings
  // form or a hand-edited YAML list has been observed to deliver nested arrays
  // and other scalars, so anything string-like is used instead of being silently
  // ignored. Nothing here depends on the schema being loose.
  const candidates = []
  const collect = (value, depth) => {
    if (depth > 8) return
    if (typeof value === 'string') {
      for (const line of value.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed.length > 0) candidates.push(trimmed)
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1)
      return
    }
    if (typeof value === 'number' || typeof value === 'boolean') candidates.push(String(value))
  }
  collect(arrayField, 0)
  collect(textField, 0)

  const patternCandidates = []
  const collectPatterns = (value, depth) => {
    if (depth > 8) return
    if (typeof value === 'string') {
      for (const line of value.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed.length > 0) patternCandidates.push(trimmed)
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collectPatterns(item, depth + 1)
      return
    }
  }
  collectPatterns(field(config.redactPatterns), 0)
  collectPatterns(field(config.redactPatternList), 0)

  if (candidates.length === 0 && patternCandidates.length === 0) return undefined

  const key = JSON.stringify([candidates, patternCandidates, minLength, caseSensitive])
  if (planCache !== undefined && planCache.key === key) return planCache.plan

  const entries = []
  for (const item of candidates) {
    if (typeof item !== 'string') continue
    const match = /^([A-Za-z0-9_.-]{1,32})=([\s\S]+)$/.exec(item)
    const label = match === null ? undefined : match[1]
    const value = match === null ? item : match[2]
    if (value.length === 0 || value.length < minLength) continue
    entries.push({ label, value })
  }
  const seen = new Set()
  const unique = entries.filter((entry) => {
    const key = caseSensitive ? entry.value : entry.value.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  unique.sort((a, b) => b.value.length - a.value.length)
  entries.length = 0
  entries.push(...unique)

  let plan
  if (entries.length === 0 && candidates.length > 0 && !warnedPlans.has(`literal:${key}`)) {
    warnedPlans.add(`literal:${key}`)
    console.warn(`${PLUGIN}: ${candidates.length} redaction entries configured but none is usable; check redactMinLength (currently ${minLength}) and that entries are strings`)
  }

  // Expressions compile once per configuration. An unusable one is dropped on
  // its own so the rest of the list keeps working, and the report is deduped.
  const compiled = []
  const rejected = []
  for (const item of patternCandidates.slice(0, MAX_PATTERN_LENGTH_ENTRIES)) {
    if (item.length > MAX_PATTERN_CHARS) {
      rejected.push(`an entry longer than ${MAX_PATTERN_CHARS} characters`)
      continue
    }
    const parsed = parsePatternEntry(item, caseSensitive ? 'g' : 'gi')
    try {
      compiled.push({ regex: new RegExp(parsed.source, parsed.flags), label: parsed.label })
    } catch (error) {
      rejected.push(`${JSON.stringify(parsed.source)} (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  if (rejected.length > 0 && !warnedPlans.has(`pattern:${key}`)) {
    warnedPlans.add(`pattern:${key}`)
    console.warn(`${PLUGIN}: ${rejected.length} redaction pattern(s) ignored: ${rejected.slice(0, 3).join('; ')}`)
  }

  if (entries.length > 0 || compiled.length > 0) {
    // Longest-first ordering keeps a value that contains another intact; the `i`
    // flag is what makes case-insensitive matching possible at all.
    const normalize = (text) => (caseSensitive ? text : text.toLowerCase())
    const literalPattern = entries.length === 0 ? undefined : new RegExp(
      entries.map((entry) => entry.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
      caseSensitive ? 'g' : 'gi',
    )
    const labels = new Map(entries.map((entry) => [normalize(entry.value), entry.label]))
    plan = {
      scrub(text) {
        if (typeof text !== 'string' || text.length === 0) return text
        // Literals run first: an ordinary word list keeps working even when a
        // regular expression in the same configuration is wrong or too broad.
        let out = literalPattern === undefined ? text : text.replace(literalPattern, (found) => {
          const label = labels.get(normalize(found))
          return label === undefined ? '[redacted]' : `[redacted:${label}]`
        })
        for (const { regex, label } of compiled) {
          out = out.replace(regex, label === undefined ? '[redacted]' : `[redacted:${label}]`)
        }
        return out
      },
    }
  }
  planCache = { key, plan }
  return plan
}

/** Most regular expressions one configuration may compile. */
const MAX_PATTERN_LENGTH_ENTRIES = 64

/** Longest accepted regular expression source, to bound per-call cost. */
const MAX_PATTERN_CHARS = 512

/**
 * Split one configured expression into its label, source and flags.
 *
 * `label=/pattern/flags`, `label=pattern`, `/pattern/flags` and a bare `pattern`
 * are all accepted. Flags are de-duplicated, restricted to the ones that change
 * matching, and always include `g` so every occurrence is replaced.
 *
 * @param item - one configured entry.
 * @param defaultFlags - flags to use when the entry names none.
 * @returns the label, source and flags to compile.
 */
function parsePatternEntry(item, defaultFlags) {
  let label
  let body = item
  const labeled = /^([A-Za-z0-9_.-]{1,32})=([\s\S]+)$/.exec(item)
  if (labeled !== null) {
    label = labeled[1]
    body = labeled[2]
  }
  let source = body
  let flags = defaultFlags
  const slashed = /^\/([\s\S]+)\/([a-z]*)$/.exec(body)
  if (slashed !== null) {
    source = slashed[1]
    flags = slashed[2] === '' ? defaultFlags : slashed[2]
  }
  let clean = ''
  for (const flag of flags) {
    if ('dgimsuv'.includes(flag) && !clean.includes(flag)) clean += flag
  }
  if (!clean.includes('g')) clean += 'g'
  return { label, source, flags: clean }
}

/** Last built plan, keyed by the configuration it came from. */
let planCache

/** Configuration shapes that already produced an "unusable entries" warning. */
const warnedPlans = new Set()

/**
 * Scrub the configured strings out of one content-block list.
 *
 * Only text-bearing blocks are touched; images and file references carry no
 * text to match, and rewriting their structure would break rendering.
 *
 * @param blocks - content blocks to scrub.
 * @param plan - redaction plan.
 * @returns the scrubbed list, or the original list when nothing changed.
 */
function scrubBlocks(blocks, plan) {
  if (!Array.isArray(blocks)) return blocks
  let changed = false
  const scrubbed = blocks.map((block) => {
    if (block === null || typeof block !== 'object') return block
    if (block.type !== 'text' && block.type !== 'reasoning') return block
    const text = plan.scrub(block.text)
    if (text === block.text) return block
    changed = true
    return { ...block, text }
  })
  return changed ? scrubbed : blocks
}

/** Scrub the contexts a post-execute decision attaches, or `undefined` when unchanged. */
function scrubContexts(contexts, plan) {
  if (!Array.isArray(contexts) || contexts.length === 0) return undefined
  const scrubbed = scrubMessages(contexts, plan)
  return scrubbed === contexts ? undefined : scrubbed
}

/**
 * Scrub configured strings out of the messages a step would enter with.
 *
 * @param messages - the messages proposed for the step.
 * @param plan - redaction plan.
 * @returns the scrubbed list, or the original list when nothing changed.
 */
function scrubMessages(messages, plan) {
  let changed = false
  const scrubbed = messages.map((message) => {
    if (message === null || typeof message !== 'object') return message
    if (message.source?.kind === PLUGIN) return message
    const content = scrubBlocks(message.content, plan)
    if (content === message.content) return message
    changed = true
    return { ...message, content }
  })
  return changed ? scrubbed : messages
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

/** Failures already reported, so one broken listener does not flood the log. */
const reportedFailures = new Set()

/**
 * Run one listener body, reporting a failure once instead of aborting the turn.
 *
 * These listeners sit on the hot path of every request. A throw in
 * `agent/pre-step` aborts the step, so an uncontained bug here makes the whole
 * harness unusable — which is exactly what an earlier revision did. A failure
 * now degrades that single feature and is reported with the feature named.
 *
 * @param ctx - plugin context.
 * @param feature - feature name used in the diagnostic.
 * @param body - the listener body.
 * @param fallback - value to return when the body throws.
 * @returns the body's result, or the fallback.
 */
async function contained(ctx, feature, body, fallback) {
  try {
    return await body()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const key = `${feature}:${detail}`
    if (!reportedFailures.has(key)) {
      reportedFailures.add(key)
      notify(ctx, 'error', `${feature} failed and was skipped for this request: ${detail}`)
    }
    return fallback()
  }
}

/**
 * Replace the model-facing time context with a UTC-only message.
 *
 * @param payload - the pre-step payload.
 * @param next - the rest of the waterfall.
 * @param config - plugin configuration.
 * @returns the decision to enter the step with.
 */
async function utcPreStep(ctx, payload, next, config) {
  const decision = await next()
  return contained(ctx, 'UTC time context', () => rewriteTimeMessage(decision, payload, config), () => decision)
}

/**
 * Replace the shipped time message with the UTC-only one.
 *
 * @param decision - the decision produced by the rest of the waterfall.
 * @param payload - the pre-step payload.
 * @param config - plugin configuration.
 * @returns the rewritten decision.
 */
async function rewriteTimeMessage(decision, payload, config) {
  if (decision.kind === 'reject' || payload.signal.aborted) return decision
  if (!field(config.utc)) return decision

  const plan = field(config.redactUserMessages) ? redactionPlan(config) : undefined
  const kept = decision.messages.filter((message) => message?.source?.kind !== 'time-context')
  const messages = plan === undefined ? kept : scrubMessages(kept, plan)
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
 * Scrub configured strings out of one tool result.
 *
 * The `tools/post-execute` waterfall is the authoritative seam: the result it
 * returns is what the session stores and what the model reads on replay, so a
 * scrub here cannot be undone by a later re-render from the structured value.
 * Prepending makes this listener outermost, so it scrubs whatever the rest of
 * the waterfall decided.
 *
 * @param ctx - plugin context.
 * @param exec - the dispatched call.
 * @param result - the dispatch outcome.
 * @param next - the rest of the waterfall.
 * @param config - plugin configuration.
 * @returns the decision to accept the scrubbed result with.
 */
async function scrubToolResult(ctx, exec, result, next, config) {
  const decision = await next()
  return contained(ctx, 'string redaction', () => applyRedaction(ctx, exec, result, decision, planFor(config)), () => decision)
}

/** Build the plan once per call so a failure is inside the containment. */
function planFor(config) {
  return redactionPlan(config)
}

/**
 * Apply redaction to a decided tool result.
 *
 * @param ctx - plugin context.
 * @param exec - the dispatched call.
 * @param result - the original dispatch outcome.
 * @param decision - the decision the rest of the waterfall produced.
 * @param plan - redaction plan, or `undefined` when nothing is configured.
 * @returns the decision to use.
 */
function applyRedaction(ctx, exec, result, decision, plan) {
  if (plan === undefined) return decision

  if (decision.kind === 'block') {
    const feedback = scrubBlocks(decision.feedback, plan)
    const contexts = scrubContexts(decision.additionalContexts, plan)
    if (feedback === decision.feedback && contexts === undefined) return decision
    return {
      ...decision,
      feedback,
      ...contexts === undefined ? {} : { additionalContexts: contexts },
    }
  }

  if (Object.hasOwn(decision, 'value')) {
    // A listener replaced the structured value, and a decision cannot carry both
    // value and content. Render it the way the registry would, then scrub text.
    try {
      const tools = ctx.get('tools')
      const tool = tools?.get(exec.name, exec.agent, exec.toolSet)
      const rendered = tool?.output?.render(exec.arguments, decision.value)
      if (Array.isArray(rendered)) {
        const content = scrubBlocks(rendered, plan)
        const contexts = scrubContexts(decision.additionalContexts, plan)
        return {
          kind: 'accept',
          content,
          ...contexts === undefined ? {} : { additionalContexts: contexts },
        }
      }
    } catch {
      // fall through to the accepted value unchanged
    }
    return decision
  }

  // A decision cannot carry both value and content, so a listener that replaced
  // content keeps its shape here; anything it attached to additionalContexts is
  // preserved and scrubbed rather than silently dropped.
  const source = decision.content ?? result.content
  const content = scrubBlocks(source, plan)
  const contexts = scrubContexts(decision.additionalContexts, plan)
  if (content === source && contexts === undefined) return decision
  return {
    kind: 'accept',
    content,
    ...contexts === undefined ? {} : { additionalContexts: contexts },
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
  ctx.on('agent/pre-step', (payload, next) => utcPreStep(ctx, payload, next, config), { prepend: true })
  ctx.on('tools/post-execute', (exec, result, next) => scrubToolResult(ctx, exec, result, next, config), { prepend: true })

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
