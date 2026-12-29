(function exposeTimerTools() {
  function cleanPin(value) {
    return String(value ?? "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 12);
  }

  function formatTime(milliseconds) {
    const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (hours > 0) {
      return [hours, minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":");
    }

    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }

  let warmupTimeoutIds = [];

  function clearWarmupKeepAlive() {
    for (const id of warmupTimeoutIds) clearTimeout(id);
    warmupTimeoutIds = [];
  }

  // Tras usar la app, mantiene despierto Render Free ~70 min (10 pings cada 7 min).
  function startWarmupKeepAlive({
    intervalMs = 7 * 60 * 1000,
    times = 10,
    path = "/api/warmup",
  } = {}) {
    clearWarmupKeepAlive();
    const url = path.startsWith("http") ? path : `${window.location.origin}${path}`;

    for (let index = 0; index < times; index += 1) {
      const id = setTimeout(() => {
        fetch(url, { cache: "no-store", credentials: "omit" }).catch(() => {});
      }, index * intervalMs);
      warmupTimeoutIds.push(id);
    }
  }

  // Últimas salas controladas en este dispositivo, la más reciente primero. En
  // localStorage para que sobrevivan a cerrar la app (sessionStorage se borraba).
  const CONTROL_ROOMS_KEY = "pulpit-control-rooms";
  const CONTROL_ROOMS_LIMIT = 5;

  function readStoredControlRooms() {
    try {
      const saved = JSON.parse(localStorage.getItem(CONTROL_ROOMS_KEY));
      return Array.isArray(saved) ? saved.filter((room) => room?.pin && room?.token) : [];
    } catch {
      return [];
    }
  }

  function readStoredControlToken(pin) {
    const clean = cleanPin(pin);
    return readStoredControlRooms().find((room) => room.pin === clean)?.token || "";
  }

  function storeControlToken(pin, token) {
    const clean = cleanPin(pin);
    if (!clean || !token) return;
    const others = readStoredControlRooms().filter((room) => room.pin !== clean);
    try {
      localStorage.setItem(
        CONTROL_ROOMS_KEY,
        JSON.stringify([{ pin: clean, token }, ...others].slice(0, CONTROL_ROOMS_LIMIT)),
      );
    } catch {
      // sin localStorage
    }
  }

  const BRANDING_KEY = "pulpit-branding";

  // Textos de la última sala; solo sirven para reabrir esa misma sala.
  function readStoredBranding(pin) {
    try {
      const saved = JSON.parse(localStorage.getItem(BRANDING_KEY));
      if (saved?.pin === pin) return saved;
      return { wardName: localStorage.getItem("pulpit-ward-name") || "" };
    } catch {
      return {};
    }
  }

  function storeBranding(pin, branding) {
    try {
      localStorage.setItem(BRANDING_KEY, JSON.stringify({ ...branding, pin }));
    } catch {
      // sin localStorage
    }
  }

  function createTimerClient({ onState, onConnection, onKicked, role = "display" }) {
    const socket = io();
    let pin = null;
    let controlToken = null;
    let clientRole = role === "control" ? "control" : "display";
    let state = null;
    let serverOffset = 0;
    let joined = false;
    let rejoinTimer = 0;
    let kick = {};

    function receiveState(nextState) {
      state = nextState;
      serverOffset = nextState.serverNow - Date.now();
      onState?.(nextState);
    }

    function createRoom(options = {}) {
      const theme =
        options.theme === "dark" || options.theme === "light"
          ? options.theme
          : readThemePreference();
      return new Promise((resolve) => {
        socket.emit("room:create", { theme }, (result) => {
          if (result?.ok) {
            pin = result.pin;
            controlToken = result.controlToken;
            clientRole = "control";
            joined = true;
            storeControlToken(pin, controlToken);
            receiveState(result.state);
            startWarmupKeepAlive();
          }
          resolve(result);
        });
      });
    }

    function join(nextPin, options = {}) {
      pin = cleanPin(nextPin);
      const nextRole = options.role === "control" ? "control" : "display";
      controlToken =
        nextRole === "control"
          ? String(options.controlToken || readStoredControlToken(pin) || "")
          : null;
      clientRole = nextRole;

      return new Promise((resolve) => {
        // Con límite de tiempo: si la conexión se corta a mitad, se puede reintentar.
        socket.timeout(10_000).emit(
          "room:join",
          {
            pin,
            role: nextRole,
            controlToken: controlToken || undefined,
            // Permite recrear la sala si el servidor se reinició: con el último
            // estado, o al abrir la app, con el tema y los textos guardados aquí.
            state:
              nextRole !== "control"
                ? undefined
                : joined
                  ? state
                  : { theme: readThemePreference(), branding: readStoredBranding(pin) },
          },
          (error, result) => {
            if (error) {
              resolve({ ok: false, error: "Sin conexión con el servidor. Intenta de nuevo." });
              return;
            }
            if (result?.ok) {
              pin = result.pin;
              clientRole = result.role;
              joined = true;
              if (result.controlToken) {
                controlToken = result.controlToken;
                storeControlToken(pin, controlToken);
              }
              receiveState(result.state);
              startWarmupKeepAlive();
            }
            resolve(result);
          },
        );
      });
    }

    function leave() {
      joined = false;
      clearTimeout(rejoinTimer);
      return new Promise((resolve) => {
        socket.emit("room:leave", () => {
          // Conserva el token guardado para poder volver a la misma sala.
          pin = null;
          controlToken = null;
          state = null;
          resolve({ ok: true });
        });
      });
    }

    // Tras reconectar solo está "en línea" si de verdad volvió a su sala. La
    // pantalla reintenta mientras el control recrea la sala.
    async function rejoin() {
      const result = await join(pin, { role: clientRole, controlToken });
      if (!joined || !socket.connected) return;
      onConnection?.(Boolean(result?.ok));
      if (!result?.ok) rejoinTimer = setTimeout(rejoin, 2000);
    }

    socket.on("connect", () => {
      clearTimeout(rejoinTimer);
      if (joined) rejoin();
      else onConnection?.(true);
    });
    socket.on("server:kick", (payload) => {
      kick = {
        reason: String(payload?.reason || "Desconectado por el administrador."),
        roomClosed: Boolean(payload?.roomClosed),
      };
    });
    socket.on("disconnect", (reason) => {
      clearTimeout(rejoinTimer);
      onConnection?.(false);
      // Si el servidor lo sacó, vuelve a conectarse pero sin entrar a la sala.
      if (reason !== "io server disconnect") return;
      joined = false;
      socket.connect();
      onKicked?.(kick);
    });
    socket.on("timer:state", receiveState);

    return {
      socket,
      createRoom,
      join,
      leave,
      getPin: () => pin,
      getRole: () => clientRole,
      getControlToken: () => controlToken,
      getState: () => state,
      getRemaining: () => {
        if (!state) return 0;
        if (!state.isRunning || state.endsAt === null) return state.remainingMs;
        return Math.max(0, state.endsAt - (Date.now() + serverOffset));
      },
    };
  }

  function renderTimer({ client, timerElement, labelElement }) {
    let previousText = "";

    function frame() {
      const state = client.getState();
      if (state) {
        const remaining = client.getRemaining();
        const text = formatTime(remaining);
        if (text !== previousText) {
          timerElement.textContent = text;
          previousText = text;
        }

        const finished = remaining <= 0;
        timerElement.classList.toggle("timer-finished", finished);
        labelElement.textContent = finished
          ? "Tiempo terminado"
          : state.isRunning
            ? "En curso"
            : remaining < state.durationMs
              ? "En pausa"
              : "Listo para iniciar";
      }

      requestAnimationFrame(frame);
    }

    requestAnimationFrame(frame);
  }

  function updateConnectionBadge(element, connected) {
    if (!element) return;
    const label = connected ? "En línea" : "Sin conexión";
    element.textContent = label;
    element.title = label;
    element.setAttribute("aria-label", label);
    element.classList.toggle("status-online", connected);
    element.classList.toggle("status-offline", !connected);
  }

  function pinFromUrl() {
    return cleanPin(new URLSearchParams(window.location.search).get("pin"));
  }

  // Sala que quedó guardada en el ícono instalado del púlpito.
  function iconPinFromUrl() {
    return cleanPin(new URLSearchParams(window.location.search).get("sala"));
  }

  function shouldCreateFromUrl() {
    const params = new URLSearchParams(window.location.search);
    return params.get("create") === "1";
  }

  function wardFromUrl() {
    return String(new URLSearchParams(window.location.search).get("ward") ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
  }

  const UNIT_PLACEHOLDER = "Tu unidad";

  function normalizeUnitText(value, maxLength = 60) {
    return String(value ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLength);
  }

  function displayUnitLabel(value) {
    return normalizeUnitText(value, 60) || UNIT_PLACEHOLDER;
  }

  let shareOrigin = window.location.origin;

  function isLoopbackHost(hostname) {
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  }

  function isPrivateHost(hostname) {
    return (
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(hostname)
    );
  }

  function normalizeShareOrigin(origin) {
    try {
      const url = new URL(origin);
      if (isLoopbackHost(url.hostname) || isPrivateHost(url.hostname)) {
        url.protocol = "http:";
      }
      return url.origin;
    } catch {
      return String(origin || "").replace(/^https:/i, "http:");
    }
  }

  async function prepareShareOrigin() {
    shareOrigin = normalizeShareOrigin(window.location.origin);

    try {
      const response = await fetch("/api/warmup");
      if (!response.ok) return shareOrigin;
      const data = await response.json();
      const lanOrigin = Array.isArray(data.lanOrigins) ? data.lanOrigins[0] : "";
      const currentHost = new URL(shareOrigin).hostname;
      if (lanOrigin && isLoopbackHost(currentHost)) {
        shareOrigin = normalizeShareOrigin(lanOrigin);
      }
    } catch {
      // conservar origin actual
    }
    return shareOrigin;
  }

  function getShareOrigin() {
    return normalizeShareOrigin(shareOrigin || window.location.origin);
  }

  function displayShareUrl(pin) {
    const clean = cleanPin(pin);
    if (!clean) return "";
    return `${getShareOrigin()}/display?pin=${encodeURIComponent(clean)}`;
  }

  const ENTRY_SEEN_KEY = "pulpit-entry-seen";

  function hasSeenEntry() {
    try {
      return localStorage.getItem(ENTRY_SEEN_KEY) === "1";
    } catch {
      return false;
    }
  }

  function markEntrySeen() {
    try {
      localStorage.setItem(ENTRY_SEEN_KEY, "1");
    } catch {
      // sin localStorage
    }
  }

  const THEME_PREFERENCE_KEY = "pulpit-theme";
  const DISPLAY_PIN_KEY = "pulpit-display-pin";

  function readThemePreference() {
    try {
      return localStorage.getItem(THEME_PREFERENCE_KEY) === "dark" ? "dark" : "light";
    } catch {
      return "light";
    }
  }

  function storeThemePreference(theme) {
    try {
      localStorage.setItem(
        THEME_PREFERENCE_KEY,
        theme === "dark" ? "dark" : "light",
      );
    } catch {
      // sin localStorage
    }
  }

  function readStoredDisplayPin() {
    try {
      return cleanPin(localStorage.getItem(DISPLAY_PIN_KEY));
    } catch {
      return "";
    }
  }

  function storeDisplayPin(pin) {
    const clean = cleanPin(pin);
    try {
      if (clean) localStorage.setItem(DISPLAY_PIN_KEY, clean);
      else localStorage.removeItem(DISPLAY_PIN_KEY);
    } catch {
      // sin localStorage
    }
  }

  function applyThemeColorMeta(theme) {
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (!themeColor) return;
    themeColor.setAttribute(
      "content",
      theme === "dark" ? "#171614" : "#f7f4ef",
    );
  }

  window.TimerTools = {
    UNIT_PLACEHOLDER,
    applyThemeColorMeta,
    cleanPin,
    clearWarmupKeepAlive,
    createTimerClient,
    displayShareUrl,
    displayUnitLabel,
    formatTime,
    getShareOrigin,
    hasSeenEntry,
    iconPinFromUrl,
    markEntrySeen,
    normalizeUnitText,
    pinFromUrl,
    prepareShareOrigin,
    readStoredControlRooms,
    readStoredControlToken,
    readStoredDisplayPin,
    readThemePreference,
    shouldCreateFromUrl,
    startWarmupKeepAlive,
    storeBranding,
    storeControlToken,
    storeDisplayPin,
    storeThemePreference,
    wardFromUrl,
    renderTimer,
    updateConnectionBadge,
  };
})();
