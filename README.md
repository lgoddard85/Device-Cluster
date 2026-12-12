# PocketGrid

PocketGrid is an installable Progressive Web App (PWA) and Node.js WebSocket coordinator that pools Web Worker threads across your Chromebook, desktops, and Android phones to run parallel compute tasks over your local network.

## Running PocketGrid

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Start the coordinator on your Chromebook or desktop**
   - Development: `npm run dev`
   - Production: `npm run build && NODE_ENV=production npm start`
   - Run unit tests: `npm test`

3. **Cluster authentication token**
   - Set `POCKETGRID_TOKEN` in `.env` (or your environment) for a persistent shared cluster token, or leave it unset to let the coordinator generate a random per-session token at startup.
   - Share the **Cluster Join Link** (or scan the QR code in **Pair Devices**) to open PocketGrid on your phones with the cluster code and `#token=...` fragment prefilled.

4. **HTTPS requirement on LAN phones**
   - Opening PocketGrid over plain `http://192.168.x.x:3000` is **not** a secure context, so browsers disable PWA installation, Service Workers, Web Crypto pairing identity, and Screen Wake Lock.
   - To enable full PWA install and device pairing across phones on your Wi-Fi, terminate TLS in front of port `3000` using a locally trusted certificate (`mkcert` + Caddy/Nginx) or **Tailscale Serve** (`tailscale serve https / http://localhost:3000`).

> **Security notice:** Never expose an unencrypted or unauthenticated PocketGrid coordinator port directly to the public internet. Remote `custom-js` execution is disabled per device by default and must be explicitly opted into in the Device Worker controls.
