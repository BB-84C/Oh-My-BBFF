# Third-party notices

`lib/no-console-window.cjs` is copied from `BB-84C/deepseek-harness-mobile-solution`, `packages/dsh-mobile-common/src/no-console-window.cjs`, upstream revision `af9642f126d56c22e6a366703c6ca83542accbd6`. Copyright (c) 2026 BB-84C, MIT. The terms in the shipped `LICENSE` apply to the vendored file as well.

`lib/remote/devices.mjs` and `lib/remote/gate.mjs` adapt device pairing and proxy/session code from the same MIT project (`packages/dsh-mobile-common/src/devices.js` and `packages/dsh-mobile-server/src/gateway.js`), Copyright (c) 2026 BB-84C. The shipped `LICENSE` applies; the Hub does not depend on that repository at runtime.

`lib/remote/relay-tunnel.mjs` adapts `packages/dsh-mobile-server/src/relay-tunnel.js` and `lib/remote/transports.mjs` adapts the Serve command shape from `packages/dsh-mobile-common/src/tailscale.js` in the same project at `5516aa1f8de4c0f4c31d7fd64a44e5896153e265`. Copyright (c) 2026 BB-84C, MIT. The local HTTP hop was changed to preserve Host and separate Set-Cookie fields; the wire protocol remains v1.
