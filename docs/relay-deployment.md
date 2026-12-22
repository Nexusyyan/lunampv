# LunaMPV Watch Together Relay Deployment Guide

`lunampv-relay` is a standalone, single-port Rust WebSocket room relay for the LunaMPV **Watch Together** plugin. It coordinates room membership, playback synchronization, chat, floating HUD reactions, and shared HTTP Range stream announcements without storing media files or requiring a database.

## Architecture & Endpoints

A single TCP listener (default `0.0.0.0:8787`) serves both HTTP diagnostics and WebSocket rooms:

| Route | Method | Purpose |
| --- | --- | --- |
| `/health` | `GET`, `HEAD` | Returns `200 OK` JSON: `{"status":"ok","rooms":N,"clients":M,"version":"0.1.0"}` |
| `/ws` | `GET` (Upgrade) | WebSocket room endpoint using UTF-8 JSON text frames |

Built-in protections:

- **Host authority & automatic handover**: Only the current room host may broadcast `sync`, `set_stream`, or `transfer_host`. If the host disconnects, the oldest remaining member automatically becomes host.
- **Automatic room cleanup**: Rooms are removed from memory as soon as the last member leaves.
- **Frame size & rate limits**: WebSocket frames are capped at `16 KiB` and protected by a per-client token-bucket rate limiter.
- **Optional access controls**: Protect the entire relay with `--server-token` and individual rooms with per-room passcodes (compared in constant time).
- **Graceful shutdown**: Handles `SIGINT` (Ctrl+C) and `SIGTERM` cleanly.

## Configuration Reference

CLI flags override environment variables when both are specified.

| CLI Flag | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `--bind <ADDR>` | `LUNAMPV_RELAY_BIND` | `0.0.0.0:8787` | TCP address and port to listen on |
| `--server-token <TOKEN>` | `LUNAMPV_RELAY_TOKEN` | _(none)_ | Optional shared secret required in client `join` frames |
| `--max-rooms <N>` | `LUNAMPV_RELAY_MAX_ROOMS` | `64` | Maximum concurrent active rooms |
| `--max-members-per-room <N>` | `LUNAMPV_RELAY_MAX_MEMBERS` | `16` | Maximum concurrent clients per room |
| _(log filter)_ | `RUST_LOG` | `info` | Tracing verbosity (e.g. `info`, `debug`, `lunampv_relay=debug`) |
| `-h`, `--help` | -- | -- | Print CLI usage |
| `-V`, `--version` | -- | -- | Print relay version |

## 1. Running Locally

### Build from source

```bash
cargo build --release -p lunampv-relay
./target/release/lunampv-relay --bind 127.0.0.1:8787
```

Or run with an optional shared access token:

```bash
LUNAMPV_RELAY_TOKEN="YOUR_RELAY_TOKEN" \
  ./target/release/lunampv-relay --bind 0.0.0.0:8787 --max-rooms 32 --max-members-per-room 12
```

### Verify health

```bash
curl -sS http://127.0.0.1:8787/health
# {"status":"ok","rooms":0,"clients":0,"version":"0.1.0"}
```

In LunaMPV, open the **Watch Together** inspector tab and set the relay URL to:

```text
ws://127.0.0.1:8787/ws
```

## 2. Running via Docker

### Multi-stage `Dockerfile`

Save the following snippet at the repository root (or build context) as `Dockerfile.relay`:

```dockerfile
FROM rust:1.90-bookworm AS builder
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY src-tauri/Cargo.toml ./src-tauri/Cargo.toml
RUN mkdir -p src-tauri/src && echo "fn main() {}" > src-tauri/src/main.rs
RUN cargo build --release -p lunampv-relay --bin lunampv-relay

FROM debian:bookworm-slim
RUN useradd --system --no-create-home --uid 10001 relay
COPY --from=builder /src/target/release/lunampv-relay /usr/local/bin/lunampv-relay
USER relay
EXPOSE 8787
ENV LUNAMPV_RELAY_BIND=0.0.0.0:8787
ENTRYPOINT ["/usr/local/bin/lunampv-relay"]
```

