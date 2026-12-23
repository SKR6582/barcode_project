import json
import mimetypes
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
DB_PATH = DATA_DIR / "records.sqlite3"
HOST = "127.0.0.1"
PORT = int(os.environ.get("PORT", "8765"))
STUDENT_ID = re.compile(r"^[0-9]{4,12}$")
BLOCKED_PREFIXES = ("/data", "/.git", "/.cursor", "/server.py", "/.gitignore")
ALLOWED_HOSTS = {"127.0.0.1:%d" % PORT, "localhost:%d" % PORT}
MAX_BODY = 2048
RHYTHM_POINTS = {"perfect": 100, "good": 50, "combo": 10}
MAX_NOTES = 500


def rhythm_score(perfect, good, max_combo):
    return perfect * RHYTHM_POINTS["perfect"] + good * RHYTHM_POINTS["good"] + max_combo * RHYTHM_POINTS["combo"]


def connect():
    connection = sqlite3.connect(DB_PATH, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA busy_timeout = 5000")
    return connection


def init_db():
    DATA_DIR.mkdir(exist_ok=True)
    with connect() as connection:
        connection.execute("PRAGMA journal_mode = WAL")
        connection.execute("PRAGMA synchronous = NORMAL")
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                student_id TEXT NOT NULL,
                score INTEGER NOT NULL,
                mistakes INTEGER NOT NULL,
                speed REAL NOT NULL,
                duration_ms INTEGER NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        connection.execute("CREATE INDEX IF NOT EXISTS records_student ON records(student_id)")
        connection.execute("CREATE INDEX IF NOT EXISTS records_score ON records(score DESC)")
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS rhythm_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                student_id TEXT NOT NULL,
                score INTEGER NOT NULL,
                perfect INTEGER NOT NULL,
                good INTEGER NOT NULL,
                miss INTEGER NOT NULL,
                max_combo INTEGER NOT NULL,
                accuracy REAL NOT NULL,
                duration_ms INTEGER NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        connection.execute("CREATE INDEX IF NOT EXISTS rhythm_student ON rhythm_records(student_id)")
        connection.execute("CREATE INDEX IF NOT EXISTS rhythm_score ON rhythm_records(score DESC)")


def mask(student_id):
    if len(student_id) <= 4:
        return "**" + student_id[-2:]
    return "*" * (len(student_id) - 4) + student_id[-4:]


TABLES = {"typing": "records", "rhythm": "rhythm_records"}


def standing(connection, student_id, game="typing"):
    table = TABLES[game]
    row = connection.execute(
        "SELECT MAX(score) AS best, COUNT(*) AS plays FROM %s WHERE student_id = ?" % table,
        (student_id,),
    ).fetchone()
    best = row["best"] or 0
    ahead = connection.execute(
        "SELECT COUNT(*) AS n FROM (SELECT student_id FROM %s GROUP BY student_id HAVING MAX(score) > ?)" % table,
        (best,),
    ).fetchone()["n"]
    return {"best": best, "plays": row["plays"], "rank": ahead + 1}


def clamp_int(value, low, high):
    number = int(value)
    if number < low or number > high:
        raise ValueError("range")
    return number


DISCONNECT_ERRORS = (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)


class Handler(SimpleHTTPRequestHandler):
    # Explicit MIME map prevents Windows Registry from serving .js as text/plain or .wasm as octet-stream.
    extensions_map = {
        **mimetypes.types_map,
        "": "application/octet-stream",
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".mjs": "application/javascript; charset=utf-8",
        ".cjs": "application/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".wasm": "application/wasm",
        ".task": "application/octet-stream",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".svg": "image/svg+xml",
        ".ico": "image/x-icon",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def handle(self):
        try:
            super().handle()
        except DISCONNECT_ERRORS:
            pass

    def host_allowed(self):
        return (self.headers.get("Host") or "") in ALLOWED_HOSTS

    def origin_allowed(self):
        origin = self.headers.get("Origin")
        if not origin:
            return True
        return origin in ("http://127.0.0.1:%d" % PORT, "http://localhost:%d" % PORT)

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except DISCONNECT_ERRORS:
            pass

    def end_headers(self):
        path = urlparse(self.path).path
        if path.startswith("/mediapipe/"):
            self.send_header("Cache-Control", "public, max-age=3600")
        elif not path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def blocked(self):
        path = urlparse(self.path).path
        return any(path == prefix or path.startswith(prefix + "/") for prefix in BLOCKED_PREFIXES)

    def do_GET(self):
        if not self.host_allowed():
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        path = urlparse(self.path).path
        if path.startswith("/api/"):
            self.handle_api_get(path)
            return
        if self.blocked():
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        super().do_GET()

    def do_HEAD(self):
        if not self.host_allowed() or self.blocked():
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        super().do_HEAD()

    def do_POST(self):
        if not self.host_allowed() or not self.origin_allowed():
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        path = urlparse(self.path).path
        if path not in ("/api/records", "/api/rhythm/records"):
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        if "application/json" not in (self.headers.get("Content-Type") or ""):
            self.send_json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "json_required"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "bad_length"})
            return
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_record"})
            return
        if not isinstance(data, dict):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_record"})
            return
        if path == "/api/rhythm/records":
            self.post_rhythm(data)
            return
        try:
            student_id = str(data["student_id"]).strip()
            if not STUDENT_ID.match(student_id):
                raise ValueError("student_id")
            score = clamp_int(data["score"], 0, 2000)
            mistakes = clamp_int(data["mistakes"], 0, 2000)
            duration_ms = clamp_int(data["duration_ms"], 1000, 60000)
            speed = float(data["speed"])
            if not 0 <= speed <= 100:
                raise ValueError("speed")
        except (KeyError, TypeError, ValueError):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_record"})
            return
        created_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        with connect() as connection:
            cursor = connection.execute(
                "INSERT INTO records (student_id, score, mistakes, speed, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (student_id, score, mistakes, speed, duration_ms, created_at),
            )
            result = standing(connection, student_id)
            result["id"] = cursor.lastrowid
        self.send_json(HTTPStatus.CREATED, result)

    # The score is recomputed from the judgement counts so the client cannot send an arbitrary number.
    def post_rhythm(self, data):
        try:
            student_id = str(data["student_id"]).strip()
            if not STUDENT_ID.match(student_id):
                raise ValueError("student_id")
            perfect = clamp_int(data["perfect"], 0, MAX_NOTES)
            good = clamp_int(data["good"], 0, MAX_NOTES)
            miss = clamp_int(data["miss"], 0, MAX_NOTES)
            notes = perfect + good + miss
            if notes < 1 or notes > MAX_NOTES:
                raise ValueError("notes")
            max_combo = clamp_int(data["max_combo"], 0, perfect + good)
            duration_ms = clamp_int(data["duration_ms"], 1000, 120000)
        except (KeyError, TypeError, ValueError):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_record"})
            return
        score = rhythm_score(perfect, good, max_combo)
        accuracy = round((perfect + good * 0.5) / notes, 4)
        created_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        with connect() as connection:
            cursor = connection.execute(
                """
                INSERT INTO rhythm_records
                    (student_id, score, perfect, good, miss, max_combo, accuracy, duration_ms, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (student_id, score, perfect, good, miss, max_combo, accuracy, duration_ms, created_at),
            )
            result = standing(connection, student_id, "rhythm")
            result["id"] = cursor.lastrowid
            result["score"] = score
            result["accuracy"] = accuracy
        self.send_json(HTTPStatus.CREATED, result)

    def query_limit(self, query):
        try:
            return max(1, min(50, int((query.get("limit") or ["10"])[0])))
        except ValueError:
            return 10

    def board_rows(self, rows, me, extra):
        board = []
        for index, row in enumerate(rows):
            entry = {
                "rank": index + 1,
                "student": mask(row["student_id"]),
                "best": row["best"],
                "plays": row["plays"],
                "mine": bool(me) and row["student_id"] == me,
            }
            for key in extra:
                entry[key] = row[key]
            board.append(entry)
        return board

    def handle_rhythm_get(self, path, query):
        if path == "/api/rhythm/records":
            student_id = (query.get("student") or [""])[0].strip()
            if not STUDENT_ID.match(student_id):
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_student"})
                return
            limit = self.query_limit(query)
            with connect() as connection:
                rows = connection.execute(
                    """
                    SELECT id, score, perfect, good, miss, max_combo, accuracy, created_at
                    FROM rhythm_records WHERE student_id = ? ORDER BY id DESC LIMIT ?
                    """,
                    (student_id, limit),
                ).fetchall()
                result = standing(connection, student_id, "rhythm")
            result["records"] = [dict(row) for row in rows]
            self.send_json(HTTPStatus.OK, result)
            return
        if path == "/api/rhythm/leaderboard":
            me = (query.get("me") or [""])[0].strip()
            limit = self.query_limit(query)
            with connect() as connection:
                rows = connection.execute(
                    """
                    SELECT r.student_id, r.best, r.plays, MAX(x.accuracy) AS accuracy
                    FROM (
                        SELECT student_id, MAX(score) AS best, COUNT(*) AS plays, MIN(id) AS first_id
                        FROM rhythm_records GROUP BY student_id
                    ) AS r
                    JOIN rhythm_records AS x ON x.student_id = r.student_id AND x.score = r.best
                    GROUP BY r.student_id
                    ORDER BY r.best DESC, MIN(x.id) ASC
                    LIMIT ?
                    """,
                    (limit,),
                ).fetchall()
            self.send_json(HTTPStatus.OK, {"leaderboard": self.board_rows(rows, me, ["accuracy"])})
            return
        self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

    def handle_api_get(self, path):
        query = parse_qs(urlparse(self.path).query)
        if path.startswith("/api/rhythm/"):
            self.handle_rhythm_get(path, query)
            return
        if path == "/api/records":
            student_id = (query.get("student") or [""])[0].strip()
            if not STUDENT_ID.match(student_id):
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_student"})
                return
            try:
                limit = max(1, min(50, int((query.get("limit") or ["10"])[0])))
            except ValueError:
                limit = 10
            with connect() as connection:
                rows = connection.execute(
                    "SELECT id, score, mistakes, speed, created_at FROM records WHERE student_id = ? ORDER BY id DESC LIMIT ?",
                    (student_id, limit),
                ).fetchall()
                result = standing(connection, student_id)
            result["records"] = [dict(row) for row in rows]
            self.send_json(HTTPStatus.OK, result)
            return
        if path == "/api/leaderboard":
            me = (query.get("me") or [""])[0].strip()
            try:
                limit = max(1, min(50, int((query.get("limit") or ["10"])[0])))
            except ValueError:
                limit = 10
            with connect() as connection:
                rows = connection.execute(
                    """
                    SELECT student_id, MAX(score) AS best, COUNT(*) AS plays
                    FROM records
                    GROUP BY student_id
                    ORDER BY best DESC, MIN(id) ASC
                    LIMIT ?
                    """,
                    (limit,),
                ).fetchall()
            board = []
            for index, row in enumerate(rows):
                board.append(
                    {
                        "rank": index + 1,
                        "student": mask(row["student_id"]),
                        "best": row["best"],
                        "plays": row["plays"],
                        "mine": bool(me) and row["student_id"] == me,
                    }
                )
            self.send_json(HTTPStatus.OK, {"leaderboard": board})
            return
        self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

    def log_message(self, format, *args):
        sys.stderr.write("%s - %s\n" % (self.log_date_time_string(), format % args))


def configure_stdio():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def main():
    configure_stdio()
    init_db()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print("http://%s:%d" % (HOST, PORT), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
