# Arquitectura de opencode (v2)

> Documento verificado contra el código fuente en `2.0.32` @ commit `050fa302b6` (rama `dev`, 2026-10). Cada sección cita las rutas concretas que la respaldan; la metodología de construcción y los comandos de verificación se listan al final.

opencode es una herramienta de desarrollo asistida por IA (agente de coding). La arquitectura v2 es un **monorepo Bun** de ~40 paquetes implementados sobre **Effect 4**, con el dominio central —las sesiones como agregados de *event sourcing*— aislado tras una **API HTTP canónica declarada en Protocol y generada en código** para todos los clientes.

---

## 1. Estructura del monorepo e inventario de paquetes

Workspace **Bun** (`packageManager: bun@1.4.2`, versión `2.0.32`) definido por los globos de `workspaces.packages` en la raíz (`package.json:38-45`):

```
packages/*  packages/plugins/*  services/*  packages/console/*  packages/stats/*
```

Organización por capa (nombres reales de paquete, todos bajo `packages/` salvo donde se indique):

| Capa | Paquetes | Rol |
|---|---|---|
| Fundamentos | `schema`, `util` | `schema`: tipos/esquemas del dominio (hoja del grafo). `util`: telemetry OpenTelemetry, spawn, globs, infra de Effect. |
| Dominio | `protocol`, `core`, `ai`, `codemode` | Contrato HTTP; motor de sesiones/eventos/tools/MCP; proveedores LLM (Vercel AI SDK + credenciales AWS/GCP); sandbox JS con acorn. |
| Transporte/API | `server`, `client`, `httpapi-codegen`, `sdk`, `simulation` | Montaje HTTP+SSE del API canónico; cliente generado (promise/solid/effect); compilador de clientes a partir del `HttpApi`; SDK embebido; simulación/qa. |
| UI | `tui`, `app`, `session-ui`, `gui-extensions`, `ui`, `theme`, `storybook`, `desktop` | TUI OpenTUI/Solid; web app Solid; componentes de sesión compartidos; extensiones UI plugueables; primitivas; temas (tokens semánticos); Storybook para tests de componentes; shell Electron. |
| Extensibilidad / soporte | `plugin`, `plugin-browser`, `latex`, `merman`, `http-recorder`, `posts`, `web`, `function`, `script` | Interfaz y host de plugins; host para contextos navegador; render LaTeX/Mermaid en TUI; grabación HTTP; blog; docs Astro (Starlight); función cloud; scripts internos. |
| Anidados / otros | `plugins/figma`, `console/{app,core,function,mail,resource,support}`, `stats/app`; `sdks/vscode`; `services/{changelog,files,update,www}` | Plugins concretos; apps internas de consola y estadísticas; extensión VS Code; servicios auxiliares cloud. |

Además en la raíz: `infra/` + `sst.config.ts` (despliegue SST), `nix/flake.nix` (entorno de desarrollo reproducible), `script/` (release, lint, ast-grep, generación), `specs/`, `patches/` (dependencias parcheadas).

**Nota — código legado:** `packages/opencode` **no** es un workspace (carece de `package.json`). Contiene la fuente de la generación anterior (`acp/cli/plugin/provider/server/session`) conservada como referencia durante la migración a v2; el último commit que lo tocó es precisamente una migración "plugins to v2" (verificable con `git log -- packages/opencode`).

---

## 2. Dirección de dependencias entre paquetes

Regla de diseño (`AGENTS.md`, sección *Your Model* del repo): *"Keep runtime dependencies directed from Schema to Core and Protocol, then from Core and Protocol to Server. Client runtime code may depend on Schema and Protocol but never Core or Server; `sdk` composes Client, Core, and Server."*

Verificada extrayendo `dependencies` de cada `package.json`: el grafo real coincide **exactamente** con la regla.

```mermaid
graph LR
  schema[schema<br/>hoja del grafo] --> protocol[protocol]
  schema --> core[core]
  util[util] --> core
  ai[ai] --> core
  codemode[codemode] --> core
  plugin[plugin / plugin-browser] --> core
  protocol --> server[server]
  core --> server
  simulation[simulation] --> server
  schema --> client[client]
  protocol --> client
  httpapi-codegen -.codegen devDep.-> client
  client --> sdk[sdk]
  core --> sdk
  server --> sdk
```

Detalles verificados:

- **`@opencode/schema`**: cero dependencias internas (solo `effect` + `@standard-schema/spec`). Es la hoja del grafo y el único lugar donde viven los esquemas de dominio (`packages/schema/src/*`: session, agent, model, prompt, mcp…).
- **`@opencode/protocol`** → `{schema, effect}`.
- **`@opencode/core`** → `{ai, codemode, plugin, plugin-browser, schema, util}` + `drizzle-orm`, client MCP (`@modelcontextprotocol/client|core`), pty, tree-sitter. No depende de Protocol ni de Server.
- **`@opencode/server`** → `{core, protocol, simulation, schema, util}`: compone Core y Protocol hacia arriba.
- **`@opencode/client`** → **solo** `{schema, protocol}`, más `httpapi-codegen` como *devDependency* (codegen). Nunca importa Core ni Server (comentario explícito en `packages/client/src/effect/index.ts`).
- **`@opencode/sdk`** → `{client, core, plugin, schema, server, util}`: la única composición legítima de client+core+server.

---

## 3. Superficie pública: Protocol / HttpApi / codegen / SDK

### 3.1 Protocol posee el contrato canónico

El único dueño del contrato HTTP es `@opencode/protocol`, vía Effect `HttpApi`:

- Tabla de rutas canónica: `packages/protocol/src/api.ts:161` — `HttpApi.make("server")` + todos los grupos + middlewares.
- Grupos de endpoints declarativos (~32 ficheros) en `packages/protocol/src/groups/*.ts`: session, message, permission, location, agent, model, provider, mcp, fs, pty/persistentPty (incl. terminal), shell, credential, integration (oauth/wellknown…), project, worktree, vcs, websearch, plugin, skill, command, form, config, generate.text, voice.session, event, `rpc.call` (`POST /api/rpc/:rpcID/:method`, `groups/rpc.ts:14`), debug.location, migration.v1.status.
- Middlewares declarados por Protocol: `Authorization` y `SchemaErrorMiddleware` (`packages/protocol/src/middleware/{authorization,schema-error}.ts`). Comentario de diseño en `api.ts`: *"Protocol owns middleware placement, while Server injects concrete keys so Core service identities stay downstream."*
- Para codegen del cliente existe una instancia espejo con middlewares solo-identidad: `ClientApi` + mapa nombre-grupo → nombre-cliente (`packages/protocol/src/client.ts`).

### 3.2 Ensamblaje del server

El server **no redeclara rutas**: consume el API y lo monta con capas concretas.

