# Contributing

Thanks for helping. [How it works](docs/architecture.md) explains the design, and [AGENTS.md](AGENTS.md) has the rules every change follows.

## Setup

You need Node.js 24 or newer; the checks run on 24 and 26. Stockfish is only needed to run the app; the tests use a fake engine.

```sh
git clone https://github.com/carldavis352/chess-lab.git
cd chess-lab
npm install             # also turns on the git hooks in .githooks
npm run typecheck
npm test
```

To work on the app, run these two and open <http://localhost:4360>:

```sh
npm run dev             # the API on port 8961, with its own settings in data/dev
npm run dev:client      # the web app
```

`npm run demo` starts a built copy with invented games, and deletes it when you stop.

## Making a change

1. Branch from `master`.
2. Add tests. They use no real engine, AI or network.
3. Commit with [conventional commits](https://www.conventionalcommits.org), such as `feat: …` or `fix: …`. The type decides the [next version](docs/releasing.md).
4. Open a pull request.

If a page changes, retake the pictures with `npm run docs:screenshots` (needs a build, Stockfish, and Edge or Chrome). `npm run docs:check` finds broken links.

## Keep personal details out

This repository is public. Use invented names in tests, examples and pictures. The git hooks refuse home folders, private network addresses and email addresses.

They can also refuse your own private words. List them, one per line, in `CLAUDE.local.md`, which git ignores:

```text
<!-- denylist:start -->
my-computer-name
<!-- denylist:end -->
```

Commits carry your name and email address for good. GitHub can give you a [private address](https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-email-preferences/setting-your-commit-email-address) to use instead, and the hooks ask for one. To use your real address anyway, run `git config chesslab.allowEmail true`.
