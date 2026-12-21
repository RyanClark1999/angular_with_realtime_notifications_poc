"""MongoDB change stream -> this worker's Hub. Runs once per worker process."""

import asyncio
import logging
from typing import Any

from pymongo.asynchronous.collection import AsyncCollection
from pymongo.errors import PyMongoError

from .config import WORKER_NAME
from .hub import Hub, Message
from .store import to_json

log = logging.getLogger("uvicorn.error")

# Filter 1 of 2: runs inside MongoDB. Only new notifications and "marked as read".
PIPELINE = [
    {
        "$match": {
            "$or": [
                {"operationType": "insert"},
                {
                    "operationType": "update",
                    "updateDescription.updatedFields.readAt": {"$exists": True},
                },
            ]
        }
    }
]


class Watcher:
    def __init__(self, coll: AsyncCollection, hub: Hub) -> None:
        self._coll = coll
        self._hub = hub
        # Only set while watching. Clients are refused otherwise, because they
        # would look connected while silently missing events.
        self.ready = asyncio.Event()

    async def run(self) -> None:
        while True:
            try:
                # updateLookup: updates only contain changed fields by default,
                # and we need userId from the full document.
                async with await self._coll.watch(
                    PIPELINE, full_document="updateLookup"
                ) as stream:
                    self.ready.set()
                    log.info("[%s] watching MongoDB", WORKER_NAME)
                    async for change in stream:
                        self._handle(change)
            except PyMongoError as error:
                # The driver already resumes after brief network errors. If we get
                # here we may have missed events, so drop every client: they
                # reconnect and catch up from the snapshot.
                log.warning("[%s] change stream lost: %s", WORKER_NAME, error)
            self.ready.clear()
            self._hub.close_all()
            await asyncio.sleep(1)

    def _handle(self, change: dict[str, Any]) -> None:
        doc = change.get("fullDocument")
        if doc is None:  # deleted before updateLookup could fetch it
            return
        if change["operationType"] == "insert":
            message = Message("notification", to_json(doc))
        else:
            message = Message("read", {"id": str(doc["_id"])})

        # Filter 2 of 2: is this user connected to THIS worker?
        count = self._hub.deliver(doc["userId"], message)
        outcome = f"sent to {count} connection(s)" if count else "ignored, not connected here"
        log.info("[%s] %s for %s: %s", WORKER_NAME, message.event, doc["userId"], outcome)