- Consumo del API: `makeDefaultApi({ locationMiddleware, formLocationMiddleware, sessionLocationMiddleware })` en `packages/server/src/api.ts`.
- Montaje: `HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" })` + `Layer.provide` de handlers, location, authorization y schema-error (`packages/server/src/routes.ts`; variante embebida `createEmbeddedRoutes`).
- Handlers: un único grafo `Layer.mergeAll(ServerHandler, DebugHandler, … SessionHandler, … EventHandler)` en `packages/server/src/handlers.ts`, con un handler por grupo bajo `handlers/<dominio>.ts`.
- Bootstrap/proceso: `ServerProcess.start` + `listen({ hostname, port })` en `packages/server/src/process.ts`.
- **Eventos (SSE)**: endpoint `GET /api/event` declarado como stream SSE en `groups/event.ts`; lo sirve `EventHandler` sobre el servicio `EventFeed` (`packages/server/src/handlers/event.ts`, headers SSE + heartbeat 15 s). Mecánica de fan-out en `packages/server/src/event-feed.ts`: framing `data: {json}\n\n` y colas por suscriptor `Queue.dropping(4096)` — el stream es **volátil por contrato**: un consumidor lento recibe `SubscriberOverflowError` y su stream falla.
- **Auth**: password Basic opcional + cookie de sesión HMAC firmada con TTL de 30 días (`opencode_session_<port>`), verificada en `packages/server/src/auth.ts`.

### 3.3 Codegen del cliente (`bun run generate`)

El input de la generación **no es un documento OpenAPI, es el propio objeto `HttpApi`**:

- Script: `packages/client/script/build.ts` — importa `ClientApi`, `groupNames` y listas de omisión desde `@opencode/protocol/client` y ejecuta (líneas 45-46):
  ```ts
  const promiseContract = compile(ClientApi, { groupNames, omitEndpoints: promiseOmitEndpoints })
  const effectContract  = compile(ClientApi, { groupNames, omitEndpoints: effectOmitEndpoints })
  ```
  El compilador es `@opencode/httpapi-codegen` (`packages/httpapi-codegen/src/index.ts`), que refleja el API con `HttpApi.reflect(api)` y normaliza params/query/headers/payload/success/errors por endpoint. Omisiones conocidas: `pty.connect`, `persistentPty.connect` (promise) y además `fs.read/fs.write` en la variante Effect (`packages/protocol/src/client.ts`).
- Salidas (tres escrituras, cada una con manifiesto `.httpapi-codegen.json`): `src/promise/generated` (client ~2300 líneas + types ~6900), `src/effect/generated`, y `src/effect/api` (formas Input/Output). Encabezado en los archivos: *"Generated by @opencode/httpapi-codegen. Do not edit."*
- Capas manuales **por encima** del código generado, una por estilo de consumo — promise (`promise/{client,service,rpc}.ts`), solid (estado reactivo sobre la conexión: `solid/{connection,data,pty,usage,index}.ts`) y effect (`effect/client.ts`, inyecta `HttpClient`, headers RPC y re-expone `event.subscribe` como stream compartido). Export map público en `packages/client/package.json`: `.`, `./promise`, `./promise/api`, `./service`, `./solid`, `./effect`, `./effect/api`, `./effect/service`.
- **Guard de deriva**: el script `check:generated` regenera y exige `git diff --exit-code` sobre los tres destinos. Regla del repo: nunca editar a mano archivos generados; tras cambiar la superficie pública o el HttpApi del server, correr `bun run generate` desde `packages/client`.

### 3.4 SDK embebido (`@opencode/sdk`)

El SDK compone client + core + server tras una frontera de red real dentro del proceso:

- `OpenCode.create(...)` en `packages/sdk/src/opencode.ts` / `sdk/src/promise.ts`: crea un **host embebido** que monta las rutas reales del server (`createEmbeddedRoutes` de `@opencode/server/routes`) con SQLite en memoria, lanza el recovery de sesiones suspendidas (`SessionRestart.resumeSuspendedSessions`) y expone también servicios Core directos; luego construye un cliente normal que habla contra ese host a través de una boundary `fetch` en `baseUrl: "http://opencode.local"` (implementación del host en `packages/sdk/src/internal/host.ts`).
- Resultado: las variantes promise/effect/solid del SDK comparten exactamente la misma superficie HTTP que el servidor remoto — no hay API paralela.

---

## 4. Session Core: event sourcing sobre SQLite

El dominio es un agregado por sesión (`sessionID`) cuyo estado se deriva de un log de eventos durables en SQLite (Drizzle).

### 4.1 Eventos durables

Definidos con `Event.durable({ aggregate: "sessionID", version })` en **`packages/schema/src/session-event.ts`** (re-exportado por Core desde `core/src/session/event.ts`). Familias observadas, con líneas de referencia:

| Familia | Tipos representativos |
|---|---|
| Ciclo de vida | `session.created`(49), `agent.selected`, `model.selected`, `moved`, `renamed`, `metadata.updated`, `permissions`, `viewed`, `deleted`(178), `forked`(188) |
| Inbox | `inbox.enqueued`(216), `inbox.delivered`(209), `inbox.cancelled`(226), `inbox.delivery.changed`(233) |
| Ejecución | `execution.started / succeeded / failed / interrupted` (ns `Execution`, 239-254) |
| Paso/modelo | `step.started/streamed/ended/failed`(330-373), `text.*`(393-416), `reasoning.*`(431-455), `tool.input.*/called/progress/success/failed`(477-552), `retry.scheduled`(570) |
| Contenido | `message.content.updated`(144), `usage.recorded/updated`(156/168), `instructions.updated`, `synthetic`, `skill.activated`, `shell.started/ended` |
| Compaction / revert | `compaction.started/delta/ended/failed`(584-624), `revert.staged/cleared/committed`(640-646) |

### 4.2 Commit atómico: Bus + proyectores

El log es el servicio **`Bus`** (`packages/core/src/bus.ts`). Cada evento durable se commita en **una sola transacción SQLite**:

1. Lock por agregado (`durableLocks.withLock(aggregateID)`);
2. Asignación de `seq` a partir de la tabla `event_sequence`;
3. Ejecución de los **proyectores registrados** para ese tipo *dentro* de la transacción (comentario clave en `bus.ts:96`: *"Local operational projection committed atomically with a new durable event"*);
4. Escritura del log en las tablas `event(id, aggregate_id, seq, created, type, data-json)` e `event_sequence(aggregate_id, seq, owner_id)` (`packages/core/src/event/sql.ts`, índice único `(aggregate_id, seq)`).

El Bus expone además `replay(...)` y seguimiento por agregado con marcadores de sincronización (usados p. ej. por la superficie `session.log`).

### 4.3 Read-models e inbox solo-pendiente