### `docker run`

```bash
docker build -f Dockerfile.relay -t lunampv-relay:latest .
docker run -d \
  --name lunampv-relay \
  --restart unless-stopped \
  -p 8787:8787 \
  -e LUNAMPV_RELAY_TOKEN="YOUR_RELAY_TOKEN" \
  -e LUNAMPV_RELAY_MAX_ROOMS=64 \
  -e LUNAMPV_RELAY_MAX_MEMBERS=16 \
  lunampv-relay:latest
```

### `compose.yaml`

```yaml
services:
  lunampv-relay:
    image: lunampv-relay:latest
    restart: unless-stopped
    ports:
      - "8787:8787"
    environment:
      LUNAMPV_RELAY_BIND: "0.0.0.0:8787"
      LUNAMPV_RELAY_TOKEN: "YOUR_RELAY_TOKEN"
      LUNAMPV_RELAY_MAX_ROOMS: "64"
      LUNAMPV_RELAY_MAX_MEMBERS: "16"
      RUST_LOG: "info"
```

## 3. Running with systemd (Linux Server / VPS)

Install the compiled `lunampv-relay` binary to `/usr/local/bin/lunampv-relay`, then store secrets in a root-only environment file:

```bash
sudo install -m 0755 target/release/lunampv-relay /usr/local/bin/lunampv-relay
sudo tee /etc/lunampv-relay.env >/dev/null <<'EOF'
LUNAMPV_RELAY_BIND=127.0.0.1:8787
LUNAMPV_RELAY_TOKEN=YOUR_RELAY_TOKEN
LUNAMPV_RELAY_MAX_ROOMS=64
LUNAMPV_RELAY_MAX_MEMBERS=16
RUST_LOG=info
EOF
sudo chmod 0600 /etc/lunampv-relay.env
```

Create `/etc/systemd/system/lunampv-relay.service`:

```ini
[Unit]
Description=LunaMPV Watch Together WebSocket Relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
EnvironmentFile=/etc/lunampv-relay.env
ExecStart=/usr/local/bin/lunampv-relay
Restart=on-failure
RestartSec=3
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
MemoryMax=64M

[Install]
WantedBy=multi-user.target
```

Enable and start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now lunampv-relay
sudo systemctl status lunampv-relay
```

### TLS Termination (Public Internet)

When exposing `lunampv-relay` over the public internet, bind it to `127.0.0.1:8787`, enable `LUNAMPV_RELAY_TOKEN`, and terminate TLS (`wss://`) via a reverse proxy such as Caddy or Nginx.

Example Caddyfile:

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Example Nginx location block:

```nginx
server {
    listen 443 ssl http2;
    server_name relay.example.com;

    location /health {
        proxy_pass http://127.0.0.1:8787/health;
    }

    location /ws {
        proxy_pass http://127.0.0.1:8787/ws;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
    }
}
```

Clients then connect via `wss://relay.example.com/ws`.

## 4. Lightweight Linux Router or Mesh Overlay (Tailscale / NetBird / WireGuard)

Running `lunampv-relay` on a private mesh overlay (Tailscale, NetBird, or WireGuard) or an always-on Linux router is ideal for LunaMPV Watch Together because:

1. Traffic is already end-to-end encrypted by WireGuard at the overlay layer, so plain `ws://` inside the mesh requires no public domain or TLS certificate.
2. Peers can reach the host's zero-copy local HTTP Range media share (`http://<mesh-ip>:<port>/stream/<share_id>?token=<token>`) directly over the same private mesh.

### Cross-compiling a lean static binary for ARM64 / x86_64 Linux routers

