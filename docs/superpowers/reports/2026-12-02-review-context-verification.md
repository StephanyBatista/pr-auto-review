# Verificação: histórico e deduplicação de reviews

Implementação desenvolvida em `feat/review-context`, partindo de `c1e705c`, e integrada localmente na `main` pelo merge `fe2f399`, conforme escolha do usuário. Os 59 testes passaram novamente no checkout integrado. A alteração anterior do README foi preservada no commit `99de1b9`. O agendamento foi pausado durante a integração; o arquivo Luau permaneceu inalterado e não exige nova aprovação. Sem push e sem publicação manual de reviews reais nesta validação.

## Código principal

- `src/review-context.js`: histórico paginado, associação de respostas, fingerprints, contexto de até 128 KiB em arquivo privado e limpeza.
- `src/review-payload.js`: contrato v2, avaliação obrigatória de cada discussão, evidências e justificativa para mudanças de severidade.
- `src/git-cache.js`: prompt com contexto não confiável, comparação semântica e confirmação do SHA.
- `src/github.js`: consulta validada do estado atual do PR.
- `src/cli.js`: snapshot antes/depois, publicação condicionada e logs enxutos; COMMENT humano registrado sem ser aprovação.
- `README.md`: comportamento e limitações; instruções de plataformas anteriores preservadas.

A política efetiva considera os problemas ativos novos e existentes:

```js
const event = active.some(a => BLOCKING_SEVERITIES.has(a.severity))
  ? "REQUEST_CHANGES" : human.length ? "COMMENT" : "APPROVE";
```

Apenas achados classificados como `new` geram comentários novos. Discussões existentes são referenciadas usando links coletados do GitHub, sem republicar seu texto completo.

## Evidências

- Baseline: 30 testes verdes.
- Final: **59 testes verdes**, incluindo os testes novos e migrados listados abaixo.
- Novas funcionalidades verificadas com testes que falharam antes da implementação.
- APIs externas e Pi substituídos por respostas controladas no limite do executor; normalização, arquivos temporários, parser, decisão, persistência e fluxo são reais nos testes.
- Coleta de contexto no PR indicado pelo usuário validada também com acesso GitHub somente leitura. Nenhum conteúdo privado foi incorporado aos fixtures ou a este relatório.
- `git diff --check` passou; `repos.json` continua ignorado e não está neste worktree.
- Nenhum review LLM real foi iniciado para validar o novo contrato; não há garantia empírica de qualidade semântica do modelo nesta versão.

## Revisão final e decisões

Revisão separada feita pelo próprio implementador, sem subagentes. Menor independência do que uma revisão por outra pessoa/modelo.

Correções importantes verificadas RED→GREEN:
1. O bloco JSON do prompt incluía instruções depois do objeto: agora o bloco é JSON válido, com teste que o interpreta.
2. Tipos inválidos de severidade opcional e categoria: agora rejeitados com erro, com testes separados.

Decisões registradas durante execução:
- Sem subagentes: execução nativa autorizada; revisão independente não foi solicitada. Custo: menor independência na validação.
- Testes da política v2 em `test/contextual-payload.test.js`, separados da migração dos testes antigos. Custo: um arquivo de teste adicional; nenhum custo em produção.
- Snapshot do README anterior incorporado ao worktree para preservar as instruções macOS/Linux/WSL. Custo: a branch também contém essas alterações documentais anteriores; o arquivo original no checkout ativo permanece intacto.

Não há pendências menores deliberadamente adiadas nesta revisão. Riscos fora do escopo já aprovados: interpretação semântica da LLM, ausência de sandbox, pequena janela entre última consulta e publicação, possíveis arquivos temporários privados remanescentes se o processo for encerrado à força antes de executar `finally`.

## Lista completa de testes executados

Inclui todos os testes novos, modificados e os testes de regressão preservados:

- `parseArgs parses --dry-run, --repo, --pr, --config, --state-dir`
- `runAutoReview posts review and persists state on valid pi output, and never approves or persists on invalid output`
- `runAutoReview dry-run uses the configured model without posting or writing state`
- `runAutoReview logs only the final result for approval`
- `runAutoReview logs only the final result for requested changes`
- `runAutoReview logs only the final result for simulated approval`
- `runAutoReview logs only the final result for simulated requested changes`
- `runAutoReview logs only the final result for submission error`
- `runAutoReview reviews all eligible PRs one at a time`
- `runAutoReview continues the sequential PR loop after a review fails`
- `runAutoReview skips cleanly when another live process holds the lock`
- `runAutoReview continues to remaining repos when checking existing reviews fails for one repo`
- `existing medium blocks approval without posting another comment`
- `fixed and clarified assessments need code evidence`
- `human decision prevents approval and blocker takes precedence`
- `new findings retain inline placement and outside-diff fallback`
- `rejects missing duplicate invented and legacy assessments`
- `rejects malformed optional severity`
- `rejects malformed optional category`
- `severity changes require an explicit explanation`
- `review prompt supplies context file and structured historical assessments`
- `checkout rejects a head different from the requested commit`
- `repoCacheDir maps owner/repo into isolated cache path`
- `preparePrCheckout clones when missing, force-fetches PR ref, detaches HEAD, and returns diff`
- `runPiReview passes the selected model explicitly with the review skill`
- `getPrState returns open draft and head metadata`
- `hasUserReviewedCommit matches case-insensitively on exact commit_id`
- `filterEligiblePrs skips drafts, own PRs, local state hits, and GitHub already-reviewed commits`
- `submitPrReview posts JSON payload via gh api --input -`
- `getCurrentUser and listOpenPrs parse gh stdout`
- `history-aware CLI: existing`
- `history-aware CLI: human`
- `history-aware CLI: dry-run`
- `history-aware CLI: human-dry-run`
- `history-aware CLI: review-error`
- `history-aware CLI: submit-error`
- `history-aware CLI: missing-assessment`
- `history-aware CLI: api-error`
- `history-aware CLI: oversized`
- `history-aware CLI: sha-changed`
- `history-aware CLI: closed`
- `history-aware CLI: draft`
- `history-aware CLI: reply-changed`
- `history-aware CLI: resolved-changed`
- `git add excludes private repos.json but includes repos.EXAMPLE.json`
- `public example config is valid and contains only fictional repositories`
- `review skill path resolves from the current user's home`
- `collects every page and joins author replies to resolved outdated threads`
- `rejects incomplete or inconsistent GitHub context`
- `fingerprint changes on a reply edit or resolution but not page ordering`
- `context file is private outside checkout and enforces 128 KiB`
- `parseUnifiedDiffRightHunks records right-side line ranges per file`
- `parseContextualReviewOutput extracts last fenced JSON block and rejects invalid output`
- `buildContextualReviewPayload preserves placement and severity decisions for new findings`
- `loadReposConfig validates repositories and defaults to direct Copilot`
- `loadReposConfig reads a configurable provider/model`
- `loadReposConfig rejects invalid model values`
- `state tracks reviewed PR by exact headSha and re-enables on new push`
- `acquireLock blocks when held by a live PID and reclaims dead or stale locks`