Los read-models son tablas Drizzle (`packages/core/src/session/sql.ts`) actualizadas por proyectores, no un fold en memoria del log completo:

- **`session_v2`**: estado colapsado de la sesión (incluye `location`, claim de ejecución).
- **`session_message`**: historial visible; se re-deriva ordenando por `seq >= último compaction completed` (`core/src/session/history.ts`).
- **`session_inbox`** (línea 126): guarda **solo trabajo no consumido** — tipo (user | synthetic | compaction | move), payload, modo de entrega (`steer` | `queue`) y `enqueued_seq`. El comentario en el código lo resume: *"the deleted row is what makes the table pending-only"*.

### 4.4 Flujo del prompt (admisión → wake → entrega)

1. `Session.prompt(...)` (facaade en `core/src/session.ts`; implementación `core/src/session/session.ts`) reconcilia idempotencia (*first admission wins* por Session+tipo; reutilizar IDs ajenos falla), prepara el item vía plugins/attachments (`session/prompt.ts`) y **admite**:
2. publica **`session.inbox.enqueued`**; su proyección inserta exactamente una fila pending en `session_inbox` (`onConflictDoNothing`) en la misma transacción;
3. a continuación, salvo `resume: false`, agenda el wake asesorio: `execution.wake(sessionID)`.
4. La **entrega** publica **`session.inbox.delivered`**: su proyección hace `DELETE … .returning()` de la fila inbox e inserta el mensaje visible en `session_message` — ambas operaciones en la misma transacción del commit del evento.
5. Mutaciones pendientes (cancelar / cambiar modo de entrega) publican `inbox.cancelled` / `inbox.delivery.changed`, proyectadas sobre la tabla pending.

Semántica de delivery (`AGENTS.md`): los prompts **stean** por defecto; en límites seguros de paso, la compactación steered tiene prioridad hasta el primer control *move* steered; en límite inactivo se priorizan steers; si no, exactamente un item de cola entrega antes de reevaluar.

### 4.5 Ejecución, recovery y runner

- **`SessionExecution`** (`core/src/session/execution.ts`): proceso-global y dirigido por **Session ID** (no recibe objetos Session). Resuelve placement solo cuando arranca el drain: `LocationServiceMap.get(session.location)` (`core/src/location-service-map.ts`; omitir `Location.workspaceID` = colocación local implícita; workspace explícito reservado para futuras semánticas de placement).
- **Coalescing**: la cola viva es un *doorbell* en `SessionRunCoordinator` (`run-coordinator.ts`) — serializa wakes por sesión y permite sesiones distintas concurrentes. El loop drena hasta que el doorbell queda silencioso; `Moved/Reloaded/Complete` del drain se mapean a re-drain.
- **Recovery write-ahead**: al commit de `execution.started`, un hook fija el claim (`session_v2.time_suspended`) para la ventana de ocupación proceso-local. Terminales (completado/fallo/interrupción) lo liberan; shutdown y muerte de proceso lo conservan. Al arrancar, **`SessionRestart.resumeSuspendedSessions`** (`core/src/session/execution/restart.ts`) reanuda las sesiones suspendidas con contabilidad durable por intento (máx. 10). El claim es un marcador de recovery, no ownership clusterizado ni exactly-once.
- **Runner** (`core/src/session/runner/index.ts`, bucle en `runner/llm.ts`): elige el próximo item promotable del inbox (`SessionInbox.nextPromotable`), gestiona compaction/move y itera pasos — **un paso es una llamada explícita a `llm.stream`** (`core/src/session/runner/step.ts:107`: *"Read to the end, not just the finish event, so the next request can reuse this response."*), rodeada por los eventos durables `step.started/ended`; no existe tool-loop en memoria (las herramientas corren como fibers dentro del mismo intento). Los drains locales son proceso-locales hasta que se implemente clústerización.

---

## 5. Capas de usuario

| Superficie | Paquete | Stack y relación con core/server |
|---|---|---|
| **CLI / binario `opencode`** | `packages/cli` (entry `src/index.ts`, script raíz `dev`) | Arranca un **server local embebido** (`server-process.ts`, `run/`, comandos en `commands/`, soporte ACP en `acp/`) y monta la TUI sobre él. Depende de server + tui + client + plugin: es el único proceso que puede tocar Server directamente junto con el SDK. |
| **TUI** | `packages/tui` | App **SolidJS sobre OpenTUI** (`@opentui/core`, `@opentui/keymap`, `@opentui/solid` — 0.5.17 fijado por el catálogo de la raíz). Estructura: `src/{app.tsx, component/, routes/, feature-plugins/, plugin/, theme/, ui/}`. Las *stories* de sistema (estado fixture-driven del componente real) viven en `feature-plugins/system/storybook` y se prueban con `OPENCODE_STORY=<id> bun run dev:live`. Consume el cliente generado; depende también de core por ser proceso local. |
| **Web app** | `packages/app` (script `dev:web`) | Solid + router + TanStack query; depende **solo** de `client`, `session-ui`, `gui-extensions`, `ui`, `schema`, `util`: es un consumidor HTTP+SSE puro del contrato público, sin Core ni Server. Los componentes compartidos de sesión (markdown/shiki/diffs/streaming) están en `packages/session-ui`; extensiones UI plugueables (documentos ofimáticos renderizados, terminal ghostty-web…) en `packages/gui-extensions` — también client-only. |
| **Desktop** | `packages/desktop` (script `dev:desktop`) | Shell **Electron** construido con electron-vite + electron-builder (`src/{main,preload,renderer,shared}`, configs `electron.vite.config.ts`, `electron-builder.config.ts`). Sus dependencias runtime son solo electron-*: envuelve los assets de la app web. |

Tokens de tema por rol semántico (no por color) con esquema extensible del tema — ver sección *TUI Theme Tokens* de `AGENTS.md` y `packages/theme`.

---

## 6. Extensibilidad: plugins, tools/agents/skills, MCP