```bash
# Example for ARM64 Linux router (musl static binary)
rustup target add aarch64-unknown-linux-musl
cargo build --release --target aarch64-unknown-linux-musl -p lunampv-relay --bin lunampv-relay
```

The release profile (`opt-level = "s"`, `lto = "thin"`, `strip = true`, `panic = "abort"`) produces a compact single binary with minimal RAM usage (typically under 10 MiB RSS for active rooms).

### Binding only to your overlay interface

Replace `192.0.2.10` with the host's actual private overlay address:

```bash
lunampv-relay --bind 192.0.2.10:8787 --server-token "YOUR_RELAY_TOKEN"
```

Alternatively, bind `0.0.0.0:8787` and restrict TCP port `8787` in your host firewall (`nftables` / `ufw`) so only your overlay interface (`tailscale0`, `wt0`, or `wg0`) can reach it:

```bash
# Example using ufw (replace wt0 with tailscale0 or wg0 as applicable)
sudo ufw allow in on wt0 to any port 8787 proto tcp
```

All peers on the same mesh connect using:

```text
ws://192.0.2.10:8787/ws
```

## Wire Protocol Quick Reference

All WebSocket messages are UTF-8 JSON objects tagged by `"type"` (max `16 KiB`).

### Client -> Server

- `join`: `{"type":"join","room":"ABCD12","nickname":"Alice","passcode":"optional","server_token":"optional"}`
- `sync` (host only): `{"type":"sync","action":"play|pause|seek|rate|state","position":123.45,"paused":false,"rate":1.0,"sent_at_ms":1700000000000,"media_title":"optional","stream_url":"optional"}`
- `ping`: `{"type":"ping","client_ts_ms":1700000000000}`
- `chat`: `{"type":"chat","text":"hello"}`
- `reaction`: `{"type":"reaction","emoji":"moon|spark|laugh|wow|heart"}`
- `set_stream` (host only): `{"type":"set_stream","stream_url":"http://192.0.2.10:54321/stream/id?token=...","media_title":"Movie.mkv"}`
- `transfer_host` (host only): `{"type":"transfer_host","target_id":"c_..."}`

### Server -> Client

- `welcome`: Sent to joining client with `client_id`, normalized `room`, `is_host`, `host_id`, `members`, canonical `state`, `stream_url`, and `media_title`.
- `member_joined`: Broadcast to existing members when a peer joins.
- `member_left`: Broadcast to remaining members with leaving `client_id`, updated `host_id`, and `members`.
- `host_changed`: Broadcast to all members after an explicit `transfer_host`.
- `sync`: Broadcast to non-host members with `from_id`, `action`, `position`, `paused`, `rate`, `sent_at_ms`, and `server_ts_ms`.
- `pong`: Sent to the `ping` sender with `client_ts_ms` and `server_ts_ms`.
- `chat` / `reaction` / `stream_updated`: Broadcast to all members in the room.
- `error`: Sent to the offending client with machine-readable `code` (`invalid_message`, `rate_limited`, `not_joined`, `already_joined`, `invalid_server_token`, `invalid_passcode`, `invalid_room`, `invalid_nickname`, `max_rooms_reached`, `room_full`, `not_host`, `target_not_found`, `invalid_payload`) and human-readable `message`.

## Troubleshooting

- **`404 Not Found` on WebSocket connect**: Confirm the URL ends with `/ws` (for example `ws://relay.example.com:8787/ws`, not `ws://relay.example.com:8787/`).
- **`invalid_server_token`**: Verify `--server-token` / `LUNAMPV_RELAY_TOKEN` matches the Server Token entered in LunaMPV Watch Together settings.
- **Connection drops behind Nginx**: Increase `proxy_read_timeout` (e.g. `3600s`) and ensure `Upgrade` and `Connection` headers are forwarded.
- **Peers cannot load shared local stream**: The relay only distributes the stream URL and sync events; peers must have direct IP reachability (LAN or mesh overlay) to the host's ephemeral HTTP Range port.
