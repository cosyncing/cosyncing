<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
            srcset="apps/client/assets/brand/source/cosyncing-lockup-stacked-reverse.svg">
    <img src="apps/client/assets/brand/source/cosyncing-lockup-stacked.svg"
         alt="cosyncing" width="280">
  </picture>
</p>

<p align="center"><b>Del CLI a la interfaz gráfica, en directo y sincronizado</b></p>

<p align="center">
  <a href="https://cosyncing.com/es/#sync">
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/sync/sync-demo-dark.gif">
      <img src="https://cosyncing.com/assets/sync/sync-demo-light.gif"
           alt="la aplicación cosyncing y el CLI del agente sincronizados durante una toma de control y una solicitud de permiso" width="830">
    </picture>
  </a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)"
            srcset="apps/client/assets/brand/marketing/social-banner-es-1280x640.png">
    <img src="apps/client/assets/brand/marketing/social-banner-light-es-1280x640.png"
         alt="Programa donde sea. Sincroniza en todas partes. Tus agentes siguen trabajando. Tú sigues avanzando."
         width="830">
  </picture>
</p>

<p align="center">
  <a href="https://cosyncing.com/es/">Sitio web</a> ·
  <a href="#instalación">Instalación</a> ·
  <a href="#cliente">Cliente</a> ·
  <a href="docs/README.md">Documentación</a> ·
  <a href="docs/CONTRIBUTING.md">Contribuir</a> ·
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a>
</p>

---

Sincroniza y controla tus agentes: del CLI a la interfaz gráfica, del escritorio al móvil. Retoma el
trabajo justo donde lo dejaste, estés donde estés. cosyncing mantiene tus agentes de programación
sincronizados dentro de tu propia red.

El broker se ejecuta en la máquina donde trabajan tus agentes. Observa sus sesiones y sirve un
cliente que las muestra todas, agrupadas por proyecto, con su transcripción, sus diferencias, sus
comandos y cualquier pregunta que esté esperando por ti. Puedes leer una sesión, responder una
pregunta o tomar el control. No hay que crear ninguna cuenta ni hay ningún servicio alojado entre el
cliente y el broker.

## Agentes compatibles

<p>
  <a href="https://www.claude.com/product/claude-code" title="Claude Code"><img src="docs/assets/agents/pills/claude.png" alt="Claude Code" height="34"></a>
  <a href="https://openai.com/codex/" title="Codex"><img src="docs/assets/agents/pills/codex.png" alt="Codex" height="34"></a>
  <a href="https://opencode.ai/" title="OpenCode"><img src="docs/assets/agents/pills/opencode.png" alt="OpenCode" height="34"></a>
  <a href="https://pi.dev/" title="Pi"><img src="docs/assets/agents/pills/pi.png" alt="Pi" height="34"></a>
  <a href="https://www.kimi.com/code" title="Kimi CLI"><img src="docs/assets/agents/pills/kimi.png" alt="Kimi CLI" height="34"></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness" title="DeepSeek Harness"><img src="docs/assets/agents/pills/dsh.png" alt="DeepSeek Harness" height="34"></a>
  <a href="https://antigravity.google/" title="Antigravity"><img src="docs/assets/agents/pills/antigravity.png" alt="Antigravity" height="34"></a>
  <a href="https://github.com/can1357/oh-my-pi" title="omp (oh-my-pi)"><img src="docs/assets/agents/pills/omp.svg" alt="omp (oh-my-pi)" height="34"></a>
  <a href="https://reasonix.io/" title="Reasonix"><img src="docs/assets/agents/pills/reasonix.svg" alt="Reasonix" height="34"></a>
  <a href="https://grok.com/" title="Grok Build"><img src="docs/assets/agents/pills/grok.svg" alt="Grok Build" height="34"></a>
  <a href="https://cline.bot/" title="Cline"><img src="docs/assets/agents/pills/cline.svg" alt="Cline" height="34"></a>
  <a href="https://kilocode.ai/" title="Kilo Code"><img src="docs/assets/agents/pills/kilocode.svg" alt="Kilo Code" height="34"></a>
</p>

Un solo protocolo cubre los doce. Lo que puedes controlar cambia según el agente: con el mod de Claude que
instala la configuración, una sesión de Claude Code en tu propia terminal se sincroniza con la app en ambos
sentidos, incluidas las aprobaciones; sin el mod se abre en solo lectura hasta que tomas el control. Consulta la
[configuración de agentes compatibles](docs/supported_agents/README.md) para versiones e instalación,
y el [soporte de adaptadores](docs/protocol/adapter-support.md) para la tabla de capacidades.

