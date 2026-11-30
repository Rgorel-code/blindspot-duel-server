# Blindspot Bandits – duel server

Live 1v1 duels (guard vs thief) for [Blindspot Bandits](https://truetier.app/blindspot), running on Cloudflare Workers + Durable Objects (works on the Workers Free plan).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Rgorel-code/blindspot-duel-server)

- `GET /` – health check
- `WS /lobby?n=NAME` – quick match; answers `{t:"match",room}`
- `WS /room/CODE?n=NAME&id=PLAYERID` – the duel room (share CODE with a friend)
- `WS /rank?id=PLAYERID` – global Elo ladder (top 20 + your place)

No secrets live here; the game connects to `wss://<worker>.workers.dev`.
