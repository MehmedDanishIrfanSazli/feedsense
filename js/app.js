(() => {
  "use strict";
  const cfg = window.FEEDSENSE_CONFIG,
    $ = (id) => document.getElementById(id);
  let sb = null,
    mq = null,
    session = null,
    chartLevel = null,
    chartActivity = null,
    events = [],
    samples = [],
    lastTelemetryAt = 0,
    lastMotor = "OFF",
    lastLockout = false,
    lastMode = null,
    lastCommandAt = 0,
    lastSensorSave = 0,
    knownEventIds = new Set();
  const supabaseConfigured = () =>
    cfg.supabaseUrl.startsWith("https://") &&
    !cfg.supabaseAnonKey.startsWith("PASTE_");
  const toast = (message) => {
    const el = $("toast");
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.remove("show"), 4500);
  };
  const time = (iso) => (iso ? new Date(iso).toLocaleString() : "Never");
  const escapeHtml = (str) =>
    String(str).replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  function showApp(on) {
    $("loginView").classList.toggle("hidden", on);
    $("appView").classList.toggle("hidden", !on);
    if (on) {
      $("userEmail").textContent = session?.user?.email || "";
      loadHistory();
      loadSamples();
      initCharts();
    } else {
      disconnect();
    }
  }
  function view(name) {
    ["dashboard", "history", "settings"].forEach((x) =>
      $(x + "View").classList.toggle("hidden", x !== name),
    );
    document
      .querySelectorAll("[data-view]")
      .forEach((b) => b.classList.toggle("active", b.dataset.view === name));
    $("pageTitle").textContent = {
      dashboard: "Overview",
      history: "Feeding History",
      settings: "Settings",
    }[name];
    if (name === "history") loadHistory();
  }
  async function initAuth() {
    if (!supabaseConfigured()) {
      $("loginHint").textContent =
        "Setup required: edit js/config.js with your Supabase project URL and anon key, then run database/schema.sql in Supabase.";
      return;
    }
    try {
      sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
      const {
        data: { session: s },
      } = await sb.auth.getSession();
      session = s;
      showApp(!!session);
      sb.auth.onAuthStateChange((_event, s) => {
        const changed = !!session !== !!s;
        session = s;
        if (changed) showApp(!!s);
      });
    } catch (e) {
      $("loginHint").textContent = "Supabase setup error: " + e.message;
    }
  }
  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!sb) return toast("Configure Supabase first.");
    const btn = e.target.querySelector("button");
    btn.disabled = true;
    try {
      const { data, error } = await sb.auth.signInWithPassword({
        email: $("email").value.trim(),
        password: $("password").value,
      });
      if (error) throw error;
      session = data.session;
      showApp(true);
      toast("Signed in successfully");
    } catch (err) {
      toast("Sign in failed: " + err.message);
    } finally {
      btn.disabled = false;
    }
  });
  $("signOut").onclick = async () => {
    if (sb) await sb.auth.signOut();
    session = null;
    showApp(false);
  };
  document
    .querySelectorAll("[data-view]")
    .forEach((el) => el.addEventListener("click", () => view(el.dataset.view)));
  $("connectShortcut").onclick = () => view("settings");
  function badge(id, label, cls) {
    const el = $(id);
    el.textContent = label;
    el.className = "pill " + cls;
  }
  function updateMotorIndicator() {
    const live = !!mq?.connected && !!lastTelemetryAt && Date.now() - lastTelemetryAt <= 12000;
    const indicator = $("motorIndicator");
    const label = $("motorIndicatorText");
    indicator.className = "motor-indicator " + (!live ? "unknown" : lastMotor === "ON" ? "running" : "stopped");
    label.textContent = !live ? "STATUS UNKNOWN" : lastMotor === "ON" ? "MOTOR RUNNING" : "MOTOR STOPPED";
    $("motorState").textContent = !live ? "Unknown" : lastMotor === "ON" ? "Running" : "Stopped";
  }
  function disconnect() {
    if (mq) {
      mq.end(true);
      mq = null;
    }
    lastTelemetryAt = 0;
    badge("mqttBadge", "Broker disconnected", "neutral");
    $("brokerText").textContent = "Disconnected";
    updateModeControls();
    updateMotorIndicator();
  }
  $("mqttForm").onsubmit = (e) => {
    e.preventDefault();
    if (!session) return toast("Please sign in first");
    if (!window.mqtt)
      return toast("MQTT.js failed to load. Check internet access.");
    disconnect();
    const url = $("mqttUrl").value.trim(),
      username = $("mqttUsername").value.trim(),
      password = $("mqttPassword").value;
    if (!url.startsWith("wss://")) return toast("Use a secure wss:// URL");
    try {
      mq = window.mqtt.connect(url, {
        clientId: "feedsense_web_" + Math.random().toString(16).slice(2, 10),
        username,
        password,
        protocolVersion: 4,
        clean: true,
        connectTimeout: 12000,
        reconnectPeriod: 4000,
      });
      mq.on("connect", () => {
        badge("mqttBadge", "Broker connected", "good");
        $("brokerText").textContent = "Connected";
        updateMotorIndicator();
        mq.subscribe(
          [cfg.topics.status, cfg.topics.events],
          { qos: 0 },
          (err) => {
            if (err) toast("Topic subscription failed: " + err.message);
            else toast("Connected to EMQX");
          },
        );
      });
      mq.on("message", onMessage);
      mq.on("error", (err) => {
        badge("mqttBadge", "Connection error", "bad");
        $("brokerText").textContent = "Error";
        updateMotorIndicator();
        console.warn("MQTT:", err.message);
      });
      mq.on("close", () => {
        badge("mqttBadge", "Broker disconnected", "neutral");
        $("brokerText").textContent = "Disconnected";
        updateMotorIndicator();
      });
      $("mqttPassword").value = "";
    } catch (err) {
      toast("MQTT error: " + err.message);
    }
  };
  $("disconnectMqtt").onclick = disconnect;
  function onMessage(topic, bytes, packet) {
    let data;
    try {
      data = JSON.parse(bytes.toString());
    } catch {
      console.warn("Invalid JSON message");
      return;
    }
    if (topic === cfg.topics.status) telemetry(data, !!packet?.retain);
    else if (topic === cfg.topics.events && !packet?.retain) feedingEvent(data);
  }
  function telemetry(d, retained = false) {
    const distance = Number(d.distance),
      level = Number(d.level),
      valid =
        Number.isFinite(distance) &&
        distance > 0 &&
        Number.isFinite(level) &&
        level >= 0 &&
        level <= 100;
    // Retained status is useful for display, but does not prove the ESP32 is online.
    if (!retained) lastTelemetryAt = Date.now();
    badge("deviceBadge", retained ? "Last saved device reading" : "Device telemetry received", retained ? "warn" : "good");
    $("lastSeen").textContent = retained ? "Last retained reading (time unknown)" : new Date().toLocaleTimeString();
    lastMotor = d.motor === "ON" ? "ON" : "OFF";
    lastLockout = d.lockout === true;
    lastMode = d.mode === "manual" || d.mode === "auto" ? d.mode : null;
    updateModeControls();
    updateMotorIndicator();
    $("lockoutValue").textContent = lastLockout ? "Active" : "No";
    $("lockoutState").textContent = lastLockout
      ? "Safety lockout active"
      : "Safety cutoff monitored by ESP32";
    $("distanceValue").textContent = valid
      ? distance.toFixed(1) + " cm"
      : "Sensor error";
    $("foodLevel").textContent = valid ? Math.round(level) + "%" : "--%";
    $("levelFill").style.width = valid ? level + "%" : "0%";
    $("sensorInfo").textContent = valid
      ? (retained ? "Estimated tray food level · Last saved reading (not live)" : "Estimated tray food level · Live reading")
      : "Sensor reading invalid — check hardware";
    if (valid) {
      samples.push({ time: new Date(), level });
      if (samples.length > 30) samples.shift();
      updateCharts();
      if (!retained && Date.now() - lastSensorSave > 60000) {
        lastSensorSave = Date.now();
        saveReading(level, distance);
      }
    }
  }
  async function saveReading(level, distance) {
    if (!sb || !session) return;
    const { error } = await sb
      .from("sensor_readings")
      .insert({
        user_id: session.user.id,
        device_id: cfg.deviceId,
        level_percent: Math.round(level),
        distance_cm: distance,
      });
    if (error) console.warn("Reading not saved:", error.message);
  }
  async function feedingEvent(d) {
    if (d.type !== "dispense_completed" && d.type !== "dispense_failed") return;
    const id = String(d.event_id || "");
    if (!id) {
      console.warn("Feeding event missing event_id");
      return;
    }
    if (knownEventIds.has(id)) return;
    knownEventIds.add(id);
    const entry = {
      event_id: id,
      device_id: cfg.deviceId,
      source: d.source === "automatic" ? "automatic" : "manual",
      duration_ms: Number.isFinite(Number(d.duration_ms))
        ? Math.max(0, Math.round(Number(d.duration_ms)))
        : null,
      result: d.result === "success" ? "success" : "failed",
      created_at: new Date().toISOString(),
    };
    events.unshift(entry);
    renderEvents();
    updateCharts();
    if (sb && session) {
      const { error } = await sb
        .from("feeding_events")
        .upsert(
          { ...entry, user_id: session.user.id },
          { onConflict: "user_id,event_id" },
        );
      if (error) toast("Could not save feeding event: " + error.message);
      else toast("Feeding event saved");
    }
  }
  function updateModeControls() {
    const live = !!mq?.connected && !!lastTelemetryAt && Date.now() - lastTelemetryAt <= 12000;
    const manual = lastMode === "manual";
    const auto = lastMode === "auto";
    $("modeState").textContent = manual ? "Manual Mode" : auto ? "Auto Mode" : "Mode unknown";
    $("modeState").className = "pill " + (manual || auto ? "good" : "neutral");
    $("manualModeBtn").classList.toggle("selected-mode", manual);
    $("autoModeBtn").classList.toggle("selected-mode", auto);
    $("manualModeBtn").disabled = !live || manual;
    $("autoModeBtn").disabled = !live || auto;
    $("dispenseBtn").disabled = !live || !manual || lastLockout || lastMotor === "ON";
    $("stopBtn").disabled = !live || !manual;
    $("resetBtn").disabled = !live || !lastLockout;
    $("modeHelp").textContent = manual
      ? "Manual: use Motor ON / OFF. The 15-second safety cutoff still applies."
      : auto ? "Automatic: the ESP32 uses the ultrasonic sensor to control the relay."
      : "Waiting for firmware that reports its operating mode.";
  }
  setInterval(() => { updateModeControls(); updateMotorIndicator(); }, 1500);
  function sendCommand(cmd) {
    if (!mq?.connected) return toast("Connect to EMQX first.");
    if (!lastTelemetryAt || Date.now() - lastTelemetryAt > 12000)
      return toast("No fresh ESP32 telemetry. Command not sent.");
    if ((cmd === "ON" || cmd === "OFF") && lastMode !== "manual")
      return toast("Switch to Manual Mode first.");
    if (cmd === "ON" && (lastLockout || lastMotor === "ON"))
      return toast("Dispensing unavailable: motor running or safety lockout.");
    if (cmd === "ON" && Date.now() - lastCommandAt < 10000)
      return toast("Please wait before sending another dispense command.");
    if (
      cmd === "ON" &&
      !confirm(
        "Start a dispensing cycle? The ESP32 controls the motor and must enforce a safe stop.",
      )
    )
      return;
    if (
      cmd === "RESET" &&
      !confirm(
        "Reset the lockout only after checking the feeder and its cause. Continue?",
      )
    )
      return;
    mq.publish(cfg.topics.cmd, cmd, { qos: 0, retain: false }, (err) => {
      if (err) return toast("Command send failed: " + err.message);
      if (cmd === "ON") lastCommandAt = Date.now();
      $("commandStatus").textContent =
        "Sent " +
        cmd +
        " at " +
        new Date().toLocaleTimeString() +
        ". Awaiting updated device status; delivery does not confirm motor action.";
      toast("MQTT command published: " + cmd);
    });
  }
  $("manualModeBtn").onclick = () => sendCommand("MODE_MANUAL");
  $("autoModeBtn").onclick = () => sendCommand("MODE_AUTO");
  $("dispenseBtn").textContent = "▶ Motor ON";
  $("dispenseBtn").onclick = () => sendCommand("ON");
  $("stopBtn").onclick = () => sendCommand("OFF");
  $("resetBtn").onclick = () => sendCommand("RESET");
  async function loadHistory() {
    if (!sb || !session) return;
    const { data, error } = await sb
      .from("feeding_events")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(250);
    if (error) {
      $("dbStatus").textContent = "Database error: " + error.message;
      return;
    }
    events = data || [];
    events.forEach((e) => knownEventIds.add(e.event_id));
    $("dbStatus").textContent =
      "Connected to Supabase. Database queries working.";
    renderEvents();
    updateCharts();
  }
  async function loadSamples() {
    if (!sb || !session) return;
    const { data, error } = await sb
      .from("sensor_readings")
      .select("level_percent,created_at")
      .order("created_at", { ascending: false })
      .limit(30);
    if (!error && data) {
      samples = data
        .reverse()
        .map((d) => ({ time: new Date(d.created_at), level: d.level_percent }));
      updateCharts();
    }
  }
  function renderEvents() {
    const row = (e) =>
      `<div class="event"><div><b>${e.source === "automatic" ? "Automatic feeding" : "Manual feeding"}</b><small>${escapeHtml(time(e.created_at))} · ${escapeHtml(e.event_id)}</small></div><div><strong>${escapeHtml(e.result)}</strong><small>${e.duration_ms == null ? "Duration unknown" : (e.duration_ms / 1000).toFixed(1) + " sec"}</small></div></div>`;
    $("historyList").innerHTML = events.length
      ? events.map(row).join("")
      : "No feeding events recorded yet.";
    $("recentEvents").innerHTML = events.length
      ? events.slice(0, 5).map(row).join("")
      : "No confirmed feeding events yet.";
    const today = new Date().toDateString();
    $("todayCount").textContent = events.filter(
      (e) =>
        e.result === "success" &&
        new Date(e.created_at).toDateString() === today,
    ).length;
    $("lastFeeding").textContent = events.length
      ? new Date(events[0].created_at).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        })
      : "No records";
  }
  function initCharts() {
    if (!window.Chart) return;
    const common = {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
    };
    if (!chartLevel)
      chartLevel = new Chart($("levelChart"), {
        type: "line",
        data: {
          labels: [],
          datasets: [
            {
              data: [],
              borderColor: "#21845b",
              backgroundColor: "#ccebd8",
              tension: 0.35,
              fill: true,
              pointRadius: 2,
            },
          ],
        },
        options: { ...common, scales: { y: { min: 0, max: 100 } } },
      });
    if (!chartActivity)
      chartActivity = new Chart($("activityChart"), {
        type: "bar",
        data: {
          labels: [],
          datasets: [{ data: [], backgroundColor: "#2b9065", borderRadius: 5 }],
        },
        options: {
          ...common,
          scales: { y: { beginAtZero: true, ticks: { precision: 0 } } },
        },
      });
    updateCharts();
  }
  function updateCharts() {
    if (chartLevel) {
      chartLevel.data.labels = samples.map((s) =>
        s.time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      );
      chartLevel.data.datasets[0].data = samples.map((s) => s.level);
      chartLevel.update();
    }
    if (chartActivity) {
      const days = Array.from({ length: 7 }, (_, i) => {
        const d = new Date();
        d.setHours(0, 0, 0, 0);
        d.setDate(d.getDate() - (6 - i));
        return d;
      });
      chartActivity.data.labels = days.map((d) =>
        d.toLocaleDateString([], { weekday: "short" }),
      );
      chartActivity.data.datasets[0].data = days.map(
        (d) =>
          events.filter(
            (e) =>
              e.result === "success" &&
              new Date(e.created_at).toDateString() === d.toDateString(),
          ).length,
      );
      chartActivity.update();
    }
  }
  $("refreshHistory").onclick = loadHistory;
  $("mqttUrl").value = cfg.mqttUrl;
  $("mqttUsername").value = "feedsense_web";
  setInterval(() => {
    if (lastTelemetryAt && Date.now() - lastTelemetryAt > 12000) {
      badge("deviceBadge", "Device data stale", "bad");
      $("sensorInfo").textContent = "No fresh readings from ESP32";
    }
  }, 3000);
  initAuth();
})();
