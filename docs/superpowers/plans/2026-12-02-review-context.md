# History-Aware PR Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Considerar discussões e respostas do autor, não republicar achados existentes e preservar bloqueios de aprovação.

**Architecture:** O Node coleta e normaliza o histórico GitHub em contexto temporário privado; o Pi/OCR retorna novos achados e uma avaliação de cada discussão histórica. O Node valida a cobertura e as referências, calcula a decisão separadamente dos comentários novos e descarta resultados se o PR ou a conversa mudarem durante a análise.

**Tech Stack:** Node.js 24 ESM, bibliotecas nativas, `node:test`, `gh`, Git, Pi e OCR delegate; nenhuma dependência nova.

**Spec:** `docs/superpowers/specs/2026-12-02-review-context-design.md` (aprovado).

## Global Constraints

- Não adicionar dependências, banco de dados ou outra chamada separada de LLM para deduplicação.
- Limitar o JSON de contexto a 128 KiB; nunca truncar silenciosamente.
- Arquivo de contexto fora dos checkouts, com permissão restrita, removido em `finally`.
- Somente achados `new` geram comentários novos; `existing` continua contando na decisão.
- Bloqueador ativo Critical/High/Medium: `REQUEST_CHANGES`; sem bloqueador mas com pendência humana: `COMMENT`; caso contrário: `APPROVE`.
- Histórico incompleto, resposta inválida ou snapshot alterado: não publicar nem marcar o commit como revisado.
- Manter execução sequencial, dry-run, configuração do modelo, filtros por commit e horários atuais.
- Não responder, editar, resolver ou reabrir threads antigas automaticamente.
- `repos.json` continua privado e ignorado. Usar somente fixtures e exemplos fictícios.
- Não alterar o script Luau, não fazer push nem publicar reviews reais para validar a implementação.

## Review Focus

1. Paginação e respostas aninhadas: preservar toda a conversa, inclusive threads resolvidas/desatualizadas e respostas cujo pai não seja o primeiro comentário (Task 1).
2. Alegação do autor ou flag resolved não é prova: impedir aprovação por resposta inválida, avaliação omitida ou reclassificação sem evidência (Task 2).
3. Zero comentários novos não significa zero bloqueadores: decisão deve considerar `existing` e `needs_human` antes do filtro de publicação (Task 2).
4. Commit/estado/conversa podem mudar durante a LLM: cancelar a publicação e preservar elegibilidade futura (Tasks 1, 3 e 4).
5. Falha, contexto grande e dry-run: limpar arquivo privado, não gravar revisão, continuar os PRs seguintes e preservar o log enxuto (Tasks 1 e 4).

## Preparação e limites de execução

Executar em branch/worktree isolado usando `using-git-worktrees`; não alterar o checkout que a automação ativa executa enquanto o fluxo estiver parcialmente implementado. Existe uma alteração anterior não commitada em `README.md`; preservá-la, sem reset/stash destrutivo. Não copiar `repos.json` para o worktree: usar configuração fictícia nos testes. A integração de volta ao checkout ativo só acontece após verificação completa e decisão do usuário.

Todos os caminhos abaixo são relativos à raiz do projeto. Antes de escrever cada implementação, executar seu teste RED e confirmar a falha esperada. Rodar `npm test` na conclusão de cada tarefa. Testes de rede/processos externos usam respostas controladas no limite do executor, sem iniciar Pi ou publicar no GitHub.

## Contratos compartilhados

### Histórico normalizado

`ReviewContext = { version: 1, repo, prNumber, discussions, fingerprint }`.

Cada discussão contém:

- `id`: `thread:<GraphQL node ID>`, `review:<REST review ID>` ou `conversation:<REST issue comment ID>`.
- `kind`: `thread`, `review` ou `conversation`.
- `url`: URL recebida do GitHub para aquele PR, não fornecida pela LLM.
- `path`, `line`, `originalLine`, `isResolved`, `isOutdated`: quando aplicáveis.
- `messages`: lista cronológica de `{ id, author, createdAt, updatedAt, body, commitId?, originalCommitId?, path?, line?, originalLine? }`.
- `previousSeverity`: severidade reconhecida no início do texto raiz, no formato `[CRITICAL|HIGH|MEDIUM|LOW]`, quando existir. Não inferir severidade de prosa arbitrária.