Los clientes en primer plano pueden unirse a la misma sesión de Codex, Pi, omp o Reasonix que controla el broker sin
lanzar un segundo Resume nativo. Una sesión de Claude Code sin el mod mantiene su flujo de Observar/Tomar el
control en otro cliente, y OpenCode mantiene su comportamiento compartido en vivo. Las conexiones de observación en
segundo plano siguen siendo de solo lectura.

**Experimental:** hay ocho adaptadores provisionales para quienes trabajan desde el código fuente.
[Kimi Code](docs/supported_agents/kimi.md)
observa en solo lectura todas las sesiones de un servidor `kimi web`, controla las que creó cosyncing
—mensajes, aprobaciones, elección de modelo, modos de aprobación y modo plan— y toma el control de las
demás de forma explícita. [DeepSeek Harness](docs/supported_agents/dsh.md) se conecta a un host
`dsh web` y da a los clientes activos en primer plano una transcripción compartida y una superficie de
control, con elección de modelo y de esfuerzo de razonamiento, ajustes de permisos, los propios
comandos de barra del host y adjuntos de imagen. Con un host 0.2 también admite otros archivos,
bifurca sesiones y abre en solo lectura las sesiones de subagentes; las suscripciones residentes en
segundo plano y parte de la presentación de mensajes quedan pendientes.
[Antigravity](docs/supported_agents/antigravity.md) lee el almacén de conversaciones del propio CLI
de Antigravity —sin servidor de por medio—, reproduce cada conversación en solo lectura y la controla
a través de un proceso hijo `agy` propiedad del broker; dos clientes pueden compartir un Drive, y una
escritura desde la terminal devuelve la sesión.
[omp](docs/supported_agents/omp.md) usa su propio puente empaquetado y dialecto RPC para descubrir
sesiones, sincronizarlas en vivo, enviar mensajes, resolver aprobaciones, ejecutar comandos, elegir
modelos, adjuntar archivos y crear sesiones. [Reasonix](docs/supported_agents/reasonix.md) observa su
almacén local acotado y reanuda mediante un proceso ACP del broker que arranca bajo demanda; los
clientes comparten un solo escritor, que puede cambiar de modelo, enviar archivos del espacio de
trabajo y responder a las preguntas de Reasonix, y los subagentes terminados aparecen como sesiones
hijas de solo lectura. [Grok Build](docs/supported_agents/grok-build.md) observa su almacén local
acotado y, a partir de 1.0.13, añade creación y Resume ACP autenticados propiedad del broker,
mensajes, aprobaciones, comandos, controles de modelo, esfuerzo y modo, imágenes y archivos y las
preguntas de Grok, con cambio de nombre y bifurcación nativos para las sesiones que creó cosyncing.
[Cline](docs/supported_agents/cline.md) mantiene en solo lectura instantáneas acotadas de sesiones
principales y subagentes del perfil predeterminado, mientras que las sesiones creadas en la app usan
un Hub aislado propiedad del broker para crear y reanudar, enviar mensajes con imágenes y archivos,
detener, aprobar, responder a las preguntas de Cline, elegir modelo y modo al crear, cambiar a otro
modelo del mismo proveedor y compartir el Drive. La entrega a la terminal por id exacto sigue separada de
ese escritor. [Kilo Code](docs/supported_agents/kilocode.md) observa instantáneas acotadas de SQLite
local y, a partir de 7.4.23, añade creación y Drive autenticados, aprobaciones y modos de aprobación,
elección de modelo, archivos, cambio de nombre, bifurcación y exportación a través de un host propiedad
del broker en el puerto de loopback dedicado 4097, y muestra las llamadas a herramientas de Kilo; desde
7.5.16 una sesión puede reanudarse en la terminal de Kilo como un proceso aparte. Ni Reasonix, ni Grok
Build, ni Cline, ni Kilo Code admiten la sincronización real con terminal.

Ninguno necesita un indicador de despliegue. Los dos adaptadores con servidor tampoco necesitan una
terminal abierta: un servicio cosyncing instalado
arranca un host si no hay ninguno en marcha, reinicia el que se cae y detiene solo el que él mismo
inició. Un host que hayas arrancado tú nunca se detiene, se sustituye ni se reconfigura, y la
configuración nombra ambos hosts antes de que aceptes gestionarlos. Instala DeepSeek Harness de forma
global con `npm install -g @deepseek-ai/dsh@0.2.0-rc.2`: cosyncing busca `dsh` en tu PATH, así que con una
instalación solo por `npx` puede comunicarse con él, pero nunca arrancarlo ni comprobar su versión.
Consulta la [configuración de agentes compatibles](docs/supported_agents/README.md) para ambos hosts.

## Requisitos previos

