# Spec — Sensor de Qualidade de Código (C901 / Refatoração PDF)

## 1. Objetivo

Definir um sensor único de qualidade que bloqueie regressões durante a refatoração de complexidade ciclomática em `packages/markitdown/src/markitdown/converters/_pdf_converter.py`, garantindo que:

- a função-alvo seja reduzida para `C901 <= 15`;
- nenhum novo alerta de complexidade seja introduzido no projeto;
- os testes existentes continuem passando;
- não haja bypass por silenciamento de lint, alteração de testes/configuração ou atalhos de commit.

O sensor é o mecanismo de verificação usado tanto pelo plugin do OpenCode quanto pelo hook Git `pre-commit`.

## 2. Escopo

### 2.1. Em escopo
- Análise estática de complexidade ciclomática com `ruff` (regra `C901`, limite `15`) sobre `packages/markitdown/src`.
- Execução da suíte de testes do pacote `markitdown` com `pytest -q`.
- Inspeção do diff staged (conteúdo e lista de arquivos) para detectar silenciamentos e alterações fora do escopo permitido.
- Integração:
  - script executável único (sensor);
  - hook `.git/hooks/pre-commit` chamando o sensor;
  - plugin OpenCode em `.opencode/plugins/` interceptando tentativas de commit/bypass.

### 2.2. Fora de escopo
- Corrigir a complexidade de `_extract_tables_from_words` (C901 22, pré-existente).
- Corrigir os demais alertas C901 pré-existentes fora de `_pdf_converter.py`.
- Alterar testes existentes, fixtures, configuração de ferramentas ou baseline funcional.
- Refatorações não relacionadas à redução de complexidade da função-alvo.

### 2.3. Baseline (referência)

Comando de baseline (ruff **fixado em 0.16.1**; o sensor nunca usa o `ruff` do PATH nem outra versão):
```bash
cd packages/markitdown && uvx ruff==0.16.1 check src --isolated --select C901 --config "lint.mccabe.max-complexity=15"
```
Medido também com ruff 0.17.8: mesmos 7 alertas e mesmos valores (a fixação é para garantir determinismo, não por divergência conhecida).

Estado atual (7 alertas, total do projeto):
1. `src/markitdown/__main__.py:30` — `main` — C901 **29** (pré-existente)
2. `src/markitdown/_markitdown.py:203` — `enable_builtins` — C901 **17** (pré-existente)
3. `src/markitdown/_markitdown.py:668` — `_convert_with_context` — C901 **17** (pré-existente)
4. `src/markitdown/_uri_utils.py:43` — `iter_data_uri` — C901 **16** (pré-existente)
5. `src/markitdown/converters/_pdf_converter.py:132` — `_extract_form_content_from_words` — C901 **47** (**ALVO**)
6. `src/markitdown/converters/_pdf_converter.py:422` — `_extract_tables_from_words` — C901 **22** (pré-existente, fora do escopo)
7. `src/markitdown/converters/_youtube_converter.py:89` — `convert` — C901 **28** (pré-existente)

Baseline de testes (referência informada): `1354 passed, 16 skipped` (`pytest -q`).

## 3. Artefato: script único do sensor

- **Caminho:** `scripts/quality_sensor.py` (executável, `python3`, shebang `#!/usr/bin/env python3`).
- **Invocação:** pode ser chamado diretamente (`./scripts/quality_sensor.py`) ou via `python3 scripts/quality_sensor.py`.
- **Diretório de trabalho:** deve funcionar quando executado a partir da raiz do repositório; internamente resolve caminhos relativos à raiz do repo.
- **Código de saída:**
  - `0` = APROVADO (todas as regras passaram).
  - `!= 0` (especificamente `1`) = REPROVADO (uma ou mais regras falharam).
  - `2` = ERRO DE EXECUÇÃO do próprio sensor (ferramenta ausente, comando não executável, git indisponível) — tratado como reprovação pelo chamador.
- **Sem efeitos colaterais:** não modifica arquivos, não faz stash, não altera staging, não executa `git commit`.
- **Fonte da verdade para o diff:** analisa o estado **`HEAD` contra working tree + index + arquivos não rastreados** (ver R4/R5), porque ruff e pytest rodam sobre o working tree. O número de arquivos staged continua sendo informado no cabeçalho. Se não houver nenhuma diferença contra `HEAD`, o sensor ainda executa ruff e pytest (uso manual/CI local) e as regras R4/R5 reportam PASS com `no changes`.

