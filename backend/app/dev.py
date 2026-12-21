"""Demo-only endpoints, loaded when DEV_MODE=1. Do not copy these to a real app."""

import time
from typing import Annotated

import jwt
from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from . import store
from .config import JWT_ALGORITHM, JWT_SECRET

router = APIRouter(prefix="/dev", tags=["dev"])


class TokenRequest(BaseModel):
    user_id: str
    lifetime_seconds: int = 3600


class SendRequest(BaseModel):
    user_ids: Annotated[list[str], Field(min_length=1)]
    text: Annotated[str, Field(min_length=1, max_length=500)]


@router.post("/token")
async def issue_token(body: TokenRequest) -> dict[str, str]:
    """Stands in for your identity provider."""
    claims = {"sub": body.user_id, "exp": int(time.time()) + body.lifetime_seconds}
    return {"token": jwt.encode(claims, JWT_SECRET, algorithm=JWT_ALGORITHM)}


@router.post("/notifications", status_code=204)
async def send(body: SendRequest, request: Request) -> None:
    await store.create_notifications(request.app.state.notifications, body.user_ids, body.text)
