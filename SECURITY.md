# Security

## Reporting a problem

Please report security problems privately through GitHub's [private vulnerability reporting](../../security/advisories/new), not in a public issue. Say what you found, how to reproduce it and what it would let someone do.

Only the latest release gets fixes.

## What to expect of the app

- It has no sign-in. It listens on `127.0.0.1` unless you change that, and anyone who can reach its port can use it. Don't put it on the internet.
- Requests from other websites, and by unknown host names, are refused.
- Settings can be seen and changed only on the computer it runs on.
- API keys are read from the settings file or the environment. They are never sent to the browser or written to the log.
- File names in requests are kept inside the data folder.
- What an AI writes is shown as text, never run.
- Downloaded programs (Stockfish, and Node.js when the installer is built) are pinned and checked by SHA-256.
- The Windows installer isn't code-signed. [Check it](docs/install.md#checking-a-download) with its checksum or attestation.
