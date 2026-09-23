// popup.js -- a thin view over the service worker's database plus the
// settings in chrome.storage.sync. It holds nothing important: the popup can
// be dismissed mid-click at any time.
(() => {
  const $ = (id) => document.getElementById(id);
  const send = (msg) => new Promise((r) => chrome.runtime.sendMessage(msg, (res) => r(res || { ok: false })));

  let tab = null, status = null, settings = null, host = "";

  async function init() {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    settings = await MG.settingsGet();
    host = MG.domainOf(tab.url || "");

    $("master").checked = settings.enabled;
    const siteDisabled = (settings.disabledSites || []).some((d) => host === d || host.endsWith("." + d));
    $("siteoff").checked = siteDisabled;
    $("toolbarMode").value = settings.toolbarMode;
    $("sitehost").textContent = host || "this site";
    renderColors();
    renderSwitchState();

    if (settings.enabled) await refresh();
    send({ type: "STATS" }).then((r) => {
      if (!r.ok) return;
      const s = r.stats;
      $("stats").textContent =
        `${MG.fmtNum(s.pages)} pages · ${MG.fmtNum(s.highlights)} highlights` +
        (s.usage ? ` · ${MG.fmtBytes(s.usage)}` : "");
    });
  }

  // The master switch hides the whole page-specific pane; the per-site switch
  // only dims it, because the site toggle itself has to stay reachable.
  function renderSwitchState() {
    const on = $("master").checked;
    const siteOff = $("siteoff").checked;

    $("masterLabel").textContent = on ? "On" : "Off";
    $("masterSub").textContent = on
      ? (siteOff ? `Paused on ${host}` : "Highlighting and saving active")
      : "Dormant on every page";
    $("offnote").hidden = on;
    $("main").hidden = !on;

    $("main").classList.toggle("dim", on && siteOff);
    // Keep the site toggle clickable even while the rest of the pane is dimmed.
    $("siteoff").closest(".row").style.cssText = (on && siteOff)
      ? "opacity:1;pointer-events:auto;position:relative;z-index:1"
      : "";

    $("state").textContent = !on ? "Off" : siteOff ? "Off here" : (status?.page ? "Saved" : "Not saved");
    $("state").style.borderColor = !on || siteOff ? "var(--line)" : status?.page ? "var(--good)" : "var(--line)";
  }

  async function refresh() {
    status = await send({ type: "PAGE_STATUS", url: tab.url, tabId: tab.id });
    if (!status.ok) return;

    const info = status.info || {};
    $("title").textContent = status.page?.title || info.title || tab.title || tab.url;
    $("domain").textContent = host;

    if (!status.capturable) {
      $("warn").hidden = false;
      $("warn").textContent = "Browser-internal pages can't be saved or highlighted.";
      $("save").disabled = true;
    } else if (status.sensitive) {
      $("warn").hidden = false;
      $("warn").textContent = "This looks like a sensitive site (banking, mail, health). Saving is blocked by default.";
      $("save").textContent = "Save anyway";
      $("save").dataset.force = "1";
    }

    const bits = [];
    if (info.wordCount) bits.push(`${MG.fmtNum(info.wordCount)} words · ~${info.readMinutes} min`);
    if (status.page) {
      bits.push(`saved ${MG.fmtWhen(status.page.savedAt)}`);
      if (status.page.assetCount) bits.push(`${status.page.assetCount} images offline`);
      if (status.page.quality && status.page.quality !== "good") bits.push(`extraction: ${status.page.quality}`);
    }
    $("meta").innerHTML = bits.map((b) => `<span class="chip">${MG.escapeHtml(b)}</span>`).join("");

    if (status.page) {
      $("save").textContent = "Update";
      $("save").classList.remove("primary");
      $("open").hidden = false;
    }
    renderHighlights(status.highlights || []);
    renderSwitchState();
  }

  function renderColors() {
    $("colors").innerHTML = "";
    MG.COLORS.forEach((c) => {
      const b = document.createElement("button");
      b.className = "sw";
      b.style.background = c.dot;
      b.title = c.label;
      b.setAttribute("aria-pressed", String(c.id === settings.defaultColor));
      b.onclick = async () => {
        settings.defaultColor = c.id;
        await MG.settingsSet({ defaultColor: c.id });
        renderColors();
      };
      $("colors").appendChild(b);
    });
  }

  function renderHighlights(list) {
    if (!list.length) {
      $("hls").innerHTML = `<div class="empty">No highlights here yet. Select text on the page${settings.toolbarMode === "manual" ? " and press Alt+H" : ", or press Alt+H"}.</div>`;
      return;
    }
    list.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
    $("hls").innerHTML = `<div class="tiny muted" style="margin-bottom:6px">${list.length} highlight${list.length === 1 ? "" : "s"} on this page</div>`;
    for (const h of list) {
      const row = document.createElement("div");
      row.className = "hl";
      row.innerHTML =
        `<span class="dot" style="background:var(--${h.color});margin-top:5px"></span>
         <div class="txt">${MG.escapeHtml(h.exact.length > 130 ? h.exact.slice(0, 130) + "…" : h.exact)}
           ${h.note ? `<div class="note">${MG.escapeHtml(h.note)}</div>` : ""}</div>
         <button class="btn ghost tiny" data-del="${h.id}" title="Delete">×</button>`;
      row.querySelector(".txt").onclick = () => {
        chrome.tabs.sendMessage(tab.id, { type: "SCROLL_TO", id: h.id });
        window.close();
      };
      row.querySelector("[data-del]").onclick = async (e) => {
        e.stopPropagation();
        await send({ type: "DELETE_HIGHLIGHT", id: h.id, tabId: tab.id });
        chrome.tabs.sendMessage(tab.id, { type: "RELOAD_HIGHLIGHTS" });
        refresh();
      };
      $("hls").appendChild(row);
    }
  }

  // ---- switches ---------------------------------------------------------
  // Writing to chrome.storage.sync is all that's needed: every content script
  // and the service worker watch it, so the change lands in all open tabs at
  // once with no reload.
  $("master").onchange = async () => {
    settings.enabled = $("master").checked;
    await MG.settingsSet({ enabled: settings.enabled });
    renderSwitchState();
    if (settings.enabled) refresh();
  };

  $("siteoff").onchange = async () => {
    const list = new Set(settings.disabledSites || []);
    if ($("siteoff").checked) list.add(host);
    else {
      // Clear the host and any parent domain that was covering it.
      for (const d of [...list]) if (host === d || host.endsWith("." + d)) list.delete(d);
    }
    settings.disabledSites = [...list];
    await MG.settingsSet({ disabledSites: settings.disabledSites });
    renderSwitchState();
  };

  $("toolbarMode").onchange = async () => {
    settings.toolbarMode = $("toolbarMode").value;
    await MG.settingsSet({ toolbarMode: settings.toolbarMode });
  };

  $("save").onclick = async () => {
    $("save").disabled = true;
    $("save").textContent = "Saving…";
    const r = await send({ type: "SAVE_PAGE", tabId: tab.id, force: $("save").dataset.force === "1" });
    $("save").disabled = false;
    if (!r.ok) {
      $("warn").hidden = false;
      $("warn").textContent = r.error;
      $("save").textContent = r.needsConfirm ? "Save anyway" : "Retry";
      if (r.needsConfirm) $("save").dataset.force = "1";
      return;
    }
    $("save").textContent = "Saved ✓";
    setTimeout(() => window.close(), 550);
  };

  $("open").onclick = () => send({ type: "OPEN_LIBRARY", pageId: status.page.id }).then(() => window.close());
  $("library").onclick = () => send({ type: "OPEN_LIBRARY" }).then(() => window.close());

  init();
})();
