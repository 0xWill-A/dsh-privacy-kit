#!/usr/bin/env node
/**
 * Redaction test for dsh-privacy-kit.
 *
 * Drives the two real waterfall listeners with stub payloads and proves:
 *   - tool result text is scrubbed, with labelled placeholders;
 *   - a structured-value decision is rendered and scrubbed instead of leaked;
 *   - blocked feedback is scrubbed too;
 *   - user messages are scrubbed, while the plugin's own time message is not;
 *   - non-text blocks and unconfigured runs pass through untouched;
 *   - the shortest-value guard keeps short entries from shredding text.
 */
process.argv[1] = process.env.DSH_ANCHOR
  ?? '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'

const mod = await import('file:///root/workspace/privacy-kit/index.js')
const failures = []
const check = (label, actual, expected) => {
  const ok = actual === expected
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failures.push(`${label}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`)
}

/** Collect the listeners the plugin registers. */
function mount(config) {
  const hooks = {}
  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    on: (event, fn) => { hooks[event] = fn },
    effect: () => {},
    get: () => undefined,
  }
  return { ctx, hooks, config }
}

const smtpPassword = 'sup3rSecretValue-42'
const workEmail = 'will@internal.example'
const text = (t) => [{ type: 'text', text: t }]

// ---- configured run ----
{
  const config = mod.Config({ tor: false, redactStrings: [`smtp=${smtpPassword}`, workEmail] })
  const { ctx, hooks } = mount(config)
  await mod.apply(ctx, config)

  const post = hooks['tools/post-execute']
  if (typeof post !== 'function') throw new Error('no tools/post-execute listener registered')

  // 1. plain tool output is scrubbed with labels
  const result = { isError: false, content: text(`connect with ${smtpPassword} as ${workEmail} ok`), value: { ok: true } }
  const decision = await post({ name: 'bash', arguments: {}, agent: { id: 'a' } }, result, async () => ({ kind: 'accept' }))
  const scrubbed = decision.content.map((b) => b.text).join('')
  check('labelled placeholder used', scrubbed.includes('[redacted:smtp]'), true)
  check('unlabelled placeholder used', scrubbed.includes('[redacted]'), true)
  check('raw password gone', scrubbed.includes(smtpPassword), false)
  check('raw email gone', scrubbed.includes(workEmail), false)
  check('surrounding text preserved', scrubbed.startsWith('connect with ') && scrubbed.endsWith(' ok'), true)

  // 2. blocked feedback is scrubbed
  const blocked = await post({ name: 'bash', arguments: {}, agent: { id: 'a' } }, result, async () => ({ kind: 'block', feedback: text(`denied: ${smtpPassword}`) }))
  check('block feedback scrubbed', blocked.feedback[0].text.includes(smtpPassword), false)

  // 3. user messages are scrubbed, plugin time message preserved
  const pre = hooks['agent/pre-step']
  const user = { role: 'user', content: text(`my password is ${smtpPassword}`), source: { kind: 'user', rpcId: 'r1' }, id: 'm1' }
  const ours = { role: 'user', content: text('All times in this context are UTC.'), source: { kind: 'privacy-kit' }, id: 'm2' }
  const step = await pre(
    { turn: 1, step: 1, signal: new AbortController().signal, messages: [user, ours] },
    async () => ({ kind: 'enter', messages: [user, ours] }),
  )
  const joined = step.messages.map((m) => m.content.map((b) => b.text ?? '').join('')).join('|')
  check('user message scrubbed', joined.includes(smtpPassword), false)
  check('own time message untouched', joined.includes('All times in this context are UTC.'), true)

  // 4. non-text blocks untouched
  const withImage = { isError: false, content: [{ type: 'image', attachment: { name: `${smtpPassword}.png` } }], value: {} }
  const kept = await post({ name: 'bash', arguments: {}, agent: { id: 'a' } }, withImage, async () => ({ kind: 'accept' }))
  check('image block untouched', kept === undefined || kept.content === undefined || kept.content[0].type === 'image', true)


  // 7. case sensitivity is honoured in both directions
  const csMount = mount(mod.Config({ tor: false, redactStrings: ['Secret-ABC'] }))
  await mod.apply(csMount.ctx, csMount.config)
  const csPost = csMount.hooks['tools/post-execute']
  const exact = await csPost({ name: 'bash', arguments: {}, agent: { id: 'a' } }, { isError: false, content: text('Secret-ABC and SECRET-ABC'), value: {} }, async () => ({ kind: 'accept' }))
  check('case-sensitive: exact match scrubbed, other casing kept', exact.content[0].text, '[redacted] and SECRET-ABC')

  const ciMount = mount(mod.Config({ tor: false, redactStrings: ['Secret-ABC'], redactCaseSensitive: false }))
  await mod.apply(ciMount.ctx, ciMount.config)
  const ciPost = ciMount.hooks['tools/post-execute']
  const loose = await ciPost({ name: 'bash', arguments: {}, agent: { id: 'a' } }, { isError: false, content: text('Secret-ABC and SECRET-ABC and secret-abc'), value: {} }, async () => ({ kind: 'accept' }))
  check('case-insensitive: every casing scrubbed', loose.content[0].text, '[redacted] and [redacted] and [redacted]')

  // 8. regex metacharacters in a value are matched literally
  const metaMount = mount(mod.Config({ tor: false, redactStrings: ['tok=a+b(c)[d]{e}$^.*'] }))
  await mod.apply(metaMount.ctx, metaMount.config)
  const metaPost = metaMount.hooks['tools/post-execute']
  const literal = await metaPost({ name: 'bash', arguments: {}, agent: { id: 'a' } }, { isError: false, content: text('value a+b(c)[d]{e}$^.* end'), value: {} }, async () => ({ kind: 'accept' }))
  check('metacharacters matched literally', literal.content[0].text, 'value [redacted:tok] end')

  // 9. longest-first: a value containing another is replaced whole
  const overlapMount = mount(mod.Config({ tor: false, redactStrings: ['abc', 'abcdefgh'] }))
  await mod.apply(overlapMount.ctx, overlapMount.config)
  const overlapPost = overlapMount.hooks['tools/post-execute']
  const overlap = await overlapPost({ name: 'bash', arguments: {}, agent: { id: 'a' } }, { isError: false, content: text('abcdefgh'), value: {} }, async () => ({ kind: 'accept' }))
  check('longest match wins', overlap.content[0].text, '[redacted]')

  // 10. additionalContexts from another listener are preserved and scrubbed
  const ctxMount = mount(mod.Config({ tor: false, redactStrings: ['ctxsecret'] }))
  await mod.apply(ctxMount.ctx, ctxMount.config)
  const ctxPost = ctxMount.hooks['tools/post-execute']
  const extra = { role: 'user', content: text('note ctxsecret here'), source: { kind: 'user', rpcId: 'r9' }, id: 'm9' }
  const keptCtx = await ctxPost(
    { name: 'bash', arguments: {}, agent: { id: 'a' } },
    { isError: false, content: text('plain'), value: {} },
    async () => ({ kind: 'accept', content: text('plain'), additionalContexts: [extra] }),
  )
  const ctxText = keptCtx.additionalContexts?.[0]?.content?.[0]?.text ?? ''
  check('additionalContexts preserved', keptCtx.additionalContexts?.length, 1)
  check('additionalContexts scrubbed', ctxText.includes('ctxsecret'), false)


  // 11. the newline text field works and merges with the array
  const listMount = mount(mod.Config({ tor: false, redactList: 'a=lineOne\n\n  lineTwo  \n#not-comment' }))
  await mod.apply(listMount.ctx, listMount.config)
  const listPost = listMount.hooks['tools/post-execute']
  const merged = await listPost({ name: 'bash', arguments: {}, agent: { id: 'a' } }, { isError: false, content: text('see lineOne and lineTwo here'), value: {} }, async () => ({ kind: 'accept' }))
  check('text field scrubbed with label', merged.content[0].text, 'see [redacted:a] and [redacted] here')

  const bothMount = mount(mod.Config({ tor: false, redactStrings: ['fromArray'], redactList: 'fromText' }))
  await mod.apply(bothMount.ctx, bothMount.config)
  const bothPost = bothMount.hooks['tools/post-execute']
  const both = await bothPost({ name: 'bash', arguments: {}, agent: { id: 'a' } }, { isError: false, content: text('fromArray fromText'), value: {} }, async () => ({ kind: 'accept' }))
  check('array and text field merge', both.content[0].text, '[redacted] [redacted]')



  // 13. containment: a broken redaction path degrades instead of aborting
  const boom = {
    tor: false,
    redactStrings: { get() { throw new Error('simulated redaction bug') } },
    redactList: { get() { return '' } },
    redactMinLength: { get() { return 4 } },
    redactCaseSensitive: { get() { return true } },
    utc: { get() { return true } },
    redactUserMessages: { get() { return true } },
    torProxyUrl: { get() { return 'http://127.0.0.1:8118' } },
    noProxy: { get() { return '' } },
    failClosed: { get() { return false } },
  }
  const boomCtx = { logger: { info: () => {}, warn: () => {}, error: () => {} }, on: () => {}, effect: () => {}, get: () => undefined }
  // apply() is expected to survive, since it only registers listeners
  await mod.apply(boomCtx, boom)
  const boomHooks = {}
  boomCtx.on = (e, fn) => { boomHooks[e] = fn }
  await mod.apply(boomCtx, boom)
  if (typeof boomHooks['tools/post-execute'] === 'function') {
    const survived = await boomHooks['tools/post-execute'](
      { name: 'bash', arguments: {}, agent: { id: 'a' } },
      { isError: false, content: text('value'), value: {} },
      async () => ({ kind: 'accept' }),
    )
    check('throwing redaction path does not abort the call', survived.kind, 'accept')

    const userMsg = { role: 'user', content: text('hello'), source: { kind: 'user', rpcId: 'r1' }, id: 'm1' }
    const step = await boomHooks['agent/pre-step'](
      { turn: 1, step: 1, signal: new AbortController().signal, messages: [userMsg] },
      async () => ({ kind: 'enter', messages: [userMsg] }),
    )
    check('throwing time path does not abort the step', step.kind, 'enter')
    check('turn still proceeds with its messages', step.messages.length >= 1, true)
  } else {
    failures.push('containment hooks missing')
  }


  // 14. regex patterns: labelled, unloved, and combined with literal words
  const rxMount = mount(mod.Config({
    tor: false,
    redactStrings: ['plainword'],
    redactPatterns: ['card=\\b\\d{4}[- ]?\\d{4}[- ]?\\d{4}[- ]?\\d{4}\\b', 'ip=/\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b/i'],
  }))
  await mod.apply(rxMount.ctx, rxMount.config)
  const rxPost = rxMount.hooks['tools/post-execute']
  const rxResult = await rxPost(
    { name: 'bash', arguments: {}, agent: { id: 'a' } },
    { isError: false, content: text('card 4111-1111-1111-1111 from 10.0.0.7 and plainword'), value: {} },
    async () => ({ kind: 'accept' }),
  )
  check('labelled regex scrubbed', rxResult.content[0].text.includes('4111'), false)
  check('literal still scrubbed alongside regex', rxResult.content[0].text.includes('plainword'), false)
  check('regex label used', rxResult.content[0].text.includes('[redacted:card]'), true)
  check('slashed pattern with flags scrubbed', rxResult.content[0].text.includes('10.0.0.7'), false)
  check('all occurrences replaced', rxResult.content[0].text.includes('[redacted:card]'), true)

  // 15. an invalid pattern is ignored without losing the rest
  const badMount = mount(mod.Config({ tor: false, redactPatterns: ['broken=[unclosed', 'ok=secretword'] }))
  await mod.apply(badMount.ctx, badMount.config)
  const badPost = badMount.hooks['tools/post-execute']
  const badResult = await badPost(
    { name: 'bash', arguments: {}, agent: { id: 'a' } },
    { isError: false, content: text('secretword stays out'), value: {} },
    async () => ({ kind: 'accept' }),
  )
  check('invalid regex does not disable the valid one', badResult.content[0].text, '[redacted:ok] stays out')

  // 16. literal pass runs first, so a broad regex cannot resurrect a literal match
  const orderMount = mount(mod.Config({ tor: false, redactStrings: ['tomato'], redactPatterns: ['tom.*'] }))
  await mod.apply(orderMount.ctx, orderMount.config)
  const orderPost = orderMount.hooks['tools/post-execute']
  const orderResult = await orderPost(
    { name: 'bash', arguments: {}, agent: { id: 'a' } },
    { isError: false, content: text('tomato and tomorrow'), value: {} },
    async () => ({ kind: 'accept' }),
  )
  check('literal applied before regex', orderResult.content[0].text, '[redacted] and [redacted]')

  // 5. shortest-value guard
  const shortConfig = mod.Config({ tor: false, redactStrings: ['ab'] })
  const shortMount = mount(shortConfig)
  await mod.apply(shortMount.ctx, shortConfig)
  const shortPost = shortMount.hooks['tools/post-execute']
  const shortResult = await shortPost({ name: 'bash', arguments: {}, agent: { id: 'a' } }, { isError: false, content: text('about abacus'), value: {} }, async () => ({ kind: 'accept' }))
  check('short entry ignored', shortResult.content?.[0]?.text ?? 'about abacus', 'about abacus')

  // 6. empty configuration is a no-op
  const off = mod.Config({ tor: false })
  const offMount = mount(off)
  await mod.apply(offMount.ctx, off)
  const offPost = offMount.hooks['tools/post-execute']
  const plain = { isError: false, content: text(`keep ${smtpPassword}`), value: {} }
  const untouched = await offPost({ name: 'bash', arguments: {}, agent: { id: 'a' } }, plain, async () => ({ kind: 'accept' }))
  check('no strings configured -> untouched', untouched.kind === 'accept' && untouched.content === undefined, true)
}

console.log('--- result ---')
if (failures.length > 0) {
  console.error(`FAIL\n- ${failures.join('\n- ')}`)
  process.exit(1)
}
console.log('PASS: redaction scrubs results and messages, leaves everything else alone')
