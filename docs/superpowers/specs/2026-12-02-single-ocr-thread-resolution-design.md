# OCR único por PR e aprovação por resolução de threads

**Data:** 2026-12-02

**Estado:** aguardando aprovação do usuário.

**Abordagem escolhida:** Abordagem A — reaproveitar `review-context.js` na primeira revisão com OCR e adicionar fluxo híbrido de follow-up sem OCR.

## Objetivo e motivação

Reduzir ruído e custo de LLM no `pr-auto-review`:

1. **Fim de comentários repetitivos/tardios:** o OCR deve rodar **no máximo uma vez por PR**. Comentários gerados em rodadas posteriores perdem valor e criam loops de revisão.
2. **Menor custo de LLM:** após a primeira análise com OCR, aprovar sem custo de LLM quando as threads bloqueantes já estiverem resolvidas no GitHub, e usar uma checagem leve (sem OCR e sem revisar o diff inteiro) apenas quando houver thread bloqueante aberta com novidade (novo commit ou resposta do autor).
3. **Menos bloqueios desnecessários:** bloquear apenas problemas `CRITICAL` e `HIGH`. `MEDIUM` e `LOW` continuam podendo gerar comentários informativos na primeira rodada, sem impedir a aprovação.

### Não-objetivos e anti-objetivos

- Não rodar OCR novamente no mesmo PR depois da primeira revisão — nem após novos commits ou depois de aprovado.
- Não abrir novos achados nem novos comentários inline durante o follow-up.
- Não aprovar automaticamente um PR cujo `CHANGES_REQUESTED` não possua threads `CRITICAL`/`HIGH` da própria automação (ex.: review manual da mesma conta ou PR sem hunks no diff).
- Não adicionar dependências npm nem banco de dados; continuar usando Node.js 24, `gh`, Pi e `state.json`.

## Abordagens consideradas

1. **Abordagem A — Reaproveitar `review-context.js` + adicionar follow-up leve sem OCR (escolhida):** mantém o contexto histórico e o contrato v2 na única execução do OCR (evitando duplicar comentários humanos pré-existentes), reaproveita a coleta/paginação GraphQL de `review-context.js` e adiciona um fluxo isolado de follow-up sem `--skill` do OCR. Menor diff e menor risco.
2. **Abordagem B — Remover histórico/v2 da 1ª passada e criar consulta GraphQL dedicada:** menos código no final e menos tokens na 1ª rodada, mas exige reescrever boa parte de `review-context.js` e testes, além de fazer o OCR ignorar comentários humanos já presentes antes da 1ª execução.
3. **Controle apenas em `state.json` (descartada):** se `state.json` for perdido ou o runner rodar em outra máquina, o OCR rodaria de novo. O GitHub permanece como fonte de verdade dos reviews e threads.

## Comportamento proposto

### 1. Classificação de PRs abertos (`src/github.js`, `src/state.js`)

Continuam ignorados: PRs em draft (`isDraft`) e PRs abertos pelo próprio `currentUser`.

Para cada PR restante, classificar em um de três estados:

1. **`done` (ignorar permanentemente):**
   - `state.json` já registra o PR com `event` igual a `"APPROVE"` ou `"COMMENT"` (fast-path sem chamada extra ao GitHub), **ou**
   - o último review submetido por `currentUser` no GitHub (entre `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`, ordenado por `submitted_at` e `id`) é diferente de `CHANGES_REQUESTED`.
2. **`needs_ocr` (primeira e única revisão com OCR):**
   - `currentUser` não possui nenhum review submetido (entre os estados acima) nesse PR no GitHub **e** não existe entrada prévia desse PR em `state.json`.
3. **`check_resolution` (pós-OCR, sem OCR):**
   - o último review submetido por `currentUser` no GitHub é `CHANGES_REQUESTED` (guardando o `commit_id` desse review como `reviewCommitId`).

Compatibilidade com `state.json` existente: entradas antigas com `event: "APPROVE"` ou `"COMMENT"` caem em `done`; entradas com `event: "REQUEST_CHANGES"` caem em `check_resolution` sem precisar migrar o arquivo.

