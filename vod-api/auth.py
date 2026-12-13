import base64
import hashlib
import hmac
import json
import secrets
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from threading import Lock
from uuid import uuid4

GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo"

OAUTH_STATE_TTL = 10 * 60
MAX_OAUTH_STATES = 500
HANDOFF_TTL = 60
SESSION_TTL = 30 * 24 * 60 * 60
USAGE_WINDOW_SECONDS = 24 * 60 * 60
TRANSFER_RETENTION = 8 * 24 * 60 * 60


class OAuthError(Exception):
    pass


class OAuthStateLimitError(OAuthError):
    pass


def hash_secret(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def pkce_challenge(verifier):
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def is_allowed_return_to(url, allowed_origins):
    if not isinstance(url, str) or len(url) > 2048 or "\\" in url or any(ord(char) < 32 for char in url):
        return False
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False
    if parsed.username or parsed.password or parsed.fragment:
        return False
    origin = f"{parsed.scheme}://{parsed.netloc}"
    if origin not in allowed_origins:
        return False
    decoded_path = urllib.parse.unquote(parsed.path)
    return parsed.path.startswith("/clipper/") and "\\" not in decoded_path and ".." not in decoded_path.split("/")


def build_return_url(return_to, params):
    base = return_to.split("#", 1)[0]
    fragment = urllib.parse.urlencode(params)
    return f"{base}#{fragment}" if fragment else base


class GoogleOAuthClient:
    def __init__(
        self,
        client_id,
        client_secret,
        *,
        auth_url=GOOGLE_AUTH_URL,
        token_url=GOOGLE_TOKEN_URL,
        userinfo_url=GOOGLE_USERINFO_URL,
        timeout=15,
    ):
        self.client_id = (client_id or "").strip()
        self.client_secret = (client_secret or "").strip()
        self.auth_url = auth_url
        self.token_url = token_url
        self.userinfo_url = userinfo_url
        self.timeout = timeout

    @property
    def configured(self):
        return bool(self.client_id and self.client_secret)

    def authorization_url(self, *, redirect_uri, state, code_verifier):
        if not self.configured:
            raise OAuthError("Google sign-in is not configured on this server.")
        query = urllib.parse.urlencode({
            "client_id": self.client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": "openid email profile",
            "state": state,
            "code_challenge": pkce_challenge(code_verifier),
            "code_challenge_method": "S256",
            "prompt": "select_account",
        })
        return f"{self.auth_url}?{query}"

    def exchange_code(self, *, code, code_verifier, redirect_uri):
        if not self.configured:
            raise OAuthError("Google sign-in is not configured on this server.")
        payload = urllib.parse.urlencode({
            "client_id": self.client_id,
            "client_secret": self.client_secret,
            "code": code,
            "code_verifier": code_verifier,
            "grant_type": "authorization_code",
            "redirect_uri": redirect_uri,
        }).encode("utf-8")
        token_request = urllib.request.Request(
            self.token_url,
            data=payload,
            headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
            method="POST",
        )
        token_data = self._json_request(token_request, "Couldn’t complete Google sign-in.")
        access_token = token_data.get("access_token")
        if not isinstance(access_token, str) or not access_token:
            raise OAuthError("Google did not return an access token.")

        userinfo_request = urllib.request.Request(
            self.userinfo_url,
            headers={"Authorization": f"Bearer {access_token}", "Accept": "application/json"},
            method="GET",
        )
        profile = self._json_request(userinfo_request, "Couldn’t load your Google profile.")
        sub = profile.get("sub")
        if not isinstance(sub, str) or not sub.strip():
            raise OAuthError("Google profile did not include an account identifier.")
        email = profile.get("email") if profile.get("email_verified") and isinstance(profile.get("email"), str) else None
        name = profile.get("name") if isinstance(profile.get("name"), str) else ""
        return {
            "provider_user_id": sub.strip(),
            "email": email.strip().lower() if email else None,
            "display_name": name.strip() or (email.split("@", 1)[0] if email else "Clipper user"),
        }

    def _json_request(self, req, error_message):
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read(64 * 1024)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise OAuthError(error_message) from exc
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise OAuthError(error_message) from exc
        if not isinstance(data, dict):
            raise OAuthError(error_message)
        return data


class AccountStore:
    def __init__(self, db_path, *, clock=time.time, max_oauth_states=MAX_OAUTH_STATES):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.clock = clock
        self.max_oauth_states = max_oauth_states
        self.lock = Lock()
        self._init_db()

    def _connect(self):
        conn = sqlite3.connect(self.db_path, timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    def _init_db(self):
        with self.lock, self._connect() as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            tables = {row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            if "import_usage" in tables and "vod_library" not in tables:
                conn.execute("ALTER TABLE import_usage RENAME TO vod_library")
            conn.execute("DROP INDEX IF EXISTS idx_vod_library_user_created")
            conn.execute("DROP INDEX IF EXISTS idx_vod_library_user_filename")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY,
                    email TEXT,
                    display_name TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS identities (
                    provider TEXT NOT NULL,
                    provider_user_id TEXT NOT NULL,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    email TEXT,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (provider, provider_user_id)
                );
                CREATE TABLE IF NOT EXISTS oauth_states (
                    state TEXT PRIMARY KEY,
                    provider TEXT NOT NULL,
                    code_verifier TEXT NOT NULL,
                    return_to TEXT NOT NULL,
                    client_nonce_hash TEXT NOT NULL,
                    expires_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS auth_handoffs (
                    code_hash TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    client_nonce_hash TEXT NOT NULL,
                    expires_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    token_hash TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    created_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL,
                    last_used_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS vod_library (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    vod_url TEXT NOT NULL,
                    filename TEXT NOT NULL,
                    status TEXT NOT NULL,
                    bytes_size INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_vod_library_user_created
                    ON vod_library (user_id, created_at);
                CREATE TABLE IF NOT EXISTS transfer_usage (
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    minute INTEGER NOT NULL,
                    bytes INTEGER NOT NULL,
                    PRIMARY KEY (user_id, minute)
                );
                CREATE TABLE IF NOT EXISTS speech_usage (
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    minute INTEGER NOT NULL,
                    seconds INTEGER NOT NULL,
                    PRIMARY KEY (user_id, minute)
                );
                CREATE INDEX IF NOT EXISTS idx_vod_library_user_filename
                    ON vod_library (user_id, filename);
                CREATE TABLE IF NOT EXISTS vod_completion (
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    platform TEXT NOT NULL,
                    vod_id TEXT NOT NULL,
                    PRIMARY KEY (user_id, platform, vod_id)
                );
                CREATE TABLE IF NOT EXISTS linked_channels (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    platform TEXT NOT NULL,
                    handle TEXT NOT NULL,
                    linked_at INTEGER NOT NULL,
                    last_checked_at INTEGER,
                    initialized INTEGER NOT NULL DEFAULT 0,
                    initial_broadcast TEXT,
                    live_broadcast TEXT,
                    check_error TEXT,
                    UNIQUE(user_id, platform, handle)
                );
                CREATE TABLE IF NOT EXISTS channel_archives (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    channel_id TEXT NOT NULL REFERENCES linked_channels(id) ON DELETE CASCADE,
                    vod_id TEXT NOT NULL,
                    vod_url TEXT NOT NULL,
                    title TEXT NOT NULL,
                    status TEXT NOT NULL,
                    job_id TEXT REFERENCES vod_library(id),
                    error TEXT,
                    UNIQUE(channel_id, vod_id)
                );
                """
            )
            for table in ("oauth_states", "auth_handoffs"):
                cols = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
                if "client_nonce_hash" not in cols:
                    conn.execute(f"DELETE FROM {table}")
                    conn.execute(f"ALTER TABLE {table} ADD COLUMN client_nonce_hash TEXT NOT NULL DEFAULT ''")
            cols = {row["name"] for row in conn.execute("PRAGMA table_info(vod_library)")}
            if "auto_title" not in cols:
                conn.execute("ALTER TABLE vod_library ADD COLUMN auto_title TEXT")
            if "error" not in cols:
                conn.execute("ALTER TABLE vod_library ADD COLUMN error TEXT")
            if "kind" not in cols:
                conn.execute("ALTER TABLE vod_library ADD COLUMN kind TEXT NOT NULL DEFAULT 'vod'")
            conn.execute("UPDATE vod_library SET kind = 'vod' WHERE kind = 'import'")

    def _now(self):
        return int(self.clock())

    def create_oauth_state(self, provider, return_to, client_nonce, ttl=OAUTH_STATE_TTL):
        now = self._now()
        state = secrets.token_urlsafe(32)
        code_verifier = secrets.token_urlsafe(48)
        nonce_hash = hash_secret(client_nonce)
        with self.lock, self._connect() as conn:
            conn.execute("DELETE FROM oauth_states WHERE expires_at <= ?", (now,))
            active_count = conn.execute("SELECT COUNT(*) AS count FROM oauth_states").fetchone()["count"]
            if active_count >= self.max_oauth_states:
                raise OAuthStateLimitError("Too many sign-in attempts in progress. Try again shortly.")
            conn.execute(
                "INSERT INTO oauth_states (state, provider, code_verifier, return_to, client_nonce_hash, expires_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (state, provider, code_verifier, return_to, nonce_hash, now + ttl),
            )
        return state, code_verifier

    def consume_oauth_state(self, state, provider):
        if not isinstance(state, str) or not state:
            return None
        now = self._now()
        with self.lock, self._connect() as conn:
            row = conn.execute(
                "SELECT code_verifier, return_to, client_nonce_hash, expires_at FROM oauth_states "
                "WHERE state = ? AND provider = ?",
                (state, provider),
            ).fetchone()
            conn.execute("DELETE FROM oauth_states WHERE state = ? OR expires_at <= ?", (state, now))
        if not row or row["expires_at"] <= now:
            return None
        return row["code_verifier"], row["return_to"], row["client_nonce_hash"]

    def upsert_oauth_user(self, provider, provider_user_id, display_name, email=None):
        now = self._now()
        clean_name = (display_name or "Clipper user").strip()[:80] or "Clipper user"
        clean_email = email.strip().lower()[:254] if isinstance(email, str) and email.strip() else None
        with self.lock, self._connect() as conn:
            identity = conn.execute(
                "SELECT user_id FROM identities WHERE provider = ? AND provider_user_id = ?",
                (provider, provider_user_id),
            ).fetchone()
            if identity:
                user_id = identity["user_id"]
                conn.execute(
                    "UPDATE users SET display_name = ?, email = COALESCE(?, email), updated_at = ? WHERE id = ?",
                    (clean_name, clean_email, now, user_id),
                )
                if clean_email:
                    conn.execute(
                        "UPDATE identities SET email = ? WHERE provider = ? AND provider_user_id = ?",
                        (clean_email, provider, provider_user_id),
                    )
            else:
                user_id = f"usr_{uuid4().hex[:16]}"
                conn.execute(
                    "INSERT INTO users (id, email, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                    (user_id, clean_email, clean_name, now, now),
                )
                conn.execute(
                    "INSERT INTO identities (provider, provider_user_id, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)",
                    (provider, provider_user_id, user_id, clean_email, now),
                )
            return self._get_user_locked(conn, user_id)

    def _get_user_locked(self, conn, user_id):
        row = conn.execute(
            "SELECT id, email, display_name, created_at FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
        if not row:
            return None
        providers = [
            item["provider"]
            for item in conn.execute(
                "SELECT provider FROM identities WHERE user_id = ? ORDER BY provider",
                (user_id,),
            ).fetchall()
        ]
        return {
            "id": row["id"],
            "email": row["email"],
            "display_name": row["display_name"],
            "created_at": row["created_at"],
            "providers": providers,
        }

    def create_handoff_code(self, user_id, client_nonce_hash, ttl=HANDOFF_TTL):
        now = self._now()
        code = secrets.token_urlsafe(32)
        with self.lock, self._connect() as conn:
            conn.execute("DELETE FROM auth_handoffs WHERE expires_at <= ?", (now,))
            conn.execute(
                "INSERT INTO auth_handoffs (code_hash, user_id, client_nonce_hash, expires_at) VALUES (?, ?, ?, ?)",
                (hash_secret(code), user_id, client_nonce_hash, now + ttl),
            )
        return code

    def exchange_handoff_code(self, code, client_nonce, session_ttl=SESSION_TTL):
        if not isinstance(code, str) or not code or not isinstance(client_nonce, str) or len(client_nonce) < 16:
            return None
        now = self._now()
        digest = hash_secret(code)
        nonce_hash = hash_secret(client_nonce)
        with self.lock, self._connect() as conn:
            row = conn.execute(
                "SELECT user_id, client_nonce_hash, expires_at FROM auth_handoffs WHERE code_hash = ?",
                (digest,),
            ).fetchone()
            conn.execute("DELETE FROM auth_handoffs WHERE code_hash = ? OR expires_at <= ?", (digest, now))
            if not row or row["expires_at"] <= now:
                return None
            if not hmac.compare_digest(row["client_nonce_hash"], nonce_hash):
                return None
            user = self._get_user_locked(conn, row["user_id"])
            if not user:
                return None
            token = secrets.token_urlsafe(32)
            expires_at = now + session_ttl
            conn.execute(
                "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at) VALUES (?, ?, ?, ?, ?)",
                (hash_secret(token), user["id"], now, expires_at, now),
            )
            return token, expires_at, user

    def create_session(self, user_id, session_ttl=SESSION_TTL):
        now = self._now()
        token = secrets.token_urlsafe(32)
        expires_at = now + session_ttl
        with self.lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at) VALUES (?, ?, ?, ?, ?)",
                (hash_secret(token), user_id, now, expires_at, now),
            )
        return token, expires_at

    def authenticate_session(self, token):
        if not isinstance(token, str) or not token:
            return None
        now = self._now()
        digest = hash_secret(token)
        with self.lock, self._connect() as conn:
            row = conn.execute(
                "SELECT user_id, expires_at FROM sessions WHERE token_hash = ?",
                (digest,),
            ).fetchone()
            if not row or row["expires_at"] <= now:
                if row:
                    conn.execute("DELETE FROM sessions WHERE token_hash = ?", (digest,))
                return None
            conn.execute("UPDATE sessions SET last_used_at = ? WHERE token_hash = ?", (now, digest))
            return self._get_user_locked(conn, row["user_id"])

    def revoke_session(self, token):
        if not isinstance(token, str) or not token:
            return False
        with self.lock, self._connect() as conn:
            cursor = conn.execute("DELETE FROM sessions WHERE token_hash = ?", (hash_secret(token),))
            return cursor.rowcount > 0

    def record_vod_start(self, job_id, user_id, vod_url, filename, archive_id=None, kind="vod"):
        now = self._now()
        with self.lock, self._connect() as conn:
            archive = conn.execute("SELECT title FROM channel_archives WHERE id = ?", (archive_id,)).fetchone()
            conn.execute(
                """
                INSERT INTO vod_library
                    (id, user_id, vod_url, filename, status, bytes_size, created_at, updated_at, auto_title, kind)
                VALUES (?, ?, ?, ?, 'fetching', 0, ?, ?, ?, ?)
                """,
                (job_id, user_id, vod_url, filename, now, now, archive["title"] if archive else None, kind),
            )
            if archive:
                conn.execute(
                    "UPDATE channel_archives SET status = 'started', job_id = ? WHERE id = ?", (job_id, archive_id),
                )

    def record_vod_update(self, job_id, status):
        now = self._now()
        with self.lock, self._connect() as conn:
            conn.execute(
                "UPDATE vod_library SET status = ?, updated_at = ? WHERE id = ?",
                (status, now, job_id),
            )

    def reuse_archive_vod(self, archive_id, user_id, filename):
        with self.lock, self._connect() as conn:
            prior = conn.execute(
                "SELECT id FROM vod_library WHERE user_id = ? AND filename = ? "
                "AND status IN ('ready', 'completed') ORDER BY updated_at DESC LIMIT 1",
                (user_id, filename),
            ).fetchone()
            if not prior:
                return None
            job_id = prior["id"]
            conn.execute("UPDATE vod_library SET status = 'completed' WHERE id = ?", (job_id,))
            conn.execute(
                "UPDATE vod_library SET auto_title = COALESCE(auto_title, "
                "(SELECT title FROM channel_archives WHERE id = ?)) WHERE id = ?",
                (archive_id, job_id),
            )
            conn.execute("UPDATE channel_archives SET status = 'started', job_id = ? WHERE id = ?", (job_id, archive_id))
            return job_id

    def add_transfer_bytes(self, user_id, size):
        """Meters proxied stream bytes by when they were sent, independent of library rows."""
        now = self._now()
        with self.lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO transfer_usage (user_id, minute, bytes) VALUES (?, ?, ?) "
                "ON CONFLICT (user_id, minute) DO UPDATE SET bytes = bytes + excluded.bytes",
                (user_id, now - now % 60, int(size)),
            )
            conn.execute("DELETE FROM transfer_usage WHERE user_id = ? AND minute < ?", (user_id, now - TRANSFER_RETENTION))

    def add_speech_seconds(self, user_id, seconds):
        """Meters audio sent to a hosted transcription provider by when it was sent."""
        now = self._now()
        with self.lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO speech_usage (user_id, minute, seconds) VALUES (?, ?, ?) "
                "ON CONFLICT (user_id, minute) DO UPDATE SET seconds = seconds + excluded.seconds",
                (user_id, now - now % 60, int(seconds)),
            )
            conn.execute("DELETE FROM speech_usage WHERE user_id = ? AND minute < ?", (user_id, now - TRANSFER_RETENTION))

    def speech_seconds_used(self, user_id, window_seconds=USAGE_WINDOW_SECONDS):
        since = self._now() - window_seconds
        with self.lock, self._connect() as conn:
            row = conn.execute(
                "SELECT COALESCE(SUM(seconds), 0) AS used FROM speech_usage WHERE user_id = ? AND minute > ?",
                (user_id, since - 60),
            ).fetchone()
        return int(row["used"])

    def session_active(self, token_hash, user_id):
        with self.lock, self._connect() as conn:
            row = conn.execute(
                "SELECT 1 FROM sessions WHERE token_hash = ? AND user_id = ? AND expires_at > ?",
                (token_hash, user_id, self._now()),
            ).fetchone()
        return row is not None

    def get_user_vod(self, user_id, job_id):
        with self.lock, self._connect() as conn:
            row = conn.execute(
                "SELECT id, vod_url, filename, auto_title FROM vod_library WHERE id = ? AND user_id = ? AND kind = 'vod'",
                (job_id, user_id),
            ).fetchone()
        return dict(row) if row else None

    def get_usage(
        self,
        user_id,
        *,
        daily_vods_limit,
        daily_bytes_limit,
        window_seconds=USAGE_WINDOW_SECONDS,
    ):
        now = self._now()
        since = now - window_seconds
        with self.lock, self._connect() as conn:
            row = conn.execute(
                """
                SELECT
                    COALESCE(SUM(CASE WHEN status != 'failed' AND kind = 'vod' THEN 1 ELSE 0 END), 0) AS vods_used,
                    COALESCE(SUM(bytes_size), 0) AS bytes_used,
                    MIN(CASE WHEN status != 'failed' OR bytes_size > 0 THEN created_at END) AS oldest_created_at
                FROM vod_library
                WHERE user_id = ? AND created_at > ?
                """,
                (user_id, since),
            ).fetchone()
            transfers = conn.execute(
                "SELECT COALESCE(SUM(bytes), 0) AS bytes_used, MIN(minute) AS oldest FROM transfer_usage "
                "WHERE user_id = ? AND minute > ?",
                (user_id, since - 60),
            ).fetchone()
        vods_used = int(row["vods_used"]) if row else 0
        bytes_used = (int(row["bytes_used"]) if row else 0) + int(transfers["bytes_used"])
        oldest = min((t for t in (row["oldest_created_at"] if row else None, transfers["oldest"]) if t is not None),
                     default=None)
        resets_at = int(oldest) + window_seconds if oldest is not None else None
        return {
            "daily_vods_used": vods_used,
            "daily_vods_limit": daily_vods_limit,
            "daily_bytes_used": bytes_used,
            "daily_bytes_limit": daily_bytes_limit,
            "window_hours": max(1, window_seconds // 3600),
            "resets_at": resets_at,
        }

    def list_user_vods(self, user_id, limit=10, *, automatic_only=False):
        with self.lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, vod_url, filename, status, bytes_size, created_at, updated_at, auto_title, error
                FROM vod_library
                WHERE user_id = ? AND kind = 'vod' AND (NOT ? OR auto_title IS NOT NULL)
                ORDER BY status = 'ready' AND auto_title IS NOT NULL DESC, created_at DESC
                LIMIT ?
                """,
                (user_id, automatic_only, limit),
            ).fetchall()
        return [dict(row) for row in rows]

    def latest_user_vod(self, user_id, filename):
        with self.lock, self._connect() as conn:
            row = conn.execute(
                "SELECT id FROM vod_library WHERE user_id = ? AND filename = ? "
                "AND status IN ('ready', 'completed') ORDER BY updated_at DESC LIMIT 1",
                (user_id, filename),
            ).fetchone()
        return row["id"] if row else None

    def vod_states(self, user_id, platform, vod_ids):
        if not vod_ids:
            return {}
        markers = ", ".join("?" for _ in vod_ids)
        names = [f"{platform}-{vod_id}.mp4" for vod_id in vod_ids]
        states = dict.fromkeys(vod_ids, "new")
        with self.lock, self._connect() as conn:
            opened = conn.execute(
                f"SELECT DISTINCT filename FROM vod_library WHERE user_id = ? AND filename IN ({markers}) "
                "AND status IN ('ready', 'completed')",
                (user_id, *names),
            )
            for row in opened:
                states[row["filename"].removeprefix(f"{platform}-").removesuffix(".mp4")] = "opened"
            done = conn.execute(
                f"SELECT vod_id FROM vod_completion WHERE user_id = ? AND platform = ? AND vod_id IN ({markers})",
                (user_id, platform, *vod_ids),
            )
            for row in done:
                states[row["vod_id"]] = "done"
        return states

    def set_vod_done(self, user_id, platform, vod_id, done):
        with self.lock, self._connect() as conn:
            if done:
                conn.execute(
                    "INSERT OR IGNORE INTO vod_completion (user_id, platform, vod_id) VALUES (?, ?, ?)",
                    (user_id, platform, vod_id),
                )
            else:
                conn.execute(
                    "DELETE FROM vod_completion WHERE user_id = ? AND platform = ? AND vod_id = ?",
                    (user_id, platform, vod_id),
                )

    def get_channel(self, user_id, channel_id):
        with self.lock, self._connect() as conn:
            return conn.execute(
                "SELECT platform, handle FROM linked_channels WHERE user_id = ? AND id = ?",
                (user_id, channel_id),
            ).fetchone()

    def link_channel(self, user_id, platform, handle, limit):
        with self.lock, self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT id FROM linked_channels WHERE user_id = ? AND platform = ? AND handle = ?",
                (user_id, platform, handle),
            ).fetchone()
            if row:
                return row["id"], False
            count = conn.execute("SELECT COUNT(*) FROM linked_channels WHERE user_id = ?", (user_id,)).fetchone()[0]
            if count >= limit:
                return None, False
            channel_id = uuid4().hex
            conn.execute(
                "INSERT INTO linked_channels (id, user_id, platform, handle, linked_at) VALUES (?, ?, ?, ?, ?)",
                (channel_id, user_id, platform, handle, self._now()),
            )
            return channel_id, True

    def unlink_channel(self, user_id, channel_id):
        with self.lock, self._connect() as conn:
            return conn.execute("DELETE FROM linked_channels WHERE user_id = ? AND id = ?", (
                user_id, channel_id,
            )).rowcount > 0

    def list_channels(self, user_id):
        with self.lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT c.id, c.platform, c.handle, c.last_checked_at, c.check_error,
                    CASE WHEN NOT c.initialized THEN 'checking'
                         WHEN c.live_broadcast IS NOT NULL THEN 'live' ELSE 'offline' END AS state,
                    a.title AS latest_title, a.vod_url AS latest_vod_url,
                    COALESCE(i.status, a.status) AS latest_status,
                    COALESCE(i.error, a.error) AS latest_error,
                    (SELECT prior.vod_url FROM channel_archives prior JOIN vod_library job ON prior.job_id = job.id
                     WHERE prior.channel_id = c.id AND job.status IN ('ready', 'completed')
                     ORDER BY prior.id DESC LIMIT 1) AS last_vod_url
                FROM linked_channels c
                LEFT JOIN channel_archives a ON a.id = (
                    SELECT id FROM channel_archives WHERE channel_id = c.id AND status != 'seen'
                    ORDER BY id DESC LIMIT 1
                )
                LEFT JOIN vod_library i ON a.job_id = i.id
                WHERE c.user_id = ?
                ORDER BY c.linked_at, c.id
                """,
                (user_id,),
            ).fetchall()
        return [dict(row) for row in rows]

    def due_channels(self, interval):
        with self.lock, self._connect() as conn:
            return conn.execute(
                "SELECT id, platform, handle FROM linked_channels "
                "WHERE last_checked_at IS NULL OR last_checked_at <= ? ORDER BY last_checked_at",
                (self._now() - interval,),
            ).fetchall()

    def record_channel_check(self, channel_id, snapshot, error):
        now = self._now()
        with self.lock, self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            channel = conn.execute("SELECT * FROM linked_channels WHERE id = ?", (channel_id,)).fetchone()
            if not channel:
                return
            if error:
                conn.execute(
                    "UPDATE linked_channels SET last_checked_at = ?, check_error = ? WHERE id = ?",
                    (now, error, channel_id),
                )
                return
            first_check = not channel["initialized"]
            initial_broadcast = snapshot.live_broadcast if first_check else channel["initial_broadcast"]
            for archive in sorted(snapshot.archives, key=lambda item: item.started_at):
                status = "seen" if (
                    archive.started_at < channel["linked_at"] and archive.broadcast != initial_broadcast
                ) else "pending"
                conn.execute(
                    "INSERT OR IGNORE INTO channel_archives (channel_id, vod_id, vod_url, title, status) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (channel_id, archive.id, archive.url, archive.title[:250], status),
                )
            conn.execute(
                "UPDATE linked_channels SET last_checked_at = ?, check_error = NULL, initialized = 1, "
                "live_broadcast = ?, initial_broadcast = ? WHERE id = ?",
                (now, snapshot.live_broadcast, initial_broadcast, channel_id),
            )

    def pending_archives(self):
        with self.lock, self._connect() as conn:
            return conn.execute(
                "SELECT a.id, a.vod_id, a.vod_url, c.user_id, c.platform FROM channel_archives a "
                "JOIN linked_channels c ON a.channel_id = c.id WHERE a.status = 'pending' ORDER BY a.id",
            ).fetchall()

    def archive_pending(self, archive_id):
        with self.lock, self._connect() as conn:
            return conn.execute("SELECT 1 FROM channel_archives WHERE id = ? AND status = 'pending'", (
                archive_id,
            )).fetchone() is not None

    def fail_archive(self, archive_id, error):
        with self.lock, self._connect() as conn:
            conn.execute("UPDATE channel_archives SET status = 'failed', error = ? WHERE id = ?", (
                error, archive_id,
            ))