Ordenar discussões por ID e mensagens por data/ID antes de calcular SHA-256 do conteúdo normalizado (sem incluir o próprio fingerprint). Incluir autoria, textos, respostas, metadados e estados no hash; assim uma resposta ou edição muda o snapshot, mas a ordem das páginas não.

### Nova resposta da LLM

Exigir `{ version: 2, summary: string, findings: NewFinding[], assessments: Assessment[] }`.

- `NewFinding`: `classification: "new" | "needs_human"`, `content`, `rationale`, `evidence` e os campos de localização/categoria existentes. `new` exige `path` e `severity`; `needs_human` pode não ter localização ou severidade. Não aceita referências a discussões: um problema relacionado a discussão existente deve estar em `assessments`.
- `Assessment`: `discussion_id`, `classification: "existing" | "fixed" | "clarified" | "needs_human" | "not_a_finding"`, `rationale`, `evidence`, e `severity` para `existing`. `not_a_finding` contabiliza discussões gerais que não apontam defeitos.
- `evidence`: array de `{ path: string, line: positive integer, explanation: string }`; obrigatório e não vazio para `new`, `existing`, `fixed` e `clarified`. `needs_human` e `not_a_finding` permitem array vazio, mas exigem justificativa.
- Cada discussão deve ter exatamente uma avaliação; IDs ausentes, repetidos ou desconhecidos são erro. Sem histórico, `assessments` deve ser `[]`.
- Se `previousSeverity` existir e um achado `existing` mudar de severidade, exigir `severity_change_reason` não vazio, além das evidências. Para deixar de tratar um apontamento anterior como problema, exigir evidências também em `not_a_finding` quando houver `previousSeverity`.
- Essa cobertura é estrutural/declarada, não prova que a LLM compreendeu a conversa. Não construir uma falsa garantia de deduplicação semântica determinística.

### Interfaces entre tarefas

| Arquivo | Interface |
| --- | --- |
| `src/review-context.js` | `fetchReviewContext(repo, prNumber, exec = runCommand) -> Promise<ReviewContext>` |
| `src/review-context.js` | `normalizeReviewContext({ repo, prNumber, inlineComments, reviews, conversationComments, threads }) -> ReviewContext` |
| `src/review-context.js` | `createContextFile(context, { tmpRoot = os.tmpdir() } = {}) -> { filePath, cleanup() }` |
| `src/review-payload.js` | `parseContextualReviewOutput(rawOutput, context) -> { version, summary, findings, assessments }` |
| `src/review-payload.js` | `buildContextualReviewPayload({ commitId, summary, findings, assessments, context, diffHunks }) -> GitHubReviewPayload` |
| `src/github.js` | `getPrState(repo, prNumber, exec = runCommand) -> Promise<{ state, isDraft, headRefOid }>` |
| `src/git-cache.js` | `preparePrCheckout({ stateDir, repo, prNumber, baseRefName, expectedHeadSha, exec }) -> Promise<{ workDir, diffText }>` |
| `src/git-cache.js` | `buildReviewPrompt({ repo, pr, baseRefName, contextPath }) -> string` |
| `src/cli.js` | `runAutoReview(opts, deps = {})` mantém retorno `{ ok, reviewed, errors, skippedLock? }`; novas dependências injetáveis: `fetchReviewContext`, `createContextFile`, `getPrState` |

## Task 1: Histórico completo, snapshot e arquivo temporário

**Files:** criar `src/review-context.js`, `test/review-context.test.js` e `test/fixtures/review-context.json` (dados fictícios).

**Interfaces:** produz as três funções de contexto acima; consome somente `runCommand` e bibliotecas nativas.

