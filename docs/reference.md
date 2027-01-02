# Reference

Back to the [README](../README.md).

## Set it up

- `becario init --org <organization>` creates the App in an organization. Each person creates their own App, so the bot has the name you choose.
- `becario service` prints a systemd unit, and `becario once` looks for work a single time.
- `.github/becario.yml` goes on the default branch. It also accepts:

```yaml
test_files: ^test/      # regular expression that says which files are tests
image: node:24-bookworm # it must have bash, git and curl
```

`setup` runs with internet, before the bot reads the issue. `test` runs without internet.

### Private dependencies

If `setup` downloads code from other private repositories, allow them in `~/.config/becario/env`, and install your GitHub App in them too:

```sh
BECARIO_PRIVATE_DEPS=org/app:org/lib+org/ui,org/web:org/ui
```

`setup` of `org/app` can then read `org/lib` and `org/ui` with git, and nothing else. This covers npm, Go, Cargo, pip and submodules when they point to GitHub, also with SSH addresses.

- **`setup` runs code from the repository while that permission is alive.** It only reads those repositories, and it is revoked before the model starts. Still, anyone who can push to `org/app` could use it to read them, so allow only what those people may see.
- Write each name exactly as your dependency files do, including capitals. List the private dependencies of your dependencies too.
- It only works for private repositories, and with dependencies of the same owner.

### Private package registries

For packages in GitHub Packages, a private npm registry, Artifactory or similar, say which token `setup` uses, and for which server:

```sh
NODE_AUTH_TOKEN=...   # a token that can only read packages
BECARIO_REGISTRY_TOKENS=org/app:NODE_AUTH_TOKEN@npm.pkg.github.com
```

The repository names the variable as usual, for example in its `.npmrc`:

```ini
@org:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

- **The VM never sees the token.** It gets a fake one that is swapped for the real one outside, only towards that server, and only during `setup`.
- **Use a read-only token.** Code in `setup` cannot copy it, but it can use it on that server.
- Add more with `+`: `org/app:NODE_AUTH_TOKEN@npm.pkg.github.com+PIP_TOKEN@pypi.example.com`. It works when the token travels in a header, also as a Basic password.
- It only works for private repositories, and the server must use HTTPS on port 443 with a public domain name.

## Choose what pays for it

Fill in the keys you have in `~/.config/becario/env`. The bot uses them in this order, and moves on when one runs out:

| Key | What it spends | Runs on |
|---|---|---|
| `ANTHROPIC_API_KEY` | Claude API. Max, Ultra and Team plans [include monthly credits](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers) | Claude Code (`claude -p`) |
| `CLAUDE_CODE_OAUTH_TOKEN` | Your Claude plan, with the token from `claude setup-token`. These are the same limits you use | Claude Code (`claude -p`) |
| `OPENROUTER_API_KEY` | Free models: GLM 5.3, then Nemotron 3 Ultra | [OpenCode](https://opencode.ai) |

- It tries an exhausted key again after an hour, or when the plan says its limit resets.
- **So that it never charges you:** turn off auto-reload in the Claude Console and buy no extra credits there. On your plan, the bot stops as soon as Claude reports usage beyond it.
- **Your plan is yours:** use its token only for your own bot. If a team shares the bot, use an API key. The token only goes to Claude Code. Claude paid by API, such as `openrouter/anthropic/claude-opus-5.6`, can run in OpenCode with `BECARIO_ALLOW_PAID=1`.
- For another order, or only some of them, set `BECARIO_MODELS`. For example: `claude-plan/claude-sonnet-5-6,openrouter/z-ai/glm-5.3:free`.

### Your own gateway

Any service that speaks the OpenAI or Anthropic API works, such as LiteLLM, Vercel AI Gateway or a model provider. It runs on OpenCode, and goes before the other keys:

```sh
BECARIO_GATEWAY_URL=https://gateway.example.com/v1  # the base URL, without /chat/completions or /messages
BECARIO_GATEWAY_KEY=...                             # an API key
BECARIO_GATEWAY_MODELS=model-a,model-b              # as your gateway names them, in order
BECARIO_GATEWAY_API=openai                          # or anthropic
BECARIO_GATEWAY_PRIVATE=0                           # 1: it may receive code from private repositories
```

- **It needs HTTPS on port 443, a public domain name and a certificate from a public authority.** One that only exists inside your network does not work yet.
- **The bot cannot tell what it costs:** set a spending limit in your gateway.
- **The model must support tool calls, and a context of 128,000 tokens.** We only measured the models in [How well it works](#how-well-it-works).
- In `BECARIO_MODELS`, its models are `gateway/<model>`.

## Use it

Add the `becario` label to an issue, or write `@my-bot fix this`. Only people with write access can start it. It reacts with 👀 in about 10 seconds and keeps one comment up to date with its progress.

- **Try again:** add `becario` again.
- **Stop it:** close the issue or remove `becario-working` before it publishes.
- **Review its pull request:** leave your remarks there and add `becario`. It pushes another commit.
- **It asks when it cannot tell what is right:** it leaves one to three questions. Answer in a comment that mentions it, and it continues.
- **CI fails on its pull request:** it reads the log and pushes a fix, at most twice. It does nothing if the main branch fails the same check, or if someone else pushed to the branch.
- **Someone already has a pull request for the issue:** it does not compete, unless you mention it with the word `anyway`.

The label shows the result: `becario-done`, `becario-no-change`, `becario-question`, `becario-failed`, `becario-stopped` or `becario-rejected`.

## How it works

1. It reads the issue and its approval in one query. If the text changed after the approval, it refuses.
2. It creates a microVM and runs `setup`, before reading the issue and without any key.
3. It closes the network, except for the model provider, and checks that it is closed. The VM gets a fake key that is swapped for the real one outside. It has no GitHub token: for a private repository it gets a read-only one just to clone, and that is revoked before `setup`. Only if you allow [private dependencies](#private-dependencies), `setup` gets another one.
4. The model writes a test that fails, and the bot posts that failure in the issue. Then the model looks for the fix.
5. If the suite does not pass, the model gets a second turn. If the model fails, the next one starts from scratch. The same model is not repeated on another account, unless the first one ran out of quota.
6. The bot runs the suite with the fix and again without it, to know whether the new test proves anything.
7. It checks the changed files and commits through the API. It refuses changes to CI, dependencies, agent configuration and symbolic links.
8. It opens a draft pull request. A person reviews and merges it.

## How well it works

We gave the same 9 real bugs, from open source projects in Go, Rust, Python, JavaScript and TypeScript, to each engine on 2027-01-01. Each project's own tests for the fix stayed hidden from the model and decided whether it was right.

| Engine | Model | Fixed | Median per bug | Cost of the 9 |
|---|---|---|---|---|
| Claude Code | Claude Opus 5.6, `low` effort | 7 of 9 | 2.4 min | Within a Claude plan |
| OpenCode | Claude Opus 5.6, `low` effort | 7 of 9 | 2.7 min | $2.33 |
| [fx](https://github.com/vercel-labs/fx) 0.0.21 | Claude Opus 5.6, `low` effort | 6 of 9 | 2.4 min | $6.54 |
| OpenCode | GLM 5.3, free | 5 of 9 | 13 min | $0 |
| fx 0.0.21 | GLM 5.3, free | 3 of 9 | 16 min | $0 |

**This is a small sample: 9 bugs and one run per bug.** A difference of one or two bugs can be luck. The costs are estimates from tokens and OpenRouter prices. Becario does not include fx; we added it only for this comparison.

## Options

Set them in `~/.config/becario/env` or in the environment. The environment wins.

| Variable | Default | What it does |
|---|---|---|
| `BECARIO_OWNERS` | the App's owner | Other accounts where it can work, separated by commas. It ignores the rest |
| `BECARIO_PRIVATE_DEPS` | none | Other private repositories that `setup` can read. See [Private dependencies](#private-dependencies) |
| `BECARIO_REGISTRY_TOKENS` | none | Tokens that `setup` can use in private registries. See [Private package registries](#private-package-registries) |
| `BECARIO_MODELS` | from your keys | Models in order, separated by commas: `claude-api/…`, `claude-plan/…`, `gateway/…` or `openrouter/…:free`. OpenCode's own free models (`opencode/…-free`) work too, but its terms do not allow unattended use |
| `BECARIO_CLAUDE_MODEL` | `claude-opus-5-6` | The Claude model, when `BECARIO_MODELS` is not set |
| `BECARIO_CLAUDE_EFFORT` | `low` | How much Claude thinks: `low`, `medium`, `high`, `xhigh` or `max`. More effort takes longer and spends more |
| `BECARIO_ALLOW_PAID` | off | `1` allows OpenRouter and OpenCode models that are not free |
| `BECARIO_MAX_PER_DAY` | 5 | Jobs per day |
| `BECARIO_MAX_PARALLEL` | 1 | Jobs at the same time, each in its own VM. Each one needs 2.5 GB of free memory |
| `BECARIO_AGENT_SECONDS` | 900 | Longest turn of the model |
| `BECARIO_SETUP_SECONDS` | 420 | Longest `setup`. Raise it for repositories that take long to compile |
| `BECARIO_TEST_SECONDS` | 400 | Longest run of `test` |
| `BECARIO_REPRODUCE` | on | `0` asks for the test and the fix in one turn |
| `BECARIO_FIX_CI` | on | `0` leaves its pull requests alone when CI fails. Needs read access to Checks and Actions in your GitHub App |
| `BECARIO_REVIEW` | off | `1` adds another session that tries to break the fix |
| `BECARIO_POLL_SECONDS` | 10 | How often it checks GitHub. No changes, no quota spent |
| `BECARIO_LABEL` | `becario` | The label that starts it |
| `BECARIO_LISTEN` | off | `127.0.0.1:7140` serves `/healthz` and `/status` |
| `BECARIO_REPOS_FILE` | none | JSON list with the settings of repositories that have no `.github/becario.yml` |
| `BECARIO_SANDBOX` | `microsandbox` | Where the VMs run. See below |

Names from before it was called Becario still work: `JR_…` options, `.github/jr.yml`, `~/.config/jr` and `jr/` branches. The new name wins. For the old label, set `BECARIO_LABEL=jr`.

## Build on it

Pin a version and call `start` with what is yours. You do not need a fork:

```ts
import { type Provider, start } from "becario";

const cloud: Provider = { /* create, hasRoom, sweep: see src/machine.ts */ };

await start({ sandboxes: { cloud }, defaults: { BECARIO_SANDBOX: "cloud", BECARIO_NAME: "my-bot" } });
```

## Limits

- Private repositories need a Claude key, or a gateway with `BECARIO_GATEWAY_PRIVATE=1`: private code never goes to free models. `setup` can download [private dependencies](#private-dependencies) and use [private package registries](#private-package-registries) if you allow them.
- One issue at a time, in a VM with 2 GB of memory. `BECARIO_MAX_PARALLEL` allows more. Two with the same number never run together, even from different repositories.
- Not tested yet: a real Claude plan token inside microsandbox, and Claude in microsandbox on a Mac. Claude with an API key was tested in microsandbox on Linux.
- The model does not read HTML comments or invisible characters in the issue, because the person who approves it cannot see them. This is a filter, not a guarantee.
- Code inside the VM can lie about its own tests. The pull request's CI and your review are the final check. That CI must not expose secrets to `becario/*` branches.
- Logs and code comments are in Spanish.