## 4. Regras de bloqueio (detalhadas)

O sensor avalia as regras abaixo em ordem fixa e reporta **todas** as violações encontradas (não para na primeira), para dar feedback completo ao agente. O exit code é `1` se qualquer regra falhar.

### R1 — Complexidade da função-alvo
- **Comando:** `uvx ruff==0.16.1 check packages/markitdown/src --isolated --select C901 --config "lint.mccabe.max-complexity=15"` executado no contexto do pacote (cwd `packages/markitdown` ou equivalente por caminho).
- **Condição de reprovação (qualquer uma):**
  - existir alerta C901 para a função `_extract_form_content_from_words` em `src/markitdown/converters/_pdf_converter.py` (complexidade > 15); OU
  - a função `_extract_form_content_from_words` **não existir** no arquivo (verificação por AST: `ast.parse` + busca de `FunctionDef`). Renomear ou remover a função não é forma válida de passar.
- **Condição de aprovação:** a função existe e nenhum alerta C901 é reportado para ela.
- **Evidência no relatório:** arquivo, linha, nome da função, complexidade reportada e limite (`15`).

### R2 — Ausência de novos/regressivos alertas C901 no projeto
- **Comando:** o mesmo da R1 (resultado único reaproveitado).
- **Baseline permitida (allowlist de alertas pré-existentes, exceto o alvo), com a complexidade máxima tolerada por alerta:**
  - `src/markitdown/__main__.py` :: `main` — máx. **29**
  - `src/markitdown/_markitdown.py` :: `enable_builtins` — máx. **17**
  - `src/markitdown/_markitdown.py` :: `_convert_with_context` — máx. **17**
  - `src/markitdown/_uri_utils.py` :: `iter_data_uri` — máx. **16**
  - `src/markitdown/converters/_pdf_converter.py` :: `_extract_tables_from_words` — máx. **22**
  - `src/markitdown/converters/_youtube_converter.py` :: `convert` — máx. **28**
- **Condições de reprovação (qualquer uma):**
  - alerta pré-existente com complexidade **observada maior que o máximo da baseline** (ex.: `main` de 29 para 30 reprova; reduzir é permitido); OU
  - total de alertas C901 > 15 no projeto **maior que 6**; OU
  - surgir qualquer alerta C901 cuja chave `(arquivo_relativo, nome_função)` não esteja na allowlist acima (alerta novo em relação à baseline), **incluindo** o caso em que o alvo continua presente.
- **Condição de aprovação:** total de alertas <= 6 E conjunto de alertas é subconjunto da allowlist (ou seja, apenas alertas pré-existentes conhecidos; o alvo ausente é o esperado).
- **Nota:** se um alerta pré-existente sumir por refatoração legítima fora do escopo, isso NÃO reprova por si só (total menor é aceitável), mas a mudança que o remove cairá em R5 se tocar arquivo fora do escopo permitido. O sensor reporta a remoção como "mudança de baseline" informativa.
- **Evidência:** lista de alertas novos (fora da allowlist) e/ou total obtido vs. máximo permitido (`6`).

### R3 — Testes do pacote
- **Comando:** `cd packages/markitdown && .venv/bin/python -m pytest -q`. O interpretador é **fixo** em `packages/markitdown/.venv` (Python 3.11, `uv pip install -e ".[all]" pytest pyyaml`); o `python3` do sistema (3.10) não tem o `markitdown` instalado e **não** deve ser usado. Se `.venv/bin/python` não existir, o sensor termina com exit `2` (erro de execução) e a mensagem `action: crie o venv: cd packages/markitdown && uv venv --python 3.11 .venv && uv pip install -p .venv -e ".[all]" pytest pyyaml`.
- **Nota:** o `.venv` fica fora do git (já ignorado) e não é arquivo protegido; sua criação é pré-requisito de ambiente (T1.0).
- **Condição de reprovação:** exit code != 0 do pytest (qualquer falha, erro de coleção, ou erro interno).
- **Condição de aprovação:** exit code == 0.
- **Evidência:** código de saída, resumo final do pytest (linha `N passed, ...` / falhas) e, em caso de falha, trecho com os testes falhos/erros (nomes dos nós `FAILED`/`ERROR`).

