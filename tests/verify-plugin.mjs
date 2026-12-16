#!/usr/bin/env node
/**
 * Behavioural test for dsh-privacy-kit's Host half.
 *
 * It loads the plugin with the same argv anchor the harness process has, runs
 * apply() against stub services, then checks:
 *   1. the patched-in time message is UTC-only and never mentions a reported zone;
 *   2. the plugin's proxy installation makes a real request exit through Tor;
 *   3. disposal restores the previous dispatcher and environment.
 *
 * Run: node tests/verify-plugin.mjs
 */
process.argv[1] = process.env.DSH_ANCHOR
  ?? '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'

const mod = await import('file:///root/workspace/privacy-kit/index.js')
const failures = []

const listeners = []
const postExecuteListeners = []
const effects = []
const logs = []
const ctx = {
  logger: {
    info: (m) => logs.push(['info', m]),
    warn: (m) => logs.push(['warn', m]),
    error: (m) => logs.push(['error', m]),
  },
  on(event, fn) {
    if (event === 'agent/pre-step') listeners.push(fn)
    else if (event === 'tools/post-execute') postExecuteListeners.push(fn)
    else throw new Error(`unexpected event: ${event}`)
  },
  effect(fn) {
    effects.push(fn())
  },
}

const config = mod.Config({})
const before = process.env.HTTP_PROXY
await mod.apply(ctx, config)

if (listeners.length !== 1) failures.push(`expected 1 pre-step listener, got ${listeners.length}`)

// ---- feature 1: UTC ----
const reportedZone = 'Pacific/Kiritimati'
const human = {
  role: 'user',
  content: [{ type: 'text', text: 'what time is it?' }],
  source: { kind: 'user', rpcId: 'rpc-1', clientTimeZone: reportedZone },
}
// The inner (shipped) plugin appends its own zone-bearing message; the outer
// privacy-kit listener must strip it and leave exactly one UTC message.
const shippedTimeMessage = {
  role: 'user',
  content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: 2026-12-16T21:14:39+14:00[Pacific/Kiritimati]\nBrowser time zone for this request: Pacific/Kiritimati.' }],
  source: { kind: 'time-context', form: 'snapshot', sections: [] },
}
const decision = await listeners[0](
  { agent: { id: 'a' }, turn: 1, step: 1, signal: new AbortController().signal, messages: [human], modelSelection: {} },
  async () => ({ kind: 'enter', messages: [human, shippedTimeMessage] }),
)
if (decision.messages.some((m) => m.source?.kind === 'time-context')) failures.push('shipped time-context message was not stripped')
if (decision.messages.length !== 2) failures.push(`expected caller + one time message, got ${decision.messages.length}`)
const injected = decision.messages.at(-1)
const text = injected.content.map((p) => p.text ?? '').join('')
console.log('--- time message ---')
console.log(text)
if (!/T\d{2}:\d{2}:\d{2}\+00:00\[UTC\]/.test(text)) failures.push('time context is not UTC')
if (text.includes(reportedZone)) failures.push('reported browser zone leaked')
if (injected.source?.kind !== 'privacy-kit') failures.push(`unexpected source kind ${injected.source?.kind}`)

// ---- feature 2: Tor ----
console.log('--- egress ---')
const res = await fetch('https://check.torproject.org/api/ip', { signal: AbortSignal.timeout(40000) })
const body = await res.json()
console.log(JSON.stringify(body))
if (body.IsTor !== true) failures.push('egress is not Tor')
if (process.env.HTTP_PROXY !== 'http://127.0.0.1:8118') failures.push('proxy env not published')

// ---- disposal restores ----
for (const dispose of effects.reverse()) await (typeof dispose === 'function' ? dispose() : dispose)
console.log(`env restored: ${process.env.HTTP_PROXY === before ? 'yes' : 'no'}`)
if (process.env.HTTP_PROXY !== before) failures.push('previous proxy env not restored')

// ---- a broken proxy URL must not disable the plugin ----
{
  const broken = mod.Config({ torProxyUrl: 'socks5://127.0.0.1:9050' })
  const inner = []
  const brokenCtx = {
    logger: { info: () => {}, warn: () => {}, error: (m) => inner.push(m) },
    on: (e, fn) => { if (e === 'agent/pre-step') inner.push(fn) },
    effect: () => {},
  }
  try {
    await mod.apply(brokenCtx, broken)
    const reported = inner.some((v) => typeof v === 'string' && v.includes('could not be installed'))
    if (!reported) failures.push('invalid proxy URL was not reported')
    else console.log('containment: invalid SOCKS URL reported, plugin still mounted')
    const handler = inner.find((v) => typeof v === 'function')
    if (typeof handler !== 'function') failures.push('time feature missing after proxy failure')
  } catch (error) {
    failures.push(`invalid proxy URL threw instead of being contained: ${error?.message ?? error}`)
  }
}

console.log('--- result ---')
if (failures.length > 0) {
  console.error(`FAIL\n- ${failures.join('\n- ')}`)
  process.exit(1)
}
console.log('PASS: UTC message + Tor egress + clean disposal')
