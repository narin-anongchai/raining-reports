import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
from datetime import datetime, timezone

_THAI_TRANS = str.maketrans("0123456789", "๐๑๒๓๔๕๖๗๘๙")
_ARABIC_TRANS = str.maketrans("๐๑๒๓๔๕๖๗๘๙", "0123456789")


def to_thai_digits(text: str) -> str:
    return str(text or "").translate(_THAI_TRANS)


def to_arabic_digits(text: str) -> str:
    return str(text or "").translate(_ARABIC_TRANS)


_DEFAULT_DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
DB_DIR = os.path.abspath(os.environ.get("DATA_DIR", "").strip() or _DEFAULT_DATA_DIR)
DB_PATH = os.path.join(DB_DIR, "training.db")
UPLOADS_DIR = os.path.join(DB_DIR, "uploads")

DEFAULT_TEMPLATE_CONFIG = {
    "font_family": "Sarabun",
    "name": {
        "enabled": True,
        "x": 50.0,
        "y": 46.0,
        "size": 4.2,
        "color": "#1e3a8a",
        "bold": True,
        "align": "center",
    },
    "cert_code": {
        "enabled": True,
        "x": 82.0,
        "y": 14.0,
        "size": 1.65,
        "color": "#334155",
        "bold": False,
        "align": "center",
        "label_prefix": "เลขที่ ",
    },
    "qr": {
        "enabled": True,
        "x": 91.0,
        "y": 87.0,
        "size": 9.5,
        "show_caption": True,
        "caption": "สแกนตรวจสอบ",
    },
}

_db_lock = threading.RLock()


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def hash_password(password: str, salt: str = None) -> str:
    if salt is None:
        salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return f"{salt}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        salt, hex_dk = stored_hash.split("$", 1)
    except ValueError:
        return False
    expected = hash_password(password, salt)
    return secrets.compare_digest(expected, stored_hash)


