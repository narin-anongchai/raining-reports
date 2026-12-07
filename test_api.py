#!/usr/bin/env python3
"""End-to-end verification tests for the Training Reports Portal API."""

import http.cookiejar
import json
import os
import tempfile
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import db
import server


class Client:
    def __init__(self, base_url: str):
        self.base_url = base_url
        self.cj = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(self.cj),
        )

    def request(self, method: str, path: str, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if body is not None else {}
        req = urllib.request.Request(self.base_url + path, data=data, headers=headers, method=method)
        try:
            with self.opener.open(req) as resp:
                raw = resp.read()
                ctype = resp.headers.get("Content-Type", "")
                if "application/json" in ctype:
                    return resp.status, json.loads(raw.decode("utf-8"))
                return resp.status, raw
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                return e.code, json.loads(raw.decode("utf-8"))
            except Exception:
                return e.code, raw


def run_tests():
    # Use isolated temporary SQLite database & uploads dir so live seed DB stays pristine
    tmp_dir = tempfile.mkdtemp(prefix="training_test_")
    db.DB_DIR = tmp_dir
    db.DB_PATH = os.path.join(tmp_dir, "test_training.db")
    db.UPLOADS_DIR = os.path.join(tmp_dir, "uploads")
    db.init_db()

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.TrainingHandler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    base = f"http://127.0.0.1:{port}"

    try:
        trainee_client = Client(base)
        admin_client = Client(base)

        # 1. Static assets, healthcheck & config
        status, health = trainee_client.request("GET", "/healthz")
        assert status == 200 and health.get("ok") is True, "Healthcheck failed"
        status, html = trainee_client.request("GET", "/")
        assert status == 200 and b"<!DOCTYPE html>" in html, "Index HTML failed"
        status, css = trainee_client.request("GET", "/styles.css")
        assert status == 200 and b"--primary" in css, "CSS failed"
        status, js = trainee_client.request("GET", "/app.js")
        assert status == 200 and b"bootstrap" in js, "JS failed"

        status, cfg = trainee_client.request("GET", "/api/config")
        assert status == 200 and cfg["user"] is None
        assert cfg["summary"]["active_assignments"] == 4

        # 2. Register & login new trainee
        status, auth = trainee_client.request(
            "POST",
            "/api/auth/trainee",
            {"code": "TR-999", "name": "ทดสอบ ระบบ", "department": "ฝ่าย QA"},
        )
        assert status == 200 and auth["trainee"]["code"] == "TR-999"

        status, dash = trainee_client.request("GET", "/api/trainee/dashboard")
        assert status == 200
        assert dash["progress"]["passed"] is False
        assert dash["progress"]["approved_active"] == 0
        req_assignments = [a for a in dash["assignments"] if a["is_required"]]
        assert len(req_assignments) == 3

        # 3. URL security validation
        status, err = trainee_client.request(
            "POST",
            "/api/submissions",
            {"assignment_id": req_assignments[0]["id"], "url": "javascript:alert(1)"},
        )
        assert status == 400, f"Expected 400 for javascript URL, got {status}"

        # 4. Submit all 3 required assignments
        sub_ids = []
        for i, a in enumerate(req_assignments, start=1):
            status, res = trainee_client.request(
                "POST",
                "/api/submissions",
                {
                    "assignment_id": a["id"],
                    "url": f"https://example.com/tr999/work-{i}",
                    "note": f"ส่งงานชิ้นที่ {i}",
                },
            )
            assert status == 200, f"Submit failed: {res}"
            assert res["submission"]["status"] == "pending"
            sub_ids.append(res["submission"]["id"])

        # 5. Peer gallery check: trainee can view peers' submitted work
        status, peers = trainee_client.request("GET", "/api/peers")
        assert status == 200
        peer_codes = {p["trainee_code"] for p in peers["items"]}
        assert "TR-001" in peer_codes and "TR-999" in peer_codes

        # 6. Admin login check
        status, _ = admin_client.request("POST", "/api/auth/admin", {"password": "wrong"})
        assert status == 401
        status, _ = admin_client.request("POST", "/api/auth/admin", {"password": "admin1234"})
        assert status == 200

        # 7. Admin creates a new optional assignment
        status, created = admin_client.request(
            "POST",
            "/api/admin/assignments",
            {
                "title": "Workshop 5: โบนัสพิเศษ",
                "description": "ส่งลิงก์สรุปแนวคิดเพิ่มเติม",
                "is_required": False,
                "is_active": True,
            },
        )
        assert status == 201 and created["assignment"]["title"] == "Workshop 5: โบนัสพิเศษ"

        # 8. Admin reviews & approves the 3 required submissions for TR-999
        for idx, sid in enumerate(sub_ids):
            status, rev = admin_client.request(
                "POST",
                f"/api/admin/submissions/{sid}/review",
                {"status": "approved", "admin_feedback": "ถูกต้องครบถ้วน"},
            )
            assert status == 200
            if idx < 2:
                assert rev["trainee_progress"]["passed"] is False
            else:
                assert rev["trainee_progress"]["passed"] is True
                assert rev["trainee_progress"]["certificate"] is not None

        # 9. Trainee now sees passed status & certificate unlocked
        status, dash2 = trainee_client.request("GET", "/api/trainee/dashboard")
        assert status == 200
        assert dash2["progress"]["passed"] is True
        cert_code = dash2["progress"]["certificate"]["cert_code"]
        assert cert_code.startswith("CERT-")

        # 10. Public certificate verification
        status, verified = trainee_client.request("GET", f"/api/certificate/verify?code={cert_code}")
        assert status == 200 and verified["valid"] is True and verified["trainee_code"] == "TR-999"

        # 11. Admin changes criteria to require ALL 5 active assignments -> TR-999 becomes not passed until completing all
        status, _ = admin_client.request(
            "PUT",
            "/api/admin/settings",
            {
                "course_title": "หลักสูตรทดสอบ",
                "organization_name": "องค์กรทดสอบ",
                "signer_name": "อาจารย์ทดสอบ",
                "signer_title": "วิทยากร",
                "criteria_mode": "all_active",
                "criteria_value": 5,
                "criteria_require_mandatory": True,
                "allow_peer_view_pending": True,
            },
        )
        assert status == 200
        status, dash3 = trainee_client.request("GET", "/api/trainee/dashboard")
        assert status == 200 and dash3["progress"]["passed"] is False and dash3["progress"]["target_count"] == 5

        # 12. CSV export with UTF-8 BOM
        status, csv_raw = admin_client.request("GET", "/api/admin/export.csv")
        assert status == 200 and csv_raw.startswith(b"\xef\xbb\xbf") and "TR-999".encode("utf-8") in csv_raw

        # 13. Upload school logo & director signature (tiny valid 1x1 PNG)
        tiny_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
        status, up_logo = admin_client.request("POST", "/api/admin/assets/logo", {"data_url": tiny_png})
        assert status == 200 and up_logo["settings"]["logo_url"].startswith("/api/assets/logo?v=")
        status, logo_bytes = trainee_client.request("GET", "/api/assets/logo")
        assert status == 200 and logo_bytes.startswith(b"\x89PNG")

        status, up_sig = admin_client.request("POST", "/api/admin/assets/signature", {"data_url": tiny_png})
        assert status == 200 and up_sig["settings"]["signature_url"].startswith("/api/assets/signature?v=")
        status, sig_bytes = trainee_client.request("GET", "/api/assets/signature")
        assert status == 200 and sig_bytes.startswith(b"\x89PNG")

        # 14. Delete logo asset and verify cleared
        status, del_logo = admin_client.request("DELETE", "/api/admin/assets/logo")
        assert status == 200 and del_logo["settings"]["logo_url"] == ""

        # 15. Manual per-trainee certificate number edit + duplicate protection
        trainee_id = auth["trainee"]["id"]
        status, edit_cert = admin_client.request(
            "PUT",
            f"/api/admin/trainees/{trainee_id}/certificate",
            {"cert_code": "ศธ 04001/099", "issued_at": "2026-12-03T09:00:00+07:00"},
        )
        assert status == 200 and edit_cert["certificate"]["cert_code"] == "ศธ 04001/099"

        # 16. Custom format & bulk renumber for passed trainees
        status, _ = admin_client.request(
            "PUT",
            "/api/admin/settings",
            {
                "course_title": "หลักสูตรทดสอบ",
                "organization_name": "โรงเรียนตัวอย่างวิทยาคม",
                "signer_name": "นายสมชาย ผู้อำนวยการ",
                "signer_title": "ผู้อำนวยการโรงเรียน",
                "criteria_mode": "min_count",
                "criteria_value": 3,
                "criteria_require_mandatory": True,
                "allow_peer_view_pending": True,
                "cert_prefix": "วช.",
                "cert_suffix": "/2569",
                "cert_next_number": 10,
                "cert_pad_digits": 3,
            },
        )
        assert status == 200
        status, renum = admin_client.request("POST", "/api/admin/certificates/renumber", {})
        assert status == 200 and renum["renumbered"] == 2
        status, dash4 = trainee_client.request("GET", "/api/trainee/dashboard")
        assert status == 200 and dash4["progress"]["certificate"]["cert_code"] == "วช.011/2569"

        # 17. Upload custom certificate template image & save name/code overlay positions
        status, up_tpl = admin_client.request("POST", "/api/admin/assets/template", {"data_url": tiny_png})
        assert status == 200
        assert up_tpl["settings"]["cert_mode"] == "template"
        assert up_tpl["settings"]["template_url"].startswith("/api/assets/template?v=")

        status, tpl_bytes = trainee_client.request("GET", "/api/assets/template")
        assert status == 200 and tpl_bytes.startswith(b"\x89PNG")

        custom_layout = {
            "font_family": "Noto Serif Thai",
            "name": {"enabled": True, "x": 50.0, "y": 48.5, "size": 4.5, "color": "#0b2545", "bold": True, "align": "center"},
            "cert_code": {"enabled": True, "x": 85.0, "y": 12.0, "size": 1.8, "color": "#334155", "bold": False, "align": "right", "label_prefix": "เลขที่ "},
        }
        status, saved_tpl = admin_client.request(
            "PUT",
            "/api/admin/settings",
            {
                "course_title": "หลักสูตรทดสอบ",
                "organization_name": "โรงเรียนตัวอย่างวิทยาคม",
                "signer_name": "นายสมชาย ผู้อำนวยการ",
                "signer_title": "ผู้อำนวยการโรงเรียน",
                "criteria_mode": "min_count",
                "criteria_value": 3,
                "criteria_require_mandatory": True,
                "allow_peer_view_pending": True,
                "cert_prefix": "วช.",
                "cert_suffix": "/2569",
                "cert_next_number": 12,
                "cert_pad_digits": 3,
                "cert_mode": "template",
                "cert_template_config": custom_layout,
            },
        )
        assert status == 200
        assert saved_tpl["settings"]["cert_template_config"]["font_family"] == "Noto Serif Thai"
        assert saved_tpl["settings"]["cert_template_config"]["name"]["y"] == 48.5
        assert saved_tpl["settings"]["cert_template_config"]["cert_code"]["align"] == "right"

        # 18. Deleting template automatically switches back to standard mode
        status, del_tpl = admin_client.request("DELETE", "/api/admin/assets/template")
        assert status == 200 and del_tpl["settings"]["template_url"] == "" and del_tpl["settings"]["cert_mode"] == "standard"

        # 19. Admin adds a single trainee (auto-code) & edits name
        status, added_t = admin_client.request(
            "POST",
            "/api/admin/trainees",
            {"code": "", "name": "สมชาย ทดสอบ", "department": "โรงเรียน ก"},
        )
        assert status == 201 and added_t["trainee"]["code"].startswith("TR-")
        new_tid = added_t["trainee"]["id"]
        status, edited_t = admin_client.request(
            "PUT",
            f"/api/admin/trainees/{new_tid}",
            {"code": added_t["trainee"]["code"], "name": "สมชาย ปรับแก้ชื่อ", "department": "โรงเรียน ข"},
        )
        assert status == 200 and edited_t["trainee"]["name"] == "สมชาย ปรับแก้ชื่อ"

        # 20. Admin bulk imports trainees (header + CSV + Excel tab-separated + name-only auto-code)
        bulk_text = (
            "รหัส,ชื่อ-นามสกุล,หน่วยงาน\n"
            "TR-101,นางสาวเอ บีซี,โรงเรียนหนึ่ง\n"
            "TR-102\tนายดี อีเอฟ\tโรงเรียนสอง\n"
            "นางสาวจี เอชไอ,โรงเรียนสาม\n"
            "นายเจ เคแอล\n"
        )
        status, imp = admin_client.request("POST", "/api/admin/trainees/import", {"text": bulk_text})
        assert status == 200 and imp["added"] == 4 and imp["updated"] == 0

        print("ALL 20 END-TO-END WORKFLOW TESTS PASSED!")
    finally:
        httpd.shutdown()
        httpd.server_close()


if __name__ == "__main__":
    run_tests()
