# Pulpit Timer

Temporizador sincronizado para reuniones sacramentales: controla el tiempo desde un dispositivo y muéstralo en otro, en la misma red Wi‑Fi.

## Requisitos

- Node.js 18 o posterior
- Ambos dispositivos en la misma red local

## Iniciar

```bash
cd pulpit-timer
npm install
npm start
```

El servidor muestra en la terminal las direcciones **local** y **red Wi‑Fi**:

- Inicio: `http://TU-IP:3000/`
- Control: `http://TU-IP:3000/control.html`
- Pantalla: `http://TU-IP:3000/display.html`

La IP de la red Wi‑Fi la imprime `npm start` (puede cambiar al reconectar).

Previews de diseño (solo locales):

- Display: `http://TU-IP:3000/designs.html`
- Temas del control: `http://TU-IP:3000/_preview-control-themes.html`

## Uso

1. Abre `http://TU-IP:3000/` en el celular del que controla.
2. Toca **Crear sala** (entra al control con un PIN automático).
3. Toca **Copiar enlace** (o **WhatsApp**) y envíalo a quien muestra la pantalla.
4. Esa persona abre el enlace: entra directo a la sala, sin escribir el PIN.
5. Desde el control: inicia, pausa o reinicia el tiempo.

## Desarrollo y pruebas

```bash
npm run dev
npm test
```

## PWA

- Manifest + iconos + service worker (`/sw.js`) para instalar como app.
- En **HTTPS** (p. ej. Render) o `localhost`: el navegador puede mostrar “Instalar app”.
- En **HTTP por IP de Wi‑Fi** el service worker no se registra (limitación del navegador); en iPhone sigue valiendo **Compartir → Agregar a pantalla de inicio**.

## Notas

- El estado vive en memoria. Si el servidor se reinicia, el control abierto recrea la sala al reconectarse; si no hay ninguno abierto, se pierde. Para eso el servidor necesita la variable `ROOM_SECRET` (un texto largo al azar, siempre el mismo).
- En local las variables se leen de `.env` (copia `.env.example`). Sin `ADMIN_USER` y `ADMIN_PASSWORD` el panel `/admin` queda apagado.
- `MAX_ROOMS` es el máximo de salas al mismo tiempo (100 si no se define). Al llenarse se libera la sala vacía más antigua; una sala con alguien conectado nunca se cierra por esto.
- Solo funciona mientras el computador anfitrión ejecuta el servidor.
- El firewall del sistema debe permitir conexiones entrantes para Node.js.
- La pantalla pide al dispositivo que no se apague mientras muestra el temporizador. Solo funciona en **HTTPS** (p. ej. Render) o `localhost`. Por IP de Wi‑Fi, o si el dispositivo lo rechaza (p. ej. con poca batería), usa en iPhone: **Ajustes → Pantalla y brillo → Bloqueo automático → Nunca** (y vuelve a dejarlo después).
- En iPhone, Safari no admite pantalla completa desde la web. Usa **Compartir > Agregar a pantalla de inicio** y abre la app desde el ícono.
- Para ocultar las barras de Safari en Android, el botón de pantalla completa suele bastar.