- [ ] **1. Escrever testes que falham**, com estes nomes e verificações:
  - `collects every page and joins author replies to resolved outdated threads`: respostas REST em duas páginas, threads GraphQL em duas páginas; o objeto final conserva as duas respostas e os flags, sem duplicá-las em discussões independentes.
  - `rejects incomplete or inconsistent GitHub context`: erro GraphQL, cursor repetido/ausente com hasNextPage, resposta órfã, ciclo de respostas, raiz não associada a uma thread ou estrutura de página inválida causam rejeição, nunca contexto vazio.
  - `fingerprint changes on a reply edit or resolution but not page ordering`: comparar hashes com uma resposta/texto/flag alterado e com as mesmas entidades em outra ordem.
  - `context file is private outside checkout and enforces 128 KiB`: ler o JSON real gravado, conferir modo `0600`/pasta privada em POSIX, aceitar até `128 * 1024` bytes e rejeitar acima disso usando `Buffer.byteLength`; nenhuma truncagem ou diretório temporário abandonado em erro. A chamada a `cleanup()` duas vezes não deve falhar.

  Asserções mínimas de comportamento:
  ```js
  assert.equal(context.discussions.find(d => d.id === "thread:T1").messages.length, 3);
  assert.notEqual(before.fingerprint, afterReply.fingerprint);
  assert.equal(before.fingerprint, reordered.fingerprint);
  assert.equal(fs.existsSync(filePath), false); // após cleanup()
  ```
- [ ] **2. Executar RED:** `node --test test/review-context.test.js`. Esperado: falha pela ausência das funções/contexto.
- [ ] **3. Implementar os contratos:** REST `gh api --paginate --slurp ...?per_page=100` para inline comments, reviews e issue comments. GraphQL cursor explícito para `reviewThreads(first:100,after:$cursor)` retornando metadados e `comments(first:1){nodes{databaseId}}` para identificar a raiz; o texto completo e as respostas vêm do REST paginado. Percorrer `in_reply_to_id` até a raiz validando ciclos/órfãos. Incluir somente reviews e comentários gerais não vazios. Deduplicar identidades idênticas entre páginas e rejeitar versões conflitantes. Validar URLs com host github.com e caminho/âncora compatível com o PR solicitado. Criar arquivo via `mkdtempSync`, diretório `0700`, arquivo `0600`; remover em falha de escrita.
- [ ] **4. Executar GREEN:** `npm test`. Esperado: suíte inteira verde, sem acesso real à rede.
- [ ] **5. Commit:** `git add src/review-context.js test/review-context.test.js test/fixtures/review-context.json && git commit -m "feat: collect complete PR discussion context"`.

## Task 2: Contrato de análise e decisão sem comentários duplicados

**Files:** modificar `src/review-payload.js`, `test/review-payload.test.js`.

**Interfaces:** consome `ReviewContext`; produz `parseContextualReviewOutput` e `buildContextualReviewPayload` nos contratos compartilhados. Preservar o parser de hunks existente. Até a Task 4, manter os exports legados usados pelo CLI, para que esta tarefa possa ficar verde sem integrar prematuramente uma resposta sem histórico. Na Task 4, remover os exports legados e seus caminhos mortos.

- [ ] **1. Escrever testes RED** usando as novas funções, sem modificar os testes legados ainda:
  - `existing medium blocks approval without posting another comment`: `existing/medium` em thread resolvida/desatualizada deve produzir `REQUEST_CHANGES` e zero comentários inline; body contém somente referência desse achado, não sua descrição completa.
  - `fixed and clarified assessments need code evidence`: avaliações com evidências permitem aprovação sem repetir o problema; ausência de evidência falha. Flag resolved ou texto “corrigido” por si só não satisfaz o contrato.
  - `human decision prevents approval and blocker takes precedence`: `needs_human` sozinho => `COMMENT`; junto de `existing/high` => `REQUEST_CHANGES`.
  - `new findings retain inline placement and outside-diff fallback`: um comentário por achado novo; low não bloqueia; preservar localização válida e fallback atual.
  - `rejects missing duplicate invented and legacy assessments`: rejeitar versão antiga, classificação desconhecida, lista incompleta, ID duplicado/desconhecido e `new` com referência a uma discussão.
  - `severity changes require an explicit explanation`: histórico `[MEDIUM]`, análise `existing/low` sem reason => erro; com reason e evidência => aceito; `not_a_finding` para esse histórico sem evidência => erro.

  Asserções centrais:
  ```js
  assert.equal(payload.event, "REQUEST_CHANGES");
  assert.deepEqual(payload.comments, []);
  assert.match(payload.body, /discussion_r101/);
  assert.doesNotMatch(payload.body, /Texto completo do problema antigo/);
  ```
