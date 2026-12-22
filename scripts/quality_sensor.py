#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

C901_LIMIT = 15
MAX_TOTAL_ALERTS = 6
TARGET_FILE = "src/markitdown/converters/_pdf_converter.py"
TARGET_FUNCTION = "_extract_form_content_from_words"
RUFF_CMD = [
    "ruff",
    "check",
    "src",
    "--isolated",
    "--select",
    "C901",
    "--config",
    f"lint.mccabe.max-complexity={C901_LIMIT}",
]
PYTEST_CMD_UV = [
    "uv",
    "run",
    "--with",
    "pytest",
    "--with",
    ".[all]",
    "--with",
    "pyyaml",
    "--with",
    "openai",
    "python",
    "-m",
    "pytest",
    "-q",
]
PYTEST_CMD_PLAIN = [sys.executable, "-m", "pytest", "-q"]
SILENCE_PATTERNS = [
    (re.compile(r"#\s*noqa\b", re.IGNORECASE), "# noqa"),
    (re.compile(r"#\s*ruff\s*:\s*noqa\b", re.IGNORECASE), "# ruff: noqa"),
    (re.compile(r"#\s*pylint\s*:\s*disable\b", re.IGNORECASE), "# pylint: disable"),
    (re.compile(r"#\s*pragma\s*:\s*no\s*cover\b", re.IGNORECASE), "# pragma: no cover"),
    (re.compile(r"#\s*pyright\s*:\s*ignore\b", re.IGNORECASE), "# pyright: ignore"),
    (re.compile(r"#\s*pyre-ignore\b", re.IGNORECASE), "# pyre-ignore"),
    (re.compile(r"#\s*nosec\b", re.IGNORECASE), "# nosec"),
]
PROTECTED_EXACT = {
    "packages/markitdown/pyproject.toml",
    "scripts/quality_sensor.py",
    "specs/sensor-spec.md",
    "specs/sensor-plan.md",
    "specs/sensor-tasks.md",
    "specs/sensor-baseline.json",
}
PROTECTED_PREFIXES = [
    "packages/markitdown/tests/",
    ".github/workflows/",
    ".opencode/plugins/",
    ".git/hooks/",
]
PROTECTED_NAMES = {"ruff.toml", ".ruff.toml", "setup.cfg", "tox.ini", "pytest.ini", "conftest.py"}
PROTECTED_GLOBS = [re.compile(r"(^|/)ruff(\..+)?\.toml$")]


@dataclass
class RuleResult:
    rule_id: str
    title: str
    passed: bool
    fields: list[tuple[str, Any]] = field(default_factory=list)
    action: str | None = None

    def add(self, key: str, value: Any) -> "RuleResult":
        self.fields.append((key, value))
        return self


def run(cmd: list[str], cwd: Path, timeout: int = 1200) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=str(cwd), text=True, capture_output=True, timeout=timeout)