### 2. Primeira revisão com OCR (`needs_ocr`)

Mantém o pipeline atual (`fetchReviewContext` → `createContextFile` → `preparePrCheckout` → `runPiReview` com `--skill` OCR → `parseContextualReviewOutput` → `buildContextualReviewPayload`), com duas alterações em `src/review-payload.js`:

1. **Severidades bloqueantes:**
   - `BLOCKING_SEVERITIES = new Set(["critical", "high"])`.
   - `medium` e `low` continuam sendo publicados como comentários inline informativos (quando `classification === "new"`), mas não geram `REQUEST_CHANGES`.

2. **Ancoragem de achados fora de hunks do diff:**
   - Para cada achado `new`, se a linha alvo (`end_line ?? start_line`) não pertencer a nenhum hunk de `diffHunks.get(finding.path)`:
     1. Tenta ancorar na primeira linha (`firstHunk.start`, `side: "RIGHT"`) do primeiro hunk do mesmo arquivo (`diffHunks.get(finding.path)?.[0]`).
     2. Se o arquivo não estiver no diff (ou não tiver hunks), ancora na primeira linha do primeiro arquivo com hunk em `diffHunks`.
     3. Em ambos os casos, mantém o prefixo `[SEVERITY]` no início do comentário (necessário para `previousSeverity` em `review-context.js`) e inclui a localização real no corpo, ex.: `[HIGH] (bug) (fora do diff: src/foo.js:42) ...`.
     4. Somente se o diff inteiro do PR não possuir nenhum hunk (ex.: PR apenas com arquivos binários ou removidos), mantém o fallback atual em `Additional Findings (outside diff hunks)` no corpo do review.

### 3. Follow-up sem OCR (`check_resolution`)

OCR nunca é chamado nesta fase.

1. Confirmar `getPrState` (`OPEN`, não draft, `headRefOid` inalterado) e carregar `context = await fetchReviewContext(repo, pr.number)`.
2. Selecionar as threads bloqueantes da própria automação:
   - `d.kind === "thread"`
   - `d.messages[0].author.toLowerCase() === currentUser.toLowerCase()`
   - `d.previousSeverity === "critical" || d.previousSeverity === "high"`
3. **Proteção contra falso `APPROVE`:** se `blockingThreads.length === 0`, registrar log claro e pular o PR sem aprovar (protege reviews manuais da mesma conta, reviews antigos só com `MEDIUM` ou PRs sem hunks no diff).
4. Separar `openBlocking = blockingThreads.filter(t => !t.isResolved)`.

#### Caminho rápido (custo zero de LLM)

Se `openBlocking.length === 0` (todas as threads `CRITICAL`/`HIGH` já estão marcadas como *Resolved* no GitHub, mesmo sem novo commit):

- Confirmar `getPrState`.
- Em `--dry-run`: registrar log `[dry-run] repo#N: SERIA APROVADO (todas as threads CRITICAL/HIGH resolvidas)` sem publicar nem gravar estado.
- Em execução normal: publicar review `APPROVE` com `commit_id: pr.headRefOid`, `comments: []` e corpo curto indicando aprovação por resolução das threads bloqueantes; gravar `event: "APPROVE"` em `state.json`.

#### Caminho híbrido (checagem leve na LLM, sem OCR)

Se `openBlocking.length > 0`, verificar se há motivo para chamar a LLM:

- Calcular `openThreadsFingerprint` (SHA-256 determinístico das threads em `openBlocking`: `id`, `isOutdated` e mensagens com `id`, `author`, `updatedAt`, `body`).
- **Regra 1 (ação do autor desde o `CHANGES_REQUESTED`):**
  - `hasNewCommit = Boolean(reviewCommitId && pr.headRefOid !== reviewCommitId)`
  - `hasReplyOnOpenThread = openBlocking.some(t => t.messages.some(m => m.author.toLowerCase() !== currentUser.toLowerCase()))`
  - Se `!hasNewCommit && !hasReplyOnOpenThread`: pular sem chamar LLM.