- **Plugins** (`@opencode/plugin`, `packages/plugin/src`): interfaz y host con variantes por runtime — `source.{bun,node,package}.ts`, `runtime.ts`, `host.ts`, APIs por estilo (`promise/`, `effect/`), soporte TUI (`tui/`). Los carga el Core (`core/src/plugin.ts` + `core/src/plugin/`) y `plugin-browser` expone el host a contextos de navegador (gui-extensions/web). Plugins concretos son workspaces anidados (p. ej. `packages/plugins/figma`). En Web/Desktop, los plugins builtin (`packages/gui-plugins`) se integran vía `BuiltinSlotMap` (`packages/plugin/src/gui/builtin.ts`), incluyendo `home.project.menu` para acciones contextuales por proyecto (p. ej. `"Abrir en terminal"` desde el menú de 3 puntos en Home, que crea/abre una sesión real con metadatos `planModel`/`executionModel` vía `packages/app/src/shell/tabs/project-sessions.ts` y delega el ciclo de vida del PTY exclusivamente al plugin `packages/gui-plugins/src/terminal`).
- **Tools**: `core/src/tool/` + `tool.ts`. Se ejecutan como fibers dentro del intento de paso (sin tool-loop en memoria); su configuración pública se expone vía el API.
- **Agentes / skills / commands**: definidos y resueltos en Core — `core/src/{agent.ts, skill/, command.ts}`; sus superficies de configuración son grupos del Protocol (`agent`, `model`, `skill`, `command`), con scoping por *Location* (directorio + workspace opcional) a través de la capa de servicios instanciada (`core/src/instance/*`).
- **MCP**: integración con el cliente oficial en `packages/core/src/mcp/{client.ts:28, stdio.ts:3, oauth.ts:17}` (transporte stdio + OAuth); expuesto como recurso `mcp` del API (list/add/remove/connect/disconnect/resource).

### 6.1 Seguimiento de cuota de Alibaba Token Plan (global mensual + consumo de sesión)

El indicador de cuota en la barra inferior (junto al límite máximo de contexto) sigue el principio de **contrato único en `@opencode/schema` + persistencia durable en `session.metadata` + propagación por SSE**, manteniendo paridad estricta entre TUI y Web/Desktop:

- **Contrato y lógica pura (`packages/schema/src/alibaba-usage.ts`, `packages/schema/src/config/alibaba.ts`)**:
  - `SessionQuotaSchema` define el estado durable guardado en `session.metadata.alibabaQuota` (`baselinePercent`, `baselineAt`, `baselineResetAt`, `currentPercent`, `updatedAt`, `resetAt`).
  - `AlibabaUsageRpc.sessionQuota` expone el método tipado `{ sessionID, refresh?, minIntervalMs? } → SessionQuotaResult`.
  - Helpers puros compartidos: `isAlibabaTokenPlanProvider` (`alibaba-token-plan` y `alibaba-token-plan-cn`), `normalizeSessionQuota`, `reconcileSessionQuota` (conserva la línea base de inicio de sesión y re-ancla automáticamente si cambia el ciclo mensual o hace rollover), `computeSessionQuotaDelta`, `formatSessionQuotaDelta` y `formatFooterQuota` (`quota <mensual> (+<sesión>)`).
  - Configuración parametrizable `Config.Alibaba` (`alibaba.usage_poll_minutes`, default `10`; `alibaba.footer_indicator`, default `true`), declarada en `SHARED_SERVER_SETTINGS` (`packages/schema/src/surface-parity.ts`).
- **Persistencia y captura en Core (`packages/core/src/config.ts`, `packages/core/src/config/normalize.ts`, `packages/core/src/plugin/builtin/alibaba-usage.ts`)**:
  - `Config.update` persiste parches `patch.alibaba` sobre `opencode.jsonc`; `normalizeAlibaba` acepta tanto `snake_case` como alias `camelCase` (`usagePollMinutes`, `footerIndicator`).
  - El plugin builtin `opencode.alibaba.usage` implementa `pollSessionQuota`: impone un límite global por proceso (caché compartida por `minIntervalMs` + deduplicación de peticiones en vuelo `inFlightUsage`, garantizando como máximo 1 consulta al gateway por intervalo entre todos los clientes y sesiones concurrentes), actualiza `session.metadata.alibabaQuota` mediante `ctx.session.update` (emitiendo `session.metadata.updated` por SSE a todos los clientes conectados) y captura la línea base inicial de forma asíncrona (no bloqueante, `Effect.forkDetach`) en el hook `model.request` de la primera petición primaria a Alibaba.
- **Superficies UI (`packages/tui/src/feature-plugins/prompt/footer.tsx`, `packages/app/src/composer/status-footer.tsx`)**:
  - Solo consultan `AlibabaUsageRpc.sessionQuota` cuando la sesión está activa (`status === "running"`), usa un modelo Alibaba Token Plan y `footer_indicator` está habilitado; en caso contrario no consultan el gateway y muestran el estado inactivo (`quota no activo` / `quota inactive`).
  - Reutilizan el estado reactivo de `session.metadata.alibabaQuota` y refrescan cada `usage_poll_minutes` minutos, mostrando simultáneamente el consumo mensual global y el delta de la sesión actual (`quota 12.34% (+0.45%)`), con tooltip detallado en Web y ajustes sincronizados en `dialog-config.tsx` (TUI) y `settings/general/general.tsx` (Web).

### 6.2 Selección dual de modelos Plan y Ejecución (`/modelPlan` y `/modelsExecution`)

Para alinear el Protocolo de Objetivos entre TUI y Web/Desktop desde la pantalla inicial (Home / New Session) hasta la ejecución de cada sesión:

- **Contrato compartido (`packages/schema/src/objectives.ts`, `packages/schema/src/surface-parity.ts`)**: `readSessionRoleModels`, `normalizeSessionModelRef`, `isObjectivesExecutionPhase`, `sameModelRef`, `extractLatestCompactionSummary` y `buildExecutionHandoffPrompt` gestionan los roles `session.metadata.planModel` / `session.metadata.executionModel` y el mensaje de traspaso compactado; ambos comandos (`/modelsExecution` y `/modelPlan`) están registrados en `SLASH_COMMAND_PARITY`.
- **Cambio automático de fase, compactación previa y re-planificación mecánica (`packages/core/src/plugin/builtin/hierarchical-objectives.ts`, `dialog-plan-approval.tsx`, `plan-approval-dialog.tsx`)**: toda conversación nueva o sesión previa a aprobación corre estrictamente sobre `planModel` (reforzado en TUI `commitModel`, Web `submit.ts` y Core `prompt` hook). Al aprobar un plan con un modelo ejecutor distinto al de planeación, se ejecuta primero `session.compact` (usando el `compaction.model` configurado) para resumir lo realizado, y luego se entrega el control al nuevo modelo ejecutor como mensaje de usuario (en la misma sesión ya compactada o inyectado en la nueva sesión fresca). Si durante la ejecución el modelo ejecutor detecta que se requiere un **nuevo plan**, invoca mecánicamente `objective_manage({ action: "request_replan", reason, userRequest })`, lo que ejecuta compactación, cambia a `planModel` (pasando por `LocalModelGuard` si es local) y entrega la solicitud (`buildReplanHandoffPrompt`) al LLM de planeación para reiniciar el ciclo. Al refinar o revocar la aprobación, se mantiene/retorna el control al `planModel` sin compactar.
- **Entrada en Home y barra inferior (`packages/tui/src/{app.tsx,context/local.tsx,component/dialog-model.tsx,component/prompt/metadata.tsx,component/prompt/index.tsx}`, `packages/app/src/{providers/models/role-models.ts,composer/composer.tsx,composer/commands.tsx,new-session/composer-adapter.ts}`)**: la barra inferior muestra ambos roles explícitamente (`Plan: <modelo> · Exec: <modelo>` en TUI; dos chips clicables en Web). Al crear una sesión nueva desde Home/New Session, arranca con `planModel` y persiste `{ planModel, executionModel }` en `session.metadata`; el modal de aprobación pre-selecciona `executionModel` y preserva ambos roles en handoffs a sesión fresca.
- **Protección anti-OOM en cambios de modelos locales (`packages/core/src/session/local-model-guard.ts`, `packages/core/src/plugin/builtin/llamacpp-context.ts`)**: `LocalModelGuard.guardLocalModelTransition` intercepta todas las transiciones `model.request` en proveedores locales (`llamacpp`, `mlx`, `ollama`, `lmstudio`, `localhost`/`127.0.0.1`; 0 ms de impacto en cloud) aplicando 4 capas: (1) detección de proveedor local, (2) *cooldown* de descarga VRAM/RAM (`objectives.local_model_switch_delay_ms`, default 5 s), (3) sondeo activo `/health` → `/props` con backoff (`objectives.local_model_ready_timeout_ms`, default 90 s) y (4) mutex estricto por endpoint local para evitar cargas simultáneas entre sesiones o subagentes.

