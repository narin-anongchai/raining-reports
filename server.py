#!/usr/bin/env python3
"""
Training Assignment Submission & Verification Web Server.
Zero external dependencies: uses Python 3 standard library + SQLite.
"""

import base64
import csv
import io
import json
import mimetypes
import os
import re
import secrets
import socket
import sys
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import db
from db import (
    _db_lock,
    evaluate_trainee_progress,
    get_conn,
    get_public_settings,
    get_settings,
    hash_password,
    init_db,
    now_iso,
    parse_and_verify_token,
    renumber_passed_certificates,
    sanitize_template_config,
    set_trainee_certificate,
    to_arabic_digits,
    to_thai_digits,
    verify_password,
)

ALLOWED_IMAGE_MIMES = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
}
MAX_IMAGE_BYTES = 4 * 1024 * 1024      # 4 MB for logo/signature
MAX_TEMPLATE_BYTES = 10 * 1024 * 1024  # 10 MB for high-res certificate template

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(BASE_DIR, "public")
SESSION_COOKIE = "training_session"

mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")


def generate_next_trainee_code(conn) -> str:
    rows = conn.execute("SELECT code FROM trainees").fetchall()
    existing = {r["code"].upper() for r in rows}
    max_num = 0
    for code in existing:
        m = re.match(r"^TR-(\d+)$", code)
        if m:
            max_num = max(max_num, int(m.group(1)))
    num = max_num + 1
    while True:
        cand = f"TR-{str(num).zfill(3)}"
        if cand not in existing:
            return cand
        num += 1


def looks_like_trainee_code(val: str) -> bool:
    v = (val or "").strip()
    if not v or len(v) > 24 or " " in v:
        return False
    return bool(re.match(r"^[A-Za-z0-9._-]+$", v))


def validate_and_normalize_url(raw_url: str, allow_empty: bool = False):
    url = (raw_url or "").strip()
    if not url:
        return ("", None) if allow_empty else (None, "กรุณาระบุลิงก์งานที่ต้องการส่ง")

    # Reject dangerous schemes explicitly
    lowered = url.lower()
    if any(lowered.startswith(bad) for bad in ("javascript:", "data:", "vbscript:", "file:")):
        return None, "รูปแบบลิงก์ไม่ปลอดภัย กรุณาใช้ลิงก์ที่ขึ้นต้นด้วย http:// หรือ https://"

    if not re.match(r"^https?://", url, re.IGNORECASE):
        url = "https://" + url

    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or "." not in parsed.netloc:
        return None, "รูปแบบลิงก์ไม่ถูกต้อง กรุณากรอก URL ที่สมบูรณ์ เช่น https://docs.google.com/..."

    if len(url) > 2000:
        return None, "ลิงก์ยาวเกินกำหนด (สูงสุด 2,000 ตัวอักษร)"

    return url, None


