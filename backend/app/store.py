"""Everything that reads or writes the `notifications` collection.

One document per recipient:
    {_id, userId, text, createdAt, readAt}      readAt: null means unread
"""

from datetime import datetime, timezone
from typing import Any

from bson import ObjectId
from pymongo import AsyncMongoClient, DESCENDING
from pymongo.asynchronous.collection import AsyncCollection

from .config import MONGO_DB, MONGO_URL

# The snapshot is capped so a long-absent user doesn't get thousands of items.
SNAPSHOT_LIMIT = 100


def connect() -> tuple[AsyncMongoClient, AsyncCollection]:
    client = AsyncMongoClient(MONGO_URL, tz_aware=True)
    return client, client[MONGO_DB]["notifications"]


async def ensure_indexes(coll: AsyncCollection) -> None:
    await coll.create_index([("userId", 1), ("readAt", 1), ("createdAt", DESCENDING)])


async def create_notifications(coll: AsyncCollection, user_ids: list[str], text: str) -> None:
    """Saving IS sending: every worker sees these inserts via its change stream."""
    now = datetime.now(timezone.utc)
    await coll.insert_many(
        [
            {"userId": user_id, "text": text, "createdAt": now, "readAt": None}
            for user_id in dict.fromkeys(user_ids)  # de-duplicated, order kept
        ]
    )


async def unread(coll: AsyncCollection, user_id: str) -> list[dict[str, Any]]:
    cursor = coll.find({"userId": user_id, "readAt": None})
    docs = await cursor.sort("createdAt", DESCENDING).limit(SNAPSHOT_LIMIT).to_list()
    return [to_json(doc) for doc in docs]


async def mark_read(coll: AsyncCollection, user_id: str, notification_id: ObjectId) -> bool:
    """Returns False if this user has no such notification."""
    # userId is in the filter, so users can only touch their own notifications.
    mine = {"_id": notification_id, "userId": user_id}
    result = await coll.update_one(
        {**mine, "readAt": None}, {"$set": {"readAt": datetime.now(timezone.utc)}}
    )
    return result.matched_count == 1 or await coll.find_one(mine) is not None


def to_json(doc: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(doc["_id"]),
        "text": doc["text"],
        "createdAt": doc["createdAt"].isoformat(),
        "readAt": doc["readAt"].isoformat() if doc["readAt"] else None,
    }
