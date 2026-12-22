# Tangled source control provider

## Purpose

Hauke's repositories move from Gitea to his own [Tangled](https://tangled.org) servers. Upstream T3
Code has no Tangled provider, so agents would lose pull requests, checks and watches for every
repository that moves. `packages/source-control-tangled` adds them.

## Behavior

- Four servers, all settings: the web app names pull requests, the knot holds repositories and pull
  requests, the index (bobbin) finds repositories by name and compares commits, and the PDS holds
  the account. The CI is whichever spindle a repository names. Nothing falls back to tangled.org.
- A host is Tangled when `knot` or `tangled` is a label of its name. Definitions are static data
  that clients share, so they can't read the settings. Tangled claims pull request URLs before
  Forgejo, which accepts `/pulls/<n>` on any host.
- The app password goes to the PDS only. The PDS mints a token for one method and one audience for
  every other request, and a private repository's CI takes a token its knot minted. The password
  comes from Settings or from the file in `T3CODE_TANGLED_APP_PASSWORD_FILE`, which `schnau/fleet`
  sets on every host.
- The knot is read for everything it can answer. It has a write at once, and the index reads a
  private repository only through a lease that ends after a few days. T3 renews that lease whenever
  it looks a private repository up, and finds one whose lease ended through the knot.
- A pull request's tickets and rounds are read whole and kept per repository revision, which every
  push and record moves.

## Decisions

- **T3 submits no rounds.** A Tangled pull request doesn't follow its branch. Calder submits a round
  after each push, and two submitters would race. Until the round is there, checks carry a pending
  `New commits` row, so the previous commit's green checks can't pass for the new one.
- **T3 doesn't merge.** Tangled has no branch protection, so a merge from T3 would skip the CI
  whenever someone pressed it. The panel and the tools say to ask the CI (`calder merge`) or to
  merge in Tangled. This holds for a repository without CI too: merging there takes two requests on
  a lexicon Tangled marks temporary, and a failure between them leaves a merged pull request open.
- **No SDK.** `@tangled-org/sdk` 0.0.2 brings ten packages for what is a dozen JSON requests here,
  and wraps none of merge checks, unified diffs or rounds. The official CLI would add a login of its
  own on every host.
- **No attestations.** Tangled's web app also writes an `org.tangled.graph.attestation` record to
  the author's PDS. The knot stamps the author from the token either way, and for a private
  repository that record would tell the public PDS about it.

## Missing

Tangled has no reviews, line comments, drafts, auto-merge or required checks. T3 has no Tangled
issues, labels, reactions, check logs and reruns, pull requests from forks, or new repositories yet.

## Removal

Drop this when upstream ships a Tangled provider that takes self-hosted servers and private
repositories.