class TrainingHandler(BaseHTTPRequestHandler):
    server_version = "TrainingPortal/1.0"

    def log_message(self, format, *args):
        sys.stdout.write(f"[{self.log_date_time_string()}] {format % args}\n")
        sys.stdout.flush()

    def _send_json(self, payload, status=HTTPStatus.OK, cookies=None):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if cookies:
            for c in cookies:
                self.send_header("Set-Cookie", c)
        self.end_headers()
        self.wfile.write(body)

    def _send_error_json(self, message: str, status=HTTPStatus.BAD_REQUEST):
        self._send_json({"error": message}, status=status)

    def _read_json_body(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None, "Invalid Content-Length"
        if length > 16_000_000:
            return None, "ขนาดข้อมูลใหญ่เกินไป (รองรับไฟล์รูปภาพสูงสุด 10 MB)"
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                return None, "รูปแบบ JSON ไม่ถูกต้อง"
            return data, None
        except Exception:
            return None, "ไม่สามารถอ่านข้อมูล JSON ได้"

    def _get_session_token(self):
        cookie_header = self.headers.get("Cookie", "")
        if not cookie_header:
            return None
        cookie = SimpleCookie()
        try:
            cookie.load(cookie_header)
        except Exception:
            return None
        morsel = cookie.get(SESSION_COOKIE)
        return morsel.value if morsel else None

    def _get_current_session(self, conn):
        token = self._get_session_token()
        if not token:
            return None
        row = conn.execute(
            """
            SELECT s.token, s.role, s.trainee_id, t.code, t.name, t.department
            FROM sessions s
            LEFT JOIN trainees t ON t.id = s.trainee_id
            WHERE s.token = ?
            """,
            (token,),
        ).fetchone()
        if not row:
            return None
        if row["role"] == "admin":
            return {"token": row["token"], "role": "admin"}
        if row["role"] == "trainee" and row["trainee_id"]:
            return {
                "token": row["token"],
                "role": "trainee",
                "trainee": {
                    "id": row["trainee_id"],
                    "code": row["code"],
                    "name": row["name"],
                    "department": row["department"],
                },
            }
        return None

    def _is_https_request(self) -> bool:
        proto = (self.headers.get("X-Forwarded-Proto") or "").split(",")[0].strip().lower()
        return proto == "https"

    def _create_session_cookie(self, token: str) -> str:
        secure = "; Secure" if self._is_https_request() else ""
        return f"{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax{secure}; Max-Age=2592000"

    def _clear_session_cookie(self) -> str:
        secure = "; Secure" if self._is_https_request() else ""
        return f"{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax{secure}; Max-Age=0"

    def do_HEAD(self):
        parsed = urlparse(self.path)
        if parsed.path in ("/healthz", "/"):
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/json; charset=utf-8" if parsed.path == "/healthz" else "text/html; charset=utf-8")
            self.end_headers()
        else:
            self.send_response(HTTPStatus.NOT_FOUND)
            self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if path == "/healthz":
            return self._send_json({"ok": True})
        if path.startswith("/api/"):
            self._handle_api_get(path, query)
        else:
            self._serve_static(path)

    def do_POST(self):
        parsed = urlparse(self.path)
        self._handle_api_post(parsed.path)

    def do_PUT(self):
        parsed = urlparse(self.path)
        self._handle_api_put(parsed.path)

    def do_DELETE(self):
        parsed = urlparse(self.path)
        self._handle_api_delete(parsed.path)

    def _serve_static(self, path: str):
        if path == "/" or path == "":
            rel_path = "index.html"
        else:
            rel_path = path.lstrip("/")

        safe_path = os.path.normpath(os.path.join(PUBLIC_DIR, rel_path))
        if not safe_path.startswith(os.path.abspath(PUBLIC_DIR)):
            self.send_error(HTTPStatus.FORBIDDEN)
            return

        if not os.path.isfile(safe_path):
            # SPA fallback for non-asset routes
            if "." not in os.path.basename(rel_path):
                safe_path = os.path.join(PUBLIC_DIR, "index.html")
            else:
                self.send_error(HTTPStatus.NOT_FOUND)
                return

        content_type, _ = mimetypes.guess_type(safe_path)
        if not content_type:
            content_type = "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "image/svg+xml"):
            content_type += "; charset=utf-8"

        try:
            with open(safe_path, "rb") as f:
                data = f.read()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR)

    # ---------- API GET ----------
    def _handle_api_get(self, path: str, query: dict):
        with _db_lock:
            conn = get_conn()
            try:
                session = self._get_current_session(conn)

                if path == "/api/config":
                    settings = get_public_settings(conn)
                    active_assignments = conn.execute(
                        "SELECT COUNT(*) FROM assignments WHERE is_active = 1"
                    ).fetchone()[0]
                    total_trainees = conn.execute("SELECT COUNT(*) FROM trainees").fetchone()[0]
                    total_submissions = conn.execute("SELECT COUNT(*) FROM submissions").fetchone()[0]
                    user_payload = None
                    if session:
                        if session["role"] == "admin":
                            user_payload = {"role": "admin"}
                        else:
                            user_payload = {"role": "trainee", "trainee": session["trainee"]}
                    return self._send_json(
                        {
                            "settings": settings,
                            "summary": {
                                "active_assignments": active_assignments,
                                "total_trainees": total_trainees,
                                "total_submissions": total_submissions,
                            },
                            "user": user_payload,
                        }
                    )

                if path == "/api/trainee/dashboard":
                    if not session or session["role"] != "trainee":
                        return self._send_error_json("กรุณาเข้าสู่ระบบในฐานะผู้เข้าอบรมก่อน", HTTPStatus.UNAUTHORIZED)
                    trainee = session["trainee"]
                    settings = get_public_settings(conn)
                    progress = evaluate_trainee_progress(conn, trainee["id"])
                    assignments = conn.execute(
                        """
                        SELECT a.*,
                            (SELECT COUNT(*) FROM submissions s WHERE s.assignment_id = a.id) AS total_submissions,
                            (SELECT COUNT(*) FROM submissions s WHERE s.assignment_id = a.id AND s.status = 'approved') AS approved_submissions
                        FROM assignments a
                        WHERE a.is_active = 1
                        ORDER BY a.sort_order ASC, a.id ASC
                        """
                    ).fetchall()
                    my_subs = conn.execute(
                        "SELECT * FROM submissions WHERE trainee_id = ?",
                        (trainee["id"],),
                    ).fetchall()
                    sub_map = {s["assignment_id"]: dict(s) for s in my_subs}

                    result_assignments = []
                    for a in assignments:
                        item = dict(a)
                        item["is_required"] = bool(item["is_required"])
                        item["is_active"] = bool(item["is_active"])
                        item["my_submission"] = sub_map.get(a["id"])
                        result_assignments.append(item)

                    return self._send_json(
                        {
                            "trainee": trainee,
                            "settings": settings,
                            "progress": progress,
                            "assignments": result_assignments,
                        }
                    )

                if path == "/api/peers":
                    if not session:
                        return self._send_error_json("กรุณาเข้าสู่ระบบก่อนดูผลงานเพื่อนร่วมรุ่น", HTTPStatus.UNAUTHORIZED)
                    settings = get_public_settings(conn)
                    assignment_id = query.get("assignment_id", [""])[0].strip()
                    status_filter = query.get("status", [""])[0].strip()
                    search_q = query.get("q", [""])[0].strip().lower()

                    sql = """
                        SELECT
                            s.id, s.assignment_id, s.trainee_id, s.url, s.note,
                            s.status, s.admin_feedback, s.submitted_at, s.reviewed_at,
                            t.code AS trainee_code, t.name AS trainee_name, t.department AS trainee_department,
                            a.title AS assignment_title, a.is_required AS assignment_required
                        FROM submissions s
                        JOIN trainees t ON t.id = s.trainee_id
                        JOIN assignments a ON a.id = s.assignment_id
                        WHERE a.is_active = 1
                    """
                    params = []

                    # Respect peer visibility setting for trainees
                    if session["role"] == "trainee" and not settings["allow_peer_view_pending"]:
                        sql += " AND (s.status = 'approved' OR s.trainee_id = ?)"
                        params.append(session["trainee"]["id"])

                    if assignment_id.isdigit():
                        sql += " AND s.assignment_id = ?"
                        params.append(int(assignment_id))

                    if status_filter in ("approved", "pending", "revision"):
                        sql += " AND s.status = ?"
                        params.append(status_filter)

                    sql += " ORDER BY CASE s.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, s.submitted_at DESC"
                    rows = conn.execute(sql, params).fetchall()

                    items = []
                    my_tid = session["trainee"]["id"] if session["role"] == "trainee" else None
                    for r in rows:
                        d = dict(r)
                        d["is_mine"] = (my_tid == d["trainee_id"])
                        d["assignment_required"] = bool(d["assignment_required"])
                        if search_q:
                            haystack = " ".join(
                                [
                                    d["trainee_name"],
                                    d["trainee_code"],
                                    d["trainee_department"],
                                    d["assignment_title"],
                                    d["note"],
                                ]
                            ).lower()
                            if search_q not in haystack:
                                continue
                        items.append(d)

                    assignments = [
                        dict(a)
                        for a in conn.execute(
                            "SELECT id, title, is_required FROM assignments WHERE is_active = 1 ORDER BY sort_order ASC, id ASC"
                        ).fetchall()
                    ]
                    return self._send_json({"items": items, "assignments": assignments, "allow_peer_view_pending": settings["allow_peer_view_pending"]})

                if path == "/api/certificate/verify":
                    token = query.get("v", [""])[0].strip()
                    code = query.get("code", [""])[0].strip()
                    if not token and not code:
                        return self._send_error_json("กรุณาระบุรหัสตรวจสอบหรือเลขที่ใบประกาศนียบัตร")

                    row = None
                    if token:
                        cert_id = parse_and_verify_token(conn, token)
                        if cert_id is not None:
                            row = conn.execute(
                                """
                                SELECT c.id AS cert_id, c.cert_code, c.issued_at,
                                       t.id AS trainee_id, t.code AS trainee_code, t.name AS trainee_name, t.department
                                FROM certificates c
                                JOIN trainees t ON t.id = c.trainee_id
                                WHERE c.id = ?
                                """,
                                (cert_id,),
                            ).fetchone()

                    if row is None and code:
                        norm_code = to_arabic_digits(code).upper()
                        candidates = conn.execute(
                            """
                            SELECT c.id AS cert_id, c.cert_code, c.issued_at,
                                   t.id AS trainee_id, t.code AS trainee_code, t.name AS trainee_name, t.department
                            FROM certificates c
                            JOIN trainees t ON t.id = c.trainee_id
                            """
                        ).fetchall()
                        for cand in candidates:
                            if to_arabic_digits(cand["cert_code"]).upper() == norm_code:
                                row = cand
                                break

                    if not row:
                        return self._send_error_json("ไม่พบใบประกาศนียบัตรนี้ในระบบ หรือรหัสตรวจสอบไม่ถูกต้อง", HTTPStatus.NOT_FOUND)

                    progress = evaluate_trainee_progress(conn, row["trainee_id"])
                    settings = get_public_settings(conn)
                    display_code = to_thai_digits(row["cert_code"]) if settings["cert_thai_digits"] else row["cert_code"]
                    return self._send_json(
                        {
                            "valid": progress["passed"],
                            "cert_code": row["cert_code"],
                            "display_cert_code": display_code,
                            "issued_at": row["issued_at"],
                            "trainee_name": row["trainee_name"],
                            "trainee_code": row["trainee_code"],
                            "department": row["department"],
                            "course_title": settings["course_title"],
                            "organization_name": settings["organization_name"],
                            "signer_name": settings["signer_name"],
                            "signer_title": settings["signer_title"],
                            "approved_active": progress["approved_active"],
                            "target_count": progress["target_count"],
                            "cert_thai_digits": settings["cert_thai_digits"],
                            "logo_url": settings["logo_url"],
                        }
                    )

                if path == "/api/admin/overview":
                    if not session or session["role"] != "admin":
                        return self._send_error_json("ต้องเข้าสู่ระบบในฐานะ Admin เท่านั้น", HTTPStatus.FORBIDDEN)
                    settings = get_public_settings(conn)

                    assignments = []
                    for a in conn.execute(
                        """
                        SELECT a.*,
                            (SELECT COUNT(*) FROM submissions s WHERE s.assignment_id = a.id) AS total_submissions,
                            (SELECT COUNT(*) FROM submissions s WHERE s.assignment_id = a.id AND s.status = 'approved') AS approved_submissions,
                            (SELECT COUNT(*) FROM submissions s WHERE s.assignment_id = a.id AND s.status = 'pending') AS pending_submissions
                        FROM assignments a
                        ORDER BY a.sort_order ASC, a.id ASC
                        """
                    ).fetchall():
                        item = dict(a)
                        item["is_required"] = bool(item["is_required"])
                        item["is_active"] = bool(item["is_active"])
                        assignments.append(item)

                    submissions = [
                        dict(s)
                        for s in conn.execute(
                            """
                            SELECT
                                s.*,
                                t.code AS trainee_code, t.name AS trainee_name, t.department AS trainee_department,
                                a.title AS assignment_title, a.is_required AS assignment_required, a.is_active AS assignment_active
                            FROM submissions s
                            JOIN trainees t ON t.id = s.trainee_id
                            JOIN assignments a ON a.id = s.assignment_id
                            ORDER BY
                                CASE s.status WHEN 'pending' THEN 0 WHEN 'revision' THEN 1 ELSE 2 END,
                                s.submitted_at DESC
                            """
                        ).fetchall()
                    ]

                    trainees = []
                    passed_count = 0
                    all_subs_by_trainee = {}
                    for s in submissions:
                        all_subs_by_trainee.setdefault(s["trainee_id"], {})[str(s["assignment_id"])] = {
                            "id": s["id"],
                            "status": s["status"],
                            "url": s["url"],
                            "submitted_at": s["submitted_at"],
                        }

                    for t in conn.execute("SELECT * FROM trainees ORDER BY code ASC, id ASC").fetchall():
                        td = dict(t)
                        prog = evaluate_trainee_progress(conn, t["id"])
                        if prog["passed"]:
                            passed_count += 1
                        td["progress"] = prog
                        td["submissions_by_assignment"] = all_subs_by_trainee.get(t["id"], {})
                        trainees.append(td)

                    stats = {
                        "total_assignments": len(assignments),
                        "active_assignments": sum(1 for a in assignments if a["is_active"]),
                        "total_trainees": len(trainees),
                        "passed_trainees": passed_count,
                        "total_submissions": len(submissions),
                        "pending_submissions": sum(1 for s in submissions if s["status"] == "pending"),
                        "approved_submissions": sum(1 for s in submissions if s["status"] == "approved"),
                        "revision_submissions": sum(1 for s in submissions if s["status"] == "revision"),
                    }

                    return self._send_json(
                        {
                            "settings": settings,
                            "stats": stats,
                            "assignments": assignments,
                            "submissions": submissions,
                            "trainees": trainees,
                        }
                    )

                if path == "/api/admin/export.csv":
                    if not session or session["role"] != "admin":
                        return self._send_error_json("ต้องเข้าสู่ระบบในฐานะ Admin เท่านั้น", HTTPStatus.FORBIDDEN)

                    assignments = conn.execute(
                        "SELECT id, title FROM assignments WHERE is_active = 1 ORDER BY sort_order ASC, id ASC"
                    ).fetchall()
                    trainees = conn.execute("SELECT * FROM trainees ORDER BY code ASC, id ASC").fetchall()
                    subs = conn.execute("SELECT trainee_id, assignment_id, status, url FROM submissions").fetchall()
                    sub_map = {(s["trainee_id"], s["assignment_id"]): s for s in subs}

                    status_th = {
                        "approved": "ยืนยันแล้ว",
                        "pending": "รอตรวจสอบ",
                        "revision": "ส่งกลับแก้ไข",
                    }

                    output = io.StringIO()
                    writer = csv.writer(output)
                    header = [
                        "รหัสผู้เข้าอบรม",
                        "ชื่อ-นามสกุล",
                        "หน่วยงาน/แผนก",
                        "งานที่ผ่านการยืนยัน",
                        "เกณฑ์ขั้นต่ำ",
                        "สถานะการผ่านอบรม",
                        "เลขที่ใบประกาศนียบัตร",
                    ] + [a["title"] for a in assignments]
                    writer.writerow(header)

                    for t in trainees:
                        prog = evaluate_trainee_progress(conn, t["id"])
                        row = [
                            t["code"],
                            t["name"],
                            t["department"],
                            prog["approved_active"],
                            prog["target_count"],
                            "ผ่านการอบรม" if prog["passed"] else "ยังไม่ครบเกณฑ์",
                            prog["certificate"]["cert_code"] if prog["certificate"] else "-",
                        ]
                        for a in assignments:
                            s = sub_map.get((t["id"], a["id"]))
                            if not s:
                                row.append("ยังไม่ส่ง")
                            else:
                                row.append(f"{status_th.get(s['status'], s['status'])} ({s['url']})")
                        writer.writerow(row)

                    csv_bytes = ("\ufeff" + output.getvalue()).encode("utf-8")
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", "text/csv; charset=utf-8")
                    self.send_header("Content-Disposition", 'attachment; filename="training-report.csv"')
                    self.send_header("Content-Length", str(len(csv_bytes)))
                    self.end_headers()
                    self.wfile.write(csv_bytes)
                    return

                m_asset = re.match(r"^/api/assets/(logo|signature|template)$", path)
                if m_asset:
                    kind = m_asset.group(1)
                    s = get_settings(conn)
                    filename = (s.get(f"{kind}_filename") or "").strip()
                    if not filename:
                        return self._send_error_json("ยังไม่ได้อัปโหลดรูปภาพนี้", HTTPStatus.NOT_FOUND)
                    file_path = os.path.normpath(os.path.join(db.UPLOADS_DIR, filename))
                    if not file_path.startswith(os.path.abspath(db.UPLOADS_DIR)) or not os.path.isfile(file_path):
                        return self._send_error_json("ไม่พบไฟล์รูปภาพ", HTTPStatus.NOT_FOUND)
                    ctype, _ = mimetypes.guess_type(file_path)
                    with open(file_path, "rb") as f:
                        raw = f.read()
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", ctype or "application/octet-stream")
                    self.send_header("Content-Length", str(len(raw)))
                    self.send_header("Cache-Control", "no-cache")
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                return self._send_error_json("ไม่พบ Endpoint ที่ร้องขอ", HTTPStatus.NOT_FOUND)
            finally:
                conn.close()

    # ---------- API POST ----------
    def _handle_api_post(self, path: str):
        body, err = self._read_json_body()
        if err:
            return self._send_error_json(err)

        with _db_lock:
            conn = get_conn()
            try:
                session = self._get_current_session(conn)

                if path == "/api/auth/trainee":
                    code = (body.get("code") or "").strip().upper()
                    name = (body.get("name") or "").strip()
                    department = (body.get("department") or "").strip()

                    if not code:
                        return self._send_error_json("กรุณากรอกรหัสผู้เข้าอบรม (เช่น TR-001)")
                    if len(code) > 40:
                        return self._send_error_json("รหัสผู้เข้าอบรมยาวเกินกำหนด")

                    existing = conn.execute(
                        "SELECT * FROM trainees WHERE UPPER(code) = UPPER(?)",
                        (code,),
                    ).fetchone()

                    if existing:
                        trainee_id = existing["id"]
                        final_name = name if name else existing["name"]
                        final_dept = department if department else existing["department"]
                        if final_name != existing["name"] or final_dept != existing["department"]:
                            conn.execute(
                                "UPDATE trainees SET name = ?, department = ? WHERE id = ?",
                                (final_name, final_dept, trainee_id),
                            )
                        trainee_data = {
                            "id": trainee_id,
                            "code": existing["code"],
                            "name": final_name,
                            "department": final_dept,
                        }
                    else:
                        if not name:
                            return self._send_error_json("ไม่พบรหัสนี้ในระบบ กรุณากรอกชื่อ-นามสกุลเพื่อลงทะเบียนเข้าอบรม")
                        cur = conn.execute(
                            "INSERT INTO trainees (code, name, department, created_at) VALUES (?, ?, ?, ?)",
                            (code, name, department, now_iso()),
                        )
                        trainee_id = cur.lastrowid
                        trainee_data = {
                            "id": trainee_id,
                            "code": code,
                            "name": name,
                            "department": department,
                        }

                    token = secrets.token_urlsafe(32)
                    conn.execute(
                        "INSERT INTO sessions (token, role, trainee_id, created_at) VALUES (?, 'trainee', ?, ?)",
                        (token, trainee_id, now_iso()),
                    )
                    conn.commit()
                    return self._send_json(
                        {"role": "trainee", "trainee": trainee_data},
                        cookies=[self._create_session_cookie(token)],
                    )

                if path == "/api/auth/admin":
                    password = (body.get("password") or "")
                    settings = get_settings(conn)
                    if not verify_password(password, settings.get("admin_password_hash", "")):
                        return self._send_error_json("รหัสผ่าน Admin ไม่ถูกต้อง", HTTPStatus.UNAUTHORIZED)
                    token = secrets.token_urlsafe(32)
                    conn.execute(
                        "INSERT INTO sessions (token, role, trainee_id, created_at) VALUES (?, 'admin', NULL, ?)",
                        (token, now_iso()),
                    )
                    conn.commit()
                    return self._send_json(
                        {"role": "admin"},
                        cookies=[self._create_session_cookie(token)],
                    )

                if path == "/api/auth/logout":
                    token = self._get_session_token()
                    if token:
                        conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
                        conn.commit()
                    return self._send_json({"ok": True}, cookies=[self._clear_session_cookie()])

                if path == "/api/submissions":
                    if not session or session["role"] != "trainee":
                        return self._send_error_json("กรุณาเข้าสู่ระบบในฐานะผู้เข้าอบรมก่อนส่งงาน", HTTPStatus.UNAUTHORIZED)

                    assignment_id = body.get("assignment_id")
                    if not isinstance(assignment_id, int):
                        try:
                            assignment_id = int(assignment_id)
                        except (TypeError, ValueError):
                            return self._send_error_json("รหัสงานไม่ถูกต้อง")

                    url, url_err = validate_and_normalize_url(body.get("url", ""))
                    if url_err:
                        return self._send_error_json(url_err)

                    note = (body.get("note") or "").strip()[:500]
                    assignment = conn.execute(
                        "SELECT id, is_active FROM assignments WHERE id = ?",
                        (assignment_id,),
                    ).fetchone()
                    if not assignment or not assignment["is_active"]:
                        return self._send_error_json("ไม่พบงานนี้หรือปิดรับส่งงานแล้ว", HTTPStatus.NOT_FOUND)

                    ts = now_iso()
                    trainee_id = session["trainee"]["id"]
                    existing = conn.execute(
                        "SELECT id FROM submissions WHERE assignment_id = ? AND trainee_id = ?",
                        (assignment_id, trainee_id),
                    ).fetchone()

                    if existing:
                        conn.execute(
                            """
                            UPDATE submissions
                            SET url = ?, note = ?, status = 'pending', submitted_at = ?, reviewed_at = '', reviewed_by = ''
                            WHERE id = ?
                            """,
                            (url, note, ts, existing["id"]),
                        )
                        sub_id = existing["id"]
                    else:
                        cur = conn.execute(
                            """
                            INSERT INTO submissions (assignment_id, trainee_id, url, note, status, submitted_at)
                            VALUES (?, ?, ?, ?, 'pending', ?)
                            """,
                            (assignment_id, trainee_id, url, note, ts),
                        )
                        sub_id = cur.lastrowid

                    conn.commit()
                    submission = dict(conn.execute("SELECT * FROM submissions WHERE id = ?", (sub_id,)).fetchone())
                    progress = evaluate_trainee_progress(conn, trainee_id)
                    return self._send_json({"submission": submission, "progress": progress})

                if path == "/api/admin/assignments":
                    if not session or session["role"] != "admin":
                        return self._send_error_json("ต้องเข้าสู่ระบบในฐานะ Admin เท่านั้น", HTTPStatus.FORBIDDEN)

                    title = (body.get("title") or "").strip()
                    description = (body.get("description") or "").strip()
                    guide_url, url_err = validate_and_normalize_url(body.get("guide_url", ""), allow_empty=True)
                    if not title:
                        return self._send_error_json("กรุณากรอกชื่องาน")
                    if url_err:
                        return self._send_error_json(f"ลิงก์คำแนะนำไม่ถูกต้อง: {url_err}")

                    due_date = (body.get("due_date") or "").strip()
                    is_required = 1 if body.get("is_required", True) else 0
                    is_active = 1 if body.get("is_active", True) else 0
                    max_order = conn.execute("SELECT COALESCE(MAX(sort_order), 0) FROM assignments").fetchone()[0]
                    ts = now_iso()
                    cur = conn.execute(
                        """
                        INSERT INTO assignments
                        (title, description, guide_url, due_date, is_required, is_active, sort_order, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (title, description, guide_url, due_date, is_required, is_active, max_order + 1, ts, ts),
                    )
                    conn.commit()
                    row = dict(conn.execute("SELECT * FROM assignments WHERE id = ?", (cur.lastrowid,)).fetchone())
                    row["is_required"] = bool(row["is_required"])
                    row["is_active"] = bool(row["is_active"])
                    return self._send_json({"assignment": row}, HTTPStatus.CREATED)

                m = re.match(r"^/api/admin/submissions/(\d+)/review$", path)
                if m:
                    if not session or session["role"] != "admin":
                        return self._send_error_json("ต้องเข้าสู่ระบบในฐานะ Admin เท่านั้น", HTTPStatus.FORBIDDEN)
                    sub_id = int(m.group(1))
                    status = (body.get("status") or "").strip()
                    feedback = (body.get("admin_feedback") or "").strip()[:800]
                    if status not in ("approved", "revision", "pending"):
                        return self._send_error_json("สถานะไม่ถูกต้อง")

                    sub = conn.execute("SELECT * FROM submissions WHERE id = ?", (sub_id,)).fetchone()
                    if not sub:
                        return self._send_error_json("ไม่พบรายการส่งงานนี้", HTTPStatus.NOT_FOUND)

                    reviewed_at = now_iso() if status in ("approved", "revision") else ""
                    reviewed_by = "Admin" if status in ("approved", "revision") else ""
                    conn.execute(
                        """
                        UPDATE submissions
                        SET status = ?, admin_feedback = ?, reviewed_at = ?, reviewed_by = ?
                        WHERE id = ?
                        """,
                        (status, feedback, reviewed_at, reviewed_by, sub_id),
                    )
                    conn.commit()

                    progress = evaluate_trainee_progress(conn, sub["trainee_id"])
                    updated = dict(conn.execute("SELECT * FROM submissions WHERE id = ?", (sub_id,)).fetchone())
                    return self._send_json({"submission": updated, "trainee_progress": progress})

                m_asset = re.match(r"^/api/admin/assets/(logo|signature|template)$", path)
                if m_asset:
                    if not session or session["role"] != "admin":
                        return self._send_error_json("ต้องเข้าสู่ระบบในฐานะ Admin เท่านั้น", HTTPStatus.FORBIDDEN)
                    kind = m_asset.group(1)
                    data_url = (body.get("data_url") or "").strip()
                    dm = re.match(r"^data:([^;]+);base64,(.+)$", data_url, re.DOTALL)
                    if not dm:
                        return self._send_error_json("รูปแบบไฟล์รูปภาพไม่ถูกต้อง กรุณาเลือกไฟล์ PNG, JPG, WebP หรือ SVG")
                    mime = dm.group(1).lower().strip()
                    if mime not in ALLOWED_IMAGE_MIMES:
                        return self._send_error_json("รองรับเฉพาะไฟล์รูปภาพ PNG, JPG, WebP หรือ SVG เท่านั้น")
                    try:
                        img_bytes = base64.b64decode(dm.group(2), validate=True)
                    except Exception:
                        return self._send_error_json("ไม่สามารถถอดรหัสไฟล์รูปภาพได้")
                    max_bytes = MAX_TEMPLATE_BYTES if kind == "template" else MAX_IMAGE_BYTES
                    max_mb = 10 if kind == "template" else 4
                    if len(img_bytes) == 0 or len(img_bytes) > max_bytes:
                        return self._send_error_json(f"ขนาดไฟล์รูปภาพต้องไม่เกิน {max_mb} MB")

                    os.makedirs(db.UPLOADS_DIR, exist_ok=True)
                    # Clean up any previous file for this kind
                    prev = (get_settings(conn).get(f"{kind}_filename") or "").strip()
                    if prev:
                        prev_path = os.path.join(db.UPLOADS_DIR, prev)
                        if os.path.isfile(prev_path):
                            try:
                                os.remove(prev_path)
                            except OSError:
                                pass

                    ext = ALLOWED_IMAGE_MIMES[mime]
                    filename = f"{kind}{ext}"
                    out_path = os.path.join(db.UPLOADS_DIR, filename)
                    with open(out_path, "wb") as f:
                        f.write(img_bytes)

                    ver = str(int(get_settings(conn).get("asset_version", "1") or 1) + 1)
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (f"{kind}_filename", filename),
                    )
                    if kind == "template":
                        conn.execute(
                            "INSERT INTO settings (key, value) VALUES ('cert_mode', 'template') ON CONFLICT(key) DO UPDATE SET value = 'template'"
                        )
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES ('asset_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (ver,),
                    )
                    conn.commit()
                    return self._send_json({"settings": get_public_settings(conn)})

                if path == "/api/admin/certificates/renumber":
                    if not session or session["role"] != "admin":
                        return self._send_error_json("ต้องเข้าสู่ระบบในฐานะ Admin เท่านั้น", HTTPStatus.FORBIDDEN)
                    count = renumber_passed_certificates(conn)
                    return self._send_json({"renumbered": count, "settings": get_public_settings(conn)})

                if path == "/api/admin/trainees":
                    if not session or session["role"] != "admin":
                        return self._send_error_json("ต้องเข้าสู่ระบบในฐานะ Admin เท่านั้น", HTTPStatus.FORBIDDEN)
                    name = (body.get("name") or "").strip()
                    department = (body.get("department") or "").strip()
                    code = (body.get("code") or "").strip().upper()
                    if not name:
                        return self._send_error_json("กรุณากรอกชื่อ-นามสกุลผู้เข้าอบรม")
                    if not code:
                        code = generate_next_trainee_code(conn)
                    if len(code) > 40:
                        return self._send_error_json("รหัสผู้เข้าอบรมยาวเกินกำหนด (สูงสุด 40 ตัวอักษร)")
                    dup = conn.execute("SELECT id FROM trainees WHERE UPPER(code) = UPPER(?)", (code,)).fetchone()
                    if dup:
                        return self._send_error_json(f"รหัสผู้เข้าอบรม '{code}' มีอยู่ในระบบแล้ว")
                    cur = conn.execute(
                        "INSERT INTO trainees (code, name, department, created_at) VALUES (?, ?, ?, ?)",
                        (code, name, department, now_iso()),
                    )
                    conn.commit()
                    row = dict(conn.execute("SELECT * FROM trainees WHERE id = ?", (cur.lastrowid,)).fetchone())
                    return self._send_json({"trainee": row}, HTTPStatus.CREATED)

                if path == "/api/admin/trainees/import":
                    if not session or session["role"] != "admin":
                        return self._send_error_json("ต้องเข้าสู่ระบบในฐานะ Admin เท่านั้น", HTTPStatus.FORBIDDEN)
                    raw_text = (body.get("text") or "").strip()
                    if not raw_text:
                        return self._send_error_json("กรุณาวางรายชื่อผู้เข้าอบรม หรือเลือกไฟล์ CSV ก่อนนำเข้า")

                    # Strip BOM if present
                    raw_text = raw_text.lstrip("\ufeff")
                    lines = [ln for ln in raw_text.splitlines() if ln.strip()]
                    if not lines:
                        return self._send_error_json("ไม่พบข้อมูลรายชื่อในข้อความที่ระบุ")

                    added = 0
                    updated = 0
                    skipped = 0
                    ts = now_iso()

                    header_keywords = {"รหัส", "รหัสผู้เข้าอบรม", "code", "id", "ชื่อ", "ชื่อ-นามสกุล", "name", "ลำดับ", "no"}

                    for idx, line in enumerate(lines):
                        if "\t" in line:
                            cols = [c.strip() for c in line.split("\t")]
                        else:
                            try:
                                cols = [c.strip() for c in next(csv.reader([line]))]
                            except Exception:
                                cols = [c.strip() for c in line.split(",")]

                        # Remove trailing empty cells
                        while cols and cols[-1] == "":
                            cols.pop()
                        if not cols:
                            continue

                        # Skip header row automatically
                        if idx == 0 and cols[0].lower() in header_keywords:
                            continue

                        code = ""
                        name = ""
                        department = ""

                        if len(cols) == 1:
                            name = cols[0]
                        elif len(cols) == 2:
                            if looks_like_trainee_code(cols[0]):
                                code, name = cols[0].upper(), cols[1]
                            else:
                                name, department = cols[0], cols[1]
                        else:
                            if looks_like_trainee_code(cols[0]) or cols[0] == "":
                                code, name, department = cols[0].upper(), cols[1], cols[2]
                            else:
                                # Fallback if first col is numeric sequence like "1", "2", "3"
                                name, department = cols[1], cols[2]

                        if not name:
                            skipped += 1
                            continue

                        if not code:
                            code = generate_next_trainee_code(conn)

                        existing = conn.execute(
                            "SELECT id FROM trainees WHERE UPPER(code) = UPPER(?)",
                            (code,),
                        ).fetchone()
                        if existing:
                            conn.execute(
                                "UPDATE trainees SET name = ?, department = ? WHERE id = ?",
                                (name, department, existing["id"]),
                            )
                            updated += 1
                        else:
                            conn.execute(
                                "INSERT INTO trainees (code, name, department, created_at) VALUES (?, ?, ?, ?)",
                                (code, name, department, ts),
                            )
                            added += 1

                    conn.commit()
                    return self._send_json({"added": added, "updated": updated, "skipped": skipped})

                return self._send_error_json("ไม่พบ Endpoint ที่ร้องขอ", HTTPStatus.NOT_FOUND)
            finally:
                conn.close()

    # ---------- API PUT ----------
    def _handle_api_put(self, path: str):
        body, err = self._read_json_body()
        if err:
            return self._send_error_json(err)

        with _db_lock:
            conn = get_conn()
            try:
                session = self._get_current_session(conn)
                if not session or session["role"] != "admin":
                    return self._send_error_json("ต้องเข้าสู่ระบบในฐานะ Admin เท่านั้น", HTTPStatus.FORBIDDEN)

                m = re.match(r"^/api/admin/assignments/(\d+)$", path)
                if m:
                    aid = int(m.group(1))
                    existing = conn.execute("SELECT * FROM assignments WHERE id = ?", (aid,)).fetchone()
                    if not existing:
                        return self._send_error_json("ไม่พบงานที่ต้องการแก้ไข", HTTPStatus.NOT_FOUND)

                    title = (body.get("title") or "").strip()
                    if not title:
                        return self._send_error_json("กรุณากรอกชื่องาน")
                    description = (body.get("description") or "").strip()
                    guide_url, url_err = validate_and_normalize_url(body.get("guide_url", ""), allow_empty=True)
                    if url_err:
                        return self._send_error_json(f"ลิงก์คำแนะนำไม่ถูกต้อง: {url_err}")

                    due_date = (body.get("due_date") or "").strip()
                    is_required = 1 if body.get("is_required", bool(existing["is_required"])) else 0
                    is_active = 1 if body.get("is_active", bool(existing["is_active"])) else 0

                    conn.execute(
                        """
                        UPDATE assignments
                        SET title = ?, description = ?, guide_url = ?, due_date = ?, is_required = ?, is_active = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (title, description, guide_url, due_date, is_required, is_active, now_iso(), aid),
                    )
                    conn.commit()
                    row = dict(conn.execute("SELECT * FROM assignments WHERE id = ?", (aid,)).fetchone())
                    row["is_required"] = bool(row["is_required"])
                    row["is_active"] = bool(row["is_active"])
                    return self._send_json({"assignment": row})

                if path == "/api/admin/settings":
                    mode = (body.get("criteria_mode") or "all_active").strip()
                    if mode not in ("all_active", "min_count", "min_percent"):
                        return self._send_error_json("รูปแบบเกณฑ์ไม่ถูกต้อง")
                    try:
                        val = int(body.get("criteria_value", 1))
                    except (TypeError, ValueError):
                        return self._send_error_json("ค่าเกณฑ์ต้องเป็นตัวเลขจำนวนเต็ม")
                    if val < 1 or (mode == "min_percent" and val > 100):
                        return self._send_error_json("ค่าเกณฑ์ไม่อยู่ในช่วงที่ถูกต้อง")

                    try:
                        cert_next_num = max(1, int(body.get("cert_next_number", 1)))
                        cert_pad_digits = min(8, max(1, int(body.get("cert_pad_digits", 3))))
                    except (TypeError, ValueError):
                        return self._send_error_json("เลขเริ่มต้นและจำนวนหลักของเลขที่ใบประกาศฯ ต้องเป็นตัวเลขจำนวนเต็ม")

                    cert_mode = (body.get("cert_mode") or "").strip()
                    if cert_mode not in ("standard", "template"):
                        cert_mode = get_settings(conn).get("cert_mode", "standard")

                    updates = {
                        "course_title": (body.get("course_title") or "").strip() or "หลักสูตรการอบรม",
                        "organization_name": (body.get("organization_name") or "").strip(),
                        "signer_name": (body.get("signer_name") or "").strip(),
                        "signer_title": (body.get("signer_title") or "").strip(),
                        "criteria_mode": mode,
                        "criteria_value": str(val),
                        "criteria_require_mandatory": "1" if body.get("criteria_require_mandatory", True) else "0",
                        "allow_peer_view_pending": "1" if body.get("allow_peer_view_pending", True) else "0",
                        "cert_prefix": str(body.get("cert_prefix", "") or "")[:40],
                        "cert_suffix": str(body.get("cert_suffix", "") or "")[:40],
                        "cert_next_number": str(cert_next_num),
                        "cert_pad_digits": str(cert_pad_digits),
                        "cert_thai_digits": "1" if body.get("cert_thai_digits", False) else "0",
                        "cert_show_qr": "1" if body.get("cert_show_qr", True) else "0",
                        "cert_mode": cert_mode,
                    }

                    if "cert_template_config" in body:
                        clean_tpl_cfg = sanitize_template_config(body.get("cert_template_config"))
                        updates["cert_template_config"] = json.dumps(clean_tpl_cfg, ensure_ascii=False)

                    new_pw = (body.get("new_password") or "").strip()
                    if new_pw:
                        if len(new_pw) < 4:
                            return self._send_error_json("รหัสผ่าน Admin ใหม่ต้องมีอย่างน้อย 4 ตัวอักษร")
                        updates["admin_password_hash"] = hash_password(new_pw)

                    for k, v in updates.items():
                        conn.execute(
                            "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                            (k, v),
                        )
                    conn.commit()

                    # Re-evaluate all trainees so newly qualifying trainees receive certificates immediately
                    for t in conn.execute("SELECT id FROM trainees").fetchall():
                        evaluate_trainee_progress(conn, t["id"])

                    return self._send_json({"settings": get_public_settings(conn)})

                m_trainee = re.match(r"^/api/admin/trainees/(\d+)$", path)
                if m_trainee:
                    tid = int(m_trainee.group(1))
                    existing = conn.execute("SELECT * FROM trainees WHERE id = ?", (tid,)).fetchone()
                    if not existing:
                        return self._send_error_json("ไม่พบข้อมูลผู้เข้าอบรมนี้", HTTPStatus.NOT_FOUND)
                    code = (body.get("code") or "").strip().upper() or existing["code"]
                    name = (body.get("name") or "").strip()
                    department = (body.get("department") or "").strip()
                    if not name:
                        return self._send_error_json("กรุณากรอกชื่อ-นามสกุลผู้เข้าอบรม")
                    dup = conn.execute(
                        "SELECT id FROM trainees WHERE UPPER(code) = UPPER(?) AND id != ?",
                        (code, tid),
                    ).fetchone()
                    if dup:
                        return self._send_error_json(f"รหัสผู้เข้าอบรม '{code}' ถูกใช้งานแล้ว")
                    conn.execute(
                        "UPDATE trainees SET code = ?, name = ?, department = ? WHERE id = ?",
                        (code, name, department, tid),
                    )
                    conn.commit()
                    row = dict(conn.execute("SELECT * FROM trainees WHERE id = ?", (tid,)).fetchone())
                    return self._send_json({"trainee": row})

                m_cert = re.match(r"^/api/admin/trainees/(\d+)/certificate$", path)
                if m_cert:
                    tid = int(m_cert.group(1))
                    trainee = conn.execute("SELECT id FROM trainees WHERE id = ?", (tid,)).fetchone()
                    if not trainee:
                        return self._send_error_json("ไม่พบข้อมูลผู้เข้าอบรมนี้", HTTPStatus.NOT_FOUND)
                    cert_code = (body.get("cert_code") or "").strip()
                    issued_at = (body.get("issued_at") or "").strip() or None
                    cert_row, cerr = set_trainee_certificate(conn, tid, cert_code, issued_at)
                    if cerr:
                        return self._send_error_json(cerr)
                    return self._send_json({"certificate": cert_row})

                return self._send_error_json("ไม่พบ Endpoint ที่ร้องขอ", HTTPStatus.NOT_FOUND)
            finally:
                conn.close()

    # ---------- API DELETE ----------
    def _handle_api_delete(self, path: str):
        with _db_lock:
            conn = get_conn()
            try:
                session = self._get_current_session(conn)
                if not session or session["role"] != "admin":
                    return self._send_error_json("ต้องเข้าสู่ระบบในฐานะ Admin เท่านั้น", HTTPStatus.FORBIDDEN)

                m = re.match(r"^/api/admin/assignments/(\d+)$", path)
                if m:
                    aid = int(m.group(1))
                    cur = conn.execute("DELETE FROM assignments WHERE id = ?", (aid,))
                    conn.commit()
                    if cur.rowcount == 0:
                        return self._send_error_json("ไม่พบงานที่ต้องการลบ", HTTPStatus.NOT_FOUND)
                    return self._send_json({"deleted": True})

                m = re.match(r"^/api/admin/trainees/(\d+)$", path)
                if m:
                    tid = int(m.group(1))
                    cur = conn.execute("DELETE FROM trainees WHERE id = ?", (tid,))
                    conn.commit()
                    if cur.rowcount == 0:
                        return self._send_error_json("ไม่พบผู้เข้าอบรมที่ต้องการลบ", HTTPStatus.NOT_FOUND)
                    return self._send_json({"deleted": True})

                m_asset = re.match(r"^/api/admin/assets/(logo|signature|template)$", path)
                if m_asset:
                    kind = m_asset.group(1)
                    s = get_settings(conn)
                    prev = (s.get(f"{kind}_filename") or "").strip()
                    if prev:
                        prev_path = os.path.join(db.UPLOADS_DIR, prev)
                        if os.path.isfile(prev_path):
                            try:
                                os.remove(prev_path)
                            except OSError:
                                pass
                    ver = str(int(s.get("asset_version", "1") or 1) + 1)
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES (?, '') ON CONFLICT(key) DO UPDATE SET value = ''",
                        (f"{kind}_filename",),
                    )
                    if kind == "template":
                        conn.execute(
                            "INSERT INTO settings (key, value) VALUES ('cert_mode', 'standard') ON CONFLICT(key) DO UPDATE SET value = 'standard'"
                        )
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES ('asset_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (ver,),
                    )
                    conn.commit()
                    return self._send_json({"settings": get_public_settings(conn)})

                return self._send_error_json("ไม่พบ Endpoint ที่ร้องขอ", HTTPStatus.NOT_FOUND)
            finally:
                conn.close()


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


def main():
    init_db()
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "8080"))
    httpd = ReusableThreadingHTTPServer((host, port), TrainingHandler)
    lan_ip = get_lan_ip()
    print("=" * 60)
    print("  ระบบส่งงานและติดตามผลการอบรม (Training Reports Portal)")
    print(f"  Local:    http://localhost:{port}")
    print(f"  Network:  http://{lan_ip}:{port}")
    print(f"  Data Dir: {db.DB_DIR}")
    print("  Admin default password: admin1234 (เปลี่ยนได้ในหน้าตั้งค่า หรือตั้งค่า env ADMIN_PASSWORD)")
    print("=" * 60)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server...")
        httpd.server_close()


if __name__ == "__main__":
    main()