def get_conn() -> sqlite3.Connection:
    os.makedirs(DB_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db() -> None:
    with _db_lock:
        conn = get_conn()
        try:
            cur = conn.cursor()
            cur.executescript(
                """
                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS trainees (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    code TEXT NOT NULL UNIQUE COLLATE NOCASE,
                    name TEXT NOT NULL,
                    department TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS assignments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    guide_url TEXT NOT NULL DEFAULT '',
                    due_date TEXT NOT NULL DEFAULT '',
                    is_required INTEGER NOT NULL DEFAULT 1,
                    is_active INTEGER NOT NULL DEFAULT 1,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS submissions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    assignment_id INTEGER NOT NULL,
                    trainee_id INTEGER NOT NULL,
                    url TEXT NOT NULL,
                    note TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | revision
                    admin_feedback TEXT NOT NULL DEFAULT '',
                    submitted_at TEXT NOT NULL,
                    reviewed_at TEXT NOT NULL DEFAULT '',
                    reviewed_by TEXT NOT NULL DEFAULT '',
                    UNIQUE(assignment_id, trainee_id),
                    FOREIGN KEY (assignment_id) REFERENCES assignments(id) ON DELETE CASCADE,
                    FOREIGN KEY (trainee_id) REFERENCES trainees(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS certificates (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    trainee_id INTEGER NOT NULL UNIQUE,
                    cert_code TEXT NOT NULL UNIQUE,
                    issued_at TEXT NOT NULL,
                    FOREIGN KEY (trainee_id) REFERENCES trainees(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS sessions (
                    token TEXT PRIMARY KEY,
                    role TEXT NOT NULL, -- trainee | admin
                    trainee_id INTEGER,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (trainee_id) REFERENCES trainees(id) ON DELETE CASCADE
                );
                """
            )

            default_admin_pw = os.environ.get("ADMIN_PASSWORD", "admin1234")
            default_settings = {
                "admin_password_hash": hash_password(default_admin_pw),
                "session_secret": secrets.token_hex(32),
                "course_title": "โครงการอบรมเชิงปฏิบัติการพัฒนาทักษะดิจิทัลและนวัตกรรม",
                "organization_name": "ศูนย์พัฒนาทักษะและนวัตกรรมดิจิทัล",
                "signer_name": "ดร. สมชาย วิทยาการ",
                "signer_title": "ผู้อำนวยการหลักสูตรการอบรม",
                "criteria_mode": "min_count",  # all_active | min_count | min_percent
                "criteria_value": "3",
                "criteria_require_mandatory": "1",
                "allow_peer_view_pending": "1",
                "cert_prefix": "CERT-2569-",
                "cert_suffix": "",
                "cert_next_number": "1",
                "cert_pad_digits": "3",
                "cert_thai_digits": "0",
                "cert_show_qr": "1",
                "logo_filename": "",
                "signature_filename": "",
                "template_filename": "",
                "cert_mode": "standard",  # standard | template
                "cert_template_config": json.dumps(DEFAULT_TEMPLATE_CONFIG, ensure_ascii=False),
                "asset_version": "1",
            }
            for k, v in default_settings.items():
                cur.execute(
                    "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
                    (k, v),
                )

            # Seed sample data only if no assignments exist yet
            count = cur.execute("SELECT COUNT(*) FROM assignments").fetchone()[0]
            if count == 0:
                ts = now_iso()
                sample_assignments = [
                    (
                        "Workshop 1: วิเคราะห์โจทย์และออกแบบ User Persona",
                        "จัดทำเอกสารวิเคราะห์กลุ่มเป้าหมาย (User Persona) และ Customer Journey Map พร้อมแชร์ลิงก์ Google Docs, Canva หรือ Figma ที่เปิดสิทธิ์ให้ทุกคนดูได้",
                        "https://www.canva.com/",
                        "2026-12-10",
                        1,
                        1,
                        1,
                        ts,
                        ts,
                    ),
                    (
                        "Workshop 2: ออกแบบ Wireframe หน้าจอระบบ",
                        "สร้าง Wireframe ต้นแบบอย่างน้อย 3 หน้าจอ (หน้าหลัก, หน้ากรอกข้อมูล, หน้าสรุปผล) แล้วส่งลิงก์ Figma / Miro / Canva",
                        "https://www.figma.com/",
                        "2026-12-12",
                        1,
                        1,
                        2,
                        ts,
                        ts,
                    ),
                    (
                        "Workshop 3: พัฒนา Prototype หรือสื่อนำเสนอแนวคิด",
                        "ส่งลิงก์ต้นแบบผลงานที่ทดลองคลิกใช้งานได้จริง หรือสไลด์นำเสนอแนวทางการนำไปใช้ในหน่วยงาน",
                        "",
                        "2026-12-15",
                        1,
                        1,
                        3,
                        ts,
                        ts,
                    ),
                    (
                        "Workshop 4 (เสริม): สรุปบทเรียนและแผนการประยุกต์ใช้",
                        "เขียนบทความสรุปสิ่งที่ได้เรียนรู้จากการอบรมและแผนการนำไปใช้งานจริง (งานเสริมเพื่อสะสมผลงานเพิ่มเติม)",
                        "",
                        "2026-12-18",
                        0,
                        1,
                        4,
                        ts,
                        ts,
                    ),
                ]
                cur.executemany(
                    """
                    INSERT INTO assignments
                    (title, description, guide_url, due_date, is_required, is_active, sort_order, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    sample_assignments,
                )

                # Seed sample trainees & peer submissions so the gallery feels alive immediately
                sample_trainees = [
                    ("TR-001", "กมลวรรณ ใจดี", "ฝ่ายพัฒนาดิจิทัล", ts),
                    ("TR-002", "ธนพล ศรีสุข", "ฝ่ายวางแผนและกลยุทธ์", ts),
                    ("TR-003", "ณัฐธิดา รุ่งเรือง", "ฝ่ายบริหารบุคคล", ts),
                ]
                cur.executemany(
                    "INSERT OR IGNORE INTO trainees (code, name, department, created_at) VALUES (?, ?, ?, ?)",
                    sample_trainees,
                )

                trainees_map = {
                    row["code"]: row["id"]
                    for row in cur.execute("SELECT id, code FROM trainees").fetchall()
                }
                assignment_ids = [
                    row["id"]
                    for row in cur.execute("SELECT id FROM assignments ORDER BY sort_order ASC, id ASC").fetchall()
                ]

                if len(assignment_ids) >= 3 and "TR-001" in trainees_map and "TR-002" in trainees_map:
                    sample_submissions = [
                        (
                            assignment_ids[0],
                            trainees_map["TR-001"],
                            "https://example.com/demo/kamonwan-persona",
                            "จัดทำ Persona 2 กลุ่มหลักพร้อมตาราง Pain Points ครบถ้วนครับ/ค่ะ",
                            "approved",
                            "วิเคราะห์กลุ่มเป้าหมายได้ชัดเจนมาก เชื่อมโยง Pain Point ได้ดี",
                            ts,
                            ts,
                            "Admin",
                        ),
                        (
                            assignment_ids[1],
                            trainees_map["TR-001"],
                            "https://example.com/demo/kamonwan-wireframe",
                            "ออกแบบ 4 หน้าจอใน Figma พร้อม Flow การกดปุ่ม",
                            "approved",
                            "โครงสร้างหน้าจออ่านง่าย ใช้งานสะดวก",
                            ts,
                            ts,
                            "Admin",
                        ),
                        (
                            assignment_ids[2],
                            trainees_map["TR-001"],
                            "https://example.com/demo/kamonwan-prototype",
                            "ต้นแบบระบบลงทะเบียนและติดตามงานพร้อมใช้งาน",
                            "approved",
                            "ยอดเยี่ยม ครบถ้วนตามโจทย์ทุกข้อ",
                            ts,
                            ts,
                            "Admin",
                        ),
                        (
                            assignment_ids[0],
                            trainees_map["TR-002"],
                            "https://example.com/demo/thanapol-persona",
                            "สรุปผลสัมภาษณ์ผู้ใช้งานจริงและแผนผัง Journey",
                            "approved",
                            "ข้อมูลจากผู้ใช้งานจริงดีมากครับ",
                            ts,
                            ts,
                            "Admin",
                        ),
                        (
                            assignment_ids[1],
                            trainees_map["TR-002"],
                            "https://example.com/demo/thanapol-wireframe",
                            "ส่งลิงก์ Wireframe เวอร์ชันแรก รบกวนอาจารย์ช่วยตรวจครับ",
                            "pending",
                            "",
                            ts,
                            "",
                            "",
                        ),
                        (
                            assignment_ids[0],
                            trainees_map["TR-003"],
                            "https://example.com/demo/natthida-persona",
                            "แนบไฟล์สรุป Persona เบื้องต้นค่ะ",
                            "revision",
                            "รบกวนเพิ่มเติมส่วน Journey Map ให้ครบ 4 ขั้นตอนแล้วส่งลิงก์เดิม/ใหม่เข้ามาอีกครั้งครับ",
                            ts,
                            ts,
                            "Admin",
                        ),
                    ]
                    cur.executemany(
                        """
                        INSERT OR IGNORE INTO submissions
                        (assignment_id, trainee_id, url, note, status, admin_feedback, submitted_at, reviewed_at, reviewed_by)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        sample_submissions,
                    )

                    # Pre-issue certificate for TR-001 who already passed all 3 mandatory tasks
                    cur.execute(
                        "INSERT OR IGNORE INTO certificates (trainee_id, cert_code, issued_at) VALUES (?, ?, ?)",
                        (trainees_map["TR-001"], "CERT-2026-TR001", ts),
                    )

            conn.commit()
        finally:
            conn.close()


def get_settings(conn: sqlite3.Connection) -> dict:
    rows = conn.execute("SELECT key, value FROM settings").fetchall()
    return {r["key"]: r["value"] for r in rows}


def sanitize_template_config(raw) -> dict:
    cfg = json.loads(json.dumps(DEFAULT_TEMPLATE_CONFIG))
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except Exception:
            raw = {}
    if not isinstance(raw, dict):
        return cfg

    allowed_fonts = ("Sarabun", "IBM Plex Sans Thai", "Noto Serif Thai")
    if raw.get("font_family") in allowed_fonts:
        cfg["font_family"] = raw["font_family"]

    for field in ("name", "cert_code"):
        src = raw.get(field)
        if not isinstance(src, dict):
            continue
        dst = cfg[field]
        if "enabled" in src:
            dst["enabled"] = bool(src["enabled"])
        for coord in ("x", "y"):
            try:
                dst[coord] = round(min(100.0, max(0.0, float(src.get(coord, dst[coord])))), 2)
            except (TypeError, ValueError):
                pass
        try:
            dst["size"] = round(min(12.0, max(0.6, float(src.get("size", dst["size"])))), 2)
        except (TypeError, ValueError):
            pass
        color = str(src.get("color", dst["color"])).strip()
        if len(color) in (4, 7) and color.startswith("#"):
            dst["color"] = color
        if "bold" in src:
            dst["bold"] = bool(src["bold"])
        if src.get("align") in ("left", "center", "right"):
            dst["align"] = src["align"]
        if field == "cert_code" and "label_prefix" in src:
            dst["label_prefix"] = str(src.get("label_prefix") or "")[:30]

    qr_src = raw.get("qr")
    if isinstance(qr_src, dict):
        qr_dst = cfg["qr"]
        if "enabled" in qr_src:
            qr_dst["enabled"] = bool(qr_src["enabled"])
        for coord in ("x", "y"):
            try:
                qr_dst[coord] = round(min(100.0, max(0.0, float(qr_src.get(coord, qr_dst[coord])))), 2)
            except (TypeError, ValueError):
                pass
        try:
            qr_dst["size"] = round(min(24.0, max(4.0, float(qr_src.get("size", qr_dst["size"])))), 2)
        except (TypeError, ValueError):
            pass
        if "show_caption" in qr_src:
            qr_dst["show_caption"] = bool(qr_src["show_caption"])
        if "caption" in qr_src:
            qr_dst["caption"] = str(qr_src.get("caption") or "")[:30]
    return cfg


def make_verify_token(conn: sqlite3.Connection, cert_id: int) -> str:
    secret = get_settings(conn).get("session_secret", "training-verify-key")
    sig = hmac.new(secret.encode("utf-8"), f"cert:{cert_id}".encode("utf-8"), hashlib.sha256).hexdigest()[:8]
    return f"{cert_id}-{sig}"


def parse_and_verify_token(conn: sqlite3.Connection, token: str):
    raw = (token or "").strip()
    if "-" not in raw:
        return None
    part_id, part_sig = raw.split("-", 1)
    if not part_id.isdigit():
        return None
    cert_id = int(part_id)
    expected = make_verify_token(conn, cert_id)
    if secrets.compare_digest(raw.lower(), expected.lower()):
        return cert_id
    return None


def get_public_settings(conn: sqlite3.Connection) -> dict:
    s = get_settings(conn)
    asset_ver = s.get("asset_version", "1")
    logo_fn = s.get("logo_filename", "").strip()
    sig_fn = s.get("signature_filename", "").strip()
    tpl_fn = s.get("template_filename", "").strip()
    has_logo = bool(logo_fn and os.path.isfile(os.path.join(UPLOADS_DIR, logo_fn)))
    has_sig = bool(sig_fn and os.path.isfile(os.path.join(UPLOADS_DIR, sig_fn)))
    has_tpl = bool(tpl_fn and os.path.isfile(os.path.join(UPLOADS_DIR, tpl_fn)))
    cert_mode = s.get("cert_mode", "standard")
    if cert_mode not in ("standard", "template"):
        cert_mode = "standard"
    return {
        "course_title": s.get("course_title", ""),
        "organization_name": s.get("organization_name", ""),
        "signer_name": s.get("signer_name", ""),
        "signer_title": s.get("signer_title", ""),
        "criteria_mode": s.get("criteria_mode", "all_active"),
        "criteria_value": int(s.get("criteria_value", "1") or 1),
        "criteria_require_mandatory": s.get("criteria_require_mandatory", "1") == "1",
        "allow_peer_view_pending": s.get("allow_peer_view_pending", "1") == "1",
        "cert_prefix": s.get("cert_prefix", "CERT-2569-"),
        "cert_suffix": s.get("cert_suffix", ""),
        "cert_next_number": max(1, int(s.get("cert_next_number", "1") or 1)),
        "cert_pad_digits": min(8, max(1, int(s.get("cert_pad_digits", "3") or 3))),
        "cert_thai_digits": s.get("cert_thai_digits", "0") == "1",
        "cert_show_qr": s.get("cert_show_qr", "1") == "1",
        "logo_url": f"/api/assets/logo?v={asset_ver}" if has_logo else "",
        "signature_url": f"/api/assets/signature?v={asset_ver}" if has_sig else "",
        "template_url": f"/api/assets/template?v={asset_ver}" if has_tpl else "",
        "cert_mode": cert_mode,
        "cert_template_config": sanitize_template_config(s.get("cert_template_config", "")),
    }


def generate_next_cert_code(conn: sqlite3.Connection) -> str:
    s = get_settings(conn)
    prefix = s.get("cert_prefix", "CERT-2569-")
    suffix = s.get("cert_suffix", "")
    num = max(1, int(s.get("cert_next_number", "1") or 1))
    pad = min(8, max(1, int(s.get("cert_pad_digits", "3") or 3)))
    use_thai = s.get("cert_thai_digits", "0") == "1"

    existing_norm = {
        to_arabic_digits(r["cert_code"]).upper()
        for r in conn.execute("SELECT cert_code FROM certificates").fetchall()
    }

    while True:
        raw_cand = f"{prefix}{str(num).zfill(pad)}{suffix}"
        candidate = to_thai_digits(raw_cand) if use_thai else raw_cand
        if to_arabic_digits(candidate).upper() not in existing_norm:
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('cert_next_number', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (str(num + 1),),
            )
            return candidate
        num += 1


def set_trainee_certificate(conn: sqlite3.Connection, trainee_id: int, cert_code: str, issued_at: str = None):
    code = (cert_code or "").strip()
    if not code:
        return None, "กรุณาระบุเลขที่ใบประกาศนียบัตร"
    if len(code) > 80:
        return None, "เลขที่ใบประกาศนียบัตรยาวเกินกำหนด (สูงสุด 80 ตัวอักษร)"

    dup = conn.execute(
        "SELECT trainee_id FROM certificates WHERE UPPER(cert_code) = UPPER(?) AND trainee_id != ?",
        (code, trainee_id),
    ).fetchone()
    if dup:
        return None, f"เลขที่ใบประกาศนียบัตร '{code}' ถูกใช้งานโดยผู้เข้าอบรมท่านอื่นแล้ว"

    existing = conn.execute(
        "SELECT id, issued_at FROM certificates WHERE trainee_id = ?",
        (trainee_id,),
    ).fetchone()
    final_issued = (issued_at or "").strip() or (existing["issued_at"] if existing else now_iso())

    if existing:
        conn.execute(
            "UPDATE certificates SET cert_code = ?, issued_at = ? WHERE trainee_id = ?",
            (code, final_issued, trainee_id),
        )
    else:
        conn.execute(
            "INSERT INTO certificates (trainee_id, cert_code, issued_at) VALUES (?, ?, ?)",
            (trainee_id, code, final_issued),
        )
    conn.commit()
    row = conn.execute(
        "SELECT cert_code, issued_at FROM certificates WHERE trainee_id = ?",
        (trainee_id,),
    ).fetchone()
    return dict(row), None


def renumber_passed_certificates(conn: sqlite3.Connection) -> int:
    """Re-assign sequential certificate numbers to all passed trainees using current cert_prefix/start/pad/suffix."""
    s = get_settings(conn)
    prefix = s.get("cert_prefix", "CERT-2569-")
    suffix = s.get("cert_suffix", "")
    start_num = max(1, int(s.get("cert_next_number", "1") or 1))
    pad = min(8, max(1, int(s.get("cert_pad_digits", "3") or 3)))
    use_thai = s.get("cert_thai_digits", "0") == "1"

    trainees = conn.execute("SELECT id FROM trainees ORDER BY code ASC, id ASC").fetchall()
    passed_ids = []
    for t in trainees:
        prog = evaluate_trainee_progress(conn, t["id"])
        if prog["passed"]:
            passed_ids.append(t["id"])

    if not passed_ids:
        return 0

    # Temporarily move existing cert codes out of the way to prevent unique collisions during renumbering
    for tid in passed_ids:
        conn.execute(
            "UPDATE certificates SET cert_code = ? WHERE trainee_id = ?",
            (f"__TMP__{tid}_{secrets.token_hex(4)}", tid),
        )

    num = start_num
    for tid in passed_ids:
        while True:
            raw_cand = f"{prefix}{str(num).zfill(pad)}{suffix}"
            candidate = to_thai_digits(raw_cand) if use_thai else raw_cand
            clash = conn.execute(
                "SELECT 1 FROM certificates WHERE UPPER(cert_code) = UPPER(?) AND trainee_id != ?",
                (candidate, tid),
            ).fetchone()
            if not clash:
                break
            num += 1
        conn.execute(
            "UPDATE certificates SET cert_code = ? WHERE trainee_id = ?",
            (candidate, tid),
        )
        num += 1

    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('cert_next_number', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (str(num),),
    )
    conn.commit()
    return len(passed_ids)


def evaluate_trainee_progress(conn: sqlite3.Connection, trainee_id: int) -> dict:
    """Compute trainee completion progress against current Admin criteria and auto-issue certificate if passed."""
    settings = get_public_settings(conn)
    assignments = conn.execute(
        "SELECT id, title, is_required, is_active FROM assignments WHERE is_active = 1 ORDER BY sort_order ASC, id ASC"
    ).fetchall()
    subs = conn.execute(
        "SELECT assignment_id, status FROM submissions WHERE trainee_id = ?",
        (trainee_id,),
    ).fetchall()
    sub_map = {s["assignment_id"]: s["status"] for s in subs}

    active_ids = [a["id"] for a in assignments]
    required_ids = [a["id"] for a in assignments if a["is_required"] == 1]

    total_active = len(active_ids)
    total_required = len(required_ids)

    approved_active = sum(1 for aid in active_ids if sub_map.get(aid) == "approved")
    pending_active = sum(1 for aid in active_ids if sub_map.get(aid) == "pending")
    revision_active = sum(1 for aid in active_ids if sub_map.get(aid) == "revision")
    submitted_active = approved_active + pending_active + revision_active
    approved_required = sum(1 for aid in required_ids if sub_map.get(aid) == "approved")

    mode = settings["criteria_mode"]
    raw_val = max(1, int(settings["criteria_value"]))
    require_mandatory = settings["criteria_require_mandatory"]

    if total_active == 0:
        target_count = 0
        passed = False
        criteria_label = "ยังไม่มีงานที่เปิดรับส่ง"
    else:
        if mode == "all_active":
            target_count = total_active
            count_met = approved_active >= total_active
            criteria_label = f"ต้องผ่านการยืนยันครบทุกงาน ({total_active} งาน)"
        elif mode == "min_percent":
            pct = min(100, max(1, raw_val))
            # Ceiling of pct% of total_active
            target_count = max(1, (total_active * pct + 99) // 100)
            count_met = approved_active >= target_count
            criteria_label = f"ต้องผ่านการยืนยันอย่างน้อย {pct}% ({target_count} จาก {total_active} งาน)"
        else:  # min_count
            target_count = min(total_active, raw_val)
            count_met = approved_active >= target_count
            criteria_label = f"ต้องผ่านการยืนยันอย่างน้อย {target_count} จาก {total_active} งาน"

        mandatory_met = (approved_required >= total_required) if require_mandatory else True
        if require_mandatory and total_required > 0:
            criteria_label += f" และต้องผ่านงานบังคับครบ {total_required} งาน"

        passed = count_met and mandatory_met

    percent = 0
    if target_count > 0:
        percent = min(100, int(round((approved_active / target_count) * 100)))
    elif total_active > 0:
        percent = int(round((approved_active / total_active) * 100))

    cert = conn.execute(
        "SELECT id, cert_code, issued_at FROM certificates WHERE trainee_id = ?",
        (trainee_id,),
    ).fetchone()

    if passed and cert is None:
        cert_code = generate_next_cert_code(conn)
        issued_at = now_iso()
        conn.execute(
            "INSERT OR IGNORE INTO certificates (trainee_id, cert_code, issued_at) VALUES (?, ?, ?)",
            (trainee_id, cert_code, issued_at),
        )
        conn.commit()
        cert = conn.execute(
            "SELECT id, cert_code, issued_at FROM certificates WHERE trainee_id = ?",
            (trainee_id,),
        ).fetchone()

    cert_payload = None
    if passed and cert:
        display_code = to_thai_digits(cert["cert_code"]) if settings["cert_thai_digits"] else cert["cert_code"]
        cert_payload = {
            "id": cert["id"],
            "cert_code": cert["cert_code"],
            "display_cert_code": display_code,
            "issued_at": cert["issued_at"],
            "verify_token": make_verify_token(conn, cert["id"]),
        }

    return {
        "total_active": total_active,
        "total_required": total_required,
        "submitted_active": submitted_active,
        "approved_active": approved_active,
        "pending_active": pending_active,
        "revision_active": revision_active,
        "approved_required": approved_required,
        "target_count": target_count,
        "percent": percent,
        "passed": passed,
        "criteria_label": criteria_label,
        "certificate": cert_payload,
    }