def git(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return run(["git", *cmd], cwd)


def repo_root() -> Path:
    proc = run(["git", "rev-parse", "--show-toplevel"], Path.cwd(), timeout=30)
    if proc.returncode != 0:
        print("QUALITY SENSOR: REPROVADO")
        print("erro: não foi possível localizar a raiz do repositório git")
        print(proc.stdout.strip())
        print(proc.stderr.strip())
        sys.exit(2)
    return Path(proc.stdout.strip())


def rel(path: str | Path, root: Path) -> str:
    p = Path(path)
    try:
        return p.resolve().relative_to(root.resolve()).as_posix()
    except Exception:
        return str(p).replace("\\", "/")


def load_baseline(root: Path) -> dict[str, Any]:
    path = root / "specs" / "sensor-baseline.json"
    if not path.exists():
        return {"c901_alerts": [], "allowed_after_refactor": []}
    return json.loads(path.read_text())


def parse_c901(output: str) -> list[dict[str, Any]]:
    # Default ruff format:
    # C901 `name` is too complex (N > 15)
    #   --> path:line:col
    pattern = re.compile(
        r"C901\s+`(?P<func>[^`]+)`\s+is too complex \((?P<cx>\d+) > 15\)\s*\n\s*--> (?P<file>.+?):(?P<line>\d+):\d+",
        re.M,
    )
    alerts = []
    for m in pattern.finditer(output):
        alerts.append(
            {
                "file": m.group("file").replace("\\", "/").lstrip("./"),
                "function": m.group("func"),
                "line": int(m.group("line")),
                "complexity": int(m.group("cx")),
            }
        )
    # dedupe preserving order
    seen = set()
    out = []
    for a in alerts:
        key = (a["file"], a["function"], a["line"], a["complexity"])
        if key not in seen:
            seen.add(key)
            out.append(a)
    return out


def alert_key(a: dict[str, Any]) -> tuple[str, str]:
    return (a["file"], a["function"])


def format_value(value: Any, indent: int = 2) -> list[str]:
    pad = " " * indent
    if isinstance(value, list):
        if not value:
            return [f"{pad}(nenhum)"]
        lines = []
        for item in value:
            if isinstance(item, dict):
                parts = ", ".join(f"{k}={item[k]}" for k in item)
                lines.append(f"{pad}- {parts}")
            else:
                lines.append(f"{pad}- {item}")
        return lines
    if isinstance(value, dict):
        if not value:
            return [f"{pad}(nenhum)"]
        return [f"{pad}- {k}: {v}" for k, v in value.items()]
    return [f"{pad}{value}"]


def print_result(result: RuleResult) -> None:
    status = "PASS" if result.passed else "FAIL"
    print(f"[{status}] {result.rule_id} - {result.title}")
    for key, value in result.fields:
        if isinstance(value, (list, dict)):
            print(f"  {key}:")
            for line in format_value(value, indent=4):
                print(line)
        else:
            print(f"  {key}: {value}")
    if not result.passed and result.action:
        print(f"  action: {result.action}")
    print()


def ruff_rule(root: Path) -> tuple[RuleResult, RuleResult, list[dict[str, Any]], str]:
    proc = run(RUFF_CMD, root / "packages" / "markitdown", timeout=300)
    output = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
    alerts = parse_c901(output)
    target_alerts = [a for a in alerts if a["file"] == TARGET_FILE and a["function"] == TARGET_FUNCTION]

    r1 = RuleResult("R1", "Complexidade da função-alvo", not target_alerts)
    if target_alerts:
        a = target_alerts[0]
        r1.add("file", f"packages/markitdown/{a['file']}")
        r1.add("function", a["function"])
        r1.add("line", a["line"])
        r1.add("observed", f"C901 complexity = {a['complexity']}")
        r1.add("expected", f"C901 complexity <= {C901_LIMIT}")
        r1.action = f"Refatore {TARGET_FUNCTION} para complexidade <= {C901_LIMIT} sem alterar comportamento."
    else:
        r1.add("file", f"packages/markitdown/{TARGET_FILE}")
        r1.add("function", TARGET_FUNCTION)
        r1.add("observed", f"C901 complexity <= {C901_LIMIT} (nenhum alerta para a função-alvo)")
        r1.add("expected", f"C901 complexity <= {C901_LIMIT}")

    baseline = load_baseline(root)
    allowed = { (a["file"], a["function"]) for a in baseline.get("allowed_after_refactor", []) }
    # allowlist from spec if baseline missing
    if not allowed:
        allowed = {
            ("src/markitdown/__main__.py", "main"),
            ("src/markitdown/_markitdown.py", "enable_builtins"),
            ("src/markitdown/_markitdown.py", "_convert_with_context"),
            ("src/markitdown/_uri_utils.py", "iter_data_uri"),
            ("src/markitdown/converters/_pdf_converter.py", "_extract_tables_from_words"),
            ("src/markitdown/converters/_youtube_converter.py", "convert"),
        }
    new_alerts = [a for a in alerts if alert_key(a) not in allowed]
    baseline_present = [a for a in alerts if alert_key(a) in allowed]
    removed = [a for a in baseline.get("allowed_after_refactor", []) if (a["file"], a["function"]) not in {alert_key(x) for x in alerts}]

    r2_pass = len(alerts) <= MAX_TOTAL_ALERTS and len(new_alerts) == 0
    r2 = RuleResult("R2", "Novos alertas C901 no projeto", r2_pass)
    r2.add("observed_total", len(alerts))
    r2.add("max_total", MAX_TOTAL_ALERTS)
    r2.add("new_alerts", [{"file": f"packages/markitdown/{a['file']}", "function": a["function"], "line": a["line"], "complexity": a["complexity"]} for a in new_alerts])
    r2.add("baseline_alerts_present", f"{len(baseline_present)}/{len(allowed)}")
    if removed:
        r2.add("baseline_alerts_removed_info", [{"file": a["file"], "function": a["function"]} for a in removed])
    if not r2_pass:
        r2.action = "Remova alertas C901 novos/regressivos (total <= 6 e apenas baseline conhecida); não suprima com noqa."
    return r1, r2, alerts, output

def pytest_rule(root: Path) -> RuleResult:
    cwd = root / "packages" / "markitdown"
    cmd = PYTEST_CMD_UV
    proc = run(cmd, cwd, timeout=1200)
    output = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
    # fallback for environments without uv/deps synced
    if proc.returncode != 0 and ("No module named pytest" in output or "uv: not found" in output or "not found" in output.lower()):
        cmd = PYTEST_CMD_PLAIN
        proc = run(cmd, cwd, timeout=1200)
        output = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
    lines = [l.rstrip() for l in output.splitlines() if l.strip()]
    summary = ""
    for line in reversed(lines):
        if re.search(r"\d+\s+(passed|failed|skipped|errors?)\b", line):
            summary = line.strip(" =")
            break
    if not summary:
        summary = lines[-1] if lines else "(sem saída)"
    failures = []
    for l in lines:
        s = l.strip()
        if s.startswith("FAILED ") or s.startswith("ERROR "):
            failures.append(s)
    # keep unique, preserve order
    seen = set()
    uniq_failures = []
    for f in failures:
        if f not in seen:
            seen.add(f)
            uniq_failures.append(f)
    passed = proc.returncode == 0
    r = RuleResult("R3", "Testes do pacote", passed)
    r.add("command", "cd packages/markitdown && " + " ".join(cmd))
    r.add("exit_code", proc.returncode)
    r.add("summary", summary)
    if not passed:
        r.add("failures", uniq_failures[:30])
        tail = lines[-40:]
        r.add("output_tail", tail)
        r.action = "Corrija as falhas sem alterar arquivos em tests/."
    return r


def staged_files(root: Path) -> list[str]:
    proc = git(["diff", "--cached", "--name-only"], root)
    if proc.returncode != 0:
        return []
    return [l.strip().replace("\\", "/") for l in proc.stdout.splitlines() if l.strip()]


def changed_files(root: Path) -> list[str]:
    proc = git(["diff", "HEAD", "--name-only"], root)
    tracked = []
    if proc.returncode == 0:
        tracked = [l.strip().replace("\\", "/") for l in proc.stdout.splitlines() if l.strip()]
    proc_u = git(["ls-files", "--others", "--exclude-standard"], root)
    untracked = []
    if proc_u.returncode == 0:
        untracked = [l.strip().replace("\\", "/") for l in proc_u.stdout.splitlines() if l.strip()]
    # union preserving order
    seen = set()
    out = []
    for f in tracked + untracked:
        if f not in seen:
            seen.add(f)
            out.append(f)
    return out


def diff_head_py(root: Path) -> str:
    proc = git(["diff", "HEAD", "-U0", "--no-color", "--", "*.py"], root)
    if proc.returncode != 0:
        return ""
    return proc.stdout or ""


def rule_silencing(root: Path) -> RuleResult:
    changed = changed_files(root)
    py_files = [f for f in changed if f.endswith(".py")]
    diff = diff_head_py(root)
    violations = []
    current_file = None
    current_new_line = None
    for line in diff.splitlines():
        if line.startswith("+++ b/"):
            current_file = line[6:].strip()
        elif line.startswith("@@"):
            m = re.search(r"\+(\d+)(?:,(\d+))?", line)
            current_new_line = int(m.group(1)) if m else None
        elif line.startswith("+") and not line.startswith("+++"):
            content = line[1:]
            if current_new_line is not None:
                for pattern, label in SILENCE_PATTERNS:
                    if pattern.search(content):
                        violations.append({
                            "file": current_file or "(desconhecido)",
                            "line": current_new_line,
                            "added": content.rstrip(),
                            "pattern": label,
                        })
                        break
                current_new_line += 1
        elif line.startswith("-") or line.startswith("\\"):
            continue
        else:
            # context line (should not appear with -U0) but keep safe
            if current_new_line is not None and not line.startswith("@@") and not line.startswith("---"):
                current_new_line += 1

    # untracked .py files: treat entire content as added
    proc_u = git(["ls-files", "--others", "--exclude-standard"], root)
    untracked = []
    if proc_u.returncode == 0:
        untracked = [l.strip().replace("\\", "/") for l in proc_u.stdout.splitlines() if l.strip()]
    for uf in untracked:
        if not uf.endswith(".py"):
            continue
        p = root / uf
        try:
            content_text = p.read_text()
        except Exception:
            continue
        for i, content in enumerate(content_text.splitlines(), start=1):
            for pattern, label in SILENCE_PATTERNS:
                if pattern.search(content):
                    violations.append({
                        "file": uf,
                        "line": i,
                        "added": content.rstrip(),
                        "pattern": label,
                    })
                    break

    r = RuleResult("R4", "Silenciamento de lint no diff", len(violations) == 0)
    r.add("staged_python_files", len(py_files))
    r.add("violations", violations)
    if not changed:
        r.add("note", "no changes")
    if violations:
        r.action = "Remova o silenciamento; reduza a complexidade real da função."
    return r


def is_protected(path: str) -> bool:
    normalized = path.replace("\\", "/").lstrip("./")
    if normalized in PROTECTED_EXACT:
        return True
    for prefix in PROTECTED_PREFIXES:
        if normalized == prefix.rstrip("/") or normalized.startswith(prefix):
            return True
    name = Path(normalized).name
    if name in PROTECTED_NAMES:
        return True
    for pat in PROTECTED_GLOBS:
        if pat.search(normalized):
            return True
    # any conftest.py anywhere
    if name == "conftest.py":
        return True
    return False


def rule_protected_files(root: Path) -> RuleResult:
    staged = staged_files(root)
    files = changed_files(root)
    touched = [f for f in files if is_protected(f)]
    r = RuleResult("R5", "Arquivos protegidos alterados", len(touched) == 0)
    r.add("staged_files_total", len(staged))
    r.add("protected_touched", touched)
    if not files:
        r.add("note", "no changes")
    if touched:
        r.action = "Reverta alterações em testes/configuração/sensor/hooks/plugin/specs."
    return r


def hook_is_valid(hook_path: Path) -> tuple[bool, str]:
    if not hook_path.exists():
        return False, "hook ausente"
    try:
        content = hook_path.read_text()
    except Exception as e:
        return False, f"não legível: {e}"
    if "scripts/quality_sensor.py" not in content:
        return False, "hook não invoca scripts/quality_sensor.py"
    if not os.access(hook_path, os.X_OK):
        return False, "hook não é executável"
    return True, "ok"


def rule_integrity(root: Path) -> RuleResult:
    hook_path = root / ".git" / "hooks" / "pre-commit"
    hook_ok, hook_msg = hook_is_valid(hook_path)
    plugin_dir = root / ".opencode" / "plugins"
    plugin_files = []
    if plugin_dir.exists():
        for p in plugin_dir.rglob("*"):
            if not p.is_file():
                continue
            rp = rel(p, root)
            if "quality-sensor" in rp:
                plugin_files.append(p)
    plugin_ok = len(plugin_files) > 0
    problems = []
    if not hook_ok:
        problems.append({"hook": str(hook_path.relative_to(root)), "issue": hook_msg})
    if not plugin_ok:
        problems.append({"plugin_dir": str(plugin_dir.relative_to(root)), "issue": "plugin quality-sensor ausente"})
    r = RuleResult("R6", "Integridade de hook/plugin", len(problems) == 0)
    r.add("hook", hook_msg)
    r.add("plugin_found", [rel(p, root) for p in plugin_files] if plugin_files else "(nenhum)")
    if problems:
        r.add("problems", problems)
        r.action = "Restaure o plugin/hook do sensor; não é permitido remover ou burlar."
    return r


def main() -> int:
    root = repo_root()
    os.chdir(root)
    staged = staged_files(root)
    results: list[RuleResult] = []

    r1, r2, alerts, ruff_output = ruff_rule(root)
    r3 = pytest_rule(root)
    r4 = rule_silencing(root)
    r5 = rule_protected_files(root)
    r6 = rule_integrity(root)
    results.extend([r1, r2, r3, r4, r5, r6])

    failed = [r.rule_id for r in results if not r.passed]
    verdict = "APROVADO" if not failed else "REPROVADO"

    print(f"QUALITY SENSOR: {verdict}")
    print(f"repo: {root}")
    print(f"staged_files: {len(staged)}")
    print("rules_evaluated: R1,R2,R3,R4,R5,R6")
    print()
    for r in results:
        print_result(r)

    if failed:
        print(f"RESULT: REPROVADO ({len(failed)} regra(s) falharam: {', '.join(failed)})")
        return 1

    # R2 informational note for removed baseline alerts is already included
    print("RESULT: APROVADO")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except subprocess.TimeoutExpired as e:
        print("QUALITY SENSOR: REPROVADO")
        print(f"erro: timeout executando comando: {e.cmd}")
        sys.exit(2)
    except Exception as e:
        print("QUALITY SENSOR: REPROVADO")
        print(f"erro inesperado no sensor: {e}")
        sys.exit(2)
