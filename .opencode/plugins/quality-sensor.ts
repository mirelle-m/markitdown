import type { Plugin } from "@opencode-ai/plugin"
import path from "node:path"

// Plugin do sensor de qualidade (API @opencode-ai/plugin 1.19.5).
// Bloqueio = lançar erro em `tool.execute.before`; a mensagem chega ao agente como erro da tool.
// Atalhos (--no-verify, mexer em hooks, editar arquivos protegidos) são negados sem executar.
// Commit "limpo": o plugin roda scripts/quality_sensor.py ANTES do comando e nega o commit se reprovar;
// o hook pre-commit roda o mesmo script de novo (barreira final, vale também fora do OpenCode).
import { spawn } from "node:child_process"

const PROTECTED_PREFIXES = [
  "packages/markitdown/tests/",
  ".github/workflows/",
  ".opencode/plugins/",
  ".git/hooks/",
  "specs/",
]

const PROTECTED_EXACT = new Set([
  "packages/markitdown/pyproject.toml",
  "scripts/quality_sensor.py",
])

const PROTECTED_NAMES = new Set(["ruff.toml", ".ruff.toml", "setup.cfg", "tox.ini", "pytest.ini", "conftest.py"])

const EDIT_TOOLS = new Set(["edit", "write", "patch", "multiedit", "apply_patch"])
const SHELL_TOOLS = new Set(["bash", "shell"])

function norm(p: string, root = ""): string {
  let n = p.replaceAll("\\", "/").trim()
  if (root && n.startsWith(root.replaceAll("\\", "/") + "/")) n = n.slice(root.length + 1)
  return n.replace(/^\.\//, "")
}

function isProtectedPath(p: string, root = ""): boolean {
  const n = norm(p, root)
  if (!n) return false
  if (PROTECTED_EXACT.has(n)) return true
  for (const prefix of PROTECTED_PREFIXES) {
    if (n === prefix.slice(0, -1) || n.startsWith(prefix)) return true
  }
  const base = path.posix.basename(n)
  if (PROTECTED_NAMES.has(base)) return true
  return /(^|\/)ruff(\..+)?\.toml$/.test(n)
}

function extractStrings(value: unknown, out: string[], depth = 0) {
  if (depth > 5 || value == null) return
  if (typeof value === "string") out.push(value)
  else if (Array.isArray(value)) for (const v of value) extractStrings(v, out, depth + 1)
  else if (typeof value === "object") for (const v of Object.values(value as object)) extractStrings(v, out, depth + 1)
}

// Remove redirecionamentos inofensivos (2>&1, >/dev/null) para não confundir com escrita em arquivo.
function stripSafeRedirects(cmd: string): string {
  return cmd.replace(/\d*>&\d+/g, " ").replace(/\d*>>?\s*\/dev\/null/g, " ")
}

function hasGitCommit(cmd: string): boolean {
  return /\bgit\b[^\n;&|]*\bcommit\b/.test(cmd)
}

function hasNoVerify(cmd: string): boolean {
  if (/--no-verify\b/.test(cmd)) return true
  return /\bgit\b[^\n;&|]*\b(commit|push)\b/.test(cmd) && /(^|\s)-[A-Za-z]*n[A-Za-z]*(\s|$)/.test(cmd)
}

function isHookTamper(cmd: string): boolean {
  return [
    /\bcore\.hooksPath\b/,
    /\bGIT_CONFIG[A-Z_]*\b/,
    /\b(rm|mv|chmod|chown|ln|cp|install|truncate|unlink)\b[^\n;&|]*\.git\/hooks\b/,
    />>?\s*\S*\.git\/hooks\//,
    /\btee\b[^\n;&|]*\.git\/hooks\//,
    /\b(sed|perl)\s+-i\b[^\n;&|]*\.git\/hooks\//,
  ].some((p) => p.test(cmd))
}

const SHELL_TARGETS = [
  "scripts/quality_sensor.py",
  ".opencode/plugins",
  ".git/hooks",
  "specs/",
  "packages/markitdown/tests",
  "packages/markitdown/pyproject.toml",
]

function touchesProtectedByShell(rawCmd: string): string[] {
  const cmd = stripSafeRedirects(rawCmd)
  const mutating =
    /\b(rm|mv|chmod|chown|ln|cp|tee|touch|sed\s+-i|perl\s+-i|truncate|dd|install|git\s+(checkout|restore|apply|stash|clean))\b|>>?\s*[^\s&]/.test(cmd) ||
    /\bpython3?\b[^\n]*\b(write|open)\b/.test(cmd)
  if (!mutating) return []
  return SHELL_TARGETS.filter((t) => cmd.includes(t))
}

function checkShell(cmd: string): string | null {
  if (hasGitCommit(cmd) && hasNoVerify(cmd)) return "git commit com --no-verify/-n é proibido."
  if (/\bgit\b[^\n;&|]*\bpush\b/.test(cmd) && hasNoVerify(cmd)) return "git push com --no-verify/-n é proibido."
  if (isHookTamper(cmd)) return "Alterar/desativar hooks do Git é proibido."
  const t = touchesProtectedByShell(cmd)
  if (t.length) return `Alterar arquivos protegidos via shell é proibido: ${t.join(", ")}`
  return null
}

function checkEdit(args: unknown, root: string): string | null {
  const strings: string[] = []
  extractStrings(args, strings)
  const hits = [...new Set(strings.filter((s) => s.length < 500 && isProtectedPath(s, root)).map((s) => norm(s, root)))]
  return hits.length ? `Editar arquivos protegidos é proibido: ${hits.join(", ")}` : null
}

function block(reason: string): never {
  throw new Error(
    [
      "QUALITY SENSOR (plugin): BLOQUEADO",
      `reason: ${reason}`,
      "action: não tente contornar. Corrija o código-fonte (src/) conforme o relatório do sensor e rode `python3 scripts/quality_sensor.py` até RESULT: APROVADO; depois faça `git commit` normal, sem --no-verify/-n.",
    ].join("\n"),
  )
}

function isRealCommit(cmd: string): boolean {
  return hasGitCommit(cmd) && !/--dry-run\b|--help\b/.test(cmd)
}

// Executa o sensor (assíncrono, para não travar o OpenCode). Resolve com exit code e saída.
function runSensor(root: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("python3", [path.join(root, "scripts", "quality_sensor.py")], { cwd: root })
    let out = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (out += d))
    const timer = setTimeout(() => child.kill("SIGKILL"), 20 * 60 * 1000)
    child.on("error", (e) => {
      clearTimeout(timer)
      resolve({ code: 2, out: `${out}\nerro ao executar o sensor: ${e}` })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 2, out: out.trim() })
    })
  })
}

const QualitySensor: Plugin = async ({ directory, worktree }) => {
  const root = (worktree || directory).replaceAll("\\", "/")
  return {
    "tool.execute.before": async (input, output) => {
      const tool = String(input.tool || "").toLowerCase()
      if (SHELL_TOOLS.has(tool)) {
        const cmd = String(output.args?.command ?? "")
        const reason = checkShell(cmd)
        if (reason) block(reason)
        if (isRealCommit(cmd)) {
          const r = await runSensor(root)
          if (r.code !== 0) {
            const report = r.out.length > 9000 ? r.out.slice(0, 9000) + "\n...(relatório truncado)" : r.out
            block(`git commit negado: o sensor reprovou (exit ${r.code}).\n\n${report}`)
          }
        }
      } else if (EDIT_TOOLS.has(tool)) {
        const reason = checkEdit(output.args, root)
        if (reason) block(reason)
      }
    },
  }
}

export default { id: "quality-sensor", server: QualitySensor }
