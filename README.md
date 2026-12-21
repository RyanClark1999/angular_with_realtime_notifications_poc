# angular_with_notifications_poc

FastAPI pushes notifications to an Angular app over Server-Sent Events (SSE). There are
two backend workers, and each user only receives their own notifications, whichever
worker they're connected to. MongoDB change streams link the workers.

```
  POST /dev/notifications ──insert──> MongoDB ──change stream──┬─> worker-1 ─SSE─> userA's laptop
                                                               └─> worker-2 ─SSE─> userA's phone, userB
```

1. Anything that creates a notification **only inserts a document**, one per recipient,
   with `readAt: null`. It knows nothing about SSE or workers.
2. **Every** worker watches the collection, so every worker sees every insert.
3. Each worker checks its own connections (`app/hub.py`) and forwards the event to
   that user's connections, or ignores it.
4. On connect, the client first gets a **snapshot** of its unread notifications from a
   normal query. That's how offline users catch up.

## Run it

You need:

- **Docker Desktop**, running
- **Python 3.11 or newer**
- **Node 22.22+ or 24.15+** (Angular 22's minimum)

One-time setup after cloning, in PowerShell:

```powershell
cd backend; python -m venv .venv; .venv\Scripts\pip install -r requirements.txt; cd ..
cd frontend; npm ci; cd ..
```

`npm ci` installs the exact versions in `package-lock.json`. The first `docker compose up`
downloads the MongoDB image, which takes about 1.2 GB of disk space.

Then `.\start.ps1` opens one window per process and the app at http://localhost:4200.
To stop, close the windows and run `docker compose down` (add `-v` to also delete the data).

## Things to try

- **Targeting:** send to userA via worker-2. It still reaches userA's laptop on worker-1,
  and userB's panel stays quiet. Both worker windows log `sent to` or `ignored`.
- **Read sync:** mark something read on userA's laptop, and the phone updates.
- **Catching up:** disconnect userA's phone, send two notifications, mark one read on the
  laptop, then reconnect. The phone's snapshot contains only the unread one.
- **Worker restart:** close worker-2's window and restart it (or rerun `start.ps1`). The
  panels on worker-2 reconnect with backoff and catch up.
- **Token expiry:** demo tokens last 2 minutes. The stream closes when the token
  expires, and the client reconnects with a new token. Watch the raw event log.
- **Heartbeats:** `: heartbeat` arrives every 15 seconds while nothing else is happening.

## Where things are

| File | What it does |
|---|---|
| `backend/app/watcher.py` | Change stream → this worker's connections. Both filters are here |
| `backend/app/hub.py` | user id → open connections, for this worker only |
| `backend/app/main.py` | SSE endpoint (register, snapshot, live events, heartbeat, expiry) and mark-read |
| `backend/app/store.py` | Every MongoDB read and write |
| `backend/app/auth.py` | `Authorization: Bearer` JWT check |
| `backend/app/dev.py` | Demo-only token issuer and send endpoint (`DEV_MODE=1`) |
| `frontend/src/app/notifications/sse.ts` | SSE parser for `fetch`, with a dead-connection timeout |
| `frontend/src/app/notifications/notification-store.ts` | Connection, reconnect, merging and state as signals |
| `frontend/proxy.conf.json` | `/w1` and `/w2` → the two workers, standing in for Apache |

## Tests

```powershell
docker compose up -d --wait
cd backend; .venv\Scripts\python -m pytest     # starts two real workers on a throwaway database
cd frontend; npx ng test --watch=false
```

## Taking it to work

- **No sticky sessions needed.** Any worker can hold any user's connection, so Apache
  can balance across workers freely.
- **Apache:** responses must stream, not buffer. Use `flushpackets=on` on the
  `ProxyPass` for the stream URL, and make sure `mod_deflate` skips
  `text/event-stream`, because compression buffers. `ProxyTimeout` must be longer than
  the heartbeat interval. Each open stream holds an Apache connection, so check the MPM
  limits too.
- **One change stream per worker process**, not per user. The work goes up with the
  number of workers, not the number of connected users.
- **Permissions:** the app's MongoDB user needs `find` and `changeStream` on the
  collection. The built-in `read` role includes both.
- **Large audiences:** one document per recipient is simplest. For "everyone"
  notifications to thousands of users, consider one shared document plus per-user read
  records.