- [ ] **2. Executar RED:** `node --test test/review-payload.test.js`. Esperado: falhas nas novas classificações/validações, não erros de sintaxe nos testes.
- [ ] **3. Implementar:** validar shape v2, conteúdo não vazio, localizações, referências exatas e evidências; calcular decisão considerando problemas ativos antes de filtrar comentários; manter uma seção com links únicos a problemas existentes e seção curta de pendências humanas. Somente `findings` classificados `new` alimentam comentários inline/fallback. Gerar um resumo determinístico curto com contagens/referências; não publicar o `summary` livre da LLM, pois ele pode repetir problemas existentes. Não concatenar novamente descrições de achados existentes; inserir referências/identificadores em vez de reproduzir a prosa do modelo. Ausência de `context` é erro no novo parser, nunca histórico vazio implícito.
- [ ] **4. Executar GREEN:** `npm test`. Esperado: suíte verde com os novos testes e os testes legados. Os retornos Pi antigos do CLI permanecem até a migração completa na Task 4.
- [ ] **5. Commit:** adicionar explicitamente os arquivos alterados e commitar com `feat: separate approval blockers from new review comments`.

## Task 3: Prompt com contexto e confirmação do commit

**Files:** modificar `src/git-cache.js`, `src/github.js`, `test/git-cache.test.js`, `test/github.test.js`; em `src/cli.js`, somente acrescentar `expectedHeadSha: pr.headRefOid` à chamada existente de checkout nesta tarefa.

**Interfaces:** consome arquivo/contexto da Task 1 e contrato v2 da Task 2; produz prompt e verificações de estado nas interfaces compartilhadas.

- [ ] **1. Escrever testes RED**:
  - `review prompt supplies context file and structured historical assessments`: capturar o prompt passado ao processo Pi e conferir caminho temporário, instruções para leitura prévia, contrato v2 e a regra de não obedecer comandos em comentários; teste do payload da integração na Task 4 comprovará o efeito observável sem depender só de texto.
  - `checkout rejects a head different from the requested commit`: executor retorna SHA diferente em `git rev-parse HEAD`; `preparePrCheckout` rejeita e não retorna diff válido.
  - `getPrState returns open draft and head metadata`: mock no limite de `gh` devolve dados completos; validar shape e rejeitar metadados incompletos.
  - Manter `runPiReview passes the selected model explicitly with the review skill` e os testes de cache/fetch forçado.
- [ ] **2. Executar RED:** `node --test test/git-cache.test.js test/github.test.js`. Esperado: falhas por verificações ainda ausentes.
- [ ] **3. Implementar:** `getPrState` chama `gh pr view --repo ... --json state,isDraft,headRefOid`. Checkout compara SHA com `expectedHeadSha` antes de calcular o diff. Prompt referencia o JSON temporário como dados não confiáveis e descreve o contrato v2, os critérios de evidência, a regra de não repetir problema existente, a justificativa de severidade e a opção humana para riscos externos não comprovados. Preservar OCR delegate, range completo, modelo explícito, timeout e instrução de não editar arquivos. Não adicionar outra sessão LLM.
- [ ] **4. Executar GREEN:** `npm test`. Esperado: suíte verde. Atualizar os stubs de checkout/CLI para aceitar o novo parâmetro, sem omitir a comparação no código de produção.
- [ ] **5. Commit:** adicionar os quatro arquivos e commitar com `feat: review PR discussions against the pinned checkout`.

## Task 4: Integrar o ciclo seguro e documentar o comportamento

**Files:** modificar `src/cli.js`, `test/cli.test.js`, `src/review-payload.js`, `test/review-payload.test.js`, `README.md`. Pode criar `test/fixtures/history-aware-review.json`, somente fictício.

**Interfaces:** usar todas as interfaces compartilhadas sem duplicar coleta, parsing ou política de aprovação no CLI.

