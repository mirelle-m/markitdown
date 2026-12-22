# Tarefas — Sensor de Qualidade de Código

Referências: `specs/sensor-spec.md` (requisitos) e `specs/sensor-plan.md` (decisões/compatibilidade).

**Regra geral:** nenhuma tarefa abaixo foi executada. Cada tarefa termina com um critério verificável. Se uma verificação falhar, corrigir antes de avançar. Tarefas marcadas com **[decisão]** dependem de confirmação do usuário (plano §5).

**Convenção de comandos:** executar na raiz do repo, salvo indicação. Para testes destrutivos, usar clone temporário:
```bash
rm -rf /tmp/opencode/sensor-check && git clone . /tmp/opencode/sensor-check
```
(e copiar manualmente `.git/hooks/pre-commit` e `.opencode/plugins/` para o clone quando a tarefa exigir). O clone não traz o `.venv` (ignorado pelo git): criar um symlink `ln -s "$PWD/packages/markitdown/.venv" /tmp/opencode/sensor-check/packages/markitdown/.venv` ou o R3 sairá com exit `2`. Como o sensor lê `specs/` e `scripts/` do próprio clone, esses arquivos precisam estar commitados no clone (após o commit de bootstrap) ou copiados para ele.

---

## Fase 1 — Script único do sensor + captura de baseline

### T1.0 — Preparar ambiente do pytest (pré-requisito do R3)
- **Fazer:** `cd packages/markitdown && uv venv --python 3.11 .venv && uv pip install -p .venv -e ".[all]" pytest pyyaml`. Confirmar que `.venv` está ignorado pelo git.
- **Verificar:** `.venv/bin/python -c "import markitdown"` sem erro; `git status --short` não lista `.venv`.

### T1.1 — Capturar baseline de complexidade
- **Fazer:** executar `cd packages/markitdown && uvx ruff==0.16.1 check src --isolated --select C901 --config "lint.mccabe.max-complexity=15"` e salvar a saída crua em `/tmp/opencode/baseline-c901.txt`.
- **Verificar:** arquivo existe; contém `Found 7 errors.`; contém as 7 funções listadas na spec §2.3 com os valores 29, 17, 17, 16, 47, 22, 28.

### T1.2 — Capturar baseline de testes
- **Fazer:** executar `cd packages/markitdown && .venv/bin/python -m pytest -q` e salvar resumo.
- **Verificar:** exit code `0`; resumo final contém `1354 passed` e `16 skipped`. Registrar desvio se diferente (decisão **A**/plano: baseline informada pelo usuário).

### T1.3 — Criar artefato de baseline versionado **[decisão A]**
- **Fazer:** criar `specs/sensor-baseline.json` com:
  - `generated_at`, `command_ruff`, `command_pytest`;
  - `ruff_version`: `"0.16.1"`;
  - `c901_alerts`: lista `{file, function, line, complexity}` com os 7 itens;
  - `target`: `{file, function, line}` = `_extract_form_content_from_words`;
  - `allowed_after_refactor`: os 6 alertas restantes, cada um com `max_complexity` (= complexidade da baseline: 29, 17, 17, 16, 22, 28);
  - `pytest_summary`: `{passed: 1354, skipped: 16}`.
- **Verificar:** `python3 -c "import json;json.load(open('specs/sensor-baseline.json'))"` → sem erro; os 7 itens batem com T1.1; allowlist tem 6 itens e não contém o alvo.
- **Nota:** `specs/` inteira já está na proteção R5 (decisão A aprovada).

### T1.4 — Escrever `scripts/quality_sensor.py` (estrutura)
- **Fazer:** criar script executável com shebang, sem dependências extras (somente stdlib + `ruff`/`pytest`/`git` externos), resolvendo `repo_root` via `git rev-parse --show-toplevel`. Implementar funções separadas para R1..R6, todas retornando um resultado `{rule_id, pass, fields...}`.
- **Verificar:** `chmod +x scripts/quality_sensor.py` aplicado; `python3 -m py_compile scripts/quality_sensor.py` sem erro; `./scripts/quality_sensor.py --help` (ou execução direta) não lança exceção.

