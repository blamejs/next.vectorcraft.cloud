# next.vectorcraft.cloud

https://next.vectorcraft.cloud/ serves a web build of the `main` branch of https://github.com/storytold/vectorcraft.

- `src/index.js` is the Cloudflare Worker `next-vectorcraft-cloud`. It serves every build in the R2 bucket
  `web-app-next` under its own path, `/b/<id>/`, and redirects `/` (and any other path) to the current build's path.
  A page and the files it loads therefore always come from one build. It sends each `.wasm` file Brotli-compressed to
  browsers that accept `br`, and adds an `X-Build` header naming the build. The bucket layout is described at the top
  of the file.
- `.github/workflows/publish.yml` runs every 8 hours, at 23 minutes past 00:00, 08:00 and 16:00 UTC. It builds only when the head of `main` differs from the
  served build, or the served build has not passed its check, or when it is run by hand with `force` set. Its jobs:
  - `compare` reads the head of `main` and the bucket's `STATE`.
  - `build` checks out VectorCraft at that commit and builds the web zip with `packaging/web/package.sh`, using the
    craft-fonts commit pinned in VectorCraft's `release.yml`. This job has no Cloudflare secrets. It uploads the zip
    as the workflow artifact `web-zip`.
  - `publish` downloads the zip and uploads it with `scripts/publish.sh` as a new build with the id
    `<first 12 characters of the commit>.<UTC time>`. It then checks the build with `scripts/check-published.sh`,
    which reads it back from the bucket and asks the site only where its root redirects to, and records a good
    build with `scripts/mark-checked.sh`. When the check shows the build is wrong, the last build that passed its
    check is served again (`scripts/rollback.sh`). When the check cannot tell (the bucket cannot be read, or the
    site does not redirect to the build), the job fails, the build stays live, no old build is deleted, and the
    next run publishes and checks again. A commit that failed its check is not built again until `main` moves to another
    commit or the workflow is run by hand with `force` set. `scripts/cleanup.sh` keeps the last 3 builds and
    deletes older ones. When the run's commit is not newer on `main` than the published build, the job does not
    publish it.
  - `rc` runs when `publish` published the commit and its check passed, and cuts a release candidate from that
    commit, unless the newest candidate was built from the same commit or a newer one (see Release candidates).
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

The Worker is deployed by hand: `npm ci`, `npx wrangler login`, then `npx wrangler deploy`. After a deploy, run
`scripts/check.sh` on the live site (see Checks), because the workflow reads no files from the site. The bucket was
created with `npx wrangler r2 bucket create web-app-next`.

## Release candidates

This repository also publishes VectorCraft release candidates: every file a VectorCraft release
holds (Windows x64 and arm64 MSI and portable zip, the signed and notarized macOS universal DMG and
CLI zip, Linux AppImage, deb, rpm, tar.gz and Flatpak for x86_64 and aarch64, Arch packages, riscv64
deb, rpm and tar.gz, FreeBSD x86_64 and aarch64 tarballs and `.pkg` packages, the web zip,
signatures, `SHA256SUMS.txt` and `SHA3-512SUMS.txt`), as the release `v<version>-rc.<n>` of this
repository, titled `VectorCraft <version> release candidate`. Each new candidate becomes the latest
release, so the home page lists it under Releases. A candidate published after a newer one (a
rerun of an older run) is not marked latest; it is listed on the Releases page. A candidate built
from an older VectorCraft commit than the latest release is not marked latest either, whatever its
tag. Candidates are for testing; there is no package repository.

Each time `publish.yml` publishes a new `main` commit and the build passes its check, its `rc` job cuts
the next candidate from that commit with `scripts/cut-rc.sh --if-newer`. The build takes about two
hours, and a candidate can be cut by hand from a newer commit in that time. When the candidate at
the tip of the `release` branch (`RC-SOURCE.txt` names its VectorCraft commit) or the latest release
was built from the same commit or a newer one, the job shows a notice, cuts nothing and succeeds.
The job fails without cutting when the `release` branch or its `RC-SOURCE.txt` is missing, when
the commit has diverged from the one that candidate or the latest release was built from, or when
GitHub cannot compare the commits. Cut the next candidate by hand in those cases.

To cut one by hand, run this from an up-to-date `main`:

```sh
scripts/cut-rc.sh [<vectorcraft-ref> [<rc-number>]]
```

