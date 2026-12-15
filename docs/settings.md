# Settings

The **Settings** page covers the data folder and the AI coach. Everything else is in the settings file, `config.json`:

| System | Where |
| --- | --- |
| Windows | `%APPDATA%\Chess Lab\config.json` |
| macOS | `~/Library/Application Support/Chess Lab/config.json` |
| Linux | `~/.config/chess-lab/config.json` |

A `config.json` beside the program is used instead if there is one. `CHESS_LAB_CONFIG` names another file, and `CHESS_LAB_PORT` overrides the port. Restart Chess Lab after editing it by hand. Every setting is optional; [config.example.json](../config.example.json) shows the common ones.

| Setting | Default | Meaning |
| --- | --- | --- |
| `dataDir` | asked on the first run | folder for games and everything made from them |
| `port` | `8960` | port of the web app |
| `bind` | `["127.0.0.1"]` | addresses to listen on; `"tailscale"` means this computer's Tailscale address |
| `allowedHosts` | `[]` | host names the app may be opened by, besides `localhost` and IP addresses |
| `analysis.depth` | `18` | how deep a game is analysed |
| `analysis.threads`, `analysis.hashMb` | `2`, `128` | processor threads and memory for analysis |
| `puzzles.workers` | a quarter of your cores | engines searching at once while finding puzzles |
| `assistants.local` | `true` | look for Ollama and LM Studio |
| `assistants.api` | none | an OpenAI-style service: `name`, `baseUrl`, `model`, and `apiKeyEnv` or `apiKey` |
| `assistants.ollama`, `.lmstudio` | the smallest model there | `{ "model": "…" }` |
| `assistants.claude`, `.codex`, `.grok`, `.agy` | found automatically | `false` hides one; or `{ "model": "…", "effort": "low", "path": "…" }` |
| `assistants.timeoutSec` | `180` | longest one question may take |

## Other engines

Any UCI engine works:

```json
{
  "engines": [
    { "id": "stockfish", "name": "Stockfish", "path": "/opt/stockfish/stockfish" },
    {
      "id": "maia-1500",
      "name": "Maia 1500",
      "path": "/opt/lc0/lc0",
      "options": { "WeightsFile": "/opt/maia/maia-1500.pb.gz" },
      "levels": [{ "id": "maia", "label": "Plays like a 1500", "nodes": 1 }]
    }
  ]
}
```

[Maia](https://maiachess.com) makes the mistakes people make, which is good practice. Keep Stockfish listed too: it does the analysis.

## Using it from your phone

Chess Lab has no sign-in. Whoever can reach its port can use it, so by default only your own computer can.

The safe way to reach it from elsewhere is a private network such as [Tailscale](https://tailscale.com). Set:

```json
{ "bind": ["127.0.0.1", "tailscale"] }
```

Then open `http://100.64.0.10:8960` on your phone, with your computer's own Tailscale address in place of that one. To open it by name, add the name to `allowedHosts`. Settings can still only be changed on the computer itself.

Don't bind it to `0.0.0.0` or forward its port to the internet.