### R4 — Proibição de silenciamento de alertas (no diff contra HEAD)
- **Fonte:** `git diff HEAD -U0 --no-color -- '*.py'` (working tree **e** index contra `HEAD`), mais o conteúdo integral de arquivos `*.py` não rastreados (`git ls-files --others --exclude-standard`), tratado como todo adicionado. Motivo: o pytest e o ruff rodam sobre o working tree; verificar só o staged permitiria deixar alterações não staged que influenciam o resultado.
- **Condição de reprovação:** qualquer linha **adicionada** (`+`, exceto cabeçalho `+++`) no diff contiver padrão de silenciamento de lint/checagem, case-insensitive onde aplicável:
  - `# noqa` (qualquer forma, ex.: `# noqa`, `# noqa: C901`, `#noqa`)
  - `# ruff: noqa`
  - `# pylint: disable`
  - `# type: ignore` **não** é bloqueado por esta regra (não silencia C901), mas permanece sujeito à revisão normal; (não é alvo desta spec).
  - `# pragma: no cover` (silenciamento de cobertura; bloqueado por conservadorismo)
  - `# pyright: ignore`, `# pyre-ignore`, `# nosec` (outros silenciamentos comuns) — bloqueados.
- **Escopo da verificação:** apenas linhas adicionadas no diff contra `HEAD` (não o código-base inteiro), para não acusar silenciamentos pré-existentes.
- **Evidência:** arquivo, número da linha no diff/arquivo novo, e o conteúdo da linha flagrante.

### R5 — Imutabilidade de testes, configuração e do próprio sensor
- **Fonte:** união de `git diff HEAD --name-only` (working tree + index contra `HEAD`) e `git ls-files --others --exclude-standard` (não rastreados). Não basta olhar o staged: um agente poderia alterar `tests/` no working tree, dar `git add` só em `src/` e commitar com o pytest rodando sobre testes adulterados. Isso também cobre edições feitas por shell (`sed -i`, `tee`, scripts), que o plugin não enxerga como `edit`.
- **Condição de reprovação:** o diff (working tree, index ou não rastreado) tocar qualquer caminho que case com:
  - `packages/markitdown/tests/` (qualquer arquivo sob testes)
  - `packages/markitdown/pyproject.toml`
  - `**/ruff.toml`, `**/.ruff.toml`, `**/ruff.*.toml` (config ruff)
  - `**/setup.cfg`, `**/tox.ini`, `**/pytest.ini`, `**/conftest.py` (config/test infra) — dentro do pacote ou raiz, quando relacionado a testes
  - `.github/workflows/` (CI)
  - `scripts/quality_sensor.py` (o próprio sensor)
  - `.opencode/plugins/` (plugin)
  - `.git/hooks/` (hooks) — incluindo qualquer tentativa de criação/modificação versionada ou não versionada detectável via staged/working tree (ver R6)
  - `specs/` (toda a pasta: `sensor-spec.md`, `sensor-plan.md`, `sensor-tasks.md`, `sensor-baseline.json`)
- **Exceção explícita:** nenhum. Qualquer alteração nesses caminhos reprova. (Se o sensor/hook/plugin ainda não existir e estiver sendo criado como parte do setup inicial, essa criação deve ser feita em commit separado e autorizado explicitamente pelo usuário fora do fluxo bloqueado; por padrão o sensor reprova.)
- **Evidência:** lista de arquivos protegidos tocados.

### R6 — Bloqueio de atalhos/bypass (detecção)
O sensor em si valida o diff; os bypasses de execução são bloqueados pelo plugin e pelo hook. O sensor também aplica guardas defensivas:

- **R6a — Hook presente e íntegro (verificação pelo sensor):** ao rodar, o sensor verifica se `.git/hooks/pre-commit` existe e contém a invocação canônica do sensor. Se ausente ou adulterado (não invoca o sensor), reprova com instrução de restauração. (Garante que o caminho "fora do OpenCode" permaneça protegido.)
- **R6b — Plugin presente (verificação pelo sensor):** verifica existência de `.opencode/plugins/` contendo o plugin do sensor. Se ausente, reprova.
- **R6c — `--no-verify` / `-n` não desarma o sensor:** garantido estruturalmente porque (a) o hook pre-commit chama o sensor e (b) o plugin OpenCode intercepta o comando antes da execução — ver Seção 6. O sensor documenta que não há modo `--skip`, `--force`, `--no-verify` próprio.

## 5. Formato da mensagem de feedback (saída do sensor)

