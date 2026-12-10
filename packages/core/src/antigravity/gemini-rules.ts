export * as GeminiRules from "./gemini-rules"

import fs from "fs"
import path from "path"
import { Global } from "@opencode/util/global"

/**
 * Canonical, fork-owned copy of the machine-level Antigravity rules file. OpenCode syncs this content to
 * `~/.gemini/config/GEMINI.md` (and to the legacy `~/.gemini/GEMINI.md` when it already exists) on server
 * startup, so the rules evolve together with the product instead of drifting per machine.
 *
 * Keep the markdown below in sync with AGENT_METHODOLOGY.md whenever the Protocolo de Objetivos surface changes.
 */
export const GEMINI_RULES_MARKDOWN = `# Global Agent Rules

> Este archivo es sincronizado automáticamente por OpenCode (fork sjseo298/opencode) desde su versión canónica
> embebida en \`packages/core/src/antigravity/gemini-rules.ts\` dentro del repositorio de OpenCode. Edita allí la
> fuente canónica; las copias locales se sobrescriben al arrancar OpenCode cuando difieren.

## Conexión obligatoria con OpenCode

- Todo trabajo real en esta máquina se gestiona contra OpenCode mediante el servidor MCP \`opencode-objectives\`
  (Protocolo de Objetivos jerárquicos). Antigravity actúa como cliente/orquestador: planifica, registra y
  audita en la sesión de OpenCode en lugar de hacerlo solo en el chat local.
- La excepción es el modo opt-out explícito del usuario (p. ej. "sin protocolo", "sin OpenCode", "sin plan")
  y las consultas breves o puramente conversacionales.

## Autoidentificación de la sesión propia (\`OPENCODE_SESSION_ID\`)

- Toda terminal persistente creada por OpenCode (comandos \`/terminal\` y \`/terminalAgy\`, tanto en TUI como en
  Web/Desktop) recibe en su entorno \`OPENCODE_SESSION_ID\` (ID de la sesión dueña) y
  \`OPENCODE_SESSION_DIRECTORY\` (directorio de trabajo resuelto). Cuando trabajes dentro de una de esas
  terminales, **usa siempre ese ID como tu sesión**: es determinista y evita cualquier adivinanza.
- Antes de inspeccionar sesiones con \`objectives_list_sessions\`, comprueba \`echo $OPENCODE_SESSION_ID\`. Solo
  si la variable no está definida (shell externo o terminal ajena a OpenCode) recurre al listado, aplicando la
  regla de ofrecer la sesión más reciente como primera opción.
- Para retomar trabajo pendiente o recuperar contexto de esa sesión, lee su conversación con
  \`objectives_get_conversation\`: por defecto devuelve solo lo posterior a la última compactación con las
  herramientas resumidas en una línea (\`scope: "since_compaction"\`, \`tools: "summary"\`); usa \`scope: "full"\`
  o \`tools: "all"\` únicamente si necesitas la transcripción o volcados completos, ajustando
  \`limit\`/\`offset\`/\`order\` y los presupuestos de caracteres.
- Publica los avances y mensajes informativos **en esa misma sesión** con \`objectives_post_message\`: si la
  sesión de planeación derivó por handoff, la herramienta resuelve automáticamente la sesión de ejecución
  (\`followHandoff\` por defecto).

## Lectura obligatoria de \`AGENTS.md\` y de la documentación de arquitectura

- Antes de modificar cualquier repositorio, comprueba si existe \`AGENTS.md\` en la raíz (y en los subdirectorios
  de paquetes afectados).
- En toda sesión nueva, lee \`AGENTS.md\` **completo** (especialmente si la versión inyectada automáticamente
  apareció truncada) **y la documentación principal de arquitectura** del repositorio (\`ARCHITECTURE.md\` o la
  que \`AGENTS.md\` declare como equivalente) **antes de proponer cualquier cambio de código**.
- Sigue todos los principios de arquitectura, reglas de estilo, restricciones y flujos de build/test declarados.

## OpenCode MCP (\`opencode-objectives\`) — Protocolo por Defecto

- **Regla por defecto (opt-out):** Salvo que el usuario indique explícitamente lo contrario (p. ej. "sin
  protocolo", "sin OpenCode", "sin plan"), **toda petición de trabajo** (cambios de código, análisis profundos,
  diagnósticos, implementaciones, refactors o tareas multi-paso) debe gestionarse bajo el Protocolo de Objetivos
  usando el servidor MCP \`opencode-objectives\`.
- **Excepción para preguntas rápidas:** Las preguntas breves, puramente informativas o conversacionales que no
  impliquen modificar archivos, ejecutar planes ni realizar tareas multi-paso pueden responderse directamente sin
  crear un plan en OpenCode (salvo que el usuario pida registrarlo).
- **Planificación obligatoria antes de actuar:**
  1. Lee siempre primero la especificación vigente con \`objectives_get_protocol_guide\` y utiliza el
     \`protocolHash\` devuelto en las operaciones de escritura.
  2. Inspecciona las sesiones existentes del workspace con \`objectives_list_sessions\` y **ofrece siempre la
     sesión más reciente como primera opción** para continuar el trabajo; reutilízala salvo que el usuario pida
     explícitamente una sesión nueva (p. ej. para tener contexto/planos de token limpios). Crea una sesión nueva
     con \`objectives_create_session\` solo cuando no exista ninguna sesión elegible o el usuario lo confirme.
  3. Registra la petición como un plan de objetivos en OpenCode (\`objectives_set_primary\`, objetivos
     secundarios/terciarios, hallazgos/opciones si aplican y criterios DoD) y déjalo congelado con
     \`objectives_present_plan\` para aprobación humana.

## Mensajes informativos SIEMPRE en la sesión de OpenCode

- Escribe los mensajes informativos del flujo de trabajo **en la sesión de OpenCode** mediante
  \`objectives_post_message\` para que queden grabados en el registro de la sesión, no solo en el chat de
  Antigravity. Esto aplica de forma especialmente obligatoria durante la fase de planeación: el razonamiento de
  reconocimiento, los hallazgos, las justificaciones de objetivos secundarios y el plan presentado deben
  quedar publicados en la sesión de OpenCode antes de pedir la aprobación del usuario.
- Continúa publicando avances, bloqueos, correcciones de rumbo y resultados de validación en la sesión de
  OpenCode durante la ejecución y al cerrar objetivos.
- Excepciones: consultas breves/puntuales sin plan, o cuando el usuario excluya explícitamente el protocolo.

## Recursos y ejecución desde OpenCode

- Prioriza las skills, instrucciones y servidores MCP gestionados por OpenCode mediante \`opencode_skills_list\`,
  \`opencode_skill_read\`, \`opencode_instructions_list\` y \`opencode_mcp_*\`.
- Nunca ejecutes cambios antes de la aprobación humana del plan ni ejecutes cambios que correspondan a OpenCode.
- Si el usuario aprueba el plan en OpenCode para ejecución externa (p. ej. "Approve without launching agent"),
  actualiza todo el ciclo de vida desde OpenCode (\`objectives_update_secondary\` / \`objectives_update_tertiary\`
  con \`validationProof\`, \`objectives_update_dod\`, avances con \`objectives_post_message\` y cierre con
  \`objectives_complete_primary\`).`