`<vectorcraft-ref>` is a branch, tag or commit of storytold/vectorcraft and defaults to `main`. The
version is the minor version after the newest of three versions: the one in VectorCraft's
`Cargo.toml` at that commit, the one in `Cargo.toml` on VectorCraft's `release` branch, and
VectorCraft's newest `vX.Y.Z` release, drafts included (0.26.0 gives 0.27.0). When the version at the
commit ends in `-dev`, the candidate is for that version: 0.29.0-dev gives 0.29.0, until the `release`
branch or a release has 0.29.0 or a higher version. Release candidate and
nightly releases do not count, and draft releases are listed only when the gh token has push access
to storytold/vectorcraft. The script prints each of the three and the one it used. When one of them
cannot be read, the script says so and uses the others; it stops when none can be read.
`--version 0.27.0` sets the version. The rc number defaults to one more than the highest
candidate number for that version in this repository's `v<version>-rc.*` tags, releases including
drafts, and `RC-SOURCE.txt` at the tip of the `release` branch. Without `--dry-run`, the script
stops when the VectorCraft commit is older than the commit the latest release was built from (the
one named in that release's `RC-SOURCE.txt`) and the new tag would sort above the latest release's
tag. To cut such a commit, give `--version` and an rc number that sort below the latest release.
Without `--if-newer`, the script does not compare the commit with the candidate on the `release`
branch.

The push replaces only the tip of `release` that was there when the script started. When another cut
moves the branch in the meantime, a cut by hand fails and can be run again, and `--if-newer`
compares with the new tip.

The script pushes a commit with no parent to the `release` branch: VectorCraft's tree at that
commit, plus `.github/workflows/rc-release.yml` and `scripts/rc-notes.sh` from the checked-out
commit and `RC-SOURCE.txt`, which names the VectorCraft commit, the version and the craft-fonts commit pinned in VectorCraft's
`release.yml`. VectorCraft's own workflows are removed, except the ones its Rust code reads at
compile time (xtask reads `ci.yml` and `windows-tests.yml`). Those keep their jobs, but
`workflow_dispatch` replaces their triggers, so the push starts none of them.
The script stops when it cannot replace the triggers.
The push starts `rc-release.yml`, which
calls the shared release workflow of storytold/craft-common-actions with VectorCraft's inputs. The
workflow file and the actions it calls with `$/` are pinned to a commit; it calls its other actions
at `@main`. GitHub cancels a job that reaches its time limit, and the jobs that need it, `publish`
included, are skipped; the `canceled` job then fails with the name of the canceled job. The files appear in a
draft release `v<version>-rc.<n>`. The shared workflow's FreeBSD jobs write a `.pkg` beside each
FreeBSD tarball. On `release` the `freebsd-sign` job signs the FreeBSD tarballs and packages and
adds the signatures to `SHA256SUMS.txt`. When every
signature and checksum verifies, the `publish` job publishes the draft as a regular release. The
job keeps the current latest release if the candidate's tag sorts below the latest release's tag
or the candidate's VectorCraft commit is older than the latest release's commit.
The release notes name the VectorCraft commit and the signing key, then list the VectorCraft pull
requests merged since the previous published candidate of the same version, when there is one and
its commit is an ancestor of this one. After that come all the pull requests merged since the
previous VectorCraft release, the new contributors and a link to the full comparison, as in GitHub's
generated release notes for VectorCraft. Both lists have the newest pull request first. When the
notes would pass GitHub's limit for a release body, the oldest entries are left out, and a line says
how many. Under each pull request whose body lists the pull requests it lands (an integration
batch), an indented `lands:` line gives the title, author and link of each of them. `scripts/rc-notes.sh <vectorcraft-commit> <version>
[<previous-tag>]` prints that list.
Flatpak OCI images are built but not pushed to any
registry. The About window's build commit is the commit on `release`, and
`RC-SOURCE.txt` in that commit names the VectorCraft commit.

`scripts/cut-rc.sh --dry-run [<vectorcraft-ref>]` pushes the same tree to the `rc-dry-run` branch
instead. A dry run builds every platform except macOS, signs nothing, passes no secret to any job and makes no release.

### Secrets

The jobs that sign run in the `release` environment, which only the `release` branch can use. A dry
run gets none of its secrets. The environment holds:

- `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `KEYCHAIN_PASSWORD`: the Developer ID
  Application certificate (base64 `.p12`), its password, and a password for the temporary keychain.
- `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`: the notarization account, its app-specific
  password and the team ID.
- `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_SIGNING_ENDPOINT`,
  `AZURE_SIGNING_ACCOUNT` and `AZURE_CERT_PROFILE`: Azure Trusted Signing for the Windows files.
- `LINUX_SIGNING_KEY`: an ASCII-armored OpenPGP secret key without a passphrase. It signs the Linux
  and FreeBSD packages, the Flatpak bundles, `SHA256SUMS.txt` and `SHA3-512SUMS.txt`, and the release
  carries its public half as `release-signing-key.asc`. The `publish` job requires that key to be
  `1C03D6A07B16BAE1E89B8130C54968FD852900F6` (`RELEASE_KEY_FINGERPRINT` in `rc-release.yml`) or one
  of its subkeys.

The `rc` job of `publish.yml` pushes to `release` with the repository secret `RC_PUSH_TOKEN`: a
fine-grained personal access token for this repository with Contents and Workflows read and write.
Without that secret the job skips the cut with a notice.

## Checks

- `npm test` runs the tests of the Worker, the check of a build and the release candidate scripts. The tests of
  `scripts/cut-rc.sh` use local repositories and a stand-in for `gh`, and the tests of
  `scripts/check-published.sh` use a folder in place of the bucket. They make no network request.
- `scripts/check-published.sh web-app-next https://next.vectorcraft.cloud/ <id>` checks a build in the bucket and that
  the site redirects to it, where `<id>` is the `current=` value that `scripts/current.sh web-app-next` prints. It
  copies the files the app loads at its start (`scripts/copy-build.sh`) and serves the copy with the Worker's code on
  this computer (`scripts/serve-copy.mjs`).
- `scripts/check.sh https://next.vectorcraft.cloud/ <id>` makes the same check over the network, for a computer that
  Cloudflare does not answer with 403.