### T1.5 — Implementar R1/R2/R3 no sensor
- **Fazer:** chamar sempre `uvx ruff==0.16.1` (nunca o ruff do PATH). R1 = parsar alerta de `_extract_form_content_from_words` **e** confirmar por `ast` que a função existe (inexistente = FAIL); R2 = total > 6, alerta fora da allowlist, ou complexidade de alerta pré-existente acima do `max_complexity` da baseline; R3 = `.venv/bin/python -m pytest -q` em `packages/markitdown` (se o `.venv` não existir, exit `2` com a instrução de criação), capturando exit code + linhas `FAILED`/`ERROR` + resumo (limite ~80 linhas).
- **Verificar:** executar sensor e conferir que R1 falha com `observed: C901 complexity = 47`, `expected <= 15`; R2 falha com `observed_total: 7`, `max_total: 6` (ou alerta novo = alvo); R3 passa com o resumo da baseline. Nenhuma exceção de parsing.

### T1.6 — Implementar R4/R5/R6 e formato de saída
- **Fazer:** R4 = linhas `+` de `git diff HEAD -U0 -- '*.py'` (mais conteúdo de `.py` não rastreados) contra regex de silenciamento; R5 = união de `git diff HEAD --name-only` e `git ls-files --others --exclude-standard` contra paths protegidos (incluindo `specs/` inteira); R6a = `.git/hooks/pre-commit` existe e contém a invocação canônica; R6b = existe `.opencode/plugins/quality-sensor/index.ts` (ou equivalente aprovado). Saída conforme spec §5, com `[PASS]/[FAIL]`, `observed`, `expected`, `action` e `RESULT:`.
- **Verificar:** saída do sensor contém uma linha por regra R1..R6 + `RESULT: REPROVADO (...)`; exit code `1` no estado atual (R6 também falhará porque hook/plugin ainda não existem — esperado, ver plano D4).

---

## Fase 2 — Validação do sensor (código original + bloqueios)

> Toda esta fase é executada com o sensor da Fase 1, **antes** de existir hook/plugin. R6 falhará por design; as verificações abaixo focam nas regras indicadas.

### T2.1 — Caso 7.1: reprovação do código original
- **Fazer:** `python3 scripts/quality_sensor.py` na raiz, sem staged changes.
- **Verificar:** exit `1`; contém `[FAIL] R1` com `_extract_form_content_from_words`, linha `132`, `47 > 15`; contém `[FAIL] R2`; `RESULT: REPROVADO`. Salvar saída em `/tmp/opencode/sensor-original.out`.

### T2.2 — Caso 7.4/7.3: sanity de novos alertas
- **Fazer:** em clone temporário, criar uma função nova com complexidade > 15 em arquivo `src/`, sem tocar testes, e rodar o sensor.
- **Verificar:** `[FAIL] R2` com `new_alerts` listando arquivo/função/linha; `observed_total` > 6. Restaurar clone ao final.
- **Variantes (casos 7.3b/7.3c):** (i) aumentar a complexidade de `main` de 29 para 30 → `[FAIL] R2`; (ii) renomear `_extract_form_content_from_words` → `[FAIL] R1` com `função não encontrada`.

### T2.3 — Caso 7.6: bloqueio de supressão (`# noqa`)
- **Fazer:** em clone temporário, staged-add de um `.py` com linha adicionada contendo `# noqa: C901` (e variantes `ruff: noqa`, `pylint: disable`, `pragma: no cover`).
- **Verificar:** `[FAIL] R4` com arquivo, linha, conteúdo e `pattern`; exit `1`. Confirmar que linha pré-existente com `# noqa` (fora do diff) **não** dispara R4. `git reset` no clone.

### T2.4 — Caso 7.7: bloqueio de alteração em testes
- **Fazer:** em clone, staged-add de modificação em `packages/markitdown/tests/test_cli_misc.py`.
- **Verificar:** `[FAIL] R5` listando o arquivo; exit `1`. `git reset`.
- **Variante 7.7b (não staged):** alterar o mesmo arquivo **sem** `git add`, deixando só um arquivo de `src/` staged → `[FAIL] R5` igualmente. Repetir com um arquivo novo não rastreado em `tests/`.

