# Verificação: recuperação de respostas de review inválidas

## Incidente e escopo

As rodadas #334 e #335 falharam em `parseContextualReviewOutput` com `Invalid assessment rationale or evidence`. A resposta bruta dessas rodadas não foi persistida; não é possível determinar qual campo veio inválido nelas. Foi reproduzida a rejeição por ausência de rationale/evidence e corrigida a falta de recuperação antes de abandonar a publicação.

O PR billing-orchestrator#244 foi aprovado pela rodada #336 antes da correção, em 2026-12-04 15:41:11 UTC-04. Não foi revisado ou publicado novamente nesta validação.

## Código principal

- `src/cli.js`: `parseWithRepair` valida a resposta original; em erro, faz uma única chamada de reparo com a análise existente e valida a resposta reparada. O custo de ambas as chamadas é contabilizado, mesmo se a segunda resposta for rejeitada. O fluxo mantém as verificações de SHA/discussão antes de publicar ou resolver threads.
- `src/git-cache.js`: `runPiRepair` usa o mesmo modelo configurado, timeout de 120 segundos, dados por stdin e `--no-tools --no-skills --no-extensions --no-mcp --no-session --no-context-files`. Não repete OCR nem grava uma sessão.
- `src/review-payload.js`: mensagens de erro identificam o índice e o campo, por exemplo `Invalid findings[0].rationale: expected non-empty text`. As exigências de justificativa e evidência não foram removidas.
- `README.md`: descreve o reparo, seu custo e o comportamento se também falhar.

## Testes adicionados

- `validation errors identify the collection, index and invalid field`
- `runPiRepair sends previous analysis over stdin with no tools or persisted session`
- `review recovery: missing-rationale`
- `review recovery: missing-evidence`
- `review recovery: invalid-repair`
- `review recovery: repair-error`
- `review recovery: valid`
- `review recovery: submit-error`
- `review recovery: changed-head`
- `follow-up repairs malformed JSON and resolves only with evidence`
- `follow-up repairs malformed JSON and rejects resolution without evidence`

Fixtures compartilhadas ajustadas:

- `test/cli.test.js`: stub de `runPiRepair` para testes anteriores de erro não dispararem chamadas reais. Nenhum nome desses testes mudou.
- `test/history-aware-cli.test.js`: mesmo stub para os cenários `history-aware CLI: existing`, `human`, `dry-run`, `human-dry-run`, `review-error`, `submit-error`, `missing-assessment`, `api-error`, `oversized`, `sha-changed`, `closed`, `draft`, `reply-changed`, `resolved-changed`. Nenhum nome mudou.
- `test/follow-up-cli.test.js`: fixture permite uma saída inicial inválida e uma chamada de reparo controlada. Testes anteriores mantidos: `follow-up approves without any LLM call when every bot critical/high thread is already resolved`; `follow-up sends only open bot threads to the LLM, resolves the proven ones and approves`; `follow-up stays silent on GitHub when a thread is still open, logs cost locally, and skips the LLM on the next run`; `follow-up in dry-run calls the LLM but resolves, approves and writes nothing`; `follow-up never approves a changes-requested PR without a bot critical/high thread`.

## Evidências

- RED: `node --test test/review-repair-cli.test.js test/contextual-payload.test.js` apresentou seis falhas esperadas: ausência de reparo e mensagens de validação genéricas.
- GREEN: `npm test` executou 91 testes, todos aprovados, zero falhas.
- `git diff --check`: sem erros.
- Chamada real de `runPiRepair` com exemplo fictício sem `rationale`: saída reparada passou pela validação, preservou o achado HIGH e resultou em REQUEST_CHANGES. Custo informado: US$ 0,017361, modelo `anthropic/claude-opus-5-5`. Nenhuma publicação no GitHub nesse teste.
- Após a correção, agendamento retomado. Rodada manual #337: `Completed`, etapa shell `Succeeded`, sem erro. Não havia revisão elegível nova para exercitar o reparo nessa rodada.

## Limites

Uma resposta ainda inválida após o reparo continua impedindo publicação/aprovação automática; não se inventam evidências para tornar um JSON válido. A LLM ainda pode interpretar incorretamente o código. O reparo é limitado a uma tentativa por revisão; rodadas futuras ainda podem tentar novamente após falha. Não há cache persistente das análises inválidas nem garantia absoluta de ausência de novas falhas. O custo exibido é o informado pelo Pi, não uma reconciliação de fatura.
