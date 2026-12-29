import ipaddress
import json
import mimetypes
import os
import re
import socket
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
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8765"))
STUDENT_ID = re.compile(r"^[0-9]{4,12}$")
BLOCKED_PREFIXES = ("/data", "/.git", "/.cursor", "/server.py", "/.gitignore", "/start_server.bat", "/rhythm")
MAX_BODY = 2048


def is_local_host(host_header):
    if not host_header:
        return False
    parsed = urlparse("http://" + host_header)
    if parsed.port not in (None, PORT):
        return False
    name = (parsed.hostname or "").lower()
    if name in ("localhost", "127.0.0.1", "::1") or name.endswith(".local"):
        return True
    try:
        ip = ipaddress.ip_address(name)
        return ip.is_private or ip.is_loopback or ip.is_link_local
    except ValueError:
        return False


def local_ipv4_addresses():
    ips = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127."):
                ips.add(ip)
    except OSError:
        pass
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("8.8.8.8", 80))
            ip = sock.getsockname()[0]
            if not ip.startswith("127."):
                ips.add(ip)
    except OSError:
        pass
    return sorted(ips)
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
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS reward_ledger (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                serial TEXT NOT NULL UNIQUE,
                student_id TEXT NOT NULL,
                reward TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            )
            """
        )
        reward_columns = {
            row["name"] for row in connection.execute("PRAGMA table_info(reward_ledger)")
        }
        if "reward" not in reward_columns:
            connection.execute(
                "ALTER TABLE reward_ledger ADD COLUMN reward TEXT NOT NULL DEFAULT ''"
            )
        connection.execute("CREATE INDEX IF NOT EXISTS reward_student ON reward_ledger(student_id)")
        connection.execute("DROP TRIGGER IF EXISTS reward_ledger_no_update")
        connection.execute("DROP TRIGGER IF EXISTS reward_ledger_no_delete")
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS reward_counter (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                next_id INTEGER NOT NULL
            )
            """
        )
        counter = connection.execute("SELECT next_id FROM reward_counter WHERE id = 1").fetchone()
        if not counter:
            max_id = connection.execute(
                "SELECT COALESCE(MAX(id), 0) AS n FROM reward_ledger"
            ).fetchone()["n"]
            max_serial = 0
            for serial_row in connection.execute("SELECT serial FROM reward_ledger"):
                match = re.search(r"(\d+)$", serial_row["serial"] or "")
                if match:
                    max_serial = max(max_serial, int(match.group(1)))
            connection.execute(
                "INSERT INTO reward_counter (id, next_id) VALUES (1, ?)",
                (max(max_id, max_serial) + 1,),
            )