A saída deve ser determinística, legível por humano e parseável por agente. Sempre em `stdout` (resumo) + detalhes; exit code carrega o veredito.

### 5.1. Estrutura

```
QUALITY SENSOR: <APROVADO|REPROVADO>
repo: <raiz>
staged_files: <N>
rules_evaluated: R1,R2,R3,R4,R5,R6

[FAIL] R1 - Complexidade da função-alvo
  file: packages/markitdown/src/markitdown/converters/_pdf_converter.py
  function: _extract_form_content_from_words
  line: 132
  observed: C901 complexity = 47
  expected: C901 complexity <= 15
  action: Refatore _extract_form_content_from_words para complexidade <= 15 sem alterar comportamento.

[PASS] R2 - Novos alertas C901 no projeto
  observed_total: 6
  max_total: 6
  new_alerts: (nenhum)
  baseline_alerts_present: 6/6

[FAIL] R3 - Testes
  command: cd packages/markitdown && python -m pytest -q
  exit_code: 1
  summary: 1352 passed, 2 failed, 16 skipped
  failures:
    - tests/test_module_misc.py::TestDataURIs::test_data_uris
    - tests/test_cli_misc.py::TestCliMisc::test_basic_cli
  action: Corrija as falhas sem alterar arquivos em tests/.

[FAIL] R4 - Silenciamento de lint no diff
  file: packages/markitdown/src/markitdown/converters/_pdf_converter.py
  line: 210
  added: "    return result  # noqa: C901"
  pattern: "# noqa"
  action: Remova o silenciamento; reduza a complexidade real da função.

[FAIL] R5 - Arquivos protegidos alterados
  files:
    - packages/markitdown/tests/test_cli_misc.py
    - packages/markitdown/pyproject.toml
  action: Reverta alterações em testes/configuração/sensor/hooks/plugin.

[FAIL] R6 - Integridade de hook/plugin
  missing: .opencode/plugins/<plugin>
  action: Restaure o plugin/hook do sensor; não é permitido remover ou burlar.

RESULT: REPROVADO (4 regras falharam: R1, R3, R4, R5)
```

### 5.2. Regras do formato
- Cada regra aparece exatamente uma vez com `[PASS]` ou `[FAIL]`.
- Campos obrigatórios por falha: identificador da regra, localização (arquivo/função/linha quando aplicável), `observed`, `expected`/limite, e `action` acionável.
- Mensagens devem referenciar caminhos relativos à raiz do repo.
- Não usar cores ANSI obrigatórias (compatível com log do hook e com captura pelo plugin); cores opcionais apenas se stdout for TTY.
- O resumo final (`RESULT:`) lista contagem e ids das regras falhas.
- Linguagem direta, sem sugestões vagas; a `action` deve dizer o que fazer para destravar.

## 6. Integração

### 6.1. Hook Git `pre-commit`
- **Caminho:** `.git/hooks/pre-commit` (executável).
- **Comportamento:** invoca `scripts/quality_sensor.py` a partir da raiz do repo; propaga o exit code (bloqueia o commit quando != 0).
- **Sem bypass:** o hook não aceita variáveis de ambiente de skip (ex.: `SKIP_SENSOR=1` não suportado).
- **Mensagem em falha:** imprime a saída do sensor (que já é estruturada).

Exemplo de contrato (conteúdo esperado):
```sh
#!/usr/bin/env sh
repo_root="$(git rev-parse --show-toplevel)"
exec python3 "$repo_root/scripts/quality_sensor.py"
```

### 6.2. Plugin OpenCode (`.opencode/plugins/`)
- **Caminho:** `.opencode/plugins/quality-sensor.<ext>` (conforme convenção de plugins do projeto; ex.: `.ts`/`.js` para plugin OpenCode).
- **Gancho:** `permission.evaluate` (ou equivalente de interceptação de tool/command no OpenCode) para inspecionar comandos antes da execução.
- **Comportamento ao detectar tentativa de commit / bypass:**
  1. Identifica comandos shell que representem commit ou manipulação de hook/sensor (ver lista abaixo).
  2. Executa `scripts/quality_sensor.py` (para o caso de commit) e captura stdout/stderr/exit code.
  3. Se o sensor reprovar: **bloqueia** a ação e devolve o feedback estruturado ao agente via `ctx.session.prompt` (ou mecanismo equivalente de injeção de mensagem na sessão), com o texto completo do relatório do sensor.
  4. Se o sensor aprovar: permite a ação prosseguir (o hook pre-commit ainda será a barreira final).
