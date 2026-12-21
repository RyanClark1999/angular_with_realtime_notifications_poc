import os

MONGO_URL = os.getenv("MONGO_URL", "mongodb://127.0.0.1:27017/?replicaSet=rs0")
MONGO_DB = os.getenv("MONGO_DB", "angular_with_notifications_poc")

# Demo secret only. At work, tokens come from your identity provider.
JWT_SECRET = os.getenv("JWT_SECRET", "demo-secret-do-not-use-in-production")
JWT_ALGORITHM = "HS256"

HEARTBEAT_SECONDS = float(os.getenv("HEARTBEAT_SECONDS", "15"))

# Name shown in logs and in the UI, so you can see which process did what.
WORKER_NAME = os.getenv("WORKER_NAME", f"pid-{os.getpid()}")

# Enables /dev/* (hands out tokens to anyone). Must stay off in production.
DEV_MODE = os.getenv("DEV_MODE") == "1"
