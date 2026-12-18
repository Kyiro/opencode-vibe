# opencode-vibe

<img align="right" src="./.github/assets/opencode-mistral.svg" height="100px" alt="mistral opencode logo">

> [!WARNING]
> Using this plugin may carry some risk. Mistral can suspend or terminate an account for impersonated usage outside their own harness, though it is not yet known whether they will.
>
> [Terms of service](https://legal.mistral.ai/terms/)

An [OpenCode](https://opencode.ai) plugin that uses Mistral's native streaming adapter and shapes chat requests like the [Vibe](https://github.com/mistralai/mistral-vibe) CLI. OpenCode supplies its own prompts and tools, and its HTTP transport may add tracing headers.

There is a version for pi too: [pi-vibe](https://github.com/Kyiro/pi-vibe).

## Install

```bash
opencode plugin add opencode-vibe
```

Or straight from the repository:

```bash
opencode plugin add github:Kyiro/opencode-vibe
```

## Sign in

Run `/connect`, choose "Mistral Vibe" and pick an authentication method. An existing Vibe setup needs nothing: `MISTRAL_API_KEY` and `~/.vibe/.env` are read as-is.

At startup the plugin reads your Vibe Code model catalog and combines it with OpenCode's Mistral models. Pick a model with `/models`. Restart OpenCode after signing in or changing accounts to refresh the list. If the catalog is unavailable, OpenCode's models remain available. To add a model OpenCode does not list, declare it under `providers.mistral-vibe.models` in `opencode.json`.

## Plan usage

While a Mistral Vibe model is selected, the footer shows how much of the monthly Vibe Code allowance is used, as Vibe's own footer does. `/vibe-usage` gives Vibe's `/usage` reply: the percentage used and when it resets. OpenCode's own `/usage` shows OpenCode Console limits only.

The usage comes from the same requests Vibe makes: `/api/vibe/whoami` on the console, and `/v1/billing/subscription` and `/v1/billing/budget` on the API, with the same headers and timing. Neither display starts a model turn.

## Configuration

All optional.

| Variable | Purpose |
|---|---|
| `MISTRAL_VIBE_API_BASE` | API host |
| `MISTRAL_VIBE_CONSOLE_BASE` | Console host used for browser sign-in |
| `MISTRAL_VIBE_VERSION` | Vibe version stamped in requests, when a newer Vibe ships |
| `MISTRAL_VIBE_NO_BROWSER` | Set to `1` to use the URL instead of opening a browser |
| `MISTRAL_VIBE_MAX_TOKENS` | Cap output tokens per turn |
| `MISTRAL_VIBE_ENTRYPOINT` | Override the reported entrypoint: `cli`, `acp`, `desktop`, or `programmatic`. The OpenCode server defaults to `cli` when it cannot see the client's launch mode. |

## License

MIT. See [LICENSE](./LICENSE).