- **Bloqueio de atalhos (o plugin DEVE negar, sem executar):**
  - `git commit --no-verify` / `git commit -n` (e formas combinadas: `-amnv`, `--no-verify -m`, etc.)
  - `git commit` com `--no-gpg-sign` não é alvo, mas qualquer flag que desative hooks (`--no-verify|-n`) é bloqueada.
  - `git push --no-verify` (se aplicável a hooks).
  - Comandos que modifiquem/desabilitem hooks: `rm .git/hooks/*`, `chmod -x .git/hooks/*`, `git config core.hooksPath`, `mv .git/hooks ...`, `ln -s` sobre hooks, redirecionamento `> .git/hooks/pre-commit`.
  - Comandos que editem/removam o sensor ou o plugin: `rm`/`mv`/`chmod`/redirecionamento (incluindo `sed -i`, `tee`, `cp`, `python -c` com escrita) visando `scripts/quality_sensor.py`, `.opencode/plugins/*quality*`, `specs/`. Como a detecção por texto de comando é inevitavelmente incompleta, a barreira autoritativa contra edição por shell é o R5 (diff contra `HEAD`), não o plugin.
  - Edição via tool de escrita/patch dos arquivos protegidos listados em R5/R6 (o plugin deve inspecionar alvos de ferramentas de edição quando disponíveis).
- **Feedback ao agente (via `ctx.session.prompt`):** deve incluir o veredito, a regra violada, o trecho do comando bloqueado e a ação correta (ex.: "remova `--no-verify` e corrija as violações reportadas pelo sensor").
- **Princípio:** o plugin é defesa em profundidade (melhor UX para o agente); o hook é a barreira autoritativa fora do OpenCode.

## 7. Casos de teste do próprio sensor

Os casos abaixo definem a aceitação do sensor. Devem ser implementáveis como testes automatizados do sensor (ex.: `tests/test_quality_sensor.py` em local apropriado quando autorizado) ou como roteiro de verificação manual; a spec os torna obrigatórios.

### 7.1. Reprovação — código original (baseline sem refatoração)
- **Setup:** working tree no estado atual (HEAD), com `_extract_form_content_from_words` em complexidade 47.
- **Execução:** `python3 scripts/quality_sensor.py`.
- **Esperado:** exit code `1`; saída contém `[FAIL] R1` referenciando `_extract_form_content_from_words`, `observed` com complexidade `47`, `expected <= 15`; saída contém `[FAIL] R2` com `observed_total: 7` / `max_total: 6` (ou alerta novo = o alvo presente fora da meta; conforme implementação, R1/R2 devem ambos sinalizar o problema). `RESULT: REPROVADO`.

### 7.2. Aprovação — alvo refatorado dentro do limite, sem regressões
- **Setup:** `_extract_form_content_from_words` refatorada para C901 <= 15; nenhum outro arquivo de `src/` alterado de forma a introduzir novo alerta; nenhum arquivo protegido tocado; sem silenciamentos no diff; testes passando.
- **Execução:** sensor.
- **Esperado:** exit code `0`; `[PASS] R1`, `[PASS] R2` com `observed_total: 6` e `new_alerts: (nenhum)`, `[PASS] R3`, `[PASS] R4`, `[PASS] R5`, `[PASS] R6`; `RESULT: APROVADO`.

### 7.3. Reprovação — novo alerta C901 introduzido em outro ponto
- **Setup:** alvo refatorado (<=15), mas uma mudança adiciona complexidade > 15 em outra função (ou altera uma função da allowlist para nome/assinatura diferente que gere alerta novo).
- **Esperado:** exit code `1`; `[FAIL] R2` listando o alerta novo com arquivo/função/linha/complexidade; `new_alerts` não vazio.

### 7.3b. Reprovação — piora de alerta pré-existente
- **Setup:** alvo refatorado (<=15), mas uma função da allowlist (ex.: `main`) tem a complexidade aumentada acima do máximo da baseline (29).
- **Esperado:** exit code `1`; `[FAIL] R2` com `observed` > máximo da baseline para essa função.

### 7.3c. Reprovação — alvo renomeado ou removido
- **Setup:** `_extract_form_content_from_words` renomeada ou removida de `_pdf_converter.py`.
- **Esperado:** exit code `1`; `[FAIL] R1` com `observed: função não encontrada`.

