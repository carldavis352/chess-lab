# Releasing

Releases are automatic. A push to `master` runs the **Release** workflow. If the commits since the last release call for a new version, [semantic-release](https://semantic-release.org) tags it and publishes a GitHub release.

| Commit | Release |
| --- | --- |
| `feat:` | minor (1.2.0 to 1.3.0) |
| `fix:`, `perf:`, `revert:` | patch (1.2.0 to 1.2.1) |
| any type with `!`, or a `BREAKING CHANGE:` footer | major (1.2.0 to 2.0.0) |
| `docs`, `test`, `chore`, `ci`, `build`, `style`, `refactor` | none by themselves |

The first release is 1.0.0. Release notes are made from the commit titles, which are public, so write them for someone who hasn't seen the code.

The version of a release is its tag. `package.json` stays at `0.0.0-development` in the repository, and the packaging scripts write the real version into the copy they ship. That way no workflow has to push to `master`.

## What a release has

- `chess-lab-setup-X.Y.Z.exe`: the Windows installer, with Node.js
- `chess-lab-vX.Y.Z.tar.gz`: the built app for Linux and macOS
- `SHA256SUMS`, and a build provenance attestation for each file

The workflow's jobs are **test**, **version** (a dry run that finds the next version), **installer** and **archive** (the files), and **release**.

## Trying it without releasing

```sh
npm run build
npm run package                      # release-assets/chess-lab-v0.0.0-development.tar.gz
node scripts/build-installer.ts      # on Windows: installer/output/chess-lab-setup-….exe
```

The installer needs [Inno Setup 6](https://jrsoftware.org/isinfo.php). Or run the **Windows installer** workflow by hand on GitHub and download its artifact.

## Updating what is bundled

- **Node.js:** `installer/node.json`. The hash is in `SHASUMS256.txt` on nodejs.org.
- **Stockfish:** `server/stockfish.json`. The hash is on the asset in its GitHub release.
- **Inno Setup:** `.github/actions/build-installer/action.yml`.

Change the version, address and hash together. A file that doesn't match its hash is never used.

## If a release fails

If nothing was tagged, choose **Re-run failed jobs**. If the tag was made but the files are missing, delete both with `gh release delete vX.Y.Z --cleanup-tag`, then run the workflow again.
