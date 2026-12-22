# Plano — Sensor de Qualidade de Código (Spec-Driven Development)

## 1. Entradas e objetivo

- Spec de referência: `specs/sensor-spec.md` (escopo, regras R1–R6, formato de feedback, casos 7.1–7.12).
- Objetivo deste plano: detalhar **como** implementar o sensor nas quatro frentes obrigatórias, em tarefas pequenas e verificáveis, **sem escrever código até aprovação**.
- Ordem fixa solicitada: (1) script + baseline → (2) validação do sensor → (3) hook Git → (4) plugin OpenCode.

## 2. Verificação prévia de compatibilidade (executada antes do planejamento)

### 2.1. Ambiente local

| Item                                          | Valor observado                                  | Como verificado                                               |
| --------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------- |
| OpenCode                                      | `1.19.5`                                         | `opencode --version`                                          |
| Node                                          | `v22.23.1`                                       | `node --version` (indireto, via instalação global)            |
| Python                                        | `3.10.12`                                        | `python3 --version`                                           |
| ruff                                          | `0.16.1`                                         | `ruff --version`                                              |
| Git                                           | `2.34.1`                                         | `git --version`                                               |
| `@opencode/plugin` resolvível fora do runtime | **não**                                          | `node -e "require.resolve('@opencode/plugin')"` → `NOT_FOUND` |
| CLI útil para teste de plugin                 | `opencode run`, `opencode serve`, `--print-logs` | `opencode --help`                                             |

Consequência: o plugin deve usar a API V2 documentada (`import { Plugin } from "@opencode/plugin"`) e ser validado **dentro do runtime do OpenCode**, não por `node`/`tsc` isolado. Se o carregamento falhar, ajustar `package.json` local com a dependência (decisão B, §5).

### 2.2. Documentação oficial consultada

- https://opencode.ai/docs/build/plugins/ — visão geral, carregamento de plugins locais em `.opencode/plugins/`.
- https://opencode.ai/docs/build/plugins/server/ — API do servidor (`Plugin.define`, `setup(ctx)`, ctx domains, hooks).
- https://opencode.ai/docs/build/plugins/migrate-v1 — mapeamento V1 → V2 (confirma `permission.ask` → `ctx.permission.hook("evaluate")`).
- https://opencode.ai/docs/permissions/ — formatos de `action`/`resource`/`effect` (exemplo com `action: "edit"`).

### 2.3. Achados relevantes para a API do plugin

1. **Formato do plugin local:** `.opencode/plugins/<nome>/index.ts` é carregado automaticamente. Sem `package.json`, o runtime usa `index.ts`/`index.js` na raiz do diretório. Com `package.json` (`name` + `exports`), carrega via exports.
2. **Definição V2:** `Plugin.define({ id, async setup(ctx) { ... } })`; `ctx.app.version`, `ctx.location.directory` disponíveis.
3. **Interceptação de permissão (substitui V1 `permission.ask`):**
   ```ts
   await ctx.permission.hook("evaluate", (event) => { ... })
   ```
   `event` é `PermissionEvaluation`: `sessionID` (readonly), `agent?`, `action`, `resources`, `metadata?`, `source?`, `effect` (`allow|ask|deny`, mutável), `message?` (mutável).
   - Hooks rodam para decisões `allow` e `ask`; um `deny` **configurado** é final e **não** invoca o hook (mas ainda bloqueia — aceitável).
   - O plugin altera `event.effect = "deny"` e preenche `event.message` com o motivo. O motivo chega ao modelo como `Tool.Error`.
   - `ctx.session.prompt({ sessionID, text })` existe e é o canal exigido pela spec para devolver o relatório estruturado ao agente.
4. **Comandos shell:** `ctx.permission.hook("evaluate")` recebe `action === "shell"` com recursos produzidos pelo scanner; `ctx.shell.hook("create.before", (event) => ...)` expõe `event.command`, `event.cwd`, `event.timeout`, `event.shell`, `event.env` **antes da execução**.
   - Uso planejado: `permission.evaluate` é a barreira de bloqueio; `shell.create.before` é fonte auxiliar do comando completo/cwd para detecção de `--no-verify`, `-n`, `core.hooksPath`, redirecionamentos, etc.
   - O plugin deve executar o sensor por `child_process`/`Bun.spawn` **diretamente**, não via tool `shell` do OpenCode, para não reentrar no próprio hook.
