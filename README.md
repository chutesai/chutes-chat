# Chutes Chat

The web app behind [chat.chutes.ai](https://chat.chutes.ai). Chats on TEE models are end-to-end encrypted: your browser
verifies the model's TEE instance (Intel TDX and NVIDIA GPUs) and encrypts each message to it. Chats, images and files
are encrypted in your browser before they're stored.

This repository has the exact source of every chat.chutes.ai release, so anyone can rebuild a release and check that the
site serves it.

## Build

On Linux x64 with node 24.20.0 (`.node-version`) and pnpm 12.3.4 (`packageManager` in `package.json`):

```sh
pnpm install --frozen-lockfile
pnpm build:chat    # builds chat/dist
pnpm test:chat     # unit tests
pnpm check:chat    # type check
```

`package.json` comes from the Chutes website repository, where the chat is developed; only its chat scripts apply here.

## Verify chat.chutes.ai

```sh
node chat/scripts/verify-deployment.mjs              # node 24, nothing to install
node chat/scripts/verify-deployment.mjs --rebuild    # also builds the release from this repository (git, pnpm)
```

The script fetches every file the release's manifest lists and checks it against that signed manifest and its entry in
the public Rekor transparency log. With `--rebuild` it also builds the release from this repository and compares the
result.

Each release is a commit on `main` and builds to the same bytes on Linux x64 with the pinned node and pnpm. Its manifest
(`/.well-known/chutes-chat-manifest.json`) is signed with the release key `chat/release/chat-release.pub` and logged in
Rekor, and the site serves the signed bundle at `/.well-known/chutes-chat-manifest.sigstore.json`. cosign checks it too:

```sh
cosign verify-blob --new-bundle-format --key chat/release/chat-release.pub \
  --bundle chutes-chat-manifest.sigstore.json chutes-chat-manifest.json
```

## Licence

PolyForm Shield License 1.0.0 (`LICENSE`), except the third-party material `NOTICE` lists.
