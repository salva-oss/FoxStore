"use strict";
/* =====================================================================
   FoxStore PWA multiplataforma
   - Busca programas en la API pública de GitHub (sin claves ni tokens),
     verifica los instaladores de las releases y los clasifica por SO:
     Windows / macOS / Linux / Android / HarmonyOS / iOS.
   - Android/HarmonyOS: además F-Droid (API por paquete) e IzzyOnDroid
     (índice bajo demanda).
   - Caché en localStorage con caducidad para respetar los límites de
     GitHub sin cuenta (~10 búsquedas/min, ~60 consultas/hora por IP).
   - Sin conexión: catálogo semilla + últimos datos guardados.
   ===================================================================== */

/* Versión de esta copia. Al publicar una nueva: subir este número,
   el de version.json y el nombre de caché de sw.js a la vez. */
var APP_VERSION = "4.9.0";
/* Medición de primera pintura: desde que arranca este script hasta el
   primer fotograma pintado con semilla+índice local. Se muestra solo
   en consola y, discreto, en el pie (ajuste de diagnóstico). */
var PERF_T0 = (window.performance && performance.now) ? performance.now() : Date.now();
var perfFirstPaintMs = null;
/* Perfil criptográfico versionado (agilidad): qué usa FoxStore hoy y
   qué está preparado. Se guarda con el índice propio y se incluye en
   el informe de seguridad descargable. Sin cifrado inventado. */
var CRYPTO_PROFILE = {
  version: 1,
  transport: "HTTPS-only",
  hashes: ["SHA-256", "SHA-512"],
  hashEngine: "WebCrypto (crypto.subtle) cuando el navegador lo ofrece",
  signaturesToday: "Las de cada sistema al instalar (Windows/macOS/Android) y las huellas publicadas por GitHub/F-Droid/IzzyOnDroid",
  pqc: { status: "prepared-not-active", hybridSignatures: ["ML-DSA", "SLH-DSA"],
         detection: true, verification: false,
         note: "Se detectan y muestran firmas ML-DSA/SLH-DSA si una release las publica; FoxStore aún no las verifica criptográficamente." },
  tokens: "FoxStore no pide ni guarda tokens ni contraseñas; nada de eso va a localStorage."
};

/* ---------------- sistemas operativos ----------------
   Orden del selector estilo Komi Store: Todos primero y luego cada
   sistema (iOS se mantiene al final: enlaza a App Store/TestFlight). */
var OSES = [
  { id: "all",       name: "Todos",     glyph: "✦",  formats: "todos los formatos" },
  { id: "android",   name: "Android",   glyph: "🤖", formats: ".apk" },
  { id: "windows",   name: "Windows",   glyph: "⊞",  formats: ".exe · .msi · portable" },
  { id: "macos",     name: "macOS",     glyph: "",   formats: ".dmg · .pkg" },
  { id: "linux",     name: "Linux",     glyph: "🐧", formats: ".AppImage · .deb · .rpm · .flatpak" },
  { id: "harmonyos", name: "HarmonyOS", glyph: "◉",  formats: ".apk compatible" }
];
var OS_ORDER = ["android", "windows", "macos", "linux", "harmonyos"];
function osName(id) {
  for (var i = 0; i < OSES.length; i++) if (OSES[i].id === id) return OSES[i].name;
  return id;
}
/* HarmonyOS comparte instaladores con Android (.apk compatibles). */
function assetOs(os) { return os === "harmonyos" ? "android" : os; }

function isTauriApp() {
  try {
    return !!(window.__TAURI__ || window.__TAURI_INTERNALS__) ||
      location.protocol === "tauri:" ||
      location.hostname === "tauri.localhost";
  } catch (e) { return false; }
}
function detectOs() {
  var ua = navigator.userAgent || "";
  var plat = "";
  try {
    if (navigator.userAgentData && navigator.userAgentData.platform) plat = navigator.userAgentData.platform;
  } catch (e) { /* sin userAgentData */ }
  var s = (plat + " " + ua).toLowerCase();
  if (/harmonyos|openharmony/.test(s)) return "harmonyos";
  if (/android/.test(s)) return "android";
  if (/iphone|ipad|ipod/.test(s)) return "ios";
  /* iPad moderno se presenta como Mac con pantalla táctil */
  if (/macintosh|mac os/.test(s) && navigator.maxTouchPoints > 1 && /mobile|safari/.test(s) && !/chrome|firefox/.test(s)) return "ios";
  if (/windows|win32|win64/.test(s)) return "windows";
  if (/macintosh|mac os|darwin/.test(s)) return "macos";
  if (/linux|x11|cros/.test(s)) return "linux";
  return "all";
}
function detectArch() {
  var ua = (navigator.userAgent || "").toLowerCase();
  if (/arm64|aarch64|apple silicon/.test(ua)) return "arm64";
  if (/x86_64|win64|x64|amd64|intel/.test(ua)) return "x64";
  if (/arm/.test(ua)) return "arm";
  return null; /* desconocida: se prefiere universal/x64 en PC y arm64 en móvil */
}

/* ---------------- categorías ---------------- */
var CATS = [
  { id: "leer",   name: "Leer y ver",        hint: "Manhwa, anime, video y música" },
  { id: "priv",   name: "Privacidad",        hint: "Sin rastreo y sin cuentas obligatorias" },
  { id: "prod",   name: "Productividad",     hint: "Notas, correo, archivos y oficina" },
  { id: "juegos", name: "Juegos sin anuncios", hint: "Jugar sin anuncios ni interrupciones" },
  { id: "herr",   name: "Herramientas",      hint: "Utilidades del sistema y descargas" },
  { id: "crear",  name: "Crear y editar",    hint: "Video, audio, imagen y diseño" },
  { id: "dev",    name: "Desarrollo",        hint: "Editores, terminales y programación" }
];
/* Pastillas de Inicio/Explorar: las cinco de Android v4.9 */
var CHIP_CATS = CATS.slice(0, 5);
function catName(id) {
  for (var i = 0; i < CATS.length; i++) if (CATS[i].id === id) return CATS[i].name;
  return "Programa";
}

/* ---------------- catálogo semilla curado ----------------
   Portada instantánea sin esperar a la red. os = sistemas con
   instalador conocido (se verifica en vivo al abrir la ficha).
   repo = repositorio principal en GitHub; repos = otros repos del
   mismo programa (p. ej. cliente de escritorio y de Android).
   pkg = paquete en F-Droid/IzzyOnDroid cuando existe. */
var SEED = [
  /* multiplataforma / escritorio + móvil */
  { id:"localsend", name:"LocalSend", cat:"herr", repo:"localsend/localsend", os:["windows","macos","linux","android","ios"], colors:["#0ea5e9","#075985"], letter:"L",
    tag:"Envía archivos entre tus dispositivos por wifi, sin internet ni cuenta.",
    desc:"Como AirDrop, pero entre cualquier sistema: del móvil al PC, del PC al Mac… Todo viaja por tu red local, cifrado, sin subir nada a la nube.",
    kw:"enviar archivos compartir fotos wifi airdrop pasar archivos" },
  { id:"joplin", name:"Joplin", cat:"prod", repo:"laurent22/joplin", pkg:"net.cozic.joplin", os:["windows","macos","linux","android","ios"], colors:["#1d4ed8","#1e3a8a"], letter:"J",
    tag:"Notas y listas que se sincronizan cifradas en todos tus dispositivos.",
    desc:"Apunta ideas, haz listas y organiza cuadernos. Se sincroniza entre móvil y ordenador con cifrado, y tus notas son tuyas: sin anuncios ni venta de datos.",
    kw:"notas listas apuntes escribir cuaderno recordatorios sincronizar" },
  { id:"bitwarden", name:"Bitwarden", cat:"priv", repo:"bitwarden/clients", os:["windows","macos","linux","android","ios"], colors:["#2563eb","#172554"], letter:"B",
    tag:"Todas tus contraseñas en una caja fuerte cifrada.",
    desc:"Guarda y rellena tus contraseñas en el móvil y el ordenador. Código abierto y auditado: nadie puede ver tus claves, ni siquiera Bitwarden.",
    kw:"contrasenas claves gestor passwords seguridad cuentas" },
  { id:"keepassxc", name:"KeePassXC", cat:"priv", repo:"keepassxreboot/keepassxc", os:["windows","macos","linux"], colors:["#16a34a","#14532d"], letter:"K",
    tag:"Gestor de contraseñas sin nube: tu archivo, tu control.",
    desc:"Guarda tus contraseñas en un archivo cifrado que controlas tú. Sin cuenta, sin servidor, sin suscripción. En Android se combina con KeePassDX.",
    kw:"contrasenas claves gestor passwords seguridad sin nube" },
  { id:"element", name:"Element", cat:"priv", repo:"element-hq/element-desktop", repos:["element-hq/element-android"], pkg:"im.vector.app", os:["windows","macos","linux","android","ios"], colors:["#059669","#022c22"], letter:"E",
    tag:"Chat y comunidades con cifrado de extremo a extremo.",
    desc:"Mensajería y salas de comunidad sobre la red abierta Matrix. Sin una empresa dueña de tus conversaciones: tú eliges el servidor.",
    kw:"chat mensajes comunidades grupos cifrado discord matrix" },
  { id:"nextcloud", name:"Nextcloud", cat:"prod", repo:"nextcloud/desktop", repos:["nextcloud/android"], pkg:"com.nextcloud.client", os:["windows","macos","linux","android","ios"], colors:["#0284c7","#0c4a6e"], letter:"N",
    tag:"Tu propia nube: fotos y archivos bajo tu control.",
    desc:"Como Google Drive, pero en tu servidor o en uno de confianza. Sincroniza carpetas del PC y sube las fotos del móvil automáticamente.",
    kw:"nube archivos fotos drive copia seguridad almacenamiento sincronizar" },
  { id:"syncthing", name:"Syncthing", cat:"herr", repo:"syncthing/syncthing", os:["windows","macos","linux","android"], colors:["#0369a1","#082f49"], letter:"S",
    tag:"Sincroniza carpetas entre dispositivos sin nube de nadie.",
    desc:"Tus archivos se copian directamente entre tu PC, tu portátil y tu móvil, cifrados. Sin servidores intermedios y sin límites de espacio.",
    kw:"sincronizar carpetas archivos copia seguridad nube privada" },
  { id:"rustdesk", name:"RustDesk", cat:"herr", repo:"rustdesk/rustdesk", os:["windows","macos","linux","android","ios"], colors:["#2563eb","#1e3a8a"], letter:"R",
    tag:"Control remoto de otro ordenador, tipo AnyDesk pero libre.",
    desc:"Ayuda a tu familia o entra a tu PC desde fuera: escritorio remoto rápido y de código abierto, sin la cuenta ni los límites de las opciones comerciales.",
    kw:"control remoto escritorio remoto anydesk teamviewer ayuda" },
  { id:"qbittorrent", name:"qBittorrent", cat:"herr", repo:"qbittorrent/qBittorrent", os:["windows","macos","linux"], colors:["#0284c7","#0c4a6e"], letter:"q",
    tag:"Descarga torrents sin anuncios ni programas extra.",
    desc:"El cliente de torrents más usado: ligero, sin publicidad, con buscador integrado y control total de la velocidad.",
    kw:"torrent descargar p2p magnet bajar archivos" },
  { id:"transmission", name:"Transmission", cat:"herr", repo:"transmission/transmission", os:["windows","macos","linux"], colors:["#dc2626","#7f1d1d"], letter:"T",
    tag:"Cliente de torrents sencillo y muy ligero.",
    desc:"Descarga torrents con una interfaz limpia que no estorba. Consume pocos recursos y no trae nada de más.",
    kw:"torrent descargar p2p magnet ligero" },
  { id:"telegram-desktop", name:"Telegram Desktop", cat:"priv", repo:"telegramdesktop/tdesktop", os:["windows","macos","linux"], colors:["#0ea5e9","#075985"], letter:"T",
    tag:"Telegram en tu ordenador, cliente oficial de código abierto.",
    desc:"El cliente oficial de Telegram para escritorio: rápido, con llamadas, canales y sincronización con tu móvil.",
    kw:"telegram chat mensajes escritorio ordenador" },
  { id:"signal-desktop", name:"Signal Desktop", cat:"priv", repo:"signalapp/Signal-Desktop", os:["windows","macos","linux"], colors:["#2563eb","#1e3a8a"], letter:"S",
    tag:"Signal en el ordenador, con el mismo cifrado de siempre.",
    desc:"Escribe desde el teclado grande sin perder privacidad: mensajes y llamadas cifrados de extremo a extremo, vinculados a tu móvil.",
    kw:"signal chat mensajes cifrado escritorio ordenador" },
  { id:"freetube", name:"FreeTube", cat:"leer", repo:"FreeTubeApp/FreeTube", os:["windows","macos","linux"], colors:["#dc2626","#7f1d1d"], letter:"F",
    tag:"YouTube en el PC sin anuncios y sin cuenta de Google.",
    desc:"Mira YouTube en escritorio sin iniciar sesión, sin anuncios y sin que te rastreen. Tus suscripciones se guardan solo en tu equipo.",
    kw:"youtube sin anuncios bloquear anuncios videos pc ordenador" },
  { id:"jellyfin", name:"Jellyfin", cat:"leer", repo:"jellyfin/jellyfin-media-player", repos:["jellyfin/jellyfin-android"], pkg:"org.jellyfin.mobile", os:["windows","macos","linux","android","ios"], colors:["#7c3aed","#312e81"], letter:"J",
    tag:"Tu propio Netflix con tus películas y series.",
    desc:"Organiza tu colección de video y música y mírala en cualquier dispositivo, como Plex pero totalmente libre y sin suscripción.",
    kw:"peliculas series netflix servidor multimedia video plex" },
  { id:"mindustry", name:"Mindustry", cat:"juegos", repo:"Anuken/Mindustry", pkg:"io.anuke.mindustry", os:["windows","macos","linux","android","ios"], colors:["#b45309","#451a03"], letter:"M",
    tag:"Construye tu fábrica y defiéndela de oleadas enemigas.",
    desc:"Estrategia y automatización: extrae recursos, monta cadenas de producción y torretas, y aguanta las oleadas. También con multijugador.",
    kw:"juegos juego estrategia fabrica torres defensa jugar" },
  { id:"godot", name:"Godot Engine", cat:"dev", repo:"godotengine/godot", os:["windows","macos","linux","android"], colors:["#475569","#0f172a"], letter:"G",
    tag:"Crea tus propios videojuegos 2D y 3D, gratis de verdad.",
    desc:"Motor de juegos completo y ligero, sin royalties: lo que ganes con tu juego es tuyo. Ideal para empezar y para publicar en serio.",
    kw:"crear juegos motor videojuegos programar desarrollar 2d 3d" },

  /* crear / editar */
  { id:"obs", name:"OBS Studio", cat:"crear", repo:"obsproject/obs-studio", os:["windows","macos","linux"], colors:["#334155","#020617"], letter:"O",
    tag:"Graba tu pantalla y transmite en directo como un profesional.",
    desc:"El programa que usan casi todos los streamers: graba, emite a Twitch/YouTube/TikTok y mezcla cámaras, pantalla y micrófono con escenas.",
    kw:"grabar pantalla transmitir directo stream twitch youtube capturar" },
  { id:"audacity", name:"Audacity", cat:"crear", repo:"audacity/audacity", os:["windows","macos","linux"], colors:["#2563eb","#172554"], letter:"A",
    tag:"Graba y edita audio: voz, música y podcasts.",
    desc:"El editor de audio libre más conocido. Corta, limpia el ruido, mezcla pistas y exporta a MP3 sin pagar nada.",
    kw:"editar audio musica grabar voz podcast mp3 sonido" },
  { id:"handbrake", name:"HandBrake", cat:"crear", repo:"HandBrake/HandBrake", os:["windows","macos","linux"], colors:["#d97706","#78350f"], letter:"H",
    tag:"Convierte y comprime videos sin perder calidad visible.",
    desc:"Pasa cualquier video a MP4, reduce su tamaño para compartirlo y prepara archivos para el móvil o la tele con ajustes ya hechos.",
    kw:"convertir video comprimir mp4 reducir tamano convertir formatos" },
  { id:"sharex", name:"ShareX", cat:"herr", repo:"ShareX/ShareX", os:["windows"], colors:["#0ea5e9","#0c4a6e"], letter:"S",
    tag:"Capturas de pantalla y grabación con mil opciones (Windows).",
    desc:"Captura zonas, ventanas o la pantalla entera, anota encima, graba GIFs y sube el resultado donde quieras. Imprescindible en Windows.",
    kw:"captura pantalla screenshot grabar pantalla gif windows" },
  { id:"heroic", name:"Heroic Games Launcher", cat:"juegos", repo:"Heroic-Games-Launcher/HeroicGamesLauncher", os:["windows","macos","linux"], colors:["#7c3aed","#2e1065"], letter:"H",
    tag:"Tus juegos de Epic y GOG en Linux, Mac y Windows.",
    desc:"Instala y juega tu biblioteca de Epic Games, GOG y Amazon sin el lanzador oficial. En Linux usa Proton/Wine automáticamente.",
    kw:"juegos epic gog linux jugar proton wine biblioteca" },
  { id:"bottles", name:"Bottles", cat:"herr", repo:"bottlesdevs/Bottles", os:["linux"], colors:["#0891b2","#164e63"], letter:"B",
    tag:"Ejecuta programas de Windows en Linux sin complicarte.",
    desc:"Crea «botellas» aisladas para programas y juegos de Windows en Linux, con ajustes listos para cada uso.",
    kw:"windows en linux wine ejecutar programas exe linux" },

  /* Windows */
  { id:"powertoys", name:"Microsoft PowerToys", cat:"herr", repo:"microsoft/PowerToys", os:["windows"], colors:["#0369a1","#082f49"], letter:"P",
    tag:"Utilidades oficiales de Microsoft para exprimir Windows.",
    desc:"Organiza ventanas, renombra archivos en lote, extrae texto de imágenes, busca con un lanzador rápido y mucho más.",
    kw:"utilidades windows herramientas organizar ventanas productividad" },
  { id:"notepadpp", name:"Notepad++", cat:"dev", repo:"notepad-plus-plus/notepad-plus-plus", os:["windows"], colors:["#65a30d","#365314"], letter:"N",
    tag:"Editor de texto y código ligero y rapidísimo.",
    desc:"Abre archivos enormes al instante, colorea código de decenas de lenguajes y tiene pestañas, buscar/reemplazar potente y macros.",
    kw:"editor texto codigo bloc notas programar windows" },
  { id:"7zip", name:"7-Zip", cat:"herr", repo:"ip7z/7zip", os:["windows","linux"], colors:["#334155","#0f172a"], letter:"7",
    tag:"Comprime y descomprime ZIP, RAR y 7z sin publicidad.",
    desc:"El descompresor clásico: abre prácticamente cualquier archivo comprimido y crea los suyos ocupando menos que un ZIP normal.",
    kw:"descomprimir zip rar comprimir archivos winrar" },
  { id:"flow-launcher", name:"Flow Launcher", cat:"herr", repo:"Flow-Launcher/Flow.Launcher", os:["windows"], colors:["#7c3aed","#2e1065"], letter:"F",
    tag:"Busca y abre todo en Windows con un atajo de teclado.",
    desc:"Pulsa Alt+Espacio y busca programas, archivos, webs o cálculos al instante, con complementos para casi todo.",
    kw:"buscador lanzador abrir programas teclado windows spotlight" },
  { id:"windows-terminal", name:"Windows Terminal", cat:"dev", repo:"microsoft/terminal", os:["windows"], colors:["#1e293b","#020617"], letter:"W",
    tag:"La terminal moderna y oficial de Windows, con pestañas.",
    desc:"PowerShell, CMD y Linux (WSL) en una sola ventana con pestañas, temas y atajos. La terminal que Windows merecía.",
    kw:"terminal consola comandos powershell cmd programar" },
  { id:"zen-browser", name:"Zen Browser", cat:"herr", repo:"zen-browser/desktop", os:["windows","macos","linux"], colors:["#f97316","#7c2d12"], letter:"Z",
    tag:"Navegador basado en Firefox, bonito y sin rastreo.",
    desc:"Pestañas verticales, espacios de trabajo y privacidad por defecto. Una alternativa tranquila a Chrome, construida sobre Firefox.",
    kw:"navegador internet chrome firefox privado pestañas" },
  { id:"brave", name:"Brave", cat:"priv", repo:"brave/brave-browser", os:["windows","macos","linux","android","ios"], colors:["#ea580c","#7c2d12"], letter:"B",
    tag:"Navegador que bloquea anuncios y rastreadores de serie.",
    desc:"Chrome sin Google: bloquea anuncios y rastreo automáticamente, va más rápido y consume menos batería.",
    kw:"navegador bloquear anuncios chrome internet privado" },

  /* macOS */
  { id:"iina", name:"IINA", cat:"leer", repo:"iina/iina", os:["macos"], colors:["#2563eb","#172554"], letter:"I",
    tag:"El reproductor de video moderno hecho para Mac.",
    desc:"Abre cualquier formato con una interfaz cuidada, modo picture-in-picture, subtítulos y gestos. El VLC bonito de macOS.",
    kw:"reproductor video peliculas mac mp4 subtitulos" },
  { id:"rectangle", name:"Rectangle", cat:"herr", repo:"rxhanson/Rectangle", os:["macos"], colors:["#0891b2","#164e63"], letter:"R",
    tag:"Organiza las ventanas del Mac con atajos de teclado.",
    desc:"Mueve y redimensiona ventanas a mitades, cuartos o pantalla completa con atajos o arrastrando a los bordes.",
    kw:"ventanas organizar mac atajos teclado productividad" },
  { id:"alt-tab", name:"AltTab", cat:"herr", repo:"lwouis/alt-tab-macos", os:["macos"], colors:["#475569","#0f172a"], letter:"A",
    tag:"El Alt+Tab de Windows, pero en tu Mac y con vistas previas.",
    desc:"Cambia entre ventanas viendo miniaturas reales, no solo iconos. Imprescindible si vienes de Windows.",
    kw:"ventanas cambiar alt tab mac multitarea" },
  { id:"maccy", name:"Maccy", cat:"herr", repo:"p0deje/Maccy", os:["macos"], colors:["#db2777","#500724"], letter:"M",
    tag:"Historial del portapapeles: recupera lo que copiaste antes.",
    desc:"Guarda todo lo que copias y pégalo cuando lo necesites con un atajo. Ligero, privado y sin cuenta.",
    kw:"portapapeles copiar pegar historial mac clipboard" },
  { id:"stats", name:"Stats", cat:"herr", repo:"exelban/stats", os:["macos"], colors:["#16a34a","#052e16"], letter:"S",
    tag:"CPU, memoria, red y batería en la barra del Mac.",
    desc:"Vigila el rendimiento de tu Mac de un vistazo desde la barra de menús, con gráficas y sensores detallados.",
    kw:"monitor sistema cpu memoria bateria mac rendimiento" },
  { id:"ice", name:"Ice", cat:"herr", repo:"jordanbaird/Ice", os:["macos"], colors:["#0ea5e9","#082f49"], letter:"I",
    tag:"Oculta y ordena los iconos de la barra de menús del Mac.",
    desc:"Esconde los iconos que no usas y muestra solo los importantes. La barra de menús, por fin, limpia.",
    kw:"barra menus iconos ocultar mac organizar" },

  /* Linux */
  { id:"flatseal", name:"Flatseal", cat:"herr", repo:"tchx84/Flatseal", os:["linux"], colors:["#2563eb","#172554"], letter:"F",
    tag:"Controla los permisos de tus apps Flatpak en Linux.",
    desc:"Decide qué puede ver cada aplicación Flatpak: archivos, cámara, red… Privacidad clara con interruptores.",
    kw:"flatpak permisos privacidad linux aplicaciones" },
  { id:"gear-lever", name:"Gear Lever", cat:"herr", repo:"mijorus/gearlever", os:["linux"], colors:["#d97706","#78350f"], letter:"G",
    tag:"Instala y organiza archivos AppImage en Linux.",
    desc:"Integra tus AppImage en el menú de aplicaciones, los actualiza y los mantiene ordenados sin terminal.",
    kw:"appimage instalar linux aplicaciones organizar" },
  { id:"lutris", name:"Lutris", cat:"juegos", repo:"lutris/lutris", os:["linux"], colors:["#ea580c","#431407"], letter:"L",
    tag:"Todos tus juegos en Linux, de cualquier tienda o emulador.",
    desc:"Instala juegos de Steam, GOG, Epic, emuladores y más desde un solo sitio, con ajustes automáticos por juego.",
    kw:"juegos linux jugar steam gog emuladores biblioteca" },

  /* Android / HarmonyOS */
  { id:"mihon", name:"Mihon", cat:"leer", repo:"mihonapp/mihon", os:["android"], colors:["#7c3aed","#db2777"], letter:"M",
    tag:"Lee manga y manhwa de cientos de fuentes, en español.",
    desc:"El lector de manga y manhwa más querido de la comunidad. Añades las fuentes que quieras, descargas capítulos para leer sin conexión y la app recuerda por dónde ibas. Sin anuncios y sin cuenta.",
    kw:"leer manhwa manga comics historietas capitulos tachiyomi lectura" },
  { id:"aniyomi", name:"Aniyomi", cat:"leer", repo:"aniyomiorg/aniyomi", os:["android"], colors:["#2563eb","#7c3aed"], letter:"A",
    tag:"Anime y manga en una sola app, con subtítulos.",
    desc:"Hermana de Mihon, pero también para ver anime en streaming con subtítulos en español. Guarda tu lista y sigue tu serie donde la dejaste.",
    kw:"ver anime subtitulos espanol series manga manhwa leer streaming" },
  { id:"newpipe", name:"NewPipe", cat:"leer", repo:"TeamNewPipe/NewPipe", pkg:"org.schabi.newpipe", os:["android"], colors:["#dc2626","#7f1d1d"], letter:"N",
    tag:"YouTube sin anuncios y sin cuenta de Google.",
    desc:"Mira videos de YouTube sin anuncios, sin iniciar sesión y sin que te rastreen. Audio en segundo plano y descargas incluidas.",
    kw:"youtube sin anuncios bloquear anuncios videos musica segundo plano descargar" },
  { id:"seal", name:"Seal", cat:"leer", repo:"JunkFood02/Seal", pkg:"com.junkfood.seal", os:["android"], colors:["#0ea5e9","#1e3a8a"], letter:"S",
    tag:"Descarga videos y música de casi cualquier página.",
    desc:"Pega el enlace y Seal baja el video o solo el audio, en la calidad que elijas. Funciona con YouTube y cientos de sitios más, sin anuncios.",
    kw:"descargar videos musica mp3 bajar youtube descargar canciones" },
  { id:"libretube", name:"LibreTube", cat:"leer", repo:"libre-tube/LibreTube", pkg:"com.github.libretube", os:["android"], colors:["#059669","#065f46"], letter:"L",
    tag:"Otro cliente de YouTube, ligero y privado.",
    desc:"Interfaz limpia parecida a la oficial, pero sin anuncios, sin rastreo y con suscripciones guardadas solo en tu teléfono.",
    kw:"youtube sin anuncios bloquear anuncios videos ligero privado" },
  { id:"antennapod", name:"AntennaPod", cat:"leer", repo:"AntennaPod/AntennaPod", pkg:"de.danoeh.antennapod", os:["android"], colors:["#d97706","#92400e"], letter:"A",
    tag:"Podcasts sin cuenta y sin anuncios.",
    desc:"Busca, suscríbete y descarga podcasts de cualquier tema. Velocidad ajustable y temporizador para dormir.",
    kw:"podcasts escuchar radio programas audio" },
  { id:"vlc-android", name:"VLC (Android)", cat:"leer", repo:"videolan/vlc-android", pkg:"org.videolan.vlc", os:["android"], colors:["#f97316","#9a3412"], letter:"V",
    tag:"Reproduce cualquier video o canción que tengas.",
    desc:"El reproductor de siempre: abre prácticamente cualquier formato de video y audio, con subtítulos y sin anuncios.",
    kw:"reproductor video peliculas musica mp4 subtitulos" },
  { id:"molly", name:"Molly", cat:"priv", repo:"mollyim/mollyim-android", pkg:"im.molly.app", os:["android"], colors:["#334155","#0f172a"], letter:"M",
    tag:"Mensajería cifrada tipo Signal, con más privacidad.",
    desc:"Basada en Signal, con extras de seguridad: bloqueo con huella y copias cifradas. Tus conversaciones, solo tuyas.",
    kw:"mensajes chat cifrado signal privado whatsapp seguro" },
  { id:"aegis", name:"Aegis Authenticator", cat:"priv", repo:"beemdevelopment/Aegis", pkg:"com.beemdevelopment.aegis", os:["android"], colors:["#0891b2","#164e63"], letter:"A",
    tag:"Códigos de verificación en dos pasos, bien guardados.",
    desc:"Genera los códigos de 6 dígitos para proteger tus cuentas, cifrados con tu huella o contraseña, con copias de seguridad.",
    kw:"contrasenas codigos verificacion dos pasos 2fa seguridad cuentas" },
  { id:"keepassdx", name:"KeePassDX", cat:"priv", repo:"Kunzisoft/KeePassDX", pkg:"com.kunzisoft.keepass.libre", os:["android"], colors:["#16a34a","#14532d"], letter:"K",
    tag:"Tus contraseñas KeePass en el móvil, sin nube.",
    desc:"Abre tu archivo KeePass (el mismo de KeePassXC en el PC) con huella y autorrelleno. Sin cuenta y sin servidor.",
    kw:"contrasenas claves gestor passwords keepass seguridad" },
  { id:"organic-maps", name:"Organic Maps", cat:"herr", repo:"organicmaps/organicmaps", pkg:"app.organicmaps", os:["android","ios"], colors:["#16a34a","#052e16"], letter:"O",
    tag:"Mapas y navegación sin internet y sin rastreo.",
    desc:"Descarga el mapa de tu país y navega sin conexión ni cuenta. Rutas a pie, en bici y en coche, sin que nadie registre dónde vas.",
    kw:"mapas sin internet gps navegacion rutas offline ubicacion" },
  { id:"obtainium", name:"Obtainium", cat:"herr", repo:"ImranR98/Obtainium", pkg:"dev.imranr.obtainium", os:["android"], colors:["#9333ea","#3b0764"], letter:"O",
    tag:"Avisa cuando tus apps de GitHub se actualizan.",
    desc:"El problema de instalar desde GitHub es enterarte de las novedades. Obtainium vigila los repositorios por ti y te avisa de cada versión nueva.",
    kw:"actualizaciones github avisar versiones nuevas herramientas" },
  { id:"droidify", name:"Droid-ify", cat:"herr", repo:"Droid-ify/client", pkg:"com.looker.droidify", os:["android"], colors:["#65a30d","#1a2e05"], letter:"D",
    tag:"Un cliente de F-Droid bonito y rápido.",
    desc:"Todo el catálogo de F-Droid con una interfaz moderna: descargas rápidas, temas oscuros y actualizaciones en segundo plano.",
    kw:"fdroid tienda catalogo descargar apps herramientas" },
  { id:"aurora", name:"Aurora Store", cat:"herr", repo:"auroraoss/AuroraStore", pkg:"com.aurora.store", os:["android"], colors:["#7c3aed","#2e1065"], letter:"A",
    tag:"Apps de Google Play sin cuenta de Google.",
    desc:"Descarga apps gratuitas de la tienda oficial sin iniciar sesión y sin los servicios de Google rastreándote.",
    kw:"google play sin cuenta descargar apps tienda herramientas" },
  { id:"shattered", name:"Shattered Pixel Dungeon", cat:"juegos", repo:"00-Evan/shattered-pixel-dungeon", pkg:"com.shatteredpixel.shatteredpixeldungeon", os:["android","windows","macos","linux","ios"], colors:["#7c2d12","#431407"], letter:"S",
    tag:"Mazmorras y monstruos, partida a partida. Sin anuncios.",
    desc:"Un juego de exploración de mazmorras donde cada partida es distinta y morir es parte del plan. Completo y gratuito, sin compras ni anuncios.",
    kw:"juegos juego mazmorra rpg aventura roguelike jugar" },
  { id:"game2048", name:"2048", cat:"juegos", repo:"uberspot/2048-android", pkg:"com.uberspot.a2048", os:["android"], colors:["#ca8a04","#713f12"], letter:"2",
    tag:"El clásico puzle de números, limpio y sin anuncios.",
    desc:"Desliza, combina números iguales y llega al 2048. La versión libre, sin los anuncios ni rastreadores de las copias de la tienda oficial.",
    kw:"juegos juego puzle numeros 2048 casual jugar" },
  { id:"thunderbird", name:"Thunderbird", cat:"prod", repo:"thunderbird/thunderbird-android", pkg:"net.thunderbird.android", os:["android"], colors:["#0369a1","#082f49"], letter:"T",
    tag:"Correo electrónico sin rastreo ni anuncios.",
    desc:"El clásico cliente de correo, ahora en Android. Varias cuentas, sin píxeles de rastreo y con avisos claros cuando un mensaje intenta seguirte.",
    kw:"correo email gmail mensajes bandeja" },
  /* --- ampliación v4.2: más multiplataforma y de cada sistema --- */
  { id:"vscodium", name:"VSCodium", cat:"dev", repo:"VSCodium/vscodium", os:["windows","macos","linux"], colors:["#2563eb","#172554"], letter:"V",
    icon:"https://vscodium.com/img/favicon.ico", homepage:"https://vscodium.com/",
    tag:"VS Code sin el rastreo de Microsoft.",
    desc:"El mismo editor que VS Code, compilado sin telemetría ni marca de Microsoft. Extensiones, terminal y depuración incluidos.",
    kw:"editor codigo programar vscode visual studio desarrollar" },
  { id:"zed", name:"Zed", cat:"dev", repo:"zed-industries/zed", os:["windows","macos","linux"], colors:["#334155","#020617"], letter:"Z",
    homepage:"https://zed.dev/",
    tag:"Editor de código rapidísimo, pensado para programar en equipo.",
    desc:"Abre al instante, edita con varias personas a la vez y trae IA opcional. Muy ligero comparado con otros editores.",
    kw:"editor codigo programar desarrollar rapido colaborativo" },
  { id:"logseq", name:"Logseq", cat:"prod", repo:"logseq/logseq", os:["windows","macos","linux","android","ios"], colors:["#0891b2","#164e63"], letter:"L",
    homepage:"https://logseq.com/",
    tag:"Notas enlazadas como un segundo cerebro, en archivos tuyos.",
    desc:"Escribe cada día y enlaza ideas entre sí. Tus notas son archivos de texto en tu dispositivo, sin cuenta obligatoria.",
    kw:"notas apuntes diario conocimiento organizar ideas" },
  { id:"affine", name:"AFFiNE", cat:"prod", repo:"toeverything/AFFiNE", os:["windows","macos","linux","android","ios"], colors:["#7c3aed","#2e1065"], letter:"A",
    icon:"https://affine.pro/favicon.ico", homepage:"https://affine.pro/",
    tag:"Documentos y pizarras tipo Notion, pero de código abierto.",
    desc:"Notas, documentos y lienzos visuales en un mismo sitio, con trabajo sin conexión y datos bajo tu control.",
    kw:"notas documentos notion pizarra organizar productividad" },
  { id:"notesnook", name:"Notesnook", cat:"prod", repo:"streetwriters/notesnook", os:["windows","macos","linux","android","ios"], colors:["#059669","#022c22"], letter:"N",
    icon:"https://notesnook.com/favicon.ico", homepage:"https://notesnook.com/",
    tag:"Notas cifradas de extremo a extremo en todos tus dispositivos.",
    desc:"Escribe notas privadas que solo tú puedes leer: cifrado real, sincronización y sin anuncios.",
    kw:"notas cifradas privadas apuntes sincronizar seguridad" },
  { id:"cryptomator", name:"Cryptomator", cat:"priv", repo:"cryptomator/cryptomator", os:["windows","macos","linux","android","ios"], colors:["#16a34a","#052e16"], letter:"C",
    icon:"https://cryptomator.org/favicon.ico", homepage:"https://cryptomator.org/",
    tag:"Cifra tus archivos antes de subirlos a cualquier nube.",
    desc:"Crea una caja fuerte cifrada dentro de Drive, Dropbox o tu carpeta: la nube solo ve datos ilegibles sin tu clave.",
    kw:"cifrar archivos nube privacidad seguridad contrasena" },
  { id:"veracrypt", name:"VeraCrypt", cat:"priv", repo:"veracrypt/VeraCrypt", os:["windows","macos","linux"], colors:["#1d4ed8","#172554"], letter:"V",
    icon:"https://www.veracrypt.fr/favicon.ico", homepage:"https://www.veracrypt.fr/",
    tag:"Discos y carpetas cifradas con contraseña, nivel serio.",
    desc:"Crea volúmenes cifrados o cifra el disco entero. El heredero de TrueCrypt, auditado y usado en todo el mundo.",
    kw:"cifrar disco carpeta contrasena privacidad seguridad" },
  { id:"wezterm", name:"WezTerm", cat:"dev", repo:"wezterm/wezterm", os:["windows","macos","linux"], colors:["#2563eb","#1e3a8a"], letter:"W",
    icon:"https://wezfurlong.org/favicon.ico", homepage:"https://wezfurlong.org/wezterm/",
    tag:"Terminal moderna con pestañas, GPU y multipanel.",
    desc:"Terminal rápida y muy configurable, igual en Windows, Mac y Linux. Ideal si vives en la consola.",
    kw:"terminal consola comandos programar shell" },
  { id:"lapce", name:"Lapce", cat:"dev", repo:"lapce/lapce", os:["windows","macos","linux"], colors:["#d97706","#78350f"], letter:"L",
    icon:"https://lap.dev/favicon.ico", homepage:"https://lap.dev/",
    tag:"Editor de código ligero y veloz, escrito en Rust.",
    desc:"Se siente como VS Code pero arranca al instante y consume muy poco. Con terminal y control de versiones integrados.",
    kw:"editor codigo programar ligero rapido rust" },
  { id:"helix", name:"Helix", cat:"dev", repo:"helix-editor/helix", os:["windows","macos","linux"], colors:["#7c3aed","#312e81"], letter:"H",
    icon:"https://helix-editor.com/favicon.svg", homepage:"https://helix-editor.com/",
    tag:"Editor de terminal moderno, sin configurar nada.",
    desc:"Como Vim pero amable: selección múltiple, autocompletado y temas de serie, sin plugins que instalar.",
    kw:"editor terminal codigo vim programar consola" },
  { id:"neovim", name:"Neovim", cat:"dev", repo:"neovim/neovim", os:["windows","macos","linux"], colors:["#16a34a","#14532d"], letter:"N",
    icon:"https://neovim.io/favicon.ico", homepage:"https://neovim.io/",
    tag:"El editor de terminal favorito de medio mundo dev.",
    desc:"Vim renovado: rápido, extensible con Lua y capaz de convertirse en un IDE completo a tu gusto.",
    kw:"editor terminal codigo vim programar consola" },
  { id:"flameshot", name:"Flameshot", cat:"herr", repo:"flameshot-org/flameshot", os:["windows","macos","linux"], colors:["#dc2626","#7f1d1d"], letter:"F",
    icon:"https://flameshot.org/favicon.png", homepage:"https://flameshot.org/",
    tag:"Capturas de pantalla con anotaciones al instante.",
    desc:"Selecciona una zona, dibuja flechas y texto encima y copia o guarda. La captura que debería traer tu sistema.",
    kw:"captura pantalla screenshot anotar imagen recortar" },
  { id:"kdenlive", name:"Kdenlive", cat:"crear", repo:"KDE/kdenlive", os:["windows","linux"], colors:["#2563eb","#172554"], letter:"K",
    icon:"https://kdenlive.org/favicon.ico", homepage:"https://kdenlive.org/",
    tag:"Editor de video completo y gratuito, nivel profesional.",
    desc:"Línea de tiempo multipista, efectos, corrección de color y audio. Para montar videos de YouTube o TikTok sin pagar.",
    kw:"editor video editar videos montar youtube cine" },
  { id:"darktable", name:"darktable", cat:"crear", repo:"darktable-org/darktable", os:["windows","macos","linux"], colors:["#334155","#020617"], letter:"d",
    icon:"https://www.darktable.org/favicon.ico", homepage:"https://www.darktable.org/",
    tag:"Revela tus fotos RAW como en Lightroom, gratis.",
    desc:"Flujo fotográfico completo: organiza, revela RAW y edita con módulos profesionales sin suscripción.",
    kw:"fotos raw editar fotografia lightroom imagenes" },
  { id:"digikam", name:"digiKam", cat:"crear", repo:"KDE/digikam", os:["windows","macos","linux"], colors:["#0891b2","#164e63"], letter:"d",
    icon:"https://www.digikam.org/favicon.ico", homepage:"https://www.digikam.org/",
    tag:"Organiza miles de fotos con etiquetas y reconocimiento.",
    desc:"Gestor fotográfico potente: álbumes, etiquetas, caras, mapas y edición básica para colecciones enormes.",
    kw:"fotos organizar albumes imagenes galeria fotografia" },
  { id:"pinta", name:"Pinta", cat:"crear", repo:"PintaProject/Pinta", os:["windows","macos","linux"], colors:["#db2777","#500724"], letter:"P",
    icon:"https://www.pinta-project.com/favicon.ico", homepage:"https://www.pinta-project.com/",
    tag:"Dibuja y edita imágenes sin complicarte, tipo Paint.NET.",
    desc:"Capas, pinceles, ajustes y efectos en una interfaz sencilla. Perfecto para retoques rápidos y dibujo.",
    kw:"dibujar editar fotos imagenes paint diseno" },
  { id:"motrix", name:"Motrix", cat:"herr", repo:"agalwood/Motrix", os:["windows","macos","linux"], colors:["#7c3aed","#2e1065"], letter:"M",
    icon:"https://motrix.app/favicon.ico", homepage:"https://motrix.app/",
    tag:"Descarga archivos, torrents y magnets a toda velocidad.",
    desc:"Gestor de descargas bonito que acelera con conexiones múltiples y también baja torrents. Sin anuncios.",
    kw:"descargar archivos torrent magnet bajar velocidad" },
  { id:"simplex", name:"SimpleX Chat", cat:"priv", repo:"simplex-chat/simplex-chat", os:["windows","macos","linux","android","ios"], colors:["#0891b2","#083344"], letter:"S",
    icon:"https://simplex.chat/img/favicon.ico", homepage:"https://simplex.chat/",
    tag:"Mensajería sin número, sin usuario, sin identificador.",
    desc:"Chat cifrado donde ni siquiera existe tu identidad en el servidor: te conectas por enlaces o códigos QR de un solo uso.",
    kw:"chat mensajes cifrado privado sin numero whatsapp" },
  { id:"ankidroid", name:"AnkiDroid", cat:"prod", repo:"ankidroid/Anki-Android", pkg:"com.ichi2.anki", os:["android"], colors:["#2563eb","#172554"], letter:"A",
    icon:"https://ankidroid.org/favicon.ico", homepage:"https://ankidroid.org/",
    tag:"Tarjetas de memoria para aprender idiomas y estudiar.",
    desc:"Repetición espaciada: la app que usan estudiantes de medicina e idiomas para no olvidar nada.",
    kw:"estudiar memoria tarjetas idiomas aprender examen" },
  { id:"termux", name:"Termux", cat:"dev", repo:"termux/termux-app", pkg:"com.termux", os:["android"], colors:["#111827","#000000"], letter:"T",
    icon:"https://termux.dev/favicon.ico", homepage:"https://termux.dev/",
    tag:"Una terminal Linux completa dentro de tu Android.",
    desc:"Instala Python, Node, Git y cientos de paquetes en el móvil, sin root. Un ordenador de bolsillo de verdad.",
    kw:"terminal linux consola programar python android" },
  { id:"appmanager", name:"App Manager", cat:"herr", repo:"MuntashirAkon/AppManager", pkg:"io.github.muntashirakon.AppManager", os:["android"], colors:["#059669","#022c22"], letter:"A",
    icon:"https://raw.githubusercontent.com/MuntashirAkon/AppManager/HEAD/fastlane/metadata/android/en-US/images/icon.png",
    tag:"Inspecciona permisos y rastreadores de tus apps.",
    desc:"Mira qué permisos usa cada app, bloquea componentes, extrae APK y limpia datos. Control total sin root para casi todo.",
    kw:"permisos aplicaciones rastreadores privacidad herramientas apk" },
  { id:"fluffychat", name:"FluffyChat", cat:"priv", repo:"krille-chan/fluffychat", pkg:"im.fluffychat", os:["android","ios","windows","linux"], colors:["#db2777","#500724"], letter:"F",
    icon:"https://fluffychat.im/favicon.ico", homepage:"https://fluffychat.im/",
    tag:"Chat Matrix bonito y sencillo, para toda la familia.",
    desc:"Mensajería cifrada sobre Matrix con una interfaz amable, stickers y salas. Como WhatsApp, sin una empresa dueña.",
    kw:"chat mensajes matrix cifrado grupos privado" },
  { id:"fairemail", name:"FairEmail", cat:"prod", repo:"M66B/FairEmail", pkg:"eu.faircode.email", os:["android"], colors:["#0369a1","#082f49"], letter:"F",
    homepage:"https://email.faircode.eu/",
    tag:"Correo privado que te avisa si te rastrean.",
    desc:"Cliente de correo completo y de código abierto, con bloqueo de rastreadores y avisos de phishing.",
    kw:"correo email gmail mensajes privacidad" },
  { id:"fossify-gallery", name:"Fossify Gallery", cat:"leer", repo:"FossifyOrg/Gallery", pkg:"org.fossify.gallery", os:["android"], colors:["#d97706","#78350f"], letter:"F",
    icon:"https://www.fossify.org/favicon.ico", homepage:"https://www.fossify.org/",
    tag:"Galería de fotos sin anuncios ni rastreo.",
    desc:"Tus fotos y videos organizados, con editor básico y papelera. Sin cuenta y sin que nadie mire tu galería.",
    kw:"galeria fotos imagenes videos albumes" },
  { id:"immich", name:"Immich", cat:"prod", repo:"immich-app/immich", pkg:"app.alextran.immich", os:["android","ios"], colors:["#7c3aed","#312e81"], letter:"I",
    icon:"https://immich.app/favicon.ico", homepage:"https://immich.app/",
    tag:"Copia tus fotos a tu propio servidor, tipo Google Fotos.",
    desc:"Sube automáticamente las fotos del móvil a tu servidor casero y míralas desde cualquier sitio. Tus recuerdos, tuyos.",
    kw:"fotos copia seguridad nube google fotos servidor" },
  { id:"spotube", name:"Spotube", cat:"leer", repo:"KRTirtho/spotube", os:["windows","macos","linux","android"], colors:["#16a34a","#052e16"], letter:"S",
    icon:"https://spotube.krtirtho.dev/favicon.ico", homepage:"https://spotube.krtirtho.dev/",
    tag:"Música en streaming sin anuncios, con tus listas.",
    desc:"Escucha música usando tus listas de Spotify pero reproduciendo desde fuentes libres, sin anuncios ni cuenta premium.",
    kw:"musica escuchar canciones streaming spotify sin anuncios" },
  { id:"metrolist", name:"Metrolist", cat:"leer", repo:"mostafaalagamy/Metrolist", os:["android"], colors:["#dc2626","#7f1d1d"], letter:"M",
    icon:"https://raw.githubusercontent.com/mostafaalagamy/Metrolist/HEAD/fastlane/metadata/android/en-US/images/icon.png",
    tag:"YouTube Music sin anuncios y con descargas.",
    desc:"Cliente libre de música con letras, descargas y reproducción en segundo plano. Sin cuenta de Google.",
    kw:"musica youtube canciones escuchar sin anuncios descargar" },
  { id:"nextplayer", name:"Next Player", cat:"leer", repo:"anilbeesetti/nextplayer", pkg:"dev.anilbeesetti.nextplayer", os:["android"], colors:["#2563eb","#1e3a8a"], letter:"N",
    icon:"https://raw.githubusercontent.com/anilbeesetti/nextplayer/HEAD/fastlane/metadata/android/en-US/images/icon.png",
    tag:"Reproductor de video moderno y ligero para Android.",
    desc:"Abre tus videos con gestos, subtítulos y velocidad ajustable, con un diseño limpio y sin anuncios.",
    kw:"reproductor video peliculas mp4 subtitulos" },
  { id:"materialfiles", name:"Material Files", cat:"herr", repo:"zhanghai/MaterialFiles", pkg:"me.zhanghai.android.files", os:["android"], colors:["#0891b2","#164e63"], letter:"M",
    icon:"https://raw.githubusercontent.com/zhanghai/MaterialFiles/HEAD/fastlane/metadata/android/en-US/images/icon.png",
    tag:"Explorador de archivos limpio, con acceso a servidores.",
    desc:"Navega tus carpetas, descomprime ZIP y entra a servidores SMB/SFTP desde el móvil, sin publicidad.",
    kw:"archivos explorador carpetas zip gestor" },
  { id:"amaze", name:"Amaze File Manager", cat:"herr", repo:"TeamAmaze/AmazeFileManager", pkg:"com.amaze.filemanager", os:["android"], colors:["#d97706","#451a03"], letter:"A",
    icon:"https://raw.githubusercontent.com/TeamAmaze/AmazeFileManager/HEAD/fastlane/metadata/android/en-US/images/icon.png",
    tag:"Gestor de archivos completo y sin anuncios.",
    desc:"Copia, mueve, comprime y comparte archivos, con temas, pestañas y limpieza de espacio.",
    kw:"archivos explorador carpetas gestor zip" },
  { id:"acode", name:"Acode", cat:"dev", repo:"Acode-Foundation/Acode", pkg:"com.foxdebug.acodefree", os:["android"], colors:["#7c3aed","#2e1065"], letter:"A",
    icon:"https://acode.app/favicon.ico", homepage:"https://acode.app/",
    tag:"Editor de código en el móvil, con vista previa web.",
    desc:"Programa HTML, CSS, JavaScript y más desde el teléfono, con resaltado, terminal y Git.",
    kw:"editor codigo programar html android desarrollar" },
  { id:"shizuku", name:"Shizuku", cat:"herr", repo:"RikkaApps/Shizuku", pkg:"moe.shizuku.privileged.api", os:["android"], colors:["#334155","#020617"], letter:"S",
    icon:"https://shizuku.rikka.app/logo.png", homepage:"https://shizuku.rikka.app/",
    tag:"Permisos avanzados sin root para tus apps.",
    desc:"Da a otras apps permisos especiales del sistema sin rootear el teléfono, de forma controlada y reversible.",
    kw:"permisos root herramientas sistema android avanzado" },
  { id:"rufus", name:"Rufus", cat:"herr", repo:"pbatard/rufus", os:["windows"], colors:["#b45309","#451a03"], letter:"R",
    icon:"https://rufus.ie/favicon.ico", homepage:"https://rufus.ie/",
    tag:"Crea USB de arranque de Windows o Linux en minutos.",
    desc:"Pasa una ISO a un pendrive y arranca desde él para instalar sistemas o rescatar equipos.",
    kw:"usb arranque iso instalar windows linux pendrive" },
  { id:"ventoy", name:"Ventoy", cat:"herr", repo:"ventoy/Ventoy", os:["windows","linux"], colors:["#059669","#022c22"], letter:"V",
    icon:"https://www.ventoy.net/favicon.ico", homepage:"https://www.ventoy.net/",
    tag:"Un solo USB con todas tus ISO de arranque.",
    desc:"Copia las ISO al pendrive tal cual y elige cuál arrancar. Sin formatear cada vez.",
    kw:"usb arranque iso instalar sistemas pendrive multiboot" },
  { id:"windhawk", name:"Windhawk", cat:"herr", repo:"ramensoftware/windhawk", os:["windows"], colors:["#2563eb","#172554"], letter:"W",
    icon:"https://windhawk.net/favicon.ico", homepage:"https://windhawk.net/",
    tag:"Personaliza Windows con mods pequeños y reversibles.",
    desc:"Cambia la barra de tareas, el explorador y más con módulos de la comunidad que se activan y desactivan al instante.",
    kw:"personalizar windows mods barra tareas temas" },
  { id:"mos", name:"Mos", cat:"herr", repo:"Caldis/Mos", os:["macos"], colors:["#475569","#0f172a"], letter:"M",
    icon:"https://mos.caldis.me/favicon.ico", homepage:"https://mos.caldis.me/",
    tag:"Rueda del ratón suave en Mac, como debe ser.",
    desc:"Arregla el desplazamiento de ratones externos en macOS con suavizado e inversión por aplicación.",
    kw:"raton rueda desplazamiento scroll mac mouse" },
  { id:"linearmouse", name:"LinearMouse", cat:"herr", repo:"linearmouse/linearmouse", os:["macos"], colors:["#0891b2","#083344"], letter:"L",
    icon:"https://linearmouse.app/favicon.ico", homepage:"https://linearmouse.app/",
    tag:"Control fino del ratón y el trackpad en Mac.",
    desc:"Desactiva la aceleración, ajusta botones y desplazamiento por aplicación. Imprescindible para jugar o diseñar.",
    kw:"raton mouse aceleracion mac trackpad botones" },
  { id:"missioncenter", name:"Mission Center", cat:"herr", repo:"mission-center-devs/mission-center", os:["linux"], colors:["#7c3aed","#2e1065"], letter:"M",
    icon:"https://missioncenter.io/favicon.ico", homepage:"https://missioncenter.io/",
    tag:"El Administrador de tareas de Windows, en Linux.",
    desc:"CPU, memoria, GPU, disco y red con gráficas claras, y cierre de procesos que se cuelgan.",
    kw:"monitor sistema cpu memoria procesos linux rendimiento" },
  { id:"timeshift", name:"Timeshift", cat:"herr", repo:"linuxmint/timeshift", os:["linux"], colors:["#16a34a","#052e16"], letter:"T",
    icon:"https://raw.githubusercontent.com/linuxmint/timeshift/HEAD/src/share/pixmaps/timeshift.png",
    tag:"Puntos de restauración para tu Linux, como en Windows.",
    desc:"Fotografía el sistema y vuelve atrás si una actualización rompe algo. Tranquilidad total al actualizar.",
    kw:"copia seguridad restaurar sistema linux backup snapshot" },
  { id:"bleachbit", name:"BleachBit", cat:"herr", repo:"bleachbit/bleachbit", os:["windows","linux"], colors:["#2563eb","#1e3a8a"], letter:"B",
    icon:"https://www.bleachbit.org/favicon.ico", homepage:"https://www.bleachbit.org/",
    tag:"Limpia cachés y basura para recuperar espacio.",
    desc:"Borra temporales, historiales y cachés de cientos de programas, y tritura archivos de forma segura.",
    kw:"limpiar pc espacio basura cache optimizar" },
  { id:"chatgpt", name:"ChatGPT", cat:"prod", os:["windows","macos","android","ios"], colors:["#0f766e","#042f2e"], letter:"C",
    icon:"https://openai.com/favicon.ico", homepage:"https://chatgpt.com/download/",
    externalUrl:"https://chatgpt.com/download/",
    tag:"La app oficial de ChatGPT para tu ordenador y móvil.",
    desc:"Aplicación oficial de OpenAI: conversa, escribe, programa y analiza archivos con ChatGPT. No es de código abierto ni está en GitHub: se descarga desde la web oficial de OpenAI (o la tienda de tu sistema), y por eso FoxStore te lleva allí en vez de darte un instalador de GitHub.",
    kw:"chatgpt ia inteligencia artificial chat openai asistente escribir" },
  { id:"anira", name:"Anira", cat:"leer", repo:"Salvador9797/Anira", pkg:"app.anira.anime", os:["android"], colors:["#111827","#ea580c"], letter:"A",
    icon:"https://raw.githubusercontent.com/Salvador9797/Anira/HEAD/assets/icon.png",
    tag:"Tu anime, sin fricción: catálogo, subtítulos en español y sin anuncios.",
    desc:"Aplicación nativa de Android para ver anime con diseño oscuro, listas personales y reproducción fluida. Hecha en español, sin cuenta obligatoria.",
    kw:"ver anime subtitulos espanol series streaming anira" },
  { id:"juntos", name:"Juntos", cat:"prod", repo:"Salvador9797/juntos", os:["android"], colors:["#db2777","#500724"], letter:"J",
    icon:"https://raw.githubusercontent.com/Salvador9797/juntos/HEAD/fastlane/metadata/android/en-US/images/icon.png",
    tag:"Agenda en pareja: sus planes, en un mismo lugar.",
    desc:"Organicen actividades, fechas y pendientes compartidos; ambos pueden editar la agenda. Ideal para parejas y familia.",
    kw:"agenda pareja calendario planes actividades juntos familia" },
  { id:"warehouse", name:"Warehouse", cat:"herr", repo:"flattool/warehouse", os:["linux"], colors:["#db2777","#500724"], letter:"W",
    icon:"https://raw.githubusercontent.com/flattool/warehouse/HEAD/data/icons/hicolor/scalable/apps/io.github.flattool.Warehouse.svg",
    tag:"Gestiona tus Flatpak y sus datos en Linux.",
    desc:"Mira cuánto ocupan tus apps Flatpak, borra datos sobrantes y cambia de rama sin terminal.",
    kw:"flatpak aplicaciones linux gestionar espacio" }

];
/* Iconos verificados (HTTP 200 e imagen real, comprobados con curl el
   2026-12-12) y webs oficiales de la semilla original. Lo que no tiene
   icono verificado aquí lo resuelve la cadena de iconos (F-Droid/Izzy
   por paquete, fastlane, repo, favicon de la web oficial…). */
var SEED_ICONS = {
  localsend:"https://localsend.org/favicon.ico", joplin:"https://joplinapp.org/favicon.ico",
  bitwarden:"https://bitwarden.com/favicon.ico", keepassxc:"https://keepassxc.org/favicon.ico",
  qbittorrent:"https://www.qbittorrent.org/favicon.ico", transmission:"https://transmissionbt.com/favicon.ico",
  "telegram-desktop":"https://telegram.org/favicon.ico", "signal-desktop":"https://signal.org/favicon.ico",
  mindustry:"https://raw.githubusercontent.com/Anuken/Mindustry/HEAD/core/assets-raw/sprites/ui/logo.png",
  godot:"https://godotengine.org/favicon.ico", obs:"https://obsproject.com/favicon.ico",
  audacity:"https://www.audacityteam.org/favicon.ico", handbrake:"https://handbrake.fr/favicon.ico",
  sharex:"https://getsharex.com/favicon.ico", heroic:"https://heroicgameslauncher.com/favicon.ico",
  bottles:"https://usebottles.com/favicon.png", notepadpp:"https://notepad-plus-plus.org/favicon.ico",
  "7zip":"https://www.7-zip.org/favicon.ico", "flow-launcher":"https://www.flowlauncher.com/favicon.ico",
  "windows-terminal":"https://raw.githubusercontent.com/microsoft/terminal/HEAD/res/terminal.ico",
  "zen-browser":"https://zen-browser.app/favicon.ico", brave:"https://brave.com/favicon.ico",
  rectangle:"https://rectangleapp.com/favicon.ico", lutris:"https://lutris.net/favicon.ico",
  mihon:"https://mihon.app/favicon.ico", aniyomi:"https://aniyomi.org/favicon.ico",
  newpipe:"https://newpipe.net/favicon.ico",
  seal:"https://raw.githubusercontent.com/JunkFood02/Seal/HEAD/fastlane/metadata/android/en-US/images/icon.png",
  libretube:"https://libretube.dev/favicon.svg", keepassdx:"https://www.keepassdx.com/favicon.ico",
  "organic-maps":"https://organicmaps.app/favicon.ico",
  obtainium:"https://raw.githubusercontent.com/ImranR98/Obtainium/HEAD/assets/graphics/icon.png",
  aurora:"https://auroraoss.com/favicon.svg", thunderbird:"https://www.thunderbird.net/favicon.ico",
  "gear-lever":"https://raw.githubusercontent.com/mijorus/gearlever/HEAD/data/icons/hicolor/scalable/apps/it.mijorus.gearlever.svg",
  /* verificados en vivo (200 + imagen) el 2026-12-12; PowerToys, AltTab
     y 2048 no publican logo estable en repo/web: social preview
     oficial de GitHub, reconocible y nunca la letra */
  element:"https://raw.githubusercontent.com/element-hq/element-desktop/HEAD/build/icon.png",
  nextcloud:"https://f-droid.org/repo/com.nextcloud.client/en-US/icon.png",
  syncthing:"https://icons.duckduckgo.com/ip3/syncthing.net.ico",
  rustdesk:"https://raw.githubusercontent.com/rustdesk/rustdesk/HEAD/fastlane/metadata/android/en-US/images/icon.png",
  freetube:"https://icons.duckduckgo.com/ip3/freetubeapp.io.ico",
  jellyfin:"https://f-droid.org/repo/org.jellyfin.mobile/en-US/icon.png",
  powertoys:"https://opengraph.githubassets.com/1/microsoft/PowerToys",
  iina:"https://icons.duckduckgo.com/ip3/iina.io.ico",
  "alt-tab":"https://opengraph.githubassets.com/1/lwouis/alt-tab-macos",
  maccy:"https://icons.duckduckgo.com/ip3/maccy.app.ico",
  stats:"https://cdn.mac-stats.com/assets/icon.png",
  ice:"https://raw.githubusercontent.com/jordanbaird/Ice/HEAD/Ice/Assets.xcassets/AppIcon.appiconset/icon_256x256.png",
  flatseal:"https://raw.githubusercontent.com/tchx84/Flatseal/master/data/icons/com.github.tchx84.Flatseal.svg",
  antennapod:"https://icons.duckduckgo.com/ip3/antennapod.org.ico",
  "vlc-android":"https://f-droid.org/repo/org.videolan.vlc/en-US/icon.png",
  molly:"https://icons.duckduckgo.com/ip3/molly.im.ico",
  aegis:"https://apt.izzysoft.de/fdroid/repo/com.beemdevelopment.aegis/en-US/icon.png",
  droidify:"https://f-droid.org/repo/com.looker.droidify/en-US/icon.png",
  shattered:"https://icons.duckduckgo.com/ip3/shatteredpixel.com.ico",
  game2048:"https://opengraph.githubassets.com/1/uberspot/2048-android",
  zed:"https://icons.duckduckgo.com/ip3/zed.dev.ico",
  logseq:"https://raw.githubusercontent.com/logseq/logseq/HEAD/fastlane/metadata/android/en-US/images/icon.png",
  fairemail:"https://f-droid.org/repo/eu.faircode.email/en-US/icon.png"
};
var SEED_HOME = {
  localsend:"https://localsend.org/", joplin:"https://joplinapp.org/", bitwarden:"https://bitwarden.com/",
  keepassxc:"https://keepassxc.org/", element:"https://element.io/", nextcloud:"https://nextcloud.com/",
  syncthing:"https://syncthing.net/", rustdesk:"https://rustdesk.com/", qbittorrent:"https://www.qbittorrent.org/",
  transmission:"https://transmissionbt.com/", "telegram-desktop":"https://telegram.org/",
  "signal-desktop":"https://signal.org/", freetube:"https://freetubeapp.io/", jellyfin:"https://jellyfin.org/",
  godot:"https://godotengine.org/", obs:"https://obsproject.com/", audacity:"https://www.audacityteam.org/",
  handbrake:"https://handbrake.fr/", sharex:"https://getsharex.com/", heroic:"https://heroicgameslauncher.com/",
  bottles:"https://usebottles.com/", notepadpp:"https://notepad-plus-plus.org/", "7zip":"https://www.7-zip.org/",
  "flow-launcher":"https://www.flowlauncher.com/", "zen-browser":"https://zen-browser.app/",
  brave:"https://brave.com/", iina:"https://iina.io/", rectangle:"https://rectangleapp.com/",
  maccy:"https://maccy.app/", lutris:"https://lutris.net/", mihon:"https://mihon.app/",
  aniyomi:"https://aniyomi.org/", newpipe:"https://newpipe.net/", libretube:"https://libretube.dev/",
  antennapod:"https://antennapod.org/", "vlc-android":"https://www.videolan.org/", molly:"https://molly.im/",
  aegis:"https://getaegis.app/", keepassdx:"https://www.keepassdx.com/", "organic-maps":"https://organicmaps.app/",
  aurora:"https://auroraoss.com/", shattered:"https://shatteredpixel.com/", thunderbird:"https://www.thunderbird.net/"
};
SEED.forEach(function (a) {
  if (!a.icon && SEED_ICONS[a.id]) a.icon = SEED_ICONS[a.id];
  if (!a.homepage && SEED_HOME[a.id]) a.homepage = SEED_HOME[a.id];
});

/* ---------------- utilidades ---------------- */
var $ = function (id) { return document.getElementById(id); };
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
function norm(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}
/* Solo HTTPS y sin credenciales incrustadas: cualquier URL que venga
   de GitHub/F-Droid/Izzy (web oficial, icono, instalador) pasa por aquí
   antes de entrar en un href/src. Así un homepage "javascript:..." o
   un enlace http quedan fuera. Devuelve la URL o null. */
function safeUrl(u) {
  if (!u || typeof u !== "string") return null;
  try {
    var url = new URL(u.trim());
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch (e) { return null; }
}
function isAvatarUrl(u) {
  return !!u && /(^|\.)avatars\.githubusercontent\.com/i.test(u);
}
/* El zorro de FoxStore nunca es el logo de otra app (v4.3). */
function isFoxStoreOwnIconUrl(u) {
  if (!u) return false;
  var clean = String(u).split("?")[0].toLowerCase();
  return clean.indexOf("logo-zorro") > -1 || clean.indexOf("foxstore-logo") > -1 ||
    clean.indexOf("foxstore-icon") > -1;
}
function isFoxStoreItself(app) {
  return !!app && (app.pkg === "com.novastore.app" ||
    /^(salva-oss\/NovaStore|salva-oss\/Nova-Store)$/i.test(app.repo || ""));
}
/* fetch con tiempo límite: nada se queda colgado minutos. */
function fetchTimeout(url, opts, ms) {
  opts = opts || {};
  if (!window.AbortController) return fetch(url, opts);
  var ctrl = new AbortController();
  var timer = setTimeout(function () { ctrl.abort(); }, ms || 9000);
  var merged = {};
  Object.keys(opts).forEach(function (k) { merged[k] = opts[k]; });
  if (!merged.signal) merged.signal = ctrl.signal;
  return fetch(url, merged).then(function (res) {
    clearTimeout(timer); return res;
  }, function (err) {
    clearTimeout(timer);
    if (err && err.name === "AbortError") {
      var e = new Error("timeout"); e.timeout = true; throw e;
    }
    throw err;
  });
}
/* Ejecuta fn sobre items con paralelismo acotado, en orden de llegada. */
function mapPool(items, limit, fn) {
  var idx = 0, results = new Array(items.length);
  function worker() {
    if (idx >= items.length) return Promise.resolve();
    var i = idx++;
    return Promise.resolve().then(function () { return fn(items[i], i); })
      .then(function (r) { results[i] = r; }, function (e) { results[i] = { error: e }; })
      .then(worker);
  }
  var workers = [];
  for (var w = 0; w < Math.min(limit, items.length); w++) workers.push(worker());
  return Promise.all(workers).then(function () { return results; });
}
function fmtStars(n) {
  if (n == null) return "…";
  if (n >= 1000) return (Math.round(n / 100) / 10).toString().replace(".", ",") + " mil";
  return "" + n;
}
function fmtSize(b) {
  if (!b) return "tamaño desconocido";
  if (b >= 1073741824) return (Math.round(b / 107374182.4) / 10).toString().replace(".", ",") + " GB";
  if (b >= 1048576) return (Math.round(b / 104857.6) / 10).toString().replace(".", ",") + " MB";
  return Math.max(1, Math.round(b / 1024)) + " KB";
}
function fmtDate(iso) {
  if (!iso) return "fecha desconocida";
  var d = new Date(iso), days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (days <= 0) return "hoy";
  if (days === 1) return "ayer";
  if (days < 30) return "hace " + days + " días";
  if (days < 365) { var m = Math.floor(days / 30); return "hace " + m + (m === 1 ? " mes" : " meses"); }
  return d.toLocaleDateString("es");
}
var starSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z"/></svg>';
var heartSvg = '<svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-9.3-9C1.3 8 3.4 4.9 6.7 4.9c2 0 3.9 1.1 5.3 3 1.4-1.9 3.3-3 5.3-3 3.3 0 5.4 3.1 4 6.6-1.8 4.4-9.3 9-9.3 9z"/></svg>';

/* ---------------- almacenamiento local ---------------- */
var LS = {
  cache: "novastore-pwa-cache-v1",
  favs: "novastore-pwa-favs-v1",
  os: "novastore-pwa-os-v1",
  catalog: "novastore-pwa-catalog-v1",
  sort: "novastore-pwa-sort-v1",
  period: "novastore-pwa-period-v1",
  index: "foxstore-pwa-index-v2",
  icons: "foxstore-pwa-icons-v2",
  tracked: "foxstore-pwa-tracked-v1",
  history: "foxstore-pwa-history-v1",
  ui: "foxstore-pwa-ui-v1",
  arch: "foxstore-pwa-arch-v1",
  theme: "foxstore-pwa-theme-v1",
  textSize: "foxstore-pwa-textsize-v1",
  lastBg: "foxstore-pwa-lastbg-v1",
  lastUpdateCheck: "foxstore-pwa-lastupd-v1"
};
function loadJSON(key, fallback) {
  try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
  catch (e) { return fallback; }
}
function saveJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* sin espacio: se sigue sin caché */ }
}

/* Caché con caducidad (TTL) para no gastar el límite de GitHub. */
var cacheStore = loadJSON(LS.cache, {});
function cacheGet(key) {
  var hit = cacheStore[key];
  if (!hit) return null;
  if (Date.now() > hit.exp) { delete cacheStore[key]; return null; }
  return hit.data;
}
function cacheSet(key, data, ttlMs) {
  cacheStore[key] = { exp: Date.now() + ttlMs, data: data };
  var keys = Object.keys(cacheStore);
  if (keys.length > 220) { /* poda: fuera lo que caduca antes */
    keys.sort(function (a, b) { return cacheStore[a].exp - cacheStore[b].exp; });
    for (var i = 0; i < keys.length - 220; i++) delete cacheStore[keys[i]];
  }
  saveJSON(LS.cache, cacheStore);
}
var TTL = { search: 6 * 3600e3, discover: 6 * 3600e3, release: 6 * 3600e3, repo: 24 * 3600e3, fdroid: 24 * 3600e3 };

/* ---------------- estado ---------------- */
var detectedOs = detectOs();
if (detectedOs === "ios") detectedOs = "all"; /* Android no muestra pastilla iOS */
var deviceArch = detectArch();
var SORTS = [
  { id: "stars",    name: "Más estrellas" },
  { id: "updated",  name: "Actualizados recientemente" },
  { id: "released", name: "Lanzados recientemente" },
  { id: "name",     name: "Nombre (A–Z)" }
];
var PERIODS = [
  { id: "7",   name: "Última semana", days: 7 },
  { id: "30",  name: "Último mes",    days: 30 },
  { id: "365", name: "Último año",    days: 365 },
  { id: "all", name: "Todo",          days: 0 }
];
var state = {
  os: loadJSON(LS.os, null) || detectedOs,
  view: "home",
  cat: "all",
  sort: loadJSON(LS.sort, "stars"),
  period: loadJSON(LS.period, "all"),
  detailId: null,
  searching: false,
  rate: null, /* {remaining, limit, reset} de la última respuesta de GitHub */
  archSel: loadJSON(LS.arch, "auto"),
  discoverPage: {},
  exploreMode: "seleccion",
  exploreSource: "todas",
  bgBusy: false
};
if (!SORTS.some(function (s) { return s.id === state.sort; })) state.sort = "stars";
if (!PERIODS.some(function (p) { return p.id === state.period; })) state.period = "all";
if (state.os === "ios" || !OSES.some(function (o) { return o.id === state.os; })) state.os = detectedOs;
else if (state.os === "all" && detectedOs !== "all" && !loadJSON(LS.os, null)) state.os = detectedOs;
var favs = loadJSON(LS.favs, {}); /* id -> app guardada (para funcionar sin conexión) */

/* Registro de programas conocidos en esta sesión (semilla + descubiertos). */
var registry = {};
function registerApp(app) {
  if (!app.id) app.id = app.repo ? "gh:" + app.repo.toLowerCase() : "pkg:" + (app.pkg || app.name);
  if (registry[app.id]) {
    var prev = registry[app.id];
    Object.keys(app).forEach(function (k) { if (app[k] != null) prev[k] = app[k]; });
    return prev;
  }
  registry[app.id] = app;
  return app;
}
SEED.forEach(function (a) { a.seed = true; registerApp(a); });
/* Índice propio persistente: crece con cada descubrimiento/búsqueda/
   ficha verificada y alimenta Inicio, Explorar, Novedades y la
   búsqueda local desde la primera pintura, también sin conexión.
   Compacto (sin notas largas ni descripciones enormes), máximo 600
   programas, poda por antigüedad. Incluye el cryptoProfile vigente. */
function sanitizeStoredApp(a) {
  if (!a || !a.id || !a.name) return null;
  if (a.icon && (isAvatarUrl(a.icon) || !safeUrl(a.icon) || (isFoxStoreOwnIconUrl(a.icon) && !isFoxStoreItself(a)))) a.icon = null;
  a.homepage = safeUrl(a.homepage);
  a.assets = (a.assets || []).filter(function (x) { return x && safeUrl(x.url); }).slice(0, 16);
  return a;
}
(function loadIndex() {
  var idx = loadJSON(LS.index, null);
  var apps = (idx && idx.apps) || [];
  /* migración del catálogo v4.1 */
  if (!apps.length) apps = loadJSON(LS.catalog, []);
  apps.forEach(function (a) {
    a = sanitizeStoredApp(a);
    if (a && !registry[a.id]) registerApp(a);
    else if (a && registry[a.id] && registry[a.id].seed) {
      var seed = registry[a.id];
      ["stars","forks","downloadsLatest","downloadsTotal","version","releaseDate","updatedAt","createdAt","assets","verifiedAt","language","license","screenshots"].forEach(function (k) {
        if (seed[k] == null && a[k] != null) seed[k] = a[k];
      });
    }
  });
})();
/* Datos ya consultados en visitas anteriores (caché repo:/rel:): se
   aplican a la semilla y al índice antes de pintar, sin gastar red. */
(function hydrateFromCache() {
  Object.keys(registry).forEach(function (k) {
    var a = registry[k];
    if (!a.repo) return;
    var info = cacheGet("repo:" + a.repo.toLowerCase());
    if (info) {
      if (a.stars == null && info.stargazers_count != null) a.stars = info.stargazers_count;
      if (a.forks == null && info.forks_count != null) a.forks = info.forks_count;
      if (!a.updatedAt) a.updatedAt = info.pushed_at || info.updated_at || null;
      if (!a.createdAt) a.createdAt = info.created_at || null;
      if (!a.language && info.language) a.language = info.language;
      if (!a.license && info.license && info.license.spdx_id &&
          info.license.spdx_id !== "NOASSERTION") a.license = info.license.spdx_id;
    }
    var rel = cacheGet("rel:" + a.repo.toLowerCase());
    if (rel) {
      if ((!a.assets || !a.assets.length) && rel.assets && rel.assets.length) {
        a.assets = rel.assets.filter(function (x) { return x && safeUrl(x.url); });
        if (a.assets.length && !a.verifiedAt) a.verifiedAt = Date.now();
      }
      if (!a.version && rel.version) a.version = rel.version;
      if (!a.releaseDate && rel.date) a.releaseDate = rel.date;
      if (a.downloadsLatest == null && rel.downloadsLatest != null) a.downloadsLatest = rel.downloadsLatest;
      if (a.downloadsTotal == null && rel.downloadsTotal != null) a.downloadsTotal = rel.downloadsTotal;
    }
  });
})();
function compactApp(a) {
  return { id:a.id, name:a.name, tag:(a.tag||"").slice(0,220), cat:a.cat, repo:a.repo||null,
    repos:a.repos||null, pkg:a.pkg||null, os:a.os||null, colors:a.colors||null, letter:a.letter||null,
    icon:(a.icon && !isAvatarUrl(a.icon) && !(isFoxStoreOwnIconUrl(a.icon) && !isFoxStoreItself(a))) ? a.icon : null, homepage:safeUrl(a.homepage),
    stars:(a.stars==null?null:a.stars), forks:(a.forks==null?null:a.forks),
    downloadsLatest:(a.downloadsLatest==null?null:a.downloadsLatest),
    downloadsTotal:(a.downloadsTotal==null?null:a.downloadsTotal),
    screenshots:(a.screenshots||[]).slice(0,8), version:a.version||null, releaseDate:a.releaseDate||null,
    updatedAt:a.updatedAt||null, createdAt:a.createdAt||null, language:a.language||null,
    license:a.license||null, topics:(a.topics||[]).slice(0,8), kw:(a.kw||"").slice(0,200),
    assets:(a.assets||[]).slice(0,16), verifiedAt:a.verifiedAt||null,
    firstSeen:a.firstSeen||Date.now(), lastSeen:a.lastSeen||Date.now(),
    pqcSignatures:(a.pqcSignatures||[]).slice(0,4), checksumFiles:(a.checksumFiles||[]).slice(0,4),
    iconAsset:a.iconAsset||null };
}
var persistTimer = null;
function persistIndex() {
  if (persistTimer) return; /* agrupa escrituras: localStorage es lento */
  persistTimer = setTimeout(function () {
    persistTimer = null;
    var list = Object.keys(registry).map(function (k) { return registry[k]; })
      .filter(function (a) { return a.repo || a.pkg; })
      .sort(function (a,b) { return (b.lastSeen||0)-(a.lastSeen||0); })
      .slice(0, 600).map(compactApp);
    saveJSON(LS.index, { v:2, savedAt:Date.now(), cryptoProfile:CRYPTO_PROFILE, apps:list });
  }, 400);
}
function persistCatalog() { persistIndex(); } /* nombre anterior */
function touchApp(app) {
  var now = Date.now();
  if (!app.firstSeen) app.firstSeen = now;
  app.lastSeen = now;
}

/* ---------------- GitHub API (sin claves) ---------------- */
var GH = "https://api.github.com";
function ghFetch(path) {
  return fetchTimeout(GH + path, { headers: { "Accept": "application/vnd.github+json" } }, 10000)
    .then(function (res) {
      var remaining = res.headers.get("x-ratelimit-remaining");
      var limit = res.headers.get("x-ratelimit-limit");
      var reset = res.headers.get("x-ratelimit-reset");
      if (remaining != null) {
        state.rate = { remaining: +remaining, limit: +limit, reset: reset ? +reset * 1000 : null };
      }
      if (res.status === 403 || res.status === 429) {
        var err = new Error("rate-limit");
        err.rateLimit = true;
        err.reset = state.rate && state.rate.reset;
        throw err;
      }
      if (res.status === 404) { var e404 = new Error("not-found"); e404.notFound = true; throw e404; }
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    });
}
function rateLimitMessage(err) {
  var when = err && err.reset
    ? " Se renueva sobre las " + new Date(err.reset).toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit" }) + "."
    : " Espera unos minutos y vuelve a intentarlo.";
  return "GitHub ha alcanzado su límite gratuito sin cuenta para esta conexión (unas 10 búsquedas/min y 60 consultas/hora)." +
    when + " Mientras tanto ves el catálogo guardado en tu dispositivo.";
}

/* ---------------- clasificación de instaladores ---------------- */
var JUNK = /(\.sig|\.asc|\.sha\d*|\.md5|\.txt|\.json|\.yml|\.yaml|\.blockmap|\.zsync|\.pdb|\.symbols?\.|\.dSYM|source[-_ ]?code|\.src\.|checksums?|sbom|\.spdx)/i;
function archOf(name) {
  var n = name.toLowerCase();
  if (/arm64|aarch64|woa64|win[-_]?arm/.test(n)) return "arm64"; /* woa64 = Windows on ARM (darktable) */
  if (/armv7|armeabi|armhf/.test(n)) return "arm";
  if (/x86[_-]?64|amd64|win64|x64|intel/.test(n)) return "x64";
  if (/i386|i686|x86(?![_-]?64)|win32/.test(n)) return "x86";
  if (/universal|noarch|all/.test(n)) return "universal";
  return null;
}
/* Devuelve {os, kind} o null si no es un instalador reconocible.
   Windows exe/msi/msix(+bundle)/appx, macOS dmg/pkg, Linux
   AppImage/deb/rpm/flatpak(+ref)/snap/tar.*, Android apk,
   HarmonyOS hap (+ apk compatible), iOS ipa. */
function classifyAsset(name) {
  var n = name.toLowerCase();
  if (JUNK.test(n)) return null;
  if (/\.hap$/.test(n)) return { os: "harmonyos", kind: "HAP" };
  if (/\.apk$/.test(n)) return { os: "android", kind: "APK" };
  if (/\.ipa$/.test(n)) return { os: "ios", kind: "IPA" };
  if (/\.(msixbundle|appxbundle)$/.test(n)) return { os: "windows", kind: n.split(".").pop().toUpperCase() };
  if (/\.(exe|msi|msix|appx)$/.test(n)) return { os: "windows", kind: n.split(".").pop().toUpperCase() };
  if (/\.(dmg|pkg)$/.test(n)) return { os: "macos", kind: n.split(".").pop().toUpperCase() };
  if (/\.appimage$/.test(n)) return { os: "linux", kind: "AppImage" };
  if (/\.deb$/.test(n)) return { os: "linux", kind: "DEB" };
  if (/\.rpm$/.test(n)) return { os: "linux", kind: "RPM" };
  if (/\.flatpak(ref)?$/.test(n)) return { os: "linux", kind: "Flatpak" };
  if (/\.snap$/.test(n)) return { os: "linux", kind: "Snap" };
  if (/\.pkg\.tar\.(zst|xz|gz)$/.test(n)) return { os: "linux", kind: "tar (Arch)" };
  if (/\.run$/.test(n) && /(linux|amd64|x86_64|arm64)/.test(n)) return { os: "linux", kind: "RUN" };
  /* paquetes comprimidos: solo si el nombre dice para qué sistema es */
  if (/\.(zip|7z|tar\.gz|tar\.xz|tar\.bz2|tar\.zst|tgz)$/.test(n)) {
    var ext = /\.tar\.(gz|xz|bz2|zst)$/.test(n) ? "tar." + n.split(".").pop() : n.split(".").pop();
    if (/(win|windows|msvc|mingw|woa64)/.test(n)) return { os: "windows", kind: ext.toUpperCase() + " portable" };
    if (/(mac|macos|darwin|osx|apple)/.test(n)) return { os: "macos", kind: ext.toUpperCase() };
    if (/(linux|gnu|musl|ubuntu|debian|fedora|arch)/.test(n)) return { os: "linux", kind: ext.toUpperCase() };
    if (/\.app\.zip$/.test(n)) return { os: "macos", kind: "ZIP (.app)" };
    return null; /* comprimido sin sistema claro: no se adivina */
  }
  return null;
}
/* Archivos de huellas publicados en la release (SHA-256/512). */
function isChecksumAsset(name) {
  return /(sha256|sha512|checksums?|shasums?)/i.test(name) &&
    !/\.(sig|asc|pem|key)$/i.test(name);
}
/* Detección (sin verificar) de firmas híbridas post-cuánticas. */
function pqcOfAsset(name) {
  var n = name.toLowerCase();
  if (/ml[-_]?dsa|dilithium/.test(n)) return "ML-DSA";
  if (/slh[-_]?dsa|sphincs/.test(n)) return "SLH-DSA";
  if (/(pqc|post[-_]?quantum|hybrid)/.test(n) && /\.(sig|asc|sign|pem|txt)$/.test(n)) return "PQC híbrida";
  return null;
}
function isIconAsset(name) {
  return /(^|[-_.\/])(icon|logo|appicon)[-_.0-9a-z]*\.(png|svg|ico|webp)$/i.test(name) ||
    /\.(png|svg)$/i.test(name) && /(icon|logo)/i.test(name);
}
function normalizeAssets(release, repo) {
  var out = [];
  (release.assets || []).forEach(function (a) {
    var c = classifyAsset(a.name);
    if (!c) return;
    var url = safeUrl(a.browser_download_url);
    if (!url) return; /* solo HTTPS: un instalador http no se ofrece */
    out.push({
      name: a.name, url: url, size: a.size,
      downloads: a.download_count || 0,
      os: c.os, kind: c.kind, arch: archOf(a.name),
      version: (release.tag_name || "").replace(/^v/i, ""),
      date: release.published_at, repo: repo,
      sha256: (a.digest && a.digest.indexOf("sha256:") === 0) ? a.digest.slice(7) : null,
      sha512: (a.digest && a.digest.indexOf("sha512:") === 0) ? a.digest.slice(7) : null
    });
  });
  return out;
}
/* Orden de preferencia de formato por sistema. */
var KIND_RANK = {
  windows: ["MSI", "EXE", "MSIX", "MSIXBUNDLE", "APPX", "APPXBUNDLE"],
  macos: ["DMG", "PKG"],
  linux: ["AppImage", "DEB", "RPM", "Flatpak", "Snap", "RUN"],
  android: ["APK"],
  harmonyos: ["HAP", "APK"],
  ios: ["IPA"]
};
/* Arquitectura que manda al elegir instalador: la elegida a mano si la
   hay; si no, la detectada (userAgentData de alta entropía cuando el
   navegador la expone, o el user-agent). En móvil se asume arm64. */
function effectiveArch(os) {
  if (state.archSel && state.archSel !== "auto") return state.archSel;
  if (os === "android" || os === "harmonyos" || os === "ios") {
    return (deviceArch === "arm64" || deviceArch === "arm") ? deviceArch : "arm64";
  }
  return deviceArch || "x64";
}
function assetScore(asset, os) {
  var score = 0;
  var rank = (KIND_RANK[os] || []).indexOf(asset.kind);
  score += rank === -1 ? 40 : rank * 10; /* portable/comprimido va después del instalador */
  var n = asset.name.toLowerCase();
  if (/debug|nightly|snapshot|beta|alpha|rc\d|preview|insider|test/.test(n)) score += 60;
  /* En móvil casi todo es arm64, aunque se descargue desde un PC x64. */
  var want = effectiveArch(os);
  if (asset.arch === want) score -= 8;
  else if (asset.arch === "universal" || !asset.arch) score -= 2;
  else if (asset.arch === "x86" && want === "x64") score += 15;
  else score += 25; /* otra arquitectura: al final, pero se muestra */
  return score;
}
function sortAssets(assets, os) {
  return assets.slice().sort(function (a, b) { return assetScore(a, os) - assetScore(b, os); });
}
function assetsForOs(assets, os) {
  return (assets || []).filter(function (a) {
    if (os === "harmonyos") return a.os === "harmonyos" || a.os === "android";
    return a.os === os;
  });
}
function bestAsset(assets, os) {
  var list = sortAssets(assetsForOs(assets, os), os);
  return list.length ? list[0] : null;
}
function osesOfAssets(assets) {
  var seen = {};
  (assets || []).forEach(function (a) { seen[a.os] = true; });
  return Object.keys(seen);
}

/* ---------------- confianza (semáforo orientativo) ---------------- */
function trustOf(app) {
  if (app.pkg && (app.fdroid || app.izzy || app.seed)) {
    return { level: "ok", label: "Verificada en F-Droid/Izzy",
      text: "Está en F-Droid o IzzyOnDroid: código abierto revisado y compilado por su equipo antes de publicarlo." };
  }
  var stars = app.stars, recent = app.releaseDate &&
    (Date.now() - new Date(app.releaseDate).getTime()) < 365 * 86400000;
  if (app.assets && app.assets.length && stars != null && stars >= 1000 && recent) {
    return { level: "ok", label: "Popular y activo en GitHub",
      text: "Repositorio muy usado (" + fmtStars(stars) + " estrellas) con versiones recientes. El instalador viene del repositorio oficial del autor." };
  }
  if (app.assets && app.assets.length) {
    return { level: "warn", label: "Solo GitHub: revisa antes",
      text: "Tiene instalador en su repositorio oficial, pero es poco conocido o lleva tiempo sin actualizar. Mira las estrellas, la fecha y los comentarios del proyecto antes de instalar." };
  }
  var seedForOs = app.seed && (state.os === "all" ||
    (app.os || []).indexOf(state.os) > -1 ||
    (state.os === "harmonyos" && (app.os || []).indexOf("android") > -1));
  if (!app.verifiedAt || seedForOs) {
    return { level: "warn", label: "Instalador por verificar",
      text: seedForOs && state.os !== "all"
        ? "Está en el catálogo curado de FoxStore para " + osName(state.os) +
          ", pero aún no hemos podido confirmar el instalador en su última versión de GitHub" +
          (navigator.onLine ? " (puede que GitHub tarde o haya alcanzado su límite gratuito)." : " porque estás sin conexión.") +
          " Vuelve a abrir la ficha con conexión y se verificará en la fuente oficial."
        : "Aún no hemos podido comprobar su última versión en GitHub" +
          (navigator.onLine ? " (puede que GitHub tarde o haya alcanzado su límite gratuito)." : " porque estás sin conexión.") +
          " Vuelve a abrir la ficha con conexión y se verificará en la fuente oficial." };
  }
  return { level: "bad", label: "Sin instalador verificado",
    text: "No hemos encontrado instalador en su última versión de GitHub. Puede que se instale desde su web, desde la tienda de tu sistema o compilando el código." };
}
var shieldSvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V6z"/><path d="m9 12 2 2 4-4.5"/></svg>';
function trustPill(app) {
  var t = trustOf(app);
  var label = t.level === "ok" ? "Verificada"
    : t.label.indexOf("Solo GitHub") === 0 ? "Solo GitHub"
    : t.level === "warn" ? "Por verificar" : "Sin verificar";
  return '<span class="pill ' + t.level + '">' + shieldSvg + esc(label) + "</span>";
}

/* ---------------- búsqueda en español -> inglés ---------------- */
var PHRASES = [
  ["descargar videos de youtube", "youtube downloader"], ["descargar videos", "video downloader"],
  ["descargar musica", "music downloader"], ["descargar canciones", "music downloader"],
  ["bloquear anuncios", "ad blocker"], ["sin anuncios", "ad free"],
  ["leer manhwa", "manhwa reader"], ["leer manga", "manga reader"],
  ["leer libros", "ebook reader"], ["libros electronicos", "ebook reader"],
  ["mapas sin internet", "offline maps"], ["mapas sin conexion", "offline maps"],
  ["editor de video", "video editor"], ["editar videos", "video editor"],
  ["editor de fotos", "photo editor"], ["editar fotos", "photo editor"],
  ["editor de imagenes", "image editor"], ["editor de audio", "audio editor"],
  ["grabar pantalla", "screen recorder"], ["captura de pantalla", "screenshot"],
  ["capturas de pantalla", "screenshot tool"],
  ["reproductor de musica", "music player"], ["reproductor de video", "video player"],
  ["gestor de contrasenas", "password manager"], ["contrasenas", "password manager"],
  ["navegador privado", "privacy browser"], ["correo electronico", "email client"],
  ["tomar notas", "notes app"], ["hacer notas", "notes app"],
  ["control remoto", "remote desktop"], ["escritorio remoto", "remote desktop"],
  ["enviar archivos", "file transfer"], ["compartir archivos", "file sharing"],
  ["convertir videos", "video converter"], ["convertir formatos", "file converter"],
  ["comprimir archivos", "file archiver"], ["descomprimir", "archive extractor"],
  ["ver anime", "anime streaming"], ["ver peliculas", "media player"],
  ["escuchar musica", "music player"], ["escuchar podcasts", "podcast player"],
  ["limpiar el pc", "system cleaner"], ["limpiar windows", "windows cleaner"],
  ["antivirus gratis", "antivirus"], ["copia de seguridad", "backup"],
  ["sincronizar archivos", "file sync"], ["nube privada", "self hosted cloud"],
  ["crear juegos", "game engine"], ["juegos gratis", "games"],
  ["editor de codigo", "code editor"], ["programar", "code editor"],
  ["grabar la pantalla", "screen recorder"], ["grabar audio", "audio recorder"],
  ["traductor sin internet", "offline translator"], ["traducir textos", "translator"],
  ["escanear documentos", "document scanner"], ["firmar pdf", "pdf editor"],
  ["editar pdf", "pdf editor"], ["leer pdf", "pdf reader"],
  ["mensajes cifrados", "encrypted messenger"], ["chat privado", "private messenger"],
  ["ver youtube sin anuncios", "youtube client ad free"],
  ["descargar torrents", "torrent client"], ["bajar torrents", "torrent client"]
];
var WORDS = {
  musica: "music", video: "video", videos: "video", fotos: "photo", imagenes: "image",
  notas: "notes", correo: "email", mapas: "maps", juegos: "games", juego: "game",
  contrasenas: "password", navegador: "browser", archivos: "files", descargar: "downloader",
  bajar: "downloader", grabar: "recorder", editar: "editor", editor: "editor",
  reproductor: "player", leer: "reader", lector: "reader", libros: "ebook",
  anuncios: "ad blocker", privacidad: "privacy", privado: "privacy",
  seguridad: "security", copia: "backup", sincronizar: "sync", nube: "cloud",
  terminal: "terminal", codigo: "code", dibujar: "drawing", diseno: "design",
  calendario: "calendar", tareas: "todo", lista: "todo list", clima: "weather",
  tiempo: "weather", calculadora: "calculator", reloj: "clock", alarma: "alarm",
  linterna: "flashlight", escaner: "scanner", escanear: "scanner",
  traductor: "translator", diccionario: "dictionary", recetas: "recipes",
  finanzas: "finance", gastos: "expense tracker", presupuesto: "budget",
  salud: "health", ejercicio: "fitness", correr: "running", meditar: "meditation",
  podcasts: "podcast", radio: "radio", noticias: "news", manga: "manga",
  manhwa: "manhwa", anime: "anime", comics: "comics", peliculas: "movies",
  series: "tv shows", youtube: "youtube", torrent: "torrent", torrents: "torrent",
  wifi: "wifi", vpn: "vpn", antivirus: "antivirus", limpiador: "cleaner",
  fondo: "wallpaper", fondos: "wallpaper", iconos: "icons", teclado: "keyboard",
  raton: "mouse", pantalla: "screen", bateria: "battery", portapapeles: "clipboard",
  contrasena: "password", claves: "password", chat: "chat", mensajes: "messenger",
  llamadas: "calls", videollamadas: "video calls", gratis: "free", libre: "open source"
};
var STOP = { de:1, la:1, el:1, los:1, las:1, un:1, una:1, unos:1, unas:1, para:1, en:1, con:1, sin:1,
  y:1, o:1, a:1, que:1, como:1, mejor:1, mejores:1, app:1, aplicacion:1, aplicaciones:1,
  programa:1, programas:1, quiero:1, busco:1, buscar:1, necesito:1, mi:1, tu:1, del:1, al:1, por:1 };
function translateQuery(q) {
  var s = " " + norm(q).replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ") + " ";
  PHRASES.forEach(function (pair) {
    if (s.indexOf(" " + pair[0] + " ") > -1) s = s.split(" " + pair[0] + " ").join(" " + pair[1] + " ");
  });
  var out = [];
  s.trim().split(" ").forEach(function (w) {
    if (!w || STOP[w]) return;
    var t = WORDS[w] || w;
    t.split(" ").forEach(function (x) { if (out.indexOf(x) === -1) out.push(x); });
  });
  return out.join(" ");
}

/* ---------------- datos de un programa ---------------- */
function repoToApp(r) {
  /* Si ya está en la semilla, se enriquece esa ficha (conserva el español). */
  var existing = null;
  Object.keys(registry).forEach(function (k) {
    var a = registry[k];
    if (a.repo && a.repo.toLowerCase() === r.full_name.toLowerCase()) existing = a;
  });
  if (existing) {
    existing.stars = r.stargazers_count;
    existing.forks = r.forks_count;
    if (!existing.language) existing.language = r.language || null;
    if (!existing.license && r.license && r.license.spdx_id !== "NOASSERTION") existing.license = r.license.spdx_id;
    if (!existing.homepage) existing.homepage = safeUrl(r.homepage);
    if (existing.icon && (isAvatarUrl(existing.icon) || (isFoxStoreOwnIconUrl(existing.icon) && !isFoxStoreItself(existing)))) existing.icon = null;
    if (!existing.topics || !existing.topics.length) existing.topics = r.topics || [];
    existing.updatedAt = r.pushed_at || r.updated_at;
    if (!existing.createdAt) existing.createdAt = r.created_at || null;
    return existing;
  }
  var colors = [["#7c3aed", "#312e81"], ["#2563eb", "#172554"], ["#059669", "#022c22"],
    ["#d97706", "#78350f"], ["#db2777", "#500724"], ["#0891b2", "#164e63"]];
  var hash = 0, name = r.name || "?";
  for (var i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return registerApp({
    id: "gh:" + r.full_name.toLowerCase(),
    name: prettyName(name),
    repo: r.full_name,
    tag: r.description || "Programa de código abierto en GitHub.",
    desc: r.description || "",
    cat: guessCat(r),
    colors: colors[hash % colors.length],
    letter: name.replace(/[^A-Za-z0-9]/g, "").charAt(0).toUpperCase() || "N",
    icon: null, /* nunca el avatar del creador: ver cadena de iconos */
    stars: r.stargazers_count,
    forks: r.forks_count,
    language: r.language || null,
    license: r.license && r.license.spdx_id && r.license.spdx_id !== "NOASSERTION" ? r.license.spdx_id : null,
    homepage: safeUrl(r.homepage),
    topics: r.topics || [],
    updatedAt: r.pushed_at || r.updated_at,
    createdAt: r.created_at || null,
    repoUrl: r.html_url
  });
}
function prettyName(name) {
  return name.replace(/[-_]+/g, " ").replace(/\b\w/g, function (c) { return c.toUpperCase(); });
}
function guessCat(r) {
  var hay = norm((r.name || "") + " " + (r.description || "") + " " + (r.topics || []).join(" "));
  if (/(game|gaming|emulator|roguelike)/.test(hay)) return "juegos";
  if (/(video editor|audio editor|photo editor|image editor|drawing|design|music production|daw|streaming|recorder)/.test(hay)) return "crear";
  if (/(password|privacy|vpn|encrypt|messenger|chat|browser|adblock|ad-block)/.test(hay)) return "priv";
  if (/(notes|email|calendar|todo|office|document|cloud|sync|productivity)/.test(hay)) return "prod";
  if (/(manga|manhwa|anime|youtube|music player|video player|podcast|ebook|reader|media)/.test(hay)) return "leer";
  if (/(code editor|terminal|developer|programming|ide|git)/.test(hay)) return "dev";
  return "herr";
}

/* Releases de un repo (latest + recientes si latest no trae instaladores).
   Presupuesto: máximo 2 consultas por repo, con caché de 6 h. */
function releaseExtras(rel) {
  var checksumFiles = [], pqcSignatures = [], iconAsset = null, screenshots = [];
  (rel.assets || []).forEach(function (a) {
    var url = safeUrl(a.browser_download_url);
    if (!url) return;
    if (isChecksumAsset(a.name) && (a.size || 0) < 1048576) {
      checksumFiles.push({ name: a.name, url: url, size: a.size || null });
    }
    var pqc = pqcOfAsset(a.name);
    if (pqc) pqcSignatures.push({ name: a.name, url: url, algorithm: pqc });
    if (!iconAsset && isIconAsset(a.name) && (a.size || 0) < 2097152) iconAsset = url;
    if (isScreenshotUrl(url) && (a.size || 0) >= 20000) screenshots.push(url);
  });
  return { checksumFiles: checksumFiles.slice(0, 4),
           pqcSignatures: pqcSignatures.slice(0, 4), iconAsset: iconAsset,
           screenshots: screenshots.slice(0, 8) };
}
function fetchRepoAssets(repo, force) {
  var key = "rel:" + repo.toLowerCase();
  var cached = force ? null : cacheGet(key);
  if (cached) return Promise.resolve(cached);
  return ghFetch("/repos/" + repo + "/releases/latest").then(function (rel) {
    var assets = normalizeAssets(rel, repo);
    var data = { assets: assets, version: (rel.tag_name || "").replace(/^v/i, ""),
      downloadsLatest: (rel.assets || []).reduce(function (sum, a) {
        return sum + (a.download_count || 0);
      }, 0),
      downloadsTotal: null,
      date: rel.published_at, notes: (rel.body || "").slice(0, 4000),
      checksumFiles: releaseExtras(rel).checksumFiles,
      pqcSignatures: releaseExtras(rel).pqcSignatures,
      iconAsset: releaseExtras(rel).iconAsset,
      screenshots: releaseExtras(rel).screenshots };
    if (assets.length) { cacheSet(key, data, TTL.release); return data; }
    /* La última release puede ser solo de código: mira las recientes. */
    return ghFetch("/repos/" + repo + "/releases?per_page=5").then(function (list) {
      var all = [], seen = {};
      (list || []).forEach(function (r) {
        if (r.draft) return;
        normalizeAssets(r, repo).forEach(function (a) {
          var k = a.os + "|" + a.kind + "|" + (a.arch || "");
          if (!seen[k]) { seen[k] = true; all.push(a); } /* la más reciente de cada formato */
        });
        if (!data.version && r.tag_name) { data.version = r.tag_name.replace(/^v/i, ""); data.date = r.published_at; }
      });
      data.assets = all;
      data.downloadsTotal = (list || []).reduce(function (sum, r) {
        return sum + (r.assets || []).reduce(function (s2, a) {
          return s2 + (a.download_count || 0);
        }, 0);
      }, 0);
      (list || []).forEach(function (r) {
        var ex = releaseExtras(r);
        if (!data.checksumFiles.length) data.checksumFiles = ex.checksumFiles;
        if (!data.pqcSignatures.length) data.pqcSignatures = ex.pqcSignatures;
        if (!data.iconAsset) data.iconAsset = ex.iconAsset;
        if (!data.screenshots || !data.screenshots.length) data.screenshots = ex.screenshots;
      });
      cacheSet(key, data, TTL.release);
      return data;
    }).catch(function () { return data; }); /* sin cachear: puede ser un fallo pasajero */
  }).catch(function (err) {
    if (err.notFound) {
      var empty = { assets: [], version: null, date: null, notes: "", checksumFiles: [], pqcSignatures: [], iconAsset: null, screenshots: [] };
      cacheSet(key, empty, TTL.release);
      return empty;
    }
    throw err;
  });
}
function fetchRepoInfo(repo) {
  var key = "repo:" + repo.toLowerCase();
  var cached = cacheGet(key);
  if (cached) return Promise.resolve(cached);
  return ghFetch("/repos/" + repo).then(function (r) {
    cacheSet(key, r, TTL.repo);
    return r;
  });
}
/* F-Droid: versión sugerida y APK oficial para paquetes conocidos. */
function fetchFdroid(pkg, force) {
  var key = "fd:" + pkg;
  var cached = force ? null : cacheGet(key);
  if (cached) return Promise.resolve(cached);
  return fetchTimeout("https://f-droid.org/api/v1/packages/" + encodeURIComponent(pkg), {}, 9000)
    .then(function (res) { if (!res.ok) throw new Error("HTTP " + res.status); return res.json(); })
    .then(function (d) {
      var code = d.suggestedVersionCode;
      var cur = (d.packages || []).filter(function (p) { return p.versionCode === code; })[0] || (d.packages || [])[0];
      var data = cur ? { version: cur.versionName,
        apk: "https://f-droid.org/repo/" + pkg + "_" + cur.versionCode + ".apk" } : null;
      cacheSet(key, data, TTL.fdroid);
      return data;
    }).catch(function () { return null; });
}


/* ---- Capturas de pantalla (v4.5): fastlane, README, assets de
   release y social preview de respaldo, para todos los sistemas.
   Cache en localStorage (TTL.release) y carga diferida en la ficha. */
var SHOT_JUNK = /(badge|shield|logo|icon|icono|avatar|sponsor|contributor|codecov|coveralls|license|donate|paypal|ko-fi|opencollective|star-history)/i;
function isScreenshotUrl(url) {
  if (!url || !safeUrl(url)) return false;
  var path = url.toLowerCase().split("?")[0];
  if (!/\.(png|jpe?g|webp|gif)$/.test(path)) return false;
  if (SHOT_JUNK.test(url) || /shields\.io|badgen\.net/i.test(url)) return false;
  return true;
}
function readmeImageUrls(markdown, repo) {
  var found = [], seen = {}, raw = [], m;
  var md = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?/g;
  var html = /<img[^>]+src\s*=\s*["']([^"']+)["']/gi;
  while ((m = md.exec(markdown))) raw.push(m[1]);
  while ((m = html.exec(markdown))) raw.push(m[1]);
  raw.forEach(function (candidate) {
    var clean = String(candidate).trim().replace(/^["']|["']$/g, "");
    var absolute = null;
    if (/^https:\/\//.test(clean)) absolute = clean;
    else if (/^http:\/\//.test(clean)) absolute = "https://" + clean.slice(7);
    else if (/^\/\//.test(clean)) absolute = "https:" + clean;
    else if (clean.charAt(0) === "/") absolute = "https://raw.githubusercontent.com/" + repo + "/HEAD" + clean;
    else if (!/:\/\//.test(clean)) absolute = "https://raw.githubusercontent.com/" + repo + "/HEAD/" + clean.replace(/^\.\//, "");
    if (!absolute) return;
    absolute = absolute
      .replace("https://github.com/" + repo + "/blob/", "https://raw.githubusercontent.com/" + repo + "/")
      .replace("https://github.com/" + repo + "/raw/", "https://raw.githubusercontent.com/" + repo + "/");
    if (isScreenshotUrl(absolute) && !seen[absolute] && found.length < 8) {
      seen[absolute] = true; found.push(absolute);
    }
  });
  return found;
}
function imageExists(url) {
  return fetchTimeout(url, { method: "HEAD" }, 6000)
    .then(function (res) { return res.ok; })
    .catch(function () { return false; });
}
function fetchScreenshots(app) {
  var key = "shots:" + app.id;
  var cached = cacheGet(key);
  if (cached) { app.screenshots = cached; return Promise.resolve(cached); }
  var found = [], seen = {};
  function add(url) {
    if (url && isScreenshotUrl(url) && !seen[url] && found.length < 8) {
      seen[url] = true; found.push(url);
    }
  }
  (app.screenshots || []).forEach(add);
  if (app.pkg) {
    for (var i = 1; i <= 4; i++) {
      add("https://f-droid.org/repo/" + app.pkg + "/en-US/phoneScreenshots/" + i + ".png");
    }
  }
  var repo = app.repo || (app.repos || [])[0];
  var jobs = [];
  if (repo) {
    var bases = ["fastlane/metadata/android/en-US/images/phoneScreenshots",
      "fastlane/metadata/android/es-ES/images/phoneScreenshots",
      "metadata/en-US/images/phoneScreenshots", "fastlane/screenshots",
      "screenshots", "docs/screenshots", "assets/screenshots"];
    var candidates = [];
    bases.forEach(function (base) {
      for (var n = 1; n <= 4; n++) {
        candidates.push("https://raw.githubusercontent.com/" + repo + "/HEAD/" + base + "/" + n + ".png");
      }
    });
    jobs.push(mapPool(candidates, 6, function (url) {
      return imageExists(url).then(function (ok) { if (ok) add(url); });
    }));
    jobs.push(fetchTimeout("https://raw.githubusercontent.com/" + repo + "/HEAD/README.md", {}, 9000)
      .then(function (res) { return res.ok ? res.text() : ""; })
      .then(function (md) { readmeImageUrls(md || "", repo).forEach(add); })
      .catch(function () {}));
  }
  return Promise.all(jobs).then(function () {
    if (!found.length && repo) found.push("https://opengraph.githubassets.com/1/" + repo);
    app.screenshots = found;
    cacheSet(key, found, TTL.release);
    return found;
  }).catch(function () {
    app.screenshots = found;
    return found;
  });
}
function screenshotsHtml(app) {
  var shots = (app.screenshots || []).filter(isScreenshotUrl);
  if (!shots.length) return "";
  return '<div class="detail-sec"><h3>Capturas</h3><div class="shots-row">' +
    shots.map(function (url, i) {
      return '<button class="shot" data-shot="' + i + '" aria-label="Ver captura ' + (i + 1) + '">' +
        '<img loading="lazy" alt="" src="' + esc(url) + '" onerror="this.parentNode.remove()"></button>';
    }).join("") +
    '</div><p class="shots-hint">Toca una captura para verla a pantalla completa.</p></div>';
}
var shotViewer = { shots: [], index: 0 };
function openShotViewer(app, index) {
  shotViewer.shots = (app.screenshots || []).filter(isScreenshotUrl);
  shotViewer.index = Math.max(0, Math.min(index, shotViewer.shots.length - 1));
  renderShotViewer();
}
function renderShotViewer() {
  var old = $("shotViewer");
  if (old) old.remove();
  if (!shotViewer.shots.length) return;
  var i = shotViewer.index;
  var div = document.createElement("div");
  div.id = "shotViewer";
  div.className = "shot-viewer";
  div.innerHTML =
    '<div class="shot-viewer-top"><span>Captura ' + (i + 1) + " de " + shotViewer.shots.length + "</span>" +
    '<button class="btn btn-soft btn-sm" data-shot-close>Cerrar</button></div>' +
    '<img alt="" src="' + esc(shotViewer.shots[i]) + '">' +
    '<div class="shot-viewer-bottom">' +
    '<button class="btn btn-soft btn-sm" data-shot-prev' + (i === 0 ? " disabled" : "") + ">‹ Anterior</button>" +
    '<button class="btn btn-soft btn-sm" data-shot-next' + (i >= shotViewer.shots.length - 1 ? " disabled" : "") + ">Siguiente ›</button></div>";
  document.body.appendChild(div);
  div.addEventListener("click", function (e) {
    if (e.target.closest("[data-shot-close]") || e.target === div) { div.remove(); return; }
    if (e.target.closest("[data-shot-prev]")) { shotViewer.index--; renderShotViewer(); }
    if (e.target.closest("[data-shot-next]")) { shotViewer.index++; renderShotViewer(); }
  });
}


/* ---- Comunidad (v4.5, portada v4.6): anuncio, encuesta, Telegram
   y enlaces desde foxstore-config.json en el repo público, sin
   recompilar. Solo datos validados (HTTPS); nunca se ejecuta nada
   remoto. Respaldo local mientras el dueño no publique el JSON.
   Portada en Inicio: anuncio/encuesta REMOTOS con id único salen
   UNA sola vez por dispositivo, con X para cerrar; si no hay nada
   nuevo, no sale nada. Telegram e historial quedan en su sección. */
var COMMUNITY_CONFIG_URL =
  "https://raw.githubusercontent.com/salva-oss/NovaStore/main/foxstore-config.json";
var COMMUNITY_FALLBACK = {
  announcement: {
    id: null,
    title: "Bienvenido a la comunidad FoxStore",
    text: "Aquí el dueño publicará anuncios, encuestas y enlaces " +
      "(incluido Telegram) sin que tengas que actualizar la app.",
    url: null, date: null
  },
  poll: null, telegram: null, links: [], notices: [], remote: false
};
function cleanCfgText(v, max) {
  var t = String(v == null ? "" : v).trim().slice(0, max);
  return t || null;
}
function cleanCfgUrl(v) {
  var url = safeUrl(String(v == null ? "" : v).trim());
  return url || null;
}
function parseCommunityConfig(root) {
  if (!root || typeof root !== "object") return null;
  var a = root.announcement || {};
  var announcement = null;
  if (cleanCfgText(a.title, 120) || cleanCfgText(a.text, 600)) {
    announcement = {
      id: cleanCfgText(a.id, 80) ||
        ("anuncio-" + [a.title || "", a.text || "", a.date || ""].join("|")),
      title: cleanCfgText(a.title, 120) || "Anuncio",
      text: cleanCfgText(a.text, 600) || "",
      url: cleanCfgUrl(a.url),
      date: cleanCfgText(a.date, 40)
    };
  }
  var poll = null, p = root.poll || {};
  var options = (Array.isArray(p.options) ? p.options : [])
    .map(function (o) { return cleanCfgText(o, 80); })
    .filter(Boolean)
    .filter(function (o, i, arr) { return arr.indexOf(o) === i; })
    .slice(0, 6);
  if (cleanCfgText(p.question, 200) && options.length >= 2) {
    poll = {
      id: cleanCfgText(p.id, 80) ||
        ("encuesta-" + cleanCfgText(p.question, 200)),
      question: cleanCfgText(p.question, 200),
      options: options,
      resultsUrl: cleanCfgUrl(p.resultsUrl)
    };
  }
  var linksObj = (root.links && typeof root.links === "object") ? root.links : {};
  var telegram = cleanCfgUrl(linksObj.telegram || root.telegram);
  if (telegram) {
    try {
      var host = new URL(telegram).hostname.toLowerCase();
      if (!(host === "t.me" || host === "telegram.me" ||
            host === "telegram.org" || /\.telegram\.org$/.test(host))) {
        telegram = null;
      }
    } catch (e) { telegram = null; }
  }
  var links = [];
  Object.keys(linksObj).forEach(function (key) {
    if (key === "telegram") return;
    var url = cleanCfgUrl(linksObj[key]);
    var label = cleanCfgText(key, 40);
    if (url && label) {
      links.push({ label: label.charAt(0).toUpperCase() + label.slice(1), url: url });
    }
  });
  (Array.isArray(root.linksList) ? root.linksList : []).slice(0, 10)
    .forEach(function (item) {
      if (!item) return;
      var label = cleanCfgText(item.label, 40), url = cleanCfgUrl(item.url);
      if (label && url) links.push({ label: label, url: url });
    });
  var notices = (Array.isArray(root.notices) ? root.notices : [])
    .map(function (n) { return cleanCfgText(n, 300); })
    .filter(Boolean).slice(0, 5);
  return { announcement: announcement, poll: poll, telegram: telegram,
           links: links.slice(0, 10), notices: notices, remote: true };
}
function communityVotes() { return loadJSON("foxstore-pwa-community-votes", {}); }
function renderCommunity(config) {
  var box = $("communityBox");
  if (!box) return;
  config = config || COMMUNITY_FALLBACK;
  var html = "";
  if (config.announcement) {
    var a = config.announcement;
    html += '<div class="community-announce"><div class="community-fox">' +
      '<img src="data:image/png;base64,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" alt="El zorro de FoxStore">' +
      "<div><h3>" + esc(a.title) + "</h3></div></div>" +
      (a.text ? "<p>" + esc(a.text) + "</p>" : "") +
      (a.date ? '<p class="muted">' + esc(a.date) + "</p>" : "") +
      (a.url ? '<a class="btn btn-primary btn-sm" target="_blank" rel="noopener noreferrer" href="' +
        esc(a.url) + '">Ver enlace ↗</a>' : "") + "</div>";
  }
  (config.notices || []).forEach(function (n) {
    html += "<p>• " + esc(n) + "</p>";
  });
  if (config.poll) {
    var poll = config.poll;
    var vote = communityVotes()[poll.id];
    html += '<div class="community-poll"><div class="community-fox">' +
      '<img src="data:image/png;base64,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" alt="El zorro de FoxStore">' +
      "<div><h3>Encuesta del zorro</h3>" +
      '<p class="muted">Tu opinión cuenta para mejorar FoxStore.</p></div></div><p><b>' +
      esc(poll.question) + "</b></p>" +
      poll.options.map(function (option) {
        var chosen = vote === option;
        return '<button class="btn ' + (chosen ? "btn-primary" : "btn-soft") +
          ' btn-sm community-option" data-poll-vote="' + esc(option) +
          '" data-poll-id="' + esc(poll.id) + '">' +
          (chosen ? "● " : "○ ") + esc(option) +
          (chosen ? " · Tu voto" : "") + "</button>";
      }).join("") +
      "<p class=\"muted\">Tu voto queda guardado en este dispositivo. " +
      (poll.resultsUrl
        ? "Los resultados de toda la comunidad están en la encuesta enlazada abajo.</p>" +
          '<a class="btn btn-primary btn-sm" target="_blank" rel="noopener noreferrer" href="' +
          esc(poll.resultsUrl) + '">Ver resultados / votar en la encuesta ↗</a>'
        : "Los resultados sincronizados llegarán cuando FoxStore tenga servidor; por ahora no se inventan cifras.</p>") +
      "</div>";
  }
  if (config.telegram) {
    html += '<div class="community-telegram"><div class="community-fox">' +
      '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAACgCAYAAACLz2ctAABkyElEQVR42u39eZhd13XeCf/W3ufcsWagME8kCIAkOM+kRIqUNXiQZE22JbkdtVoZJDt24u446UzdTtJJOp8ff5/jdhw7cQa3Y8eWLTmWLNnWLJEaOM8EARDzVAXUXHWnc87e6/tj73tvAZxAEgBFCYdPCRBuVd1zz1lnDe9617tkbPwuRYHwPyiK+vD3V3qICCLyoq+rangfAfVn9zvCz3RfBGH5ax7VF//5M18XI6f/PD58VlFAEDG91+NF6V6W3k9o71oJIjzv/V/0s0jvVzzvvIwxy9/htOsvAiKmdy30jDdc/voLXbMz74f3/iXPt/unLvvgp1/z55/DC/+u5ecTPpmIed71SPQFTuiljOjljpc/OQk2KK/idyinXZiuEbz4z5/x+gv+vLzE688/9/Dt8oIX+iU/i/Ki5917MJEXvP4vZVAvd82fb7Dyiu/hmdfkldrH8mt2+vVQDBePc3zoq/w5+cG7VCKY1+LtLh7n05D0B+Jqfe95QHkjXngF8efwGvhwHUQvGuCFv5dvRI8soOYcXwN5Y12LV/mwXMwBv2edqnz/n6+COZuS+gcrhdPX//2FH4jwC5B831ekEeM76yf09fY8+oNVFH5/h+Au/vRqnIlcjAwX4v58f3vAs/Em0gWBWVZI6HlGQfqg8w92nvt9H4LP0haeZwxy3p98LjrYH4Qc8Kzj9Gu14DOMS87iR76XvaBesAcxERG+/yvhM0Ddc4HZCYB/Cfcmr9Loz5VhvooC7MzPILrsZ5f/fzlH9ick35fGd9qFew2FyKtK4yLT4rW0hPU1fvbu+b0mYznjM5yNZ78Ygs8IcaddNFlmnOcwhpzpIc62sn6hm9l7cPQ13PDl4fNMa5bX/nnPsed+wxtgn/v3AhdaX2Vl/Kqq7GU3+8XeQ18mPOsyI3y1D8nz0gs5D5/1RYyziyicZYqjKOaNjgacLUHygpSd+gMOrXRD/ivAUM0PDhwgZxcaX3NINq/+PM6mYDjzXF+INbMc23w9jPCsu04XyQinh743jJc549xf6N/eIKHtogFewAh94Tz7GycVSF7dXfp+y3UutsXeGB6wSxW6aAwXj3MUZpJXZHznkPWbFzne+d7ElTEGYwzWJHHM0F+8X+cJNfDqcc7j1QOKIBgrpLZ0wZ3L2RvgOYQY8iLnhiuu5b1v/RHywnHw+BEOHjnMoeOHOTl3imarDaJYm5BY833lFVVffpTz3PocxTmPcwWKoVausnpkBVvWbeTSDZvYsm4TlXLKZ7/+l9z/1KOkyQWEhgVkdMWbL2j6nRc5O7fu4Fd+9v/L4pEBasOG4fGE0oDD0WBi5gS79u3hwacf59Fnn+ToyWNkeU6aJCTWvuENsFyqk+dtvLrz+j6FcxSuoJyW2bh6PdduvYobrryWKy65jNWja6lIHe2kLMx45qc7DG7o8Pd/5+/x+J6nSJP0ghngBe+EePXcfd3buP9TKUf3zTO+toQtK+W6MDpuWLVhM3detoN33fEeWm6RXfv38PUH7+Obj36bg8cO4tWTpiWMvPEKeO8cGzbs5PiJ3TSbc5zrkVivnjzPscZyydrN3HHdbfzQzXeyc+vlVEydhVOeqaMZex/NWJprUXTa5B04caTF2MoKb9n5Nh7b88QFTQkvqAGqKqMjw6wsrmPiYEGlajElg7FC3oLJw8qpQznPPtChOgDjmwyX7ryO2/7nG/m5D3+c7zz+EH/+9b/iu08+wHxjgXKaIuZ73yuGbo3Hec8lW2+j2V5gfn6CNC0/T1bj1RzOO7IsZ3RwlDfdfCvvevPbufmq66mVBpk5lnPg/oz5Y/M0FsHnNmTXoogRTAlKlYTpSc/Y2usZH13B7PzCaXIh588ByoU1QK+OzSsvpXN4HSoesd22jcEYMAkkonhvaC0ph57KObZ7noERWHdpypuvfgvvvO1udh/az5997Qv8xb1/xbHpSdI0wb6gIb4Wasm5Y42WSjVqtVE2bLyedZuuoVSt470yP3eCLGvgvXvVhpcXBetWrOZHbn8H77/nx9i67lIaC55TT3eY2L/A4oxDvWAsGCykQZdGFTSiGmIEk3iKk6u5dPUVPDD3bcyFgIgFbLW+6ZcvmAFScM2KdzK4eAOKwyaGSj3BIFiBwVUJtdGEolOgXrGJYMSQt4SZo47juzMWT+WsXrWCd959O++4420MlOocPH6YuaV5rF0mfvOCbJCXOb9oCOcyNIoIK1du4ZKtt7N9x52Uy1UGBlYwOLQSX2Q0GrPkefsVvadXTyfrsGpknI+/+6f5Z3/zH/Bjb7oH0xhg7wMN9t3fYvqwJ2saMIL06rhI3BBPrwsr0Gkr6oAswZXm2T37YDDWC1GEjK28Uy8MJzC8x3vW/EvG9TpUCtISjKwoYUQwRhlcnVCqGJZOtSkyEKNYhMT0LBhfKFYcqy5L2XpTjfF1CccmJ/l///xT/PFXP8tCc4FSqYSw7IfO8hgeXkMna9JqLpzDSlXx3uG9Z3BoFe957//Jnme/zoMPfhrUY236ioyvk2cMlut88O5389F3f5iNq9cwc7zg8JMtZg97XC5g6Xm5AkVFMSiqBkVw8d98fEhnTxZ0Wg7jE2bMHv770X9A7orTVLHOi/2JYKu1zRfEAyqemoxwVeVDlEwFxZOkhmrFBhkzIxRNT95wOKeIgBHBAl3RNBGwBoxYmtPKid0d5qbarNs4xtvefBu37LyFk7NTHDx+CFXFmLPjqKkqSZLy/vf/Y6rVYQ4eeARzznLLIPtmjKXdWmR4aBX79n2HdmvuFRmf844iL7jz6lv515/4P/jQO96DZBV237fIwQcyGtOxpb0sCqgGlK9LUFEMqCzj6wY6VLvlyDMfLnBR5tnG1+n4pXOSn37vGKA6xks7uKL27p4xlcqWStmACCKKKJRIMcbi1YXQjOl5IwNIzFuMgKowPwGTezsU3rFtx1p+7M63sXF8Pc8e2MPM4iyJTc7qQqh6pqaPcOzo02RZk/Mj2iQ4lzM/P4H37qw9TCfrsGJojF/60C/w93/m51k9uoZDjy/x3L0tFk+GCyMxzko0uHDNfeDbKQiGkilhJVxbVQlhWA2dJmSF4oFEKxxoPcy8O4YR+/1jgI6CLdU3saVyO1AgAmnJUC4ZNCbCqONbJz7Fofkn2TB4OSWTBqRe46UVRUQwCqLREC34wjBzwDN7JGNgpeGWG67gh65/C1Ozszx7eO/pwogvcczPTZJ1msh5qgBFhEZjFu+Ls+oYePXkruCt193Jr3zyn/HWW25ncaJgz1cbnNztUTVI0rM2BNPvF/gopilgJcWp42tHP82emcfYOLgDi0UVKhXBpJ7FBR9gESkzVRzgeOfp12CAZ8cZELlAVbDEMDqWXAKqaAgMiIZcBCCRhJPtQ3zp2H+h8G0ONZ7mvVt/nvHKegptxxkgcxrXTTSEaRFBElg4ITz5p2023pix5bo1/MrP/XOu2341//ZPfotGu/GyAKu1yQWIBP6sbmBe5FRLVX7xAx/noz/6YaxaDjywxIlHFVcISSr4eA18r7hYLgcbsmBLhanOBH+879d5dOpeElK2j93ExoEd5FnOuisMtZEyJz6VR4P1jJU289qIUmcfPS6IASqKlZQhu67X+11e9pjo5TwFibEgJZ6ZvY9TTx3iA9t+kStGbsW5DFEfkumukmj8mwFEE0qJxeSWY/cqi4cbbH1LmY+96ye4fMs2/o//+K/Zf+IQ5VKJ73XuVTvrsHnVJv75x/4Bd99wM/PTOc/d16RxNCFJLGmqOApy9agLKqMeQlEjgkcRb0hNlWdmH+W/7f1VTjQPkCZljA8hWAgIw5HdnsVGFluEAuIZTFaRkHIh+vEXJAQrkEqVnfUPUDYDAQYQSFOhVLLhYhhDo5jm4ZN/iTWWejrAdPsET01/CyuGS4auxmAJksISqmOxJLaElYRW0WD/wtN8ffLPeGrhfla3rmDxkFIahSuu2MA919zJvqOH2Hfi4PduS0+glbV505W38Bu/8K+4/vLLObm/zXNf6nDqRJtPH/vPPDb7bZwW1NMhaskAiSQhqnRbeyoYEiyWr5/4HL+75/9munWcsfqqgCKocsuqH2YkXRVJCcpSU8nzaGxicBQ82/gajvZ5rYQvWAhWPCUzRFmGgjB4Dx6RUOFqYGSEqs1Ts4N8/I7/nS/u/X0eO/ggn933mxyaf5YPXPp3WFFehVGl8G1OZSc42NjF09MPcnBhF7PZJDkdVOG6kTsYWbyeXZ9t077TsfH6Nfz6L/4r/s0f/Dqf+tqfhqb7OR01lDPyn1ceJbIs4wNvfjf/7KP/G4MDdY482uDAfQXWl5jMdvOFo3+ICnzp+J8yWlrF1oEruHrFLewYuIqxyuqALoiwkM3w6YO/w70Tf05WZNy89Q7edflH+I2v/d/kbi6cqyqKC4Rq7+MZhGKsLAOUzSAdN3/eaSAXqBPiKTFMQrXXglE1qBfwEmKoj5NgIjj1rChdws+9+f/if4z9Fl964gs8cuqLnGoe4Uc2fYzZ7ARPT3+HI83nWCrmyFxGyZSplKpYnzBeXs/62mbUFqg37PtKTmd+kUvePMA/+19+ibHBEf79Z/8ziU0w8koYxWdO3nWB7u6XeZHvfenOiqqnk+V87Ic/zP/+kZ8nsZaD325w5CGPGoO3Oevqm9g8sI0jzQOkpsR08yTHFg/z3ZNfZSgdYn3tEq4cvZl11S38xdH/zt7FJ0iTlJ+47cO8//JPMDO3gKfom7tqvPZBlT8w+8M5WilTNoNQnF/+p6IXyAOqUjbDWCx4Txdk9z6OU0a8qivnryp08gxtjvDhq/9XLlu9g//0td/kcGMv/+nZf0ruM5zmVJIqG0Y3c+2Wa7lu8438/n3/jX2Tu7h+1Z2MJCvINdC6jIFjD4DmTbbeXePv/sTfIjEJ/+5P/wOSnInFyRneTCKHzuHVx75uBNkiFBRWEEgPBjGmvz6hb+D6ojehKBx/+8c/zt/9ib8BCvu/2eDkkxoqfAGHZyAd5ubxu9i3bw/rVmzkEz/y13nswGM8uPthjk4f4YnpB3lq9iFSW6LwBSPVYT7xzr/N7ePvojHvyIs85ngK6ntGh4LXbrbnY06eUDFDF2TI7zwbYP8TlGQowARaoN6jxlN4xfskVsP9HqURA4UhLzxLc8otIz/Oqndt4D9+89c5OX+S7Suv5JpN13HDJTdx+ertjNdW8PDBxzk2fZh6aYRbVvxQMBivgMeIwSSGyUeDEW65p8zPf+DjDFTr/Mof/npoV0XQtUvWdOHpIE1SqqUKwwODjA0MUyvVqJXrDNUHqFWrqFeccxTO0cpaLLaXmF9cYHZpgcX2Is12k6zIAmRkAr/RLNv74bzj7/3kJ/nEez5KnjkOfrPFqV0erKB4JI46Ou+4ecVdfOHwH3Ni9igr05X8kx/7JSbummbv5D4e3v8YD+1/iH2Te1k7uoafvefvclnlJubn2ngND7WoCaRiNXFfSfCEhS9ie05CB0mFsgz0HrLzZx0XRJojXMBEKvheH9L3lrWoB7EhD/G+v6RFveCLgP0tLLbYUL2Rf/jWX6NRzLF+bC31UhVXOIp5x+xiwecf/Rwtt8SNw29hQ3ULhXeIj0tSRACPJDDxpJB1ltjxzgE+/q4P0eo0+bU/+S28V6y1jNSH2bxmE9s3bGPHhq1csnoza0ZXMDY8xkC1FljbYkkSsDZ6EN8Pws57Op2CRqvJ/NIcJ2emODB5iN1H97P32D72Tx5mZmmWwuWgyi+876/zs+/7KJ12wf6vNpneDZKEPm20CUzshKyrbOLKkRv51uQX+exDn2fb0NX4rMKOwWu58uYb+eD1H+Ho1DFqZoiqX8niYgfvFK+COtP37ip43x2f9Hjv4mx1qKBVDQn1eN3Or5TXefaA2vtTSPAUsRMZqPjBAzqMxG1B6hETfsY5wbmQoxgDrXYbK3VG7SDNKUfLtLEGyknCiXyCBw5/h9Sk3LLiHiwWR74MrFGiP8Faw+yzlv1Jm23vrPKJ936MRrvF/NIid1x5C1ds3sGqsdVUygnmjGvf3azk1ZFlsZ/lA5YZmD0BkyyVE8qVEVaOjLBtwxbebG7CO+jkjpPzp3j2yB7ue/J+0sTw8+//GxS5cugbLWafBZuGAsGrohILNAneymjKHeNv46Hpr/Odfd/h2DXHGamN026Ha+oKwxibKTqepu/gVXAubqVyhq4QlXOClZTC53gfUgBiq64rypCaymsqqs42NbtgQLSI4PCxLaTxIocqNLUlDjae4CsT/4FCs1CkOEORedSAsYIXxYnDGY+1YYYBq4hJeODQt5luTrCuuoWdg7eQ+wJVf1om51CMGlQVmxpOPaUkaYtNd1f5xZ/8OaL9UCgUhaPVKPANR7EIflEoljxFA3xLIBO0cOAEXEgZTAnUOiRVTA2SuiGpK3ZASQYEM2Ao1QzrV69h49o1vP3mu4LndJ5jD7SZ2aOYSsyDvWI0eCIvMd/0Qq4ZVw5dx/raJRxc3MO3D3ybH7/2J3C+jXcEY8oLnFOcD2u5nCd4Px/ctZMOnz3yG7x7/Se5dOgqWt7jVfH4YKneIKIYk9CXEXkxI1wm6PlShvo8sagLWgXracm8iO99LiHBScF9U3/Ct07+AY1ihoF0JW8a+xDlfJjCeFQEazzehq6HWkEBqw7jDU3X5r6DX0JxXDPyZgbtSjLfDmGmB1kTcikP4gXnlLSqkBg0/CPtJU9rytOYgNZJ6Ewr2gLyUFhYDfmREcGgga6k4TXX3X+nBlUJ+WwUSdDEQ0kxA1Aag+oqS3WVoTxqSKsWr4qkhtKIpbMUK2njEQ++oDcIJqI4B/V0hNvG7+HQ0h6+eeDLvGP7j4JP0ELRTPEupDLOEb2f4ApPxQ9zz5qf4i+O/lf2NR7hPz73S9yz7qe4beT9GNLQbdLQNPVahJEBfTnBJb8sz38RQ30J4wMNOeC5b7yfCVEEqCHkWZHpQsLJbDdfOvJ7HGk+DCJcUr+dt6/6m6yrXEreygEbKmYT+r8YQjdEwVuBJGHv7C72zj5Dxda4dujNFN7jPZF+FBftScx7ckhrjvXXGlZca0krCYsHC+aeK1g8qhTNAA2JFayEL0m7HrsfDk00aNGAY2q3DdYtK1NFKgIlDY4Hg/dKe0JoHgMSRzJcUF0JtTWG8WsTxq+2nHw8Z/Iph8sFqRiMA9eIeWzJYytgy8qtm+/iC8f/kN2nnuGZ48+wc+X1uCynyBXvFOcVVxicF7wDV4AvHLcNv4/V5gr+8uRvs7/5KF849js8Pf0gN9Y/zNrSDhxFMEAfAOpXlmbxCo0vfK7k/Hq9/v8rXI4YJbWWgjZPND7Dk4ufoaUzVGWEm0c+zG0jP0HFlsiLDBGlaHmkJJAI6gVNFLGK84I6cKpUpE49GWa+c4pHZr/Btvo1dHc9mliAqDMInvGdsP62FN8xHPtuzuLBNtqM1aFRTCKYRPrtvW79oiEFiC1WVATjwnibxu6DGNCyhwpIPE+PhoclwjOaeCQJP+cyw+IRZX6/cjLNqa8XVuwwDGxSJh/zLBwnpBi1kAPbioRc0yj3HvkirWKJejJEiRpFR/GF4HOPc4KP+XNRhJTCO6HoOPIsY115Bz+97l/xrZk/4duzn+JA6zEm2/u4buh9XFP/URJKIeJT8JpL4LPAcWyluumXz/e+OMUxnFzGxuotTLtnuHfu37K3/WVUPJvKN/GOlX+fnfW3YzT0OCX2SMIchfZpRhEzxAdv5L1jtLSCsqny+NS3ONp5jnXVS9lQubQPuhaW+rCy6Q5LedRy4rtw/H5P8ySoE8QG4quYkKf2uIeY/gilSDBq0e6Z9GlPqSJ1hWGFAUXSaPTdB1AELxIjaYRVjMGWQ/UvIvhcaE4rM3s9zTnH0CWGgdWQLYHXMLcR2pklHjp5H/9t929Q+JyP7Pxb3L7mLXSyAl9ILNwMroAiB+8IRpgrRcfjXICZRBO2VG/gktpNzLtJ5ovjHMke40T7WUbsBmqymsOdR5gudp9XSpYI2Gpt0y+f77lbFc+QvYRVyU6+Mf/POVXsxUpKzY5xw8hHWFe6nIQEQxKA3ch4EULe5pcZoWpM1GMB45xnS30HU9lxDi7t4mBjFzsHbmfYjOLxDK5xjGyyzDwHk086sgaIDYZnJBrdsj25AayViL9F1o43IOArgqaCKeLPDyl2BEwteCvtLphZpiChKL7m8CUPWTROCQUHov12vwneNFsSFo5CnsHwOgHnyVuBLXSqdZJ/9+Q/Zzab4k3r3s5HdnySPHch7DrwzlA4ojeEolCKTMnbijqJGkwGIcUpWFMiNTWOtJ6i8BkL7hgn871srd3DkfYDzLh9550TmFyIQWlByH0TfIl1pRtpdxbJ/CJLxSRfOvUvGLCrWVfaySXVW9hQ3smoWROqZg1QijjIneKtkJQiB1ACVd8bj7WWn9z6cxxu7OVoYy+fPvHv+cTGX6ZSVYq2cuKxYBSSxIRAl1dxsS0VjTHsHAw5o1qlSICyoqmE0KqKlD2mFgy5u2NYJWzhDvBJlydlUCcUK0PYTheIAJRA0m0/RJlGCV7YGEE9tOehvaCUah6bKi43/P6ef8/Rxj7W17fy0zt+DiksuctxHlwRChDnBOeVPFeyPIwwiFcSKVHgmc1Ocaj9BHsbD3C08zSL/hQqHgPUzAjrKtegGNosnnc9AL2QY5kdFnCq3DDwMXbU38mJ9pOcyJ5gutjLQj7BTHaYXc0vM2BXMF66jGsH38EV9bsjdhj4hJorhYdSnIKzgE0CZjZSXsNPbvlZ/v2uf8rji9/gG7Of4Yfth2m2O4iBNCKB2pMYCZBMyJMDoUk9FNZASXAlRW3E94zDGkNZoGQVm3Sr3thCjJhW70nWWB3G0O3XhWJK9isiGipvk4Swv1z7u9C+Om9k/bQXDSVb4ivHPs39k1+iaut8ePsnGC+tpV100MKgEWrRQsjynMIpeUFMXyARw5NLX+aR+S9zvPMci8UpHDmJqTCYjLOidAkbyteyNr2aQbuaVuHJdClEgfNshBcIBzRkboZmsUA5qVMzq9hafRuX1N6CSdoUdoK9C9/lcOtJ5vKjHGjfz8lsD+vKVzKYjKMagFYQUhJONJ8j903qMkA1rVEpVWl1Smyr3MIPrfkwf3Xid/nzU/8vW+o72Vq7moKMbhAn6qH06MIqeKNo2VCUgURDsRDFEwNYKpQtlA2h2Ih9a4Msk4jWOOq47PEWT2cz5KtCkWIuUcxhBRca4SaVEBptT6ElVu8aK2ewUuK5ud38yf7/ikd5+9oPcsPQncwszpFpTpa3aeRNljoNjK8ynlxCoR6nEtGAhOligs+d+g0abg4rJVZXL2Nr/Rp2DN1KomtwWQ2DwalSqKPl2rTc/HmfCbmABijkLNHWJZyvolKEsEVBjRqXDbyJ7ZW30MwbHG0/zRdO/UuWilMc6+xhu10DGpD61JbY13mIzxz/F2TaxEiJ1JRITZmUClWpk9qEkqnQKhb5w6O/xs9f8v9h0I6g4kLP1/f1G10CvgyuHOZmBbAoSRKLBWdIjJIm4d/9MuhVNHg+H72qdCtigkf1VskvUTrbhS4HvHODJanm2N3gc4+t2p7HM6p4q8GbxS+8YTGb57/u/jUW8lnKtsZzC8/wzx/+OZpFg5wOmW+TuTaZZpRMhQ+t/0dsr96B8x28glDicHs3Db/ASLKa963++2yuXU4tGcIbZf/CBJnPejWvV0PHLZFrgwuhyZP0ciCE81cNCwUtchbwuioAmJFZ0siaLHYalKRKohW2Ve5gY+Vanlz8PIfbT7C1chceJcUyU0zyF5P/Dy1doG5HUYXMtWm5Bp4c73O8hqk5EXiu8Th7lp7gpuF7cBTBoyUGlwpaEnwSPJrpVq2qeAPbbklQLxx6uMCIRpJmvEa6DOaUvji6DzNn/ZvmBLsP0raSXxU8bfKEwx5RcAbfAYzB2EgKIFT3GkkQKFg17Jl/il0Lj2KNpeNa7Fp4GMRgsaQmxZBSMhVSqbDkZvjsxG/w0fVbGLKrcVoAngPNR3Gasal2FTvrd5D5FoXr0Mw7NLNmr7hDwGtCRxfPOxn1NA8o512uSfBktPUUTreH3kFE2b16FjtNVpYrKA6kYFP1ep5a+itOtJ+m5ZuUpIQaw72z/4VT2T5Wplv4yIZ/SZUaHRbIXYtMG7T8PC2/yFKxwHw2w1B5gK1DV5MlBZomkGpM/0IFKt3Q2e1koIgKS7MB7O6r3vcxvz7zz0eygPQ6FRon0Lojj+Ih2ScUKwU1HnPIgxjUgMvBZYqJD4FEhFtNgGeMgteCy0Z28r6NH2Mhm2PADjGUjDGQjlCRKjU7RBr/bBVL/NaBf8hkdoAvTf9Hfnz8H6PO0tAljrWfxahwafXq8KjE/vpiu0WuBVZsjxysamj5KRzZstnqCxKCzzMUo8p8cRiX3IGJvKvuf428yYrySMDEpGBt5UrKZoi5/Chz+SRry1fwxOKneWbpy5RtnXes+gTrSttx5FhZjdUApVgjWBOmw0Q8lJU8deRGevVBd6quPz0WzcwIiVES45l8JsIsCcsggv7gj8TCw3elLXqJRrcZEoNz9JJ20qI2VLtdQ/dAZ95RXmXB9bW9RSROCYZ4P1Aa5ENbP4ErPFqE1pq6qPGnoevhFVbatbxv3c/yu0f/BbuWvs6aZCc3D/0UU/lzzOZHqJg6mypX4sUFhEEcC3kjht2YE4uhcMKcO4L3DnthckC5ILFeRFh0B8ldhjglMV1f4mkVLXJ1wdOhjJbWM5quZzLbzXRxCGMS7p37bTJtcsfIT3PV4Fvp+A4mELwoUIwKxoc+raQGKYPYbpsxpvjh7XDxe7HBa1nxpAYSS2zBmdCF6PaS4+9QkWX6ftLrirCM0racAGEIYd4uhJ528JKRxKpK0YJSZoIbKHwfD/TaEw/ypiDzBT52Xp0PRYwn5Isu0lcKVa4buoe9K57gK5P/nXvnfpe11Ws5me2nrQ3WlC9jLN2Io8AaaLqCZp7Fux/4grlXOkXGbLH/eSZxvla6GblAaomCoanHyfwihRM8LpJGPYV3zGULSBJaXjU7wPrKFag69je/wTdn/380/BQby9dy59DHyPNAavUakuYeCQDwlYSiIhQ9GLkrU6F4CZ2F+qhH0vDzqUDJGGyY8SSoJC276NHrdUce1QjdSYJuqNXeaK7ENlaXKR3nlxsgjVCsdBngQsT7ph1ePGo19L0lpAk+vqcGtDzySGO+GR2WV+l1alQ9uct5+9jPsKV2FS0/y9dm/h3Ptb6NBzZVr6aaDoVxTWuZbTVwvutFPU4dRS50/CINf+J52jDnizd6wUT2BEOHWRpM4DXpY8ERtJ1tT5P5PNxQJ2yoXIsl5Uj7OxxvP86AXcWPrPx71MwITn30neEmoBbSBF+3FAKVYWVkI0gacMNAhImJtlE27bTUR5U01AFBS8XIae1L6Y0IxLlbY5YtMOpqqwRD7J6H745c9SrkGKadonlfr0XDP6GiZM2MzmwOJUWNw5uQo2EENRIH8rvNaVnWoA5Fo1cNRF5RCi0YMMN8cO0vMJCMcaLzJIdbD5BIyqX1q7HGIFZouQ5TjTkCCcvhJIwbeG9p+hN0dPaCQDAiciHXNIRCZFEPoJTwzmJ6ia+SuQ6zrRlUDbnmrC5dRkUGA31V4bahj7E2vZJM82BMsYegeHwJiqpSKKzcptzwkxWufV+Na95bIql7vDM9o1Av7P2u0p6xAYczfe8WPJvilsef7uC7IfAQe7MegeAp8TP01KekL3sW2m7dCjuew2mduhDPOzMe3wypAzZijV2Coizb8NXd7GLofR7UxM6lQVTINGNL9SrevuqvUajHo1SkxqbKdpQCY4XJxWky146s9HAlnYLHMsd+CjoXbHT63BqgKq4o8N6/qBHOuF14X1C4FDCUqyVWbRojTRNm2zNkPsOpYzhZy1hpCy23wLb6ndw09D5y7QSDExfCEODLgq8FQ1TjWH9dQlIxeAcja1NWbQ99T8VgNMjAqQ8EAd9dMCgBfpFe8maCyI8JDFVtKyyCm4Z8ErLjns4xR+eYp3NE6RyDzjGlfcLTmYTOtCefVfwi+DZo0d/9ZuJ4gMY5DRDEG1rHHXjBpMFLgeLFR48YvWK3R67xtV4ZJz3eOUDHZ9wx8l6uGbybhptnrLSWscpqEEfbdZhqzWGNYXzFGIP1Gl6FwiWoFpwqdl3Quf3k3NmekpaqvPXuD7P7me9w5MhTkVV7ehied8/R1ikqboxO5hkcr7Bm6yhLMw1ai01mO1OsrK5FtMRdK/8WmxrXcsPg+7EYPDndnF8NUDVQolcoePXkHR8Y1D6EaVcE6EMEbNSXWU6yjN0qUgOpDSwb6zw0Ah3Md2Lh0oVWJEqKqO+zYqI3ZtkIQMD1fFSsChQtrGIrHlsOk3M+uJ2Qn2ZK61hOZX0S+sQuUL6cUdT6OHsiaB4aKaHN199r2MUSfZf97S3vXfW3WVlaz/bBG0goo3iOzk3SKTJSm4R01wTmjHMJbZ1irjiAcOEG98/hwuow1DM2to5ytfaCv1MwZMwx455ijb2LtvfMnFhk4dRi6ChYw0z7FPV0mIrU2JBcw6bRG/Ca49SFvEQ1gGTVEK58rBiNGEQtBx901IdyakPC8edyJvcG47Iae7vdHhtBkzA1kHhBGuDbiu84cu+7XJw4XhlyO+nmYNEQuzhLt+DwZpkojy4rTjxoFoy9aBqMgK2AqYKmUc/PQ7boyQ/nVNaFz6Y2hlYfGBkihs03JDRmPcd2+S7PNhQry3kWGsSg6ukY717zSRwFimO2tcBUYxo85Dgmp6ZwDrIixagwrc+S6TxGnu+XvA+DZOdaP+ecClQqihEbpMdepLr25KxMrufK0t/G+RZWMqpJZIdE7mBVamyobyfBojayoCHIxgqYqmJL9G5yoFTFgkIhKSvlGmRNQ+KFEgGSMeKxcQAqKRSTKeQ2hFkfDFtiUSQSZ2Q1UuQRLHZZsIvMmW4u1tVkkX52Gqri7jkuq5R9v6oUA6ZqMOVQ5RaFxxlPeWUSMtxc8D54SC2ElRssnSXPyYMe1VCEqAvYoMaOTOhJR66jBu+fuZynp/bSLjqMjlXw3jM7m9POE7xPSUzCY/lvcbJ4FEN6RnTzjI6sZWR4NQcOP35OOyTmXJbXAVpwL9lZMSTMu2dp6QRGymQKLc1DQhyCC02/xGT7EN440mqBj4BrgUcrIUH3ftlO4G4YizehyBJaCxbjwPhgLGkGyRKYeTDTHmYVtyT4LBKkTL/pEXAQE/u9kValAbBVL6g3eC94pM/nU10GxQQE0aMBTiEYuHfBHar4XjGhaugseRpTjva0IoXFeENrMse1tU/CTYIo4sQBx6ljBZL48GB0W4Kmy+4KOjuJDQ9rZSjM/B6cO0KjWKTwjlWrqqxcXaeVCbkHEUtDjzPr9rygbLj3jtWrL+PKK+6O3ZFzYzNRH/Aca0TLyy82LrRFIoMMmytw0qHQAsVjjUR2nKVVNBgaT0ilTtYOF9mUBJsaRM0yAFj6a2p7RUTIYlInJIWSdMBkinEGE2UA+qNS0FlVoGUlaSbLWmv0Oh79PkcfmlkuZXFa3teDbrp5mfbEI3t1n3RzRRMmBbu5oxd8B4pWGJ4SL5hKj7YYDDbG2S6YLWrC3G9k45g4MagS5oFLFWExnWTP8eNgQzV/aqrDiYkOWTxXKylHiq8x5Z6OyrCn30NjLDPTR9l34KEoLyfnzABfl2UbguVU/gC5ziMaEt62czSyHOcdTgvSsmFkfIDmfDA2bw2S2uCBYhjzXWhF+1Wlarhb1oF0wLc9eZYH4qa6KFlrIjwieAN2wWCXkh6w3C1OvApJanp5nkZj97GdpnG01BEA3TDeqDjtDthr76GI0Tp4RZX4pT0CrBGLMYKYYLRZx9Oc8TSPglsMrUaTQjIgSCnig8ZEoDr+jjJQUlzUfxYRluZh45ZBagO2Bzy38oKWc71UouPnOOEejooNLy4h4lxxzm0hOdctFo2TYy/1lBhJaHGSOf80K82NoBleXNC7KwyJOrZfvQ5tDOCcYhODLYUbL9E6eu/hozyt7+EceO9ZajRpLTboFE3U5yRiKIklFUs1rTFQrlNJSyRYpB3xtgiPSAQFh9YLw5ss80ccjeMeTbqfy5/GpO52SPotOU+/ASh98Dp6Lt8t2qIX9aosZk0WOk3aLqdwgVndvVbVqRKDIxWG15RIB4S0IiEqEDBAkyi2KmHQ30XgOnL7XAGmXedNb1nHZ//sMCoW7/ozLVZKTLqHaPtJRNKXHnI7x12zMGx/jlssaVo5KxRdUCaKr6G0CQBJSJa989SGa2zespb5yWhoKWgS4IWC2EXw/Ruqvg80ZxnMzWScnJ5hvrMUViAolJI6JhnAKSx2WkwsTnNsYYrFdpv+HgNZls4F1VVJlaQcqoU+0SDqLmt/PLMrI9z9TcFb9gWLetT9+J+Jn2O6vcS+uRMcmJ9gurVAK8tw3se0IkBLS0WHialFDu1eYO5IHqhd1ZCjmlQpDYVpO5WIEFgNFbkRJBEmDyrXXLmeFStrUQcwiMILloIWx9y98VwveCg8tzmgd44NW64iy1oUWesl80HB0PZT1GQ1g2YTKg5BcYVy0+2bSLMRZo+AKYWRRJEwiqleMGb54JLtXdB2x9Nue4q8A6IMVEeolipU0mESWyfBkYhgjcEYwYunU2Q4VcpJKXQ2NHpUgawhtGYc7dlltKsYVjUVtCxQhLyqa8PLRpminZpeNdytnw2G3HmOLUxzqjWPUyWRwO9LrMVaS2KSIMBpElKbktoUVaW1WJAvCdVqQjKgmErwlnmxbDwAid2YUJ1kbWF0lWFkveeJx2ewSYqIJdEyJ/yDHHffwlyo6QxZtrlAznEnRFXZsGkn9fpIXAX60iciRjjivkyuS6GwcMrQcInNW1YwfSioqJpyyIu8F8ZWC0MrwnhhnitZJ8wGq3g6HU+eh9UMpXKJan0Yk6ZQGcSnNRIpKIlijSUxIRSXxZIaQydvM9OcI/NFnytoQsHRaRBkLsQFQcfIIyzGPJ01Lmja9AiqocMiYkFsNGRdppQQsKKWyzm6MEWr6FCxZapSoSwlSsZSNgklY0O6YC3WGlJrSIylYlPSJKHT9sweLWjPhiiQxwEqMXHCzwTR9+6Un7GGo3sc11+7mrWr6mEc1Sd0ZJ6jxVcvCPF0WTJ52t/NuXxvm6Rs2HwVK1Ztxjn3siciWJp6jAl3H4JFHey4ci1SlGhMuzCva+mNYZbLkIqSNwtcR3EZZB1PUUCWa++CWyxWTIRWlIq2KZEhRkiMCbxBK2GwyQiJsThVFlpLZDg0MT0GTOgVx3xLLBiLTwx21lA+kYRQF3u+iITddaY/T9xr6yWhaMhcwamlOVSEclomtVH3OUko2bARNDEJiU1JbEJqLNYYEiPBM8bvz9TRnhOWjimaCTYxUUWCZRQyg5hwHWaPKyYvc8eb1+FdUPg6UXyLhp64oJ2P51XYr936Q1sqy5qMjW9m5ZrNbN12U4CUXfESBU4X7rAcy7/OUnGcWrXOtivWMHPC4wrBlEJuhwu51bHdMHnQRE8T+/tOKPLl2VccK1fBeks195RcEWDsKIwUDLW7uiGwXIwRPJ6F5hKFd/gABQaFUgl/p8tclihI1JVfsMQvj1oXjDaC2hKB8rCfQ5ldWsRgKZuUNBZFqUlCa8za+FAkGDHY3peNmjSCMcEr2kSCUHkH2qcUtxhtzkoPQjIRgxxfr6zfYTh+KOP6m8cZHaqy6I9wpPjGBTa+59uOeW0hF0QSqrURLrv8Tdzzzo+jChsvuY63vO3jrFp9KUlafoHCqo/CCZZCGhzIPseajQPUa1XmjnbnOsLUGCrUk/7NDwPrBq8mwCXe9/GxLmrnLYmHNAoQdqXH/PK3X3Y62mUEe2Wh2aTL8urmd2I0tMaSMF9sEkKRkgTpEGz4U2zosGsSBami4XoRZpYaFD4YUXc7lLEmsGxMPzc1EkgTQW01fInYnjiStVGbMHZt1Hla045iQUOnJw7eqw3nqCWgZJk6oYyNltmy3fBs8zPk2uB1QuJ69pO8Fle6bv3lbLviNjZsuYqx8Y1478izUFXedMf7uebGdzBxdA8HnnuE/XsfYGHh1OmgrPa7Iwu6i/FtDYpWQmfGh1TMCOIEl3taHe0PfXfZCJEcGuZ7NeQ/rlcmkETQVFmO5fkeOWz5yqpuv0yAPM/o5Bn1WiXkshJjhYBKf8tQd3lOmOfR/q/RZb8zFjWNRpNOkWO7qpY9VrVZJqKky4DgAOAEJQOLR6iOeJJUWZpZTt3pzrQInQVPUXhKI0n08mCrML8AxZQnTSFbMmy5ZpHZb++hJGl/74q+FDNeKYqwXMjac7fM+jWq5CsTJ3Zz6tQBag+PsHrdZVx/87sYW7kB7wueeOQv2fP0t5idOUqn08C74oXhGVG89wzVV7Jx7RbmJjpkLbAlg3ihaDtUoQ29JXzh5Psgb5c8H5oggZ6UYkhEUO3EARtIJICJSoFKzvKNPl6CEXeNY6nVolItBU+DRs9E31B7+i/ditf36Ho92r4qXi1Focw3G4He1WW9qvRad/2uQIqVNIhNajg/K0nozToYWuOo1pWFUya04qLwUZeM4AVcK4yKlkcTkgqo8UgBNoFOCyaP5ly9bQerRsaZXpyJa27lJe+ziGX7jlvpdBocPfpUmCI8R+jda5LoVfXkWYu5ToNTk/uZn5ngg//Tv+DIwUf58uf/Xeh5WNsT8H7hXyI4X7Btw3UM18fZfbSF9wmJ1bBAr8to1qA0hQbSaIg+XQ8TDUJBJcFLzkz2BHPZI8zn+8l0DsFSlhFG022srlzHSBKgn7CzrU8qCHrVhiJXGs0Oo8MVuiLkYs7oNkamqC6bHenLfAT9QIuwsLhE4UOLsadvQ8TpYjEmkjBfHObE0sPM5vtpuVlQpZQMMpJsZU31OtyeHSRUMDbr0f+75Fftgf9C0VSEnNq6SuxF05MeOXki46bLx7n5ihv58+/+5YvsWe4fRZGzbftNvPs9f49OZ4k//IN/xMzMsXOyzFFEXoM+oPgenidiKZernDq5n4W5YxzY90hgpaRn564Nwg077qbIoDElJDa0vJyLSwnjbfZxrUBXThsNw0jdjoOVhIXsaSZan2I+f5y8aOFdX9leRDlqvsOe5qdZX7mdywc/QI3xnrfpjRL5cHObSzlDg5UQNk+TWF72AHQfLQ3DRF2WtMQuh/OOZrvTm7HwKj0GtngwpkyTKZ5d+DRHG/fTzuejGFPgixtjOJE8yXOtL7CytJ0rBj/I6tK1OHV9BTA1PTFJ6VL9GwonMiqrEnpzeBbmp4KrfNtN9/AXD3zx5e+NGNqtJdrNOZaWZsk6zXMqJvTqQ7Ce2TcUijzj6OFnOHXy0FmvfPfeMTq4hm0br2dpypE1DEkasDfnteftuuOMy1Vj1QvOgNGQpE+0Psvxxu+T+yXUC8PDK1m9bgMrxldSSlMajSYTx48xcfwg+xb/iuniWa4f/iRjZgdOO5g4Z9eNtK5wtDoFgwOlPnYpsoxO35f3UCApLVM1CFQjGu2cPA+EhB5A3EsjSkzmT/Po4m8z2zxCJRlg46btrN2wgfpAnSIvmD41w/FjR2gsLHHKPct8/qtcVnsPOwbfH9Fvd3pLsMu0EKG1GJYdVlfFJYYGluaVmemcG3Zcy7rRNZyYmYx56YsYoE04dnwXf/AH/5Ci6NBsLvRU/l97EeJfK/z9/CfhyMEnaSxOn/XGycLlXHnJbYwOrGT/01HruOQpConSEkFjxSAYH4kJsqyK9kEK40TzM0x2fo88zxlfs563v/td3HDrbYysWEWpZCiVgkedn1vk4HO7+dbXvsxD3/0WD87+GjcO/x1G7Y6gJBAZz/FW0mxlDA4lvVYbMaQ9byWNwoZrhOkjnsVTsYDy0GgV+K77lG4fWbBaZqrYxXdnfxW1He66+x3c9fa3c+llVzA0PICxYXg9a3tmpk7yxMMP8Vef+3NOTZ7g2cYf43HsGPqJQPPqxghdltNqiCJZw8M0lMeCAldRCBMHM66+fZSbL7+JT9/7Zy9pgF0vOD9/sgdfncsq+JzuijNGaC7OkWWtZWSnl8sDDD9+5ydZUV/H4cdyXAeKSJnqqpxp9DQmcgC9mF4OZKTCknuYE+3fwbmCG2+/k0/+0i9x3S03Uq0NkKbC9KkpvvXVL/H5z/wBX/+Lz7DnmQeBNqqOucVp5ornWFW6FaESmDUReO62s4aHSmFQqKvPa7RXGesyqKUxB1mz2/EIHnx6th2gpNiSwwtGQxfi4fn/h46fYs26FaTlgicf/Tb3f+PLPPnww8zPLDA6tpL6UJ1KbYDLrtzOjbfexuzUFMcPHWNe91Ex4wwnl4RHpQeMLhsNDZILFG3FF0patqCGouPYsC2hUq7wxYe+0i+OXuY+nWsyggjYWv1cLisUiiIjUlTOyvttWn0F77r9YyxNeSaeAWzA9npSGfR45+GCaneUOqC/3iwxkf02newUd9zzNv6XX/g71AYHKQpQ5/j65z/Hf/31X+X+b36FyaMHmZ+dYmb6JBMnjtBqzGGN0NYGKsJYelUkxtKbG1EVhkdSkjTuKzaB8ClGIjQjUWFV0KJbEIUPkGWOmdkM1MRuTiCxGhL2tP6YyexhVJeYmTnM5JHDLMzNMz8zz+SRozz98KM8dv938QqbL70M1FCt17jx9luZOnWKw88doMUkqys3xRVoUdhIlxUk0oe7irbHisVWhFYTVm5QLtm0mvuffYiJqYmzTpnO9XHOt2W+ZMV7pgH6gh+59a+xbcO1HN+VsTQZKPgq2mOD6LLdwCrS47+JeERS5t1XmWp9jct27OSv/+LfwablUHS4jN/7jd/giUe+xfpL1tJpF+QdT5KkiDFYY2NeliEiNP0UY/ZaSjJCl7EaOHswNJxSrpo4uB7Z03H+I3D44k23XeML6Vmno8zNuh6pOTBOLIvuKLsbf0A7P8m6S8a5+a47qFbrzJ9aolQaoJTUKadl8nabZx57mIWZaa644brQXzaWK669lueeeY7jpw5QTUYYTXfgnWdwLMyadFp9oSmlO3ZqcJlgElCxlGvK5q01stzx9cfufdkwfL7acub8b0p6kfjvC8aH13D91rtpN3Omj4SWltPu5H9oRWhPh6UvDtSlUiJNlvIHSNMK7/3IR6jUqvgCrIFP/c5/Jh3I+PXP/yq/8ul/zb/+7/8Xg+uHOb40zWRzgelWi45TDClCRuanOOUeAknwGFx8v9xDOyeSFGJuZ7TXpQiqpgZrw7ARCPVxpTygtNtBbd77OAoa6f6T+SMsdI6x86bL+c0//S/8i9/+N/zbz/w2173jNo7MTbJULJKmhuGBGmPDgzzxnW/wxT/5fdI0VNq1WpUPfvSnqZTrHG89QLtoIFa58i0JO98cpTgj6bXb/pFIFmnNOXyhnDjoWVoqeMu1d7F+xQa891x4Qpa+fgaYu4Kbd/wwowOrmD1W0F6QsBcEUB93cFh/RrETRY1UQBI6/jhLnSNcdf0NbL/ycjptT2UA9j7zEI995z7+2v/2IYbHhsDBtp2X8sMfeRuNzhKZL1go2pxoznOq1UK9YDVnJnuKXIOunlOJo5hCUfiueCBi+5w7ugqqXcGCGMXqK4TyIGRZUPR3Gr68MzgtmC2epnANfvxnPsiKVSuggFq9xkf+1ocxJcdCPsdEcwKVNqsHE7aM1zny4NeYOPQkpZqQ58q2K7Zx1fU3sNA6wVJxAucN+x8rOPBoER/a5YvBYxGkga3dns+ZPaUcO9Bh1dgK3nXHj5Dn+euwxvs1NQIV53K8f+U0ba+OkYFx7tj5HrIs58Qe1xP+6cIbq7YYNlwulCq+TzxdhruJs+T+BMY4brrtdmxJWLVRWX+Z46lvf5U1QxUq5dOL/HqlwlC5zGC5zECpQmoTFvI2M50MI5a2P07TT8ViQWPXRIJIcG8DZo/kErZiGg0kBBPlf1Nlcp+yOCXk6vEYVAwOwRtDR5dYKg4HrZxGi559EHZ5DKQpQ6USiXFMLE4wPuTZua7KpaPCxON/weqtnrF1HpPA9bfciEdp6gQihon9wuSRLmuRHgjdhY56EaSA9pyy/ylHlhV84O73sH7VWoqwGeeNQUYwkrB1622Mj299xZT+osh40873sHp0A9PHchZOJpBAUgqCQSKBhZyWDEkS8MbKgA/GGFc0hFC8RLlS45LLN7BuG4xfYjl57DgTzx6hniR891NfornUBAuH9x3ky5/+PEO1KtU0oZIkVNKEapqylGdkTsEs0dFZXI9AumxAyXRlMSRSnPrWKGJ6rbrAv4sjkWKCyryYyM+zdJil0DnUJPz2b/4uu57chVfHiaMn+L1/+zvUBAbKKYPlhFJi2D81Q71sGBus0Dh4gMbUBCs2WVZthct2bmKwXifzC/Gp6K8C11i8dXNBH2U60Cj94eD4HmXiUM6G8VX81D0fpHDZy2xGOvfHq8IBnctZvX4b73r3P+D48d185tP/J0FR5eWzCOdz1q7Yyt3X/iRZp+DYs4LHUhvKueluz31/JjhvmDjgSRLoNIVKXVi3TSgy5diugOeFoTjH4PAA264boTIQfv/kwRNUBYaG6+z6yoN89ZtfZ8XqMQ7u2cfsqRlGamUypxgpwghkGhC/HMdg4nE0AYM3pucLvGpYn9ovz2M+aGJXJG5SihudnGpUPzVB4r9blWDo+MXQrzaGg88d5hPv/yTbtm9hbmqKxtQ0QwNVEgOJWDCGRp5jrTJcSWl0MpYmJxnduI5yDS67boRVq0bw01nsxIS1YerpydLhA4mDCC31NodayJrCE/d2WL0p5cff9B4+9+0vsP/EgTDSeYGOVyXPZoxlfn6CJ5/4K3bv+jqq7ixZtaEae8/tn2RkcIzjezPmT1rEQGPe8u0v2NBuk9AHbjfjnG8OnSa0FxV1fQIHRZmBWoVqPaHblcoaTWqpMFy1VMtw6uBBdt//CMXSIkPVEpVUqSZQTw31kqWaGKpJEjZvpnFNjdjQy7WBSeNVe+pUlTrUR0LFi9HT+IAaVbaCh+wraGlvDDMki4lNMcYwUCnjWk2ee+IZWjMzDNVK1EuGgZJloCIMlYVKoljxDFUsgynQbNJ1c6WyZXCgQtnUQ+corsEN2jNB+m5gxFMbos/gif3z6krFpHBsr7Dn0Tbjo8P8zXd/HJbljxciB3xVHlDE0Got8NWv/lYkHCQvRHd+3qqmLO/wpp3v49pL38LsqTZHnumylj04KJwF09uk0cMBi7ZwfE/MyXpUE0/JrMI4i8uLXp1SShMGKykD1YSSKzEyUI5imKHtlztDxyiJE2wRtAWLAipJQtWUSYvBflhF8WJISzZgf6Ks2CSUK3DyILRaxMq3qwUT8SIf5k0k8QE77HojUVJTo2zKlG2KMQWVkqWSJtRSoZJCLQl/Jt38EhgZtNQrYeNlkvTnKbJORt521JLVOK/9wiNqwNlEWL1RWJyHxblQQKmGNKd+CSxOBd2cx76mbNza4Z233sPXHn8bf/6tv6Barl4YD/jqbVewNn1prZBl+UThMjatvpL3vvmT5FnOngc8WcsiRhndEpbk9QGzvo5epKiELZDqeyKNiqeSrqGzCNOTM+GTeFi5fpzhepmBUsKa4QFWDVapp8pgKgyUDAMloVo2VFJDOYFSAmli2TA8xIrqEGU70msTaWS7lErSGzrqNJVOMyyAsaZbjEgsSGI5bBxioFxOetoyXVGjVKtUkyqjlRoJnkSEihXKiVBNDfWyMFA2DFUMg2XYuLLK+vEBqpWEar1EddXK3pD6wswCvlmiKuvCKouoUdh9FpzCnseVYwciKVYduQO1yvAOQ1IL37s0r9z3hTY+h//1J36BHRu3hS3vF6YI0fPiWpdz3rx31MojfOTuf8BgZZjnHnSh8FClMurYcDPUxoN0hfb2nJpIGwWnvt8K0tilFUfJjmGyDex76kAIgwWs2rKe0TVDVFNlxUDKtZvWMFAWhiowWBZqJaGaQDkJK199nrNhsMr164appyOUzHCPPeMj06ZcMb0HavakMnnUU2iYV+kWJl3Cas8QEUqVuOJLu5rOjoQhBtMRLh0bYsVAFZEgkFS2QjUVqiWhXhLqqVIzOTddupKBwZRSBeprVlFfvSEAoQL7HttHNd9MNRmLJIT+XBzE7UndBzhCMGKUFTcItQ0p4zdbpOSwCRx6Svjm5xZZM7KSX/74P2F0YAjn8/Megs/7skKvDmMTfuYd/4Sdm29h90MtJp4zWKOMbHJc+hZIBy3Dm5V2w9Gaiby8uCywVFZKZSiyKAUpfbZwKbFUzACt4glufsc1GAxpvURnYZ7s0AEGB1LWjw1gyGi3G0EbMA6Cd7KCq++6gx/76E9xieYMuiaN5hW49h14LfriRFZYtzElTaSvxhcBaWM0johGj+kjZay78sALU5MZLJNwM1SwlYOsWzHF5tEh5joNPJ5qyVBLwwNSszAwWOHO//mvc/ktN5FPHkZcQf3mexi4dEdQWM1y/vI3vkI6fQdWRsi9Jykpl1xlGRo1zM8EMJplHlEE1txqWPvWFF8I9Q0WsZ7GEUAtk4eVwmfcdsdGVg6P87WH710mLfIGacWdSbUSMfz023+J23e+k2fvb3L0aRtHGT1ZK8TZoTWGicccc/vDbrUuC8E5WLVeWb0Rpo5FJkbEA40IqXXU01Fas7Os2d5m1WWroYDhDWtY3LOHctZicMBy2SWjjA6lFHlO7j2FUyqlhJ/+x7/EzT90N0lziZlnn2Fp8d102hvxUSRJFcoVYc26MuApDypja4XxLZZVWyyrNhtWbrSMrTOMrjbURg02gaKj5J3wwMxOF7i8rzMjJNRLluGhR1hdL7N99QglG14tl2C4mrJpRZWbb7+Bqz76c5Q2bKW9+0GojzJ6z/swJkVKsOveJ9n72ZSyuTooIHhIUs+azRabCNMT4WFQ1W4wQYCl4+ByZXibYeI7Oce/qnhnA8PIGE4cFBpLbe6553JWjq3k/qcewPniHBjhC5NTzts0snM55dIAP/3Dv8hNW3+Ux768xInnIEnDuixFcR2YfApqNcfEU4IWcaJL6dHrJw/B5GH6g0PL+uzqPa6Aeud2vv2fHmbTFTMMrRijMjzEpR96P9N/+inqlQXKVcsVl67l0g3jzC80WWrkQVH/oW8yOXuSpae+A3o5neY1ATaJtHvvlMEhw+BKZeVmw8iahCTtdj36MyTE1KA+pqxYD52WY27Sceow1OuW9lKBTYJUmhePy6/E+ktI0v0MVOr80MoNpGUhLcPgQInRkSqlmqH10F/iizCPPPxDH8RWqmBg/vgUj/7XaeruZpquwLuww6nTEPY97vCFUHRC9a6RQhZgK8EXwtRDntHLHVMPBeNTE7pLQhBDf+SbMDezwHs+8l5Gh+r8s//wKyy2lkjS1zRC9Lxs7/yoY0XPt27lFv7mj/8ym2pv5pEvNpk6Qtyl6/vnImFZdGMGXNYVAY9qU1HBrFSDoRWwcj2Mb1DGN8CK9cL4BsPK9cLKNYahMYs0VzK1/xjrr6lTqpaojI5QvWQTOn+UpD0XoQlPyRoqVrDqaR8/ysITD5G3Suw99FGarXGcFhTRsNMy3PqOCltvKFEZFKxJAkboBC0KfJ6heYYWeWCikAQ0VITqoDC21pCWPEf3FrjcxH62YqSM0fWMjT5FxbSopJbBqmWkXqZWTQPhQQvcif0UWc7AnT9FefUmAJqzTR75j8dg6jKGN6SMbrKMrjeMrLGMrBaqI4bqsFAbEmzaHZvQICknAaD2BaRVZfGIwUW1CVcEqElDOsv0CeHQrha3Xredu998A7sOPsupuZmQcpwj7qiIIKMr3nzuqxD1/I0f+RUGl27huccbeGd62iXdmTVRG5nMBo9BxPWWuNkEhlfAyCqlNiykSZhxDelWuJDGGmo1YaAm1CpKrWSw3jO0rsnWH65THbXBi7VbZPsfJdv3GH5mkmKpiWsX5F7xtQGy4W088tU7OLhrPbl3ZLmj2XIMjTnu/sAg6y4t470i1kK2iF84QrE4iXFtTBrBaA2LocVWsAOrMQMbkKQO6jElOPB0m298pklzyWLT8HlSk7Jh2yGuu+vbJPP7KLWWqJaEcrVEUi+Tjq8l3X4j5a3XY8sVUE97xjHxnTbtUxWcVQrnaXeExYZnYcbjOj6OE/QVxLLcszjvWZiEhWnfW0cysF5pTFhcIZSqyoZtnuee6JKAuy27gEHedFcdXfc0v/hbfxcX97+fszLk3BugpyQ13jb2WyStDahkEEkF3cmzOMER/oz08a7hDq4Q1mxOqA12Wb4R75X+XrcuGbRahXpVqFegVjUMDFhKiVId9IxdCUNbDGndQgI+K9D2PL4xj3cFzpeZeK7Ow5+qcPRpIXOeTgcarZzx9Y573j/AyHiFPPcYY3AL+2kefxjIGds4TnV0EFMuBa/hlSLLaJ9aYP7IKVQqVDfcRDq8BVWHSYSTR9t887NtTh0zVEqGUhr2k6y/0nH7z+SsvWwJK21sUsLWhjD1MSS1UEDRdCwecizsU3wnoXBK1nYUTlkqPEtNS7HoaC85fG6iPJxEeLUbUYTGvGPysGNxTrEJIffzUKopmy9Xdj8avGGPxtUV6ywSZGiCP578WVpu8QwKgbym/vF5CcFOC9RVGCttJZWBcMLS1YnqKsP3fCHiA+1+fJOwdqulVAZ1y0T1uhKg3ZkMCXBCYiG1hGrUhu1LNgkU8mJW6JxS8rmwAqFoKguTCTNHBjn6aJ1nPlvm6c8aZk5A5pROJ6QH266DN71rkNpAiTyLW+Ea08zt+wZ53qEyPMjw+nHUmVhseIrMhQ5NYlmcbZI1WzRmjlMe3ICxVYoc6gMJWy5PyVoF0yc86g1iPM0pOHZ/wtSeKp3mKJ3OIK6oQltoTXqW9jkW9kB70uALCTo1HgqnOCe02p5mS8JKWYS8MBTe019iEkgeazcK5SpUBkNFsjgbd6wIFLkwcbjbu+7eJYOVEolJKewCTy38GUfzR5EXCaevJgSfpyIkJL27O7/H8fxrrE/vYjy5gbpdTyoDGA3bwUrlNOQmGroG67YIK9bYADg7s3wfSxg8N3FPmmh/bFtDa84X4SvPlcQKhQ3L+FgQiia0JjR6QUNjsmB2f05rVrADUCk5qtYwuMKyYUeFsdVJkAPOuvprQru9yFKjBcaQHZ+nsZhTHaiRlEsBL3SOTrtDe6lF1sjCFifXYKjdwFbGUOfIC0gSw23vqLNtZ86RvZ75Uw68p1wWOrMw80yBaVrsXEIWoi4+j1xCHzY9OYliSVHMqeZtF4akKWEOmJ4ONT21iCC0GWCkdZckmKTg+D7fXVXC0DC02jldwdaMJvPuGMeyhznQ+Qaz7jBWSrx6dVS9UCH4NMIWXgssCSUzTMogqanx0R/7+/jJTRx8KlyQNZfC+GobxxrBEleJY6JweKC8264YeZSmsNZTTqFaEaoVS6UcBIzKFaGUGtISJGmovCVRjA1rKNU7fA55JhRZZDVbwTkC96+rgk/I8Yr2PPse/FOs8RgjaBHDk3RniaWnToABXxQ4LJff8ZPY0kB/NNT31pCQpIIrwsNlE0iSkPuauGwRH1RW1YWiwTmlqEvI4Voh3/MZkIdRAFcoMwueVg55RylcN5xG8SQXu7zdTY0Ck4cLJg4Gi7v+zoTahgn+6X/+lzSzBrk2aek8BR0M6fNWd51DHPDch+DldEMjQXe5oMNScZLrr7yZ23a8h13fytHcMLpWWLXehpvhzxj61v70Skj7egEcY+Lej8gL6AF3PR1nibox8csFFk0eMTqXSZgbiR0Plwd5N+/jei2NdElVbKnK4nybI/sOkfvA7csdZIUny0M4zL3ScdBoOqamG6zYeBXj67bjXdjFpl2BSq8UufaMT+LciY+GVuTgMh//Hr7X52Gu1xnB5wq5Bq/vgqAn3jPfgHYrXDeXhxQmjIBGpk6vMWVCJEEZGLa4TGktwsIM3HrXOMdbu/nuc/eBdTEQp+dVP+ZCqRICynBtnB++9Wc48AjkTUt1SBlfb/EFlEtQqcDiokQp3u4sSFyHYOLMremqJITdvuqDIckymb7ucsJShBdcEQyWrmJ9NGLnQ+ETdq4Fad8uDhm2e0VVGVW2XHkzs7PTHD2wl7SSUC6ZIAgeU4HCQV4oRStnzcYtbL78VvI8Su12ZWLUhOU1XilimoF4xGgkO0jc1B4LMC8YDbkuXtBG2PCuGsU6C493ytKSstQ0qFc2X+M59BTkS/HzdhUfug32uJTEEyrmVRsTWguO5rzyyNeb/PRbP8JXHr2XhcbCedwj3Qelz6sHPI2CX+TcuOMt3LThvTz7nRwQxjdCtR6e6k2XWi7dnnJq0lPkEnSMTU/rKgrFR00ECSC1icyc3swuy/gM3RzIRe9XKIULGsreacS/iOFNcE7pa2pqX0KjOwsvCavWbaHRmOPUqRO0M087g1bmaLYdzXZOu9Nh9YZLuf5NP4JJKmFtRFdKGOlt+Aw5XWjVOQ/OhdkRVwRvV+RQZOHPNDF4Hx4iXwjehn0hRQ7tjrLQFBrtJID0XpidcHQ60ttJLPQvRn+zrMYJvbCZwCSG5pxjftpz3U3jnFg6wjMHd5Gct0EluTAh+DRwxnl+7PafITu6meljnvqQsGJdDAcKWeZZWnQszIWQu+4SpbUYvEBXOpfuyGNE7U2v+R6HyaPBxKmlQItyRKOLoVhjEl8IrvCha+DDz0scnewzcbo61CYMFpGwZv1WytUq7UYjVL8a5NYGBofZduUt7Lz+LRhbCmE33nsXUwCND4Pvjk9G8mjhotEVEtVfQ36adYSs+/cMWoWnYwyttmGxBYsdQ1bEvXIesraSZaFDpL1HSc+oXLsE1f6+iVJVaC4qWQMqdVi9xfCVh792QUY1X702zCtxuOoZqA+zengHhx53GKsMjEovPInA0hIsLoCxGlRLSz4yegNhp6sE0jUMr0IyBIl15C0b1ahiZVzENQ7OYywk1oSiJVlGmVq+3c2EG2iNUEoSRBXnXFRliFJuy2R4t1x2Mxs2X0NjaY48a5OmFaoDQ6RpBeccLst7frSbDqCBNykiFM5F4kLIDb03YSO6DzlGyFfDTtdWrGhdAb4eqP3qoCOKieenCq6pkLNsu6bpSXYoMV3p0RJO90PWKsMrhGxROLqn4Jp3X8bo4AjzzflzJsPxogZ4IRZWe/WMDa0myVbSXvQkFsoDcaRR+3IXaoIennrlwNOQRr3m3sCS7zXq8KoMrjYkJmFqX1zb1pWrsYpmUdzIeIrEIVZiuImVdCi3MRbEBVZLs9Pij+77Tbauu4Y7rv9RCt+JI42RD6hdkkSGwTBQX4EOdJfEKFmn6LGVu4JKXRjESsKXvvP7nJw+zHve8ndITBnnAlVfY/j3LvIefXcjU/RmXvHOoC7gdJn1tBJIPJRbSrGkhFXL3WU5MQRrXG/mIzNG+ilM0C/v8y8HRoT5FBrTkHSGWT06zuzSbBgreON7wKBY355P8LmjMihIITSng2cwiZKWBZt295tp2I4Zn3LVfj6jUfPEe8/IBkMpEU7uyVEbjZCYoEu4qcYG79bdDWy872lFizcBnhDQRFhqLfDws19i98EH2L7lRkYGV1P4LHhA32dBiESOoppYsPteoGNZBd5lJie2wsT0Ab747d/DkPC2m/8GA9UKrojePYZk7+Nch4u8Rx+2ZnoXU4fFMIFH4rEthTklb4Y8tjdApeHzSj3AS9pk2cLhroinwbWVPAshHzyliqFSM7QWlHwxYXhguLer5DwPJelLItXnjPkqlqwZENMiEyYOFIGRYkIlaK1gS1AeUGrDhqQc6ONI2LomgMRw7JwyuhZWbkyxVqiv6rA04UlLNq697+v/qwY1BSOCWglbN2Oott5jEZwNXmKouo633fIxvvCt3+S/ff5f8qF3/iNWjq4lL7KwA1m0J4DZ9TJyBsuot45BQ0cmSVJOTB3kj/7y39BuN/mxN/089cpKsqwIBYr3vQk8iYpgzoGJKlvqYqGigbCbnQyGlLi4AsJrz+Wq764IA+2EdqUWfcm4vKV0FiBb8mSZ7y1NVA8YjyGItncWFSsXZjDJVqobf/mVyGm8Wg84WB/jsoEfZukUWImgshGMjZR2DVrHRVvJFgVfhO1IJg2yul02dJJ6tlwjXHl3haRiMdawYnNsa80GDMyYrhh09ERR86+nMRMhji7W6H2AK5x3bFl3LeVSyqO7vsjT++7HYBgdXEu1NAhqe0WNuhgii9iN8dHzqkE0wWjK0tIcDzz1Bf7HV3+NqdlD/Mib/wa3XfUh8iwPRYmPXs53lxkKzgUMsGt82sMyhdpAqJJ9FvVxvPaZ590ddd0iqgDyAHq7jrB40rE0qWRL9PrEYrQ3SirLrtHI2oJ7D/85k/OnsOe5EIkGeJ6tXQAcV46/nc50DWN9d8gs5mPaEwPv0n3yppIvBQOy5SjaraEKTiqe0TWW8oBBUdoLnqkDntas9Hb4EuGPGJRp2g4dChIfnH5YQL5sfVY0Blcol228ga2XbWT3nod47JmvsOfA/cwvnAwbikyZRNIA0KqJC15M7KkWNJpzHJt4lvuf/Bxf/s5/5pFdX6RerfMT7/ok11/yATrtIhQcLm576lbGsZsRlliHsOviBtBQxXvWbjJ0Wkq7ASYN0UIVXC49LZtuV6a72Kc1oyxOFhQt7Q3TGxGGRqWHDrBs57rBUlo1y+d3/xGdrHPe0zMZGXuTXpBChII7N32CLUt/DSgQLQIFywimuy41JsmmqwMTN5MnFaiNCtV6UIh3TqkPwx0/VUGM8NAft2nPQykNnhXAJopJep0osnIoHGpaQQzY+PSb7pMQwW+NRc+K1SVccoRvfOtzPPrEfSwsTlNOKgzWVzI8ME6tOkK5VCMxJTyeTrbEQmOaxaVplhoztIsWtdogV115C2+/+ycpF5uZPpn1gViN+V1wW6GA8CxTgeh75tBv1n5vVz3jO1Iqw+DbcHyXJ2t3BTgU56GzFHRgXDuqilh6xFRR2HpNwvF9AfYKetth4beVlEcrv8v/2POfsJKed7u4YAYYOrsJ26vvYXPyJkbtBmp2lMSkeApUilAFE1psPgKpGveQGAmJcm3YUK6H8LPzrZa0bHnmr3KSch+cNsaQlj2SgjgTJ9gMNi5tkajv1115cBpKJqFI8V4YWWFZt6XE1Mxhnt71IM/ueZSJicM0m4s4l3PmDG2SlqhVh1m1cj1bL72aq3fewvjKzUwezlia831lV5Uwrx5xSY3rNHsQk+8bYG/Tpu/mnh6MsmZnQloO2OKJZ3zIr1XpLEFnQfFZyJsrVaE+KMyddH1dEQ3VtXiDIcXjWPRTTGeTPNd6gO8ufoaC/IJsULpgBthF3rzmGEmoyAir0u1cWr6HzZXbGbAjeHV4CbuDJeLJIlAb9OQtImwRqOvlmrDpOkgrCcef9tg0KgZGOCateKyNTODc9Ecne14vYIJ2mTFqT5E19us9lGrCmo0JYytLeF8wOzvF1KnjTM9O02wtULgcYyy12iCjo+OMj61leGQliS0xN1Vw6lhOu+0wVvosleW5W8RJ6W1RNwH3c9qXJI7jltpVbvVKbdQytMrQWYLZo568obQXHa6jYbFNGLthdLWw7jLLrm/nvZURhgSjhsVimt2Nh3iy8XWO5btpFAsUZFhJL9D6Lr2wBniGKUZxcGHEbuTS6l1cUX0746WtceduHnq+FsbGYHE2bE3vPsUGqK9Q0gEBZ3uzGrb7wZJglDjb5TP0wrtBEKvRGEO+ZAx9gyAwcMK2ShDrGBg0jI1bhgZT0rJBrPQmzSTigL6APFOW5hxzU47GQhRy707OdfkSvqsprr2ui9euF5Q+oN7tA6L0FsRrQBTUB/JCp+HJGwWaxX64ENT4e33sPkkjNcGwjref44GFv+SppXuZKY7HBzANoLPKBbWD18kAz8wPHV5zyjLE1tqbuGbgvaxNrwy0cM1Bfdwc1JfJFYneDSUtCeWqUKoLSSl4QR/bdBLXcHVbT5VBgylDPh/XI0TFgi5ZwXRXsXa3EEWPqi70h9M0zIokCdg0jAZ47ykKJe8YXK5xhJRl6g4BEvFobBN2WTvaq1xxUXZO+4BykNnoYo0hZ1UNvMbOkidvKkSYpauVxLJirdtDt4QB+cOtZ7lv9tM81fgWDT9PIglWyq/rvT+vfMBX/jx4PAUpVS6rvJlbRj7MqvQynC+AIoCo0Qg9ytpLhRXjlj2PubAvzoApKZW6Ia1oWF2vfZV9PKy501BdazjxBR+xMu1r+8V2XqB+dffv9mlfSGzx0VXR5DRVKtPLJqUvld9dy9CT+tcz1oqZ4Am7whDdUUr6ivwiIewWHcgaiuvEnSkSHqFwzv2F3cR1EYkkpGI40nmWr8/+MU8s3EfHN0hMqbfD+KWllM9O5/s8GaD079rrYIhOc2rJCFfWfogbB97PymQTXh0QtmgWXrn8Fsv4JstDf5nRbkvPKwZWqyetGtIKgYyaCMZDebVQGTIsHQBRH0JxzP1MKpg0dAliWyF42ziHDMEjGu0btvaq5zjWqP2qttunle6yw3hPu+LrPQNdFop7XYv4IPgCOu2cog0UGqt8CRLFcV2Yoa+tGBy2IZGU6fw4X5/9Ix6a/yJNv0QiZ8/tczG3Ve/DUprzFCXP0gN2F71c2FCtojifMWBXcPPgB7hp8D0MJMM4zVFxmCTIjBUdG8mXfUC9iF5ETYBjSlVLUiZoQ/dyQO3tVBM8STnQ5rOm7xug9JpcfV8g2mPn6Gmv9EWKuktsvDxf+laW/8QyDRwTK9Si8Lg2+EwC50+7uKn0N9/J8vZb3FwnQkqZhpvnvtnPce/sp5l1J0mk/IqKCu8Kduy8i6uueweHDz7OI/f/GaruJbzhMgXb82GAGsPJ+e6YvLj5OwotWF26lLcM/zRXDdxNahJyzXBob4eb7zXiA9PGS592FHaqBe5bGAIXkjQuKxV/2hIa7eZcXTZMXN8lfhmtPXopI1FHMEq4qUbqWDe0RmwT7YdhGwkBwZADCO6yQLH3ueKLwJKxBAC+uwzM0N8Q1e82hnMuSYmOtnlk/ht8deaPONp+DmOSV0ylV++p1of4if/p31AbWIEI/I8//KccO/LMyywqfHXTcWfFiBZ5/VZ6ho+WkErKqewQnz71r3h44c+5a8WH2Va/mRISChWRXvRykTHdpaB3SwGP4tuerCMUFsQKSeoplU2YG7F9ZrX2FxqFwsdHoZ9Ibep6FA89ooSJodprf6S0u8Cwt/0y4pzqNBBMI/U+zzzilUQCHY0odmliUPUoprdfPHhvq5BKGacFTy19my9O/RF7m4+H/M+UX+3FxhU5WTbPSHkNzaUZ2u2ls7ABPZ8h+PU+ZNkTphSaYUnYXruFN49+kMtq12BJyTXvMYF71PtuZwGPTYUr31Ri76MZjQVdplAcZHWN9SSpkJRNlOT1PWXRrsp81/ss42fF5D/kZ7L8X9XErUtRNjC24HDgs0BEsGJ61Pkwnhp3kUSvbujDQ6Y7Y4RQkhSnBc82HuVLM3/MM0sP4vEk56B74b1jbOUGtm6/meNHd3Ps8DPnZDnhG9gAXxhJdJqTkLK9eiN3jn2QrdXrSCQNSvdon5jZTfpFWbvVMjWhtFuO7uSJqMEXgTsoQSA1etSgD2KtiaB1f1lNt5IwKr2t6BI57+p9mDeJLGiJiwzxXVUB7W01l/6KbSKBL4bXrj619goWo0IiZXKfs7v5KF+e/jS7lh6mIMdKck7BY+8dzhVxQ3vymkPteTXA184pfPXlvqIU2sFqytbaddwx/KNcWbuVuh2mkBxHFLaMW4q8C9K0mIjQhWYsl9xgmNwF7UZ/GY3XAH90c7de8h9B6p42dGRKi8TQv2wgVysgFcE2Q1tQwsRVnxTbrYyX0eSFvri4aKBGpZRYdIs8sfAdvjH7efa0nsBpEStb4Y16nEMP+EqMaHnVpBiThhVZ6l/FE7aMlq6BCr++dCm3Df8o1w+/hbFkdTBSn/fyNSLG1yucvTC6SVmaMLiIDXYH4nszdF1g2ndnhvvsY1m2wMZoH9BWFFYKPlVMw2AXInCyDBYMXjDOIms/3TBiSE0KIkznk9w/8zXum/krjnT2gegFbJd9nwPR3jvWrNnBUmOWxtJUTHZf2ykVmqN4htNxdlZv5obBu7istpOBZJRCXO91MIyuTViYKug0iasVdDkCE0Dn2PoLXTLfg0K0F07739MHj+PrI+BSRRpC2lzmST09Bk63+WwRErEYsSwW8+xpPM0Di9/kycUHmMlOhY1MpHzfHHKaAb56LOc1GUuRcf0N72N66hBHjzwe1AvOWYvP432OiGV1aT1X1W/jqsFb2VTbzpAdCspcquRFCNW9LQYKeTU0bEsd0xuM79K1JJbJPQ8kXQA4esLewxV7wNYH9nfvlVBwBP0VS0JYB9vySxzO9vPw3Ld5eO5bHM+O4HFYSSNPsjuddTbVqDwvTXIu7w1GnT847RVEQunBMK+P8WnUfl6/7hqslDhw4AFKpnrOAG+DwZgyoExkRzma/SFfm/0Mq0rruax+DTsHb2RLaTtjdhVVWw5D7zgcBY3VOapQO15CVHtq+F3D00hC7XpG6QL1Xb4EERZCkcLGytYgWCwGsSFlmC5OsXfpaZ6Yf4i9zWc4WUyQ+XakxyfYHlLmn2dQXXD49ApVXvA612qjXLbtTp577j6ajZlz3lTQ3tyxngaSnwUOKBfYAKVHOyqXB9l66a2Mr76M+uAKJiZ3c/LkHpzPTtvyc06QRElJSHvGeKxziHtnPs+AHWRteROX1q5gc30b66ubGZExRqYGsCalKuXQ4qPoAdRePcucX9wtErckme7Cmu5OjuC5cp/T9EtM5yc53DjAwfZzHGo9x9HWAebdLF49VhKMWFIpvcAdfr7nq9dWUCoNMDd/PF4r/6Lg8tDQGq699sc4NbmXxuIU8hqn3bpEiuXD7v0ZprO/bzK28s5lm7YujAGuHt/Glq03sWXLjQwPraOVteL6VMvkyd0cPvQwh/Y/xMLixDIA9Pw0xkPf2cW5EyhLjboZYkW6mtWltayqrGNFsoqx0hgDyRAlUyGlRCopiYnItSoqDq+OzHTo+BaL2RKznVNMdSY5lU8wmU0wlU2wUMzT9q0ALEsIweZVaK8URcb1172XDWuv4Atf/NWXbdWKGCqVIdqt+XOwiKbfmu1V/C/TtHhBpER6BqivAd955YYhYknSCgMDY2zf9hZ2XPlWsk6Txx75Hxw7/hSt5jzOdc7oP575Pi+8DOdc4IuBOOtiRyNUC1YSEtLwp6SUJI1i6wb1Qce5wJFrQeE7FBoM0kdyrYmGJmLOSfWqqpRKNdKkTLM1d1bpjvqwseDcP8ivkisgp7XiLlz+p1qQdZaYas0yO32Edeuv4Njxp3n88c+SpuUI6pozLtTzW/rn45R78ozdntxpRY3D48i0TTOQFc94nPvEBCsWK+dvCbSIkGVNsqxxlq1SQUzC+Sk+5FWTZZLXvi9YXvUJW1vCFRnHjz3FiRO7SJL0vLV8zpVxLv/zfMNwqh7vXNQUFIxJnmeEZ3sSrzfp+MWCZ/K6n4QxnDixi/m5E30xnO42Qn3xfMJ7F9fMv/HB2BczvkplhCuveifVyiB799zL5OSz5+AB1dfxmj0/VBt4fVvB1lgmJ56j0ZgJGyrhtIGdF4MUbr/lZ0iTKrwKD/56bYl/JTdKEG6//a9x3Q3vZcflb+Vtb/95hkfW4b17HSLW2RiWvoIHYDlU9j0Q2Nqd7pjjmSWSvuD3O5cxM3sk3IxXcT3le9xpqiql8gCr1lxKkbXI8wbV2jArV2yOhdn3XnJy9qmXOdMAX/+78aL5ib7wcpNOp8HuvV+Ly/Tke8QLnNvr0ek0mJjYQ6lUIi2VaTSnmJo60I8S34Pn/GoiTcIb8BCRl2HnvtGPACp/9zu/x+LCCSrVYfbs/gZz8yfitqY3zn162e95w/EBexSW76uSgxdroTlXRPqWjQXI61lEnPvjjecB9fux6pUX8SCGJCmdYXTfX5/fcPF4Y9innI9ApRcN8OJxll7/FXj+s4ZEvgecaXLx7v5AWvR56aNf9IAXj7OuPvkeKT3NK3pqLh7fT0nlG80A5eJ9u3hcDMEXj++vVMGcHU1H32Ah+I12vhc94MtXTG+Yx0ovZgtvoOMsYBh5gzm/i9Z3MQf8XveQF4+LBvi6Gd9FD3nRAC+G54vHD24I/p6p0t8gZ3qexxcuGuDrkwu8cc70PM8vmItP+8XjdQ3Bet4N5GLedfF4MdcUheAvHheP1ysVvsgH/J7JBX8wPUFyZrYmZ1EJvXhiqq847L7Y7+4rL53FPdSXyj+Flxrk6b5fbzngaa+FNxCR/nqtl70Wetrgsfrnn1wQsZReGr5cYWr573/ZAuB5n33Zkm6RV3S9X1Hg1LMbw3xJncCoo/P/B54bcjF+OSHfAAAAAElFTkSuQmCC" alt="El zorro de FoxStore">' +
      "<div><h3>El zorro te espera en Telegram</h3>" +
      "<p>Únete a la comunidad: novedades, encuestas y ayuda entre usuarios.</p></div></div>" +
      '<a class="btn btn-primary" target="_blank" rel="noopener noreferrer" href="' +
      esc(config.telegram) + '">Unirse a Telegram</a></div>';
  }
  if (config.links && config.links.length) {
    html += "<h3>Enlaces</h3><p>" + config.links.map(function (link) {
      return '<a class="btn btn-soft btn-sm" target="_blank" rel="noopener noreferrer" href="' +
        esc(link.url) + '">' + esc(link.label) + " ↗</a>";
    }).join(" ") + "</p>";
  }
  box.innerHTML = html || "<p>Sin anuncios por ahora.</p>";
}
var communityConfig = COMMUNITY_FALLBACK;
var communityCoverOpen = false;
function communityCoverSeen() {
  var seen = loadJSON("foxstore-pwa-community-cover-seen", []);
  return Array.isArray(seen) ? seen : [];
}
function communityPendingCover(config) {
  if (!config || !config.remote) return null;
  var seen = communityCoverSeen();
  var announcement = config.announcement && config.announcement.id &&
    seen.indexOf("a:" + config.announcement.id) === -1
    ? config.announcement : null;
  var poll = config.poll && config.poll.id &&
    seen.indexOf("p:" + config.poll.id) === -1 ? config.poll : null;
  if (!announcement && !poll) return null;
  return { announcement: announcement, poll: poll };
}
function closeCommunityCover() {
  var el = $("communityCover");
  if (el) el.remove();
  communityCoverOpen = false;
}
/* Portada en Inicio, una vez por id: solo en Inicio, sin ficha ni
   búsqueda y nunca durante una descarga/instalación. Si no se
   puede ahora, espera a volver a Inicio (showView la reintenta). */
function maybeShowCommunityCover() {
  if (communityCoverOpen) return;
  if (state.view !== "home" || state.detailId) return;
  var search = $("view-search");
  if (search && !search.classList.contains("hidden")) return;
  if (typeof dlState !== "undefined" && dlState.busy) return;
  if (document.getElementById("dlModal")) return;
  var cover = communityPendingCover(communityConfig);
  if (!cover) return;
  /* Marcar visto al mostrarla: nunca se repite ese id. */
  var seen = communityCoverSeen();
  if (cover.announcement) seen.push("a:" + cover.announcement.id);
  if (cover.poll) seen.push("p:" + cover.poll.id);
  saveJSON("foxstore-pwa-community-cover-seen", seen.slice(-200));
  communityCoverOpen = true;
  var vote = cover.poll ? communityVotes()[cover.poll.id] : null;
  var html = '<div class="modal" id="communityCover" role="dialog" ' +
    'aria-modal="true" aria-label="Mensaje del zorro de FoxStore">' +
    '<div class="modal-card community-cover-card">' +
    '<button class="modal-close" data-cover-close aria-label="Cerrar">✕</button>' +
    '<div class="community-cover-head"><img src="data:image/png;base64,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" ' +
    'alt="El zorro de FoxStore"><div><p class="community-cover-kicker">' +
    '¡Hola! Soy el zorro de FoxStore</p><h2>' +
    esc(cover.announcement ? cover.announcement.title : "Encuesta del zorro") +
    "</h2>" +
    (cover.announcement && cover.announcement.date
      ? '<p class="muted">' + esc(cover.announcement.date) + "</p>" : "") +
    "</div></div>";
  if (cover.announcement) {
    if (cover.announcement.text) {
      html += "<p>" + esc(cover.announcement.text) + "</p>";
    }
    if (cover.announcement.url) {
      html += '<p><a class="btn btn-primary" target="_blank" ' +
        'rel="noopener noreferrer" href="' + esc(cover.announcement.url) +
        '">Ver enlace ↗</a></p>';
    }
  }
  if (cover.poll) {
    html += '<div class="community-poll"><p class="community-cover-kicker">' +
      "Encuesta del zorro</p><p><b>" + esc(cover.poll.question) + "</b></p>" +
      cover.poll.options.map(function (option) {
        var chosen = vote === option;
        return '<button class="btn ' + (chosen ? "btn-primary" : "btn-soft") +
          ' btn-sm community-option" data-cover-vote="' + esc(option) +
          '" data-poll-id="' + esc(cover.poll.id) + '">' +
          (chosen ? "● " : "○ ") + esc(option) +
          (chosen ? " · Tu voto" : "") + "</button>";
      }).join("") +
      '<p class="muted" id="coverVoteMsg">' +
      (vote ? "¡Gracias por votar! Tu voto queda guardado en este dispositivo."
            : "Toca una opción para votar. Tu voto queda guardado en este dispositivo.") +
      "</p>" +
      (cover.poll.resultsUrl
        ? '<a class="btn btn-soft btn-sm" target="_blank" ' +
          'rel="noopener noreferrer" href="' + esc(cover.poll.resultsUrl) +
          '">Ver resultados / votar en la encuesta ↗</a>' : "") +
      "</div>";
  }
  html += '<p><button class="btn btn-primary community-cover-ok" ' +
    'data-cover-close>Entendido</button></p>' +
    '<p class="muted community-cover-note">Este mensaje sale una sola vez. ' +
    "Puedes volver a verlo en la sección Comunidad.</p></div></div>";
  var wrap = document.createElement("div");
  wrap.innerHTML = html;
  document.body.appendChild(wrap.firstChild);
  var modal = $("communityCover");
  modal.addEventListener("click", function (e) {
    if (e.target === modal || e.target.closest("[data-cover-close]")) {
      closeCommunityCover();
      return;
    }
    var voteBtn = e.target.closest("[data-cover-vote]");
    if (voteBtn) {
      var votes = communityVotes();
      votes[voteBtn.getAttribute("data-poll-id")] =
        voteBtn.getAttribute("data-cover-vote");
      saveJSON("foxstore-pwa-community-votes", votes);
      modal.querySelectorAll("[data-cover-vote]").forEach(function (b) {
        var chosen = b === voteBtn;
        b.className = "btn " + (chosen ? "btn-primary" : "btn-soft") +
          " btn-sm community-option";
        b.textContent = (chosen ? "● " : "○ ") +
          b.getAttribute("data-cover-vote") + (chosen ? " · Tu voto" : "");
      });
      var msg = $("coverVoteMsg");
      if (msg) msg.textContent =
        "¡Gracias por votar! Tu voto queda guardado en este dispositivo.";
      renderCommunity(communityConfig);
    }
  });
}
function loadCommunity() {
  var cached = cacheGet("community-config");
  communityConfig = (cached && parseCommunityConfig(cached)) ||
    COMMUNITY_FALLBACK;
  renderCommunity(communityConfig);
  maybeShowCommunityCover();
  if (!navigator.onLine) return;
  fetchTimeout(COMMUNITY_CONFIG_URL, {}, 9000)
    .then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.text();
    })
    .then(function (text) {
      if (text.length > 65536) return;
      var parsed = parseCommunityConfig(JSON.parse(text));
      if (!parsed) return;
      cacheSet("community-config", JSON.parse(text), 30 * 60e3);
      communityConfig = parsed;
      renderCommunity(parsed);
      maybeShowCommunityCover();
    })
    .catch(function () { /* respaldo local: la sección funciona igual */ });
}

/* ---- Notificaciones inteligentes (v4.5): agrupadas, máximo una al
   día salvo urgentes de seguridad, horario silencioso configurable
   y resumen semanal opcional. Misma lógica que la app Android. */
var SMART_KEY = "foxstore-pwa-smart-notify-v1";
function smartPrefs() {
  return Object.assign(
    { enabled: true, quiet: true, quietStart: 22, quietEnd: 8,
      weekly: false, lastDay: 0, lastWeekly: 0, ignored: {} },
    loadJSON(SMART_KEY, {}));
}
function saveSmartPrefs(p) { saveJSON(SMART_KEY, p); }
function inQuietHours(p) {
  if (!p.quiet || p.quietStart === p.quietEnd) return false;
  var h = new Date().getHours();
  return p.quietStart < p.quietEnd
    ? (h >= p.quietStart && h < p.quietEnd)
    : (h >= p.quietStart || h < p.quietEnd);
}
function isUrgentNotes(notes) {
  return /(security fix|security update|vulnerability|vulnerabilidad|cve-|critical fix|parche de seguridad|actualizaci[oó]n de seguridad)/i
    .test(notes || "");
}
function smartCanNotify(urgent) {
  var p = smartPrefs();
  if (!p.enabled || inQuietHours(p)) return false;
  if (urgent) return true;
  if (p.weekly) return Date.now() - (p.lastWeekly || 0) >= 7 * 24 * 3600e3;
  var now = new Date();
  return p.lastDay !== now.getFullYear() * 1000 +
    Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 864e5);
}
function smartMarkNotified(urgent) {
  if (urgent) return;
  var p = smartPrefs(), now = new Date();
  p.lastDay = now.getFullYear() * 1000 +
    Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 864e5);
  if (p.weekly) p.lastWeekly = Date.now();
  saveSmartPrefs(p);
}
function smartIgnoreKey(name, version) {
  return String(name).toLowerCase() + "@" + (version || "");
}
function smartIsIgnored(name, version) {
  return !!smartPrefs().ignored[smartIgnoreKey(name, version)];
}

/* Enriquece un programa con instaladores reales (todos sus repos + F-Droid). */
function enrichApp(app, opts) {
  opts = opts || {};
  /* Ya verificado hace poco: no gastar consultas de GitHub otra vez. */
  if (!opts.force && app.verifiedAt && app.assets && app.assets.length &&
      Date.now() - app.verifiedAt < TTL.release &&
      !(opts.info && app.stars == null)) {
    return Promise.resolve(app);
  }
  touchApp(app);
  if (!app.repo && !(app.repos || []).length && !app.pkg) {
    app.assets = app.assets || [];
    app.verifiedAt = Date.now();
    return Promise.resolve(app);
  }
  var repos = [];
  if (app.repo) repos.push(app.repo);
  (app.repos || []).forEach(function (r) { if (repos.indexOf(r) === -1) repos.push(r); });
  var jobs = repos.map(function (repo) {
    return fetchRepoAssets(repo, opts.force).then(function (data) {
      return { repo: repo, data: data };
    }).catch(function (err) { return { repo: repo, error: err }; });
  });
  if (opts.info && app.repo && app.stars == null) {
    jobs.push(fetchRepoInfo(app.repo).then(function (r) { repoToApp(r); return null; })
      .catch(function () { return null; }));
  }
  if (!opts.noShots) {
    jobs.push(fetchScreenshots(app).then(function () { return null; })
      .catch(function () { return null; }));
  }
  if (app.pkg) {
    jobs.push(fetchFdroid(app.pkg, opts.force).then(function (fd) {
      if (fd) app.fdroid = fd;
      return null;
    }));
  }
  return Promise.all(jobs).then(function (results) {
    var assets = [], firstError = null;
    results.forEach(function (res) {
      if (!res) return;
      if (res.error) { if (!firstError) firstError = res.error; return; }
      assets = assets.concat(res.data.assets || []);
      if (res.data.version && !app.version) app.version = res.data.version;
      if (res.data.date && (!app.releaseDate || res.data.date > app.releaseDate)) app.releaseDate = res.data.date;
      if (res.data.notes && !app.notes) app.notes = res.data.notes;
      if (res.data.checksumFiles && res.data.checksumFiles.length) app.checksumFiles = res.data.checksumFiles;
      if (res.data.pqcSignatures && res.data.pqcSignatures.length) app.pqcSignatures = res.data.pqcSignatures;
      if (res.data.iconAsset && !app.iconAsset) app.iconAsset = res.data.iconAsset;
      if (res.data.downloadsLatest != null) app.downloadsLatest = res.data.downloadsLatest;
      if (res.data.downloadsTotal != null) app.downloadsTotal = res.data.downloadsTotal;
      else if (app.downloadsTotal == null && app.downloadsLatest != null) {
        app.downloadsTotal = app.downloadsLatest;
      }
      if (res.data.screenshots && res.data.screenshots.length) {
        app.screenshots = (app.screenshots || []).concat(res.data.screenshots)
          .filter(function (u, i, arr) { return arr.indexOf(u) === i; }).slice(0, 8);
      }
    });
    if (app.fdroid && app.fdroid.apk) {
      assets.push({ name: app.pkg + ".apk (F-Droid)", url: app.fdroid.apk, size: null,
        os: "android", kind: "APK", arch: "universal", version: app.fdroid.version,
        date: app.releaseDate, repo: "F-Droid", source: "F-Droid" });
      if (!app.version) app.version = app.fdroid.version;
    }
    if (app.izzy && app.izzy.apk) {
      assets.push({ name: app.pkg + ".apk (IzzyOnDroid)", url: app.izzy.apk, size: app.izzy.size || null,
        os: "android", kind: "APK", arch: "universal", version: app.izzy.version,
        date: app.releaseDate, repo: "IzzyOnDroid", source: "IzzyOnDroid" });
    }
    /* sin duplicados exactos de URL */
    var seen = {};
    var freshAssets = assets.filter(function (a) {
      if (seen[a.url]) return false; seen[a.url] = true; return true;
    });
    if (freshAssets.length || !firstError) {
      app.assets = freshAssets;
      app.verifiedAt = Date.now();
    } /* si GitHub falló y no hay nada nuevo: se conserva lo conocido
         y no se marca verificado, para reintentar en la próxima visita */
    touchApp(app);
    persistIndex();
    if (firstError && !app.assets.length) throw firstError;
    return app;
  });
}

/* Verifica instaladores de una lista con concurrencia limitada (presupuesto). */
function verifyList(apps, limit, onProgress) {
  var fresh = apps.filter(function (a) {
    return !(a.verifiedAt && a.assets && a.assets.length &&
             Date.now() - a.verifiedAt < TTL.release);
  });
  var queue = fresh.slice(0, limit), done = 0, firstError = null;
  function worker() {
    var app = queue.shift();
    if (!app) return Promise.resolve();
    return enrichApp(app, { noShots: true }).catch(function (err) {
      if (!firstError) firstError = err;
      app.assets = app.assets || [];
    }).then(function () {
      done++;
      if (onProgress) onProgress(done, Math.min(fresh.length, limit));
      return worker();
    });
  }
  return Promise.all([worker(), worker(), worker(), worker()])
    .then(function () { return { error: firstError }; });
}

/* ---------------- estrellas de tarjetas (lote con presupuesto) ----------------
   La semilla no trae estrellas y antes nadie las pedía para las tarjetas:
   quedaban «★ …» para siempre. Ahora, al pintar tarjetas, las que no
   tienen dato se piden en lote con UNA búsqueda de GitHub por grupo
   (q=repo:a/b repo:c/d … devuelve todos), con caché de 24 h por repo y
   presupuesto de búsquedas/minuto. Si no llega (sin conexión, límite o
   timeout de 15 s) se muestra «★ —», nunca «…» eterno. */
function starsHtml(app) {
  var txt = app.stars != null ? fmtStars(app.stars)
    : (app._starsPending ? "…" : "—");
  return '<span class="stars" data-stars="' + esc(app.id) + '">' + starSvg + txt + "</span>";
}
function paintStars(app) {
  var nodes = document.querySelectorAll("[data-stars]");
  for (var i = 0; i < nodes.length; i++) {
    if (nodes[i].getAttribute("data-stars") === app.id) {
      nodes[i].innerHTML = starSvg +
        (app.stars != null ? fmtStars(app.stars) : (app._starsPending ? "…" : "—"));
    }
  }
}
var starsQueue = [], starsTimer = null, starsBusy = false;
var starsBudget = { start: 0, used: 0 }; /* máx. 6 búsquedas/minuto */
function queueStars(scope) {
  if (!scope || !scope.querySelectorAll) return;
  var nodes = scope.querySelectorAll("[data-stars]");
  var added = false;
  for (var i = 0; i < nodes.length; i++) {
    var app = registry[nodes[i].getAttribute("data-stars")];
    if (!app || !app.repo || app.stars != null || app._starsPending) continue;
    if ((app._starsTries || 0) >= 3) continue; /* «★ —» definitivo en esta sesión */
    if (app._starsRetryAt && Date.now() < app._starsRetryAt) continue;
    /* caché primero: dato guardado sin gastar red */
    var info = cacheGet("repo:" + app.repo.toLowerCase());
    if (info && info.stargazers_count != null) {
      app.stars = info.stargazers_count;
      if (app.forks == null) app.forks = info.forks_count;
      if (!app.updatedAt) app.updatedAt = info.pushed_at || info.updated_at || null;
      if (!app.createdAt) app.createdAt = info.created_at || null;
      paintStars(app);
      continue;
    }
    if (!navigator.onLine) { paintStars(app); continue; } /* «★ —» honesto */
    app._starsPending = true;
    paintStars(app);
    (function (a) {
      setTimeout(function () {
        if (a.stars == null && a._starsPending) {
          a._starsPending = false;
          a._starsRetryAt = Date.now() + 60000;
          paintStars(a); /* timeout: «★ —», no «…» eterno */
          setTimeout(function () { queueStars(document); }, 61000);
        }
      }, 15000);
    })(app);
    if (starsQueue.indexOf(app) === -1) starsQueue.push(app);
    added = true;
  }
  if (added && !starsBusy && !starsTimer) {
    starsTimer = setTimeout(function () { starsTimer = null; runStarsQueue(); }, 350);
  }
}
function runStarsQueue() {
  if (starsBusy || !starsQueue.length) return;
  if (Date.now() - starsBudget.start > 60000) {
    starsBudget.start = Date.now(); starsBudget.used = 0;
  }
  if (starsBudget.used >= 6) { /* presupuesto agotado: «★ —» y reintento luego */
    starsQueue.forEach(function (a) {
      a._starsPending = false; a._starsRetryAt = Date.now() + 60000; paintStars(a);
    });
    starsQueue = [];
    setTimeout(function () { queueStars(document); }, 61000);
    return;
  }
  /* grupo que quepa en la consulta (≤200 caracteres, ≤10 repos) */
  var group = [], q = "";
  while (starsQueue.length && group.length < 10) {
    var next = "repo:" + starsQueue[0].repo;
    if (q && (q.length + 1 + next.length) > 200) break;
    q = q ? q + " " + next : next;
    group.push(starsQueue.shift());
  }
  if (!group.length) return;
  starsBusy = true;
  starsBudget.used++;
  ghFetch("/search/repositories?q=" + encodeURIComponent(q) + "&per_page=100")
    .then(function (d) {
      (d.items || []).forEach(function (r) {
        cacheSet("repo:" + r.full_name.toLowerCase(), {
          full_name: r.full_name, name: r.name,
          stargazers_count: r.stargazers_count, forks_count: r.forks_count,
          pushed_at: r.pushed_at, updated_at: r.updated_at,
          created_at: r.created_at, language: r.language,
          license: r.license, homepage: r.homepage, topics: r.topics,
          description: r.description, html_url: r.html_url
        }, TTL.repo);
        repoToApp(r); /* enriquece la ficha semilla con estrellas/fechas */
      });
    })
    .catch(function () { /* límite o red: abajo se pinta «★ —» */ })
    .then(function () {
      group.forEach(function (a) {
        a._starsPending = false;
        if (a.stars == null) {
          a._starsTries = (a._starsTries || 0) + 1;
          a._starsRetryAt = Date.now() + 60000;
          setTimeout(function () { queueStars(document); }, 61000);
        }
        paintStars(a);
      });
      persistIndex(); /* estrellas guardadas para la próxima visita */
      starsBusy = false;
      if (starsQueue.length) runStarsQueue();
    });
}
window.addEventListener("online", function () { queueStars(document); });

/* ---------------- búsqueda y descubrimiento en GitHub ---------------- */
var OS_TOPIC = {
  windows: "topic:windows", macos: "topic:macos", linux: "topic:linux",
  android: "topic:android", harmonyos: "topic:android", ios: "topic:ios"
};
/* Variantes de tema por sistema: cada página de descubrimiento rota
   de variante para no ver siempre los mismos programas. */
var OS_TOPICS = {
  windows: ["windows-app", "windows", "win32", "windows-desktop", "windows-application", "wpf", "winui"],
  macos: ["macos-app", "macos", "osx", "mac-app", "swiftui", "cocoa"],
  linux: ["linux-app", "linux", "linux-desktop", "gtk", "qt", "appimage", "flatpak"],
  android: ["android-app", "android", "kotlin-android", "android-application", "material-design"],
  harmonyos: ["android-app", "android", "harmonyos", "openharmony"],
  ios: ["ios-app", "ios", "swiftui", "iphone"]
};
var OS_QUALIFIER = {
  windows: "windows", macos: "macos", linux: "linux",
  android: "android", harmonyos: "android", ios: "ios"
};
/* Ordenación estilo Komi. GitHub solo ordena por estrellas/actualizado;
   "lanzados recientemente" y "nombre" se ordenan aquí con los datos
   reales (fecha de la última release verificada y nombre). */
function appDate(app, kind) {
  var iso = kind === "released"
    ? (app.releaseDate || app.updatedAt || app.createdAt)
    : kind === "created" ? (app.createdAt || app.updatedAt)
    : (app.updatedAt || app.releaseDate || app.createdAt);
  var t = iso ? new Date(iso).getTime() : 0;
  return isNaN(t) ? 0 : t;
}
function sortApps(apps, sort) {
  sort = sort || state.sort;
  return apps.slice().sort(function (a, b) {
    var d = 0;
    if (sort === "name") d = String(a.name).localeCompare(String(b.name), "es");
    else if (sort === "updated" || sort === "released" || sort === "created") d = appDate(b, sort) - appDate(a, sort);
    if (!d) d = (b.stars || 0) - (a.stars || 0);
    if (!d) d = String(a.name).localeCompare(String(b.name), "es");
    return d;
  });
}
var GH_SORT = { stars: "stars", updated: "updated", released: "updated", name: "stars" };
/* opts: {sort: "stars"|"updated"|null(mejor coincidencia), page: n} */
function ghSearch(q, perPage, opts) {
  opts = opts || {};
  var ghSort = ("sort" in opts) ? opts.sort : (GH_SORT[state.sort] || "stars");
  var page = opts.page || 1;
  var key = "search:" + q + "|" + perPage + "|" + ghSort + "|" + page;
  var cached = cacheGet(key);
  if (cached) return Promise.resolve({ items: cached, fromCache: true });
  var path = "/search/repositories?q=" + encodeURIComponent(q) +
    (ghSort ? "&sort=" + ghSort + "&order=desc" : "") +
    "&per_page=" + perPage + "&page=" + page;
  return ghFetch(path).then(function (d) {
    var items = (d.items || []).filter(function (r) { return !r.fork && !r.archived; });
    cacheSet(key, items, TTL.search);
    return { items: items, fromCache: false };
  });
}
function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
}
/* Plan de descubrimiento por sistema y página, con presupuesto:
   página 0 = 3 consultas (populares, nuevos/recientes, poco
   conocidos activos); páginas siguientes rotan tema y paginan.
   GitHub sin cuenta: ~10 búsquedas/min; la caché de 6 h por
   consulta+sistema+página evita repetir gasto. */
function discoverPlan(os, page) {
  var topics = OS_TOPICS[os] || [];
  var topic = topics.length ? "topic:" + topics[page % topics.length] : "";
  var ghPage = Math.floor(page / Math.max(1, topics.length)) + 1;
  if (os === "all") {
    return [
      { bucket: "popular", q: "stars:>5000", sort: "stars", page: page + 1 },
      { bucket: "new", q: "created:>" + isoDaysAgo(240) + " stars:>40", sort: "updated", page: page + 1 },
      { bucket: "hidden", q: "stars:150..2500 pushed:>" + isoDaysAgo(120), sort: "updated", page: page + 1 }
    ];
  }
  var minStars = (os === "android" || os === "harmonyos") ? 300 : 150;
  return [
    { bucket: "popular", q: topic + " stars:>" + minStars, sort: "stars", page: ghPage },
    { bucket: "new", q: topic + " created:>" + isoDaysAgo(365) + " stars:>5", sort: "updated", page: ghPage },
    { bucket: "hidden", q: topic + " stars:15.." + (minStars * 3) + " pushed:>" + isoDaysAgo(180), sort: "updated", page: ghPage }
  ];
}
function interleaveBuckets(buckets) {
  var out = [], seen = {}, i = 0, added = true;
  while (added) {
    added = false;
    buckets.forEach(function (list) {
      if (i < list.length) {
        added = true;
        var app = list[i];
        if (!seen[app.id]) { seen[app.id] = true; out.push(app); }
      }
    });
    i++;
  }
  return out;
}
/* Busca por sistema: coincidencia exacta primero (sin exigir
   estrellas, para que un programa nuevo o poco conocido salga),
   luego tema del SO y luego general si hace falta. */
function searchGitHub(rawQuery, os) {
  var terms = translateQuery(rawQuery) || norm(rawQuery);
  var queries = [];
  /* enlace o "dueño/repo" pegado: directo a ese repositorio */
  var repoMatch = String(rawQuery).trim().match(/(?:github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/);
  var direct = Promise.resolve(null);
  if (repoMatch && !/\s/.test(String(rawQuery).trim())) {
    direct = fetchRepoInfo(repoMatch[1] + "/" + repoMatch[2].replace(/\.git$/, ""))
      .then(function (r) { return repoToApp(r); }).catch(function () { return null; });
  }
  queries.push({ q: terms + " in:name", sort: null }); /* exacta, sin filtro de estrellas */
  if (os !== "all") queries.push({ q: terms + " " + OS_TOPIC[os] + " in:name,description,topics" });
  queries.push({ q: terms + (os !== "all" ? " " + OS_QUALIFIER[os] : "") + " in:name,description,topics" });
  var seen = {}, repos = [], fromCache = true, firstError = null;
  function run(i) {
    if (i >= queries.length || repos.length >= 36) return Promise.resolve();
    return ghSearch(queries[i].q, 20, { sort: ("sort" in queries[i]) ? queries[i].sort : undefined }).then(function (res) {
      if (!res.fromCache) fromCache = false;
      res.items.forEach(function (r) {
        if (!seen[r.full_name]) { seen[r.full_name] = true; repos.push(r); }
      });
      if (i === 0 && repos.length >= 16 && os === "all") return null;
      if (i >= 1 && repos.length >= 24) return null;
      return run(i + 1);
    }).catch(function (err) {
      if (!firstError) firstError = err;
      return run(i + 1);
    });
  }
  return Promise.all([direct, run(0)]).then(function (pair) {
    var apps = repos.map(repoToApp);
    if (pair[0] && apps.indexOf(pair[0]) === -1) apps.unshift(pair[0]);
    apps.forEach(touchApp);
    var qn = norm(rawQuery).replace(/[^a-z0-9]/g, "");
    apps.sort(function (a, b) {
      var ea = norm(a.name).replace(/[^a-z0-9]/g, "") === qn ? 1 : 0;
      var eb = norm(b.name).replace(/[^a-z0-9]/g, "") === qn ? 1 : 0;
      if (ea !== eb) return eb - ea;
      if (state.sort !== "stars") return 0; /* se reordena abajo */
      return (b.stars || 0) - (a.stars || 0);
    });
    if (state.sort !== "stars") {
      var exact = apps.filter(function (a) { return norm(a.name).replace(/[^a-z0-9]/g, "") === qn; });
      var rest = sortApps(apps.filter(function (a) { return exact.indexOf(a) === -1; }));
      apps = exact.concat(rest);
    }
    persistIndex();
    return { apps: apps, terms: terms, fromCache: fromCache, error: firstError };
  });
}
function discoverGitHub(os, extraQuery, page) {
  page = page || 0;
  if (extraQuery) {
    return ghSearch(extraQuery, 30, { page: page + 1 }).then(function (res) {
      var apps = res.items.map(repoToApp);
      apps.forEach(touchApp);
      persistIndex();
      return { apps: apps, fromCache: res.fromCache, queriesUsed: 1 };
    });
  }
  var plan = discoverPlan(os, page);
  var buckets = [], fromCache = true, firstError = null;
  /* secuencial a propósito: respeta el límite de búsquedas/minuto */
  function run(i) {
    if (i >= plan.length) return Promise.resolve();
    var step = plan[i];
    return ghSearch(step.q, 24, { sort: step.sort, page: step.page }).then(function (res) {
      if (!res.fromCache) fromCache = false;
      buckets.push(res.items.map(repoToApp));
      return run(i + 1);
    }).catch(function (err) {
      if (!firstError) firstError = err;
      buckets.push([]);
      return run(i + 1);
    });
  }
  return run(0).then(function () {
    var apps = interleaveBuckets(buckets);
    apps.forEach(touchApp);
    persistIndex();
    if (!apps.length && firstError) throw firstError;
    return { apps: apps, fromCache: fromCache, queriesUsed: plan.length, error: firstError };
  });
}

/* ---------------- IzzyOnDroid (bajo demanda) ----------------
   Su índice es grande: solo se descarga si la persona lo pide, y se
   guarda en memoria de la sesión (no en localStorage). */
var izzyIndex = null, izzyLoading = null;
function loadIzzy() {
  if (izzyIndex) return Promise.resolve(izzyIndex);
  if (izzyLoading) return izzyLoading;
  izzyLoading = fetchTimeout("https://apt.izzysoft.de/fdroid/repo/index-v1.json", {}, 45000)
    .then(function (res) { if (!res.ok) throw new Error("HTTP " + res.status); return res.json(); })
    .then(function (d) {
      izzyIndex = d;
      return d;
    }).catch(function (err) { izzyLoading = null; throw err; });
  return izzyLoading;
}
function searchIzzy(rawQuery) {
  var terms = norm(rawQuery).split(/\s+/).filter(function (w) { return w.length > 2 && !STOP[w]; });
  var en = translateQuery(rawQuery).split(/\s+/).filter(Boolean);
  var allTerms = terms.concat(en);
  return loadIzzy().then(function (index) {
    var appsMeta = {};
    (index.apps || []).forEach(function (a) { appsMeta[a.packageName] = a; });
    var results = [];
    Object.keys(index.packages || {}).forEach(function (pkg) {
      var meta = appsMeta[pkg] || {};
      var name = (meta.name && (meta.name["en-US"] || meta.name.en)) || pkg;
      var summary = (meta.summary && (meta.summary["en-US"] || meta.summary.en)) || "";
      var hay = norm(name + " " + summary + " " + pkg);
      var score = 0;
      allTerms.forEach(function (t) { if (hay.indexOf(t) > -1) score += norm(name).indexOf(t) > -1 ? 3 : 1; });
      if (!score) return;
      var versions = (index.packages[pkg] || []).slice()
        .sort(function (a, b) { return (b.versionCode || 0) - (a.versionCode || 0); });
      var v = versions[0];
      if (!v || !v.apkName) return;
      results.push({ score: score, app: registerApp({
        id: "pkg:" + pkg, name: name, pkg: pkg,
        tag: summary || "Aplicación Android en IzzyOnDroid.",
        desc: summary, cat: "herr", os: ["android"],
        colors: ["#9333ea", "#3b0764"], letter: name.charAt(0).toUpperCase(),
        izzy: { version: v.versionName,
          apk: "https://apt.izzysoft.de/fdroid/repo/" + v.apkName,
          size: v.size || null },
        assets: [{ name: v.apkName, url: "https://apt.izzysoft.de/fdroid/repo/" + v.apkName,
          size: v.size || null, os: "android", kind: "APK", arch: "universal",
          version: v.versionName, repo: "IzzyOnDroid", source: "IzzyOnDroid" }],
        version: v.versionName,
        releaseDate: meta.lastUpdated ? new Date(meta.lastUpdated).toISOString() : null,
        createdAt: meta.added ? new Date(meta.added).toISOString() : null,
        updatedAt: meta.lastUpdated ? new Date(meta.lastUpdated).toISOString() : null
      }) });
    });
    results.sort(function (a, b) { return b.score - a.score; });
    return results.slice(0, 18).map(function (r) { return r.app; });
  });
}

/* ---------------- interfaz: estado y avisos ---------------- */
var toastTimer = null;
function toast(msg, ms) {
  var el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.classList.add("hidden"); }, ms || 5200);
}
function setStatus(text, mode) {
  var box = $("dataStatus");
  box.classList.remove("live", "offline");
  if (mode) box.classList.add(mode);
  $("dataStatusText").innerHTML = text;
}
function rateText() {
  if (!state.rate) return "";
  return " · Consultas GitHub restantes esta hora: " + state.rate.remaining + "/" + state.rate.limit;
}
function onlineStatus(extra) {
  if (!navigator.onLine) {
    setStatus("<b>Sin conexión.</b> Estás viendo el catálogo guardado en tu dispositivo; las descargas necesitan internet.", "offline");
    return;
  }
  setStatus("<b>En línea.</b> " + (extra || "Catálogo guardado listo; busca o explora para consultar GitHub en vivo.") + rateText(), "live");
}
window.addEventListener("online", function () { onlineStatus("Conexión recuperada."); });
window.addEventListener("offline", function () { onlineStatus(); });

/* ---------------- interfaz: selector de sistema ---------------- */
function renderOsChips() {
  $("osChips").innerHTML = OSES.map(function (o) {
    return '<button class="os-chip' + (state.os === o.id ? " on" : "") + '" data-os="' + o.id +
      '" aria-pressed="' + (state.os === o.id) + '">' + o.name + "</button>";
  }).join("");
  var chips = $("osChips").querySelectorAll("[data-os]");
  for (var i = 0; i < chips.length; i++) {
    chips[i].addEventListener("click", function () {
      setOs(this.getAttribute("data-os"));
    });
  }
}
function setOs(os) {
  state.os = os;
  saveJSON(LS.os, os);
  saveUiState();
  renderOsChips();
  renderSortControls();
  renderHero();
  renderTrends();
  renderHome();
  renderFeatured();
  renderRecent();
  if (!$("view-explore").classList.contains("hidden")) renderExplore();
  if (!$("view-favs").classList.contains("hidden")) renderFavs();
  if (!$("view-updates").classList.contains("hidden")) renderUpdates();
  $("discoverTitle").textContent = os === "all"
    ? "Descubrir en GitHub"
    : "Descubrir para " + osName(os) + " en GitHub";
  $("discoverSub").textContent = os === "ios"
    ? "En iOS casi no hay instaladores directos en GitHub: Apple obliga a usar la App Store o TestFlight."
    : os === "harmonyos"
      ? "HarmonyOS instala APK de Android compatibles; se verifica el APK de cada programa."
      : "Programas populares con instalador verificado" + (os === "all" ? "" : " para " + osName(os)) + ".";
  $("izzyBtn").classList.toggle("hidden", !(os === "android" || os === "harmonyos" || os === "all"));
  var localDisc = indexAppsForOs(os);
  $("discoverGrid").innerHTML = localDisc.length ? groupedHtml(localDisc.slice(0, 16), 8) : "";
  bindCards($("discoverGrid"));
  var moreBtn0 = $("discoverMoreBtn");
  if (moreBtn0) moreBtn0.classList.toggle("hidden", !localDisc.length);
  if (state.detailId) openDetail(state.detailId, true);
  var q = $("searchInput").value.trim();
  if (q && !$("view-search").classList.contains("hidden")) doSearch(q);
}

/* ---------------- interfaz: tarjetas ---------------- */
function appOses(app) {
  var list = [];
  (app.os || []).forEach(function (o) { if (list.indexOf(o) === -1) list.push(o); });
  osesOfAssets(app.assets).forEach(function (o) { if (list.indexOf(o) === -1) list.push(o); });
  if (list.indexOf("android") > -1 && list.indexOf("harmonyos") === -1) list.push("harmonyos");
  return list;
}
function fitsOs(app, os) {
  if (os === "all") return true;
  if (app.assets && app.assets.length) return !!bestAsset(app.assets, os);
  return appOses(app).indexOf(os) > -1;
}
function osPills(app) {
  var list = appOses(app);
  if (!list.length) return '<span class="pill os missing">Sistema por verificar</span>';
  var shown = OS_ORDER.filter(function (o) { return list.indexOf(o) > -1; });
  var extra = shown.length > 3 ? shown.length - 3 : 0;
  return shown.slice(0, 3).map(function (o) {
      var on = state.os === "all" || state.os === o ||
        (state.os === "harmonyos" && o === "android");
      return '<span class="pill os os-' + o + (on ? "" : " missing") + '">' + osName(o) + "</span>";
    }).join("") + (extra ? '<span class="pill os missing">+' + extra + "</span>" : "");
}
/* En «Todos»: todo junto pero separado por secciones de sistema.
   Un programa multiplataforma aparece en cada sistema que soporta.
   Con un sistema elegido: una sola rejilla ya filtrada. */
function groupedHtml(apps, limitPerOs) {
  if (state.os !== "all") {
    return apps.length ? apps.map(cardHtml).join("")
      : emptyHtml("Nada para " + osName(state.os), "Prueba con otro sistema arriba o con «Todos».");
  }
  if (!apps.length) return emptyHtml("Nada por aquí todavía", "Prueba con otra categoría o busca en GitHub.");
  var html = '<div class="os-sections">';
  var placed = {};
  OS_ORDER.forEach(function (os) {
    var list = apps.filter(function (a) { return fitsOs(a, os); });
    if (!list.length) return;
    list.forEach(function (a) { placed[a.id] = true; });
    html += '<section class="os-section"><div class="sec-head"><h2>' +
      (os === "all" ? "" : "Para " + osName(os)) + "</h2><span>" + list.length +
      (list.length === 1 ? " programa" : " programas") + " con instalador para " +
      osName(os) + '</span></div><div class="grid">' +
      list.slice(0, limitPerOs || 12).map(cardHtml).join("") + "</div></section>";
  });
  var rest = apps.filter(function (a) { return !placed[a.id]; });
  if (rest.length) {
    html += '<section class="os-section"><div class="sec-head"><h2>Sistema por verificar</h2>' +
      "<span>Abre la ficha para comprobar sus instaladores.</span></div>" +
      '<div class="grid">' + rest.slice(0, limitPerOs || 12).map(cardHtml).join("") +
      "</div></section>";
  }
  return html + "</div>";
}
function sourceLabel(app) {
  var parts = [];
  if (app.repo) parts.push("GitHub");
  if (app.pkg) parts.push(app.izzy && !app.fdroid ? "IzzyOnDroid" : "F-Droid");
  return parts.join(" + ") || "Catálogo";
}
function cardHtml(app) {
  var isFav = !!favs[app.id];
  var icon = iconHtml(app);
  var best = state.os !== "all" ? bestAsset(app.assets, state.os) : null;
  var dlPill = best
    ? '<span class="pill ok">' + esc(osName(state.os)) + " · " + esc(best.kind) +
      (best.size ? " · " + fmtSize(best.size) : "") + "</span>"
    : (state.os !== "all" && app.assets && app.assets.length
        ? '<span class="pill bad">Sin instalador para ' + esc(osName(state.os)) + "</span>"
        : "");
  var nueva = (app.releaseDate || app.updatedAt) &&
    (Date.now() - new Date(app.releaseDate || app.updatedAt).getTime()) < 30 * 86400000;
  return '<article class="card" data-app="' + esc(app.id) + '" tabindex="0" role="button" aria-label="Ver ficha de ' + esc(app.name) + '">' +
    '<button class="fav-btn' + (isFav ? " on" : "") + '" data-fav="' + esc(app.id) +
      '" aria-label="' + (isFav ? "Quitar de favoritos" : "Guardar en favoritos") + '">' + heartSvg + "</button>" +
    (nueva ? '<span class="pill nueva">Nueva</span>' : "") +
    '<span class="card-top">' + icon + "</span>" +
    "<h3>" + esc(app.name) + "</h3>" +
    "<p>" + esc(app.tag || app.desc || "") + "</p>" +
    '<span class="card-pills">' + osPills(app) + dlPill + "</span>" +
    '<span class="card-foot">' + starsHtml(app) +
    '<span class="pill src">' + esc(sourceLabel(app)) + "</span>" +
    trustPill(app) +
    "</span></article>";
}
function bindCards(scope) {
  queueIconsIn(scope);
  queueStars(scope);
  var cards = scope.querySelectorAll("[data-app]");
  for (var i = 0; i < cards.length; i++) {
    (function (card) {
      card.addEventListener("click", function (e) {
        if (e.target.closest("[data-fav]")) return;
        openDetail(card.getAttribute("data-app"));
      });
      card.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDetail(card.getAttribute("data-app")); }
      });
    })(cards[i]);
  }
  var favBtns = scope.querySelectorAll("[data-fav]");
  for (var j = 0; j < favBtns.length; j++) {
    favBtns[j].addEventListener("click", function (e) {
      e.stopPropagation();
      toggleFav(this.getAttribute("data-fav"));
    });
  }
}
function skeletonCards(n) {
  var html = "";
  for (var i = 0; i < n; i++) {
    html += '<div class="card skeleton" aria-hidden="true"><div class="skl" style="width:55%;height:20px"></div>' +
      '<div class="skl" style="width:92%"></div><div class="skl" style="width:74%"></div>' +
      '<div class="skl" style="width:45%"></div></div>';
  }
  return html;
}
function emptyHtml(title, text) {
  return '<div class="empty"><img class="empty-fox" src="data:image/png;base64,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" alt="Zorro cósmico de FoxStore" width="120" height="120" /><h3>' + esc(title) + "</h3><p>" + esc(text) + "</p></div>";
}

/* ---------------- favoritos ---------------- */
function toggleFav(id) {
  var app = registry[id];
  if (!app) return;
  if (favs[id]) {
    delete favs[id];
    toast(app.name + " quitado de favoritos.");
  } else {
    /* se guarda una copia ligera para verlo sin conexión */
    favs[id] = { id: app.id, name: app.name, tag: app.tag, desc: app.desc, cat: app.cat,
      repo: app.repo, repos: app.repos, pkg: app.pkg, os: app.os, colors: app.colors,
      letter: app.letter, icon: resolvedIcon(app), stars: app.stars, version: app.version,
      releaseDate: app.releaseDate || null, updatedAt: app.updatedAt || null,
      assets: app.assets || [] };
    toast(app.name + " guardado en favoritos.");
  }
  saveJSON(LS.favs, favs);
  renderFavBadges();
  renderHome(); renderExplore(); renderFavs();
  if (state.detailId === id) refreshInstallBar(registry[id]);
}
function renderFavBadges() {
  var n = Object.keys(favs).length;
  ["favBadgeTop", "favBadgeBottom"].forEach(function (id) {
    var el = $(id);
    if (!el) return;
    el.textContent = n;
    el.classList.toggle("hidden", n === 0);
  });
  var fc = $("favCountMis");
  if (fc) fc.textContent = n
    ? n + (n === 1 ? " programa guardado" : " programas guardados") + " con el corazón."
    : "Todavía no has guardado ninguno: pulsa el corazón de cualquier programa.";
}
function renderFavs() {
  var apps = Object.keys(favs).map(function (id) {
    return registerApp(favs[id]);
  }).filter(function (a) { return fitsOs(a, state.os) || state.os === "all"; });
  var all = Object.keys(favs).length;
  $("favGrid").innerHTML = apps.length
    ? groupedHtml(sortApps(apps))
    : emptyHtml(all ? "Ningún favorito para " + osName(state.os) : "Aún no tienes favoritos",
        all ? "Cambia el sistema arriba a «Todos» para verlos todos."
            : "Pulsa el corazón de cualquier programa para guardarlo aquí, también sin conexión.");
  bindCards($("favGrid"));
}

/* ---------------- inicio y explorar ---------------- */
var SUGGESTIONS = {
  all: ["editor de video", "descargar videos", "bloquear anuncios", "gestor de contraseñas"],
  windows: ["grabar pantalla", "captura de pantalla", "limpiar windows", "editor de video"],
  macos: ["organizar ventanas", "portapapeles", "reproductor de video", "notas"],
  linux: ["juegos", "appimage", "mapas sin internet", "editor de codigo"],
  android: ["leer manhwa", "descargar videos", "bloquear anuncios", "mapas sin internet"],
  harmonyos: ["leer manhwa", "descargar videos", "youtube sin anuncios", "notas"],
  ios: ["notas", "podcasts", "mapas sin internet", "contrasenas"]
};
function renderSearchPlaceholder() {
  var input = $("searchInput");
  if (!input) return;
  input.placeholder = state.os === "all"
    ? "Buscar programas…"
    : "Buscar para " + osName(state.os) + "…";
  input.setAttribute("aria-label", input.placeholder.replace("…", ""));
}
function renderHero() {
  renderSearchPlaceholder();
  var n = Object.keys(registry).length;
  $("heroText").textContent = "Índice FoxStore: " + n + " programas. Crece solo con cada programa que descubres y se puede explorar sin conexión en Explorar.";
  var saved = $("foxSaved");
  if (saved) saved.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 12.5 5 5 10-11"/></svg>Guardado';
  var sug = SUGGESTIONS[state.os] || SUGGESTIONS.all;
  $("suggestRow").innerHTML = "Prueba a buscar: " + sug.map(function (q) {
    return '<button data-q="' + esc(q) + '">' + esc(q) + "</button>";
  }).join("");
  var btns = $("suggestRow").querySelectorAll("[data-q]");
  for (var i = 0; i < btns.length; i++) {
    btns[i].addEventListener("click", function () {
      $("searchInput").value = this.getAttribute("data-q");
      $("searchBox").classList.add("has-text");
      doSearch(this.getAttribute("data-q"));
    });
  }
}
function seedForOs() {
  return SEED.filter(function (a) { return fitsOs(a, state.os); });
}
/* Tendencias / Novedades / Más populares (estilo Komi), filtradas por
   el sistema elegido, la categoría y el periodo. Se calculan con los
   datos reales conocidos: estrellas y fechas de GitHub/F-Droid/Izzy
   del catálogo semilla, el guardado y lo descubierto/buscado. */
function trendPool() {
  return Object.keys(registry).map(function (k) { return registry[k]; })
    .filter(function (a) {
      return fitsOs(a, state.os) && (state.cat === "all" || a.cat === state.cat);
    });
}
function inPeriod(app) {
  var per = PERIODS.filter(function (p) { return p.id === state.period; })[0];
  if (!per || !per.days) return true;
  var t = appDate(app, "updated");
  return t > 0 && (Date.now() - t) <= per.days * 86400000;
}
function trendScore(app) {
  var stars = Math.log10((app.stars || 0) + 10);
  var t = appDate(app, "updated");
  if (!t) return stars * 0.5; /* sin fecha conocida: mitad de peso */
  var ageDays = Math.max(0, (Date.now() - t) / 86400000);
  return stars * Math.exp(-ageDays / 180);
}
function renderTrends() {
  var box = $("trendSections");
  if (!box) return;
  var pool = trendPool();
  var sections = [
    { title: "Destacadas", hint: "Mezcla viva de hoy: actualizadas, novedades y tendencias",
      apps: pool.slice().sort(function (a, b) { return trendScore(b) - trendScore(a); }) },
    { title: "Novedades", hint: "Lo último que ha llegado a FoxStore",
      apps: sortApps(pool, "released") },
    { title: "Tendencias", hint: "Por estrellas reales en GitHub",
      apps: sortApps(pool, "stars") }
  ];
  var html = "";
  sections.forEach(function (sec) {
    var top = sec.apps.slice(0, 8);
    if (!top.length) return;
    html += "<section><div class=\"sec-head\"><h2>" + sec.title + "</h2><span>" +
      esc(sec.hint) + "</span></div>" +
      '<div class="grid">' + top.map(cardHtml).join("") + "</div></section>";
  });
  box.innerHTML = html;
  bindCards(box);
}
function catalogPool() {
  return Object.keys(registry).map(function (k) { return registry[k]; })
    .filter(function (a) { return fitsOs(a, state.os); });
}
function renderHome() {
  var html = "";
  var pool = sortApps(catalogPool().filter(function (a) {
    return state.cat === "all" || a.cat === state.cat;
  }));
  if (!pool.length) {
    html = '<section><div class="grid">' + emptyHtml(
      "Sin recomendados guardados para " + osName(state.os),
      "Usa el buscador o «Descubrir en GitHub»: se consultará en vivo y se verificará el instalador para tu sistema.") +
      "</div></section>";
  } else if (state.os === "all") {
    /* «Todos»: catálogo junto, separado por secciones de sistema. */
    html = '<section><div class="sec-head"><h2>Todo el catálogo</h2>' +
      "<span>Programas con instalador para cada sistema.</span></div>" +
      '<div class="grid">' + groupedHtml(pool, 12) + "</div></section>";
  } else {
    CHIP_CATS.forEach(function (c) {
      if (state.cat !== "all" && state.cat !== c.id) return;
      var apps = pool.filter(function (a) { return a.cat === c.id; });
      if (!apps.length) return;
      html += "<section><div class=\"sec-head\"><h2>" + c.name + "</h2><span>" + c.hint +
        " · para " + osName(state.os) + "</span></div>" +
        '<div class="grid">' + apps.slice(0, 12).map(cardHtml).join("") + "</div></section>";
    });
    if (!html) html = '<section><div class="grid">' + emptyHtml(
      "Nada en esta categoría para " + osName(state.os),
      "Prueba con otra categoría o cambia de sistema arriba.") + "</div></section>";
  }
  $("homeSections").innerHTML = html;
  bindCards($("homeSections"));
}
function renderChips(el) {
  if (!el) return;
  var withAll = el.id === "catChips2";
  var html = withAll
    ? '<button class="chip' + (state.cat === "all" ? " on" : "") + '" data-cat="all">Todas</button>'
    : "";
  CHIP_CATS.forEach(function (c) {
    html += '<button class="chip' + (state.cat === c.id ? " on" : "") + '" data-cat="' + c.id + '">' + c.name + "</button>";
  });
  el.innerHTML = html;
  var btns = el.querySelectorAll("[data-cat]");
  for (var i = 0; i < btns.length; i++) {
    btns[i].addEventListener("click", function () {
      var cat = this.getAttribute("data-cat");
      state.cat = (!withAll && state.cat === cat) ? "all" : cat;
      renderChips($("catChips")); renderChips($("catChips2"));
      renderTrends(); renderHome(); renderExplore();
    });
  }
}
var EXPLORE_MODES = [
  { id: "seleccion", name: "Selección FoxStore" },
  { id: "recientes", name: "Recién actualizadas" },
  { id: "catalogo", name: "Catálogo completo" },
  { id: "descubrir", name: "Descubrir en GitHub" },
  { id: "indice", name: "Índice FoxStore" }
];
var EXPLORE_SOURCES = [
  { id: "todas", name: "Todas las fuentes" },
  { id: "fdroid", name: "Verificadas en F-Droid" },
  { id: "github", name: "Solo GitHub" }
];
function renderExplorePills() {
  var modes = $("exploreModes"), sources = $("exploreSources");
  if (modes) {
    modes.innerHTML = EXPLORE_MODES.map(function (m) {
      var label = m.id === "indice"
        ? m.name + " (" + Object.keys(registry).length + ")" : m.name;
      return '<button class="chip mode-chip' + (state.exploreMode === m.id ? " on" : "") +
        '" data-mode="' + m.id + '" aria-pressed="' + (state.exploreMode === m.id) + '">' + label + "</button>";
    }).join("");
    modes.querySelectorAll("[data-mode]").forEach(function (b) {
      b.addEventListener("click", function () {
        state.exploreMode = b.getAttribute("data-mode");
        renderExplore();
      });
    });
  }
  if (sources) {
    sources.innerHTML = EXPLORE_SOURCES.map(function (m) {
      return '<button class="chip source-chip' + (state.exploreSource === m.id ? " on" : "") +
        '" data-source="' + m.id + '" aria-pressed="' + (state.exploreSource === m.id) + '">' + m.name + "</button>";
    }).join("");
    sources.querySelectorAll("[data-source]").forEach(function (b) {
      b.addEventListener("click", function () {
        state.exploreSource = b.getAttribute("data-source");
        renderExplore();
      });
    });
  }
}
function renderExplore() {
  var cat = CHIP_CATS.filter(function (c) { return c.id === state.cat; })[0];
  $("exploreTitle").textContent = cat ? cat.name : "Explorar todo";
  $("exploreSub").textContent = cat ? cat.hint
    : "Todas las apps libres de FoxStore, sin anuncios ni rastreo";
  renderExplorePills();
  var recentSec = $("exploreRecentSection"), gridSec = $("exploreGridSection"),
      topicSec = $("exploreTopicSection");
  if (recentSec) recentSec.classList.toggle("hidden", state.exploreMode !== "recientes");
  if (gridSec) gridSec.classList.toggle("hidden",
    state.exploreMode === "recientes" || state.exploreMode === "descubrir");
  if (topicSec) topicSec.classList.toggle("hidden", state.exploreMode !== "descubrir");
  if (state.exploreMode === "recientes" || state.exploreMode === "descubrir") return;
  var apps = catalogPool().filter(function (a) {
    if (state.cat !== "all" && a.cat !== state.cat) return false;
    if (state.exploreMode === "indice" && a.seed) return false;
    if (state.exploreSource === "fdroid" && !a.pkg) return false;
    if (state.exploreSource === "github" && !a.repo) return false;
    return true;
  });
  if (state.exploreMode === "seleccion") {
    apps = apps.filter(function (a) { return a.seed || a.assets && a.assets.length; });
  }
  $("exploreGrid").innerHTML = apps.length
    ? sortApps(apps).slice(0, 60).map(cardHtml).join("")
    : emptyHtml("Sin resultados con ese filtro", "Prueba con otra categoría, fuente o sistema.");
  bindCards($("exploreGrid"));
}
var TOPICS = [
  { label: "Video y streaming", q: "video player" },
  { label: "Música", q: "music player" },
  { label: "Privacidad", q: "privacy" },
  { label: "Notas", q: "notes app" },
  { label: "Juegos", q: "game" },
  { label: "Descargadores", q: "downloader" },
  { label: "Fotos e imagen", q: "photo editor" },
  { label: "Desarrollo", q: "code editor" }
];
function renderTopics() {
  $("topicChips").innerHTML = TOPICS.map(function (t, i) {
    return '<button class="chip" data-topic="' + i + '">' + t.label + "</button>";
  }).join("");
  var btns = $("topicChips").querySelectorAll("[data-topic]");
  for (var i = 0; i < btns.length; i++) {
    btns[i].addEventListener("click", function () {
      var t = TOPICS[+this.getAttribute("data-topic")];
      var chips = $("topicChips").querySelectorAll(".chip");
      for (var j = 0; j < chips.length; j++) chips[j].classList.toggle("on", chips[j] === this);
      discoverInto($("topicGrid"), state.os, t.q + (state.os !== "all" ? " " + OS_TOPIC[state.os] : "") + " stars:>200");
    });
  }
}

/* ---------------- descubrimiento en vivo ---------------- */
function indexAppsForOs(os) {
  return Object.keys(registry).map(function (k) { return registry[k]; })
    .filter(function (a) { return !a.seed && fitsOs(a, os) && a.assets && a.assets.length; })
    .sort(function (a, b) { return (b.lastSeen || 0) - (a.lastSeen || 0); });
}
function discoverInto(grid, os, query, append) {
  var pageKey = query ? "q:" + query : os;
  var page = append ? (state.discoverPage[pageKey] || 0) + 1 : 0;
  state.discoverPage[pageKey] = page;
  if (!navigator.onLine) {
    var local = indexAppsForOs(os);
    grid.innerHTML = local.length ? groupedHtml(local.slice(0, 16), 8)
      : emptyHtml("Sin conexión",
        "El descubrimiento consulta GitHub en vivo. Mientras tanto, el catálogo guardado sigue disponible arriba.");
    bindCards(grid);
    return Promise.resolve();
  }
  if (!append) {
    /* primera pintura instantánea desde el índice propio */
    var cachedLocal = indexAppsForOs(os);
    grid.innerHTML = cachedLocal.length ? groupedHtml(cachedLocal.slice(0, 16), 8) : skeletonCards(8);
    bindCards(grid);
  }
  setBgBusy(true);
  setStatus("Consultando GitHub" + (os !== "all" ? " para " + osName(os) : "") +
    " (populares + nuevos + poco conocidos) y verificando instaladores…");
  return discoverGitHub(os, query, page).then(function (res) {
    var apps = res.apps.filter(function (a) {
      return !SEED.some(function (sd) { return sd.repo && a.repo && sd.repo.toLowerCase() === a.repo.toLowerCase(); });
    });
    return verifyList(apps, 18).then(function (v) {
      var withInstaller = apps.filter(function (a) { return fitsOs(a, os) && a.assets && a.assets.length; });
      var rest = apps.filter(function (a) { return withInstaller.indexOf(a) === -1; });
      var shown = withInstaller.concat(os === "all" ? rest.slice(0, 6) : rest.slice(0, 4));
      if (append) {
        var existing = {};
        grid.querySelectorAll("[data-app]").forEach(function (c) { existing[c.getAttribute("data-app")] = true; });
        shown = shown.filter(function (a) { return !existing[a.id]; });
        if (shown.length) grid.insertAdjacentHTML("beforeend", shown.map(cardHtml).join(""));
        else toast("No han salido programas nuevos en esta página; prueba otra vez o busca por nombre.");
      } else {
        grid.innerHTML = shown.length
          ? groupedHtml(shown, 12)
          : emptyHtml("Nada verificado por ahora",
              "GitHub no devolvió programas con instalador para este sistema en esta consulta. Prueba el buscador con palabras concretas.");
      }
      bindCards(grid);
      var moreBtn = $("discoverMoreBtn");
      if (moreBtn && grid.id === "discoverGrid") moreBtn.classList.remove("hidden");
      if (v.error && v.error.rateLimit) setStatus(rateLimitMessage(v.error), "offline");
      else onlineStatus((res.fromCache ? "Resultados de la caché de tu dispositivo. " : "Datos reales de GitHub. ") +
        withInstaller.length + " con instalador verificado" + (os !== "all" ? " para " + osName(os) : "") +
        " · página " + (page + 1) + " · índice propio: " +
        Object.keys(registry).length + " programas conocidos.");
      persistIndex();
      renderTrends();
    });
  }).catch(function (err) {
    if (!append && !grid.querySelector("[data-app]")) {
      grid.innerHTML = emptyHtml("No se pudo consultar GitHub",
        err.rateLimit ? rateLimitMessage(err) : "Revisa tu conexión y vuelve a intentarlo. El catálogo guardado sigue disponible.");
    }
    if (err.rateLimit) setStatus(rateLimitMessage(err), "offline");
    else toast("No se pudo completar el descubrimiento. " + friendlyError(err));
  }).then(function () { setBgBusy(false); });
}

/* ---------------- búsqueda ---------------- */
function localSearch(q) {
  var words = norm(q).split(/\s+/).filter(function (w) { return w.length > 2 && !STOP[w]; });
  var en = translateQuery(q).split(/\s+/).filter(Boolean);
  var all = words.concat(en);
  var found = Object.keys(registry).map(function (k) { return registry[k]; })
    .map(function (a) {
      var hay = norm(a.name + " " + (a.tag || "") + " " + (a.desc || "") + " " + (a.kw || "") +
        " " + (a.repo || "") + " " + (a.pkg || "") + " " + (a.topics || []).join(" "));
      var score = 0;
      if (norm(a.name).replace(/[^a-z0-9]/g, "") === norm(q).replace(/[^a-z0-9]/g, "")) score += 50;
      all.forEach(function (w) { if (hay.indexOf(w) > -1) score += norm(a.name).indexOf(w) > -1 ? 3 : 1; });
      return { a: a, score: score };
    })
    .filter(function (r) { return r.score > 0 && fitsOs(r.a, state.os); })
    .sort(function (x, y) { return y.score - x.score; })
    .map(function (r) { return r.a; });
  /* con orden por estrellas manda la relevancia; si no, el orden elegido */
  return state.sort === "stars" ? found : sortApps(found);
}
var searchSeq = 0;
function doSearch(raw) {
  var q = (raw || "").trim();
  if (!q) { showView(state.view === "search" ? "home" : state.view); return; }
  var seq = ++searchSeq;
  ["home", "explore", "favs", "updates", "security"].forEach(function (v) { var el = $("view-" + v); if (el) el.classList.add("hidden"); });
  $("view-search").classList.remove("hidden");
  window.scrollTo(0, 0);
  var osLabel = state.os === "all" ? "todos los sistemas" : osName(state.os);
  $("searchTitle").textContent = "Resultados para «" + q + "»";
  $("searchNoInstallerWrap").classList.add("hidden");
  $("searchActions").classList.remove("hidden");
  $("izzySearchBtn").classList.toggle("hidden",
    !(state.os === "android" || state.os === "harmonyos" || state.os === "all"));

  /* 1) resultados locales instantáneos (semilla + guardados) */
  var local = localSearch(q);
  $("searchGrid").innerHTML = local.length ? groupedHtml(local, 8) : skeletonCards(6);
  bindCards($("searchGrid"));
  var terms = translateQuery(q);
  $("searchSub").textContent = "Buscando para " + osLabel +
    " · orden: " + (SORTS.filter(function (s) { return s.id === state.sort; })[0] || {}).name +
    (terms && norm(terms) !== norm(q) ? " · en GitHub se busca como «" + terms + "»" : "") +
    (local.length ? " · " + local.length + " en el catálogo guardado, consultando GitHub…" : " · consultando GitHub…");

  if (!navigator.onLine) {
    $("searchSub").textContent = "Sin conexión: solo catálogo guardado para " + osLabel + ".";
    if (!local.length) $("searchGrid").innerHTML = emptyHtml("Nada guardado con ese nombre",
      "Sin internet solo puedo buscar en el catálogo de tu dispositivo. Conéctate para buscar en todo GitHub.");
    bindCards($("searchGrid"));
    return;
  }

  /* 2) GitHub en vivo + verificación de instaladores */
  state.searching = true;
  searchGitHub(q, state.os).then(function (res) {
    if (seq !== searchSeq) return null;
    var fresh = res.apps.filter(function (a) {
      return local.indexOf(a) === -1;
    });
    return verifyList(fresh, 16, function (done, total) {
      if (seq !== searchSeq) return;
      $("searchSub").textContent = "Verificando instaladores para " + osLabel + "… " + done + "/" + total;
    }).then(function (v) { return { res: res, fresh: fresh, verifyError: v.error }; });
  }).then(function (out) {
    if (!out || seq !== searchSeq) return;
    state.searching = false;
    var withInstaller = out.fresh.filter(function (a) {
      return a.assets && a.assets.length && fitsOs(a, state.os);
    });
    var without = out.fresh.filter(function (a) { return withInstaller.indexOf(a) === -1; });
    var main = local.concat(withInstaller);
    if (state.sort !== "stars") main = sortApps(main);
    $("searchGrid").innerHTML = main.length
      ? groupedHtml(main, 8)
      : emptyHtml("Nada con instalador para " + osLabel,
          "Prueba con otras palabras (p. ej. el nombre exacto del programa) o cambia de sistema arriba. Abajo ves lo que sí existe en GitHub.");
    bindCards($("searchGrid"));
    if (without.length) {
      $("searchNoInstallerWrap").classList.remove("hidden");
      $("searchNoInstallerGrid").innerHTML = sortApps(without).slice(0, 12).map(cardHtml).join("");
      bindCards($("searchNoInstallerGrid"));
    }
    var err = out.verifyError || out.res.error;
    if (err && err.rateLimit && !main.length) {
      $("searchSub").textContent = rateLimitMessage(err);
      setStatus(rateLimitMessage(err), "offline");
    } else {
      $("searchSub").textContent = main.length + (main.length === 1 ? " programa" : " programas") +
        " con instalador para " + osLabel +
        (out.res.fromCache ? " (caché de tu dispositivo)" : " (GitHub en vivo)") +
        (without.length ? " · " + without.length + " más sin instalador verificado abajo" : "") + ".";
      onlineStatus("Búsqueda completada para " + osLabel + ".");
    }
    persistCatalog();
    renderTrends();
  }).catch(function (err) {
    if (seq !== searchSeq) return;
    state.searching = false;
    if (!local.length) {
      $("searchGrid").innerHTML = emptyHtml("No se pudo buscar en GitHub",
        err.rateLimit ? rateLimitMessage(err) : "Revisa tu conexión y vuelve a intentarlo.");
    }
    $("searchSub").textContent = err.rateLimit ? rateLimitMessage(err)
      : "Mostrando solo el catálogo guardado.";
    if (err.rateLimit) setStatus(rateLimitMessage(err), "offline");
  });
}
function izzySearchInto(grid, raw) {
  var q = (raw || "").trim();
  if (!q) { toast("Escribe primero qué buscas y luego pulsa el botón de IzzyOnDroid."); return; }
  if (!navigator.onLine) { toast("Sin conexión: IzzyOnDroid necesita internet la primera vez."); return; }
  toast("Descargando el índice de IzzyOnDroid (solo la primera vez)…", 8000);
  searchIzzy(q).then(function (apps) {
    if (!apps.length) {
      toast("IzzyOnDroid no tiene nada parecido a «" + q + "».");
      return;
    }
    var existing = {};
    grid.querySelectorAll("[data-app]").forEach(function (c) { existing[c.getAttribute("data-app")] = true; });
    var fresh = apps.filter(function (a) { return !existing[a.id]; });
    if (grid.querySelector(".empty")) grid.innerHTML = "";
    grid.insertAdjacentHTML("beforeend", fresh.map(cardHtml).join(""));
    bindCards(grid);
    toast(fresh.length + " resultado(s) de IzzyOnDroid añadidos (APK verificado).");
    persistCatalog();
  }).catch(function () {
    toast("No se pudo descargar el índice de IzzyOnDroid. Revisa tu conexión.");
  });
}

/* ---------------- ficha del programa ---------------- */
function downloadRow(asset, isBest, app) {
  var meta = [asset.kind, asset.arch ? "arquitectura " + asset.arch : null,
    fmtSize(asset.size), asset.version ? "versión " + asset.version : null,
    asset.date ? fmtDate(asset.date) : null,
    asset.source || asset.repo].filter(Boolean).join(" · ");
  return '<div class="dl-row' + (isBest ? " best" : "") + '">' +
    '<div class="dl-info"><b>' + esc(asset.name) + '</b>' +
    '<span class="pill os dl-tag">' + esc(osName(asset.os)) + " · " + esc(asset.kind) +
    " · " + fmtSize(asset.size) + "</span><span>" + esc(meta) +
    (asset.sha256 ? " · SHA-256 publicado" : "") + (asset.sha512 ? " · SHA-512 publicado" : "") + "</span></div>" +
    '<span class="dl-actions"><a class="btn ' + (isBest ? "btn-primary" : "btn-soft") + ' btn-sm" href="' + esc(asset.url) +
    '" download rel="noopener noreferrer" data-dl-app="' + esc(app ? app.id : "") +
    '" data-dl-url="' + esc(asset.url) + '">Descargar ' + esc(asset.kind) + "</a>" +
    '<button class="btn btn-soft btn-sm" data-sec-app="' + esc(app ? app.id : "") +
    '" data-sec-url="' + esc(asset.url) + '" aria-label="Seguridad y huella de ' + esc(asset.name) +
    '">Huella</button></span></div>';
}
function downloadsHtml(app) {
  var order = OS_ORDER.slice();
  var assets = app.assets || [];
  if (!assets.length) {
    return '<div class="dl-none">Todavía no hay instaladores verificados para este programa' +
      (navigator.onLine ? ". Puede que su última versión sea solo código fuente; revisa su página oficial abajo."
                        : " y estás sin conexión: conéctate y vuelve a abrir la ficha para verificarlos.") +
      "</div>";
  }
  /* el sistema elegido primero; el resto también, cada uno en su grupo */
  var chosen = state.os;
  if (state.os !== "all") {
    order = [chosen].concat(order.filter(function (o) { return o !== chosen; }));
  }
  return order.map(function (os) {
    /* HarmonyOS comparte los .apk de Android: mismo archivo, grupo propio */
    var list = sortAssets(assetsForOs(assets, os), os);
    var title = os === "harmonyos" ? "HarmonyOS (.apk de Android compatible)" : osName(os);
    if (!list.length) {
      if (os !== chosen || state.os === "all") return "";
      return '<div class="dl-group"><h4>' + title + '</h4><div class="dl-none">' +
        (os === "ios"
          ? "Sin instalador directo: en iOS se instala desde la App Store o TestFlight. Busca el enlace oficial en «Fuente oficial»."
          : "La última versión no trae instalador para " + osName(os) + ". Abajo ves los formatos que sí existen.") +
        "</div></div>";
    }
    return '<div class="dl-group"><h4>' + title +
      (os === chosen && state.os !== "all" ? ' <span class="pill os">tu sistema</span>' : "") +
      ' <span class="pill src">' + list.length +
      (list.length === 1 ? " instalador" : " instaladores") + "</span>" +
      "</h4><div class=\"dl-list\">" +
      list.map(function (a, i) { return downloadRow(a, os === chosen && i === 0, app); }).join("") +
      "</div></div>";
  }).join("");
}
function openDetail(id, keepScroll) {
  var app = registry[id];
  if (!app) {
    if (favs[id]) app = registerApp(favs[id]);
    else return;
  }
  state.detailId = id;
  recordHistory("views", app);
  renderDetail(app, !app.verifiedAt && navigator.onLine);
  $("sheet").classList.add("open");
  if (!keepScroll) {
    $("sheet").scrollTop = 0;
    var backBtn = $("backBtn");
    if (backBtn) backBtn.focus({ preventScroll: true });
  }
  document.body.style.overflow = "hidden";
  $("installBar").classList.add("show");
  refreshInstallBar(app);
  if (navigator.onLine) {
    enrichApp(app, { info: true }).then(function () {
      if (state.detailId !== id) return;
      renderDetail(app, false, true);
      refreshInstallBar(app);
      onlineStatus("Catálogo guardado listo.");
    }).catch(function (err) {
      if (state.detailId !== id) return;
      renderDetail(app, false, true);
      refreshInstallBar(app);
      if (err.rateLimit) toast(rateLimitMessage(err), 9000);
    });
  }
}
function renderDetail(app, loading, keepScroll) {
  var scroll = keepScroll ? $("sheet").scrollTop : 0;
  var t = trustOf(app);
  var icon = iconHtml(app, true);
  var links = "";
  if (app.repo) links += '<a class="perm" target="_blank" rel="noopener noreferrer" href="https://github.com/' + esc(app.repo) + '">GitHub: ' + esc(app.repo) + " ↗</a>";
  (app.repos || []).forEach(function (r) {
    links += '<a class="perm" target="_blank" rel="noopener noreferrer" href="https://github.com/' + esc(r) + '">GitHub: ' + esc(r) + " ↗</a>";
  });
  if (app.pkg) links += '<a class="perm" target="_blank" rel="noopener noreferrer" href="https://f-droid.org/packages/' + esc(app.pkg) + '/">F-Droid ↗</a>';
  if (app.pkg) links += '<a class="perm" target="_blank" rel="noopener noreferrer" href="https://apt.izzysoft.de/fdroid/index/apk/' + esc(app.pkg) + '">IzzyOnDroid ↗</a>';
  if (safeUrl(app.homepage)) links += '<a class="perm" target="_blank" rel="noopener noreferrer" href="' + esc(app.homepage) + '">Web oficial ↗</a>';
  var topics = (app.topics || []).slice(0, 10).map(function (x) {
    return '<span class="perm">' + esc(x) + "</span>";
  }).join("");
  var isFavDetail = !!favs[app.id];
  $("sheetIn").innerHTML =
    '<div class="detail-topbar">' +
    '<button class="back" id="backBtn" aria-label="Volver"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m14.5 5.5-6 6.5 6 6.5"/></svg></button>' +
    '<span class="detail-top-name">' + esc(app.name) + "</span>" +
    '<button class="detail-top-btn' + (isFavDetail ? " on" : "") + '" data-fav-detail="' + esc(app.id) +
      '" aria-label="' + (isFavDetail ? "Quitar de favoritos" : "Guardar en favoritos") + '">' + heartSvg + "</button>" +
    '<button class="detail-top-btn" data-share-app="' + esc(app.id) + '" aria-label="Compartir ' + esc(app.name) + '">' +
      '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.6"/><circle cx="17.5" cy="5.5" r="2.6"/><circle cx="17.5" cy="18.5" r="2.6"/><path d="m8.4 10.8 6.7-4M8.4 13.2l6.7 4"/></svg></button></div>' +
    '<div class="detail-hero"><div class="detail-head">' + icon +
    "<div><h2>" + esc(app.name) + '</h2><p class="tagline" id="detailTagline" data-original="' +
    esc(app.tag || "") + '">' + esc(app.tag || "") + "</p>" +
    '<div class="detail-meta">' + osPills(app) +
    (app.stars != null ? '<span class="pill src">' + starSvg + " " + fmtStars(app.stars) + "</span>" : "") +
    '<span class="pill src">' + esc(sourceLabel(app)) + "</span>" + trustPill(app) +
    "</div></div></div></div>" +
    '<div class="trust ' + t.level + '"><span class="t-ic">' + shieldSvg + "</span><div>" +
    "<h4>" + esc(t.label) + "</h4><p>" + esc(t.text) +
    " Es una orientación, no un antivirus: descarga siempre desde los enlaces oficiales de esta ficha.</p></div></div>" +
    '<div class="detail-actions">' +
    '<button class="btn btn-soft btn-sm" data-follow-app="' + esc(app.id) + '">' +
    (isTracked(app.id) ? "Vigilando actualizaciones" : "Vigilar actualizaciones") + "</button></div>" +
    (app.pqcSignatures && app.pqcSignatures.length
      ? '<div class="trust warn"><span class="t-ic">' + shieldSvg + '</span><div><h4>Firma post-cuántica detectada (' +
        esc(app.pqcSignatures.map(function (x) { return x.algorithm; }).join(", ")) + ')</h4><p>' +
        "Su última versión publica una firma híbrida preparada para la era cuántica. FoxStore la detecta y te la muestra, " +
        "pero todavía no la verifica criptográficamente: no te fíes solo de este aviso.</p></div></div>" : "") +
    screenshotsHtml(app) +
    '<div class="detail-sec"><h3>Qué hace, en sencillo</h3><p id="detailDesc" data-original="' +
    esc(app.desc || app.tag || "Sin descripción en su repositorio.") + '">' +
    esc(app.desc || app.tag || "Sin descripción en su repositorio.") + "</p>" +
    (detectLangHeuristic((app.desc || "") + " " + (app.tag || "")) !== "es"
      ? '<div class="translate-row"><button class="btn btn-soft btn-sm" data-translate-detail ' +
        'data-showing="original">Traducir al español</button>' +
        '<span class="translate-note" id="translateNote"></span></div>'
      : "") + "</div>" +
    '<div class="detail-sec"><h3>Descargar para tu sistema</h3>' +
    (loading ? '<div class="dl-none">Verificando instaladores en la fuente oficial…</div>' : downloadsHtml(app)) +
    '<p style="margin-top:14px;font-size:.9rem">Al descargar, se baja el <b>instalador oficial</b> y ' +
    "<b>tu sistema te pedirá confirmación</b> al abrirlo. Una web no puede instalar en silencio: " +
    "si algo se instalara sin preguntarte, desconfía.</p></div>" +
    '<div class="detail-sec"><h3>Datos reales</h3><div class="info-grid">' +
    '<div class="info-cell"><small>Versión</small><b>' + esc(app.version || (loading ? "Cargando…" : "—")) + "</b></div>" +
    '<div class="info-cell"><small>Última versión</small><b>' + esc(app.releaseDate ? fmtDate(app.releaseDate) : "—") + "</b></div>" +
    '<div class="info-cell"><small>Estrellas en GitHub</small><b>' + (app.stars != null ? fmtStars(app.stars) : "Sin datos de GitHub") + "</b></div>" +
    '<div class="info-cell"><small>Forks en GitHub</small><b>' + (app.forks != null ? fmtStars(app.forks) : "Sin datos de GitHub") + "</b></div>" +
    '<div class="info-cell"><small>Descargas (última versión)</small><b>' +
      (app.downloadsLatest != null ? fmtStars(app.downloadsLatest)
        : (app.repo ? "Consultando…" : "La fuente no publica descargas")) + "</b></div>" +
    '<div class="info-cell"><small>Descargas totales</small><b>' +
      (app.downloadsTotal != null ? fmtStars(app.downloadsTotal)
        : (app.repo ? "Consultando…" : "F-Droid no publica descargas")) + "</b></div>" +
    '<div class="info-cell"><small>Categoría</small><b>' + esc(catName(app.cat)) + "</b></div>" +
    '<div class="info-cell"><small>Licencia</small><b>' + esc(app.license || "Código abierto") + "</b></div>" +
    '<div class="info-cell"><small>Lenguaje</small><b>' + esc(app.language || "—") + "</b></div>" +
    '<div class="info-cell"><small>Precio</small><b>Gratis</b></div>' +
    '<div class="info-cell"><small>Origen</small><b>' + esc(sourceLabel(app)) + "</b></div>" +
    "</div></div>" +
    (topics ? '<div class="detail-sec"><h3>Temas</h3><div class="perms">' + topics + "</div></div>" : "") +
    (app.notes ? '<div class="detail-sec"><h3>Novedades de la última versión</h3>' +
      '<p class="long-desc" data-notes-for="' + esc(app.id) + '">' +
      esc(app.notes.slice(0, 1500)) + "</p>" +
      (detectLangHeuristic(app.notes) !== "es"
        ? '<div class="translate-row"><button class="btn btn-soft btn-sm" data-translate-notes="' +
          esc(app.id) + '">Traducir notas al español</button>' +
          '<span class="translate-note" data-notes-note="' + esc(app.id) + '"></span></div>'
        : "") + "</div>" : "") +
    '<div class="detail-sec"><h3>Fuente oficial</h3><div class="perms">' + links + "</div></div>";
  $("backBtn").addEventListener("click", closeDetail);
  var favDetailBtn = $("sheetIn").querySelector("[data-fav-detail]");
  if (favDetailBtn) favDetailBtn.addEventListener("click", function () {
    toggleFav(app.id);
    renderDetail(registry[app.id] || app, false, true);
  });
  if (keepScroll) $("sheet").scrollTop = scroll;
  queueIconsIn($("sheetIn"));
  if (uiState.autoTranslate) {
    var trBtn = $("sheetIn").querySelector("[data-translate-detail]");
    if (trBtn && trBtn.getAttribute("data-showing") === "original") toggleDetailTranslation(trBtn);
  }
}
function refreshInstallBar(app) {
  if (!app) return;
  var isFav = !!favs[app.id];
  var best = state.os !== "all" ? bestAsset(app.assets, state.os) : null;
  var main;
  if (state.os === "all") {
    main = '<button class="btn btn-primary" id="mainDlBtn">Elige tu sistema arriba para descargar</button>';
    $("installNote").textContent = "O baja en la ficha y elige el formato que necesites: Windows, macOS, Linux, Android…";
  } else if (best) {
    main = '<a class="btn btn-primary" href="' + esc(best.url) + '" download rel="noopener noreferrer" data-dl-app="' +
      esc(app.id) + '" data-dl-url="' + esc(best.url) + '">Descargar instalador para ' +
      esc(osName(state.os)) + " (" + esc(best.kind) + (best.size ? " · " + fmtSize(best.size) : "") + ")</a>";
    $("installNote").textContent = "Se descarga el instalador oficial desde " + (best.source || best.repo || "la fuente oficial") +
      ". Al abrirlo, " + osName(state.os) + " te pedirá confirmación para instalar.";
  } else if (safeUrl(app.externalUrl)) {
    main = '<a class="btn btn-primary" href="' + esc(safeUrl(app.externalUrl)) +
      '" target="_blank" rel="noopener noreferrer">Descargar desde la web oficial</a>';
    $("installNote").textContent = app.name + " no se distribuye por GitHub: la descarga oficial es desde su web. " +
      "FoxStore no puede verificar su huella ni vigilar sus versiones automáticamente.";
  } else if (state.os === "ios") {
    var href = safeUrl(app.homepage) || (app.repo ? "https://github.com/" + app.repo : "#");
    main = '<a class="btn btn-primary" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">Ver cómo instalarlo en iOS ↗</a>';
    $("installNote").textContent = "En iOS la instalación pasa por la App Store o TestFlight: Apple no permite instaladores directos en general.";
  } else {
    var seedForOs = app.seed && ((app.os || []).indexOf(state.os) > -1 ||
      (state.os === "harmonyos" && (app.os || []).indexOf("android") > -1));
    main = '<button class="btn btn-primary" id="mainDlBtn">' +
      (app.verifiedAt && !seedForOs
        ? "Sin instalador para " + esc(osName(state.os)) + " en la última versión"
        : "Verificando instaladores…") +
      "</button>";
    $("installNote").textContent = app.verifiedAt && !seedForOs
      ? "Mira en la ficha los formatos que sí existen, o cambia de sistema arriba."
      : "Un momento: comprobando la última versión en la fuente oficial.";
  }
  $("installIn").innerHTML = main;
  var mainBtn = $("mainDlBtn");
  if (mainBtn) {
    mainBtn.addEventListener("click", function () {
      if (state.os === "all") {
        toast("Elige primero tu sistema en la barra superior (Windows, macOS, Linux, Android…).");
        window.scrollTo(0, 0);
      } else {
        toast("Esta versión no trae instalador para " + osName(state.os) +
          ". En la ficha ves todos los formatos disponibles.");
      }
    });
  }
}
function closeDetail() {
  state.detailId = null;
  $("sheet").classList.remove("open");
  $("installBar").classList.remove("show");
  document.body.style.overflow = "";
}
document.addEventListener("keydown", function (e) {
  if (e.key === "Escape") {
    if (state.detailId) closeDetail();
    $("howModal").classList.add("hidden");
  }
});

/* ---------------- ordenación (buscar / explorar) ---------------- */
function renderSortControls() {
  ["sortSelect", "sortSelectExplore"].forEach(function (id) {
    var el = $(id);
    if (!el) return;
    el.innerHTML = SORTS.map(function (s) {
      return '<option value="' + s.id + '"' + (state.sort === s.id ? " selected" : "") +
        ">" + s.name + "</option>";
    }).join("");
    el.value = state.sort;
  });
  var lbl = $("sortOsLabel");
  if (lbl) lbl.textContent = state.os === "all"
    ? "Plataforma: Todos (resultados separados por sistema)"
    : "Plataforma: " + osName(state.os) + " (cámbiala en la barra superior)";
}
function setSort(sort) {
  state.sort = sort;
  saveJSON(LS.sort, sort);
  renderSortControls();
  renderTrends(); renderHome(); renderExplore(); renderFavs();
  $("discoverGrid").innerHTML = "";
  var q = $("searchInput").value.trim();
  if (q && !$("view-search").classList.contains("hidden")) doSearch(q);
}
["sortSelect", "sortSelectExplore"].forEach(function (id) {
  var el = $(id);
  if (el) el.addEventListener("change", function () { setSort(this.value); });
});

/* ---------------- navegación y eventos ---------------- */
function showView(view) {
  state.view = view;
  ["home", "explore", "favs", "updates", "security"].forEach(function (v) {
    var el = $("view-" + v);
    if (el) el.classList.toggle("hidden", v !== view);
  });
  $("view-search").classList.add("hidden");
  document.querySelectorAll("[data-view]").forEach(function (b) {
    var on = b.getAttribute("data-view") === view;
    b.classList.toggle("active", on);
    if (b.closest("nav")) b.setAttribute("aria-current", on ? "page" : "false");
  });
  if (view === "favs") renderFavs();
  if (view === "explore") renderExplore();
  if (view === "updates") renderUpdates();
  if (view === "security") renderSecurity();
  if (view === "home") maybeShowCommunityCover();
  saveUiState();
  window.scrollTo(0, 0);
}
document.querySelectorAll("[data-view]").forEach(function (b) {
  b.addEventListener("click", function () {
    $("searchInput").value = "";
    $("searchBox").classList.remove("has-text");
    showView(b.getAttribute("data-view"));
  });
});

var searchTimer = null;
$("searchInput").addEventListener("input", function () {
  var q = this.value;
  $("searchBox").classList.toggle("has-text", !!q);
  if (searchTimer) clearTimeout(searchTimer);
  if (!q.trim()) { doSearch(""); return; }
  /* espera a que dejes de escribir para no gastar el límite de GitHub */
  searchTimer = setTimeout(function () { doSearch(q); }, 650);
});
$("searchInput").addEventListener("keydown", function (e) {
  if (e.key === "Enter") {
    if (searchTimer) clearTimeout(searchTimer);
    doSearch(this.value);
  }
});
$("clearSearch").addEventListener("click", function () {
  $("searchInput").value = "";
  $("searchBox").classList.remove("has-text");
  doSearch("");
  $("searchInput").focus();
});

$("discoverBtn").addEventListener("click", function () {
  discoverInto($("discoverGrid"), state.os);
});
$("heroDiscover").addEventListener("click", function () {
  showView("home");
  discoverInto($("discoverGrid"), state.os).then(function () {
    $("discoverSection").scrollIntoView({ behavior: "smooth" });
  });
});
$("izzyBtn").addEventListener("click", function () {
  var q = $("searchInput").value.trim() || "video";
  izzySearchInto($("discoverGrid"), q);
});
$("izzySearchBtn").addEventListener("click", function () {
  izzySearchInto($("searchGrid"), $("searchInput").value);
});
$("refreshBtn").addEventListener("click", function () {
  /* limpia la caché de consultas (no los favoritos) y recarga la vista */
  cacheStore = {};
  saveJSON(LS.cache, cacheStore);
  onlineStatus("Caché limpiada: las próximas consultas irán a GitHub en vivo.");
  toast("Datos guardados borrados. Busca o descubre para consultar GitHub en vivo.");
  renderHome(); renderExplore();
});
$("heroHow").addEventListener("click", function () {
  $("howModal").classList.remove("hidden");
});
$("howClose").addEventListener("click", function () {
  $("howModal").classList.add("hidden");
});
$("howModal").addEventListener("click", function (e) {
  if (e.target === this) this.classList.add("hidden");
});

/* ---------------- PWA: instalar + service worker ---------------- */
var deferredInstall = null;
window.addEventListener("beforeinstallprompt", function (e) {
  e.preventDefault();
  deferredInstall = e;
  $("installPwaBtn").classList.remove("hidden");
});
$("installPwaBtn").addEventListener("click", function () {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  deferredInstall.userChoice.then(function (choice) {
    if (choice.outcome === "accepted") {
      $("installPwaBtn").classList.add("hidden");
      toast("FoxStore instalada. La tienes en tu pantalla de inicio / escritorio");
    }
    deferredInstall = null;
  });
});
window.addEventListener("appinstalled", function () {
  $("installPwaBtn").classList.add("hidden");
});
/* ---------------- auto-actualización de la PWA ----------------
   - version.json (sin caché) dice la última versión publicada.
   - El service worker nuevo se instala con skipWaiting + clients.claim
     y caché versionada; al tomar el control avisa aquí.
   - Aviso discreto «Nueva versión lista»: recarga suave al aceptar, o
     automática solo si no hay interacción en curso (sin ficha abierta,
     sin búsqueda en marcha, sin escribir y 12 s sin tocar nada).
   - Sin bucles: se recuerda en sessionStorage para qué versión ya se
     recargó; si tras recargar siguiera sin coincidir, solo queda el
     aviso manual. La primera instalación nunca recarga. */
var updateInfo = { version: null, dismissed: false, reloading: false, timer: null };
var lastInteract = Date.now();
["pointerdown", "keydown", "touchstart", "wheel"].forEach(function (ev) {
  window.addEventListener(ev, function () { lastInteract = Date.now(); }, { passive: true });
});
function updateBusy() {
  if (state.detailId || state.searching) return true;
  if (!$("howModal").classList.contains("hidden")) return true;
  var input = $("searchInput");
  if (document.activeElement === input && input.value.trim()) return true;
  return false;
}
function reloadForUpdate() {
  if (updateInfo.reloading) return;
  var target = updateInfo.version || "nueva";
  try {
    if (sessionStorage.getItem("novastore-reloaded-for") === target &&
        target !== "nueva") {
      /* ya recargamos por esta versión y sigue sin coincidir: no insistir */
      updateInfo.dismissed = true;
      return;
    }
    sessionStorage.setItem("novastore-reloaded-for", target);
  } catch (e) { /* sin sessionStorage: el aviso manual sigue disponible */ }
  updateInfo.reloading = true;
  window.location.reload();
}
function showUpdateBanner() {
  var bar = $("updateBanner");
  if (!bar || isTauriApp()) return;
  $("updateBannerText").textContent = "Nueva versión lista" +
    (updateInfo.version ? " (v" + updateInfo.version + ")" : "") + ".";
  bar.classList.remove("hidden");
  /* discreto: si nadie lo toca en 20 s, se cierra solo y la versión
     nueva se aplica la próxima vez que se abra FoxStore */
  if (updateInfo.hideTimer) clearTimeout(updateInfo.hideTimer);
  updateInfo.hideTimer = setTimeout(function () {
    updateInfo.dismissed = true;
    bar.classList.add("hidden");
  }, 20000);
}
function onUpdateAvailable(version) {
  if (isTauriApp()) return; /* escritorio: nada de banner PWA */
  if (version && compareVersions(version, APP_VERSION) <= 0) return;
  if (version) updateInfo.version = version;
  if (updateInfo.dismissed || updateInfo.reloading) return;
  showUpdateBanner();
  if (updateInfo.timer) return;
  updateInfo.timer = setInterval(function () {
    if (updateInfo.dismissed || updateInfo.reloading) {
      clearInterval(updateInfo.timer); updateInfo.timer = null; return;
    }
    if (!updateBusy() && Date.now() - lastInteract > 12000) {
      clearInterval(updateInfo.timer); updateInfo.timer = null;
      reloadForUpdate();
    }
  }, 4000);
}
$("updateNowBtn").addEventListener("click", function () {
  /* si hubiera un SW esperando, que tome el control antes de recargar */
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.getRegistration().then(function (reg) {
      if (reg && reg.waiting) reg.waiting.postMessage({ type: "SKIP_WAITING" });
    }).catch(function () {}).then(function () {
      setTimeout(reloadForUpdate, 350);
    });
  } else reloadForUpdate();
});
$("updateLaterBtn").addEventListener("click", function () {
  updateInfo.dismissed = true;
  $("updateBanner").classList.add("hidden");
  toast("Vale: la nueva versión se aplicará la próxima vez que abras FoxStore.");
});
var lastVersionCheck = 0;
function checkVersion(reg) {
  if (!navigator.onLine) return;
  var now = Date.now();
  if (now - lastVersionCheck < 60000) return;
  lastVersionCheck = now;
  fetch("./version.json?ts=" + now, { cache: "no-store" })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (d) {
      if (d && d.version && compareVersions(d.version, APP_VERSION) > 0) {
        onUpdateAvailable(d.version);
        if (reg) reg.update().catch(function () {});
      }
    }).catch(function () { /* sin version.json accesible: se sigue igual */ });
}
if (!isTauriApp() && "serviceWorker" in navigator) {
  var hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", function () {
    /* primera instalación (claim inicial): no es una actualización */
    if (!hadController) { hadController = true; return; }
    onUpdateAvailable(updateInfo.version);
  });
  navigator.serviceWorker.addEventListener("message", function (e) {
    if (e.data && e.data.type === "NS_OPEN_UPDATES") { showView("updates"); return; }
    if (e.data && e.data.type === "NS_IGNORE_VERSIONS") {
      var prefs = smartPrefs();
      (e.data.keys || []).forEach(function (k) { prefs.ignored[k] = Date.now(); });
      saveSmartPrefs(prefs);
      Object.keys(tracked).forEach(function (id) {
        var t = tracked[id];
        if (smartIsIgnored(t.name, t.latestVersion)) t.updateAvailable = false;
      });
      saveTracked();
      renderUpdates();
      toast("Versión ignorada: no te avisaremos de ella otra vez.");
      return;
    }
    if (e.data && e.data.type === "NS_SW_ACTIVATED" && hadController &&
        e.data.version && compareVersions(e.data.version, APP_VERSION) > 0) {
      onUpdateAvailable(e.data.version);
    }
  });
  window.addEventListener("load", function () {
    navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" })
      .then(function (reg) {
        reg.addEventListener("updatefound", function () {
          var nw = reg.installing;
          if (!nw) return;
          nw.addEventListener("statechange", function () {
            if (nw.state === "installed" && hadController) {
              onUpdateAvailable(updateInfo.version);
            }
          });
        });
        checkVersion(reg);
        /* comprobación periódica y al volver a la app / recuperar red */
        setInterval(function () {
          reg.update().catch(function () {});
          checkVersion(reg);
        }, 30 * 60 * 1000);
        document.addEventListener("visibilitychange", function () {
          if (document.visibilityState === "visible") {
            reg.update().catch(function () {});
            checkVersion(reg);
          }
        });
        window.addEventListener("online", function () { checkVersion(reg); });
      }).catch(function () {
        /* sin SW la tienda funciona igual, solo sin modo offline completo */
        checkVersion(null);
      });
  });
} else if (!isTauriApp()) {
  window.addEventListener("load", function () { checkVersion(null); });
}


/* =====================================================================
   FoxStore v4.2 — iconos reales, traductor, historial, tema,
   arquitectura, fondo. (Módulo A)
   ===================================================================== */

/* ---------------- estado de interfaz persistente ---------------- */
var uiState = loadJSON(LS.ui, {});
if (typeof uiState.autoTranslate !== "boolean") uiState.autoTranslate = false;
if (typeof uiState.notifyRecent !== "boolean") uiState.notifyRecent = false;
if (typeof uiState.dataSaver !== "boolean") uiState.dataSaver = false;
function saveUiState() {
  uiState.view = state.view;
  uiState.cat = state.cat;
  saveJSON(LS.ui, uiState);
}
function friendlyError(err) {
  if (!err) return "Error desconocido. Reinténtalo en un momento.";
  if (err.rateLimit) return rateLimitMessage(err);
  if (err.timeout) return "La conexión tardó demasiado. Revisa tu red y pulsa Reintentar.";
  if (!navigator.onLine) return "Estás sin conexión. Conéctate y pulsa Reintentar; lo guardado sigue disponible.";
  if (err.name === "TypeError") return "El servidor no permitió la descarga directa desde el navegador (CORS) o la red falló. Usa «Descarga directa», que siempre funciona.";
  return "Algo falló (" + (err.message || err) + "). Pulsa Reintentar o usa la descarga directa.";
}
function setBgBusy(on) {
  state.bgBusy = !!on;
  var el = $("bgIndicator");
  if (el) {
    el.classList.toggle("hidden", !on);
    el.setAttribute("aria-hidden", on ? "false" : "true");
  }
}

/* ---------------- tema claro/oscuro y tamaño de texto ---------------- */
function applyTheme() {
  document.documentElement.setAttribute("data-theme", "dark");
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", "#0a0913");
}
function applyTextSize(pct) {
  pct = [100, 112, 125].indexOf(+pct) > -1 ? +pct : 100;
  document.documentElement.style.fontSize = pct + "%";
  document.querySelectorAll("[data-textsize]").forEach(function (b) {
    b.classList.toggle("on", +b.getAttribute("data-textsize") === pct);
    b.setAttribute("aria-pressed", +b.getAttribute("data-textsize") === pct ? "true" : "false");
  });
}

/* ---------------- arquitectura fina + selector manual ---------------- */
function refineArch() {
  try {
    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      navigator.userAgentData.getHighEntropyValues(["architecture", "bitness"]).then(function (v) {
        var a = (v.architecture || "").toLowerCase(), b = String(v.bitness || "");
        if (a === "arm" && b === "64") deviceArch = "arm64";
        else if (a === "arm") deviceArch = "arm";
        else if ((a === "x86" || a === "x64") && b === "64") deviceArch = "x64";
        else if (a === "x86") deviceArch = "x86";
        syncArchSelector();
        if (state.detailId && registry[state.detailId]) refreshInstallBar(registry[state.detailId]);
      }).catch(function () {});
    }
  } catch (e) { /* sin userAgentData: queda la detección por user-agent */ }
}
function syncArchSelector() {
  document.querySelectorAll(".arch-select").forEach(function (sel) {
    sel.value = state.archSel || "auto";
  });
  var lbl = $("archDetected");
  if (lbl) lbl.textContent = deviceArch
    ? "detectada: " + deviceArch
    : "no expuesta por el navegador";
}

/* ---------------- historial de descargas y vistos ---------------- */
var historyStore = loadJSON(LS.history, { downloads: [], views: [], notified: {} });
if (!historyStore.downloads) historyStore.downloads = [];
if (!historyStore.views) historyStore.views = [];
if (!historyStore.notified) historyStore.notified = {};
var historyTimer = null;
function saveHistory() {
  if (historyTimer) return;
  historyTimer = setTimeout(function () {
    historyTimer = null;
    historyStore.downloads = historyStore.downloads.slice(0, 80);
    historyStore.views = historyStore.views.slice(0, 80);
    saveJSON(LS.history, historyStore);
  }, 300);
}
function recordHistory(kind, app, extra) {
  if (!app || !app.id) return;
  var list = historyStore[kind];
  if (!list) return;
  if (kind === "views" && list.length && list[0].id === app.id &&
      Date.now() - list[0].at < 3600000) return; /* no repetir la misma ficha */
  list.unshift({ id: app.id, name: app.name, repo: app.repo || null, pkg: app.pkg || null,
    at: Date.now(), version: (extra && extra.version) || app.version || null,
    os: (extra && extra.os) || null, kind: (extra && extra.kind) || null });
  saveHistory();
}

/* ---------------- compartir ---------------- */
function shareApp(app) {
  if (!app) return;
  var url = app.repo ? "https://github.com/" + app.repo : (safeUrl(app.homepage) || location.href);
  var text = app.name + " — " + (app.tag || "Programa libre") + " (vía FoxStore)";
  if (navigator.share) {
    navigator.share({ title: app.name, text: text, url: url }).catch(function () {});
    return;
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text + " " + url).then(function () {
      toast("Enlace copiado para compartir: " + url);
    }).catch(function () { toast("Enlace para compartir: " + url, 9000); });
  } else {
    toast("Enlace para compartir: " + url, 9000);
  }
}

/* =====================================================================
   ICONOS REALES — causa raíz v4.1: la semilla no traía icono y lo
   descubierto usaba el avatar del creador; al quitar el avatar todo
   caía a la letra. Cadena v4.2 (con <img>, que no necesita CORS;
   onerror avanza; referrerpolicy=no-referrer contra hotlink):
   1 icono del catálogo/semilla verificado
   2 F-Droid / IzzyOnDroid por paquete
   3 fastlane y rutas Android del repo
   4 raíz/assets/.github/docs/public/build/icons/resources del repo
      (raw.githubusercontent.com/<repo>/HEAD/…, rama por defecto)
   5 icono en el README (blob→raw, relativo→raw, release asset)
   6 asset de icono en la release
   7 favicon de la web oficial (svg/png/ico/apple-touch + DuckDuckGo)
   8 social preview de GitHub (opengraph.githubassets.com)
   9 letra (rarísima: solo si todo lo anterior falla)
   Nunca el avatar del creador. Resuelto y fallos se cachean
   (fallos solo 24 h: nada de caché negativa envenenada) y el icono
   resuelto se persiste en el índice propio. SVG/ICO se aceptan tal
   cual: el navegador los muestra.
   ===================================================================== */
var iconStore = loadJSON(LS.icons, { resolved: {}, failed: {} });
if (!iconStore.resolved) iconStore.resolved = {};
if (!iconStore.failed) iconStore.failed = {};
/* v4.3: invalidar zorros guardados por error como icono ajeno. */
Object.keys(iconStore.resolved).forEach(function (k) {
  if (isFoxStoreOwnIconUrl(iconStore.resolved[k])) delete iconStore.resolved[k];
});
var ICON_FAIL_TTL = 2 * 3600e3;
var iconSaveTimer = null;
function saveIcons() {
  if (iconSaveTimer) return;
  iconSaveTimer = setTimeout(function () {
    iconSaveTimer = null;
    var failed = {}, now = Date.now();
    Object.keys(iconStore.failed).forEach(function (u) {
      if (now - iconStore.failed[u] < ICON_FAIL_TTL) failed[u] = iconStore.failed[u];
    });
    iconStore.failed = failed;
    var resolvedKeys = Object.keys(iconStore.resolved);
    if (resolvedKeys.length > 800) {
      resolvedKeys.slice(0, resolvedKeys.length - 800).forEach(function (k) {
        delete iconStore.resolved[k];
      });
    }
    saveJSON(LS.icons, iconStore);
  }, 400);
}
function resolvedIcon(app) {
  var r = iconStore.resolved[app.id];
  if (r && safeUrl(r) && !isAvatarUrl(r) &&
      !(isFoxStoreOwnIconUrl(r) && !isFoxStoreItself(app))) return r;
  if (app.icon && safeUrl(app.icon) && !isAvatarUrl(app.icon) &&
      !(isFoxStoreOwnIconUrl(app.icon) && !isFoxStoreItself(app))) return app.icon;
  return null;
}
var ICON_REPO_PATHS = [
  "fastlane/metadata/android/en-US/images/icon.png",
  "fastlane/metadata/android/es-ES/images/icon.png",
  "app/src/main/ic_launcher-playstore.png",
  "app/src/main/res/mipmap-xxxhdpi/ic_launcher.png",
  "app/src/main/res/mipmap-xxhdpi/ic_launcher_round.png",
  "icon.png", "logo.png", "app-icon.png", "icon.svg", "logo.svg",
  "assets/icon.png", "assets/logo.png", "assets/icon.svg", "assets/logo.svg",
  "assets/img/icon.png", "assets/img/logo.png", "assets/images/icon.png",
  ".github/icon.png", ".github/logo.png", ".github/assets/icon.png", ".github/assets/logo.png",
  "docs/icon.png", "docs/logo.png", "docs/assets/icon.png", "docs/images/icon.png",
  "public/icon.png", "public/logo.png", "public/favicon.png",
  "build/icons/512x512.png", "build/icons/256x256.png", "build/icon.png",
  "resources/icon.png", "resources/logo.png", "src/assets/icon.png", "src/assets/logo.png",
  "static/icon.png", "images/icon.png", "images/logo.png", "img/icon.png", "img/logo.png",
  "data/icons/icon.svg", "icons/icon.png", "icon/icon.png", "favicon.png", "favicon.ico",
  "electron/icon.png", "packaging/icon.png", "installer/icon.png", "website/static/img/logo.png",
  "frontend/public/icon.png", "frontend/public/logo.png", "src-tauri/icons/128x128.png",
  "src-tauri/icons/icon.png", "snap/gui/icon.png", "artwork/icon.png", "branding/icon.png",
  "app-icon.svg", "assets/app-icon.png", ".github/assets/logo.svg"
];
function iconCandidates(app) {
  var out = [], seen = {};
  function push(u) {
    u = safeUrl(u);
    if (!u || seen[u] || isAvatarUrl(u) || (isFoxStoreOwnIconUrl(u) && !isFoxStoreItself(app))) return;
    var failedAt = iconStore.failed[u];
    if (failedAt && Date.now() - failedAt < ICON_FAIL_TTL) return;
    seen[u] = true; out.push(u);
  }
  if (app.icon) push(app.icon);
  if (app.pkg) {
    push("https://f-droid.org/repo/" + app.pkg + "/en-US/icon.png");
    push("https://apt.izzysoft.de/fdroid/repo/" + app.pkg + "/en-US/icon.png");
    push("https://f-droid.org/repo/" + app.pkg + "/es-ES/icon.png");
  }
  var repos = [];
  if (app.repo) repos.push(app.repo);
  (app.repos || []).forEach(function (r) { if (repos.indexOf(r) === -1) repos.push(r); });
  repos.forEach(function (repo) {
    ICON_REPO_PATHS.forEach(function (path) {
      push("https://raw.githubusercontent.com/" + repo + "/HEAD/" + path);
    });
  });
  if (app.iconAsset) push(app.iconAsset);
  var home = safeUrl(app.homepage);
  if (home) {
    try {
      var origin = new URL(home).origin;
      var host = new URL(home).hostname;
      push(origin + "/favicon.svg");
      push(origin + "/favicon.png");
      push(origin + "/favicon.ico");
      push(origin + "/apple-touch-icon.png");
      push("https://icons.duckduckgo.com/ip3/" + host + ".ico");
    } catch (e) {}
  }
  repos.forEach(function (repo) {
    push("https://opengraph.githubassets.com/1/" + repo);
  });
  return out;
}
function iconHtml(app, big) {
  var resolved = resolvedIcon(app);
  var letter = esc(app.letter || (app.name || "N").charAt(0).toUpperCase());
  var bg = "background:linear-gradient(140deg," +
    (app.colors ? app.colors[0] : "#7c3aed") + "," + (app.colors ? app.colors[1] : "#312e81") + ")";
  return '<span class="app-ic' + (big ? " app-ic-big" : "") + (resolved ? " has-icon" : "") + '" data-icon-for="' + esc(app.id) +
    '" style="' + bg + '" aria-hidden="true">' +
    '<span class="ic-letter" title="Buscando el logotipo…">' + letter + "</span>" +
    (resolved
      ? '<img class="app-icon-img" data-icon-img="' + esc(app.id) + '" src="' + esc(resolved) +
        '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />'
      : "") +
    "</span>";
}
function paintIcon(appId, url) {
  document.querySelectorAll('[data-icon-for="' + CSS.escape(appId) + '"]').forEach(function (box) {
    box.classList.remove("letter-only");
    box.classList.add("has-icon");
    var img = box.querySelector("img.app-icon-img");
    if (!img) {
      img = document.createElement("img");
      img.className = "app-icon-img";
      img.setAttribute("data-icon-img", appId);
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      box.appendChild(img);
    }
    if (img.getAttribute("src") !== url) img.src = url;
  });
}
function paintLetterOnly(appId) {
  document.querySelectorAll('[data-icon-for="' + CSS.escape(appId) + '"]').forEach(function (box) {
    if (!box.querySelector("img.app-icon-img")) box.classList.add("letter-only");
  });
}
function probeIcon(url) {
  return new Promise(function (resolve) {
    var img = new Image();
    img.referrerPolicy = "no-referrer";
    var done = false;
    var timer = setTimeout(function () { finish(false); }, 4000);
    function finish(ok) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      img.onload = img.onerror = null;
      resolve(ok);
    }
    img.onload = function () {
      /* SVG/ICO pueden dar naturalWidth 0 o pequeño: se aceptan.
         Solo se rechaza el píxel de rastreo 1x1 en formatos raster. */
      var isSvgIco = /\.(svg|ico)(\?|$)/i.test(url);
      if (!isSvgIco && img.naturalWidth <= 1 && img.naturalHeight <= 1) finish(false);
      else finish(true);
    };
    img.onerror = function () { finish(false); };
    img.src = url;
  });
}
/* Icono declarado en el README: primer <img>/markdown con pinta de
   icono/logo (sin badges), blob→raw y rutas relativas→raw HEAD. */
function readmeIconCandidates(repo) {
  return fetchTimeout("https://raw.githubusercontent.com/" + repo + "/HEAD/README.md", {}, 7000)
    .then(function (res) { return res.ok ? res.text() : ""; })
    .then(function (md) {
      if (!md) return [];
      var urls = [], m;
      var re = /(?:<img[^>]+src=["']([^"']+)["']|!\[[^\]]*\]\(([^)\s]+)[^)]*\))/gi;
      while ((m = re.exec(md)) && urls.length < 30) {
        var u = m[1] || m[2];
        if (u) urls.push(u);
      }
      function normalize(u) {
        if (/shields\.io|badge|codecov|travis|circleci|appveyor|flathub.*badge|fdroid.*badge|get-it-on/i.test(u)) return null;
        if (!/\.(png|svg|ico|webp|jpg|jpeg)(\?|$)/i.test(u) && !/icon|logo/i.test(u)) return null;
        var blob = u.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/([^/]+)\/(.+)$/);
        if (blob) return "https://raw.githubusercontent.com/" + blob[1] + "/" + blob[2] + "/" + blob[3];
        if (/^https:\/\//i.test(u)) return safeUrl(u);
        var rel = u.replace(/^\.\//, "").replace(/^\//, "");
        return "https://raw.githubusercontent.com/" + repo + "/HEAD/" + rel;
      }
      var scored = urls.map(function (u) {
        var n = normalize(u);
        if (!n) return null;
        var score = /icon|logo/i.test(u) ? 0 : 1;
        if (/screenshot|capture|preview|banner|hero|portada|catalogo|inicio/i.test(u)) score += 2;
        return { url: n, score: score };
      }).filter(Boolean);
      scored.sort(function (a, b) { return a.score - b.score; });
      return scored.slice(0, 4).map(function (x) { return x.url; });
    }).catch(function () { return []; });
}
var iconResolving = {};
var iconQueue = [], iconActive = 0;
function resolveIcon(app) {
  if (!app || !app.id) return Promise.resolve(null);
  var known = resolvedIcon(app);
  if (known) { paintIcon(app.id, known); return Promise.resolve(known); }
  if (iconResolving[app.id]) return iconResolving[app.id];
  var promise = new Promise(function (resolve) {
    iconQueue.push({ app: app, resolve: resolve });
    pumpIconQueue();
  });
  iconResolving[app.id] = promise;
  promise.then(function () { delete iconResolving[app.id]; });
  return promise;
}
function pumpIconQueue() {
  while (iconActive < 8 && iconQueue.length) {
    var job = iconQueue.shift();
    iconActive++;
    resolveIconNow(job.app).then(function (url) {
      iconActive--;
      job.resolve(url);
      pumpIconQueue();
    });
  }
}
function resolveIconNow(app) {
  var candidates = iconCandidates(app).slice(0, 90);
  var social = candidates.filter(function (u) { return u.indexOf("opengraph.githubassets.com") > -1; });
  var main = candidates.filter(function (u) { return u.indexOf("opengraph.githubassets.com") === -1; });
  function tryList(list, i) {
    if (i >= list.length) return Promise.resolve(null);
    return probeIcon(list[i]).then(function (ok) {
      if (ok) return list[i];
      iconStore.failed[list[i]] = Date.now();
      return tryList(list, i + 1);
    });
  }
  return tryList(main, 0).then(function (found) {
    if (found) return found;
    if (!app.repo || !navigator.onLine) return null;
    return readmeIconCandidates(app.repo).then(function (urls) {
      return tryList(urls.filter(function (u) {
        var f = iconStore.failed[u];
        return !(f && Date.now() - f < ICON_FAIL_TTL);
      }), 0);
    });
  }).then(function (found) {
    if (found) return found;
    return tryList(social, 0); /* social preview antes que la letra */
  }).then(function (found) {
    saveIcons();
    if (found) {
      iconStore.resolved[app.id] = found;
      app.icon = found;
      saveIcons();
      paintIcon(app.id, found);
      persistIndex();
    } else {
      paintLetterOnly(app.id);
      /* Reintentos en segundo plano: casi ninguno queda con inicial. */
      [9000, 35000].forEach(function (ms) {
        setTimeout(function () {
          if (navigator.onLine && !resolvedIcon(app)) resolveIcon(app);
        }, ms);
      });
    }
    return found;
  });
}
/* Precarga de visibles (IntersectionObserver) + semilla en fondo. */
var iconObserver = null;
function queueIconsIn(scope) {
  if (!scope || !scope.querySelectorAll) return;
  var boxes = scope.querySelectorAll("[data-icon-for]");
  if (!boxes.length) return;
  if (!window.IntersectionObserver) {
    boxes.forEach(function (box) {
      var app = registry[box.getAttribute("data-icon-for")];
      if (app && !resolvedIcon(app)) resolveIcon(app);
    });
    return;
  }
  if (!iconObserver) {
    iconObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        iconObserver.unobserve(entry.target);
        var app = registry[entry.target.getAttribute("data-icon-for")];
        if (app && !resolvedIcon(app)) resolveIcon(app);
      });
    }, { rootMargin: "240px" });
  }
  boxes.forEach(function (box) {
    var app = registry[box.getAttribute("data-icon-for")];
    if (app && !resolvedIcon(app)) iconObserver.observe(box);
  });
}
function preloadSeedIcons() {
  if (!navigator.onLine) return;
  var pool = SEED.filter(function (a) { return fitsOs(a, state.os) && !resolvedIcon(a); })
    .concat(SEED.filter(function (a) { return !fitsOs(a, state.os) && !resolvedIcon(a); }));
  pool.slice(0, 120).forEach(function (app) { resolveIcon(app); });
}
/* Si un icono ya pintado falla (404 tardío, hotlink…), avanza en la
   cadena con alternativas en vez de quedarse en letra. */
document.addEventListener("error", function (e) {
  var img = e.target;
  if (!img || !img.getAttribute || !img.hasAttribute("data-icon-img")) return;
  var appId = img.getAttribute("data-icon-img");
  var url = img.getAttribute("src");
  if (url) iconStore.failed[url] = Date.now();
  if (iconStore.resolved[appId] === url) delete iconStore.resolved[appId];
  var app = registry[appId];
  if (app && app.icon === url) app.icon = null;
  img.remove();
  saveIcons();
  if (app) resolveIcon(app);
}, true);

/* =====================================================================
   TRADUCTOR de descripciones a español, sin servidor propio:
   1) Translator API + LanguageDetector del navegador si existen
      (Chrome: traducción en el dispositivo; puede descargar el
      modelo la primera vez).
   2) Respaldo: glosario inglés→español integrado (frases + palabras
      técnicas frecuentes), etiquetado como traducción básica.
   Memoria persistente: la segunda vez es instantánea. Honestidad:
   la UI dice qué motor tradujo y que puede tener errores.
   ===================================================================== */
var translateStore = loadJSON("foxstore-pwa-translate-v1", {});
var GLOSSARY_PHRASES = [
  ["open source", "código abierto"], ["free and open source", "gratis y de código abierto"],
  ["cross-platform", "multiplataforma"], ["cross platform", "multiplataforma"],
  ["end-to-end encrypted", "cifrado de extremo a extremo"], ["end to end", "de extremo a extremo"],
  ["without ads", "sin anuncios"], ["ad-free", "sin anuncios"], ["no ads", "sin anuncios"],
  ["without tracking", "sin rastreo"], ["privacy-focused", "centrado en la privacidad"],
  ["self-hosted", "autoalojado"], ["self hosted", "autoalojado"],
  ["screen recorder", "grabador de pantalla"], ["video editor", "editor de video"],
  ["music player", "reproductor de música"], ["video player", "reproductor de video"],
  ["file manager", "gestor de archivos"], ["password manager", "gestor de contraseñas"],
  ["web browser", "navegador web"], ["email client", "cliente de correo"],
  ["to-do list", "lista de tareas"], ["dark mode", "modo oscuro"],
  ["lightweight", "ligero"], ["easy to use", "fácil de usar"],
  ["for windows", "para Windows"], ["for macos", "para macOS"], ["for linux", "para Linux"],
  ["for android", "para Android"], ["for ios", "para iOS"]
];
var GLOSSARY = {
  the:"el", a:"un", an:"un", and:"y", or:"o", with:"con", without:"sin", for:"para",
  your:"tu", you:"tú", all:"todo", any:"cualquier", free:"gratis", open:"abierto",
  source:"código", app:"aplicación", application:"aplicación", program:"programa",
  tool:"herramienta", tools:"herramientas", software:"programa", client:"cliente",
  server:"servidor", editor:"editor", player:"reproductor", manager:"gestor",
  browser:"navegador", files:"archivos", file:"archivo", photos:"fotos", photo:"foto",
  videos:"videos", video:"video", music:"música", audio:"audio", images:"imágenes",
  image:"imagen", notes:"notas", note:"nota", chat:"chat", messages:"mensajes",
  message:"mensaje", email:"correo", calendar:"calendario", tasks:"tareas", task:"tarea",
  maps:"mapas", map:"mapa", games:"juegos", game:"juego", download:"descargar",
  downloads:"descargas", downloader:"descargador", upload:"subir", sync:"sincronizar",
  backup:"copia de seguridad", cloud:"nube", privacy:"privacidad", private:"privado",
  secure:"seguro", security:"seguridad", encrypted:"cifrado", encryption:"cifrado",
  password:"contraseña", passwords:"contraseñas", account:"cuenta", accounts:"cuentas",
  user:"usuario", users:"usuarios", fast:"rápido", simple:"sencillo", easy:"fácil",
  powerful:"potente", modern:"moderno", beautiful:"bonito", clean:"limpio",
  new:"nuevo", best:"mejor", popular:"popular", support:"soporte", supports:"admite",
  features:"funciones", feature:"función", settings:"ajustes", search:"buscar",
  read:"leer", reader:"lector", watch:"ver", listen:"escuchar", play:"reproducir",
  create:"crear", edit:"editar", write:"escribir", share:"compartir", send:"enviar",
  receive:"recibir", organize:"organizar", manage:"gestionar", control:"control",
  screen:"pantalla", window:"ventana", windows:"Windows", desktop:"escritorio",
  mobile:"móvil", phone:"teléfono", computer:"ordenador", device:"dispositivo",
  devices:"dispositivos", offline:"sin conexión", online:"en línea", internet:"internet",
  network:"red", local:"local", remote:"remoto", streaming:"transmisión",
  podcast:"podcast", podcasts:"podcasts", book:"libro", books:"libros", manga:"manga",
  anime:"anime", comics:"cómics", news:"noticias", weather:"clima", health:"salud",
  fitness:"ejercicio", finance:"finanzas", money:"dinero", budget:"presupuesto",
  code:"código", developer:"desarrollador", terminal:"terminal", keyboard:"teclado",
  clipboard:"portapapeles", screenshot:"captura de pantalla", recording:"grabación",
  record:"grabar", convert:"convertir", converter:"conversor", compress:"comprimir",
  extract:"extraer", archive:"archivo comprimido", torrent:"torrent",
  tracker:"rastreador", tracking:"rastreo", ads:"anuncios", block:"bloquear",
  blocker:"bloqueador", update:"actualizar", updates:"actualizaciones",
  version:"versión", release:"versión", install:"instalar", installer:"instalador",
  available:"disponible", built:"hecho", written:"escrito", using:"usando",
  based:"basado", alternative:"alternativa", replacement:"sustituto",
  like:"como", more:"más", most:"más", other:"otro", others:"otros",
  from:"desde", into:"en", over:"sobre", under:"bajo", between:"entre",
  this:"este", that:"ese", it:"ello", is:"es", are:"son", be:"ser",
  can:"puede", will:"podrá", allows:"permite", allow:"permitir",
  lets:"permite", make:"hacer", keep:"mantener", get:"obtener",
  full:"completo", complete:"completo", advanced:"avanzado", basic:"básico",
  custom:"personalizado", themes:"temas", theme:"tema", dark:"oscuro",
  light:"claro", notifications:"notificaciones", notification:"notificación",
  history:"historial", favorites:"favoritos", library:"biblioteca",
  collection:"colección", list:"lista", lists:"listas", folder:"carpeta",
  folders:"carpetas", document:"documento", documents:"documentos",
  text:"texto", markdown:"Markdown", pdf:"PDF", youtube:"YouTube"
};
function detectLangHeuristic(text) {
  var words = norm(text).replace(/[^a-z ]/g, " ").split(/\s+/).filter(Boolean);
  if (!words.length) return "und";
  var sets = {
    es: "el la los las un una unos unas de del en y o con sin para por que es son tu tus este esta como mas pero no se al lo su sus",
    en: "the a an and or with without for your you this that from into over is are be can will allows lets make keep get full",
    pt: "o a os as um uma de do da em e ou com sem para por que é são seu sua este esta como mais mas não",
    fr: "le la les un une des de du en et ou avec sans pour par que est sont votre vos ce cette comme plus mais pas",
    de: "der die das ein eine und oder mit ohne für von zu den ist sind dein deine diese wie mehr aber nicht",
    it: "il lo la i gli le un una di del in e o con senza per che è sono tuo tua questo questa come più ma non"
  };
  var best = "und", bestScore = 0;
  Object.keys(sets).forEach(function (lang) {
    var set = {};
    sets[lang].split(" ").forEach(function (w) { set[w] = true; });
    var score = 0;
    words.forEach(function (w) { if (set[w]) score++; });
    if (score > bestScore) { bestScore = score; best = lang; }
  });
  if (/[ñ¡¿áéíóúü]/i.test(text)) return "es";
  return bestScore >= 2 ? best : "und";
}
function glossaryTranslate(text) {
  var out = " " + text + " ";
  GLOSSARY_PHRASES.forEach(function (pair) {
    var re = new RegExp(pair[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    out = out.replace(re, pair[1]);
  });
  out = out.replace(/[A-Za-z][A-Za-z'-]*/g, function (w) {
    var t = GLOSSARY[w.toLowerCase()];
    if (!t) return w;
    if (w.charAt(0) === w.charAt(0).toUpperCase() && w.length > 1) {
      return t.charAt(0).toUpperCase() + t.slice(1);
    }
    return t;
  });
  return out.trim();
}
function translateKey(text) {
  var h = 5381;
  for (var i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return h.toString(36) + ":" + text.length;
}
/* Devuelve {text, engine, from} — engine: navegador|glosario|original|cache */
function translateToSpanish(text) {
  text = String(text || "").trim();
  if (!text) return Promise.resolve({ text: text, engine: "original", from: "es" });
  var key = translateKey(text);
  var cached = translateStore[key];
  if (cached && cached.text) {
    return Promise.resolve({ text: cached.text, engine: "cache", from: cached.from || "und" });
  }
  var heuristic = detectLangHeuristic(text);
  if (heuristic === "es") return Promise.resolve({ text: text, engine: "original", from: "es" });
  function store(result) {
    translateStore[key] = { text: result.text, from: result.from, at: Date.now() };
    var keys = Object.keys(translateStore);
    if (keys.length > 250) {
      keys.sort(function (a, b) { return (translateStore[a].at || 0) - (translateStore[b].at || 0); });
      keys.slice(0, keys.length - 250).forEach(function (k) { delete translateStore[k]; });
    }
    saveJSON("foxstore-pwa-translate-v1", translateStore);
    return result;
  }
  function fallback(from) {
    return store({ text: glossaryTranslate(text), engine: "glosario", from: from || heuristic });
  }
  if (window.Translator && window.LanguageDetector) {
    var detectPromise = window.LanguageDetector.create()
      .then(function (detector) { return detector.detect(text.slice(0, 1000)); })
      .then(function (results) {
        var top = (results || [])[0];
        return top && top.detectedLanguage ? top.detectedLanguage : heuristic;
      }).catch(function () { return heuristic; });
    return detectPromise.then(function (from) {
      if (!from || from === "es" || from === "und") return fallback(from);
      return window.Translator.availability({ sourceLanguage: from, targetLanguage: "es" })
        .then(function (avail) {
          if (avail === "unavailable") return fallback(from);
          return window.Translator.create({ sourceLanguage: from, targetLanguage: "es" })
            .then(function (translator) { return translator.translate(text.slice(0, 4000)); })
            .then(function (translated) {
              if (!translated) return fallback(from);
              return store({ text: translated, engine: "navegador", from: from });
            });
        }).catch(function () { return fallback(from); });
    });
  }
  return Promise.resolve(fallback(heuristic));
}
function engineLabel(engine, from) {
  var langName = { en: "inglés", pt: "portugués", fr: "francés", de: "alemán", it: "italiano", und: "otro idioma" }[from] || from;
  if (engine === "navegador") return "Traducido del " + langName + " por tu navegador (en el dispositivo). Puede tener errores.";
  if (engine === "glosario") return "Traducción básica con glosario desde el " + langName + ": orientativa, puede tener errores. Tu navegador no ofrece traductor integrado.";
  if (engine === "cache") return "Traducción guardada en tu dispositivo (instantánea). Puede tener errores.";
  return "";
}


/* =====================================================================
   FoxStore v4.2 — programas seguidos/actualizaciones, descarga con
   progreso y huella, seguridad/PQC, recién actualizadas, ajustes.
   (Módulo B)
   ===================================================================== */

/* ---------------- programas seguidos (actualizaciones) ----------------
   Todo local: al descargar un instalador se registra programa +
   versión + sistema; se confirma la instalación con un aviso
   elegante; se comprueban releases nuevas al abrir (y con
   Background/Periodic Sync si el navegador lo permite). El
   navegador no puede escanear tu PC: por eso también puedes añadir
   a mano programas ya instalados para vigilarlos. */
var tracked = loadJSON(LS.tracked, {});
function saveTracked() {
  saveJSON(LS.tracked, tracked);
  /* espejo en Cache Storage para que el service worker pueda
     comprobar actualizaciones en segundo plano (no ve localStorage) */
  if (window.caches) {
    var list = Object.keys(tracked).map(function (id) {
      var t = tracked[id];
      return { id: t.id, name: t.name, repo: t.repo || null, pkg: t.pkg || null,
               os: t.os, version: t.version || null, skippedVersion: t.skippedVersion || null };
    });
    caches.open("foxstore-data-v1").then(function (cache) {
      return cache.put("/__foxstore_tracked.json",
        new Response(JSON.stringify(list), { headers: { "Content-Type": "application/json" } }));
    }).catch(function () {});
  }
  renderUpdateBadges();
}
function isTracked(id) { return !!tracked[id]; }
function trackedApp(t) {
  var app = registry[t.id];
  if (app) return app;
  return registerApp({ id: t.id, name: t.name, repo: t.repo || null, repos: t.repos || null,
    pkg: t.pkg || null, cat: t.cat || "herr", os: t.os ? [t.os] : [], colors: t.colors || null,
    letter: t.letter || null, icon: t.icon || null, homepage: t.homepage || null,
    tag: t.tag || "", assets: t.latestAsset ? [t.latestAsset] : [] });
}
function trackHistory(t, action, version) {
  t.history = t.history || [];
  t.history.unshift({ action: action, version: version || null, at: Date.now() });
  t.history = t.history.slice(0, 30);
}
function ensureTracked(app, os) {
  var t = tracked[app.id];
  if (!t) {
    t = tracked[app.id] = {
      id: app.id, name: app.name, repo: app.repo || null, repos: app.repos || null,
      pkg: app.pkg || null, cat: app.cat || "herr", colors: app.colors || null,
      letter: app.letter || null, icon: resolvedIcon(app), homepage: safeUrl(app.homepage),
      tag: app.tag || "", os: os || (state.os !== "all" ? state.os : detectedOs),
      version: null, downloadedVersion: null, status: "following",
      skippedVersion: null, latestVersion: app.version || null, latestAsset: null,
      updateAvailable: false, pendingInstall: false, lastCheck: null,
      addedAt: Date.now(), history: []
    };
    trackHistory(t, "Añadido a seguimiento", app.version || null);
  }
  return t;
}
function registerDownload(app, asset) {
  if (!app || !asset) return;
  var os = (state.os === "harmonyos" && asset.os === "android") ? "harmonyos" : asset.os;
  var t = ensureTracked(app, os);
  t.os = os;
  t.downloadedVersion = asset.version || app.version || t.downloadedVersion;
  t.latestVersion = t.downloadedVersion || t.latestVersion;
  t.latestAsset = asset;
  t.status = "downloaded";
  t.pendingInstall = true;
  t.updateAvailable = false;
  trackHistory(t, "Instalador descargado (" + osName(os) + " · " + asset.kind + ")", t.downloadedVersion);
  saveTracked();
  recordHistory("downloads", app, { version: t.downloadedVersion, os: os, kind: asset.kind });
  showTrackBanner(t);
  if (!$("view-updates").classList.contains("hidden")) renderUpdates();
}
function confirmInstalled(id) {
  var t = tracked[id];
  if (!t) return;
  t.version = t.downloadedVersion || t.latestVersion || t.version;
  t.status = "installed";
  t.pendingInstall = false;
  t.updateAvailable = false;
  trackHistory(t, "Instalación confirmada", t.version);
  saveTracked();
  hideTrackBanner();
  toast("Perfecto: " + t.name + (t.version ? " v" + t.version : "") +
    " queda registrado. Te avisaremos cuando salga una versión nueva.");
  if (!$("view-updates").classList.contains("hidden")) renderUpdates();
}
function showTrackBanner(t) {
  var bar = $("trackBanner");
  if (!bar) return;
  $("trackBannerText").innerHTML = "Descargando <b>" + esc(t.name) + "</b>" +
    (t.downloadedVersion ? " v" + esc(t.downloadedVersion) : "") + " para " + esc(osName(t.os)) +
    ". Abre el instalador y confirma cuando lo hayas instalado: así FoxStore vigila sus actualizaciones.";
  bar.setAttribute("data-track-id", t.id);
  bar.classList.remove("hidden");
}
function hideTrackBanner() {
  var bar = $("trackBanner");
  if (bar) bar.classList.add("hidden");
}
function maybeAskPendingInstall() {
  var pending = Object.keys(tracked).map(function (id) { return tracked[id]; })
    .filter(function (t) { return t.pendingInstall; })[0];
  if (pending) showTrackBanner(pending);
}
function followToggle(app) {
  if (!app) return;
  var t = tracked[app.id];
  if (t && t.status === "following") {
    delete tracked[app.id];
    saveTracked();
    toast(app.name + " ya no se vigila.");
  } else if (t) {
    toast(app.name + " ya está en Actualizaciones (" +
      (t.version ? "v" + t.version + " registrada" : "descargado") + ").");
    showView("updates");
    return;
  } else {
    var nt = ensureTracked(app, state.os !== "all" ? state.os : detectedOs);
    nt.version = app.version || null;
    saveTracked();
    toast("Vigilando " + app.name + ": te avisaremos en Actualizaciones cuando salga una versión nueva.");
  }
  if (state.detailId === app.id) renderDetail(app, false, true);
}
function compareVersions(a, b) {
  if (!a || !b) return 0;
  function parts(v) {
    return String(v).replace(/^v/i, "").split(/[-+]/)[0].split(".")
      .map(function (x) { return parseInt(x, 10) || 0; });
  }
  var pa = parts(a), pb = parts(b), len = Math.max(pa.length, pb.length);
  for (var i = 0; i < len; i++) {
    var d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  var preA = /-/.test(String(a)), preB = /-/.test(String(b));
  if (preA && !preB) return -1;
  if (!preA && preB) return 1;
  return 0;
}
function updatesAvailableCount() {
  return Object.keys(tracked).filter(function (id) { return tracked[id].updateAvailable; }).length;
}
function renderUpdateBadges() {
  var n = updatesAvailableCount();
  ["updBadgeTop", "updBadgeBottom"].forEach(function (id) {
    var el = $(id);
    if (!el) return;
    el.textContent = n;
    el.classList.toggle("hidden", n === 0);
  });
}
var checkingUpdates = false;
function checkTrackedUpdates(manual) {
  var ids = Object.keys(tracked);
  if (!ids.length || checkingUpdates || !navigator.onLine) {
    if (manual && !ids.length) toast("Aún no sigues ningún programa. Descarga uno o añádelo a mano abajo.");
    if (manual && !navigator.onLine) toast("Sin conexión: no se pueden comprobar actualizaciones ahora.");
    return Promise.resolve([]);
  }
  var last = loadJSON(LS.lastUpdateCheck, 0);
  if (!manual && Date.now() - last < 6 * 3600e3) return Promise.resolve([]);
  checkingUpdates = true;
  setBgBusy(true);
  var newly = [];
  return mapPool(ids, 3, function (id) {
    var t = tracked[id];
    if (!t.repo && !t.pkg) { t.lastCheck = Date.now(); return null; }
    var app = trackedApp(t);
    var stale = !t.lastCheck || Date.now() - t.lastCheck > 6 * 3600e3;
    return enrichApp(app, { force: manual || stale, info: true }).then(function () {
      var asset = bestAsset(app.assets, t.os || state.os) ||
                  (app.assets && app.assets.length ? sortAssets(app.assets, assetOs(t.os || "android"))[0] : null);
      var latest = (asset && asset.version) || app.version || null;
      var wasAvailable = t.updateAvailable;
      t.latestVersion = latest || t.latestVersion;
      if (app.notes) t.latestNotes = app.notes.slice(0, 2000);
      if (asset) t.latestAsset = asset;
      t.icon = resolvedIcon(app) || t.icon;
      t.lastCheck = Date.now();
      var base = t.version || t.downloadedVersion;
      t.updateAvailable = !!(latest && base && compareVersions(latest, base) > 0 &&
                             latest !== t.skippedVersion &&
                             !smartIsIgnored(t.name, latest));
      if (t.updateAvailable && !wasAvailable) {
        trackHistory(t, "Nueva versión detectada", latest);
        newly.push(t);
      }
      return t;
    }).catch(function () { return null; });
  }).then(function () {
    checkingUpdates = false;
    setBgBusy(false);
    saveJSON(LS.lastUpdateCheck, Date.now());
    saveTracked();
    persistIndex();
    if (!$("view-updates").classList.contains("hidden")) renderUpdates();
    renderRecent();
    var urgentUpd = newly.some(function (t) { return isUrgentNotes(t.latestNotes); });
    if (newly.length && smartCanNotify(urgentUpd)) {
      smartMarkNotified(urgentUpd);
      toast("" + newly.length + (newly.length === 1 ? " actualización disponible: " : " actualizaciones disponibles: ") +
        newly.map(function (t) { return t.name + " v" + t.latestVersion; }).join(", ") + ".", 9000);
      notifyWeb(
        urgentUpd ? "Actualización de seguridad disponible"
          : (smartPrefs().weekly ? "Resumen semanal de FoxStore"
             : "Actualizaciones en FoxStore"),
        newly.map(function (t) { return t.name + " v" + t.latestVersion; }).join(" · "),
        newly.map(function (t) { return smartIgnoreKey(t.name, t.latestVersion); }));
    } else if (manual) {
      toast("Comprobado: todo lo que sigues está al día (o sin versión nueva publicada).");
    }
    return newly;
  });
}
function notifyWeb(title, body, ignoreKeys) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  var options = { body: body, icon: "data:image/png;base64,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",
    badge: "data:image/png;base64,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", tag: "foxstore-updates",
    data: { ignoreKeys: ignoreKeys || [] },
    actions: [
      { action: "update", title: "Actualizar" },
      { action: "view", title: "Ver" },
      { action: "ignore", title: "Ignorar esta versión" }
    ] };
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.ready.then(function (reg) {
      return reg.showNotification(title, options);
    }).catch(function () {
      try { new Notification(title, { body: body, icon: "data:image/png;base64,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" }); } catch (e) {}
    });
  } else {
    try { new Notification(title, { body: body, icon: "data:image/png;base64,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" }); } catch (e) {}
  }
}
function registerPeriodicSync() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.ready.then(function (reg) {
    if (reg.periodicSync) {
      return reg.periodicSync.register("foxstore-updates", { minInterval: 12 * 3600e3 });
    }
    return null;
  }).catch(function () { /* sin Periodic Sync: se comprueba al abrir */ });
}

/* ---------------- vista Actualizaciones ---------------- */
function trackedRowHtml(t) {
  var app = trackedApp(t);
  var status = t.updateAvailable
    ? '<span class="pill warn">Nueva versión v' + esc(t.latestVersion) + "</span>"
    : t.pendingInstall
      ? '<span class="pill os">Descargado, falta confirmar instalación</span>'
      : t.status === "installed" || t.status === "manual"
        ? '<span class="pill ok">✓ Al día</span>'
        : '<span class="pill src">Vigilando</span>';
  var versions = "Registrada: <b>" + esc(t.version || t.downloadedVersion || "—") + "</b>" +
    (t.latestVersion ? " · Última publicada: <b>v" + esc(t.latestVersion) + "</b>" : "") +
    " · " + esc(osName(t.os || "all")) +
    (t.lastCheck ? " · comprobado " + fmtDate(new Date(t.lastCheck).toISOString()) : " · sin comprobar aún");
  var actions = "";
  if (t.updateAvailable) {
    actions += '<button class="btn btn-primary btn-sm" data-upd-download="' + esc(t.id) +
      '">Actualizar a v' + esc(t.latestVersion) + "</button>" +
      '<button class="btn btn-soft btn-sm" data-upd-skip="' + esc(t.id) + '">Saltar esta versión</button>';
  }
  if (t.pendingInstall) {
    actions += '<button class="btn btn-primary btn-sm" data-upd-installed="' + esc(t.id) +
      '">✓ Ya lo instalé</button>';
  }
  actions += '<button class="btn btn-soft btn-sm" data-open-app="' + esc(t.id) + '">Ver ficha</button>' +
    '<button class="btn btn-soft btn-sm" data-upd-history="' + esc(t.id) +
    '" aria-expanded="false">Historial</button>' +
    '<button class="btn btn-soft btn-sm" data-upd-remove="' + esc(t.id) + '">Dejar de vigilar</button>';
  var history = (t.history || []).map(function (h) {
    return "<li>" + esc(h.action) + (h.version ? " · v" + esc(h.version) : "") +
      ' <span class="muted">(' + fmtDate(new Date(h.at).toISOString()) + ")</span></li>";
  }).join("");
  return '<article class="upd-row' + (t.updateAvailable ? " has-update" : "") + '">' +
    '<div class="upd-main">' + iconHtml(app) +
    '<div class="upd-info"><h3>' + esc(t.name) + "</h3><p>" + versions + "</p>" +
    '<div class="card-foot">' + status + "</div></div></div>" +
    '<div class="upd-actions">' + actions + "</div>" +
    '<ul class="upd-history hidden" id="hist-' + esc(t.id.replace(/[^a-zA-Z0-9_-]/g, "_")) + '">' +
    (history || "<li>Sin historial todavía.</li>") + "</ul></article>";
}
function renderUpdates() {
  loadCommunity();
  var box = $("updatesList");
  if (!box) return;
  var list = Object.keys(tracked).map(function (id) { return tracked[id]; })
    .sort(function (a, b) {
      if (a.updateAvailable !== b.updateAvailable) return a.updateAvailable ? -1 : 1;
      return String(a.name).localeCompare(String(b.name), "es");
    });
  var nUpd = updatesAvailableCount();
  $("updatesSummary").innerHTML = list.length
    ? "<b>" + list.length + "</b> programa(s) en seguimiento · <b>" + nUpd +
      "</b> con actualización disponible. Se comprueba al abrir FoxStore" +
      " (y en segundo plano si tu navegador lo permite)."
    : "Todavía no sigues ningún programa. Al descargar un instalador desde FoxStore quedará registrado aquí con su versión y sistema.";
  box.innerHTML = list.length ? list.map(trackedRowHtml).join("")
    : emptyHtml("Nada en seguimiento todavía",
        "Descarga un programa desde su ficha o añade a mano uno que ya tengas instalado (abajo). FoxStore vigilará sus versiones nuevas por ti.");
  queueIconsIn(box);
  renderHistory();
  var notifBtn = $("notifBtn");
  if (notifBtn) {
    if (!("Notification" in window)) {
      notifBtn.textContent = "Este navegador no admite notificaciones web";
      notifBtn.disabled = true;
    } else if (Notification.permission === "granted") {
      notifBtn.textContent = "Notificaciones activadas";
      notifBtn.disabled = true;
    } else if (Notification.permission === "denied") {
      notifBtn.textContent = "Notificaciones bloqueadas en el navegador";
      notifBtn.disabled = true;
    } else {
      notifBtn.textContent = "Activar notificaciones de actualizaciones";
      notifBtn.disabled = false;
    }
  }
}
function renderHistory() {
  var box = $("historyList");
  if (!box) return;
  function rows(list, empty) {
    if (!list.length) return '<p class="muted">' + empty + "</p>";
    return "<ul class=\"hist-list\">" + list.slice(0, 12).map(function (h) {
      return '<li><button class="hist-link" data-open-app="' + esc(h.id) + '">' + esc(h.name) + "</button>" +
        (h.version ? " v" + esc(h.version) : "") + (h.os ? " · " + esc(osName(h.os)) : "") +
        ' <span class="muted">' + fmtDate(new Date(h.at).toISOString()) + "</span></li>";
    }).join("") + "</ul>";
  }
  box.innerHTML = "<h3>Descargas recientes</h3>" +
    rows(historyStore.downloads, "Aún no has descargado nada desde FoxStore.") +
    "<h3>Vistos recientemente</h3>" +
    rows(historyStore.views, "Las fichas que abras aparecerán aquí.");
}
function addManualTracked(nameOrLink, version, os) {
  var raw = String(nameOrLink || "").trim();
  if (!raw) { toast("Escribe el nombre o el enlace de GitHub del programa."); return Promise.resolve(); }
  var repoMatch = raw.match(/(?:https:\/\/github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/);
  var isLink = /^https:\/\//i.test(raw);
  if (isLink && !/^https:\/\/github\.com\//i.test(raw)) {
    toast("Por seguridad solo acepto enlaces https://github.com/… para vigilar programas.");
    return Promise.resolve();
  }
  if (repoMatch && (isLink || !/\s/.test(raw))) {
    var repo = repoMatch[1] + "/" + repoMatch[2].replace(/\.git$/, "");
    toast("Buscando " + repo + " en GitHub…");
    return fetchRepoInfo(repo).then(function (r) {
      var app = repoToApp(r);
      var t = ensureTracked(app, os);
      t.version = String(version || "").replace(/^v/i, "") || t.version;
      t.status = "manual";
      t.pendingInstall = false;
      trackHistory(t, "Añadido a mano como ya instalado", t.version);
      saveTracked();
      renderUpdates();
      toast(app.name + " añadido a seguimiento" + (t.version ? " (v" + t.version + ")" : "") +
        ". Comprobando si hay versión nueva…");
      return checkTrackedUpdates(true);
    }).catch(function (err) {
      toast("No encontré ese repositorio en GitHub. Revisa el enlace (dueño/nombre). " + friendlyError(err), 9000);
    });
  }
  var slug = norm(raw).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "programa";
  var app2 = registerApp({ id: "manual:" + slug, name: raw, cat: "herr", os: [os],
    colors: ["#7c3aed", "#312e81"], letter: raw.charAt(0).toUpperCase(), tag: "Añadido a mano." });
  var t2 = ensureTracked(app2, os);
  t2.version = String(version || "").replace(/^v/i, "") || null;
  t2.status = "manual";
  trackHistory(t2, "Añadido a mano como ya instalado (sin enlace: no se puede comprobar solo)", t2.version);
  saveTracked();
  renderUpdates();
  toast(raw + " guardado. Sin enlace de GitHub no puedo comprobar versiones nuevas automáticamente: añádelo con su enlace para vigilarlo de verdad.", 9000);
  return Promise.resolve();
}

/* ---------------- recién actualizadas ----------------
   Releases reales recientes (GitHub/F-Droid/Izzy) del índice propio,
   filtradas por el sistema elegido. Caché local = carga instantánea;
   el refresco de fondo verifica un lote acotado cada 6 horas. */
function recentDateOf(a) { return a.releaseDate || a.updatedAt || null; }
function recentApps() {
  return Object.keys(registry).map(function (k) { return registry[k]; })
    .filter(function (a) {
      var d = recentDateOf(a);
      return d && fitsOs(a, state.os) &&
        (Date.now() - new Date(d).getTime()) < 180 * 86400000;
    })
    .sort(function (a, b) { return new Date(recentDateOf(b)) - new Date(recentDateOf(a)); })
    .slice(0, 12);
}
function recentRowHtml(app) {
  var t = tracked[app.id];
  var best = state.os !== "all" ? bestAsset(app.assets, state.os) : null;
  var btn;
  if (t && t.updateAvailable && t.latestAsset) {
    btn = '<button class="btn btn-primary btn-sm" data-upd-download="' + esc(app.id) + '">Actualizar</button>';
  } else if (t && (t.status === "installed" || t.status === "manual") &&
             compareVersions(app.version, t.version) <= 0) {
    btn = '<button class="btn btn-soft btn-sm" data-open-app="' + esc(app.id) + '">Abrir ficha</button>';
  } else if (best) {
    btn = '<a class="btn btn-primary btn-sm" href="' + esc(best.url) + '" download rel="noopener noreferrer" ' +
      'data-dl-app="' + esc(app.id) + '" data-dl-url="' + esc(best.url) + '">' +
      (t ? "Descargar" : "Instalar") + "</a>";
  } else {
    btn = '<button class="btn btn-primary btn-sm" data-open-app="' + esc(app.id) + '">Instalar</button>';
  }
  var notes = app.notes
    ? '<details class="recent-notes"><summary>Notas de la versión</summary>' +
      '<p data-notes-for="' + esc(app.id) + '">' + esc(app.notes.slice(0, 900)) + "</p>" +
      (detectLangHeuristic(app.notes) !== "es"
        ? '<button class="btn btn-soft btn-sm" data-translate-notes="' + esc(app.id) +
          '">Traducir notas al español</button><span class="translate-note" data-notes-note="' +
          esc(app.id) + '"></span>' : "") +
      "</details>"
    : "";
  return '<article class="upd-row"><div class="upd-main">' + iconHtml(app) +
    '<div class="upd-info"><h3>' + esc(app.name) +
    (app.version ? ' <span class="pill os">v' + esc(app.version) + "</span>" : "") + "</h3>" +
    "<p>" + (app.releaseDate ? "Nueva versión " : "Actualizado ") +
    fmtDate(recentDateOf(app)) +
    (state.os !== "all" ? " · para " + esc(osName(state.os)) : "") +
    " · " + esc(sourceLabel(app)) + "</p>" +
    '<p class="recent-tag">' + esc(app.tag || "") + "</p>" + notes +
    '</div></div><div class="upd-actions">' + btn +
    '<button class="btn btn-soft btn-sm" data-open-app="' + esc(app.id) + '">Ver ficha</button>' +
    "</div></article>";
}
function renderRecent() {
  var apps = recentApps();
  var osTxt = state.os === "all" ? "todos los sistemas" : osName(state.os);
  var html = apps.length ? apps.map(recentRowHtml).join("")
    : '<div class="empty"><p>' +
      (navigator.onLine
        ? "Consultando GitHub en segundo plano… Las versiones nuevas para " +
          esc(osTxt) + " aparecerán aquí en unos segundos."
        : "Sin conexión: aún no hay fechas guardadas para " + esc(osTxt) +
          ". Al conectar, FoxStore las consultará y las mostrará aquí.") +
      "</p></div>";
  ["recentList", "recentExploreList"].forEach(function (id) {
    var el = $(id);
    if (el) { el.innerHTML = html; queueIconsIn(el); }
  });
  var sub = $("recentSub");
  if (sub) sub.textContent = "Nueva versión publicada, tengas o no la app.";
}
var refreshingRecent = false;
function refreshRecent() {
  if (refreshingRecent || !navigator.onLine) return Promise.resolve();
  var last = loadJSON("foxstore-pwa-last-recent-v1", 0);
  var poolAll = Object.keys(registry).map(function (k) { return registry[k]; })
    .filter(function (a) { return (a.repo || a.pkg) && fitsOs(a, state.os); })
    .sort(function (a, b) { return (a.verifiedAt || 0) - (b.verifiedAt || 0); });
  var unverified = poolAll.filter(function (a) { return !a.verifiedAt; }).length;
  /* Con datos ya visibles basta cada 6 h; si la lista está vacía o queda
     semilla sin verificar, se sigue rotando en lotes cortos (presupuesto
     de GitHub: 8 consultas por lote, caché de 6 h por repo). */
  var wait = !unverified ? 6 * 3600e3
    : (recentApps().length ? 15 * 60e3 : 2 * 60e3);
  if (Date.now() - last < wait) return Promise.resolve();
  saveJSON("foxstore-pwa-last-recent-v1", Date.now());
  refreshingRecent = true;
  var pool = poolAll.slice(0, 8);
  return verifyList(pool, 8).then(function () {
    refreshingRecent = false;
    persistIndex();
    renderRecent();
    renderTrends();
    if (state.view === "home" && !state.detailId &&
        $("view-search").classList.contains("hidden")) renderHome();
    /* aviso opcional: favoritos con versión nueva de hace <48 h */
    if (uiState.notifyRecent) {
      recentApps().filter(function (a) { return a.releaseDate; }).forEach(function (app) {
        if (!favs[app.id]) return;
        var key = app.id + "@" + (app.version || app.releaseDate);
        if (historyStore.notified[key]) return;
        if (Date.now() - new Date(app.releaseDate).getTime() > 48 * 3600e3) return;
        if (!smartCanNotify(isUrgentNotes(app.notes))) return;
        historyStore.notified[key] = Date.now();
        saveHistory();
        smartMarkNotified(isUrgentNotes(app.notes));
        notifyWeb("Nueva versión de " + app.name,
          "v" + (app.version || "") + " publicada " + fmtDate(app.releaseDate) + ". Ábrela en FoxStore.");
      });
    }
  }).catch(function () { refreshingRecent = false; });
}

/* ---------------- descarga con progreso, huella y seguridad ---------------- */
var dlState = { app: null, asset: null, ctrl: null, busy: false };
function assetOrigin(asset) {
  try { return new URL(asset.url).hostname; } catch (e) { return "origen desconocido"; }
}
function openDownloadModal(app, asset) {
  if (!app || !asset || !safeUrl(asset.url)) {
    toast("Ese enlace de descarga no es HTTPS válido, así que no lo ofrezco. Busca el programa en su fuente oficial.");
    return;
  }
  dlState.app = app; dlState.asset = asset; dlState.busy = false;
  var hashHtml = "";
  if (asset.sha256) hashHtml += '<p class="hash-line">SHA-256 publicado: <code>' + esc(asset.sha256) + "</code></p>";
  if (asset.sha512) hashHtml += '<p class="hash-line">SHA-512 publicado: <code>' + esc(asset.sha512) + "</code></p>";
  if (!asset.sha256 && !asset.sha512) {
    hashHtml = '<p class="hash-line">La fuente no publica huella en los datos de la release' +
      (app.checksumFiles && app.checksumFiles.length
        ? ", pero sí un archivo de huellas: pulsa «Buscar huella publicada»."
        : ". FoxStore calculará la huella del archivo descargado para que puedas compararla.") + "</p>";
  }
  var pqcHtml = (app.pqcSignatures && app.pqcSignatures.length)
    ? '<p class="hash-line">Firma post-cuántica detectada (' +
      esc(app.pqcSignatures.map(function (x) { return x.algorithm; }).join(", ")) +
      "): " + app.pqcSignatures.map(function (x) {
        return '<a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer">' + esc(x.name) + "</a>";
      }).join(" · ") +
      "<br>FoxStore la muestra pero aún no la verifica criptográficamente.</p>"
    : "";
  var big = asset.size && asset.size > 256 * 1048576;
  $("dlModalCard").innerHTML =
    '<button class="modal-close" data-dl-close aria-label="Cerrar">✕</button>' +
    "<h2>" + esc(app.name) + (asset.version ? " v" + esc(asset.version) : "") + "</h2>" +
    '<p class="muted">' + esc(asset.name) + "</p>" +
    '<div class="info-grid">' +
    '<div class="info-cell"><small>Sistema</small><b>' + esc(osName(asset.os)) + " · " + esc(asset.kind) + "</b></div>" +
    '<div class="info-cell"><small>Arquitectura</small><b>' + esc(asset.arch || "universal / no indicada") +
      (state.archSel !== "auto" ? " (elegida por ti: " + esc(state.archSel) + ")"
        : deviceArch ? " (tu equipo: " + esc(deviceArch) + ")" : "") + "</b></div>" +
    '<div class="info-cell"><small>Tamaño</small><b>' + fmtSize(asset.size) + "</b></div>" +
    '<div class="info-cell"><small>Origen (HTTPS)</small><b>' + esc(asset.source || asset.repo || assetOrigin(asset)) +
      "<br>" + esc(assetOrigin(asset)) + "</b></div>" +
    "</div>" + hashHtml + pqcHtml +
    '<p class="muted">Al abrir el instalador, tu sistema te pedirá confirmación. ' +
    "Si la huella calculada no coincide con la publicada, FoxStore detiene la descarga y no guarda el archivo.</p>" +
    '<div class="dl-progress hidden" id="dlProgressWrap">' +
    '<div class="dl-bar" role="progressbar" aria-label="Progreso de descarga" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="dlBar">' +
    '<span id="dlBarFill"></span></div><p class="muted" id="dlProgressText"></p></div>' +
    '<p class="dl-error hidden" id="dlError" role="alert"></p>' +
    '<div class="dl-modal-actions">' +
    (big
      ? '<p class="muted">Archivo grande (' + fmtSize(asset.size) + "): la descarga con progreso en el navegador " +
        "consumiría mucha memoria, así que se usa la descarga directa del navegador.</p>"
      : '<button class="btn btn-primary" id="dlFetchBtn">Descargar con progreso y verificar huella</button>') +
    '<a class="btn ' + (big ? "btn-primary" : "btn-soft") + '" id="dlDirectBtn" href="' + esc(asset.url) +
    '" download rel="noopener noreferrer">Descarga directa</a>' +
    (app.checksumFiles && app.checksumFiles.length
      ? '<button class="btn btn-soft" id="dlChecksumBtn">Buscar huella publicada</button>' : "") +
    '<button class="btn btn-soft" data-dl-close>Cancelar</button></div>';
  $("dlModal").classList.remove("hidden");
  var first = $("dlFetchBtn") || $("dlDirectBtn");
  if (first) first.focus();
  var fetchBtn = $("dlFetchBtn");
  if (fetchBtn) fetchBtn.addEventListener("click", function () { startFetchDownload(); });
  $("dlDirectBtn").addEventListener("click", function () {
    registerDownload(app, asset);
    closeDownloadModal();
  });
  var csBtn = $("dlChecksumBtn");
  if (csBtn) csBtn.addEventListener("click", function () { showPublishedChecksum(app, asset); });
}
function closeDownloadModal() {
  if (dlState.ctrl) { try { dlState.ctrl.abort(); } catch (e) {} dlState.ctrl = null; }
  dlState.busy = false;
  $("dlModal").classList.add("hidden");
}
function dlError(msg, canRetry) {
  var el = $("dlError");
  if (!el) return;
  el.innerHTML = esc(msg) + (canRetry
    ? ' <button class="btn btn-soft btn-sm" id="dlRetryBtn">Reintentar</button>' : "");
  el.classList.remove("hidden");
  var retry = $("dlRetryBtn");
  if (retry) retry.addEventListener("click", function () {
    el.classList.add("hidden");
    startFetchDownload();
  });
}
function hexOf(buffer) {
  return Array.prototype.map.call(new Uint8Array(buffer), function (b) {
    return ("0" + b.toString(16)).slice(-2);
  }).join("");
}
function digestHex(algorithm, buffer) {
  if (!window.crypto || !crypto.subtle) return Promise.resolve(null);
  return crypto.subtle.digest(algorithm, buffer).then(hexOf).catch(function () { return null; });
}
function fetchPublishedChecksum(app, asset) {
  var files = (app.checksumFiles || []).slice(0, 3);
  if (!files.length) return Promise.resolve(null);
  function tryFile(i) {
    if (i >= files.length) return Promise.resolve(null);
    return fetchTimeout(files[i].url, {}, 9000)
      .then(function (res) { return res.ok ? res.text() : ""; })
      .then(function (text) {
        var found = { source: files[i].name };
        String(text).split(/\r?\n/).forEach(function (line) {
          var m = line.trim().match(/^([a-fA-F0-9]{64}|[a-fA-F0-9]{128})\s+\*?(.+)$/);
          if (!m) return;
          var fname = m[2].trim().split("/").pop();
          if (fname !== asset.name) return;
          if (m[1].length === 64) found.sha256 = m[1].toLowerCase();
          else found.sha512 = m[1].toLowerCase();
        });
        if (found.sha256 || found.sha512) return found;
        return tryFile(i + 1);
      }).catch(function () { return tryFile(i + 1); });
  }
  return tryFile(0);
}
function showPublishedChecksum(app, asset) {
  toast("Buscando la huella publicada por la fuente…");
  fetchPublishedChecksum(app, asset).then(function (found) {
    if (found) {
      if (found.sha256 && !asset.sha256) asset.sha256 = found.sha256;
      if (found.sha512 && !asset.sha512) asset.sha512 = found.sha512;
      openDownloadModal(app, asset);
      toast("Huella encontrada en " + found.source + ". Al descargar se comparará automáticamente.", 8000);
    } else {
      dlError("No pude leer el archivo de huellas desde el navegador (suele ser el bloqueo CORS de GitHub). " +
        "Puedes abrirlo tú desde la release oficial y comparar la huella que FoxStore calcula al descargar.", false);
    }
  });
}
function startFetchDownload() {
  var app = dlState.app, asset = dlState.asset;
  if (!app || !asset || dlState.busy) return;
  dlState.busy = true;
  var wrap = $("dlProgressWrap"), fill = $("dlBarFill"), bar = $("dlBar"), text = $("dlProgressText");
  var fetchBtn = $("dlFetchBtn");
  if (fetchBtn) fetchBtn.disabled = true;
  if (wrap) wrap.classList.remove("hidden");
  if (text) text.textContent = "Conectando con " + assetOrigin(asset) + " (HTTPS)…";
  var ctrl = window.AbortController ? new AbortController() : null;
  dlState.ctrl = ctrl;
  var expectedPromise = (asset.sha256 || asset.sha512)
    ? Promise.resolve({ sha256: asset.sha256, sha512: asset.sha512 })
    : fetchPublishedChecksum(app, asset);
  fetch(asset.url, ctrl ? { signal: ctrl.signal } : {})
    .then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      var total = +(res.headers.get("content-length") || asset.size || 0);
      if (!res.body || !res.body.getReader) return res.blob();
      var reader = res.body.getReader(), chunks = [], received = 0;
      function pump() {
        return reader.read().then(function (step) {
          if (step.done) return new Blob(chunks);
          chunks.push(step.value);
          received += step.value.length;
          var pct = total ? Math.min(100, Math.round(received / total * 100)) : null;
          if (fill) fill.style.width = (pct == null ? 40 : pct) + "%";
          if (bar && pct != null) bar.setAttribute("aria-valuenow", pct);
          if (text) text.textContent = "Descargando… " + fmtSize(received) +
            (total ? " de " + fmtSize(total) + " (" + pct + "%)" : "");
          return pump();
        });
      }
      return pump();
    })
    .then(function (blob) {
      if (text) text.textContent = "Descargado. Calculando huella SHA-256" +
        (asset.sha512 || blob.size <= 64 * 1048576 ? " y SHA-512" : "") + " con WebCrypto…";
      return blob.arrayBuffer().then(function (buffer) {
        return Promise.all([
          digestHex("SHA-256", buffer),
          (asset.sha512 || blob.size <= 64 * 1048576) ? digestHex("SHA-512", buffer) : Promise.resolve(null),
          expectedPromise
        ]).then(function (parts) {
          return { blob: blob, sha256: parts[0], sha512: parts[1], expected: parts[2] };
        });
      });
    })
    .then(function (result) {
      dlState.busy = false;
      var exp = result.expected || {};
      var mismatch = (exp.sha256 && result.sha256 && exp.sha256.toLowerCase() !== result.sha256) ||
                     (exp.sha512 && result.sha512 && exp.sha512.toLowerCase() !== result.sha512);
      if (mismatch) {
        dlError("La huella NO coincide con la publicada por la fuente. No he guardado el archivo: " +
          "puede estar corrupto o manipulado. Reintenta; si vuelve a fallar, no lo instales y avisa al autor.", true);
        if (fetchBtn) fetchBtn.disabled = false;
        return;
      }
      var url = URL.createObjectURL(result.blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = asset.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
      var verified = (exp.sha256 && result.sha256) || (exp.sha512 && result.sha512);
      toast(verified
        ? "✓ Huella verificada (" + (exp.sha512 ? "SHA-512" : "SHA-256") + " coincide con la publicada). Archivo guardado."
        : "Archivo guardado. Huella SHA-256 calculada: " + (result.sha256 || "no disponible en este navegador") +
          " — compárala con la de la fuente oficial si la publica.", 11000);
      registerDownload(app, asset);
      closeDownloadModal();
    })
    .catch(function (err) {
      dlState.busy = false;
      if (fetchBtn) fetchBtn.disabled = false;
      if (err && err.name === "AbortError") return;
      dlError("No se pudo descargar con progreso: " + friendlyError(err) +
        " La «Descarga directa» de arriba baja el mismo archivo oficial.", true);
    });
}

/* ---------------- seguridad y ajustes ---------------- */
function renderSecurity() {
  var pre = $("cryptoProfilePre");
  if (pre) pre.textContent = JSON.stringify(CRYPTO_PROFILE, null, 2);
  var auto = $("autoTranslateChk");
  if (auto) auto.checked = !!uiState.autoTranslate;
  var notify = $("notifyRecentChk");
  if (notify) notify.checked = !!uiState.notifyRecent;
  var saver = $("dataSaverChk");
  if (saver) saver.checked = !!uiState.dataSaver;
  var vt = $("foxVersionTitle");
  if (vt) vt.textContent = "FoxStore " + APP_VERSION.replace(/\.0$/, "");
  var it = $("indexTitle");
  if (it) it.textContent = "Índice FoxStore: " + Object.keys(registry).length + " apps";
  syncArchSelector();
  applyTextSize(loadJSON(LS.textSize, 100));
  var counts = $("securityCounts");
  if (counts) {
    counts.textContent = "Índice propio: " + Object.keys(registry).length +
      " programas · en seguimiento: " + Object.keys(tracked).length +
      " · iconos resueltos: " + Object.keys(iconStore.resolved).length +
      " · traducciones guardadas: " + Object.keys(translateStore).length + ".";
  }
}
function downloadSecurityReport() {
  var report = {
    app: "FoxStore", version: APP_VERSION, generatedAt: new Date().toISOString(),
    cryptoProfile: CRYPTO_PROFILE,
    indexPrograms: Object.keys(registry).length,
    tracked: Object.keys(tracked).map(function (id) {
      var t = tracked[id];
      return { name: t.name, repo: t.repo, os: t.os, version: t.version,
               latestVersion: t.latestVersion, updateAvailable: !!t.updateAvailable,
               sha256: t.latestAsset ? t.latestAsset.sha256 || null : null,
               sha512: t.latestAsset ? t.latestAsset.sha512 || null : null };
    }),
    note: "FoxStore no guarda tokens ni contraseñas. Este informe no contiene datos personales."
  };
  var blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  var url = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = url;
  a.download = "foxstore-informe-seguridad.json";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
  toast("Informe de seguridad descargado (JSON), con el cryptoProfile vigente.");
}

/* ---------------- descubrimiento de fondo ---------------- */
function backgroundDiscover() {
  preloadSeedIcons();
  refreshRecent();
  if (!navigator.onLine) return;
  var last = loadJSON(LS.lastBg, 0);
  if (Date.now() - last < 6 * 3600e3) return;
  setBgBusy(true);
  discoverGitHub(state.os, null, 0).then(function (res) {
    var apps = res.apps.filter(function (a) {
      return !SEED.some(function (sd) { return sd.repo && a.repo && sd.repo.toLowerCase() === a.repo.toLowerCase(); });
    });
    return verifyList(apps, 12);
  }).then(function () {
    saveJSON(LS.lastBg, Date.now());
    setBgBusy(false);
    persistIndex();
    if (state.view === "home" && $("view-search").classList.contains("hidden")) {
      renderTrends();
      renderHome();
      renderRecent();
      var localDisc = indexAppsForOs(state.os);
      if (localDisc.length && !$("discoverGrid").querySelector("[data-app]")) {
        $("discoverGrid").innerHTML = groupedHtml(localDisc.slice(0, 16), 8);
        bindCards($("discoverGrid"));
      }
    }
  }).catch(function () {
    /* reintento en ~10 min, no dentro de 6 h */
    saveJSON(LS.lastBg, Date.now() - 6 * 3600e3 + 10 * 60e3);
    setBgBusy(false);
  });
}

/* ---------------- delegación de acciones v4.2 ---------------- */
function findAsset(app, url) {
  return (app.assets || []).filter(function (a) { return a.url === url; })[0] || null;
}
document.addEventListener("click", function (e) {
  var dl = e.target.closest("[data-dl-app]");
  if (dl) {
    e.preventDefault();
    var app1 = registry[dl.getAttribute("data-dl-app")];
    var asset1 = app1 && findAsset(app1, dl.getAttribute("data-dl-url"));
    if (app1 && asset1) openDownloadModal(app1, asset1);
    else if (dl.href) window.location.href = dl.href;
    return;
  }
  var sec = e.target.closest("[data-sec-app]");
  if (sec) {
    var app2 = registry[sec.getAttribute("data-sec-app")];
    var asset2 = app2 && findAsset(app2, sec.getAttribute("data-sec-url"));
    if (app2 && asset2) openDownloadModal(app2, asset2);
    return;
  }
  if (e.target.closest("[data-dl-close]")) { closeDownloadModal(); return; }
  if (e.target.id === "dlModal") { closeDownloadModal(); return; }
  var share = e.target.closest("[data-share-app]");
  if (share) { shareApp(registry[share.getAttribute("data-share-app")]); return; }
  var follow = e.target.closest("[data-follow-app]");
  if (follow) { followToggle(registry[follow.getAttribute("data-follow-app")]); return; }
  var open = e.target.closest("[data-open-app]");
  if (open) {
    var id = open.getAttribute("data-open-app");
    if (!registry[id] && tracked[id]) trackedApp(tracked[id]);
    openDetail(id);
    return;
  }
  var pollVote = e.target.closest("[data-poll-vote]");
  if (pollVote) {
    var votes = communityVotes();
    votes[pollVote.getAttribute("data-poll-id")] =
      pollVote.getAttribute("data-poll-vote");
    saveJSON("foxstore-pwa-community-votes", votes);
    loadCommunity();
    toast("Voto guardado en este dispositivo.");
    return;
  }
  var shot = e.target.closest("[data-shot]");
  if (shot && state.detailId && registry[state.detailId]) {
    openShotViewer(registry[state.detailId], +shot.getAttribute("data-shot"));
    return;
  }
  var updDl = e.target.closest("[data-upd-download]");
  if (updDl) {
    var t1 = tracked[updDl.getAttribute("data-upd-download")];
    if (!t1) return;
    if (t1.latestAsset) { openDownloadModal(trackedApp(t1), t1.latestAsset); return; }
    /* Sin enlace guardado: resolverlo ahora en la fuente oficial,
       con reintentos, en vez de no hacer nada (v4.5). */
    toast("Buscando el instalador de " + t1.name + " en la fuente oficial…");
    var app1 = trackedApp(t1);
    var attempt = function (n) {
      return enrichApp(app1, { force: true }).then(function () {
        var asset = bestAsset(app1.assets, t1.os || state.os) ||
          (app1.assets && app1.assets.length
            ? sortAssets(app1.assets, assetOs(t1.os || "android"))[0] : null);
        if (asset) {
          t1.latestAsset = asset;
          t1.latestVersion = asset.version || app1.version || t1.latestVersion;
          saveTracked();
          openDownloadModal(app1, asset);
          return;
        }
        throw new Error("sin-instalador");
      }).catch(function (err) {
        if (err && err.rateLimit) { toast(rateLimitMessage(err), 9000); return; }
        if (n < 3) {
          toast("Reintentando (" + (n + 1) + " de 3): la fuente oficial tarda en responder…");
          return new Promise(function (r) { setTimeout(r, n === 1 ? 1500 : 4000); })
            .then(function () { return attempt(n + 1); });
        }
        toast(err && err.message === "sin-instalador"
          ? t1.name + " no publica un instalador para tu sistema en su última versión."
          : "No se pudo contactar con la fuente oficial de " + t1.name +
            " tras varios intentos. Revisa tu conexión e inténtalo otra vez.", 9000);
      });
    };
    attempt(1);
    return;
  }
  var skip = e.target.closest("[data-upd-skip]");
  if (skip) {
    var t2 = tracked[skip.getAttribute("data-upd-skip")];
    if (t2) {
      t2.skippedVersion = t2.latestVersion;
      t2.updateAvailable = false;
      trackHistory(t2, "Versión saltada", t2.latestVersion);
      saveTracked();
      renderUpdates();
      toast("Vale: no te avisaré de " + t2.name + " v" + t2.skippedVersion + ". La siguiente sí.");
    }
    return;
  }
  var installed = e.target.closest("[data-upd-installed]");
  if (installed) { confirmInstalled(installed.getAttribute("data-upd-installed")); return; }
  var remove = e.target.closest("[data-upd-remove]");
  if (remove) {
    var t3 = tracked[remove.getAttribute("data-upd-remove")];
    if (t3) {
      delete tracked[t3.id];
      saveTracked();
      renderUpdates();
      toast(t3.name + " ya no se vigila.");
    }
    return;
  }
  var hist = e.target.closest("[data-upd-history]");
  if (hist) {
    var hid = "hist-" + hist.getAttribute("data-upd-history").replace(/[^a-zA-Z0-9_-]/g, "_");
    var el = document.getElementById(hid);
    if (el) {
      var nowHidden = el.classList.toggle("hidden");
      hist.setAttribute("aria-expanded", nowHidden ? "false" : "true");
    }
    return;
  }
  var trNotes = e.target.closest("[data-translate-notes]");
  if (trNotes) {
    var appN = registry[trNotes.getAttribute("data-translate-notes")];
    if (!appN || !appN.notes) return;
    if (trNotes.getAttribute("data-showing") === "translated") {
      document.querySelectorAll('[data-notes-for="' + CSS.escape(appN.id) + '"]').forEach(function (p) {
        p.textContent = appN.notes.slice(0, 900);
      });
      trNotes.textContent = "Traducir notas al español";
      trNotes.setAttribute("data-showing", "original");
      return;
    }
    trNotes.disabled = true;
    trNotes.textContent = "Traduciendo…";
    translateToSpanish(appN.notes.slice(0, 2000)).then(function (r) {
      document.querySelectorAll('[data-notes-for="' + CSS.escape(appN.id) + '"]').forEach(function (p) {
        p.textContent = r.text;
      });
      document.querySelectorAll('[data-notes-note="' + CSS.escape(appN.id) + '"]').forEach(function (p) {
        p.textContent = engineLabel(r.engine, r.from);
      });
      trNotes.disabled = false;
      trNotes.textContent = "Ver original";
      trNotes.setAttribute("data-showing", "translated");
    });
    return;
  }
  var trDetail = e.target.closest("[data-translate-detail]");
  if (trDetail) { toggleDetailTranslation(trDetail); return; }
});
function toggleDetailTranslation(btn) {
  var descEl = $("detailDesc");
  var tagEl = $("detailTagline");
  var noteEl = $("translateNote");
  if (!descEl) return;
  if (btn.getAttribute("data-showing") === "translated") {
    descEl.textContent = descEl.getAttribute("data-original") || descEl.textContent;
    if (tagEl && tagEl.getAttribute("data-original")) tagEl.textContent = tagEl.getAttribute("data-original");
    btn.textContent = "Traducir al español";
    btn.setAttribute("data-showing", "original");
    if (noteEl) noteEl.textContent = "";
    return;
  }
  btn.disabled = true;
  btn.textContent = "Traduciendo…";
  var jobs = [translateToSpanish(descEl.getAttribute("data-original") || descEl.textContent)];
  if (tagEl && detectLangHeuristic(tagEl.textContent) !== "es") {
    jobs.push(translateToSpanish(tagEl.getAttribute("data-original") || tagEl.textContent));
  } else jobs.push(Promise.resolve(null));
  Promise.all(jobs).then(function (results) {
    descEl.textContent = results[0].text;
    if (tagEl && results[1]) tagEl.textContent = results[1].text;
    if (noteEl) noteEl.textContent = engineLabel(results[0].engine, results[0].from);
    btn.disabled = false;
    btn.textContent = "Ver original";
    btn.setAttribute("data-showing", "translated");
  });
}
document.addEventListener("change", function (e) {
  if (e.target.classList && e.target.classList.contains("arch-select")) {
    state.archSel = e.target.value;
    saveJSON(LS.arch, state.archSel);
    syncArchSelector();
    toast(state.archSel === "auto"
      ? "Arquitectura automática (" + (deviceArch || "la que exponga el navegador") + ")."
      : "Instaladores para arquitectura " + state.archSel + " a partir de ahora.");
    renderTrends(); renderHome(); renderRecent();
    if (state.detailId && registry[state.detailId]) {
      renderDetail(registry[state.detailId], false, true);
      refreshInstallBar(registry[state.detailId]);
    }
    return;
  }
  if (e.target.id === "autoTranslateChk") {
    uiState.autoTranslate = e.target.checked;
    saveUiState();
    toast(e.target.checked
      ? "Traducción automática activada: las descripciones que no estén en español se traducirán al abrir la ficha."
      : "Traducción automática desactivada. Seguirá el botón Traducir en cada ficha.");
    return;
  }
  if (e.target.id === "notifyRecentChk") {
    uiState.notifyRecent = e.target.checked;
    saveUiState();
    if (e.target.checked && "Notification" in window && Notification.permission === "default") {
      Notification.requestPermission();
    }
    toast(e.target.checked
      ? "Te avisaremos (si das permiso) cuando un favorito publique versión nueva."
      : "Avisos de novedades de favoritos desactivados.");
    return;
  }
  if (e.target.id === "dataSaverChk") {
    uiState.dataSaver = e.target.checked;
    saveUiState();
    toast(e.target.checked
      ? "Ahorro de datos activado: menos descargas de fondo con datos móviles."
      : "Ahorro de datos desactivado.");
  }
});
document.addEventListener("keydown", function (e) {
  var typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement && document.activeElement.tagName || "");
  if (e.key === "Escape") { closeDownloadModal(); hideTrackBanner(); return; }
  if (typing) return;
  if (e.key === "/") {
    e.preventDefault();
    $("searchInput").focus();
    return;
  }
  if (e.altKey && ["1", "2", "3", "4", "5"].indexOf(e.key) > -1) {
    e.preventDefault();
    showView(["home", "explore", "updates", "favs", "security"][+e.key - 1]);
  }
});
document.addEventListener("visibilitychange", function () {
  if (document.visibilityState === "visible") {
    checkTrackedUpdates(false);
    refreshRecent();
  }
});
window.addEventListener("online", function () {
  checkTrackedUpdates(false);
  backgroundDiscover();
});


/* =====================================================================
   FoxStore v4.2 — destacadas rotativas de portada: mezcla viva de
   recién actualizadas + novedades + tendencias + curadas, orden con
   semilla por fecha (cambia cada día y entre aperturas), respeta el
   filtro de sistema, caché instantánea + refresco silencioso.
   ===================================================================== */
var featuredState = { list: [], index: 0, timer: null, paused: false };
function dailySeed() {
  var d = new Date();
  var base = d.getFullYear() * 372 + (d.getMonth() + 1) * 31 + d.getDate();
  /* cambia también entre aperturas del mismo día, sin ser aleatorio
     en cada repintado: semilla por fecha + franja de 6 horas */
  return base * 10 + Math.floor(d.getHours() / 6);
}
function seededShuffle(list, seed) {
  var arr = list.slice(), s = seed >>> 0;
  function rnd() { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }
  for (var i = arr.length - 1; i > 0; i--) {
    var j = Math.floor(rnd() * (i + 1));
    var tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
  }
  return arr;
}
function featuredPool() {
  var pool = trendPool();
  var recent = recentApps();
  var fresh = sortApps(pool.filter(function (a) { return a.createdAt; }), "created").slice(0, 6);
  var trending = pool.slice().sort(function (a, b) { return trendScore(b) - trendScore(a); }).slice(0, 6);
  var curated = SEED.filter(function (a) { return fitsOs(a, state.os); });
  curated = seededShuffle(curated, dailySeed() + 7).slice(0, 6);
  var buckets = [recent.slice(0, 6), fresh, trending, curated];
  var mixed = interleaveBuckets(buckets);
  return seededShuffle(mixed, dailySeed()).slice(0, 8);
}
function featuredLabel(app) {
  if (app.releaseDate) return "Actualizada " + fmtDate(app.releaseDate);
  if (app.updatedAt) return "Actualizada " + fmtDate(app.updatedAt);
  if (app.createdAt) return "Nueva en GitHub · " + fmtDate(app.createdAt);
  return "Destacada";
}
function renderFeatured() {
  var box = $("featuredSection");
  if (!box) return;
  featuredState.list = featuredPool();
  if (featuredState.index >= featuredState.list.length) featuredState.index = 0;
  paintFeatured();
  startFeaturedRotation();
}
function featuredCardHtml(app) {
  var nueva = (app.releaseDate || app.updatedAt) &&
    (Date.now() - new Date(app.releaseDate || app.updatedAt).getTime()) < 30 * 86400000;
  var badges = (nueva ? '<span class="pill nueva">Nueva</span>' : "") +
    (state.os !== "all" ? '<span class="pill feat-os">Para ' + esc(osName(state.os)) + "</span>" : "");
  return '<article class="featured-card" data-app="' + esc(app.id) + '" tabindex="0" role="button" ' +
    'aria-label="Ver ficha de ' + esc(app.name) + '">' +
    '<div class="featured-main"><div class="featured-top">' + iconHtml(app) +
    '<span class="featured-eyebrow">' + esc(featuredLabel(app)) + "</span></div>" +
    "<h2>" + esc(app.name) + "</h2>" +
    "<p>" + esc(app.tag || app.desc || "") + "</p>" +
    '<div class="card-foot">' + starsHtml(app) +
    '<span class="pill src">' + esc(sourceLabel(app)) + "</span>" +
    trustPill(app) + "</div></div>" +
    (badges ? '<div class="featured-badges">' + badges + "</div>" : "") +
    '<span class="featured-cta">Ver app</span></article>';
}
function paintFeatured() {
  var box = $("featuredSection");
  if (!box) return;
  var list = featuredState.list;
  if (!list.length) { box.innerHTML = ""; return; }
  if (featuredState.index >= list.length) featuredState.index = 0;
  list.forEach(function (app) { if (!resolvedIcon(app)) resolveIcon(app); });
  /* v4.4: UNA sola portada completa que rota con fundido, sin pista
     con desplazamiento lateral: no puede quedar a mitad entre dos
     tarjetas ni cortarse por los bordes. */
  function paint() {
    var app = list[featuredState.index];
    box.innerHTML =
      '<section class="featured" aria-label="Programas destacados">' +
      '<div class="featured-single" id="featuredSingle">' +
      featuredCardHtml(app) + "</div>" +
      '<div class="featured-nav">' +
      '<span class="featured-dots" aria-hidden="true">' +
      list.map(function (_, i) {
        return '<span class="fdot' + (i === featuredState.index ? " on" : "") + '"></span>';
      }).join("") + "</span></div></section>";
    bindCards(box);
    var single = $("featuredSingle");
    var startX = null;
    single.addEventListener("touchstart", function (e) {
      featuredState.paused = true;
      startX = e.changedTouches[0].clientX;
    }, { passive: true });
    single.addEventListener("touchend", function (e) {
      var dx = e.changedTouches[0].clientX - (startX || 0);
      if (dx < -50) goTo(featuredState.index + 1);
      else if (dx > 50) goTo(featuredState.index - 1);
      setTimeout(function () { featuredState.paused = false; }, 4000);
    }, { passive: true });
    single.addEventListener("mouseenter", function () { featuredState.paused = true; });
    single.addEventListener("mouseleave", function () { featuredState.paused = false; });
  }
  function goTo(i) {
    featuredState.index = ((i % list.length) + list.length) % list.length;
    paint();
  }
  featuredState.goTo = goTo;
  paint();
}
function startFeaturedRotation() {
  if (featuredState.timer) clearInterval(featuredState.timer);
  if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  featuredState.timer = setInterval(function () {
    if (featuredState.paused || document.hidden || state.detailId) return;
    if (!featuredState.list.length || state.view !== "home" || !featuredState.goTo) return;
    if (!$("view-search").classList.contains("hidden")) return;
    featuredState.goTo(featuredState.index + 1, true);
  }, 6000);
}

/* ---------------- enlaces de la interfaz v4.2 ---------------- */
(function bindV42() {
  var moreBtn = $("discoverMoreBtn");
  if (moreBtn) moreBtn.addEventListener("click", function () {
    discoverInto($("discoverGrid"), state.os, null, true);
  });
  var checkBtn = $("checkUpdatesBtn");
  if (checkBtn) checkBtn.addEventListener("click", function () { checkTrackedUpdates(true); });
  /* Ajustes de notificaciones inteligentes (v4.5) */
  (function () {
    var p = smartPrefs();
    var fields = [
      ["smartEnabled", "enabled", "checkbox"],
      ["smartQuiet", "quiet", "checkbox"],
      ["smartWeekly", "weekly", "checkbox"],
      ["smartQuietStart", "quietStart", "number"],
      ["smartQuietEnd", "quietEnd", "number"]
    ];
    fields.forEach(function (f) {
      var el = $(f[0]);
      if (!el) return;
      if (f[2] === "checkbox") el.checked = !!p[f[1]];
      else el.value = p[f[1]];
      el.addEventListener("change", function () {
        var prefs = smartPrefs();
        prefs[f[1]] = f[2] === "checkbox"
          ? el.checked
          : Math.max(0, Math.min(23, parseInt(el.value, 10) || 0));
        saveSmartPrefs(prefs);
        toast("Ajuste de notificaciones guardado.");
      });
    });
  })();
  var notifBtn = $("notifBtn");
  if (notifBtn) notifBtn.addEventListener("click", function () {
    if (!("Notification" in window)) return;
    Notification.requestPermission().then(function (perm) {
      renderUpdates();
      toast(perm === "granted"
        ? "Notificaciones activadas: te avisaremos de versiones nuevas de lo que sigues."
        : "Sin permiso de notificaciones: las verás igualmente en esta sección.");
      if (perm === "granted") registerPeriodicSync();
    });
  });
  var manualForm = $("manualForm");
  if (manualForm) {
    var manualOs = $("manualOs");
    if (manualOs && detectedOs !== "all" && detectedOs !== "ios") manualOs.value = detectedOs;
    manualForm.addEventListener("submit", function (e) {
      e.preventDefault();
      addManualTracked($("manualName").value, $("manualVersion").value, $("manualOs").value)
        .then(function () { manualForm.reset(); if (manualOs && detectedOs !== "all") manualOs.value = detectedOs; });
    });
  }
  var clearHist = $("clearHistoryBtn");
  if (clearHist) clearHist.addEventListener("click", function () {
    historyStore.downloads = [];
    historyStore.views = [];
    saveHistory();
    renderHistory();
    toast("Historial borrado de este dispositivo.");
  });
  var reportBtn = $("securityReportBtn");
  if (reportBtn) reportBtn.addEventListener("click", downloadSecurityReport);
  document.querySelectorAll("[data-textsize]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var pct = +btn.getAttribute("data-textsize");
      saveJSON(LS.textSize, pct);
      applyTextSize(pct);
    });
  });
  var trackInstalled = $("trackInstalledBtn");
  if (trackInstalled) trackInstalled.addEventListener("click", function () {
    var id = $("trackBanner").getAttribute("data-track-id");
    if (id) confirmInstalled(id);
  });
  var trackLater = $("trackLaterBtn");
  if (trackLater) trackLater.addEventListener("click", function () {
    hideTrackBanner();
    toast("Vale: queda como «descargado» en Actualizaciones para confirmarlo cuando quieras.");
  });
})();

/* ---------------- arranque ----------------
   Primera pintura instantánea desde semilla + índice local (sin red).
   Explorar/Favoritos/Actualizaciones se pintan al abrirlos. El resto
   (arquitectura fina, comprobación de actualizaciones, descubrimiento
   de fondo si toca) va después, en tiempo ocioso y con presupuestos. */
(function init() {
  applyTheme();
  applyTextSize(loadJSON(LS.textSize, 100));
  var ui = loadJSON(LS.ui, {});
  if (ui.cat && (ui.cat === "all" || CATS.some(function (c) { return c.id === ui.cat; }))) state.cat = ui.cat;
  renderOsChips();
  renderSortControls();
  renderHero();
  renderChips($("catChips"));
  renderChips($("catChips2"));
  renderTrends();
  renderHome();
  renderFeatured();
  renderRecent();
  renderTopics();
  renderFavBadges();
  renderUpdateBadges();
  syncArchSelector();
  var localDisc = indexAppsForOs(state.os);
  if (localDisc.length) {
    $("discoverGrid").innerHTML = groupedHtml(localDisc.slice(0, 16), 8);
    bindCards($("discoverGrid"));
    var mb = $("discoverMoreBtn");
    if (mb) mb.classList.remove("hidden");
  }
  $("discoverTitle").textContent = state.os === "all"
    ? "Descubrir en GitHub" : "Descubrir para " + osName(state.os) + " en GitHub";
  $("izzyBtn").classList.toggle("hidden",
    !(state.os === "android" || state.os === "harmonyos" || state.os === "all"));
  if (ui.view && ["explore", "favs", "updates", "security"].indexOf(ui.view) > -1) {
    showView(ui.view);
  }
  var vf = $("appVersion");
  requestAnimationFrame(function () {
    perfFirstPaintMs = Math.round(((window.performance && performance.now) ? performance.now() : Date.now()) - PERF_T0);
    try { console.info("[FoxStore] primera pintura (semilla+índice local): " + perfFirstPaintMs + " ms · programas conocidos: " + Object.keys(registry).length); } catch (e) {}
    if (vf) vf.textContent = "FoxStore v" + APP_VERSION +
      " · se actualiza sola cuando hay una versión nueva · primera pintura: " + perfFirstPaintMs + " ms";
  });
  onlineStatus("Catálogo guardado listo.");
  if (location.hash === "#actualizaciones") showView("updates");
  var idle = window.requestIdleCallback || function (fn) { return setTimeout(fn, 600); };
  loadCommunity();
  idle(function () {
    refineArch();
    checkTrackedUpdates(false);
    backgroundDiscover();
    registerPeriodicSync();
    maybeAskPendingInstall();
  });
})();

/* v4.9: cabecera estable, ya no se oculta (causaba saltos) */
