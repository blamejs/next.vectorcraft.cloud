# next.vectorcraft.cloud

https://next.vectorcraft.cloud/ serves a web build of the `main` branch of https://github.com/storytold/vectorcraft.

- `src/index.js` is the Cloudflare Worker `next-vectorcraft-cloud`. It serves every build in the R2 bucket
  `web-app-next` under its own path, `/b/<id>/`, and redirects `/` (and any other path) to the current build's path.
  A page and the files it loads therefore always come from one build. It sends each `.wasm` file Brotli-compressed to
  browsers that accept `br`, and adds an `X-Build` header naming the build. The bucket layout is described at the top
  of the file.
- `.github/workflows/publish.yml` runs every 4 hours, at 23 minutes past 00:00, 04:00, 08:00, 12:00, 16:00 and 20:00
  UTC. It builds only when the head of `main` differs from the
  served build, or the served build has not passed its check, or when it is run by hand with `force` set. It has
  three jobs:
  - `compare` reads the head of `main` and the bucket's `STATE`.
  - `build` checks out VectorCraft at that commit and builds the web zip with `packaging/web/package.sh`, using the
    craft-fonts commit pinned in VectorCraft's `release.yml`. This job has no Cloudflare secrets. It uploads the zip
    as the workflow artifact `web-zip`.
  - `publish` downloads the zip and uploads it with `scripts/publish.sh` as a new build with the id
    `<first 12 characters of the commit>.<UTC time>`. It then checks the site with `scripts/check.sh` and records the
    result with `scripts/mark-checked.sh`. When the check shows the build is wrong, the last build that passed its
    check is served again (`scripts/rollback.sh`). When the check cannot reach the site from the runner (for example
    Cloudflare answering 403 to GitHub's addresses), the build stays live with a warning. A commit that failed its check is not built again until `main` moves to another
    commit or the workflow is run by hand with `force` set. `scripts/cleanup.sh` keeps the last 3 builds and
    deletes older ones. When the run's commit is not newer on `main` than the published build, the job does not
    publish it.
- Run the workflow by hand from the Actions tab. With `force` set, it builds and publishes the head of `main` even
  when that commit is already current or failed its check before.
- `scripts/current.sh web-app-next` prints `STATE`: the served build (`current=`), the build served before it
  (`previous=`, kept by cleanup), the last build that passed its check (`checked=`) and the last build that failed
  it (`failed=`).
- The scripts read `STATE` and write it back whole. Do not run them by hand while the workflow is running.

## Setup

The repository needs two secrets:

- `CLOUDFLARE_API_TOKEN`: an API token with the account permission Workers R2 Storage: Edit.
- `CLOUDFLARE_ACCOUNT_ID`: the account ID.

The Worker is deployed by hand: `npm ci`, `npx wrangler login`, then `npx wrangler deploy`. The bucket was created
with `npx wrangler r2 bucket create web-app-next`.

## Release candidates

This repository also publishes VectorCraft release candidates: every file a VectorCraft release
holds (Windows x64 and arm64 MSI and portable zip, the signed and notarized macOS universal DMG and
CLI zip, Linux AppImage, deb, rpm, tar.gz and Flatpak for x86_64 and aarch64, Arch packages, riscv64
deb, rpm and tar.gz, FreeBSD x86_64 and aarch64, the web zip, signatures, `SHA256SUMS.txt` and
`SHA3-512SUMS.txt`), as a prerelease `v<version>-rc.<n>` of this repository.

To cut one, run this from an up-to-date `main`:

```sh
scripts/cut-rc.sh [<vectorcraft-ref> [<rc-number>]]
```

`<vectorcraft-ref>` is a branch, tag or commit of storytold/vectorcraft and defaults to `main`. The
version is the one in VectorCraft's `Cargo.toml` at that commit, or the next minor version when
VectorCraft has released that version already (0.25.3 gives 0.26.0); `--version 0.27.0` sets it.
The rc number defaults to one more than the highest existing `v<version>-rc.*` tag or release.

The script pushes a commit with no parent to the `release` branch: VectorCraft's tree at that
commit, plus `.github/workflows/rc-release.yml` from the checked-out commit and `RC-SOURCE.txt`,
which names the VectorCraft commit, the version and the craft-fonts commit pinned in VectorCraft's
`release.yml`. VectorCraft's own workflows are removed, except the ones its Rust code reads at
compile time (`ci.yml`, which xtask reads). The script stops before pushing when one of those could
start a run in this repository: when its `on:` block names `release`, `rc-dry-run` or
`workflow_run`, or has a push trigger without a `branches` filter. The push starts `rc-release.yml`, which
calls the shared release workflow of storytold/craft-common-actions (pinned to a commit) with
VectorCraft's inputs. The files appear in a draft release `v<version>-rc.<n>`. When every required
file is there and every signature and checksum verifies, the `publish` job publishes the draft as a
prerelease, never as the latest release. Flatpak OCI images are built but not pushed to any
registry. The About window's build commit is the commit on `release`, and `RC-SOURCE.txt` in that
commit names the VectorCraft commit.

`scripts/cut-rc.sh --dry-run [<vectorcraft-ref>]` pushes the same tree to the `rc-dry-run` branch
instead. A dry run builds every platform without signing and makes no release. The shared workflow
builds no macOS files in a dry run, so `rc-release.yml` builds the macOS universal DMG and CLI zip
itself with an ad-hoc signature and keeps them as the `dry-run-macos-universal` workflow artifact.

### Signing

The jobs that build and sign a release candidate run in the `release` environment, which only the
`release` branch can use. On `release`, the Windows and macOS builds stop unless their signing
secrets are set, and the release stays a draft unless the Linux signing key is set. The environment
needs these secrets:

- `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `KEYCHAIN_PASSWORD`: the Developer ID
  Application certificate (base64 `.p12`), its password, and a password for the temporary keychain.
- `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`: the notarization account, its app-specific
  password and the team ID.
- `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD`: a code-signing certificate (base64 `.pfx`)
  and its password, or else all six Azure Trusted Signing values: `AZURE_TENANT_ID`,
  `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT` and
  `AZURE_CERT_PROFILE`.
- `LINUX_SIGNING_KEY`: an ASCII-armored OpenPGP secret key without a passphrase. It signs the Linux
  packages, the Flatpak bundles, `SHA256SUMS.txt` and `SHA3-512SUMS.txt`, and the release carries its
  public half as `release-signing-key.asc`. The `publish` job requires that key to be
  `1C03D6A07B16BAE1E89B8130C54968FD852900F6` (StudioCraft release signing, `RELEASE_KEY_FINGERPRINT`
  in `rc-release.yml`) or one of its subkeys.

## Checks

- `npm test` runs the Worker's tests.
- `scripts/check.sh https://next.vectorcraft.cloud/ <id>` checks the live site, where `<id>` is the `current=` value
  that `scripts/current.sh web-app-next` prints.