### 6.3 Bloqueo mecánico de generación remota de medios (`generate_image` y `generate_video`)

Para evitar invocaciones involuntarias a APIs pagas/remotas cuando existe generación 100% local (`llamacpp` / `sd` / loopback) y garantizar que el agente elija conscientemente el modelo y el modo de operación:

- **Contrato compartido (`packages/schema/src/media-gate.ts`, `packages/schema/src/config/experimental.ts`, `packages/schema/src/config.ts`, `packages/schema/src/surface-parity.ts`)**:
  - `MediaGate.RemotePolicy` (`"ask" | "local_only" | "allow"`, default `"ask"`) configurado bajo `experimental.image_generate.remote_policy` y `experimental.video_generate.remote_policy`, junto con los parámetros de lotes multi-prompt `experimental.image_generate.max_batch_prompts` (default `8`, rango `1–32`) y `experimental.image_generate.timeout_per_image_minutes` (default `5` min/imagen, rango `1–60`, escalado linealmente con el número de prompts + 2 min de arranque), expuestos en Settings de TUI (`DialogConfig`) y Web (`Settings > General`), con paridad verificada en `SHARED_SERVER_SETTINGS`.
  - Overrides durables por sesión en `session.metadata.{imageGenerationPolicy,videoGenerationPolicy}` (`"local_only" | "allow_remote"`), heredados por subagentes al recorrer la cadena `parentID`. El diálogo interactivo de aprobación solo presenta opciones puntuales o para la sesión actual.
  - Helpers puros compartidos: `isLocalMediaProvider` (reutiliza `isLocalModelProvider`), `isEditImageModel` (distingue modelos dedicados a edición vs. creación nueva) y `readAutoApproveAnswer` (contrato opt-in para YOLO en formularios de bloqueo).
- **Bloqueo mecánico, creación vs. edición, lotes multi-prompt y ruta de salida (`packages/core/src/tool/media-remote-gate.ts`, `packages/core/src/tool/plugin/{image-generate,video-generate,image-progress}.ts`, `packages/core/src/generate.ts`)**:
  - `model` es **obligatorio** en `generate_image` y `generate_video` para que el agente inspeccione y seleccione explícitamente el proveedor/modelo.
  - En `generate_image`, omitir `images` = creación nueva (`/images/generations`, priorizando modelos locales de creación) y pasar `images` = edición (`/images/edits`, priorizando modelos locales de edición). Acepta `prompt` (1 imagen) o `prompts: string[]` (lote multi-prompt tanto para creación como para edición): en proveedores locales (`llamacpp`) envía una sola petición batch (`providerOptions.prompts`) para mantener `sd-server` cargado durante todo el lote (un único formulario de revisión y un único offload/restore del LLM), mientras que en proveedores remotos itera secuencialmente dentro del mismo job en segundo plano; `pollLocalProgress` y `experimental_image_progress` muestran el progreso por ítem (`image X/Y`).
  - Modelos locales pasan con 0 fricción; si `local_only` está activo (sesión o config), redirige mecánicamente a un modelo local compatible **incluso con YOLO encendido** (y `Generate.Service` aplica defensa en profundidad). En modo desatendido (`Permission.Unattended`) con `remote_policy: "ask"`, redirige automáticamente a local (o falla si no hay uno compatible).
  - La ruta de salida por defecto cuando se omite `path` usa `defaultMediaOutputDir`: `OPENCODE_MEDIA_DIR` (cross-platform Windows/Linux/macOS) → `Downloads` (`XDG_DOWNLOAD_DIR` o `~/Downloads`) → directorio del repositorio actual.
- **Paridad YOLO en TUI y Web/Desktop (`packages/tui/src/routes/session/index.tsx`, `packages/app/src/session/requests/{auto-approve.ts,model.ts}`)**:
  - En modo interactivo (`remote_policy: "ask"`), el bloqueo usa `Form.Service` (`kind: "question"`) con `metadata.autoApproveAnswer: { decision: "approve_remote_once" }`. Cuando YOLO está activo, TUI y Web auto-aprueban ese formulario sin bloquear, manteniendo intactas las preguntas normales de `QuestionTool`.

### 6.4 Exposición MCP del Protocolo de Objetivos (`stdio` + Streamable HTTP)

Para permitir que clientes/CLIs externos realicen la fase de investigación y planeación contra OpenCode —dejando el plan congelado y listo para aprobación/ejecución dentro de OpenCode— y posteriormente inspeccionen el resultado implementado sin duplicar documentación ni skills:

- **Contrato único en `@opencode/schema` (`packages/schema/src/objectives.ts`)**: `ObjectivesExternalRpc` (`id: "objectives.external"`) expone `getGuide`, `applyPlanningAction`, `getStatus` y `exportReport`.
- **Motor externo y documentación viva en Core (`packages/core/src/plugin/builtin/objectives-external.ts`, registrado en `hierarchical-objectives.ts`)**:
  - `buildExternalProtocolGuide()` genera en vivo la especificación normativa directamente desde `PROTOCOLO_OBJETIVOS_INSTRUCTIONS` y `objectives-model.ts`, devolviendo `protocolVersion` y `protocolHash` SHA-256.
  - `executeExternalPlanningAction()` reutiliza el motor de `hierarchical-objectives.ts` restringido a acciones de planeación en borrador (`approvedByUser: false`, `unattended: false`); rechaza mecánicamente transiciones de ejecución (`EXECUTION_TRANSITION_BLOCKED`) y mutaciones sobre sesiones ya aprobadas (`EXECUTION_OWNED_BY_OPENCODE`), sincronizando cada cambio a `session.metadata.objectives` (visible en vivo por SSE en TUI y Web/Desktop).
  - `getExternalObjectivesStatus()` y `exportExternalObjectivesReport()` siguen automáticamente el linaje de *Fresh Session* (`originSessionID`) para que una consulta con el `sessionID` original devuelva el progreso real, `validationProof`, `dodCriteria.proofRef`, auditoría y proyección `EXPLORATION`.