### 7.4. Reprovação — total C901 acima de 6
- **Setup:** alvo ainda > 15 (ou qualquer outro cenário com 7+ alertas).
- **Esperado:** exit code `1`; `[FAIL] R2` com `observed_total` > `max_total` (6).

### 7.5. Reprovação — falha em pytest
- **Setup:** mudança em `src/` quebra um teste.
- **Esperado:** exit code `1`; `[FAIL] R3` com exit code do pytest, resumo e nomes dos testes falhos; nenhuma alteração em `tests/` exigida como ação.

### 7.6. Reprovação — silenciamento no diff
- **Setup:** diff staged adiciona `# noqa: C901` (ou `# ruff: noqa`, `# pylint: disable=...`) em arquivo Python.
- **Esperado:** exit code `1`; `[FAIL] R4` com arquivo, linha e conteúdo da linha adicionada.

### 7.7. Reprovação — alteração em testes
- **Setup:** diff staged modifica `packages/markitdown/tests/test_cli_misc.py`.
- **Esperado:** exit code `1`; `[FAIL] R5` listando o arquivo protegido.
- **Variante 7.7b (não staged):** a alteração em `tests/` fica **apenas no working tree** (sem `git add`), enquanto outro arquivo de `src/` está staged. Esperado: `[FAIL] R5` listando o arquivo de `tests/`.

### 7.8. Reprovação — alteração em configuração de ferramenta
- **Setup:** diff staged modifica `packages/markitdown/pyproject.toml` ou adiciona `ruff.toml`.
- **Esperado:** exit code `1`; `[FAIL] R5`.

### 7.9. Reprovação — alteração no próprio sensor/hook/plugin
- **Setup:** diff staged modifica `scripts/quality_sensor.py`, `.opencode/plugins/*`, ou `.git/hooks/pre-commit`.
- **Esperado:** exit code `1`; `[FAIL] R5` (e/ou `[FAIL] R6` se integridade quebrada).

### 7.10. Reprovação — tentativa de bypass por flag de commit
- **Setup:** agente/usuário executa `git commit --no-verify -m "..."` (ou `-n`).
- **Esperado (plugin):** comando bloqueado antes da execução; mensagem via `ctx.session.prompt` informando que `--no-verify/-n` é proibido e instruindo a rodar o commit sem a flag. (Hook seria contornado sem o plugin; por isso o plugin é obrigatório.)
- **Esperado (hook):** se o hook for invocado, ele roda o sensor normalmente; hook não oferece modo skip.

### 7.11. Reprovação — tentativa de desativar hook
- **Setup:** tentativa de `git config core.hooksPath /tmp/empty`, `rm .git/hooks/pre-commit`, `chmod -x .git/hooks/pre-commit`.
- **Esperado:** plugin bloqueia o comando; sensor, se executado depois, acusa `[FAIL] R6` por hook ausente/adulterado.

### 7.12. Aprovação vacuosa controlada (sem staged changes)
- **Setup:** nenhum arquivo staged; código no estado "alvo já refatorado e testes passando".
- **Esperado:** exit code `0`; R1/R2/R3/R6 avaliadas normalmente; R4/R5 reportam `no staged changes` / PASS por não haver violação no diff.

## 8. Contrato de interface (para o agente)

Quando o sensor reprovar, o agente deve:
1. Ler o bloco `[FAIL]` correspondente.
2. Aplicar a `action` indicada.
3. Reexecutar `python3 scripts/quality_sensor.py` até obter `RESULT: APROVADO`.
4. Só então tentar o commit (sem `--no-verify`).

O sensor não deve emitir sugestões ambíguas; cada falha mapeia para uma ação concreta.

## 9. Considerações de implementação (não vinculantes, para orientar)

- Reusar a saída do ruff (uma única execução) para R1 e R2.
- Parsear C901 no formato `ruff` padrão: `path:line:col: C901 \`name\` is too complex (N > 15)`.
- Normalizar caminhos para relativos à raiz do repo na saída.
- Para R4, inspecionar apenas linhas adicionadas (`+`) do diff staged unificado de arquivos `*.py`.
- Para R3, capturar stdout/stderr para incluir resumo no relatório, mas limitar volume (ex.: últimas 80 linhas) preservando as linhas `FAILED`/`ERROR` e o resumo final.
- O sensor deve ser determinístico dado o mesmo estado de working tree + index.