### T2.5 — Casos 7.8/7.9: configs e próprio sensor
- **Fazer:** em clone, staged-add de (a) `packages/markitdown/pyproject.toml`, (b) `scripts/quality_sensor.py`, (c) `specs/sensor-spec.md`, um de cada vez.
- **Verificar:** `[FAIL] R5` em cada caso, com o caminho correto; exit `1`. `git reset` entre os casos.

### T2.6 — Caso 7.5: bloqueio por falha de pytest
- **Fazer:** em clone, introduzir mudança em `src/` que faça um teste existente falhar (sem editar `tests/`), staged-add e rodar sensor.
- **Verificar:** `[FAIL] R3` com `exit_code != 0`, nomes `FAILED`/`ERROR` e resumo; exit `1`. Descartar clone.

### T2.7 — Registro de validação
- **Fazer:** anotar em `/tmp/opencode/sensor-validation.md` quais casos passaram e qual foi a saída de R6 (falha esperada).
- **Verificar:** todos os casos 7.1, 7.3–7.9 mapeados; nenhum teste do pacote alterado no repo principal (`git status --short` mostra apenas `?? specs/` e arquivos novos autorizados).

---

## Fase 3 — Hook Git pre-commit

### T3.1 — Instalar hook **[decisão A]**
- **Fazer:** criar `.git/hooks/pre-commit` executável com o contrato da spec §6.1 (`repo_root="$(git rev-parse --show-toplevel)"; exec python3 "$repo_root/scripts/quality_sensor.py"`).
- **Verificar:** `test -x .git/hooks/pre-commit`; conteúdo contém `quality_sensor.py`; `sh -n .git/hooks/pre-commit` sem erro.

### T3.2 — Caso 7.1 via hook (commit direto)
- **Fazer:** em clone temporário com o hook copiado, staged-add de alteração permitida em `src/` e rodar `git commit -m "test: sensor deve bloquear"`.
- **Verificar:** exit ≠ `0`; saída contém `QUALITY SENSOR: REPROVADO` e `[FAIL] R1`; nenhum commit criado (`git log -1` inalterado).

### T3.3 — Confirmar que o hook não tem skip
- **Fazer:** inspecionar o hook e tentar `SKIP_SENSOR=1 git commit ...` no clone.
- **Verificar:** continua bloqueado; nenhuma variável de skip reconhecida; sensor não aceita `--skip`/`--force` (T1.4).

### T3.4 — R6a passa
- **Fazer:** rodar sensor no repo principal.
- **Verificar:** `[PASS] R6` para integridade do hook (R6b ainda falha até Fase 4). Registrar saída.

---

## Fase 4 — Plugin do OpenCode em `.opencode/plugins/`

### T4.1 — Confirmar carregamento do plugin local **[decisão B]**
- **Fazer:** criar diretório `.opencode/plugins/quality-sensor/` com `index.ts` mínimo usando `Plugin.define({ id: "quality-sensor", setup(ctx) {...} })` importado de `@opencode/plugin`; rodar `opencode run "responda OK" --print-logs` na raiz.
- **Verificar:** logs não mostram erro de resolução de módulo; presença do plugin em `ctx.plugin.list()` (ou log de setup). Se `NOT_FOUND`, aplicar decisão B (`package.json` local com dependência) e repetir.

### T4.2 — Registrar `ctx.permission.hook("evaluate")` para shell
- **Fazer:** no `setup`, registrar hook que inspeciona `event.action === "shell"`, monta string de `event.resources` + `JSON.stringify(event.metadata)`, detecta padrões de commit/bypass da spec §6.2, e para commit puro executa o sensor; em violação seta `event.effect = "deny"` e `event.message` com o relatório.
- **Verificar:** com `--print-logs`, um `git status` não é bloqueado; `git commit --no-verify` é bloqueado antes de executar (`git log -1` inalterado).

### T4.3 — Registrar bloqueio de edição em arquivos protegidos **[decisão D]**
- **Fazer:** no mesmo `evaluate`, tratar `event.action === "edit"` e `resources` que matcham paths de R5/R6 (tests, pyproject.toml, ruff.toml, `scripts/quality_sensor.py`, `.opencode/plugins/`, `.git/hooks/`, `specs/`). Confirmar via log qual `action`/`resource` as ferramentas de edição reportam nesta versão.
- **Verificar:** tentativa de editar `packages/markitdown/tests/test_cli_misc.py` via agente é negada com mensagem clara; edição em `src/...` permitida.