- **Servidor MCP compartido (`packages/core/src/mcp/objectives-server.ts`)**: expone `instructions` en `initialize`, el recurso `objectives://protocol/guide`, la herramienta `objectives_get_protocol_guide`, gestión de sesiones, herramientas incrementales de planeación e inspección, protegidas por un **gate mecánico *read-before-write*** (`READ_BEFORE_WRITE_REQUIRED`) que exige leer la guía viva (y enviar su `protocolHash` en HTTP stateless) antes de escribir.
- **Lectura eficiente de conversación (`objectives_get_conversation`)**: herramienta MCP `readOnlyHint`/`idempotentHint` (`sessionID` requerido; `scope: "since_compaction" | "full"` por defecto el primero; `tools: "none" | "summary" | "bash" | "all"` por defecto `summary` con una línea por tool call; `toolNames`, `includeReasoning`/`includeSystem`, paginación `limit` (clamp 1–200)/`offset`/`order` y presupuestos `maxCharsPerMessage` 4000/`maxToolOutputChars` 1200/`maxTotalChars` 24000 con `meta.compacted`/`truncated`/`hasMore`). El formateo vive en un módulo **puro** (`packages/core/src/mcp/conversation-format.ts`, solo tipos, sin Effect runtime) y el handler del route (`adapter.getConversation` en `packages/server/src/objectives-mcp-route.ts`) reutiliza `resolveTargetSessionID` (`followHandoff`), mapeando `since_compaction` → `sessions.context` (desde la última compactación completada) y `full` → `sessions.messages`.
- **Identidad de sesión en terminales persistentes**: `PersistentPty.create` (`packages/core/src/persistent-pty/index.ts`) inyecta automáticamente `OPENCODE_SESSION_ID` y `OPENCODE_SESSION_DIRECTORY` en el `env` del `create_pty` (la inyección gana sobre claves colisionantes del llamante, mismo patrón que el tool `shell`), de modo que cualquier agente lanzado desde `/terminal` o `/terminalAgy` (p. ej. `agy`) conoce su sesión dueña de forma determinista y puede autodeclararse en las herramientas MCP sin listar sesiones.
- **Gateway Proxy progresivo (Skills, Instrucciones y MCPs downstream bajo control de OpenCode)**:
  - **Skills bajo demanda con búsqueda**: `opencode_skills_list(query?, limit?)` devuelve solo metadatos compactos (`id`, `name`, `description` corta — sin cuerpos `SKILL.md`), y `opencode_skill_read(skillID, file?)` + plantilla `opencode://skills/{skillID}` cargan el contenido bajo demanda vía `Skill.Service`.
  - **Instrucciones descubiertas**: `opencode_instructions_list(query?, path?, includeContent?)` (previews compactos por defecto; texto completo bajo demanda) y recurso `opencode://instructions` vía `InstructionDiscovery.Service`.
  - **Proxy de MCPs downstream (ambos modos, sin fuga de credenciales OAuth y con filtro anti-recursión)**:
    - *Modo bajo demanda (por defecto)*: `opencode_mcp_list_servers`, `opencode_mcp_list_tools(server?, query?, includeSchema?)` (sin `inputSchema` por defecto para minimizar contexto), `opencode_mcp_call_tool`, `opencode_mcp_list_resources` y `opencode_mcp_read_resource`.
    - *Modo transparente con prefijo (opcional)*: activar `--expose-mcp-tools` en `opencode mcp serve` o `?expose_mcp_tools=true` en HTTP re-expone directamente las herramientas downstream en `tools/list` como `mcp_<servidor>__<tool>` y las enruta a través de `Mcp.Service`.
- **Doble transporte**:
  - **Streamable HTTP (`packages/server/src/objectives-mcp-route.ts`, montado en `packages/server/src/routes.ts`)**: `POST/GET/DELETE /api/experimental/mcp/objectives`, protegido por `ServerAuth` y sin bloquear por activación de plugins.
  - **Stdio CLI (`packages/cli/src/commands/handlers/mcp/serve.ts`, comando `opencode mcp serve [--expose-mcp-tools]`)**: actúa como puente stdio → Streamable HTTP contra el servidor local resuelto con `ServerConnection.resolve` (precalentando plugins con `waitForPlugins` y manteniendo 100% de paridad con el gateway HTTP).

### 6.5 Sincronización automática de la versión canónica de `GEMINI.md` (Antigravity ↔ OpenCode)

OpenCode es la fuente de verdad evolutiva de las reglas globales de máquina que Antigravity carga desde `~/.gemini/config/GEMINI.md`:

- **Copia canónica embebida en Core (`packages/core/src/antigravity/gemini-rules.ts`)**: exporta `GEMINI_RULES_MARKDOWN` (reglas del Protocolo de Objetivos por defecto vía MCP `opencode-objectives`, lectura obligatoria de `AGENTS.md` + documentación de arquitectura antes de proponer cambios en sesiones nuevas, oferta de la sesión más reciente como primera opción al conectar, y publicación de mensajes informativos con `objectives_post_message` — especialmente durante la fase de planeación —), `targets(home)` (ruta primaria `~/.gemini/config/GEMINI.md` y legacy `~/.gemini/GEMINI.md`) y `sync()` idempotente (crea el directorio si falta, compara byte a byte, sobrescribe solo cuando falta o difiere, y nunca toca la ruta legacy si no existe).
- **Disparo en el arranque del servidor (`packages/server/src/process.ts`, `ServerProcess.start`)**: ejecuta `GeminiRules.sync()` y `UnwantedSkills.prune()` mediante `Effect.tryPromise` antes de enlazar el listener, salvo en modo `simulation`, y los fallos de FS se degradan a `Effect.logWarning` sin bloquear ni hacer fallar el arranque.
- **Limpieza automática de skills `bailian*` (`packages/core/src/antigravity/unwanted-skills.ts`)**: `UnwantedSkills.prune()` elimina de forma idempotente cualquier symlink o directorio cuyo nombre comience con `bailian` (case-insensitive) en los directorios de skills de OpenCode (`$OPENCODE_CONFIG_DIR` / `~/.config/opencode/{skills,skill}`, `~/.opencode/skills`, `~/.agents/skills`, `~/.claude/skills`) y Antigravity/Gemini (`~/.gemini/{antigravity-cli,antigravity,config}/skills`, `~/.gemini/skills`), sin tocar el destino `~/.bailian/skills` ni otros skills; opt-out `OPENCODE_PRUNE_BAILIAN_SKILLS=off|0|false`, cubierto por `packages/core/test/antigravity/unwanted-skills.test.ts`.
- **Opt-out para tests y máquinas dedicadas**: variables de entorno `OPENCODE_GEMINI_SYNC=off|0|false` y `OPENCODE_PRUNE_BAILIAN_SKILLS=off|0|false`; los unit tests (`packages/core/test/antigravity/{gemini-rules,unwanted-skills}.test.ts`) usan homes temporales aislados.
- **Redimensionamiento del panel derecho en TUI**: el divisor `PaneResizeHandle` de `SessionFrame` (`packages/tui/src/component/session-frame.tsx`) es ahora consistente para todo el panel derecho acoplado — Objectives sidebar sin pestañas, pestañas Sidebar/Terminal y paneles de plugins — con ancho por defecto `SESSION_SIDEBAR_WIDTH` (42) en modo solo-sidebar, `mitad` en modo terminal/panel, persistencia unificada en `layout.paneWidth` y doble clic para restablecer el default del modo activo.

