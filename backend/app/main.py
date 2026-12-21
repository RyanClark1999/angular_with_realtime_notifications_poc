import asyncio
import json
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from bson import ObjectId
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse

from . import store
from .auth import CurrentUser, User
from .config import DEV_MODE, HEARTBEAT_SECONDS, WORKER_NAME
from .hub import Hub
from .watcher import Watcher


@asynccontextmanager
async def lifespan(app: FastAPI):
    client, coll = store.connect()
    await store.ensure_indexes(coll)
    app.state.notifications = coll
    app.state.hub = Hub()
    app.state.watcher = Watcher(coll, app.state.hub)
    task = asyncio.create_task(app.state.watcher.run())
    yield
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    await client.close()


app = FastAPI(title="angular_with_notifications_poc", lifespan=lifespan)

if DEV_MODE:
    from .dev import router as dev_router

    app.include_router(dev_router)


def sse(event: str, data: Any) -> str:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


@app.get("/notifications/stream")
async def stream(user: CurrentUser, request: Request) -> StreamingResponse:
    if not request.app.state.watcher.ready.is_set():
        raise HTTPException(503, "Not watching MongoDB yet, try again shortly")
    return StreamingResponse(
        notification_events(request.app, user),
        media_type="text/event-stream",
        # X-Accel-Buffering is for nginx. For Apache, see the README.
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


async def notification_events(app: FastAPI, user: User) -> AsyncIterator[str]:
    hub: Hub = app.state.hub
    # Order matters: register first, THEN query. The other way round, anything
    # inserted between the two steps would be lost. The overlap can produce
    # duplicates, which the client ignores by id.
    connection = hub.connect(user.id)
    try:
        yield sse("hello", {"worker": WORKER_NAME, "userId": user.id})
        yield sse("snapshot", await store.unread(app.state.notifications, user.id))

        # The token was only checked at the start, so end the stream when it expires.
        while (token_left := user.token_expires_at - time.time()) > 0:
            try:
                message = await asyncio.wait_for(
                    connection.next(), min(HEARTBEAT_SECONDS, token_left)
                )
            except TimeoutError:
                yield ": heartbeat\n\n"
                continue
            if message is None:
                return
            yield sse(message.event, message.data)
    finally:
        hub.disconnect(connection)


@app.post("/notifications/{notification_id}/read", status_code=204)
async def mark_read(notification_id: str, user: CurrentUser, request: Request) -> None:
    if not ObjectId.is_valid(notification_id) or not await store.mark_read(
        request.app.state.notifications, user.id, ObjectId(notification_id)
    ):
        raise HTTPException(404, "Notification not found")
