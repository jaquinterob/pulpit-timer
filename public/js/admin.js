(() => {
  const STORAGE_KEY = "pulpit-admin-token";
  const REFRESH_MS = 3000;

  const loginCard = document.querySelector("#login-card");
  const loginForm = document.querySelector("#login-form");
  const adminUser = document.querySelector("#admin-user");
  const adminPassword = document.querySelector("#admin-password");
  const loginError = document.querySelector("#login-error");

  const adminPanel = document.querySelector("#admin-panel");
  const logoutButton = document.querySelector("#logout-button");
  const panelError = document.querySelector("#panel-error");
  const roomsList = document.querySelector("#rooms-list");
  const emptyRooms = document.querySelector("#empty-rooms");
  const emptyList = document.querySelector("#empty-list");
  const purgeInactiveButton = document.querySelector("#purge-inactive-button");
  const warmupBody = document.querySelector("#warmup-body");
  const adminStatus = document.querySelector("#admin-status");
  const towerUpdated = document.querySelector("#tower-updated");

  let token = null;
  try {
    token = localStorage.getItem(STORAGE_KEY);
  } catch {
    token = null;
  }

  let refreshTimer = null;

  function setToken(nextToken) {
    token = nextToken;
    try {
      if (nextToken) localStorage.setItem(STORAGE_KEY, nextToken);
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      // sin localStorage
    }
  }

  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set("Content-Type", "application/json");
    if (token) headers.set("Authorization", `Bearer ${token}`);

    const response = await fetch(path, { ...options, headers });
    let data = {};
    try {
      data = await response.json();
    } catch {
      data = {};
    }

    if (!response.ok) {
      const error = new Error(data.error || "Error de conexión con el servidor.");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function setText(selector, value) {
    document.querySelector(selector).textContent = value;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function plural(count, one, many) {
    return `${count} ${count === 1 ? one : many}`;
  }

  function formatDuration(ms) {
    const minutes = Math.floor(Math.max(0, Number(ms) || 0) / 60_000);
    if (minutes < 1) return "menos de un minuto";
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} h ${minutes % 60} min`;
    return plural(Math.floor(hours / 24), "día", "días");
  }

  function formatClock(ms) {
    const total = Math.max(0, Math.ceil(Number(ms) / 1000));
    const minutes = Math.floor(total / 60);
    return `${String(minutes).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  }

  function deviceLabel(ua) {
    const label = visitorLabel(ua);
    return label === "Aviso automático" ? "Dispositivo sin identificar" : label;
  }

  function visitorLabel(ua) {
    const value = String(ua || "");
    if (/iPhone|iPad/i.test(value)) return "iPhone o iPad";
    if (/Android/i.test(value)) return "Android";
    if (/Mozilla/i.test(value)) return "Computador";
    return "Aviso automático";
  }

  function setStatus(text, live) {
    adminStatus.textContent = text;
    adminStatus.classList.toggle("is-live", live);
    adminStatus.classList.toggle("is-locked", !live);
  }

  function showLogin() {
    stopRefresh();
    document.body.classList.add("is-gate");
    loginCard.hidden = false;
    loginCard.style.display = "";
    adminPanel.hidden = true;
    adminPanel.classList.add("is-hidden");
    logoutButton.hidden = true;
    towerUpdated.textContent = "";
    setStatus("Bloqueado", false);
  }

  function showPanel() {
    document.body.classList.remove("is-gate");
    loginCard.hidden = true;
    loginCard.style.display = "none";
    adminPanel.hidden = false;
    adminPanel.classList.remove("is-hidden");
    logoutButton.hidden = false;
    loadTower();
    stopRefresh();
    refreshTimer = setInterval(loadTower, REFRESH_MS);
  }

  function stopRefresh() {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }

  function roomState(room) {
    if (room.isRunning) return "En curso";
    if (room.remainingMs <= 0) return "Tiempo terminado";
    return room.remainingMs < room.durationMs ? "En pausa" : "Lista para iniciar";
  }

  // Lo que conviene saber de una sala, en palabras; vacío si todo está normal.
  function roomNotices(room) {
    const notices = [];
    if (!room.inactive && room.displays === 0) notices.push("Falta conectar la pantalla del púlpito.");
    if (!room.inactive && room.controls === 0) {
      notices.push("El control no está conectado. El tiempo sigue, pero nadie puede cambiarlo.");
    }
    if (room.isBlank) notices.push("La pantalla del púlpito está oculta.");
    if (room.message) notices.push(`Mensaje en pantalla: “${room.message}”`);
    return notices;
  }

  function actionButton(label, onClick) {
    const button = element("button", "tower-kick", label);
    button.type = "button";
    button.addEventListener("click", () => onClick(button));
    return button;
  }

  function renderRoom(room, devices) {
    const card = element("article", "tower-room");

    const top = element("div", "tower-room-top");
    const name = element("div", "tower-room-name");
    name.append(
      element("strong", "", room.wardName || "Sin nombre"),
      element("span", "tower-room-pin", `Código ${room.pin}`),
    );
    const time = element("div", "tower-room-time");
    time.append(
      element("strong", "", formatClock(room.remainingMs)),
      element("span", "", `de ${formatClock(room.durationMs)}`),
    );
    top.append(
      name,
      element("span", `tower-badge${room.isRunning ? " is-running" : ""}`, roomState(room)),
      time,
    );
    card.append(top);

    for (const notice of roomNotices(room)) card.append(element("p", "tower-room-notice", notice));

    const seen = {};
    for (const device of devices) {
      const kind = device.role === "control" ? "Control" : "Pantalla del púlpito";
      seen[kind] = (seen[kind] || 0) + 1;
      const repeated = devices.filter((item) => item.role === device.role).length > 1;
      const role = repeated ? `${kind} ${seen[kind]}` : kind;
      const row = element("div", "tower-device");
      row.append(
        element("strong", "", role),
        element("span", "", `${deviceLabel(device.ua)} · conectado hace ${formatDuration(device.connectedForMs)}`),
        actionButton("Desconectar", (button) => kickConnection(device.id, role, button)),
      );
      card.append(row);
    }

    const foot = element("div", "tower-room-foot");
    foot.append(
      element("span", "", `Creada hace ${formatDuration(room.ageMs)}`),
      actionButton(room.inactive ? "Eliminar" : "Cerrar sala", (button) => deleteRoom(room, button)),
    );
    card.append(foot);
    return card;
  }

  function renderTower(data) {
    const { server, socket, rooms, connections, warmup } = data;
    const inUse = rooms.filter((room) => !room.inactive);
    const empty = rooms.filter((room) => room.inactive);
    const devicesIn = (pin) =>
      connections
        .filter((item) => item.pin === pin)
        .sort((a, b) => String(a.role).localeCompare(String(b.role)));

    setText("#stat-rooms", inUse.length);
    setText("#stat-rooms-detail", `de ${socket.maxRooms} permitidas al mismo tiempo`);
    setText("#stat-devices", socket.controls + socket.displays);
    setText(
      "#stat-devices-detail",
      `${plural(socket.controls, "control", "controles")} · ${plural(socket.displays, "pantalla", "pantallas")}`,
    );
    setText("#stat-server", "Funcionando");
    setText("#stat-uptime", `encendido hace ${formatDuration(server.uptimeSec * 1000)}`);
    towerUpdated.textContent = `Actualizado ${new Date(data.generatedAt).toLocaleTimeString("es-CO")}`;

    roomsList.replaceChildren(
      ...(inUse.length
        ? inUse.map((room) => renderRoom(room, devicesIn(room.pin)))
        : [element("p", "tower-empty", "Nadie está usando el temporizador en este momento.")]),
    );
    emptyRooms.hidden = empty.length === 0;
    setText("#empty-count", empty.length);
    emptyList.replaceChildren(...empty.map((room) => renderRoom(room, [])));

    setText("#fact-env", server.env === "production" ? "Publicado" : "Local (pruebas)");
    setText("#fact-memory", `${server.memory.rssMb} MB`);
    setText("#fact-idle", socket.idle);
    setText("#fact-warmup", warmup.total);
    warmupBody.replaceChildren(
      ...warmup.recent.map((entry) => {
        const row = element("tr");
        row.append(
          element("td", "mono", new Date(entry.at).toLocaleTimeString("es-CO")),
          element("td", "", visitorLabel(entry.ua)),
          element("td", "mono", entry.ip),
        );
        return row;
      }),
    );
  }

  async function loadTower() {
    try {
      const data = await api("/api/admin/tower");
      renderTower(data);
      setStatus("En vivo", true);
      panelError.textContent = "";
    } catch (error) {
      if (error.status === 401 || /no autorizado|expir/i.test(String(error.message))) {
        setToken(null);
        showLogin();
        loginError.textContent = "Tu sesión expiró. Vuelve a entrar.";
        return;
      }
      setStatus("Sin conexión", false);
      panelError.textContent = "No se pudo actualizar. Los datos pueden estar viejos; reintentando…";
    }
  }

  async function kickConnection(socketId, role, button) {
    if (!window.confirm(`¿Desconectar este dispositivo (${role})? Podrá volver a entrar.`)) return;
    button.disabled = true;
    panelError.textContent = "";
    try {
      await api("/api/admin/kick", {
        method: "POST",
        body: JSON.stringify({ socketId }),
      });
      await loadTower();
    } catch (error) {
      button.disabled = false;
      panelError.textContent = error.message;
    }
  }

  async function deleteRoom(room, button) {
    const { pin } = room;
    const confirmText = room.inactive
      ? `¿Eliminar la sala vacía ${pin}?`
      : `¿Cerrar la sala ${pin}? Se desconectan ${plural(room.sockets, "dispositivo", "dispositivos")} ` +
        "y el temporizador se quita de la pantalla del púlpito. El celular de control podrá volver a abrirla.";
    if (!window.confirm(confirmText)) return;

    button.disabled = true;
    panelError.textContent = "";
    try {
      await api("/api/admin/rooms/delete", {
        method: "POST",
        body: JSON.stringify({ pin }),
      });
      await loadTower();
    } catch (error) {
      button.disabled = false;
      panelError.textContent = error.message;
    }
  }

  async function purgeInactive() {
    if (!window.confirm("¿Eliminar todas las salas vacías?")) return;
    purgeInactiveButton.disabled = true;
    try {
      await api("/api/admin/rooms/purge-inactive", { method: "POST" });
      await loadTower();
    } catch (error) {
      panelError.textContent = error.message;
    }
    purgeInactiveButton.disabled = false;
  }

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    loginError.textContent = "";
    try {
      const data = await api("/api/admin/login", {
        method: "POST",
        body: JSON.stringify({
          user: adminUser.value.trim(),
          password: adminPassword.value,
        }),
      });
      setToken(data.token);
      adminPassword.value = "";
      showPanel();
    } catch (error) {
      loginError.textContent = error.message;
    }
  });

  purgeInactiveButton.addEventListener("click", purgeInactive);

  logoutButton.addEventListener("click", async () => {
    try {
      await api("/api/admin/logout", { method: "POST" });
    } catch {
      // ignore
    }
    setToken(null);
    showLogin();
  });

  if (token) showPanel();
  else showLogin();
})();
