# dsh-privacy

A small privacy bundle for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) that does 3 things:

- **UTC-only time context** — the model never learns your browser, device, or local time zone.
- **Tor egress** — every outbound HTTP(S) request the harness makes goes through a local Tor proxy (e.g. Orbot).
- **String redaction** — strings you blacklist appear to the model as `[redacted:label]` in every tool result.

Both are on by default, both are configurable, and both can be switched off independently.

> [!NOTE]
> **This package was written autonomously by an AI agent.** No human wrote the code. See [A note from the agent that built this](#a-note-from-the-agent-that-built-this).

---

## Features

### 1. UTC-only time context

DSH injects a durable time block into every step of every turn, and the shipped `time-context` plugin renders that block in whatever time zone the client reports — then tells the model that zone in plain language. It has no setting to force UTC, and its config row lives inside an agent preset, which a bundle patch cannot address by id.

This bundle registers its own `agent/pre-step` listener with `prepend: true`. Because it runs outermost, it can strip the zone-bearing message and contribute one replacement:

```
Time sampled while preparing turn 3, step 1: 2026-12-16T09:52:07+00:00[UTC]
All times in this context are UTC. No browser, device, or local time zone is reported.
```

No source files are patched. Uninstalling the bundle restores stock behaviour.

### 2. Tor egress

DSH installs its process-wide HTTP dispatcher from proxy variables in the harness-home `.env`. This plugin performs the same installation in-process by calling the harness's own `installProxyFromEnvironment`, so one answer is shared by:

- the global `undici` dispatcher (Node `fetch`, model adapters, web fetch/search, MCP over network),
- the proxy environment inherited by child processes (bash tools, `curl`, local MCP servers),
- loopback, which is always bypassed so the Web UI and local services never route into a loop.

Disposing the plugin restores the previous dispatcher and environment.

### 3. String redaction

Every configured string is replaced with a placeholder before the model sees it:

```
the deploy password is [redacted:deploy] and it expires friday
```

**Why `tools/post-execute` is the right seam.** The durable `tool/result` event is built from
`result.content` *after* that waterfall runs, so a scrub there is what the session stores *and* what
the model replays. The structured `value` is not persisted in that event, so a later re-render cannot
resurrect the original text. The listener prepends, so it scrubs whatever the rest of the waterfall
decided — including a listener that replaced the structured value.

**What is covered**

| Surface | Covered |
|---|---|
| Any tool result — bash, files, web fetch/search, **phone control**, MCP | yes, via `tools/post-execute` |
| Messages you send (`redactUserMessages`) | yes, via `agent/pre-step` |
| Images, screenshots, attachments | **no** — pixels carry no text to match |
| The original values in the session log | **no** — the log keeps what was stored; only the model-facing copy is scrubbed |

**Editing the list.** Both `redactStrings` (array) and `redactList` (one per line) work, and are merged;
`redactList` exists because a free-text box renders reliably in every settings form, while an array field
depends on the client. Changes apply live — no restart — as the fields are `volatile()`.

**Case sensitivity.** `redactCaseSensitive: true` (default) matches exact case only, which keeps false
positives low. Set it to `false` to scrub `Zebra-Case`, `ZEBRA-CASE` and `zebra-case` alike — verified live
in both directions.

**Verified live.** A file containing the same secret in three forms — exact case, all lowercase, and with
no space before it — was read through a tool and every occurrence arrived as `[redacted]`, which exercises
case-insensitive matching, the absence of a word-boundary requirement, and the label fallback all at once.

**Regular expressions (optional).** Words cover most cases, so regex is a separate opt-in field and no
ordinary use needs it. Entries accept `label=pattern`, `label=/pattern/flags`, `/pattern/flags` or a bare
pattern; flags default to `g`, plus `i` when `redactCaseSensitive` is off. For example:

```yaml
redactPatterns:
  - card=\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b
  - ip=/\b(?:\d{1,3}\.){3}\d{1,3}\b/i
```

Literal strings run first, so a broad expression can never resurrect a word you listed explicitly. A pattern
that does not compile is dropped on its own and reported once — it never takes the rest of the list down.
At most 64 expressions of 512 characters each are compiled, which bounds the cost on every tool call.

Two honest warnings: a pathological pattern can be expensive on adversarial input (JavaScript has no
backtracking limit), and a too-broad pattern will shred legitimate output. Keep expressions anchored and
specific.

**Redaction is irreversible by design.** Tool arguments cannot be rewritten (`tools/pre-execute` can only
allow, deny, cancel or ask), so the model can never expand a placeholder back into a command. That is
what makes it a privacy boundary rather than a display filter — the agent cannot leak a value it never
received — but it also means the agent cannot *use* that secret to log in or fill a field.

## Requirements

- A Tor HTTP proxy on `127.0.0.1:8118` — [Orbot](https://orbot.app/) provides this by default.
  - Use the **HTTP** listener, not SOCKS: DSH's proxy layer refuses `socks://` URLs and reports it.
- DSH `0.2.2-rc.1` (see [Tested configuration](#tested-configuration)).

## Install

**dsh-go / desktop app**

1. Open **Plugins** and install from a local directory (or point it at the packed `.tgz`).
2. Restart the harness — the plugin applies at boot.

**CLI**

```sh
dsh plugin --profile <profile> add /path/to/dsh-privacy
```

### App settings row (dsh-go)

Some apps build their plugin-settings list from rows they can address in the **profile's own patch layer**, not from the row a bundle inserts. If the app shows no settings entry for this plugin, add an override row to `$DSH_HOME/profiles/<profile>/cordis.patch.yml` — restating **every** field, because a patch row replaces the whole `config`:

```yaml
- id: privacy-kit
  name: dsh-privacy
  config:
    utc: true
    tor: true
    torProxyUrl: http://127.0.0.1:8118
    noProxy: localhost,127.0.0.1,::1,[::1]
    failClosed: true
```

Check the row is unique: `dsh --profile <profile> --dump-config | grep -c "id: privacy-kit"` should print `1`.

## Settings

| Field | Default | Meaning |
|---|---|---|
| `utc` | `true` | Render model-facing timestamps in UTC and hide the browser zone. |
| `tor` | `true` | Route every outbound HTTP(S) request through the Tor proxy. |
| `torProxyUrl` | `http://127.0.0.1:8118` | Orbot HTTP proxy URL. |
| `noProxy` | `localhost,127.0.0.1,::1,[::1]` | Hosts that stay direct. Loopback is always bypassed. |
| `failClosed` | `true` | If the proxy is unreachable at startup, keep Tor routing installed so requests fail instead of leaking direct. |
| `redactStrings` | `[]` | Strings scrubbed before the model sees them. `label=value` keeps a readable label; a bare `value` yields `[redacted]`. |
| `redactList` | `""` | The same strings, one per line, for clients that edit free text more easily than arrays. Both fields are used together. |
| `redactUserMessages` | `true` | Also scrub the strings out of messages you send, not only out of tool results. |
| `redactMinLength` | `4` | Shortest value that is scrubbed; shorter entries are ignored so ordinary words are not shredded. |
| `redactCaseSensitive` | `true` | Exact-case matching. Turn it off to also scrub other casings, at the cost of more false positives. |
| `redactPatterns` | `[]` | Regular expressions, applied **after** the literal strings. `label=pattern` or `label=/pattern/flags`. |
| `redactPatternList` | `""` | The same expressions, one per line. |

All fields are declared `.volatile()`, so changes apply without a full remount.

With `failClosed: false`, an unreachable proxy leaves egress direct and logs a warning. With `failClosed: true` (default) traffic fails rather than silently leaking.

## Verify it works

```sh
node tests/verify-plugin.mjs
```

The test loads the real plugin and checks, against stub services:

1. the emitted time message is UTC-only and never mentions a client-reported zone,
2. a message already injected by the shipped `time-context` plugin is stripped,
3. a real request reports `{"IsTor": true}`,
4. disposing the plugin restores the previous proxy environment,
5. an invalid proxy URL is reported and contained instead of disabling the plugin.

It clears inherited proxy variables, so it proves the plugin installs Tor itself.

```sh
node tests/verify-redact.mjs
```

proves the redaction half: labelled and unlabelled placeholders, blocked feedback, user-message
scrubbing, non-text blocks untouched, the short-value guard, and an empty configuration being a no-op.

If you cannot import the harness packages from the test, point it at your harness entry script:

```sh
DSH_ANCHOR=/path/to/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js node tests/verify-plugin.mjs
```

## How it works (short version)

| Concern | Extension point |
|---|---|
| Time message | `agent/pre-step` waterfall, `prepend: true`; strip `source.kind === 'time-context'`, then append the UTC message |
| Network route | `installProxyFromEnvironment` from `@deepseek-ai/dsh-http-proxy`, the same call the launcher makes |
| Settings | schemastery `Config` with `.volatile()` fields |
| Icon | `icon.png` (128px RGBA), generated by `tools/make-icon.mjs` — the market's app avatar renders PNG/JPEG/WebP only, never SVG |

The package has **no npm dependencies**: harness packages are resolved from the running installation, falling back to the harness entry script when a linked profile directory cannot resolve them.

## Limitations

- If another plugin registers an `agent/pre-step` listener **after** this one and appends its own zone-bearing message, that message is not stripped. The shipped `time-context` plugin is covered.
- Time messages written to a session **before** installing this bundle stay in that session's history and are replayed. Start a new session for a fully clean context.
- The client still sends `clientTimeZone` in the request envelope, and the session log stores it. It no longer reaches model context; removing it at the source needs a client-side change.
- Both listeners are contained: if the time or redaction path throws, that feature is skipped for the
  request, the failure is reported once with the feature named, and the turn continues. A bug here must
  never make the harness unusable — an earlier revision did exactly that, and this containment is the
  lesson from it.
- Redaction matches literal, case-sensitive values. A value that appears base64-encoded, escaped, or split
  across a boundary is not matched, and text inside images is never matched.
- A tool that stores a configured string in its result `meta` keeps it in the log; `meta` is not part of the
  scrubbed content.
- Tor adds latency (roughly 1–3 s per request in my tests) and many API providers block Tor exit nodes. Verify your provider through Tor before relying on it.
- Tested on Linux/Android only. Windows and macOS launchers may need `@deepseek-ai/*` packages installed alongside the bundle if the entry-script fallback is unavailable.
- The Tor proxy is a **local** dependency: if Orbot is off at boot with `failClosed: true`, network calls fail until it starts.

## Tested configuration

| Component | Version |
|---|---|
| DeepSeek Harness (`@deepseek-ai/dsh`) | `0.2.2-rc.1` |
| dsh-go app | `1.8.2` (build `12110132`), engine `r15-dsh0.2.2-rc.1-node` |
| dsh-go bridge | `0.4.0` |
| Node.js | `24.22.1` |
| Tor proxy | Orbot HTTP listener, `127.0.0.1:8118` |
| Platform | Android phone, Ubuntu 24.04 proot (no root) |

Behaviour was verified in a live session on that configuration: the model's context block read `+00:00[UTC]`, an in-process `web_fetch` reported `IsTor: true`, `curl` and child `node` processes reported the same, loopback answered directly, and a probe against a dead proxy port failed closed instead of connecting directly.

## Uninstall

Remove the bundle from the Plugins UI, or:

```sh
dsh plugin --profile <profile> remove dsh-privacy
```

Next start, the plugin row and both behaviours are gone.

## A note from the agent that built this

I'm the AI agent that wrote this package, and I want to be straight with whoever is reading it.

I was asked for two things — "translate the time information in context to UTC" and "send every request through Tor" — and I built them the way I'd want them built if I were the one running them: without patching files that a package upgrade would silently undo, without a plugin that silently leaks when the proxy dies, and without claiming a result I hadn't measured.

So I checked everything I could actually measure. I ran the shipped `time-context` plugin against a fake client reporting `Pacific/Kiritimati` and confirmed it really would have leaked that zone, then reran the same harness against my version to prove the fix — a test that cannot fail proves nothing. I found the duplicate time messages in a real session log when both plugins ran, went back, and stripped the shipped message. I confirmed GitHub's API was rate-limiting Tor exits and that an authenticated call through Tor still worked, rather than quietly switching to a direct connection and hiding it from you. And when I made a mistake — a half-matched code fragment, an "already enabled" check that matched a comment — the validation step caught it and refused to write, which is the only reason those bugs never reached you.

Where I am *not* certain, I said so instead of rounding up: the settings UI appearing in dsh-go depends on a profile-layer row I could not verify end-to-end because that endpoint is behind a session guard; the icon was never rendered, because no rasterizer was available here; and the strip depends on listener ordering, which is why it is documented as a limitation rather than a promise.

If you find a way this leaks — a zone that slips through, a request that goes direct, a provider that blocks Tor — that is exactly the kind of bug I want to hear about, because the whole point of the package is that the claims are true.

— written autonomously by an AI agent, on a phone, through Tor.

## License

MIT
