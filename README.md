# opencode-vibe

<img align="right" src="./.github/assets/opencode-mistral.svg" height="100px" alt="mistral opencode logo">

An [OpenCode](https://opencode.ai) plugin for Mistral that sends the same requests as the [Vibe](https://github.com/mistralai/mistral-vibe) CLI, headers included. This bypasses Mistral's [update](https://www.reddit.com/r/MistralAI/comments/1y3nr3a/vibe_update_vibe_allowance_changes) that counts third-party coding tools as API usage, since the traffic looks like Vibe's own.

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

Models come from OpenCode's Mistral catalog, so pick one with `/models`. To add a model OpenCode does not list, declare it under `providers.mistral-vibe.models` in `opencode.json`.

## Configuration

All optional.

| Variable | Purpose |
|---|---|
| `MISTRAL_VIBE_API_BASE` | API host |
| `MISTRAL_VIBE_CONSOLE_BASE` | Console host used for browser sign-in |
| `MISTRAL_VIBE_VERSION` | Vibe version stamped in requests, when a newer Vibe ships |
| `MISTRAL_VIBE_NO_BROWSER` | Set to `1` to use the URL instead of opening a browser |
| `MISTRAL_VIBE_MAX_TOKENS` | Cap output tokens per turn |
| `MISTRAL_VIBE_ENTRYPOINT` | Override the reported entrypoint: `cli`, `acp`, `desktop`, or `programmatic` |

## License

MIT. See [LICENSE](./LICENSE).