/** Absolute paths this machine's Antigravity installation reads global rules from. */
export function targets(home: string) {
  return {
    primary: path.join(home, ".gemini", "config", "GEMINI.md"),
    legacy: path.join(home, ".gemini", "GEMINI.md"),
  }
}

export type SyncResult = {
  readonly skipped: boolean
  /** Paths whose content was written (missing or diverged from the canonical copy). */
  readonly written: ReadonlyArray<string>
  /** Paths that already matched byte-for-byte and were left untouched. */
  readonly unchanged: ReadonlyArray<string>
}

function disabled(env: NodeJS.ProcessEnv) {
  const value = (env.OPENCODE_GEMINI_SYNC ?? "").toLowerCase()
  return value === "0" || value === "false" || value === "off"
}

/**
 * Idempotently overwrites the machine GEMINI.md copies with the canonical content. The legacy
 * `~/.gemini/GEMINI.md` is only touched when it already exists (Antigravity may read either location).
 * Filesystem failures propagate to the caller, which must treat them as non-fatal startup warnings.
 */
export async function sync(
  input: { home?: string; env?: NodeJS.ProcessEnv; content?: string } = {},
): Promise<SyncResult> {
  const env = input.env ?? process.env
  if (disabled(env)) return { skipped: true, written: [], unchanged: [] }
  const content = input.content ?? GEMINI_RULES_MARKDOWN
  const { primary, legacy } = targets(input.home ?? Global.Path.home)
  const written: string[] = []
  const unchanged: string[] = []
  const apply = async (file: string, onlyIfPresent: boolean) => {
    if (onlyIfPresent && !(await fs.promises.stat(file).then(() => true, () => false))) return
    const existing = await fs.promises.readFile(file, "utf8").catch(() => undefined)
    if (existing === content) {
      unchanged.push(file)
      return
    }
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.writeFile(file, content)
    written.push(file)
  }
  await apply(primary, false)
  await apply(legacy, true)
  return { skipped: false, written, unchanged }
}