5. **Edição de arquivos protegidos:** `ctx.permission.hook("evaluate")` com `action === "edit"` e `resources` contendo caminhos; documentação de Permissions usa exatamente `edit` + `resource`. `ctx.tool.hook("execute.before", (event) => { event.tool, event.input })` permite inspecionar/substituir input antes da execução — usado apenas como defesa auxiliar/telemetria, **não** como barreira única.
6. **Reentrância de prompt:** `ctx.session.prompt` dispara o hook de prompt; `ctx.session.synthetic` não dispara (documentado). Plano: usar `ctx.session.prompt` como canal primário (conforme spec) com guarda por sessão para evitar loop; se loops aparecerem na validação, registrar desvio e avaliar `synthetic` com aprovação.
7. `--auto` do `opencode run` auto-aprova permissões não-negadas, **mas o hook `evaluate` ainda roda em decisões `allow`** — ou seja, o bloqueio permanece ativo mesmo nesse modo.

## 3. Decisões de design

| #   | Decisão                                                                                                                                                                                                                                  | Rationale                                                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | Sensor único em `scripts/quality_sensor.py`, executável, cwd-independente (resolve raiz via `git rev-parse --show-toplevel`).                                                                                                            | Spec §3; hook e plugin chamam o mesmo artefato.                                                                                                  |
| D2  | Uma única execução do ruff **fixado em 0.16.1** (`uvx ruff==0.16.1`) alimenta R1 e R2; parse no formato `path:line:col: C901 \`name\` is too complex (N > 15)`.                                                                          | Evita divergência e mantém determinismo.                                                                                                         |
| D3  | Baseline gravada em `specs/sensor-baseline.json` (7 alertas + resumo pytest) e carregada pelo sensor; allowlist = baseline menos o alvo, **com `max_complexity` por alerta** (piora reprova).                                            | "Captura de baseline" verificável; espelha §2.3 da spec.                                                                                         |
| D10 | R3 usa `packages/markitdown/.venv/bin/python` (Python 3.11); o `python3` do sistema não tem o `markitdown`. R1 exige que a função-alvo exista (AST). R4/R5 comparam **`HEAD` × working tree + index + não rastreados**, não só o staged. | Corrige falhas achadas na revisão: R3 falharia por ambiente, o staged permitia adulterar testes no working tree, e renomear o alvo passava o R1. |
| D4  | R6 permanece **bloqueante** desde a primeira versão do sensor. Consequência: casos de aprovação (spec 7.2/7.12) só são válidos **após** Fase 4.                                                                                          | Fidelidade à spec; a sequência pedida coloca validação antes das integrações.                                                                    |
| D5  | Hook em `.git/hooks/pre-commit` (não versionado) contém exatamente `python3 "$repo_root/scripts/quality_sensor.py"`.                                                                                                                     | Contrato da spec §6.1; R6a valida essa assinatura.                                                                                               |
| D6  | Plugin em `.opencode/plugins/quality-sensor/index.ts`, V2 `Plugin.define`, com três registros: `permission.evaluate`, `shell.create.before`, `tool.execute.before`.                                                                      | Compatível com OpenCode 1.19.5 e com carregamento local automático.                                                                              |
| D7  | Bloqueios de commit/bypass e edições protegidas feitos em `permission.evaluate`; `event.message` + `ctx.session.prompt` entregam o feedback.                                                                                             | API documentada e alinhada à spec.                                                                                                               |
| D8  | Testes destrutivos (staged fake, hook, bypass) executados em **clone temporário** (`/tmp/opencode/...`), nunca no working tree principal.                                                                                                | Evita poluir índice/hooks do repositório do usuário.                                                                                             |
| D9  | Arquivos de setup (sensor, baseline, plugin, hook) são criados em commit de bootstrap **autorizado explicitamente pelo usuário**, antes de o hook ser ativado.                                                                           | Spec R5 não tem exceção; ver §5, decisão pendente A.                                                                                             |

## 4. Sequência de execução