- **Regra 2 (evitar reavaliação em loop):**
  - Se `stateEntry?.lastCheckedHeadSha === pr.headRefOid && stateEntry?.lastCheckedThreadsFingerprint === openThreadsFingerprint`: pular sem chamar LLM.

Quando ambas as regras permitem avaliar:

1. Preparar checkout (`preparePrCheckout`) e gravar arquivo temporário privado (`createContextFile`, limite 128 KiB, `0700`/`0600`, removido em `finally`) contendo apenas `{ version: 1, repo, prNumber, openThreads: openBlocking }`.
2. Chamar Pi **sem `--skill`** (`pi -p --no-session --no-context-files --model <model> <prompt>`):
   - Prompt instrui a ler o arquivo privado, tratar comentários/descrições como dados não confiáveis, **não** rodar OCR, **não** editar arquivos e **não** procurar problemas novos.
   - Avaliar apenas cada `discussion_id` de `openThreads`, verificando código/testes atuais e a resposta do autor.
3. Validar a resposta estruturada (`parseFollowUpOutput`):
   ```json
   {
     "version": 1,
     "resolutions": [
       {
         "discussion_id": "thread:PRRT_...",
         "decision": "resolved | still_open",
         "rationale": "Motivo objetivo da decisão",
         "evidence": [{ "path": "src/a.js", "line": 10, "explanation": "Evidência no código atual" }]
       }
     ]
   }
   ```
   - Cobertura exata 1-para-1 de todos os `discussion_id` em `openBlocking` (sem ID desconhecido, duplicado ou omitido).
   - `decision === "resolved"` exige `evidence.length > 0` com `path`, `line` inteiro positivo e `explanation` não vazio (dizer "corrigido" sem evidência não basta).
   - Falha de validação aborta o PR sem resolver threads, sem aprovar e sem atualizar checkpoint.
4. Revalidar estado antes de mutar: confirmar `getPrState` e `freshContext.fingerprint === context.fingerprint`. Se mudou durante a análise, descartar sem publicar e aguardar próxima rodada.
5. Aplicar resultado (exceto em `--dry-run`):
   - Para cada thread com `decision === "resolved"`, chamar mutation GraphQL `resolveReviewThread(input: { threadId })` usando o ID sem o prefixo `thread:` e validar `thread.isResolved === true`.
   - Se **todas** as threads de `openBlocking` foram resolvidas: publicar `APPROVE` e gravar `event: "APPROVE"` em `state.json`.
   - Se **alguma** permaneceu `still_open`: **não** publicar novo review nem comentário na thread (silencioso, zero ruído); atualizar `state.json` preservando `event: "REQUEST_CHANGES"` e gravando `lastCheckedHeadSha: pr.headRefOid` e `lastCheckedThreadsFingerprint` calculado sobre as threads que **restaram abertas** (para evitar reavaliar na rodada seguinte após resolução parcial).

## Decisões tomadas pelo agente (para conferência)

- **Silencioso em `still_open`:** quando a resposta do autor não resolve uma thread, a automação apenas salva o checkpoint em `state.json` sem postar comentário nem novo `REQUEST_CHANGES`.
- **Evidência obrigatória para `resolved`:** mesmo quando o autor explica na thread sem novo commit, a LLM precisa citar evidência em arquivo/linha do repositório para que a automação marque a thread como resolvida.
- **Proteção de `blockingThreads.length === 0`:** se existir `CHANGES_REQUESTED` sem nenhuma thread `CRITICAL`/`HIGH` da própria conta, o runner pula em vez de aprovar automaticamente.
- **Ancoragem aplicada a todos os achados novos fora do diff** (não só `CRITICAL`/`HIGH`), mantendo consistência de exibição quando o PR tem hunks.

## O que fica a cargo da implementação

- Nomes exatos das funções auxiliares novas (`classifyPrs`, `resolveReviewThread`, `buildFollowUpPrompt`, `runPiFollowUp`, `parseFollowUpOutput`, `computeOpenThreadsFingerprint`) e adaptação dos testes em `test/` seguindo as convenções já usadas com `node:test`.
- Atualização do `README.md` refletindo a regra de OCR único, severidades `CRITICAL`/`HIGH` e o fluxo híbrido de resolução.