TABLES = {"typing": "records"}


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
        return is_local_host(self.headers.get("Host") or "")

    def origin_allowed(self):
        origin = self.headers.get("Origin")
        if not origin:
            return True
        parsed = urlparse(origin)
        if parsed.scheme not in ("http", "https"):
            return False
        host = (self.headers.get("Host") or "").lower()
        return bool(host) and parsed.netloc.lower() == host and is_local_host(parsed.netloc)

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

    def read_json_body(self):
        if "application/json" not in (self.headers.get("Content-Type") or ""):
            self.send_json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "json_required"})
            return None
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "bad_length"})
            return None
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_record"})
            return None
        if not isinstance(data, dict):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_record"})
            return None
        return data

    def do_POST(self):
        if not self.host_allowed() or not self.origin_allowed():
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        path = urlparse(self.path).path
        if path not in ("/api/records", "/api/dashboard/records", "/api/rewards"):
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        data = self.read_json_body()
        if data is None:
            return
        if path == "/api/dashboard/records":
            self.post_dashboard_record(data)
            return
        if path == "/api/rewards":
            self.post_reward(data)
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

    def do_PUT(self):
        if not self.host_allowed() or not self.origin_allowed():
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        path = urlparse(self.path).path
        reward_match = re.match(r"^/api/rewards/([0-9]+)$", path)
        if reward_match:
            data = self.read_json_body()
            if data is None:
                return
            self.put_reward(int(reward_match.group(1)), data)
            return
        match = re.match(r"^/api/dashboard/records/([0-9]+)$", path)
        if not match:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        data = self.read_json_body()
        if data is None:
            return
        self.put_dashboard_record(int(match.group(1)), data)

    def do_DELETE(self):
        if not self.host_allowed() or not self.origin_allowed():
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        parsed = urlparse(self.path)
        reward_match = re.match(r"^/api/rewards/([0-9]+)$", parsed.path)
        if reward_match:
            self.delete_reward(int(reward_match.group(1)))
            return
        match = re.match(r"^/api/dashboard/records/([0-9]+)$", parsed.path)
        if not match:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        query = parse_qs(parsed.query)
        game = (query.get("game") or ["typing"])[0].strip()
        scope = (query.get("scope") or ["student"])[0].strip()
        if game not in TABLES:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_game"})
            return
        record_id = int(match.group(1))
        table = TABLES[game]
        with connect() as connection:
            row = connection.execute("SELECT id, student_id FROM %s WHERE id = ?" % table, (record_id,)).fetchone()
            if not row:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
                return
            if scope == "student":
                cursor = connection.execute("DELETE FROM %s WHERE student_id = ?" % table, (row["student_id"],))
            else:
                cursor = connection.execute("DELETE FROM %s WHERE id = ?" % table, (record_id,))
        self.send_json(HTTPStatus.OK, {"deleted": cursor.rowcount, "student_id": row["student_id"]})

    def post_dashboard_record(self, data):
        game = str(data.get("game") or "typing").strip()
        if game not in TABLES:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_game"})
            return
        try:
            student_id = str(data["student_id"]).strip()
            if not STUDENT_ID.match(student_id):
                raise ValueError("student_id")
            if game == "typing":
                score = clamp_int(data["score"], 0, 2000)
                mistakes = clamp_int(data.get("mistakes", 0), 0, 2000)
                duration_ms = clamp_int(data.get("duration_ms", 10000), 1000, 120000)
                speed = round(score / (duration_ms / 1000.0), 2)
            else:
                score = clamp_int(data["score"], 0, 99999)
                acc_raw = data.get("accuracy")
                accuracy = 1.0 if acc_raw in (None, "") else round(clamp_int(acc_raw, 0, 100) / 100.0, 4)
                duration_ms = clamp_int(data.get("duration_ms", 41000), 1000, 120000)
        except (KeyError, TypeError, ValueError):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_record"})
            return
        created_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        with connect() as connection:
            if game == "typing":
                cursor = connection.execute(
                    "INSERT INTO records (student_id, score, mistakes, speed, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                    (student_id, score, mistakes, speed, duration_ms, created_at),
                )
            else:
                cursor = connection.execute(
                    """
                    INSERT INTO rhythm_records
                        (student_id, score, perfect, good, miss, max_combo, accuracy, duration_ms, created_at)
                    VALUES (?, ?, 0, 0, 0, 0, ?, ?, ?)
                    """,
                    (student_id, score, accuracy, duration_ms, created_at),
                )
        self.send_json(HTTPStatus.CREATED, {"id": cursor.lastrowid, "student_id": student_id, "score": score})

    def put_dashboard_record(self, record_id, data):
        game = str(data.get("game") or "typing").strip()
        if game not in TABLES:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_game"})
            return
        try:
            student_id = str(data["student_id"]).strip()
            if not STUDENT_ID.match(student_id):
                raise ValueError("student_id")
            if game == "typing":
                score = clamp_int(data["score"], 0, 2000)
                mistakes = clamp_int(data.get("mistakes", 0), 0, 2000)
            else:
                score = clamp_int(data["score"], 0, 99999)
                acc_raw = data.get("accuracy")
                accuracy = None if acc_raw in (None, "") else round(clamp_int(acc_raw, 0, 100) / 100.0, 4)
        except (KeyError, TypeError, ValueError):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_record"})
            return
        table = TABLES[game]
        with connect() as connection:
            existing = connection.execute("SELECT * FROM %s WHERE id = ?" % table, (record_id,)).fetchone()
            if not existing:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
                return
            if game == "typing":
                duration_ms = existing["duration_ms"] or 10000
                speed = round(score / (duration_ms / 1000.0), 2)
                connection.execute(
                    "UPDATE records SET student_id = ?, score = ?, mistakes = ?, speed = ? WHERE id = ?",
                    (student_id, score, mistakes, speed, record_id),
                )
            else:
                next_acc = existing["accuracy"] if accuracy is None else accuracy
                connection.execute(
                    "UPDATE rhythm_records SET student_id = ?, score = ?, accuracy = ? WHERE id = ?",
                    (student_id, score, next_acc, record_id),
                )
        self.send_json(HTTPStatus.OK, {"id": record_id, "student_id": student_id, "score": score})

    def handle_dashboard_get(self, query):
        game = (query.get("game") or ["typing"])[0].strip()
        if game not in TABLES:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_game"})
            return
        with connect() as connection:
            if game == "typing":
                rows = connection.execute(
                    """
                    SELECT r.id, r.student_id, r.score, r.mistakes, r.speed, r.duration_ms, r.created_at, s.plays
                    FROM records AS r
                    JOIN (
                        SELECT student_id, MAX(score) AS best, COUNT(*) AS plays
                        FROM records GROUP BY student_id
                    ) AS s ON s.student_id = r.student_id AND r.score = s.best
                    WHERE r.id = (
                        SELECT MIN(x.id) FROM records AS x
                        WHERE x.student_id = r.student_id AND x.score = s.best
                    )
                    ORDER BY r.score DESC, r.id ASC
                    """
                ).fetchall()
                total_plays = connection.execute("SELECT COUNT(*) AS n FROM records").fetchone()["n"]
            else:
                rows = connection.execute(
                    """
                    SELECT r.id, r.student_id, r.score, r.perfect, r.good, r.miss, r.max_combo, r.accuracy, r.duration_ms, r.created_at, s.plays
                    FROM rhythm_records AS r
                    JOIN (
                        SELECT student_id, MAX(score) AS best, COUNT(*) AS plays
                        FROM rhythm_records GROUP BY student_id
                    ) AS s ON s.student_id = r.student_id AND r.score = s.best
                    WHERE r.id = (
                        SELECT MIN(x.id) FROM rhythm_records AS x
                        WHERE x.student_id = r.student_id AND x.score = s.best
                    )
                    ORDER BY r.score DESC, r.id ASC
                    """
                ).fetchall()
                total_plays = connection.execute("SELECT COUNT(*) AS n FROM rhythm_records").fetchone()["n"]
        entries = []
        rank = 0
        prev = None
        score_sum = 0
        for index, row in enumerate(rows):
            item = dict(row)
            if item["score"] != prev:
                rank = index + 1
                prev = item["score"]
            item["rank"] = rank
            score_sum += item["score"]
            entries.append(item)
        summary = {
            "participants": len(entries),
            "best": entries[0]["score"] if entries else None,
            "average": round(score_sum / len(entries)) if entries else None,
            "total_plays": total_plays,
        }
        self.send_json(HTTPStatus.OK, {"game": game, "summary": summary, "entries": entries})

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
                "student": row["student_id"],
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

    def reward_rows(self, connection, student_id=""):
        if student_id:
            rows = connection.execute(
                """
                SELECT id, serial, student_id, reward, created_at
                FROM reward_ledger
                WHERE student_id = ?
                ORDER BY id ASC
                """,
                (student_id,),
            ).fetchall()
        else:
            rows = connection.execute(
                """
                SELECT id, serial, student_id, reward, created_at
                FROM reward_ledger
                ORDER BY id ASC
                """
            ).fetchall()
        return [dict(row) for row in rows]

    def handle_rewards_get(self, query):
        student_id = (query.get("student") or [""])[0].strip()
        if student_id and not STUDENT_ID.match(student_id):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_student"})
            return
        with connect() as connection:
            entries = self.reward_rows(connection, student_id)
        self.send_json(HTTPStatus.OK, {"entries": entries, "count": len(entries)})

    def post_reward(self, data):
        try:
            student_id = str(data["student_id"]).strip()
            if not STUDENT_ID.match(student_id):
                raise ValueError("student_id")
            reward = str(data.get("reward") or "").strip()
            if not reward or len(reward) > 80:
                raise ValueError("reward")
        except (KeyError, TypeError, ValueError) as error:
            code = "invalid_reward" if str(error) == "reward" else "invalid_student"
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": code})
            return
        created_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        issued = None
        for _ in range(8):
            try:
                with connect() as connection:
                    connection.execute("BEGIN IMMEDIATE")
                    next_id = connection.execute(
                        "SELECT next_id FROM reward_counter WHERE id = 1"
                    ).fetchone()["next_id"]
                    serial = "RW-%06d" % next_id
                    connection.execute(
                        """
                        INSERT INTO reward_ledger (id, serial, student_id, reward, created_at)
                        VALUES (?, ?, ?, ?, ?)
                        """,
                        (next_id, serial, student_id, reward, created_at),
                    )
                    connection.execute(
                        "UPDATE reward_counter SET next_id = ? WHERE id = 1",
                        (next_id + 1,),
                    )
                    issued = {
                        "id": next_id,
                        "serial": serial,
                        "student_id": student_id,
                        "reward": reward,
                        "created_at": created_at,
                    }
                break
            except sqlite3.IntegrityError:
                issued = None
        if issued is None:
            self.send_json(HTTPStatus.CONFLICT, {"error": "issue_failed"})
            return
        with connect() as connection:
            entries = self.reward_rows(connection)
        self.send_json(HTTPStatus.CREATED, {"issued": issued, "entries": entries, "count": len(entries)})

    def parse_reward_fields(self, data):
        student_id = str(data["student_id"]).strip()
        if not STUDENT_ID.match(student_id):
            raise ValueError("student_id")
        reward = str(data.get("reward") or "").strip()
        if not reward or len(reward) > 80:
            raise ValueError("reward")
        return student_id, reward

    def put_reward(self, record_id, data):
        try:
            student_id, reward = self.parse_reward_fields(data)
        except (KeyError, TypeError, ValueError) as error:
            code = "invalid_reward" if str(error) == "reward" else "invalid_student"
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": code})
            return
        with connect() as connection:
            row = connection.execute(
                "SELECT id, serial, created_at FROM reward_ledger WHERE id = ?",
                (record_id,),
            ).fetchone()
            if not row:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
                return
            connection.execute(
                "UPDATE reward_ledger SET student_id = ?, reward = ? WHERE id = ?",
                (student_id, reward, record_id),
            )
            entries = self.reward_rows(connection)
        self.send_json(
            HTTPStatus.OK,
            {
                "updated": {
                    "id": record_id,
                    "serial": row["serial"],
                    "student_id": student_id,
                    "reward": reward,
                    "created_at": row["created_at"],
                },
                "entries": entries,
                "count": len(entries),
            },
        )

    def delete_reward(self, record_id):
        with connect() as connection:
            row = connection.execute(
                "SELECT id, serial, student_id FROM reward_ledger WHERE id = ?",
                (record_id,),
            ).fetchone()
            if not row:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
                return
            connection.execute("DELETE FROM reward_ledger WHERE id = ?", (record_id,))
            entries = self.reward_rows(connection)
        self.send_json(
            HTTPStatus.OK,
            {
                "deleted": 1,
                "id": record_id,
                "serial": row["serial"],
                "student_id": row["student_id"],
                "entries": entries,
                "count": len(entries),
            },
        )

    def handle_api_get(self, path):
        query = parse_qs(urlparse(self.path).query)
        if path == "/api/dashboard":
            self.handle_dashboard_get(query)
            return
        if path == "/api/rewards":
            self.handle_rewards_get(query)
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
                        "student": row["student_id"],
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
    print("로컬 접속: http://127.0.0.1:%d" % PORT, flush=True)
    if HOST in ("0.0.0.0", ""):
        lan_ips = local_ipv4_addresses()
        if lan_ips:
            print("핫스팟/같은 Wi-Fi 다른 노트북 접속:", flush=True)
            for ip in lan_ips:
                print("  http://%s:%d/dashboard/" % (ip, PORT), flush=True)
        print("Windows 방화벽 창이 뜨면 허용을 눌러 주세요.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