```
[Gate 0] Aprovação deste plano + destes documentos
   ↓
Fase 1 — T1.1..T1.6   script + captura de baseline
   ↓ (verificação: ruff/pytest reproduzidos, baseline congelada)
Fase 2 — T2.1..T2.6   validação do sensor no código original
   ↓ (verificação: 7.1, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9 reprovam)
Fase 3 — T3.1..T3.4   hook pre-commit
   ↓ (verificação: commit direto bloqueado; --no-verify ainda não é defensável aqui)
Fase 4 — T4.1..T4.8   plugin OpenCode
   ↓ (verificação: 7.10, 7.11 e finalmente 7.2/7.12 aprovam)
[Gate 1] Aprovação final antes de qualquer refatoração de `_extract_form_content_from_words`
```

Cada tarefa em `specs/sensor-tasks.md` tem critério de verificação executável e não depende de implementação das fases seguintes para ser checada.

## 5. Decisões (A–E) — **APROVADAS pelo usuário**

- **A — Bootstrap versionado: APROVADO.** O commit de setup (sensor + baseline + plugin + `specs/`) é feito **pelo usuário, manualmente**, numa branch própria (ex.: `sensor-bootstrap`), **antes** de instalar o hook. Depois disso a pasta `specs/` inteira (incluindo `sensor-baseline.json`, `sensor-plan.md`, `sensor-tasks.md`) entra na lista protegida de R5. O agente não faz esse commit.
- **B — `@opencode/plugin` fora do Node comum: APROVADO.** Validar o carregamento na T4.1 via `opencode run --print-logs`. Se falhar, está **pré-autorizado** criar `package.json` local com a dependência `@opencode/plugin`.
- **C — Canal de feedback: APROVADO.** Usar `ctx.session.prompt` com guarda por sessão. Se ainda houver loop na validação, está **pré-autorizado** usar `ctx.session.synthetic` como fallback, registrando o desvio no relatório de validação.
- **D — Escopo de edição bloqueada: APROVADO, com ressalva.** Validar o `action`/`resources` reportados pelas ferramentas de edição na T4.3. O plugin **não** é a barreira única: edições por shell (`sed -i`, `tee`, scripts) são pegas pelo R5, que compara contra `HEAD` (ver D10).
- **E — Caso de aprovação adiado: APROVADO.** 7.2/7.12 só são validados após as Fases 3 e 4, por causa do R6 bloqueante (D4).

### 5.1. Correções incorporadas na revisão

| #   | Problema                                                                       | Correção                                                                                             | Onde                     |
| --- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | ------------------------ |
| 1   | R3 falharia por ambiente: o `python3` do sistema (3.10) não tem o `markitdown` | R3 usa `packages/markitdown/.venv/bin/python`; criação do venv na nova **T1.0**; sem venv → exit `2` | spec R3, tasks T1.0/T1.5 |
| 2   | R4/R5 só viam o staged; dava para adulterar `tests/` no working tree           | R4/R5 comparam `HEAD` × working tree + index + não rastreados                                        | spec R4/R5/§3, caso 7.7b |
| 3   | R2 aceitava piora de alerta pré-existente (ex.: `main` 29 → 60)                | `max_complexity` por alerta na baseline                                                              | spec R2, caso 7.3b       |
| 4   | R1 passava se a função fosse renomeada ou removida                             | R1 exige a função (AST)                                                                              | spec R1, caso 7.3c       |
| 5   | Versão do ruff não fixada (PATH 0.16.1 vs uvx 0.17.8)                          | `uvx ruff==0.16.1`                                                                                   | spec §2.3/R1, D2         |

## 6. Critérios de aceite final do plano (após as 4 fases)

1. `python3 scripts/quality_sensor.py` no estado original → exit `1`, R1/R2 falhando, `RESULT: REPROVADO`.
2. `python3 scripts/quality_sensor.py` após refatoração futura (fora deste plano) → exit `0`, `RESULT: APROVADO`, R2 com `observed_total: 6`, `new_alerts: (nenhum)`.
3. `git commit` direto, sem plugin, roda o hook e é bloqueado com o relatório do sensor.
4. `git commit --no-verify`/`-n`, `core.hooksPath`, `rm/chmod` em hooks e edição de arquivos protegidos são bloqueados pelo plugin com `ctx.session.prompt`.
5. Nenhuma alteração em testes, configs, sensor, hooks, plugin ou spec durante as fases 1–4 além do commit de bootstrap aprovado.
6. Baseline de testes `1354 passed, 16 skipped` inalterada ao fim do setup.

> **Status: decisões A–E e correções aprovadas. Gate 0 pendente: aprovação explícita do plano revisado para iniciar a Fase 1. Nenhum código de sensor/hook/plugin foi escrito.**