El servidor usa [Bun](https://bun.sh) 1.4.3 o posterior. Los instaladores de un solo comando lo
instalan cuando hace falta; no se requiere Node.js/npm.
El broker es local por omisión. Para usarlo entre dispositivos hace
falta un proxy, un túnel, una VPN, una red mallada u otro
[método de conectividad gestionado por ti](docs/connectivity/README.md). Para una ruta privada
sencilla, mira [Tailscale Serve](docs/connectivity/tailscale-serve.md); para una red superpuesta que
gestiones tú, [WireGuard o EasyTier](docs/connectivity/wireguard-easytier.md). Después de
`cosyncing setup` también puedes pasarle
`https://github.com/cosyncing/cosyncing/tree/main/docs/connectivity` a un agente de programación y
pedirle que configure el método que elijas manteniendo el broker atado a loopback.
[Tokdash](https://github.com/JingbiaoMei/tokdash) es opcional, pero muy recomendable para seguir el
consumo y recibir avisos.

Consulta los [requisitos de instalación](docs/installation/prerequisites.md) para los comandos de
Linux y macOS, las notas de WSL y la configuración de Tokdash.

## Instalación

El paquete contiene un único paquete de aplicación JavaScript y el cliente web. Los hosts de broker
admitidos son Linux x64, Linux arm64, macOS con Apple Silicon y Windows x64. Windows ARM64 todavía no
está homologado y el broker lo rechaza, incluido un proceso x64 emulado sobre ARM64.

Antes de configurar, instala solo los agentes que uses; consulta
[configuración de agentes y comprobación del PATH](docs/supported_agents/README.md#preflight).

Instala la versión actual con un solo comando:

Linux / macOS con Apple Silicon:

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://cosyncing.com/install.sh | sh
```

Windows x64 (PowerShell):

```powershell
powershell -NoProfile -c "irm https://cosyncing.com/install.ps1 | iex"
```

Windows 11 x64 es compatible. Windows 10 no es compatible: Microsoft Defender puede clasificar el
instalador como troyano; no desactives Defender para forzar la instalación.

El instalador verifica la versión, instala el broker y un cliente de escritorio compatible,
y después ejecuta la configuración interactiva y empareja el cliente. Linux sin entorno gráfico
y Linux arm64 reciben solo el servidor. Bun se instala si hace falta; no se requiere Node.js/npm.
Consulta la [guía del instalador](docs/installation/script-install.md) para instalar solo el servidor,
realizar una instalación desatendida o actualizar mediante el canal firmado.

La distribución por npm terminó en **0.6.6**; usa los instaladores anteriores para nuevas instalaciones o para [migrar](docs/installation/script-install.md#npm-installations).

### Después de configurar

`cosy pair --broker-url https://cosy.example.com` incluye ese origen accesible por el cliente en un
código QR de un solo uso válido cinco minutos. La URL no se guarda ni se comprueba. Omite el
parámetro si el cliente ya conoce la URL de su broker y solo quieres una oferta de autenticación.
Consulta el [selector de conectividad](docs/connectivity/README.md). Escanea el QR desde un cliente
para darle acceso; `cosy devices list` muestra los dispositivos emparejados y
`cosy devices revoke <id>` revoca uno.

Después de la configuración, `cosy doctor` diagnostica la máquina sin modificarla y `cosy status`
resume la instalación, el servicio, los agentes y las sesiones.

## Cliente

Tu propio broker sirve la aplicación web de Flutter incluida en `/cosy/`; no descarga código de
aplicación de un tercero en tiempo de ejecución. La configuración imprime la URL: ábrela en cualquier
navegador que pueda llegar al broker. Los clientes de Android y de escritorio están en
[GitHub Releases](https://github.com/cosyncing/cosyncing/releases?q=%22cosyncing%20client%22). El cliente de iOS llegará
más adelante por TestFlight.

La aplicación de escritorio usa Electron y está disponible para Windows 11 x64
(instalador o ZIP portátil), Mac con Apple Silicon (DMG o ZIP) y Linux x64
(tar.gz). Linux requiere un entorno gráfico, GTK 3, NSS y ALSA. Consulta los
[requisitos de escritorio](docs/installation/prerequisites.md#desktop-app)
para guardar las credenciales y usar la zona de aislamiento de Chromium.

<p align="center">
  <a href="https://cosyncing.com/es/demo/">
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/shots/demo/real/dark/workspace.png">
      <img src="https://cosyncing.com/assets/shots/demo/real/light/workspace.png"
           alt="espacio de trabajo apaisado de cosyncing con la lista de sesiones junto a una conversación en directo" width="620">
    </picture>
    <picture>
      <source media="(prefers-color-scheme: dark)"
              srcset="https://cosyncing.com/assets/shots/demo/real/dark/sessions.png">
      <img src="https://cosyncing.com/assets/shots/demo/real/light/sessions.png"
           alt="cliente vertical de cosyncing con las sesiones agrupadas por proyecto y su estado en vivo" width="180">
    </picture>
  </a>
</p>

**Servidor** — el broker se ejecuta en:

<p>
  <img alt="macOS on Apple Silicon" src="https://img.shields.io/badge/macOS-Apple%20Silicon-0F766E?logo=apple&logoColor=white">
  <img alt="Windows x64" src="https://img.shields.io/badge/Windows-x64-0F766E?logo=windows&logoColor=white">
  <img alt="Linux x64 and arm64" src="https://img.shields.io/badge/Linux-x64%20%C2%B7%20arm64-0F766E?logo=linux&logoColor=white">
</p>

**Clientes** — el árbol de código y CI cubren seis plataformas:

<p>
  <img alt="Android" src="https://img.shields.io/badge/Android-3DDC84?logo=android&logoColor=white">
  <img alt="iOS" src="https://img.shields.io/badge/iOS-0D96F6?logo=apple&logoColor=white">
  <img alt="Linux" src="https://img.shields.io/badge/Linux-FCC624?logo=linux&logoColor=black">
  <img alt="macOS" src="https://img.shields.io/badge/macOS-6E6E73?logo=apple&logoColor=white">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-0078D4">
  <img alt="Web" src="https://img.shields.io/badge/Web-E34F26?logo=html5&logoColor=white">
</p>

Esta versión aloja el broker de forma nativa en Windows x64. Windows ARM64 no: todavía no está
homologado y el broker lo rechaza en lugar de ejecutarse sin verificar, incluido un proceso x64 emulado
sobre ARM64, que se declara x64, por lo que el broker le pregunta a Windows cuál es la máquina real.
Alojar el servidor en macOS con Intel sigue sin admitirse. WSL también sigue admitido, como host Linux;
si te quedas en WSL, el software de conectividad que reenvía el loopback del broker debe ejecutarse
donde pueda alcanzarlo, así que consulta las guías de cada método.

## Privacidad y seguridad

El broker se ejecuta en tu máquina, con tu cuenta. Su estado se guarda ahí y el contenido de las
sesiones se envía solo a clientes autenticados, por la red que tú elijas. cosyncing no opera ningún
servicio alojado en esa ruta y no incluye telemetría de analítica ni de publicidad. Las funciones
opcionales contactan únicamente con los servicios que nombran, como los datos de consumo locales de
Tokdash. cosyncing no configura ni contacta con proveedores de conectividad: cualquier proxy, túnel,
VPN o red mallada es cosa tuya. Ejecuta `cosy update` para actualizar el broker y el cliente de escritorio registrados por el instalador.

Informa de las vulnerabilidades por el canal privado de GitHub, según [SECURITY.md](SECURITY.md).

## Estructura del repositorio

- `packages/typescript/` — broker, propietario del contrato de red, adaptadores de agentes,
  transporte y criptografía.
- `packages/dart/` — contrato del cliente, transporte, adaptador de Flutter y criptografía.
- `apps/desktop/` — Aplicación de escritorio con Electron para Windows, macOS y Linux.
- `apps/client/` — Flutter para Android, iOS y la web, con los lanzadores de escritorio anteriores.
- `contracts/generated/` — instantánea aplanada del contrato del cliente, propiedad del broker.
- `apps/poc-ui/` — interfaz de prueba de concepto, no destinada a producción, que se conserva para
  las pruebas deterministas del broker.

## Desarrollo

El repositorio fija Flutter 3.44.9 en `.fvmrc` y Bun 1.4.5 en `package.json`. Ejecuta los comandos
desde la raíz del repositorio.

```bash
bun install --frozen-lockfile
bun run client:pub-get
bun run typecheck
bun run client:analyze
bun run client:test
```

Regenera los contratos de cliente que pertenecen al broker con `bun run contract:generate`. CI
ejecuta `bun run contract:check` y falla si la instantánea está desactualizada.

Empieza por [docs/README.md](docs/README.md) y
[build and test](docs/development/build-test.md). Lee [CONTRIBUTING.md](docs/CONTRIBUTING.md) y
[CODE_OF_CONDUCT.md](docs/CODE_OF_CONDUCT.md) antes de proponer un cambio; las contribuciones usan
fork y pull request, y cada commit necesita la firma de `git commit -s`. Las preguntas de uso van a
GitHub Discussions y los fallos reproducibles a GitHub Issues; consulta
[SUPPORT.md](docs/SUPPORT.md). Las instalaciones que vienen de un cliente anterior empiezan desde
cero; consulta [local data and upgrades](docs/development/data-and-upgrades.md).
(La documentación para quienes contribuyen está por ahora solo en inglés.)

## Licencia

El código propio se publica bajo la licencia Apache 2.0. Consulta [LICENSE](LICENSE) y
[NOTICE](NOTICE).
