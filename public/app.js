(() => {
  "use strict";

  const state = {
    config: null,
    user: null, // { role: 'trainee', trainee } | { role: 'admin' }
    activeTab: null,
    traineeData: null,
    adminData: null,
    peerData: null,
    peerFilters: { assignment_id: "", status: "", q: "" },
    adminFilters: { status: "pending", assignment_id: "", q: "" },
    editingSubmissionIds: new Set(),
    previewCertData: null, // When admin previews a trainee's certificate
  };

  // ---------- Utilities ----------
  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeUrl(url) {
    const s = String(url || "").trim();
    if (/^https?:\/\//i.test(s)) return s;
    return "#";
  }

  function initials(name) {
    const clean = String(name || "?").trim();
    return clean ? clean.slice(0, 2).toUpperCase() : "?";
  }

  function formatDateTime(iso) {
    if (!iso) return "-";
    try {
      const d = new Date(iso);
      return new Intl.DateTimeFormat("th-TH", {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(d);
    } catch {
      return iso;
    }
  }

  function formatThaiLongDate(iso) {
    try {
      const d = iso ? new Date(iso) : new Date();
      return new Intl.DateTimeFormat("th-TH", {
        day: "numeric",
        month: "long",
        year: "numeric",
      }).format(d);
    } catch {
      return iso || "-";
    }
  }

  function formatDueDate(dateStr) {
    if (!dateStr) return "";
    try {
      const d = new Date(dateStr + "T00:00:00");
      return new Intl.DateTimeFormat("th-TH", {
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(d);
    } catch {
      return dateStr;
    }
  }

  function statusBadge(status) {
    switch (status) {
      case "approved":
        return '<span class="badge badge-approved">✓ ยืนยันความถูกต้องแล้ว</span>';
      case "pending":
        return '<span class="badge badge-pending">⏳ รอ Admin ยืนยัน</span>';
      case "revision":
        return '<span class="badge badge-revision">↺ ส่งกลับแก้ไข</span>';
      default:
        return '<span class="badge badge-missing">ยังไม่ส่งงาน</span>';
    }
  }

  function showToast(message, type = "info") {
    const container = $("toast-container");
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s ease";
      setTimeout(() => el.remove(), 260);
    }, 3400);
  }

  async function api(path, options = {}) {
    const opts = {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    };
    if (opts.body && typeof opts.body !== "string") {
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, opts);
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) {
      throw new Error(data.error || `เกิดข้อผิดพลาด (${res.status})`);
    }
    return data;
  }

  function toThaiDigits(str) {
    const thai = "๐๑๒๓๔๕๖๗๘๙";
    return String(str ?? "").replace(/[0-9]/g, (d) => thai[Number(d)]);
  }

  function formatCertCodeForDisplay(cert, settings) {
    if (!cert) return "";
    if (cert.display_cert_code) return cert.display_cert_code;
    return settings?.cert_thai_digits ? toThaiDigits(cert.cert_code) : cert.cert_code;
  }

  function buildCertificateVerifyUrl(cert) {
    const origin = window.location.origin;
    if (cert?.verify_token) {
      return `${origin}/?v=${encodeURIComponent(cert.verify_token)}`;
    }
    if (cert?.cert_code) {
      return `${origin}/?verify=${encodeURIComponent(cert.cert_code)}`;
    }
    return `${origin}/?v=sample`;
  }

  // ---------- Bootstrap ----------
  async function bootstrap() {
    bindStaticEvents();

    // Check if opened via QR-Code verification link (?v=... or ?verify=...)
    const params = new URLSearchParams(window.location.search);
    const verifyToken = (params.get("v") || "").trim();
    const verifyCode = (params.get("verify") || "").trim();
    if (verifyToken || verifyCode) {
      await renderPublicVerifyPage(verifyToken, verifyCode);
      return;
    }

    try {
      const cfg = await api("/api/config");
      state.config = cfg;
      state.user = cfg.user;
      applyGlobalBranding(cfg.settings, cfg.summary);
      $("loading-view").classList.add("hidden");

      if (state.user) {
        await enterWorkspace();
      } else {
        showAuthView();
      }
    } catch (err) {
      $("loading-view").innerHTML = `
        <div class="card empty-state" style="max-width:420px;">
          <h3>ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้</h3>
          <p class="muted">${esc(err.message)}</p>
          <button class="btn btn-primary" onclick="location.reload()">ลองใหม่อีกครั้ง</button>
        </div>
      `;
    }
  }

  async function renderPublicVerifyPage(token, code) {
    $("loading-view").classList.add("hidden");
    $("auth-view").classList.add("hidden");
    $("workspace-view").classList.add("hidden");
    const view = $("verify-view");
    const card = $("verify-card-body");
    view.classList.remove("hidden");
    card.innerHTML = `<div class="spinner" style="margin:24px auto;"></div><p class="muted">กำลังตรวจสอบความถูกต้องของเกียรติบัตร...</p>`;

    try {
      const qs = token ? `v=${encodeURIComponent(token)}` : `code=${encodeURIComponent(code)}`;
      const res = await api(`/api/certificate/verify?${qs}`);
      const issuedStr = res.cert_thai_digits
        ? toThaiDigits(formatThaiLongDate(res.issued_at))
        : formatThaiLongDate(res.issued_at);
      const passedStr = res.cert_thai_digits
        ? `${toThaiDigits(res.approved_active)} / ${toThaiDigits(res.target_count)} งาน`
        : `${res.approved_active} / ${res.target_count} งาน`;

      document.title = `ตรวจสอบเกียรติบัตร ${res.display_cert_code || res.cert_code}`;
      card.innerHTML = `
        <img src="/school-logo.png" alt="โลโก้โรงเรียน" class="verify-logo" />
        <div class="small muted">${esc(res.organization_name || "ระบบตรวจสอบเกียรติบัตร")}</div>
        <h2 style="margin:6px 0 4px;">ผลการตรวจสอบเกียรติบัตร</h2>
        <div class="verify-badge ${res.valid ? "valid" : "invalid"}">
          ${res.valid ? "✓ เกียรติบัตรฉบับจริง ผ่านการยืนยันจากระบบ" : "⚠ สถานะยังไม่ผ่านเกณฑ์ในขณะนี้"}
        </div>

        <div class="verify-details">
          <div class="verify-row">
            <span>เลขที่เกียรติบัตร</span>
            <strong>${esc(res.display_cert_code || res.cert_code)}</strong>
          </div>
          <div class="verify-row">
            <span>ผู้ได้รับเกียรติบัตร</span>
            <strong>${esc(res.trainee_name)}</strong>
          </div>
          <div class="verify-row">
            <span>รหัสผู้เข้าอบรม</span>
            <strong>${esc(res.trainee_code)}</strong>
          </div>
          ${
            res.department
              ? `<div class="verify-row"><span>โรงเรียน / หน่วยงาน</span><strong>${esc(res.department)}</strong></div>`
              : ""
          }
          <div class="verify-row">
            <span>หลักสูตรการอบรม</span>
            <strong>${esc(res.course_title)}</strong>
          </div>
          <div class="verify-row">
            <span>วันที่ออกเกียรติบัตร</span>
            <strong>${esc(issuedStr)}</strong>
          </div>
          <div class="verify-row">
            <span>ผลงานที่ผ่านการยืนยัน</span>
            <strong>${esc(passedStr)}</strong>
          </div>
        </div>

        <a href="/" class="btn btn-primary btn-block">เข้าสู่หน้าหลักระบบส่งงานอบรม</a>
      `;
    } catch (err) {
      card.innerHTML = `
        <img src="/school-logo.png" alt="โลโก้โรงเรียน" class="verify-logo" />
        <h2 style="margin:6px 0 4px;">ผลการตรวจสอบเกียรติบัตร</h2>
        <div class="verify-badge invalid">✕ ไม่พบข้อมูลเกียรติบัตรนี้ในระบบ</div>
        <p class="muted" style="margin:0 0 20px;">${esc(err.message)}</p>
        <a href="/" class="btn btn-primary btn-block">กลับสู่หน้าหลัก</a>
      `;
    }
  }

  function applyGlobalBranding(settings, summary) {
    if (!settings) return;
    document.title = settings.course_title
      ? `${settings.course_title} | ระบบส่งงานอบรม`
      : "ระบบส่งงานจากการอบรม";
    $("auth-course-title").textContent = settings.course_title || "ระบบส่งงานจากการอบรม";
    $("auth-org-name").textContent = settings.organization_name || "ระบบจัดการงานอบรม";
    $("nav-course-title").textContent = settings.course_title || "ระบบส่งงานจากการอบรม";
    $("nav-org-name").textContent = settings.organization_name || "Training Portal";

    if (summary) {
      $("stat-home-assignments").textContent = summary.active_assignments ?? 0;
      $("stat-home-trainees").textContent = summary.total_trainees ?? 0;
      $("stat-home-submissions").textContent = summary.total_submissions ?? 0;
    }
  }

  function showAuthView() {
    $("workspace-view").classList.add("hidden");
    $("auth-view").classList.remove("hidden");
  }

  async function enterWorkspace() {
    $("auth-view").classList.add("hidden");
    $("workspace-view").classList.remove("hidden");
    state.previewCertData = null;

    if (state.user.role === "trainee") {
      const t = state.user.trainee;
      $("user-avatar").textContent = initials(t.name);
      $("user-display-name").textContent = t.name;
      $("user-display-sub").textContent = t.department ? `${t.code} • ${t.department}` : t.code;
      await loadTraineeDashboard();
      renderNav();
      switchTab("trainee-assignments");
    } else {
      $("user-avatar").textContent = "AD";
      $("user-display-name").textContent = "ผู้ดูแลระบบ";
      $("user-display-sub").textContent = "Administrator";
      await loadAdminOverview();
      // Default admin review filter to pending if there are pending items, else all
      state.adminFilters.status = state.adminData?.stats?.pending_submissions > 0 ? "pending" : "";
      $("admin-filter-status").value = state.adminFilters.status;
      renderNav();
      switchTab("admin-review");
    }
  }

  function renderNav() {
    const nav = $("main-nav");
    if (!state.user) return;

    let tabs = [];
    if (state.user.role === "trainee") {
      const passed = state.traineeData?.progress?.passed;
      tabs = [
        { id: "trainee-assignments", label: "งานของฉัน" },
        { id: "peers", label: "ผลงานเพื่อนร่วมรุ่น" },
        {
          id: "certificate",
          label: "ใบประกาศนียบัตร",
          badge: passed ? "ผ่านแล้ว ✓" : "",
          badgeClass: "success",
        },
      ];
    } else {
      const pending = state.adminData?.stats?.pending_submissions || 0;
      tabs = [
        {
          id: "admin-review",
          label: "ตรวจยืนยันงาน",
          badge: pending > 0 ? String(pending) : "",
        },
        { id: "admin-assignments", label: "จัดการงาน" },
        { id: "admin-trainees", label: "สรุปผลผู้เข้าอบรม" },
        { id: "peers", label: "ผลงานทั้งหมด" },
        { id: "admin-settings", label: "เกณฑ์ & ตั้งค่า" },
      ];
    }

    nav.innerHTML = tabs
      .map(
        (t) => `
      <button type="button" class="nav-tab ${state.activeTab === t.id ? "active" : ""}" data-tab="${t.id}">
        ${esc(t.label)}
        ${t.badge ? `<span class="nav-badge ${t.badgeClass || ""}">${esc(t.badge)}</span>` : ""}
      </button>
    `
      )
      .join("");

    nav.querySelectorAll(".nav-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });
  }

  async function switchTab(tabId) {
    state.activeTab = tabId;
    if (tabId !== "certificate" && state.user?.role === "admin") {
      state.previewCertData = null;
    }

    document.querySelectorAll(".page-section").forEach((s) => s.classList.add("hidden"));
    const target = $(`view-${tabId}`);
    if (target) target.classList.remove("hidden");
    renderNav();

    if (tabId === "trainee-assignments") {
      await loadTraineeDashboard();
      renderTraineeDashboard();
    } else if (tabId === "peers") {
      await loadPeers();
      renderPeers();
    } else if (tabId === "certificate") {
      if (state.user.role === "trainee") {
        await loadTraineeDashboard();
      }
      renderCertificateView();
    } else if (tabId === "admin-review") {
      await loadAdminOverview();
      renderAdminReview();
    } else if (tabId === "admin-assignments") {
      await loadAdminOverview();
      renderAdminAssignments();
    } else if (tabId === "admin-trainees") {
      await loadAdminOverview();
      renderAdminMatrix();
    } else if (tabId === "admin-settings") {
      await loadAdminOverview();
      renderAdminSettings();
    }
  }

  // ---------- Static Event Listeners ----------
  function bindStaticEvents() {
    // Auth tab toggle
    $("tab-login-trainee").addEventListener("click", () => {
      $("tab-login-trainee").classList.add("active");
      $("tab-login-admin").classList.remove("active");
      $("form-trainee-login").classList.remove("hidden");
      $("form-admin-login").classList.add("hidden");
    });

    $("tab-login-admin").addEventListener("click", () => {
      $("tab-login-admin").classList.add("active");
      $("tab-login-trainee").classList.remove("active");
      $("form-admin-login").classList.remove("hidden");
      $("form-trainee-login").classList.add("hidden");
      $("admin-password").focus();
    });

    // Demo quick login chips
    document.querySelectorAll("[data-demo-code]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("login-code").value = btn.dataset.demoCode;
        $("login-name").value = "";
        $("login-dept").value = "";
        $("form-trainee-login").requestSubmit();
      });
    });

    // Trainee login
    $("form-trainee-login").addEventListener("submit", async (e) => {
      e.preventDefault();
      const code = $("login-code").value.trim();
      const name = $("login-name").value.trim();
      const department = $("login-dept").value.trim();
      try {
        const res = await api("/api/auth/trainee", {
          method: "POST",
          body: { code, name, department },
        });
        state.user = res;
        showToast(`ยินดีต้อนรับคุณ ${res.trainee.name}`, "success");
        await enterWorkspace();
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    // Admin login
    $("form-admin-login").addEventListener("submit", async (e) => {
      e.preventDefault();
      const password = $("admin-password").value;
      try {
        const res = await api("/api/auth/admin", {
          method: "POST",
          body: { password },
        });
        $("admin-password").value = "";
        state.user = res;
        showToast("เข้าสู่ระบบผู้ดูแล (Admin) สำเร็จ", "success");
        await enterWorkspace();
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    // Logout
    $("btn-logout").addEventListener("click", async () => {
      try {
        await api("/api/auth/logout", { method: "POST" });
      } catch {}
      state.user = null;
      state.traineeData = null;
      state.adminData = null;
      state.editingSubmissionIds.clear();
      const cfg = await api("/api/config").catch(() => null);
      if (cfg) applyGlobalBranding(cfg.settings, cfg.summary);
      showAuthView();
      showToast("ออกจากระบบเรียบร้อยแล้ว");
    });

    // Refresh buttons
    $("btn-refresh-trainee").addEventListener("click", async () => {
      await loadTraineeDashboard();
      renderTraineeDashboard();
      showToast("อัปเดตสถานะล่าสุดแล้ว");
    });

    $("btn-refresh-peers").addEventListener("click", async () => {
      await loadPeers();
      renderPeers();
      showToast("รีเฟรชรายการผลงานแล้ว");
    });

    $("btn-refresh-admin").addEventListener("click", async () => {
      await loadAdminOverview();
      renderAdminReview();
      showToast("รีเฟรชข้อมูลล่าสุดแล้ว");
    });

    // Peer filters
    $("peer-filter-assignment").addEventListener("change", async (e) => {
      state.peerFilters.assignment_id = e.target.value;
      await loadPeers();
      renderPeers();
    });
    $("peer-filter-status").addEventListener("change", async (e) => {
      state.peerFilters.status = e.target.value;
      await loadPeers();
      renderPeers();
    });
    let peerSearchTimer;
    $("peer-filter-search").addEventListener("input", (e) => {
      state.peerFilters.q = e.target.value;
      clearTimeout(peerSearchTimer);
      peerSearchTimer = setTimeout(async () => {
        await loadPeers();
        renderPeers();
      }, 220);
    });

    // Admin review filters
    $("admin-filter-status").addEventListener("change", (e) => {
      state.adminFilters.status = e.target.value;
      renderAdminReview();
    });
    $("admin-filter-assignment").addEventListener("change", (e) => {
      state.adminFilters.assignment_id = e.target.value;
      renderAdminReview();
    });
    $("admin-filter-search").addEventListener("input", (e) => {
      state.adminFilters.q = e.target.value;
      renderAdminReview();
    });

    // Assignment dialog
    $("btn-open-new-assignment").addEventListener("click", () => openAssignmentDialog(null));
    $("btn-close-assignment-dialog").addEventListener("click", () => $("dialog-assignment").close());
    $("btn-cancel-assignment-dialog").addEventListener("click", () => $("dialog-assignment").close());
    $("form-assignment").addEventListener("submit", handleSaveAssignment);

    // Settings form
    $("set-criteria-mode").addEventListener("change", updateCriteriaPreview);
    $("set-criteria-value").addEventListener("input", updateCriteriaPreview);
    $("set-require-mandatory").addEventListener("change", updateCriteriaPreview);
    $("set-cert-prefix").addEventListener("input", updateCertFormatPreview);
    $("set-cert-suffix").addEventListener("input", updateCertFormatPreview);
    $("set-cert-next").addEventListener("input", updateCertFormatPreview);
    $("set-cert-pad").addEventListener("change", updateCertFormatPreview);
    $("set-cert-thai-digits").addEventListener("change", updateCertFormatPreview);
    $("form-admin-settings").addEventListener("submit", handleSaveSettings);

    // Logo, signature & certificate template uploads
    $("input-upload-logo").addEventListener("change", (e) => handleAssetUpload("logo", e));
    $("input-upload-signature").addEventListener("change", (e) => handleAssetUpload("signature", e));
    $("input-upload-template").addEventListener("change", (e) => handleAssetUpload("template", e));
    $("btn-delete-logo").addEventListener("click", () => handleAssetDelete("logo"));
    $("btn-delete-signature").addEventListener("click", () => handleAssetDelete("signature"));
    $("btn-delete-template").addEventListener("click", () => handleAssetDelete("template"));
    $("btn-renumber-all-certs").addEventListener("click", handleRenumberAllCerts);

    // Certificate mode toggle
    $("radio-cert-mode-template").addEventListener("change", syncCertModeUI);
    $("radio-cert-mode-standard").addEventListener("change", syncCertModeUI);

    // Visual template editor controls
    const tplControlIds = [
      "tpl-font-family",
      "tpl-name-enabled", "tpl-name-x", "tpl-name-y", "tpl-name-size", "tpl-name-align", "tpl-name-color", "tpl-name-bold",
      "tpl-code-enabled", "tpl-code-label", "tpl-code-x", "tpl-code-y", "tpl-code-size", "tpl-code-align", "tpl-code-color", "tpl-code-bold",
      "tpl-qr-enabled", "tpl-qr-x", "tpl-qr-y", "tpl-qr-size", "tpl-qr-caption",
    ];
    tplControlIds.forEach((id) => {
      const el = $(id);
      el.addEventListener("input", renderTemplateEditorPreview);
      el.addEventListener("change", renderTemplateEditorPreview);
    });
    $("btn-center-name-x").addEventListener("click", () => {
      $("tpl-name-x").value = "50";
      $("tpl-name-align").value = "center";
      renderTemplateEditorPreview();
    });
    $("btn-center-code-x").addEventListener("click", () => {
      $("tpl-code-x").value = "50";
      $("tpl-code-align").value = "center";
      renderTemplateEditorPreview();
    });
    $("btn-qr-bottom-left").addEventListener("click", () => {
      $("tpl-qr-x").value = "9";
      $("tpl-qr-y").value = "87";
      renderTemplateEditorPreview();
    });
    $("btn-qr-bottom-center").addEventListener("click", () => {
      $("tpl-qr-x").value = "50";
      $("tpl-qr-y").value = "88";
      renderTemplateEditorPreview();
    });
    $("btn-qr-bottom-right").addEventListener("click", () => {
      $("tpl-qr-x").value = "91";
      $("tpl-qr-y").value = "87";
      renderTemplateEditorPreview();
    });
    setupTemplateDrag($("tpl-drag-name"), "name");
    setupTemplateDrag($("tpl-drag-code"), "cert_code");
    setupTemplateDrag($("tpl-drag-qr"), "qr");

    // Individual certificate number dialog
    $("btn-close-cert-dialog").addEventListener("click", () => $("dialog-cert-edit").close());
    $("btn-cancel-cert-dialog").addEventListener("click", () => $("dialog-cert-edit").close());
    $("form-cert-edit").addEventListener("submit", handleSaveIndividualCert);

    // Trainee add / edit dialog
    $("btn-open-new-trainee").addEventListener("click", () => openTraineeDialog(null));
    $("btn-close-trainee-dialog").addEventListener("click", () => $("dialog-trainee").close());
    $("btn-cancel-trainee-dialog").addEventListener("click", () => $("dialog-trainee").close());
    $("form-trainee").addEventListener("submit", handleSaveTrainee);

    // Trainee bulk import dialog
    $("btn-open-import-trainees").addEventListener("click", () => {
      $("import-trainees-text").value = "";
      $("dialog-trainee-import").showModal();
    });
    $("btn-close-import-dialog").addEventListener("click", () => $("dialog-trainee-import").close());
    $("btn-cancel-import-dialog").addEventListener("click", () => $("dialog-trainee-import").close());
    $("btn-fill-import-sample").addEventListener("click", () => {
      $("import-trainees-text").value =
        "TR-004, นางสาวสมใจ รักเรียน, โรงเรียนตัวอย่างวิทยาคม\n" +
        "TR-005, นายประเสริฐ ดีมาก, โรงเรียนตัวอย่างวิทยาคม\n" +
        "นางสาวพิมพ์ชนก สุขสันต์, ฝ่ายวิชาการ";
    });
    $("input-import-csv-file").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        $("import-trainees-text").value = String(reader.result || "");
        showToast(`โหลดไฟล์ ${file.name} แล้ว ตรวจสอบรายชื่อแล้วกดนำเข้าได้เลย`);
      };
      reader.readAsText(file, "UTF-8");
    });
    $("form-trainee-import").addEventListener("submit", handleImportTrainees);

    // Certificate actions
    $("btn-print-cert").addEventListener("click", () => window.print());
    $("btn-download-cert-png").addEventListener("click", downloadCertificatePng);
    $("btn-back-to-matrix").addEventListener("click", () => switchTab("admin-trainees"));
  }

  // ---------- TRAINEE DASHBOARD ----------
  async function loadTraineeDashboard() {
    const data = await api("/api/trainee/dashboard");
    state.traineeData = data;
    applyGlobalBranding(data.settings);
    renderNav();
  }

  function renderTraineeDashboard() {
    const data = state.traineeData;
    if (!data) return;

    const { trainee, progress, assignments } = data;
    const banner = $("trainee-progress-banner");
    banner.className = `progress-hero ${progress.passed ? "passed" : ""}`;

    const passedCta = progress.passed
      ? `<button type="button" class="btn btn-lg" style="background:#fef3c7;color:#92400e;" id="btn-hero-open-cert">🏆 ดู / พิมพ์ใบประกาศนียบัตร</button>`
      : `<button type="button" class="btn btn-outline" style="background:rgba(255,255,255,0.14);color:#fff;border-color:rgba(255,255,255,0.35);" id="btn-hero-open-peers">ดูงานเพื่อนร่วมรุ่น →</button>`;

    banner.innerHTML = `
      <div class="progress-hero-top">
        <div>
          <span class="hero-badge ${progress.passed ? "gold" : ""}">
            ${progress.passed ? "🎉 ผ่านเกณฑ์การอบรมแล้ว" : "📋 กำลังสะสมผลงานการอบรม"}
          </span>
          <h2>สวัสดีคุณ ${esc(trainee.name)} (${esc(trainee.code)})</h2>
          <p>เกณฑ์ที่ Admin กำหนด: <strong>${esc(progress.criteria_label)}</strong></p>
        </div>
        <div>${passedCta}</div>
      </div>

      <div class="progress-bar-wrap" role="progressbar" aria-valuenow="${progress.percent}" aria-valuemin="0" aria-valuemax="100">
        <div class="progress-bar-fill" style="width:${progress.percent}%"></div>
      </div>

      <div class="progress-meta-row">
        <span>ยืนยันแล้ว <strong>${progress.approved_active}</strong> / ${progress.target_count} งานตามเกณฑ์ (ส่งแล้วทั้งหมด ${progress.submitted_active} จาก ${progress.total_active} งาน)</span>
        <span>
          ${progress.pending_active > 0 ? `รอ Admin ตรวจ ${progress.pending_active} งาน` : ""}
          ${progress.revision_active > 0 ? ` • ต้องแก้ไข ${progress.revision_active} งาน` : ""}
          ${progress.passed && progress.certificate ? `เลขที่ใบประกาศฯ: <strong>${esc(formatCertCodeForDisplay(progress.certificate, data.settings))}</strong>` : `${progress.percent}%`}
        </span>
      </div>
    `;

    const certBtn = $("btn-hero-open-cert");
    if (certBtn) certBtn.addEventListener("click", () => switchTab("certificate"));
    const peersBtn = $("btn-hero-open-peers");
    if (peersBtn) peersBtn.addEventListener("click", () => switchTab("peers"));

    const list = $("trainee-assignment-list");
    if (!assignments.length) {
      list.innerHTML = `
        <div class="card empty-state">
          <h3>ยังไม่มีงานที่เปิดรับส่งในขณะนี้</h3>
          <p>กรุณารอผู้ดูแลระบบกำหนดหัวข้องานอบรม</p>
        </div>
      `;
      return;
    }

    list.innerHTML = assignments
      .map((a, idx) => {
        const sub = a.my_submission;
        const status = sub ? sub.status : "missing";
        const isEditing = !sub || status === "revision" || state.editingSubmissionIds.has(a.id);

        const feedbackHtml =
          sub && sub.admin_feedback
            ? `<div class="feedback-banner ${status === "approved" ? "approved" : "revision"}">
                 <strong>ความเห็นจาก Admin:</strong> ${esc(sub.admin_feedback)}
               </div>`
            : "";

        let submissionArea = "";
        if (isEditing) {
          const warnApproved =
            sub && status === "approved"
              ? `<p class="small" style="color:#92400e;margin:0 0 10px;">หมายเหตุ: งานนี้ได้รับการยืนยันแล้ว หากส่งลิงก์ใหม่ ระบบจะเปลี่ยนสถานะเป็น "รอ Admin ยืนยัน" อีกครั้ง</p>`
              : "";
          submissionArea = `
            <div class="submission-box">
              ${warnApproved}
              <form class="submission-form-grid" data-submit-assignment="${a.id}">
                <div class="field">
                  <label for="sub-url-${a.id}">ลิงก์ผลงาน (URL) <span class="req">*</span></label>
                  <input id="sub-url-${a.id}" name="url" type="url" required placeholder="https://docs.google.com/... หรือลิงก์ Figma / Canva" value="${esc(sub ? sub.url : "")}" />
                </div>
                <div class="field">
                  <label for="sub-note-${a.id}">หมายเหตุเพิ่มเติม <span class="hint">(ไม่บังคับ)</span></label>
                  <input id="sub-note-${a.id}" name="note" type="text" placeholder="เช่น สรุปสั้นๆ เกี่ยวกับงานนี้" value="${esc(sub ? sub.note : "")}" />
                </div>
                <div class="action-row">
                  <button type="submit" class="btn btn-primary">${sub ? "ส่งงานอีกครั้ง" : "ส่งงาน"}</button>
                  ${sub && status !== "revision" ? `<button type="button" class="btn btn-ghost btn-sm" data-cancel-edit="${a.id}">ยกเลิก</button>` : ""}
                </div>
              </form>
            </div>
          `;
        } else {
          submissionArea = `
            <div class="submission-box">
              <div class="submitted-summary">
                <div class="stack-sm" style="gap:4px;">
                  <div class="small muted">ลิงก์ที่คุณส่งเมื่อ ${esc(formatDateTime(sub.submitted_at))}</div>
                  <a class="submitted-link" href="${esc(safeUrl(sub.url))}" target="_blank" rel="noopener noreferrer">
                    🔗 ${esc(sub.url)} ↗
                  </a>
                  ${sub.note ? `<div class="small" style="color:var(--text-secondary);">หมายเหตุ: ${esc(sub.note)}</div>` : ""}
                </div>
                <div class="action-row">
                  <a class="btn btn-outline btn-sm" href="${esc(safeUrl(sub.url))}" target="_blank" rel="noopener noreferrer">เปิดลิงก์</a>
                  <button type="button" class="btn btn-ghost btn-sm" data-edit-sub="${a.id}">แก้ไขลิงก์ที่ส่ง</button>
                </div>
              </div>
            </div>
          `;
        }

        return `
          <article class="assignment-card status-${status}">
            <div class="assignment-head">
              <div>
                <h3 class="assignment-title">${idx + 1}. ${esc(a.title)}</h3>
                <div class="tag-row">
                  ${a.is_required ? '<span class="badge badge-required">งานบังคับ</span>' : '<span class="badge badge-optional">งานเสริม</span>'}
                  ${a.due_date ? `<span class="badge badge-missing">กำหนดส่ง ${esc(formatDueDate(a.due_date))}</span>` : ""}
                  <button type="button" class="chip-btn" data-view-peer-assignment="${a.id}">
                    👥 เพื่อนส่งแล้ว ${a.total_submissions} คน
                  </button>
                  ${a.guide_url ? `<a class="chip-btn" style="text-decoration:none;" href="${esc(safeUrl(a.guide_url))}" target="_blank" rel="noopener noreferrer">📄 ดูเอกสาร/ตัวอย่าง ↗</a>` : ""}
                </div>
              </div>
              <div>${statusBadge(status)}</div>
            </div>
            ${a.description ? `<p class="assignment-desc">${esc(a.description)}</p>` : ""}
            ${feedbackHtml}
            ${submissionArea}
          </article>
        `;
      })
      .join("");

    // Bind assignment card actions
    list.querySelectorAll("[data-submit-assignment]").forEach((form) => {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const aid = Number(form.dataset.submitAssignment);
        const url = form.querySelector('input[name="url"]').value.trim();
        const note = form.querySelector('input[name="note"]').value.trim();
        const btn = form.querySelector('button[type="submit"]');
        btn.disabled = true;
        try {
          await api("/api/submissions", {
            method: "POST",
            body: { assignment_id: aid, url, note },
          });
          state.editingSubmissionIds.delete(aid);
          showToast("ส่งงานเรียบร้อยแล้ว! รอผู้ดูแลระบบตรวจสอบและยืนยัน", "success");
          await loadTraineeDashboard();
          renderTraineeDashboard();
        } catch (err) {
          showToast(err.message, "error");
          btn.disabled = false;
        }
      });
    });

    list.querySelectorAll("[data-edit-sub]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.editingSubmissionIds.add(Number(btn.dataset.editSub));
        renderTraineeDashboard();
      });
    });

    list.querySelectorAll("[data-cancel-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.editingSubmissionIds.delete(Number(btn.dataset.cancelEdit));
        renderTraineeDashboard();
      });
    });

    list.querySelectorAll("[data-view-peer-assignment]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.peerFilters.assignment_id = btn.dataset.viewPeerAssignment;
        $("peer-filter-assignment").value = state.peerFilters.assignment_id;
        switchTab("peers");
      });
    });
  }

  // ---------- PEER GALLERY ----------
  async function loadPeers() {
    const params = new URLSearchParams();
    if (state.peerFilters.assignment_id) params.set("assignment_id", state.peerFilters.assignment_id);
    if (state.peerFilters.status) params.set("status", state.peerFilters.status);
    if (state.peerFilters.q.trim()) params.set("q", state.peerFilters.q.trim());
    const qs = params.toString() ? `?${params.toString()}` : "";
    state.peerData = await api(`/api/peers${qs}`);
  }

  function renderPeers() {
    const data = state.peerData;
    if (!data) return;

    // Populate assignment dropdown preserving selection
    const sel = $("peer-filter-assignment");
    const currentVal = state.peerFilters.assignment_id;
    sel.innerHTML =
      '<option value="">ทุกหัวข้องาน</option>' +
      data.assignments.map((a) => `<option value="${a.id}">${esc(a.title)}</option>`).join("");
    sel.value = currentVal;

    $("peers-subtitle").textContent = data.allow_peer_view_pending
      ? "สำรวจและเรียนรู้จากลิงก์ผลงานที่เพื่อนร่วมรุ่นส่งเข้ามาทั้งหมด"
      : "แสดงผลงานเพื่อนร่วมรุ่นที่ได้รับการยืนยันความถูกต้องจาก Admin แล้ว";

    const grid = $("peer-gallery-grid");
    if (!data.items.length) {
      grid.innerHTML = `
        <div class="card empty-state" style="grid-column:1 / -1;">
          <h3>ไม่พบผลงานตามเงื่อนไขที่เลือก</h3>
          <p>ลองเปลี่ยนตัวกรองหัวข้องานหรือคำค้นหา</p>
        </div>
      `;
      return;
    }

    grid.innerHTML = data.items
      .map(
        (item) => `
      <article class="peer-card ${item.is_mine ? "mine" : ""}">
        <div class="peer-author">
          <div class="peer-author-left">
            <div class="peer-avatar">${esc(initials(item.trainee_name))}</div>
            <div>
              <div class="peer-name">
                ${esc(item.trainee_name)}
                ${item.is_mine ? '<span class="badge badge-required" style="margin-left:4px;">คุณ</span>' : ""}
              </div>
              <div class="peer-sub">${esc(item.trainee_code)}${item.trainee_department ? " • " + esc(item.trainee_department) : ""}</div>
            </div>
          </div>
          ${statusBadge(item.status)}
        </div>

        <div class="peer-assignment-tag">${esc(item.assignment_title)}</div>

        <p class="peer-note">${item.note ? esc(item.note) : '<span class="muted">ไม่ได้ระบุหมายเหตุเพิ่มเติม</span>'}</p>

        <div class="peer-footer">
          <span class="small muted">ส่งเมื่อ ${esc(formatDateTime(item.submitted_at))}</span>
          <a class="btn btn-primary btn-sm" href="${esc(safeUrl(item.url))}" target="_blank" rel="noopener noreferrer">
            เปิดดูผลงาน ↗
          </a>
        </div>
      </article>
    `
      )
      .join("");
  }

  // ---------- CERTIFICATE ----------
  function getActiveCertificatePayload() {
    if (state.previewCertData) return state.previewCertData;
    if (state.user?.role === "trainee" && state.traineeData) {
      return {
        trainee: state.traineeData.trainee,
        progress: state.traineeData.progress,
        settings: state.traineeData.settings,
      };
    }
    return null;
  }

  function renderCertificateView() {
    const payload = getActiveCertificatePayload();
    if (!payload) return;
    const { trainee, progress, settings } = payload;

    const backBtn = $("btn-back-to-matrix");
    backBtn.classList.toggle("hidden", state.user?.role !== "admin");

    if (!progress.passed || !progress.certificate) {
      $("certificate-stage").classList.add("hidden");
      $("btn-print-cert").classList.add("hidden");
      $("btn-download-cert-png").classList.add("hidden");
      const box = $("certificate-locked-box");
      box.classList.remove("hidden");
      const remaining = Math.max(0, progress.target_count - progress.approved_active);
      box.innerHTML = `
        <div style="font-size:2.4rem;">🔒</div>
        <h3>ใบประกาศนียบัตรยังไม่ปลดล็อก</h3>
        <p style="max-width:520px;margin:0 auto 14px;">
          เกณฑ์ที่ Admin กำหนด: <strong>${esc(progress.criteria_label)}</strong><br/>
          ขณะนี้คุณผ่านการยืนยันแล้ว <strong>${progress.approved_active}</strong> งาน
          ${remaining > 0 ? `(ขาดอีก ${remaining} งาน)` : "(กรุณารอการยืนยันงานบังคับให้ครบ)"}
        </p>
        <button type="button" class="btn btn-primary" id="btn-go-submit-work">กลับไปส่งงานของฉัน</button>
      `;
      $("btn-go-submit-work").addEventListener("click", () => switchTab("trainee-assignments"));
      return;
    }

    $("certificate-locked-box").classList.add("hidden");
    $("certificate-stage").classList.remove("hidden");
    $("btn-print-cert").classList.remove("hidden");
    $("btn-download-cert-png").classList.remove("hidden");

    const useTemplate = settings.cert_mode === "template" && Boolean(settings.template_url);
    $("certificate-paper").classList.toggle("hidden", useTemplate);
    $("certificate-template-paper").classList.toggle("hidden", !useTemplate);

    const displayCertCode = formatCertCodeForDisplay(progress.certificate, settings);
    const verifyUrl = buildCertificateVerifyUrl(progress.certificate);

    if (useTemplate) {
      const cfg = settings.cert_template_config || {};
      const font = cfg.font_family || "Sarabun";
      $("cert-template-bg").src = settings.template_url;
      applyOverlayStyle($("cert-overlay-name"), cfg.name, font, trainee.name);
      const codePrefix = cfg.cert_code?.label_prefix ?? "เลขที่ ";
      applyOverlayStyle($("cert-overlay-code"), cfg.cert_code, font, `${codePrefix}${displayCertCode}`);
      applyQrOverlayStyle($("cert-overlay-qr"), $("cert-overlay-qr-img"), $("cert-overlay-qr-caption"), cfg.qr, verifyUrl);
      return;
    }

    $("cert-org-name").textContent = settings.organization_name || "หน่วยงานจัดการอบรม";
    $("cert-recipient-name").textContent = trainee.name;
    $("cert-recipient-meta").textContent = [
      `รหัสผู้เข้าอบรม ${trainee.code}`,
      trainee.department ? trainee.department : "",
    ]
      .filter(Boolean)
      .join(" • ");
    $("cert-course-name").textContent = settings.course_title || "หลักสูตรการอบรม";
    const issuedText = formatThaiLongDate(progress.certificate.issued_at);
    $("cert-issued-date").textContent = settings.cert_thai_digits ? toThaiDigits(issuedText) : issuedText;
    $("cert-code-value").textContent = displayCertCode;
    const approvedText = settings.cert_thai_digits ? toThaiDigits(progress.approved_active) : progress.approved_active;
    $("cert-criteria-note").textContent = `ผ่านการยืนยัน ${approvedText} งานตามเกณฑ์`;
    $("cert-signer-name").textContent = settings.signer_name || "ผู้ดูแลหลักสูตร";
    $("cert-signer-title").textContent = settings.signer_title || "ผู้อำนวยการหลักสูตร";

    // Standard Certificate bottom-edge QR Code
    const stdQrWrap = $("cert-std-qr-wrap");
    const showStdQr = settings.cert_show_qr !== false && typeof window.SimpleQR !== "undefined";
    stdQrWrap.classList.toggle("hidden", !showStdQr);
    if (showStdQr) {
      $("cert-std-qr-img").src = window.SimpleQR.toSvgDataUrl(verifyUrl, 2, "#0f172a", "#ffffff");
    }

    // School logo or fallback default seal
    const logoImg = $("cert-logo-img");
    const defaultSeal = $("cert-default-seal");
    if (settings.logo_url) {
      logoImg.src = settings.logo_url;
      logoImg.classList.remove("hidden");
      defaultSeal.classList.add("hidden");
    } else {
      logoImg.removeAttribute("src");
      logoImg.classList.add("hidden");
      defaultSeal.classList.remove("hidden");
    }

    // Director signature image
    const sigImg = $("cert-sig-img");
    if (settings.signature_url) {
      sigImg.src = settings.signature_url;
      sigImg.classList.remove("hidden");
    } else {
      sigImg.removeAttribute("src");
      sigImg.classList.add("hidden");
    }
  }

  function resolveThaiFontStack(fontFamily) {
    const f = fontFamily || "Sarabun";
    return `"${f}", "Sarabun", "IBM Plex Sans Thai", "Sukhumvit Set", sans-serif`;
  }

  function applyOverlayStyle(el, fieldCfg, fontFamily, text) {
    if (!el || !fieldCfg) return;
    if (fieldCfg.enabled === false) {
      el.classList.add("hidden");
      return;
    }
    el.classList.remove("hidden");
    el.textContent = text;
    const align = fieldCfg.align || "center";
    const tx = align === "center" ? "-50%" : align === "right" ? "-100%" : "0%";
    el.style.left = `${fieldCfg.x}%`;
    el.style.top = `${fieldCfg.y}%`;
    el.style.transform = `translate(${tx}, -50%)`;
    el.style.fontSize = `${fieldCfg.size}cqw`;
    el.style.color = fieldCfg.color || "#0f172a";
    el.style.fontWeight = fieldCfg.bold ? "700" : "400";
    el.style.fontFamily = resolveThaiFontStack(fontFamily);
    el.style.textAlign = align;
  }

  function applyQrOverlayStyle(wrapEl, imgEl, capEl, qrCfg, verifyUrl) {
    if (!wrapEl || !imgEl) return;
    const cfg = qrCfg || { enabled: true, x: 91, y: 87, size: 9.5, show_caption: true, caption: "สแกนตรวจสอบ" };
    if (cfg.enabled === false || typeof window.SimpleQR === "undefined") {
      wrapEl.classList.add("hidden");
      return;
    }
    wrapEl.classList.remove("hidden");
    wrapEl.style.left = `${cfg.x ?? 91}%`;
    wrapEl.style.top = `${cfg.y ?? 87}%`;
    wrapEl.style.width = `${cfg.size ?? 9.5}cqw`;
    imgEl.src = window.SimpleQR.toSvgDataUrl(verifyUrl, 2, "#0f172a", "#ffffff");
    if (capEl) {
      const cap = (cfg.caption ?? "สแกนตรวจสอบ").trim();
      const showCap = cfg.show_caption !== false && Boolean(cap);
      capEl.classList.toggle("hidden", !showCap);
      capEl.textContent = cap;
    }
  }

  function loadImageAsync(url) {
    return new Promise((resolve) => {
      if (!url) return resolve(null);
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }

  function drawImageContained(ctx, img, centerX, bottomY, maxW, maxH, alignBottom = false) {
    const iw = img.naturalWidth || img.width || 1;
    const ih = img.naturalHeight || img.height || 1;
    const scale = Math.min(maxW / iw, maxH / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    const dx = centerX - dw / 2;
    const dy = alignBottom ? bottomY - dh : bottomY - dh / 2;
    ctx.drawImage(img, dx, dy, dw, dh);
  }

  async function downloadCertificatePng() {
    const payload = getActiveCertificatePayload();
    if (!payload || !payload.progress?.certificate) return;
    const { trainee, progress, settings } = payload;

    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready;
    }

    // Custom Template Image Mode: export at native high resolution of the uploaded template
    if (settings.cert_mode === "template" && settings.template_url) {
      const tplImg = await loadImageAsync(settings.template_url);
      if (!tplImg) {
        showToast("ไม่สามารถโหลดภาพเทมเพลตเกียรติบัตรได้", "error");
        return;
      }
      const canvas = document.createElement("canvas");
      canvas.width = tplImg.naturalWidth || tplImg.width || 1754;
      canvas.height = tplImg.naturalHeight || tplImg.height || 1240;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(tplImg, 0, 0, canvas.width, canvas.height);

      const cfg = settings.cert_template_config || {};
      const fontStack = resolveThaiFontStack(cfg.font_family);

      const drawOverlayField = (fieldCfg, text) => {
        if (!fieldCfg || fieldCfg.enabled === false) return;
        const fontPx = (Number(fieldCfg.size || 3) / 100) * canvas.width;
        ctx.save();
        ctx.font = `${fieldCfg.bold ? 700 : 400} ${fontPx}px ${fontStack}`;
        ctx.fillStyle = fieldCfg.color || "#0f172a";
        ctx.textAlign = fieldCfg.align || "center";
        ctx.textBaseline = "middle";
        const px = (Number(fieldCfg.x || 50) / 100) * canvas.width;
        const py = (Number(fieldCfg.y || 50) / 100) * canvas.height;
        ctx.fillText(text, px, py);
        ctx.restore();
      };

      drawOverlayField(cfg.name, trainee.name);
      const codePrefix = cfg.cert_code?.label_prefix ?? "เลขที่ ";
      const displayCode = formatCertCodeForDisplay(progress.certificate, settings);
      drawOverlayField(cfg.cert_code, `${codePrefix}${displayCode}`);

      // Draw QR-Code onto custom template PNG at native high resolution
      const qrCfg = cfg.qr;
      if (qrCfg && qrCfg.enabled !== false && typeof window.SimpleQR !== "undefined") {
        const verifyUrl = buildCertificateVerifyUrl(progress.certificate);
        const boxW = (Number(qrCfg.size || 9.5) / 100) * canvas.width;
        const pad = 0.0045 * canvas.width;
        const qrDrawSize = Math.max(24, boxW - pad * 2);
        const cap = (qrCfg.caption ?? "สแกนตรวจสอบ").trim();
        const showCap = qrCfg.show_caption !== false && Boolean(cap);
        const capFontPx = 0.0085 * canvas.width;
        const capArea = showCap ? capFontPx * 1.45 : 0;
        const boxH = qrDrawSize + pad * 2 + capArea;
        const cx = (Number(qrCfg.x ?? 91) / 100) * canvas.width;
        const cy = (Number(qrCfg.y ?? 87) / 100) * canvas.height;
        const bx = cx - boxW / 2;
        const by = cy - boxH / 2;

        ctx.save();
        ctx.fillStyle = "rgba(255,255,255,0.96)";
        ctx.fillRect(bx, by, boxW, boxH);
        window.SimpleQR.drawToCanvas(ctx, verifyUrl, bx + pad, by + pad, qrDrawSize, 2, "#0f172a", "#ffffff");
        if (showCap) {
          ctx.fillStyle = "#1e293b";
          ctx.font = `600 ${capFontPx}px ${fontStack}`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(cap, cx, by + pad + qrDrawSize + capArea * 0.55);
        }
        ctx.restore();
      }

      const a = document.createElement("a");
      a.download = `certificate-${trainee.code}.png`;
      a.href = canvas.toDataURL("image/png");
      a.click();
      showToast("ดาวน์โหลดไฟล์ภาพเกียรติบัตร (PNG ความละเอียดต้นฉบับ) แล้ว", "success");
      return;
    }

    const [logoImg, sigImg] = await Promise.all([
      loadImageAsync(settings.logo_url),
      loadImageAsync(settings.signature_url),
    ]);

    const canvas = document.createElement("canvas");
    canvas.width = 1754;
    canvas.height = 1240;
    const ctx = canvas.getContext("2d");

    // Background gradient
    const bg = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
    bg.addColorStop(0, "#fffdf7");
    bg.addColorStop(0.55, "#ffffff");
    bg.addColorStop(1, "#f1f5fe");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Outer navy border
    ctx.strokeStyle = "#1e3a8a";
    ctx.lineWidth = 8;
    ctx.strokeRect(52, 52, canvas.width - 104, canvas.height - 104);

    // Inner gold border
    ctx.strokeStyle = "#d97706";
    ctx.lineWidth = 3;
    ctx.strokeRect(72, 72, canvas.width - 144, canvas.height - 144);

    // Corner accents
    ctx.strokeStyle = "#b45309";
    ctx.lineWidth = 7;
    const corners = [
      [92, 136, 92, 92, 136, 92],
      [canvas.width - 136, 92, canvas.width - 92, 92, canvas.width - 92, 136],
      [92, canvas.height - 136, 92, canvas.height - 92, 136, canvas.height - 92],
      [canvas.width - 136, canvas.height - 92, canvas.width - 92, canvas.height - 92, canvas.width - 92, canvas.height - 136],
    ];
    for (const [x1, y1, x2, y2, x3, y3] of corners) {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.lineTo(x3, y3);
      ctx.stroke();
    }

    // School logo OR default seal circle
    if (logoImg) {
      drawImageContained(ctx, logoImg, canvas.width / 2, 178, 300, 128, false);
    } else {
      ctx.beginPath();
      ctx.arc(canvas.width / 2, 178, 46, 0, Math.PI * 2);
      ctx.fillStyle = "#fef3c7";
      ctx.fill();
      ctx.strokeStyle = "#b45309";
      ctx.lineWidth = 4;
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(canvas.width / 2 - 18, 180);
      ctx.lineTo(canvas.width / 2 - 4, 194);
      ctx.lineTo(canvas.width / 2 + 22, 164);
      ctx.strokeStyle = "#1e3a8a";
      ctx.lineWidth = 7;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke();
    }

    const fontFamily = '"IBM Plex Sans Thai", "Sarabun", "Sukhumvit Set", sans-serif';
    ctx.textAlign = "center";

    // Organization & heading
    ctx.fillStyle = "#334155";
    ctx.font = `600 28px ${fontFamily}`;
    ctx.fillText(settings.organization_name || "หน่วยงานจัดการอบรม", canvas.width / 2, 276);

    ctx.fillStyle = "#b45309";
    ctx.font = `700 22px ${fontFamily}`;
    ctx.fillText("CERTIFICATE OF COMPLETION", canvas.width / 2, 316);

    ctx.fillStyle = "#1e3a8a";
    ctx.font = `700 68px ${fontFamily}`;
    ctx.fillText("ใบประกาศนียบัตร", canvas.width / 2, 396);

    ctx.fillStyle = "#475569";
    ctx.font = `500 28px ${fontFamily}`;
    ctx.fillText("ขอมอบใบประกาศนียบัตรฉบับนี้เพื่อแสดงว่า", canvas.width / 2, 474);

    // Recipient name
    ctx.fillStyle = "#0f172a";
    ctx.font = `700 64px ${fontFamily}`;
    ctx.fillText(trainee.name, canvas.width / 2, 562);

    // Gold underline
    const nameWidth = Math.min(900, Math.max(420, ctx.measureText(trainee.name).width + 90));
    ctx.fillStyle = "#f59e0b";
    ctx.fillRect((canvas.width - nameWidth) / 2, 582, nameWidth, 4);

    const metaText = [`รหัสผู้เข้าอบรม ${trainee.code}`, trainee.department || ""].filter(Boolean).join(" • ");
    ctx.fillStyle = "#64748b";
    ctx.font = `500 24px ${fontFamily}`;
    ctx.fillText(metaText, canvas.width / 2, 626);

    ctx.fillStyle = "#334155";
    ctx.font = `500 28px ${fontFamily}`;
    ctx.fillText("ได้เข้าร่วมการอบรมและส่งผลงานผ่านการประเมินตามเกณฑ์ที่กำหนดครบถ้วนในหลักสูตร", canvas.width / 2, 696);

    // Course title (wrap if long)
    ctx.fillStyle = "#1e3a8a";
    ctx.font = `700 38px ${fontFamily}`;
    const courseLines = wrapCanvasText(ctx, settings.course_title || "หลักสูตรการอบรม", 1320);
    courseLines.forEach((line, i) => {
      ctx.fillText(line, canvas.width / 2, 760 + i * 50);
    });

    const issuedDatePng = formatThaiLongDate(progress.certificate.issued_at);
    ctx.fillStyle = "#334155";
    ctx.font = `600 28px ${fontFamily}`;
    ctx.fillText(
      `ให้ไว้ ณ วันที่ ${settings.cert_thai_digits ? toThaiDigits(issuedDatePng) : issuedDatePng}`,
      canvas.width / 2,
      875
    );

    // Footer left: QR Code + cert code
    const displayCertCodeStd = formatCertCodeForDisplay(progress.certificate, settings);
    const showStdQr = settings.cert_show_qr !== false && typeof window.SimpleQR !== "undefined";
    let textLeftX = 140;
    if (showStdQr) {
      const verifyUrl = buildCertificateVerifyUrl(progress.certificate);
      const qrBoxX = 134;
      const qrBoxY = 984;
      const qrSize = 132;
      ctx.save();
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(qrBoxX - 8, qrBoxY - 8, qrSize + 16, qrSize + 38);
      ctx.strokeStyle = "#cbd5e1";
      ctx.lineWidth = 2;
      ctx.strokeRect(qrBoxX - 8, qrBoxY - 8, qrSize + 16, qrSize + 38);
      window.SimpleQR.drawToCanvas(ctx, verifyUrl, qrBoxX, qrBoxY, qrSize, 2, "#0f172a", "#ffffff");
      ctx.fillStyle = "#334155";
      ctx.font = `600 16px ${fontFamily}`;
      ctx.textAlign = "center";
      ctx.fillText("สแกนตรวจสอบ", qrBoxX + qrSize / 2, qrBoxY + qrSize + 20);
      ctx.restore();
      textLeftX = qrBoxX + qrSize + 34;
    }

    ctx.textAlign = "left";
    ctx.fillStyle = "#64748b";
    ctx.font = `500 20px ${fontFamily}`;
    ctx.fillText("เลขที่ใบประกาศนียบัตร", textLeftX, 1040);
    ctx.fillStyle = "#1e3a8a";
    ctx.font = `700 26px ${fontFamily}`;
    ctx.fillText(displayCertCodeStd, textLeftX, 1078);
    ctx.fillStyle = "#64748b";
    ctx.font = `400 20px ${fontFamily}`;
    const approvedPng = settings.cert_thai_digits ? toThaiDigits(progress.approved_active) : progress.approved_active;
    ctx.fillText(`ผ่านการยืนยัน ${approvedPng} งานตามเกณฑ์`, textLeftX, 1112);

    // Footer right: director signature image + line + name
    ctx.textAlign = "center";
    const sigX = canvas.width - 340;
    if (sigImg) {
      ctx.save();
      ctx.globalCompositeOperation = "multiply";
      drawImageContained(ctx, sigImg, sigX, 1022, 340, 105, true);
      ctx.restore();
    }
    ctx.fillStyle = "#334155";
    ctx.fillRect(sigX - 180, 1030, 360, 2);
    ctx.fillStyle = "#0f172a";
    ctx.font = `700 28px ${fontFamily}`;
    ctx.fillText(settings.signer_name || "ผู้ดูแลหลักสูตร", sigX, 1072);
    ctx.fillStyle = "#475569";
    ctx.font = `500 22px ${fontFamily}`;
    ctx.fillText(settings.signer_title || "ผู้อำนวยการหลักสูตร", sigX, 1106);

    const a = document.createElement("a");
    a.download = `certificate-${trainee.code}.png`;
    a.href = canvas.toDataURL("image/png");
    a.click();
    showToast("ดาวน์โหลดไฟล์ภาพใบประกาศนียบัตร (PNG) แล้ว", "success");
  }

  function wrapCanvasText(ctx, text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return [text];
    const chars = Array.from(text);
    const lines = [];
    let current = "";
    for (const ch of chars) {
      if (ctx.measureText(current + ch).width > maxWidth && current) {
        lines.push(current);
        current = ch;
      } else {
        current += ch;
      }
    }
    if (current) lines.push(current);
    return lines.slice(0, 2);
  }

  // ---------- ADMIN OVERVIEW ----------
  async function loadAdminOverview() {
    const data = await api("/api/admin/overview");
    state.adminData = data;
    applyGlobalBranding(data.settings);
    renderNav();
  }

  function renderAdminReview() {
    const data = state.adminData;
    if (!data) return;

    const { stats, assignments, submissions } = data;
    $("admin-kpi-grid").innerHTML = `
      <div class="kpi-card ${stats.pending_submissions > 0 ? "highlight" : ""}">
        <div class="kpi-label">รอ Admin ยืนยัน</div>
        <div class="kpi-value" style="color:${stats.pending_submissions > 0 ? "#b45309" : "var(--text)"};">${stats.pending_submissions}</div>
        <div class="kpi-sub">ยืนยันแล้ว ${stats.approved_submissions} • แก้ไข ${stats.revision_submissions}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">ผู้เข้าอบรมผ่านเกณฑ์</div>
        <div class="kpi-value" style="color:var(--success);">${stats.passed_trainees} / ${stats.total_trainees}</div>
        <div class="kpi-sub">ปลดล็อกใบประกาศนียบัตรแล้ว</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">หัวข้องานที่เปิดรับส่ง</div>
        <div class="kpi-value" style="color:var(--primary);">${stats.active_assignments}</div>
        <div class="kpi-sub">ทั้งหมดในระบบ ${stats.total_assignments} งาน</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">ยอดส่งงานทั้งหมด</div>
        <div class="kpi-value">${stats.total_submissions}</div>
        <div class="kpi-sub">รวมทุกหัวข้องาน</div>
      </div>
    `;

    // Populate assignment filter
    const sel = $("admin-filter-assignment");
    const curVal = state.adminFilters.assignment_id;
    sel.innerHTML =
      '<option value="">ทุกหัวข้องาน</option>' +
      assignments.map((a) => `<option value="${a.id}">${esc(a.title)}</option>`).join("");
    sel.value = curVal;

    const q = state.adminFilters.q.trim().toLowerCase();
    const filtered = submissions.filter((s) => {
      if (state.adminFilters.status && s.status !== state.adminFilters.status) return false;
      if (state.adminFilters.assignment_id && String(s.assignment_id) !== state.adminFilters.assignment_id) return false;
      if (q) {
        const hay = `${s.trainee_name} ${s.trainee_code} ${s.trainee_department} ${s.assignment_title} ${s.note}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const list = $("admin-review-list");
    if (!filtered.length) {
      list.innerHTML = `
        <div class="card empty-state">
          <h3>ไม่มีรายการงานในหมวดนี้</h3>
          <p>${state.adminFilters.status === "pending" ? "เยี่ยมมาก! ไม่มีงานค้างรอการยืนยันในขณะนี้" : "ลองเปลี่ยนตัวกรองเพื่อดูรายการอื่น"}</p>
        </div>
      `;
      return;
    }

    list.innerHTML = filtered
      .map(
        (s) => `
      <article class="review-card ${s.status}">
        <div class="review-top">
          <div>
            <div class="tag-row" style="margin-bottom:6px;">
              <strong>${esc(s.trainee_name)}</strong>
              <span class="badge badge-optional">${esc(s.trainee_code)}</span>
              ${s.trainee_department ? `<span class="small muted">${esc(s.trainee_department)}</span>` : ""}
            </div>
            <div style="font-weight:600;color:var(--primary);">${esc(s.assignment_title)}</div>
          </div>
          <div style="text-align:right;">
            ${statusBadge(s.status)}
            <div class="small muted" style="margin-top:4px;">ส่งเมื่อ ${esc(formatDateTime(s.submitted_at))}</div>
          </div>
        </div>

        <div class="submission-box">
          <div class="submitted-summary">
            <div class="stack-sm" style="gap:4px;">
              <a class="submitted-link" href="${esc(safeUrl(s.url))}" target="_blank" rel="noopener noreferrer">
                🔗 ${esc(s.url)} ↗
              </a>
              ${s.note ? `<div class="small" style="color:var(--text-secondary);">ข้อความผู้ส่ง: ${esc(s.note)}</div>` : ""}
            </div>
            <a class="btn btn-outline btn-sm" href="${esc(safeUrl(s.url))}" target="_blank" rel="noopener noreferrer">เปิดตรวจงาน ↗</a>
          </div>
        </div>

        <div class="review-actions-bar">
          <input
            type="text"
            class="inline-input"
            id="feedback-input-${s.id}"
            placeholder="ข้อเสนอแนะถึงผู้เข้าอบรม (ไม่บังคับ)..."
            value="${esc(s.admin_feedback || "")}"
          />
          <div class="action-row">
            ${
              s.status !== "approved"
                ? `<button type="button" class="btn btn-success" data-review-id="${s.id}" data-review-status="approved">✓ ยืนยันงานถูกต้อง</button>`
                : `<button type="button" class="btn btn-outline btn-sm" data-review-id="${s.id}" data-review-status="pending">ยกเลิกการยืนยัน</button>`
            }
            ${
              s.status !== "revision"
                ? `<button type="button" class="btn btn-warning" data-review-id="${s.id}" data-review-status="revision">ส่งกลับแก้ไข</button>`
                : ""
            }
          </div>
        </div>
      </article>
    `
      )
      .join("");

    list.querySelectorAll("[data-review-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const subId = Number(btn.dataset.reviewId);
        const status = btn.dataset.reviewStatus;
        const feedback = $(`feedback-input-${subId}`)?.value.trim() || "";
        btn.disabled = true;
        try {
          const res = await api(`/api/admin/submissions/${subId}/review`, {
            method: "POST",
            body: { status, admin_feedback: feedback },
          });
          if (status === "approved") {
            if (res.trainee_progress?.passed) {
              showToast("ยืนยันงานเรียบร้อย! ผู้เข้าอบรมผ่านเกณฑ์และปลดล็อกใบประกาศฯ แล้ว 🎉", "success");
            } else {
              showToast("ยืนยันความถูกต้องของงานเรียบร้อยแล้ว", "success");
            }
          } else if (status === "revision") {
            showToast("ส่งงานกลับให้ผู้เข้าอบรมแก้ไขแล้ว");
          } else {
            showToast("เปลี่ยนสถานะเป็นรอตรวจสอบแล้ว");
          }
          await loadAdminOverview();
          renderAdminReview();
        } catch (err) {
          showToast(err.message, "error");
          btn.disabled = false;
        }
      });
    });
  }

  // ---------- ADMIN ASSIGNMENTS ----------
  function renderAdminAssignments() {
    const assignments = state.adminData?.assignments || [];
    const list = $("admin-assignment-list");

    if (!assignments.length) {
      list.innerHTML = `
        <div class="card empty-state">
          <h3>ยังไม่มีหัวข้องาน</h3>
          <p>กดปุ่ม "+ สร้างงานใหม่" เพื่อกำหนดงานให้ผู้เข้าอบรมส่งลิงก์</p>
        </div>
      `;
      return;
    }

    list.innerHTML = assignments
      .map(
        (a, idx) => `
      <article class="assignment-card" style="${a.is_active ? "" : "opacity:0.72;"}">
        <div class="assignment-head">
          <div>
            <h3 class="assignment-title">${idx + 1}. ${esc(a.title)}</h3>
            <div class="tag-row">
              ${a.is_required ? '<span class="badge badge-required">งานบังคับ</span>' : '<span class="badge badge-optional">งานเสริม</span>'}
              ${a.is_active ? '<span class="badge badge-approved">เปิดรับส่ง</span>' : '<span class="badge badge-inactive">ปิดรับส่ง</span>'}
              ${a.due_date ? `<span class="badge badge-missing">กำหนดส่ง ${esc(formatDueDate(a.due_date))}</span>` : ""}
              <span class="small muted">
                ส่งแล้ว ${a.total_submissions} คน (ยืนยัน ${a.approved_submissions}, รอตรวจ ${a.pending_submissions})
              </span>
            </div>
          </div>
          <div class="action-row">
            <button type="button" class="btn btn-outline btn-sm" data-edit-assignment="${a.id}">แก้ไข</button>
            <button type="button" class="btn btn-danger-outline btn-sm" data-delete-assignment="${a.id}">ลบ</button>
          </div>
        </div>
        ${a.description ? `<p class="assignment-desc">${esc(a.description)}</p>` : ""}
        ${a.guide_url ? `<a class="submitted-link small" href="${esc(safeUrl(a.guide_url))}" target="_blank" rel="noopener noreferrer">📄 ลิงก์ประกอบ: ${esc(a.guide_url)} ↗</a>` : ""}
      </article>
    `
      )
      .join("");

    list.querySelectorAll("[data-edit-assignment]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const found = assignments.find((a) => a.id === Number(btn.dataset.editAssignment));
        if (found) openAssignmentDialog(found);
      });
    });

    list.querySelectorAll("[data-delete-assignment]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const aid = Number(btn.dataset.deleteAssignment);
        const found = assignments.find((a) => a.id === aid);
        if (!confirm(`ยืนยันการลบงาน "${found?.title || ""}" หรือไม่?\n(รายการส่งงานในหัวข้อนี้จะถูกลบไปด้วย)`)) {
          return;
        }
        try {
          await api(`/api/admin/assignments/${aid}`, { method: "DELETE" });
          showToast("ลบหัวข้องานเรียบร้อยแล้ว");
          await loadAdminOverview();
          renderAdminAssignments();
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });
  }

  function openAssignmentDialog(assignment) {
    const dlg = $("dialog-assignment");
    $("dialog-assignment-title").textContent = assignment ? "แก้ไขหัวข้องาน" : "สร้างงานใหม่";
    $("assign-id").value = assignment ? assignment.id : "";
    $("assign-title").value = assignment ? assignment.title : "";
    $("assign-desc").value = assignment ? assignment.description : "";
    $("assign-guide-url").value = assignment ? assignment.guide_url : "";
    $("assign-due-date").value = assignment ? assignment.due_date : "";
    $("assign-required").checked = assignment ? assignment.is_required : true;
    $("assign-active").checked = assignment ? assignment.is_active : true;
    dlg.showModal();
  }

  async function handleSaveAssignment(e) {
    e.preventDefault();
    const id = $("assign-id").value;
    const payload = {
      title: $("assign-title").value.trim(),
      description: $("assign-desc").value.trim(),
      guide_url: $("assign-guide-url").value.trim(),
      due_date: $("assign-due-date").value,
      is_required: $("assign-required").checked,
      is_active: $("assign-active").checked,
    };

    try {
      if (id) {
        await api(`/api/admin/assignments/${id}`, { method: "PUT", body: payload });
        showToast("บันทึกการแก้ไขงานเรียบร้อยแล้ว", "success");
      } else {
        await api("/api/admin/assignments", { method: "POST", body: payload });
        showToast("สร้างงานใหม่เรียบร้อยแล้ว", "success");
      }
      $("dialog-assignment").close();
      await loadAdminOverview();
      renderAdminAssignments();
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  // ---------- ADMIN TRAINEE MATRIX ----------
  function renderAdminMatrix() {
    const data = state.adminData;
    if (!data) return;

    const activeAssignments = data.assignments.filter((a) => a.is_active);
    const trainees = data.trainees;

    if (trainees.length && trainees[0].progress?.criteria_label) {
      $("admin-matrix-criteria-label").textContent = `เกณฑ์ปัจจุบัน: ${trainees[0].progress.criteria_label}`;
    }

    const wrap = $("admin-matrix-wrap");
    if (!trainees.length) {
      wrap.innerHTML = `<div class="empty-state"><h3>ยังไม่มีผู้เข้าอบรมในระบบ</h3></div>`;
      return;
    }

    const headerCells = activeAssignments
      .map((a, i) => `<th title="${esc(a.title)}">งานที่ ${i + 1}${a.is_required ? "*" : ""}</th>`)
      .join("");

    const rowsHtml = trainees
      .map((t) => {
        const prog = t.progress;
        const cells = activeAssignments
          .map((a) => {
            const sub = t.submissions_by_assignment[String(a.id)];
            if (!sub) return `<td><span class="badge badge-missing">—</span></td>`;
            const labelMap = {
              approved: "✓ ผ่าน",
              pending: "⏳ รอตรวจ",
              revision: "↺ แก้ไข",
            };
            return `
              <td>
                <a class="matrix-cell-link" href="${esc(safeUrl(sub.url))}" target="_blank" rel="noopener noreferrer" title="คลิกเปิดลิงก์ผลงาน">
                  <span class="badge badge-${sub.status}">${labelMap[sub.status] || sub.status} ↗</span>
                </a>
              </td>
            `;
          })
          .join("");

        return `
          <tr>
            <td>
              <strong>${esc(t.name)}</strong>
              <div class="small muted">${esc(t.code)}${t.department ? " • " + esc(t.department) : ""}</div>
            </td>
            ${cells}
            <td><strong>${prog.approved_active}</strong> / ${prog.target_count}</td>
            <td>
              ${
                prog.passed
                  ? `<span class="badge badge-approved">🏆 ผ่านการอบรม</span>`
                  : `<span class="badge badge-pending">ยังไม่ครบเกณฑ์</span>`
              }
            </td>
            <td>
              ${
                prog.certificate
                  ? `<div class="action-row" style="gap:6px;">
                       <code>${esc(formatCertCodeForDisplay(prog.certificate, data.settings))}</code>
                       <button type="button" class="btn btn-ghost btn-sm" data-edit-cert="${t.id}" title="แก้ไขเลขที่ใบประกาศนียบัตร">✎ แก้เลขที่</button>
                     </div>`
                  : `<span class="small muted">-</span>`
              }
            </td>
            <td>
              <div class="action-row">
                ${
                  prog.passed
                    ? `<button type="button" class="btn btn-outline btn-sm" data-preview-cert="${t.id}">ดูใบประกาศฯ</button>`
                    : ""
                }
                <button type="button" class="btn btn-ghost btn-sm" data-edit-trainee="${t.id}" title="แก้ไขชื่อ/รหัส">แก้ไข</button>
                <button type="button" class="btn btn-ghost btn-sm" style="color:var(--danger);" data-delete-trainee="${t.id}" title="ลบผู้เข้าอบรม">ลบ</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    wrap.innerHTML = `
      <table class="matrix-table">
        <thead>
          <tr>
            <th>ผู้เข้าอบรม</th>
            ${headerCells}
            <th>ผ่าน/เกณฑ์</th>
            <th>สถานะอบรม</th>
            <th>เลขที่ใบประกาศฯ</th>
            <th>จัดการ</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;

    wrap.querySelectorAll("[data-edit-cert]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const t = trainees.find((x) => x.id === Number(btn.dataset.editCert));
        if (!t || !t.progress?.certificate) return;
        $("edit-cert-trainee-id").value = t.id;
        $("edit-cert-trainee-label").textContent = `ผู้เข้าอบรม: ${t.name} (${t.code})`;
        $("edit-cert-code").value = t.progress.certificate.cert_code || "";
        const isoDate = (t.progress.certificate.issued_at || "").slice(0, 10);
        $("edit-cert-date").value = /^\d{4}-\d{2}-\d{2}$/.test(isoDate) ? isoDate : "";
        $("dialog-cert-edit").showModal();
      });
    });

    wrap.querySelectorAll("[data-preview-cert]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const t = trainees.find((x) => x.id === Number(btn.dataset.previewCert));
        if (!t) return;
        state.previewCertData = {
          trainee: t,
          progress: t.progress,
          settings: data.settings,
        };
        switchTab("certificate");
      });
    });

    wrap.querySelectorAll("[data-edit-trainee]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const t = trainees.find((x) => x.id === Number(btn.dataset.editTrainee));
        if (t) openTraineeDialog(t);
      });
    });

    wrap.querySelectorAll("[data-delete-trainee]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const tid = Number(btn.dataset.deleteTrainee);
        const t = trainees.find((x) => x.id === tid);
        if (!confirm(`ยืนยันการลบข้อมูลผู้เข้าอบรม "${t?.name || ""}" (${t?.code || ""}) หรือไม่?`)) return;
        try {
          await api(`/api/admin/trainees/${tid}`, { method: "DELETE" });
          showToast("ลบข้อมูลผู้เข้าอบรมแล้ว");
          await loadAdminOverview();
          renderAdminMatrix();
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });
  }

  function openTraineeDialog(trainee) {
    $("dialog-trainee-title").textContent = trainee ? "แก้ไขข้อมูลผู้เข้าอบรม" : "เพิ่มรายชื่อผู้เข้าอบรม";
    $("trainee-edit-id").value = trainee ? trainee.id : "";
    $("trainee-edit-code").value = trainee ? trainee.code : "";
    $("trainee-edit-name").value = trainee ? trainee.name : "";
    $("trainee-edit-dept").value = trainee ? trainee.department || "" : "";
    $("dialog-trainee").showModal();
    $("trainee-edit-name").focus();
  }

  async function handleSaveTrainee(e) {
    e.preventDefault();
    const id = $("trainee-edit-id").value;
    const payload = {
      code: $("trainee-edit-code").value.trim(),
      name: $("trainee-edit-name").value.trim(),
      department: $("trainee-edit-dept").value.trim(),
    };
    try {
      if (id) {
        await api(`/api/admin/trainees/${id}`, { method: "PUT", body: payload });
        showToast("บันทึกการแก้ไขข้อมูลผู้เข้าอบรมแล้ว", "success");
      } else {
        const res = await api("/api/admin/trainees", { method: "POST", body: payload });
        showToast(`เพิ่มผู้เข้าอบรม ${res.trainee.name} (${res.trainee.code}) แล้ว`, "success");
      }
      $("dialog-trainee").close();
      await loadAdminOverview();
      renderAdminMatrix();
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function handleImportTrainees(e) {
    e.preventDefault();
    const text = $("import-trainees-text").value.trim();
    if (!text) return;
    try {
      const res = await api("/api/admin/trainees/import", {
        method: "POST",
        body: { text },
      });
      $("dialog-trainee-import").close();
      showToast(`นำเข้ารายชื่อสำเร็จ! เพิ่มใหม่ ${res.added} คน, อัปเดต ${res.updated} คน`, "success");
      await loadAdminOverview();
      renderAdminMatrix();
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  // ---------- ADMIN SETTINGS ----------
  function renderAdminSettings() {
    const s = state.adminData?.settings;
    if (!s) return;

    $("set-criteria-mode").value = s.criteria_mode;
    $("set-criteria-value").value = s.criteria_value;
    $("set-require-mandatory").checked = s.criteria_require_mandatory;
    $("set-allow-peer-pending").checked = s.allow_peer_view_pending;
    $("set-course-title").value = s.course_title || "";
    $("set-org-name").value = s.organization_name || "";
    $("set-signer-name").value = s.signer_name || "";
    $("set-signer-title").value = s.signer_title || "";
    $("set-cert-prefix").value = s.cert_prefix ?? "";
    $("set-cert-suffix").value = s.cert_suffix ?? "";
    $("set-cert-next").value = s.cert_next_number ?? 1;
    $("set-cert-pad").value = String(s.cert_pad_digits ?? 3);
    $("set-cert-thai-digits").checked = Boolean(s.cert_thai_digits);
    $("set-cert-show-qr").checked = s.cert_show_qr !== false;
    $("set-new-password").value = "";

    const isTemplate = s.cert_mode === "template";
    $("radio-cert-mode-template").checked = isTemplate;
    $("radio-cert-mode-standard").checked = !isTemplate;

    populateTemplateEditorControls(s.cert_template_config);
    renderAssetPreviews(s);
    syncCertModeUI();
    updateCriteriaPreview();
    updateCertFormatPreview();
  }

  function populateTemplateEditorControls(cfg) {
    const c = cfg || {};
    const nameCfg = c.name || {};
    const codeCfg = c.cert_code || {};
    const qrCfg = c.qr || {};
    $("tpl-font-family").value = c.font_family || "Sarabun";

    $("tpl-name-enabled").checked = nameCfg.enabled !== false;
    $("tpl-name-x").value = nameCfg.x ?? 50;
    $("tpl-name-y").value = nameCfg.y ?? 46;
    $("tpl-name-size").value = nameCfg.size ?? 4.2;
    $("tpl-name-align").value = nameCfg.align || "center";
    $("tpl-name-color").value = nameCfg.color || "#1e3a8a";
    $("tpl-name-bold").checked = nameCfg.bold !== false;

    $("tpl-code-enabled").checked = codeCfg.enabled !== false;
    $("tpl-code-label").value = codeCfg.label_prefix ?? "เลขที่ ";
    $("tpl-code-x").value = codeCfg.x ?? 82;
    $("tpl-code-y").value = codeCfg.y ?? 14;
    $("tpl-code-size").value = codeCfg.size ?? 1.65;
    $("tpl-code-align").value = codeCfg.align || "center";
    $("tpl-code-color").value = codeCfg.color || "#334155";
    $("tpl-code-bold").checked = Boolean(codeCfg.bold);

    $("tpl-qr-enabled").checked = qrCfg.enabled !== false;
    $("tpl-qr-x").value = qrCfg.x ?? 91;
    $("tpl-qr-y").value = qrCfg.y ?? 87;
    $("tpl-qr-size").value = qrCfg.size ?? 9.5;
    $("tpl-qr-caption").value = qrCfg.caption ?? "สแกนตรวจสอบ";
  }

  function readTemplateConfigFromForm() {
    const qrCap = $("tpl-qr-caption").value ?? "";
    return {
      font_family: $("tpl-font-family").value || "Sarabun",
      name: {
        enabled: $("tpl-name-enabled").checked,
        x: Number($("tpl-name-x").value || 50),
        y: Number($("tpl-name-y").value || 46),
        size: Number($("tpl-name-size").value || 4.2),
        align: $("tpl-name-align").value || "center",
        color: $("tpl-name-color").value || "#1e3a8a",
        bold: $("tpl-name-bold").checked,
      },
      cert_code: {
        enabled: $("tpl-code-enabled").checked,
        label_prefix: $("tpl-code-label").value ?? "",
        x: Number($("tpl-code-x").value || 82),
        y: Number($("tpl-code-y").value || 14),
        size: Number($("tpl-code-size").value || 1.65),
        align: $("tpl-code-align").value || "center",
        color: $("tpl-code-color").value || "#334155",
        bold: $("tpl-code-bold").checked,
      },
      qr: {
        enabled: $("tpl-qr-enabled").checked,
        x: Number($("tpl-qr-x").value || 91),
        y: Number($("tpl-qr-y").value || 87),
        size: Number($("tpl-qr-size").value || 9.5),
        show_caption: Boolean(qrCap.trim()),
        caption: qrCap,
      },
    };
  }

  function syncCertModeUI() {
    const isTemplate = $("radio-cert-mode-template").checked;
    $("standard-cert-fields").classList.toggle("hidden", isTemplate);
    $("template-editor-card").classList.toggle("hidden", !isTemplate);
    if (isTemplate) {
      renderTemplateEditorPreview();
    }
  }

  function renderTemplateEditorPreview() {
    const s = state.adminData?.settings;
    const hasTpl = Boolean(s?.template_url);
    $("template-empty-prompt").classList.toggle("hidden", hasTpl);
    $("template-editor-workspace").classList.toggle("hidden", !hasTpl);
    $("btn-delete-template").classList.toggle("hidden", !hasTpl);
    if (!hasTpl) return;

    const img = $("tpl-editor-img");
    if (img.getAttribute("src") !== s.template_url) {
      img.src = s.template_url;
    }

    const cfg = readTemplateConfigFromForm();
    const prefix = $("set-cert-prefix").value || "";
    const suffix = $("set-cert-suffix").value || "";
    const nextNum = Math.max(1, Number($("set-cert-next").value || 1));
    const pad = Math.min(8, Math.max(1, Number($("set-cert-pad").value || 3)));
    const useThai = $("set-cert-thai-digits").checked;
    const rawSample = `${prefix}${String(nextNum).padStart(pad, "0")}${suffix}`;
    const sampleCode = useThai ? toThaiDigits(rawSample) : rawSample;

    applyOverlayStyle($("tpl-drag-name"), cfg.name, cfg.font_family, "นายสมชาย ใจดี");
    applyOverlayStyle($("tpl-drag-code"), cfg.cert_code, cfg.font_family, `${cfg.cert_code.label_prefix}${sampleCode}`);
    applyQrOverlayStyle(
      $("tpl-drag-qr"),
      $("tpl-drag-qr-img"),
      $("tpl-drag-qr-caption"),
      cfg.qr,
      `${window.location.origin}/?v=1-demo0001`
    );
  }

  function setupTemplateDrag(el, field) {
    let dragging = false;
    let pointerId = null;

    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      dragging = true;
      pointerId = e.pointerId;
      el.classList.add("dragging");
      el.setPointerCapture(pointerId);
    });

    el.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const stage = $("tpl-editor-stage");
      const rect = stage.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      let xPct = ((e.clientX - rect.left) / rect.width) * 100;
      let yPct = ((e.clientY - rect.top) / rect.height) * 100;
      xPct = Math.min(98, Math.max(2, xPct));
      yPct = Math.min(98, Math.max(2, yPct));

      // Gentle magnetic snap to 50% horizontal center
      const snappedCenter = Math.abs(xPct - 50) <= 1.2;
      if (snappedCenter) xPct = 50;
      $("tpl-center-guide").classList.toggle("hidden", !snappedCenter);

      const xRound = Math.round(xPct * 2) / 2;
      const yRound = Math.round(yPct * 2) / 2;

      if (field === "name") {
        $("tpl-name-x").value = xRound;
        $("tpl-name-y").value = yRound;
      } else if (field === "qr") {
        $("tpl-qr-x").value = xRound;
        $("tpl-qr-y").value = yRound;
      } else {
        $("tpl-code-x").value = xRound;
        $("tpl-code-y").value = yRound;
      }
      renderTemplateEditorPreview();
    });

    const stopDrag = () => {
      if (!dragging) return;
      dragging = false;
      el.classList.remove("dragging");
      $("tpl-center-guide").classList.add("hidden");
      if (pointerId !== null) {
        try { el.releasePointerCapture(pointerId); } catch {}
        pointerId = null;
      }
    };

    el.addEventListener("pointerup", stopDrag);
    el.addEventListener("pointercancel", stopDrag);
  }

  function renderAssetPreviews(settings) {
    const logoBox = $("preview-logo-box");
    const delLogo = $("btn-delete-logo");
    if (settings.logo_url) {
      logoBox.innerHTML = `<img src="${esc(settings.logo_url)}" alt="โลโก้โรงเรียน" />`;
      delLogo.classList.remove("hidden");
    } else {
      logoBox.innerHTML = `<span class="small muted">ยังไม่ได้อัปโหลด (ใช้ตรามาตรฐาน)</span>`;
      delLogo.classList.add("hidden");
    }

    const sigBox = $("preview-signature-box");
    const delSig = $("btn-delete-signature");
    if (settings.signature_url) {
      sigBox.innerHTML = `<img src="${esc(settings.signature_url)}" alt="ลายเซ็นผู้อำนวยการ" />`;
      delSig.classList.remove("hidden");
    } else {
      sigBox.innerHTML = `<span class="small muted">ยังไม่ได้อัปโหลดลายเซ็น</span>`;
      delSig.classList.add("hidden");
    }

    renderTemplateEditorPreview();
  }

  function updateCertFormatPreview() {
    const prefix = $("set-cert-prefix").value || "";
    const suffix = $("set-cert-suffix").value || "";
    const nextNum = Math.max(1, Number($("set-cert-next").value || 1));
    const pad = Math.min(8, Math.max(1, Number($("set-cert-pad").value || 3)));
    const useThai = $("set-cert-thai-digits").checked;
    const rawSample = `${prefix}${String(nextNum).padStart(pad, "0")}${suffix}`;
    const sample = useThai ? toThaiDigits(rawSample) : rawSample;
    $("cert-format-live-preview").innerHTML = `ตัวอย่างเลขที่ถัดไป: <strong>${esc(sample)}</strong>`;
    if ($("radio-cert-mode-template").checked) {
      renderTemplateEditorPreview();
    }
  }

  async function handleAssetUpload(kind, event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const maxMb = kind === "template" ? 10 : 4;
    if (file.size > maxMb * 1024 * 1024) {
      showToast(`ไฟล์รูปภาพต้องมีขนาดไม่เกิน ${maxMb} MB`, "error");
      return;
    }
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const res = await api(`/api/admin/assets/${kind}`, {
          method: "POST",
          body: { data_url: reader.result },
        });
        if (state.adminData) state.adminData.settings = res.settings;
        if (kind === "template") {
          $("radio-cert-mode-template").checked = true;
          $("radio-cert-mode-standard").checked = false;
          syncCertModeUI();
        }
        renderAssetPreviews(res.settings);
        const msgMap = {
          logo: "อัปโหลดโลโก้โรงเรียนเรียบร้อยแล้ว",
          signature: "อัปโหลดรูปลายเซ็นผู้อำนวยการเรียบร้อยแล้ว",
          template: "อัปโหลดภาพเทมเพลตเกียรติบัตรเรียบร้อยแล้ว! ลากวางตำแหน่งข้อความได้เลย",
        };
        showToast(msgMap[kind] || "อัปโหลดเรียบร้อยแล้ว", "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    };
    reader.readAsDataURL(file);
  }

  async function handleAssetDelete(kind) {
    const labelMap = {
      logo: "โลโก้โรงเรียน",
      signature: "ลายเซ็นผู้อำนวยการ",
      template: "ภาพเทมเพลตเกียรติบัตร",
    };
    const label = labelMap[kind] || "รูปภาพ";
    if (!confirm(`ต้องการลบ${label}หรือไม่?`)) return;
    try {
      const res = await api(`/api/admin/assets/${kind}`, { method: "DELETE" });
      if (state.adminData) state.adminData.settings = res.settings;
      if (kind === "template") {
        $("radio-cert-mode-standard").checked = true;
        $("radio-cert-mode-template").checked = false;
        syncCertModeUI();
      }
      renderAssetPreviews(res.settings);
      showToast(`ลบ${label}แล้ว`);
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function handleRenumberAllCerts() {
    if (
      !confirm(
        "ยืนยันการรันเลขที่ใบประกาศนียบัตรใหม่ให้ผู้เข้าอบรมที่ผ่านเกณฑ์ทั้งหมดตามรูปแบบที่ตั้งค่าไว้ตอนนี้หรือไม่?"
      )
    ) {
      return;
    }
    try {
      // Save current settings first so the latest prefix/suffix/next_number are applied
      await saveSettingsPayload(false);
      const res = await api("/api/admin/certificates/renumber", { method: "POST", body: {} });
      showToast(`รันเลขที่ใบประกาศนียบัตรใหม่เรียบร้อยแล้ว (${res.renumbered} คน)`, "success");
      await loadAdminOverview();
      renderAdminSettings();
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function handleSaveIndividualCert(e) {
    e.preventDefault();
    const tid = Number($("edit-cert-trainee-id").value);
    const cert_code = $("edit-cert-code").value.trim();
    const dateVal = $("edit-cert-date").value;
    const issued_at = dateVal ? `${dateVal}T09:00:00+07:00` : "";
    try {
      await api(`/api/admin/trainees/${tid}/certificate`, {
        method: "PUT",
        body: { cert_code, issued_at },
      });
      $("dialog-cert-edit").close();
      showToast(`บันทึกเลขที่ใบประกาศฯ "${cert_code}" เรียบร้อยแล้ว`, "success");
      await loadAdminOverview();
      renderAdminMatrix();
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  function updateCriteriaPreview() {
    const mode = $("set-criteria-mode").value;
    const val = Math.max(1, Number($("set-criteria-value").value || 1));
    const reqMand = $("set-require-mandatory").checked;
    const activeCount = state.adminData?.stats?.active_assignments || 0;
    const requiredCount = (state.adminData?.assignments || []).filter((a) => a.is_active && a.is_required).length;

    const valWrap = $("criteria-value-wrap");
    const valLabel = $("criteria-value-label");
    if (mode === "all_active") {
      valWrap.classList.add("hidden");
    } else {
      valWrap.classList.remove("hidden");
      valLabel.textContent =
        mode === "min_percent"
          ? "ร้อยละขั้นต่ำที่ต้องผ่านการยืนยัน (%)"
          : "จำนวนงานขั้นต่ำที่ต้องผ่านการยืนยัน (งาน)";
    }

    let text = "";
    if (mode === "all_active") {
      text = `ผู้เข้าอบรมต้องส่งงานและได้รับการยืนยันครบทุกงานที่เปิดอยู่ (ปัจจุบัน ${activeCount} งาน)`;
    } else if (mode === "min_percent") {
      const pct = Math.min(100, val);
      const needed = activeCount > 0 ? Math.max(1, Math.ceil((activeCount * pct) / 100)) : 0;
      text = `ผู้เข้าอบรมต้องผ่านการยืนยันอย่างน้อย ${pct}% (คิดเป็น ${needed} จาก ${activeCount} งานที่เปิดอยู่)`;
    } else {
      const needed = Math.min(activeCount || val, val);
      text = `ผู้เข้าอบรมต้องผ่านการยืนยันอย่างน้อย ${needed} งาน (จาก ${activeCount} งานที่เปิดอยู่)`;
    }
    if (reqMand) {
      text += ` และต้องผ่านงานบังคับครบทั้ง ${requiredCount} งาน`;
    }

    $("criteria-live-preview").innerHTML = `<strong>ตัวอย่างเกณฑ์ที่จะใช้คำนวณ:</strong> ${esc(text)}`;
  }

  async function saveSettingsPayload(showNotification = true) {
    const courseTitle = $("set-course-title").value.trim();
    if (!courseTitle) {
      $("set-course-title").focus();
      throw new Error("กรุณากรอกชื่อหลักสูตร / โครงการอบรม");
    }
    const payload = {
      criteria_mode: $("set-criteria-mode").value,
      criteria_value: Number($("set-criteria-value").value || 1),
      criteria_require_mandatory: $("set-require-mandatory").checked,
      allow_peer_view_pending: $("set-allow-peer-pending").checked,
      course_title: courseTitle,
      organization_name: $("set-org-name").value.trim(),
      signer_name: $("set-signer-name").value.trim(),
      signer_title: $("set-signer-title").value.trim(),
      cert_prefix: $("set-cert-prefix").value,
      cert_suffix: $("set-cert-suffix").value,
      cert_next_number: Number($("set-cert-next").value || 1),
      cert_pad_digits: Number($("set-cert-pad").value || 3),
      cert_thai_digits: $("set-cert-thai-digits").checked,
      cert_show_qr: $("set-cert-show-qr").checked,
      cert_mode: $("radio-cert-mode-template").checked ? "template" : "standard",
      cert_template_config: readTemplateConfigFromForm(),
      new_password: $("set-new-password").value,
    };
    await api("/api/admin/settings", { method: "PUT", body: payload });
    $("set-new-password").value = "";
    if (showNotification) {
      showToast("บันทึกเกณฑ์และการตั้งค่าเรียบร้อยแล้ว! ระบบคำนวณสถานะผู้เข้าอบรมใหม่ทันที", "success");
    }
  }

  async function handleSaveSettings(e) {
    e.preventDefault();
    const btns = Array.from($("form-admin-settings").querySelectorAll('button[type="submit"]'));
    btns.forEach((b) => (b.disabled = true));
    try {
      await saveSettingsPayload(true);
      await loadAdminOverview();
      renderAdminSettings();
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      btns.forEach((b) => (b.disabled = false));
    }
  }

  // Start app
  document.addEventListener("DOMContentLoaded", bootstrap);
})();
