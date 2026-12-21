"""The SSE connections held by THIS worker process: user id -> open connections."""

import asyncio
from collections import defaultdict
from dataclasses import dataclass
from typing import Any

# A client this far behind is disconnected. It reconnects and gets a snapshot.
MAX_QUEUED = 100


@dataclass(frozen=True)
class Message:
    event: str
    data: Any


class Connection:
    """One browser tab or device."""

    def __init__(self, user_id: str) -> None:
        self.user_id = user_id
        self._queue: asyncio.Queue[Message | None] = asyncio.Queue(MAX_QUEUED)

    def send(self, message: Message) -> None:
        try:
            self._queue.put_nowait(message)
        except asyncio.QueueFull:
            self.close()

    def close(self) -> None:
        while not self._queue.empty():
            self._queue.get_nowait()
        self._queue.put_nowait(None)

    async def next(self) -> Message | None:
        """The next message, or None once the connection should end."""
        return await self._queue.get()


class Hub:
    def __init__(self) -> None:
        self._connections: defaultdict[str, set[Connection]] = defaultdict(set)

    def connect(self, user_id: str) -> Connection:
        connection = Connection(user_id)
        self._connections[user_id].add(connection)
        return connection

    def disconnect(self, connection: Connection) -> None:
        remaining = self._connections[connection.user_id]
        remaining.discard(connection)
        if not remaining:
            del self._connections[connection.user_id]

    def deliver(self, user_id: str, message: Message) -> int:
        """Sends to all of the user's connections here. Returns how many there were."""
        connections = self._connections.get(user_id, set())
        for connection in connections:
            connection.send(message)
        return len(connections)

    def close_all(self) -> None:
        for connections in self._connections.values():
            for connection in connections:
                connection.close()
