# ระบบส่งงานและติดตามผลการอบรม (Training Reports Portal)

เว็บแอปพลิเคชันสำหรับรับส่งงานจากการอบรมแบบส่งเป็นลิงก์ (URL) พร้อมระบบตรวจและยืนยันความถูกต้องโดย Admin, แกลเลอรีดูผลงานของเพื่อนร่วมรุ่น, นำเข้ารายชื่อผู้เข้าอบรมจาก Excel/CSV, กำหนดเกณฑ์การผ่านอบรม และออกเกียรติบัตร (รองรับทั้ง **แบบมาตรฐานใส่โลโก้+ลายเซ็น** และ **โหมดภาพเทมเพลตเกียรติบัตรที่ลากวางตำแหน่งชื่อ-นามสกุลและเลขที่ได้เอง**)

> ไม่ต้องติดตั้งไลบรารีภายนอก ใช้เพียง **Python 3 + SQLite** มาตรฐาน

---

## วิธีรันในเครื่อง (Localhost)

```bash
python3 server.py
```

เปิดเบราว์เซอร์ที่ `http://localhost:8080`
- **รหัสผ่าน Admin เริ่มต้น:** `admin1234` (เปลี่ยนได้ในเมนู **เกณฑ์ & ตั้งค่า** หรือตั้งผ่าน `ADMIN_PASSWORD`)

---

## วิธีอัปโหลดขึ้น GitHub และเปิดโฮสต์ออนไลน์ (ฟรี)

> **หมายเหตุ:** GitHub Pages โฮสต์ได้เฉพาะหน้าเว็บ Static เท่านั้น ไม่สามารถรัน `server.py` (Python) ได้ จึงแนะนำให้ **เก็บโค้ดบน GitHub** แล้วเชื่อมต่อไปรันบน **Render** หรือ **Railway** ได้ในไม่กี่คลิกครับ

### ขั้นที่ 1: นำโค้ดขึ้น GitHub
1. สร้าง Repository ใหม่บน https://github.com/new (เช่นชื่อ `training-reports` ไม่ต้องติ๊ก Add README)
2. รันคำสั่งในโฟลเดอร์โปรเจกต์:
   ```bash
   git remote add origin https://github.com/<USERNAME>/<REPO_NAME>.git
   git branch -M main
   git push -u origin main
   ```

### ขั้นที่ 2: Deploy จาก GitHub ขึ้น Render (แนะนำ — ง่ายที่สุด มี `render.yaml` พร้อมแล้ว)
1. สมัครและเข้าสู่ระบบที่ https://render.com ด้วยบัญชี GitHub
2. กด **New +** → เลือก **Blueprint** (หรือ **Web Service**) → เลือก Repository `training-reports` ที่เพิ่ง Push ขึ้นไป
3. ตั้งค่า (หากเลือก Web Service แบบ Manual):
   - **Runtime:** `Python 3`
   - **Build Command:** *(เว้นว่าง)*
   - **Start Command:** `python3 server.py`
   - **Health Check Path:** `/healthz`
   - **Environment Variable:**
     - `ADMIN_PASSWORD` = *(ตั้งรหัสผ่าน Admin ที่ต้องการ)*
     - *(ถ้าผูก Persistent Disk ให้ตั้ง `DATA_DIR=/var/data` เพื่อเก็บฐานข้อมูล SQLite และรูปเทมเพลตแบบถาวร)*
4. กด **Create Web Service** รอประมาณ 1 นาที จะได้ลิงก์ `https://....onrender.com` พร้อม HTTPS แจกผู้เข้าอบรมใช้งานได้ทันที!

### ทางเลือกอื่น: Deploy บน Railway (รองรับ Volume เก็บไฟล์ถาวร)
1. เข้าสู่ระบบ https://railway.app ด้วยบัญชี GitHub
2. กด **New Project** → **Deploy from GitHub repo** → เลือกโปรเจกต์นี้ (Railway จะอ่าน `Procfile` อัตโนมัติ)
3. กดเพิ่ม **Volume** โดย Mount ที่ `/data` และตั้งตัวแปร Environment:
   - `DATA_DIR=/data`
   - `ADMIN_PASSWORD=<รหัสผ่านที่ต้องการ>`
4. กด **Generate Domain** ในแท็บ Settings → Networking เพื่อรับลิงก์เว็บออนไลน์

---

## ข้อควรทราบเรื่องฐานข้อมูล SQLite บนโฮสต์ฟรี
- โฟลเดอร์ข้อมูล (`data/training.db` และ `data/uploads/`) ถูกตั้งค่าให้อยู่ใน `.gitignore` เพื่อไม่ให้ข้อมูลส่วนตัวถูกเผยแพร่บน GitHub
- บน Render แผน Free ระบบไฟล์จะรีเซ็ตเมื่อมีการ Deploy ใหม่หรือพักเครื่อง หากต้องการให้ข้อมูลและรูปเทมเพลตคงอยู่ถาวร แนะนำให้:
  - ใช้ **Railway Volume** หรือ **Render Persistent Disk** (ตั้ง `DATA_DIR` ชี้ไปที่ Disk) หรือ
  - กด **ส่งออก CSV** เก็บสำรองข้อมูลหลังจบการอบรม

---

## การทดสอบระบบอัตโนมัติ

```bash
python3 test_api.py
```
