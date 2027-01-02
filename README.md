# Becario

A bot you host yourself. Approve a GitHub issue, and it reproduces the bug in a disposable microVM, fixes it and opens a draft pull request. It runs on Claude, on free models, or on your own AI gateway.

## Install

You need Linux with KVM or an Apple Silicon Mac, [Bun](https://bun.sh) 1.4.5 or later, and [microsandbox](https://docs.microsandbox.dev).

```sh
bun install -g git+https://github.com/minkaworks/becario.git
becario init --name my-bot      # creates your own GitHub App
$EDITOR ~/.config/becario/env   # add one key: Claude API, Claude plan, OpenRouter or your gateway
becario doctor                  # says what is missing
becario run
```

Then add `.github/becario.yml` to each repository:

```yaml
setup: npm ci    # optional; has internet
test: npm test   # required; no internet
```

## Use

Add the `becario` label to an issue, or write `@my-bot fix this`. Only people with write access can start it. For changes, comment on its pull request and add the label again.

## Safety

- The model never sees your keys or a GitHub token, and its network only reaches the model provider.
- Private code only goes to Claude, or to your gateway if you allow it. Never to free models.
- It cannot change CI, dependencies or agent configuration, and it never merges. Review its work: code in the VM can lie about its own tests.

## Results

| Engine and model | Fixed | Median |
|---|---|---|
| Claude Code, Opus 5.6 `low` | 7 of 9 | 2.4 min |
| OpenCode, Opus 5.6 `low` | 7 of 9 | 2.7 min |
| OpenCode, GLM 5.3 (free) | 5 of 9 | 13 min |

Nine real bugs, one run each: a small sample. [Full comparison](docs/reference.md#how-well-it-works).

## More

[Keys and costs](docs/reference.md#choose-what-pays-for-it) · [Options](docs/reference.md#options) · [How it works](docs/reference.md#how-it-works) · [Extend it](docs/reference.md#build-on-it) · [Limits](docs/reference.md#limits)

To develop: `make check` runs types and tests, and `make real` runs real microVMs.

[MIT](LICENSE)
