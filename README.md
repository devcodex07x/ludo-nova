# Ludo Nova — Free Server Hosting (no VPS)

Real-time online mode uses the **same JSON protocol** as LAN play.
Deploy this tiny Node server on any free WebSocket host, then paste the URL in the app:

**Settings → Online → Remote Server URL**

## Free hosts (WebSocket capable)

| Host | Notes |
|------|-------|
| [Render.com](https://render.com) | Free Web Service, `npm start`, auto HTTPS |
| [Glitch.com](https://glitch.com) | Remix this folder, instant URL |
| [Railway.app](https://railway.app) | Free trial credit, one-click Node |
| [Cyclic.sh](https://cyclic.sh) | Free tier for Node APIs |
| [Replit.com](https://replit.com) | Run `node server.js`, public URL |

## Deploy (Render example)

1. Push this `server/` folder to a GitHub repo.
2. Render → **New → Web Service** → pick repo → Build: *(empty)* → Start: `npm install && npm start`.
3. Copy the URL, e.g. `https://ludo-nova.onrender.com`.
4. In app use: `wss://ludo-nova.onrender.com` (the app also accepts `https://` and upgrades).

## Local test

```bash
cd server
npm install
npm start          # http://localhost:8787  → /health returns {"ok":true}
```

## Protocol

Newline/JSON WebSocket messages identical to LAN TCP:
`hello, welcome, peers, state, roll, move, start, rematch, friend_req, friend_acc, friend_dec, chat, mic, audio`.
