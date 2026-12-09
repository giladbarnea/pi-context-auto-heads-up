<div align="center">

# Context Auto Heads-Up

> **Your agent hears when its context fills up.**

[![Pi extension](https://shieldcn.dev/badge/pi-extension.svg?variant=secondary)](https://github.com/earendil-works/pi)
[![npm version](https://shieldcn.dev/npm/%40giladbarnea%2Fpi-context-auto-heads-up.svg?variant=secondary)](https://www.npmjs.com/package/@giladbarnea/pi-context-auto-heads-up)
[![CI tests](https://shieldcn.dev/github/ci/giladbarnea/pi-context-auto-heads-up.svg?workflow=test.yml&branch=main&variant=secondary)](https://github.com/giladbarnea/pi-context-auto-heads-up/actions/workflows/test.yml)
[![Pi 1.10 and 1.11](https://shieldcn.dev/badge/Pi-1.10_%7C_1.11.svg?variant=secondary)](https://github.com/earendil-works/pi)
[![TypeScript](https://shieldcn.dev/badge/typescript.svg?logo=typescript&variant=secondary)](https://www.typescriptlang.org/)
[![MIT license](https://shieldcn.dev/github/license/giladbarnea/pi-context-auto-heads-up.svg?variant=secondary)](https://github.com/giladbarnea/pi-context-auto-heads-up/blob/main/LICENSE)

Long sessions run out of context before the work is done. This extension gives the agent a hidden heads-up as its window crosses 50%, 75% and 90% by default, so it can plan around what's left.

</div>

---

## Install

```sh
pi install npm:@giladbarnea/pi-context-auto-heads-up
```

Pi 1.10 & 1.11 · zero config. In a running session, `/reload`.

---

## What you see, what the agent gets

You get one small notification:

```text
Gave the agent a 75% context heads-up.
```

The agent gets the guidance inside its context. The built-in stops are opinionated: they treat delegation and handoffs as ways to manage context.

| Usage | The agent is told to |
|---|---|
| 50% | Compare progress with the context left; consider delegating noisy read-only work. |
| 75% | Tell you if substantial work remains; delegate implementation work too. |
| 90% | Warn you and any agents it manages; write a handoff if unattended; move direct work to fresh agents. |

- **Once per crossing:** each stop fires once on the way up. A jump past several stops sends only the highest.
- **Never forces a turn:** the heads-up rides into the agent's next model call.
- **After every compaction**, the agent hears its new usage and is told to ignore readings from before.

---

## Make the stops yours

Run `/context-heads-up` to browse the stops and preview their messages. `Enter` edits a message, `P` changes a percentage, `A` adds a stop and `D` removes one. Changes apply at once.

To edit by hand, change `stops` in `~/.pi/agent/pi-context-auto-heads-up.json`, then `/reload`:

```json
{ "stops": [{ "percent": 72.5, "message": "Write a handoff if you're still working." }] }
```

Percentages must be unique, above 0 and at most 100. If the file can't be read or validated, Pi warns and uses the built-in stops, leaving the file untouched.

---

## Under the hood

- **Appended, never rewritten:** a heads-up is persisted after the completed turn. Earlier messages stay byte-identical, so the prompt cache holds, and the heads-up stays in history. [Issue #2](https://github.com/giladbarnea/pi-context-auto-heads-up/issues/2) explains why temporary `context`-hook messages are avoided.
- **Measured, never guessed:** after a compaction or a context edit, the extension waits for the next response's measured usage instead of using an estimate.
- **Resume starts fresh:** a resumed session starts from its current usage, with no retrospective heads-ups.
- **Print mode (`pi -p`):** a crossing on the final answer is recorded instead, so the answer stays printable. The next prompt delivers it, even after a resume.
- **A historical note:** compaction may keep an earlier heads-up in the summary. It records a past crossing, not current usage.

### Works well with

- [`@giladbarnea/pi-simple-team`](https://github.com/giladbarnea/pi-simple-team): the built-in stops tell the agent to delegate to a team, and at 90% to warn the teammates it manages; each teammate hears its own heads-ups.
- [`@giladbarnea/pi-time-sense`](https://github.com/giladbarnea/pi-time-sense): the same kind of hidden note, for time: the agent sees the clock and the session's elapsed time.
- [`@giladbarnea/pi-self-context-meter`](https://github.com/giladbarnea/pi-self-context-meter): the agent can check its usage whenever it wants, between heads-ups.
- [`@giladbarnea/pi-self-edit-context`](https://github.com/giladbarnea/pi-self-edit-context): a heads-up is a good moment for the agent to fold its own context instead of handing off.
- [`@giladbarnea/side`](https://github.com/giladbarnea/pi-side-chat): questions you ask a side chat don't move the main agent's context, so they don't bring its next heads-up closer.
- [`@giladbarnea/pi-wake`](https://github.com/giladbarnea/pi-wake): a wake starts a turn, and that turn carries whatever heads-up is due; Heads-Up never starts a turn itself.

---

## Development

```sh
npm ci
./setup.sh
npm run check
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for the release process and the manual test flow.