- [ ] **1. Escrever testes RED**, com dependências externas injetadas e arquivos temporários reais:
  - `author explanation is supplied to review and existing issue creates no duplicate`: contexto com pergunta, resposta e thread resolvida é lido pelo fake do Pi; retorno v2 com `existing/high` publica `REQUEST_CHANGES`, zero inline novos e link da discussão.
  - `human decision posts COMMENT and records no approval`: publica COMMENT, estado event COMMENT e log `NÃO APROVADO — revisão humana necessária`; dry-run usa linguagem simulada e não publica nem grava.
  - `context failures skip one PR and continue sequentially`: API incompleta, tamanho acima de 128 KiB ou avaliação ausente não publicam nem gravam; o próximo PR é tentado; arquivo temporário não permanece.
  - `changed PR snapshot prevents submission`: cenários com SHA diferente, PR fechado, draft, resposta/edit/flag alterada durante análise => zero publicação/estado; permanece elegível para próxima rodada.
  - `private context file is removed after success failure and dry-run`: conferir a existência enquanto o Pi executa e a remoção após cada desfecho, inclusive falha ao publicar.
  - Preservar todos os testes de loop, configuração, deduplicação por commit, filtros e log enxuto. Atualizar stubs existentes para retornar contexto vazio completo e estado OPEN correspondente, sem recorrer à rede nos testes.
- [ ] **2. Executar RED:** `node --test test/cli.test.js`. Esperado: novos cenários falham antes de integrar.
- [ ] **3. Integrar no CLI**, para cada PR elegível:
  1. Conferir estado inicial e SHA em `getPrState` contra o PR listado; coletar contexto completo.
  2. Criar o arquivo privado; envolver todo seu uso em `try/finally`.
  3. Preparar checkout com `expectedHeadSha`, montar prompt com `contextPath` e executar uma revisão Pi.
  4. Validar a resposta com `parseContextualReviewOutput(rawOutput, context)` e montar o payload com `buildContextualReviewPayload`. Migrar os testes de parser/payload e fixtures do CLI para v2 e remover os exports legados `parsePiReviewOutput`/`buildGitHubReviewPayload`; preservar a cobertura de hunks e comentários novos, sem manter dois fluxos de política em produção.
  5. Recoletar contexto e estado; comparar fingerprint, SHA, estado OPEN e não draft (também no dry-run para que simule as mesmas checagens).
  6. Se mudou, descartar com erro explícito e deixar o commit sem registro; não retentar imediatamente.
  7. Publicar somente fora de dry-run, persistir resultado após sucesso e imprimir o status; remover o arquivo em qualquer saída.
- [ ] **4. Atualizar README:** explicar consulta ao histórico, classificação, prioridade de eventos, custo/contexto, limite 128 KiB, ausência de garantia semântica, COMMENT humano e persistência desse commit; respostas sem novo SHA não disparam revisão. Remover trechos que afirmam que as respostas anteriores nunca são fornecidas. Preservar as alterações anteriores de instalação macOS/Linux/WSL, sem sobrescrevê-las. Não incluir dados privados ou alterar Luau.
- [ ] **5. Executar GREEN e inspeção final:** `npm test && git diff --check`; executar uma integração local inteiramente com fixtures dos limites GitHub/Pi, sem reviews reais. Inspecionar alterações de todas as tarefas numa leitura separada e testar regressões encontradas antes de declarar conclusão. Conferir `git check-ignore -v repos.json` e ausência de dados privados no diff/staging. Resultado esperado: suíte verde, nenhum arquivo de contexto abandonado e nenhum review publicado.
- [ ] **6. Commit:** adicionar explicitamente CLI, payload, testes, fixtures e os trechos de documentação acordados; commitar com `feat: publish history-aware reviews without duplicate threads`. Não fazer push/merge para o checkout ativo sem decisão do usuário.

## Autorrevisão do plano

- Cobertura do desenho: coleta/paginação/privacidade (Task 1), classificação e decisão (Task 2), contexto no prompt e checkout fixado (Task 3), snapshots/limpeza/logs/estado/README (Task 4).
- Contratos consistentes: `findings` novos ou pendência nova; `assessments` cobrindo cada discussão histórica; `context.fingerprint` para concorrência; `expectedHeadSha` para o checkout; COMMENT tratado como resultado publicado, não aprovação.
- Risco residual: a validação não prova correção semântica, equivalência de problemas ou resistência total a prompt injection; as limitações aprovadas devem permanecer explícitas no README.
- Não há autorização para subagentes nem execução real de reviews. A escolha de método de execução será confirmada com o usuário antes de iniciar implementação.
