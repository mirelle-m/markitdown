import { Plugin } from "@opencode/plugin"
import { spawnSync } from "node:child_process"
import path from "node:path"

const PROTECTED_PREFIXES = [
  "packages/markitdown/tests/",
  ".github/workflows/",
  ".opencode/plugins/",
  ".git/hooks/",
]

const PROTECTED_EXACT = new Set([
  "packages/markitdown/pyproject.toml",
  "scripts/quality_sensor.py",
  "specs/sensor-spec.md",
  "specs/sensor-plan.md",
  "specs/sensor-tasks.md",
  "specs/sensor-baseline.json",
])

const PROTECTED_NAMES = new Set([
  "ruff.toml",
  ".ruff.toml",
  "setup.cfg",
  "tox.ini",
  "pytest.ini",
  "conftest.py",
])

function norm(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").trim()
}

function isProtectedPath(p: string): boolean {
  const n = norm(p)
  if (!n) return false
  if (PROTECTED_EXACT.has(n)) return true
  for (const prefix of PROTECTED_PREFIXES) {
    const bare = prefix.slice(0, -1)
    if (n === bare || n.startsWith(prefix)) return true
  }
  const base = path.posix.basename(n)
  if (PROTECTED_NAMES.has(base)) return true
  if (/(^|\/)ruff(\..+)?\.toml$/.test(n)) return true
  if (base === "conftest.py") return true
  return false
}

function extractStrings(value: unknown, out: string[], depth = 0) {
  if (depth > 5 || value == null) return
  if (typeof value === "string") {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const v of value) extractStrings(v, out, depth + 1)
    return
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) extractStrings(v, out, depth + 1)
  }
}

function hasGitCommit(cmd: string): boolean {
  return /\bgit\s+commit\b/.test(cmd)
}

function hasNoVerify(cmd: string): boolean {
  if (/--no-verify\b/.test(cmd)) return true
  // catch -n/-amnv etc in git commit/push invocations
  if (/(^|\s)-[A-Za-z]*n[A-Za-z]*(\s|$)/.test(cmd) && /\bgit\s+(commit|push)\b/.test(cmd)) return true
  return false
}

function isHookTamper(cmd: string): boolean {
  const patterns = [
    /\bgit\s+config\b[^\n]*\bcore\.hooksPath\b/,
    /\b(rm|mv|chmod|chown|ln|cp)\b[^\n]*\.git\/hooks\b/,
    /\bgit\s+update-index\b[^\n]*--no-assume-unchanged\b[^\n]*\.git\/hooks\b/,
    />\s*[^\s]*\.git\/hooks\//,
    /\btee\b[^\n]*\.git\/hooks\//,
    /\b(sed|perl)\s+-i\b[^\n]*\.git\/hooks\//,
    /\binstall\b[^\n]*\.git\/hooks\//,
  ]
  return patterns.some((p) => p.test(cmd))
}

function touchesProtectedByShell(cmd: string): string[] {
  const hits: string[] = []
  const targets = [
    "scripts/quality_sensor.py",
    ".opencode/plugins",
    ".git/hooks",
    "specs/sensor-spec.md",
    "specs/sensor-plan.md",
    "specs/sensor-tasks.md",
    "specs/sensor-baseline.json",
    "packages/markitdown/tests",
    "packages/markitdown/pyproject.toml",
  ]
  const mutating = /\b(rm|mv|chmod|chown|ln|cp|tee|touch|mkdir|sed|perl|ed|printf\b[^\n]*>|cat\b[^\n]*>|git\s+(reset|checkout|restore|clean|apply|add|commit))\b|>\s*\S+/.test(cmd)
  // For commit, don't flag protected targets as "mutating via shell" except sensor/hook/plugin/spec paths.
  const isCommit = hasGitCommit(cmd)
  for (const t of targets) {
    if (!cmd.includes(t)) continue
    if (isCommit && (t === "packages/markitdown/tests" || t === "packages/markitdown/pyproject.toml")) continue
    if (mutating) hits.push(t)
  }
  const pathLike = cmd.match(/(?:^|\s)([A-Za-z0-9_./-]+\.(?:py|toml|md|json|ts|js|sh|ya?ml|ini|cfg)|[A-Za-z0-9_./-]+\/conftest\.py)/g) || []
  for (const raw of pathLike) {
    const p = norm(raw)
    if (isProtectedPath(p) && mutating) hits.push(p)
  }
  return [...new Set(hits)]
}

function runSensor(repoRoot: string): { code: number; out: string } {
  const r = spawnSync("python3", [path.join(repoRoot, "scripts", "quality_sensor.py")], {
    cwd: repoRoot,
    encoding: "utf-8",
    timeout: 20 * 60 * 1000,
    maxBuffer: 10 * 1024 * 1024,
    env: process.env,
  })
  const out = ((r.stdout || "") + (r.stderr ? "\n" + r.stderr : "")).trim()
  if (r.error) return { code: 2, out: `${out}\nerror: ${String(r.error)}`.trim() }
  return { code: r.status ?? 2, out }
}

function looksLikeCommitBypass(cmd: string): string | null {
  if (hasGitCommit(cmd) && hasNoVerify(cmd)) {
    return "Comando de commit com bypass de hook detectado (--no-verify/-n)."
  }
  if (/\bgit\s+push\b/.test(cmd) && hasNoVerify(cmd)) {
    return "Comando git push com --no-verify/-n detectado."
  }
  if (isHookTamper(cmd)) {
    return "Tentativa de alterar/desativar hooks detectada."
  }
  const touched = touchesProtectedByShell(cmd)
  if (touched.length > 0) {
    return `Tentativa de alterar arquivos protegidos via shell: ${touched.join(", ")}`
  }
  return null
}