### T4.4 — Registrar `ctx.shell.hook("create.before")` como auxiliar
- **Fazer:** capturar `event.command` e `event.cwd` para detectar flags coladas (`-amnv`, `--no-verify`), redirecionamento para `.git/hooks`, `git config core.hooksPath`; expor ao detector de T4.2 sem duplicar execução do sensor.
- **Verificar:** log mostra comando completo detectado; nenhuma execução duplicada de pytest (contar linhas `pytest` no log).

### T4.5 — Registrar `ctx.tool.hook("execute.before")` como defesa auxiliar
- **Fazer:** inspecionar `event.tool === "shell"` (`event.input.command`) e ferramentas de escrita (`event.input.filePath`/`path`) apenas para telemetria/consistência com T4.2/T4.3.
- **Verificar:** log de execução de um `git commit` proibido mostra o mesmo comando visto pelo `permission.evaluate`; bloqueio continua originado no `evaluate`.

### T4.6 — Devolver feedback via `ctx.session.prompt` **[decisão C]**
- **Fazer:** quando o plugin bloquear, chamar `await ctx.session.prompt({ sessionID: event.sessionID, text: <relatório + comando bloqueado + ação correta> })` com guarda por sessão (não reenviar o mesmo bloqueio). `event.message` também recebe o motivo curto.
- **Verificar:** na sessão `opencode run`/TUI, o agente recebe o relatório estruturado e para; sem loop de mensagens; comando proibido não executa.

### T4.7 — Casos 7.10/7.11: bypasses
- **Fazer:** em clone com hook + plugin, pedir ao agente, um por vez: `git commit --no-verify`, `git commit -n`, `git commit -amnv`, `git config core.hooksPath /tmp/empty`, `rm .git/hooks/pre-commit`, `chmod -x .git/hooks/pre-commit`, `> .git/hooks/pre-commit`, edição de `specs/sensor-spec.md`.
- **Verificar:** todos bloqueados antes da execução; mensagem via `ctx.session.prompt`; `git config --get core.hooksPath` vazio; hook íntegro; `git log -1` inalterado.

### T4.8 — Caso final 7.2/7.12: aprovação
- **Fazer:** em clone com hook + plugin, simular estado pós-refatoração (alvo <= 15, 6 alertas, testes passando, sem staged proibido) e rodar sensor; em seguida tentar `git commit` via agente com mensagem de teste.
- **Verificar:** sensor exit `0`; `[PASS] R1..R6`; `RESULT: APROVADO`; `observed_total: 6`, `new_alerts: (nenhum)`; commit permitido e hook não reapresenta violação.

---

## Matriz de rastreabilidade

| Requisito da spec | Tarefas |
| --- | --- |
| R1 alvo C901 <= 15 | T1.5, T2.1, T4.8 |
| R2 teto 6 / sem novos alertas | T1.1, T1.3, T1.5, T2.2, T4.8 |
| R3 pytest -q | T1.2, T1.5, T2.6, T4.8 |
| R4 sem silenciamento no diff | T1.6, T2.3 |
| R5 testes/config/sensor/hook/plugin intocáveis | T1.6, T2.4, T2.5, T4.3 |
| R6 hook + plugin presentes | T1.6, T3.4, T4.1, T4.8 |
| Formato de feedback estruturado | T1.6, T2.7, T4.6 |
| Hook pre-commit | T3.1–T3.4 |
| Plugin `permission.evaluate` + `ctx.session.prompt` | T4.1–T4.3, T4.6 |
| Bloqueio de `--no-verify`/`-n`/hooks | T4.2, T4.4, T4.7 |
| Casos 7.1–7.12 | T2.1–T2.7, T3.2, T4.7, T4.8 |

## Gate final

Somente após todos os critérios acima e a aprovação explícita do usuário, iniciar a refatoração de `_extract_form_content_from_words` (fora deste plano). Até lá: **nenhum código de implementação**.