### 6.6 Comando `/terminalAgy`: terminal persistente Antigravity con paridad TUI ↔ Web/Desktop

Bajo el principio de Cross-Surface Coherence, `/terminalAgy` abre una terminal persistente de la sesión actual con título `AGY_TERMINAL_TITLE` ("Antigravity") y envía automáticamente `AGY_TERMINAL_COMMAND + "\r"` (`agy --dangerously-skip-permissions`) al quedar el PTY conectado y dimensionado, sin que la entrada pueda perderse ni reenviarse:

- **Contrato único en `@opencode/schema` (`packages/schema/src/persistent-pty.ts`)**: `AGY_TERMINAL_TITLE`, `AGY_TERMINAL_COMMAND`, `isAgyTerminalTitle`, `isActiveAgyTerminal` y `buildAgyApprovalNoticePrompt` comparten título, detección y aviso entre superficies; la entrada slash `terminal.agy` (`names: ["terminalAgy"]`, `surfaces: ["tui", "web"]`) se declara en `SLASH_COMMAND_PARITY` (`packages/schema/src/surface-parity.ts`) y la valida `bun script/check-surface-parity.ts`. Al abrir o cerrar un PTY `/terminalAgy`, `SubscriptionQuotaPlugin` captura automáticamente el baseline inicial y el delta final de cuota en `session.metadata.subscriptionQuota` (independiente de si existe un plan), complementado con capturas no bloqueantes desde `ObjectivesMcpRoute`. Para notificar a `agy` en `approve_only` y en `"Close Dialog & Keep Running"` (TUI y Web/Desktop), `PersistentPty.notifyAgy` resuelve procesos hijos de `terminal.pid` cuando `opencode-pty` reporta `foregroundProcess: null` (macOS) sin inyectar nunca en shells vacías.
- **TUI (`packages/tui`)**: `session-frame.tsx` registra el comando junto a `session.terminal` y `context/session-terminals.tsx` extiende `newTerminal({ title, initialInput })` encolando la entrada vía `writeInput`. `component/terminal-pane.tsx` encola mientras `!restored || !size` y dreina `pendingInput` también en `onSizeChange`, garantizando que la entrada inicial sobreviva a la llegada tardía del tamaño. Suite: `test/session-terminal-agy.test.tsx` (E2E con fixture de app: payload `create` con título y frame WS `type=1` con el comando exacto).
- **Web/Desktop (`packages/gui-plugins/src/terminal`)**: `renderer.tsx` reutiliza `AGY_TERMINAL_OPTIONS` (`model.ts`) tanto en el `Command` con `slash: { name: "terminalAgy", after: "terminal" }` como en los menús visuales (`MenuItem` `id: "agy"` en `menu: "session.panel"` con `order: 21`, `home.project.menu` y `session.location.branch.menu`); `model.ts` mantiene colas `pendingCreateInput`/`pendingInitialInput` de consumo único por `ptyID` (transferidas síncronamente antes del write `create.succeeded`; un joiner conserva la entrada del iniciador por el coalescing preexistente de la máquina) y `terminal.tsx` las drena una sola vez por montaje con `connection.input(...)`, apoyándose en el buffer `pendingInput` de `connection-machine.ts` que solo vuelca cuando el PTY está `live` y dimensionado. i18n `command.agy`, `tab.agy` y `location.openAgy` en `en.ts`/`es.ts`. Suite: bloque `agy terminal` en `model.test.ts`.

### 6.7 Cuota y créditos de GitHub Copilot (`opencode.copilot.usage`) integrados en Subscriptions

Para integrar los créditos y cuota mensual de GitHub Copilot directamente en la vista unificada de suscripciones (junto a Alibaba Token Plan y Antigravity) sin dependencias de plugins externos:

- **Contrato único en `@opencode/schema` (`packages/schema/src/copilot-usage.ts`, `packages/schema/src/subscription-quota.ts`)**: `CopilotUsageRpc` (`id: "copilot.usage"`, método `usage({ refresh? })`), parsing total `parseUserResponse`/`parseSnapshot` de `/copilot_internal/user` (adaptado de `murtuzaalisurti/opencode-github-copilot-usage`: `quota_snapshots.premium_interactions` con fallback a `chat`, `token_based_billing`/`credits_used`, `unlimited`, `overage`, `quota_reset_date_utc`), helpers de formato (`formatCreditsSummary`, `billingLabel`) y pacing mensual delegado a `AlibabaUsage.computeBudgetBreakdown`. `SubscriptionQuota` (`version: 1`) añade el tracker opcional `copilot` en `InfoSchema`, `fromCopilotResult`, `capture`, `summarize` y `RefreshResultSchema`.
- **Plugin builtin en Core (`packages/core/src/plugin/builtin/copilot-usage.ts`)**: registrado en `builtin/index.ts` e `internal.ts` (`pre`), resuelve la credencial activa de la integración `github-copilot` (`credential.refresh || credential.access` + `metadata.enterpriseUrl`), consulta `${apiBase(enterpriseUrl)}/copilot_internal/user` con timeout de 10 s y caché TTL de 60 s (`refresh: true` la omite), y mapea todo fallo (desconectado, 401/403 → `needsAuth`, 5xx, timeout) a un `Result` total `ok: false`. `SubscriptionQuotaPlugin` lo lee en paralelo con Alibaba y Antigravity con aislamiento por proveedor.
- **Paridad TUI ↔ Web/Desktop**: integrado en las 4 superficies de Subscriptions — TUI `/subscriptions` (`packages/tui/src/feature-plugins/subscriptions/index.tsx`), TUI `SidebarSubscriptions` (`packages/tui/src/feature-plugins/sidebar/subscriptions.tsx`), Web/Desktop `DialogSubscriptions` (`packages/app/src/providers/subscriptions/subscriptions-dialog.tsx` + i18n en/es) y panel lateral `packages/gui-plugins/src/subscriptions/{state.ts,tab.tsx,i18n/en.ts,i18n/es.ts}`. Suites: `packages/schema/test/copilot-usage.test.ts`, `packages/core/test/plugin/builtin/copilot-usage.test.ts`, `packages/tui/test/feature-plugins/subscriptions.test.tsx` y `packages/gui-plugins/src/subscriptions/state.test.ts`.

