# Mobile Direct Uploads

## Requirement

A video recorded on the iPhone and picked from the gallery must attach in the mobile app when the
phone reaches the server over Tailscale through a proxy on the server's machine. Fleet serves T3 at
`t3.<host>.schnau.dev` through Caddy, which accepts only Tailnet and loopback clients and forwards
the client address in `X-Forwarded-For`. iPhone videos pass 50 MiB within seconds of recording.

## Why upstream does not meet it

Upstream lets a file reach 2 GiB on a direct route (`PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES`),
but only on web and desktop; every `apps/mobile` check clamps to 50 MiB. The server's
`tailscalePeer` flag, which tells a client that a custom domain is a Tailscale route, trusts only a
Tailscale peer with no forwarding header, so behind Caddy it stays false and web also stays at
50 MiB on the custom domain.

## Design

- `isTailscalePeerRequest` in `apps/server/src/auth/utils.ts` uses the same client address as
  `isDirectRouteRequest`: the last `X-Forwarded-For` entry when a loopback proxy forwarded it.
  `ws.ts` asks it only for requests `isDirectRouteRequest` accepts, which excludes Cloudflare
  tunnels.
- `readFileAttachmentUploadBytes` in `apps/mobile/src/state/session.ts` gives the route's limit,
  like web's `environmentFileAttachmentBytes`. The composer, camera and question attachments
  use it, and the per-site 50 MiB clamps are gone. The upload queue and
  the thread outbox check the limit the server advertises for this socket.
- Files shared into the app from another app, zip entries, pasted text, voice audio and
  `apps/mobile-nitro` keep 50 MiB.

## Removal

Remove this when upstream applies the direct-route limit in the mobile app and recognizes a
Tailscale client behind a proxy on the same machine.

## Verification

- `utils.test.ts`: the proxy-on-this-machine case reports `tailscalePeer`.
- `composerFiles.test.ts`: "keeps a library video past the usual cap when the route takes larger
  files".
- `thread-outbox.test.ts`: a 60 MiB file sends when the route takes 2 GiB.
