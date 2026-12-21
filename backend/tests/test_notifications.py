"""End-to-end tests: two real worker processes sharing a real MongoDB.

Start MongoDB first (see README). Uses its own database, dropped afterwards.
"""

import json
import os
import queue
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from pymongo import MongoClient

BACKEND = Path(__file__).parent.parent
MONGO_URL = os.getenv("MONGO_URL", "mongodb://127.0.0.1:27017/?replicaSet=rs0")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="session")
def workers():
    db = f"notifications_test_{uuid4().hex[:8]}"
    urls, processes = [], []
    for name in ("worker-1", "worker-2"):
        port = free_port()
        env = os.environ | {
            "MONGO_URL": MONGO_URL, "MONGO_DB": db, "WORKER_NAME": name,
            "DEV_MODE": "1", "HEARTBEAT_SECONDS": "0.5",
        }
        command = [sys.executable, "-m", "uvicorn", "app.main:app", "--port", str(port)]
        processes.append(subprocess.Popen(command, cwd=BACKEND, env=env))
        urls.append(f"http://127.0.0.1:{port}")
    try:
        for url in urls:
            wait_until_ready(url)
        yield urls
    finally:
        for process in processes:
            process.terminate()
        for process in processes:
            process.wait(10)
        with MongoClient(MONGO_URL) as client:
            client.drop_database(db)


def wait_until_ready(url: str) -> None:
    deadline = time.time() + 20
    while time.time() < deadline:
        try:
            with httpx.stream("GET", f"{url}/notifications/stream", headers=auth(url, "probe")) as r:
                if r.status_code == 200:
                    return
        except httpx.TransportError:
            pass
        time.sleep(0.2)
    raise TimeoutError(f"{url} did not start")


@pytest.fixture
def users():
    """Fresh ids per test, so tests can't affect each other."""
    suffix = uuid4().hex[:8]
    return f"userA-{suffix}", f"userB-{suffix}"


def auth(url: str, user: str, lifetime: int = 60) -> dict[str, str]:
    body = {"user_id": user, "lifetime_seconds": lifetime}
    token = httpx.post(f"{url}/dev/token", json=body).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def send(url: str, users: list[str], text: str) -> None:
    httpx.post(f"{url}/dev/notifications", json={"user_ids": users, "text": text}).raise_for_status()


class Client:
    """An SSE client collecting events on a background thread."""

    def __init__(self, url: str, user: str, lifetime: int = 60) -> None:
        self.events: queue.Queue = queue.Queue()
        self.ended = threading.Event()
        self._http = httpx.Client(timeout=5)
        request = self._http.build_request(
            "GET", f"{url}/notifications/stream", headers=auth(url, user, lifetime)
        )
        self._response = self._http.send(request, stream=True)
        self._response.raise_for_status()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        event = None
        try:
            for line in self._response.iter_lines():
                if line.startswith("event: "):
                    event = line[7:]
                elif line.startswith("data: "):
                    self.events.put((event, json.loads(line[6:])))
                elif line.startswith(":"):
                    self.events.put(("heartbeat", None))
            self.ended.set()
        except (httpx.HTTPError, httpx.StreamError, OSError):
            pass  # closed by the test

    def next(self, event: str):
        """The next event of this type. Fails if a different notification arrives first."""
        while True:
            name, data = self.events.get(timeout=5)
            if name == event:
                return data
            assert name in ("hello", "heartbeat"), f"expected {event}, got {name}: {data}"

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self._response.close()
        self._http.close()


def test_only_the_right_user_receives_it_across_workers(workers, users):
    w1, w2 = workers
    a, b = users
    with Client(w1, a) as client_a, Client(w2, b) as client_b:
        assert client_a.next("snapshot") == []
        assert client_b.next("snapshot") == []

        send(w2, [a], "for A")  # created on the worker A is NOT connected to
        assert client_a.next("notification")["text"] == "for A"

        # B's first notification must be the shared one, proving "for A" never came.
        send(w1, [a, b], "for both")
        assert client_b.next("notification")["text"] == "for both"
        assert client_a.next("notification")["text"] == "for both"


def test_offline_user_catches_up_with_unread_only(workers, users):
    w1, w2 = workers
    a, _ = users
    send(w1, [a], "first")
    send(w1, [a], "second")
    with Client(w1, a) as client:
        second, first = client.next("snapshot")
        assert (first["text"], second["text"]) == ("first", "second")
    httpx.post(f"{w1}/notifications/{first['id']}/read", headers=auth(w1, a)).raise_for_status()
    with Client(w2, a) as client:
        assert [n["text"] for n in client.next("snapshot")] == ["second"]


def test_read_syncs_to_the_users_other_connections(workers, users):
    w1, w2 = workers
    a, _ = users
    with Client(w1, a) as laptop, Client(w2, a) as phone:
        laptop.next("snapshot"), phone.next("snapshot")
        send(w1, [a], "hello")
        notification = laptop.next("notification")
        assert phone.next("notification") == notification
        url = f"{w1}/notifications/{notification['id']}/read"
        assert httpx.post(url, headers=auth(w1, a)).status_code == 204
        assert phone.next("read") == {"id": notification["id"]}
        assert laptop.next("read") == {"id": notification["id"]}


def test_user_cannot_mark_someone_elses_as_read(workers, users):
    w1, _ = workers
    a, b = users
    send(w1, [a], "private")
    with Client(w1, a) as client:
        [notification] = client.next("snapshot")
    url = f"{w1}/notifications/{notification['id']}/read"
    assert httpx.post(url, headers=auth(w1, b)).status_code == 404
    with Client(w1, a) as client:
        assert len(client.next("snapshot")) == 1


def test_heartbeat_and_token_expiry(workers, users):
    w1, _ = workers
    with Client(w1, users[0], lifetime=3) as client:
        client.next("snapshot")
        client.next("heartbeat")
        assert client.ended.wait(6), "stream should end when the token expires"


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer nonsense"}])
def test_rejects_missing_or_bad_tokens(workers, headers):
    assert httpx.get(f"{workers[0]}/notifications/stream", headers=headers).status_code == 401


def test_rejects_expired_token(workers):
    w1, _ = workers
    response = httpx.get(f"{w1}/notifications/stream", headers=auth(w1, "x", lifetime=-1))
    assert response.status_code == 401