---

## 7. Build, checks y tests

- **Turbo** (`turbo.json`, v2.10.2): tareas `typecheck`, `test`, `build` con orden explícito — `@opencode/core#typecheck` es pre-requisito de cli/sdk/server/simulation/tui; la tarea `transit` pliega las dependencias workspace al hash de los tests (los paquetes exportan sus fuentes, así que los tests nunca esperan el build de una dependencia) y **cada paquete con script `test` corre en CI** ("a new suite cannot be left out of CI").
- **Check** (`bun run check` desde la raíz) = lint + typecheck: `oxlint` (con plugins) + **reglas propias de ast-grep para patrones Effect** (`script/ast-grep/**`, con tests de reglas vía `test:lint-rules`) + **verificación de paridad TUI ↔ Web** (`script/check-surface-parity.ts` contra `packages/schema/src/surface-parity.ts`) + `turbo typecheck --concurrency=3`.
- **Tests por paquete**: prohibidos desde la raíz — el script `test` de la raíz es un guard que termina 1 con *"do not run tests from root"*; se corren dentro del paquete (p. ej. `bun test` en `packages/core`, timeouts de 5 s).
- **Guard de codegen**: `@opencode/client#check:generated` (regenerar + `git diff --exit-code`).
- **Versiones compartidas**: el catálogo de workspaces de la raíz fija `effect 4.0.1`, OpenTUI `0.5.17`, Solid `1.9.15`, drizzle RC, Vite, etc.; `overrides` y `patches/` (patchedDependencies) mantienen consistencia global. Husky en `prepare`.

---

## 8. Transversal: infraestructura y servicios

- **Nix** (`flake.nix` / `nix/`): entorno de desarrollo reproducible.
- **SST** (`infra/{app,console,share,stage,stats,webapp}.ts`, `sst.config.ts`): despliegue cloud; `services/{changelog,files,update,www}` son servicios auxiliares pequeños (Astro/Jose) y `packages/console/*` + `packages/stats/app` son apps internas.
- **Docs**: docs Astro/Starlight en `packages/web`, blog en `packages/posts`; extensión VS Code en `sdks/vscode`.

---

## 9. Mapa rápido de archivos clave

| Pregunta | Dónde mirar |
|---|---|
| ¿Cuál es el contrato HTTP canónico? | `packages/protocol/src/api.ts` (`HttpApi.make("server")`, línea 161) y `packages/protocol/src/groups/*.ts` |
| ¿Qué genera el cliente y cómo se verifica la deriva? | `packages/client/script/build.ts`; guard `check:generated` en `packages/client/package.json` |
| ¿Cómo se monta el server (auth, SSE)? | `packages/server/src/{api.ts,routes.ts,handlers.ts,event-feed.ts,auth.ts,process.ts}` |
| ¿Dónde están los eventos durables de sesión? | `packages/schema/src/session-event.ts` |
| ¿Quién commita evento + proyección atómicamente? | `packages/core/src/bus.ts`; tablas en `core/src/event/sql.ts` |
| ¿Cómo funciona el inbox pending-only? | Tabla `session_inbox` en `core/src/session/sql.ts:126`; flujo en `core/src/session/{inbox.ts,projector.ts}` |
| ¿Ejecución y recovery tras crash? | `core/src/session/execution.ts`, `run-coordinator.ts`, `execution/restart.ts` (claim write-ahead) |
| ¿Un paso = una llamada al modelo? | `packages/core/src/session/runner/step.ts:107` (`llm.stream`) |
| ¿Dónde está la extensión por plugins/MCP? | `packages/plugin/src/*`; `core/src/{plugin.ts,tool/,agent.ts,mcp/}` |
| ¿Cómo funciona la cuota de Alibaba Token Plan en footer? | `packages/schema/src/{alibaba-usage.ts,config/alibaba.ts}`; `packages/core/src/plugin/builtin/alibaba-usage.ts`; `packages/tui/src/feature-plugins/prompt/footer.tsx`; `packages/app/src/composer/status-footer.tsx` |
| ¿Cómo funciona el bloqueo mecánico de imágenes/videos remotos? | `packages/schema/src/media-gate.ts`; `packages/core/src/tool/media-remote-gate.ts`; `packages/core/src/tool/plugin/{image-generate,video-generate}.ts`; `packages/tui/src/routes/session/index.tsx`; `packages/app/src/session/requests/auto-approve.ts` |
| ¿Cómo se expone el Protocolo de Objetivos vía MCP? | `packages/schema/src/objectives.ts` (`ObjectivesExternalRpc`); `packages/core/src/plugin/builtin/objectives-external.ts`; `packages/core/src/mcp/objectives-server.ts`; `packages/server/src/objectives-mcp-route.ts`; `packages/cli/src/commands/handlers/mcp/serve.ts` |
| ¿Cómo se abre una terminal desde el menú de proyecto en Home? | `packages/plugin/src/gui/builtin.ts` (`home.project.menu`); `packages/app/src/home/projects/{menu.tsx,actions.tsx}`; `packages/app/src/shell/tabs/project-sessions.ts`; `packages/gui-plugins/src/terminal/renderer.tsx` |
| ¿Orden de builds y tareas CI? | `turbo.json`; scripts en `package.json` raíz |

---

## Apendice: evidencia de verificación

Todo lo anterior se verificó sobre el árbol de trabajo limpio del commit `050fa302b6` (rama `dev`, sincronizada con origin) mediante:

- Parseo programático de todos los `package.json` de workspaces (`packages/*`, `sdks/*`, `services/*`) para construir la matriz de dependencias.
- Lectura completa de `package.json` raíz, `turbo.json`, `packages/client/package.json` y `packages/client/script/build.ts`.
- Búsquedas dirigidas: `HttpApi.make("server")` (protocol), definición de la tabla `session_inbox` (core), importes de `@modelcontextprotocol/client` (core/src/mcp), llamada `llm.stream` del runner.
- Exploración exhaustiva read-only de `packages/{protocol,server,client,sdk,httpapi-codegen}/src` y `packages/core/src/session*` para las secciones 3 y 4.