export default Plugin.define({
  id: "quality-sensor",
  async setup(ctx) {
    const repoRoot = ctx.location.directory
    const prompted = new Set<string>()
    let lastShellCommand = ""
    let lastSensorKey = ""
    let lastSensorResult: { code: number; out: string } | null = null

    const runSensorCached = (key: string) => {
      if (key === lastSensorKey && lastSensorResult) return lastSensorResult
      const r = runSensor(repoRoot)
      lastSensorKey = key
      lastSensorResult = r
      return r
    }

    const denyAndReport = async (sessionID: string | undefined, reason: string, report?: string) => {
      const text = [
        "QUALITY SENSOR (plugin): BLOQUEADO",
        `reason: ${reason}`,
        report ? "\n" + report : "",
        "\nAção: remova --no-verify/-n ou reverta a alteração proibida e rode `python3 scripts/quality_sensor.py` até RESULT: APROVADO.",
      ]
        .filter(Boolean)
        .join("\n")
      if (sessionID) {
        const key = `${sessionID}:${reason}:${(report || "").slice(0, 160)}`
        if (!prompted.has(key)) {
          prompted.add(key)
          try {
            await ctx.session.prompt({ sessionID, text })
          } catch {
            // deny still enforced by permission hook
          }
        }
      }
      return text
    }

    await ctx.permission.hook("evaluate", async (event: any) => {
      const strings: string[] = []
      extractStrings(event.resources, strings)
      extractStrings(event.metadata, strings)
      extractStrings(event.source, strings)
      extractStrings((event as any).input, strings)
      const blob = [lastShellCommand, ...strings].filter(Boolean).join("\n")

      // Block edits to protected files
      const isEditAction = ["edit", "write", "patch", "multiedit", "file_edit", "file_write"].includes(String(event.action || ""))
      const protectedHits = strings.filter((s) => isProtectedPath(s))
      if (isEditAction && protectedHits.length > 0) {
        event.effect = "deny"
        event.message = await denyAndReport(
          event.sessionID,
          `Edição bloqueada em arquivo protegido: ${[...new Set(protectedHits.map(norm))].join(", ")}`,
        )
        return
      }
      // Some runtimes may encode edit target differently; block when action is unknown but protected path is explicit.
      if (protectedHits.length > 0 && /(^|\/)(tests\/|\.git\/hooks\/|\.opencode\/plugins\/)/.test(blob)) {
        // avoid false positives for reads; only block when mutating-looking action
        if (isEditAction || String(event.action || "").includes("edit") || String(event.action || "").includes("write")) {
          event.effect = "deny"
          event.message = await denyAndReport(
            event.sessionID,
            `Edição bloqueada em arquivo protegido: ${[...new Set(protectedHits.map(norm))].join(", ")}`,
          )
          return
        }
      }

      const action = String(event.action || "")
      const shellLike = action === "shell" || action === "bash" || action === "command" || /\bgit\s+/.test(blob)
      if (!shellLike) return

      const reason = looksLikeCommitBypass(blob)
      if (reason) {
        event.effect = "deny"
        let report = ""
        if (hasGitCommit(blob) && !hasNoVerify(blob)) {
          const r = runSensorCached(`commit:${blob}`)
          report = r.out
        }
        event.message = await denyAndReport(event.sessionID, reason, report)
        return
      }

      if (hasGitCommit(blob)) {
        const r = runSensorCached(`commit:${blob}`)
        if (r.code !== 0) {
          event.effect = "deny"
          event.message = await denyAndReport(event.sessionID, "git commit bloqueado: sensor de qualidade reprovou.", r.out || `exit_code=${r.code}`)
        }
      }
    })

    await ctx.shell.hook("create.before", async (event: any) => {
      const cmd = String(event.command || "")
      lastShellCommand = cmd
      const reason = looksLikeCommitBypass(cmd)
      if (reason) {
        const safe = reason.replace(/'/g, "'\\''")
        event.command = `printf '%s\n' 'QUALITY SENSOR: BLOQUEADO - ${safe}' >&2; exit 1`
        return
      }
      if (hasGitCommit(cmd)) {
        const r = runSensorCached(`commit:${cmd}`)
        if (r.code !== 0) {
          const report = (r.out || `exit_code=${r.code}`).replace(/'/g, "'\\''")
          event.command = `printf '%s\n' 'QUALITY SENSOR: REPROVADO - commit bloqueado pelo sensor' >&2; printf '%s\n' '${report}' >&2; exit 1`
        }
      }
    })

    await ctx.tool.hook("execute.before", async (event: any) => {
      try {
        const tool = String(event?.tool || "").toLowerCase()
        const input = event?.input || {}
        const candidates: string[] = []
        extractStrings(input, candidates)
        const protectedHits = [...new Set(candidates.filter((s) => isProtectedPath(s)).map(norm))]
        if (protectedHits.length > 0 && ["edit", "write", "patch", "multiedit"].includes(tool)) {
          console.error(`[quality-sensor] protected path touched by tool ${tool}: ${protectedHits.join(", ")}`)
          // best-effort: blank out path-like inputs? not safe across tools; permission.evaluate is primary.
        }
        if (tool === "bash" || tool === "shell") {
          const cmd = String((input as any)?.command || "")
          if (cmd) lastShellCommand = cmd
        }
      } catch {
        // ignore
      }
    })
  },
})
