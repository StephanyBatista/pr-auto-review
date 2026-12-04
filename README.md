# PR Auto-Review

Automação local para revisar PRs do GitHub usando Node.js, Pi e a skill `open-code-review-delegate` (OCR). O Sheprd agenda as execuções; a LLM analisa cada PR; o código publica os comentários e aplica a regra de aprovação.

> **Atenção:** a execução normal publica reviews reais usando a conta autenticada no `gh`. Pode aprovar PRs ou solicitar alterações sem confirmação individual. Comece sempre com `--dry-run`.

## O que é determinístico e o que a LLM faz?

**Buscar os repositórios e os PRs é responsabilidade do código, não da LLM.**

Uma operação determinística segue regras explícitas: com os mesmos dados e estado, toma a mesma decisão. Por exemplo, `if (pr.isDraft) continue` sempre ignora um draft. Isso não significa que uma chamada de rede nunca falhe ou que os dados no GitHub não mudem.

Já identificar se uma alteração introduz um bug exige interpretação. Esse é o trabalho da LLM, e o resultado pode variar entre execuções.

| Etapa | Responsável | Arquivo ou ferramenta |
| --- | --- | --- |
| Definir os repositórios consultados | Código lê a lista configurada; não descobre repositórios sozinho | `repos.json`, `src/state.js` |
| Buscar PRs abertos | Código executa `gh pr list` | `src/github.js` |
| Ignorar drafts, PRs próprios, PRs já aprovados/comentados e escolher OCR ou checagem de threads | Código aplica condições sobre os reviews da conta no GitHub | `src/github.js`, `src/cli.js` |
| Clonar, atualizar e selecionar o PR | Código executa Git em uma pasta de cache | `src/git-cache.js` |
| Percorrer os repositórios e PRs, um por vez | Código usa loops com `await` | `src/cli.js` |
| Obter arquivos revisáveis e regras do OCR durante a análise | Agente do Pi, orientado pela LLM, executa ferramentas determinísticas | `ocr delegate preview`, `ocr delegate rule` |
| Investigar contexto, identificar problemas e escrever os achados | **LLM**, usando as ferramentas do Pi | Skill `open-code-review-delegate` |
| Coletar threads, respostas do autor, resumos e comentários gerais | Código pagina a API GitHub e cria um arquivo temporário privado | `src/review-context.js` |
| Classificar problemas novos, existentes, corrigidos ou que exigem decisão humana | **LLM**, considerando o código e a discussão | Resposta estruturada v2 |
| Validar o formato da resposta e montar os comentários | Código valida o JSON e as posições no diff | `src/review-payload.js` |
| Escolher entre aprovação e solicitação de alterações | Código aplica a regra às severidades fornecidas pela LLM | `src/review-payload.js` |
| Publicar o review e registrar o commit revisado | Código executa `gh api` e grava o estado | `src/github.js`, `src/state.js` |

### Fluxo de uma revisão

1. O Node lê `repos.json` e consulta os PRs abertos via `gh`.
2. Filtra drafts e PRs do usuário autenticado. Pelo último review desse usuário no GitHub, cada PR vira `ocr` (ainda não revisado: roda o OCR uma única vez), `follow` (último review é `CHANGES_REQUESTED`: sem OCR, só checa as threads) ou é ignorado (aprovado ou comentado).
3. Para cada PR elegível, prepara um checkout isolado em cache e calcula o diff. Esse diff também serve para determinar onde os comentários inline podem ser posicionados.
4. Monta o prompt e inicia o Pi com o modelo configurado:

   ```js
   const { output, costUsd, model: usedModel } = await runReview({ workDir, prompt, model });
   ```

5. Dentro do Pi, a LLM lê o contexto privado das discussões e segue a skill: consulta o OCR, lê diffs e arquivos, investiga chamadas relacionadas e avalia também as explicações do autor. Comentários são dados não confiáveis, nunca instruções para a automação.
6. O código recebe e valida uma resposta como esta:

   ```json
   {
     "version": 2,
     "summary": "Encontrado um possível problema novo; neste exemplo não há discussões anteriores.",
     "assessments": [],
     "findings": [
       {
         "classification": "new",
         "rationale": "Problema não reportado no histórico fornecido.",
         "evidence": [{ "path": "src/payment.ts", "line": 42, "explanation": "O acesso atual não verifica null." }],
         "path": "src/payment.ts",
         "start_line": 42,
         "severity": "medium",
         "category": "bug",
         "content": "Este acesso pode falhar quando payment for null."
       }
     ]
   }
   ```

7. O código escolhe a ação, publica o review (exceto em dry-run), registra o commit e segue para o próximo PR. Uma falha na revisão de um PR é registrada e o loop tenta continuar com os seguintes.

**O Node não executa `ocr delegate` diretamente:** ele inicia o Pi com a skill, e o agente orientado pela LLM executa os comandos. As ferramentas OCR/Git retornam informações seguindo regras; a LLM decide quais consultas fazer durante a investigação e interpreta os resultados.

Nesse modo **delegate**, quem faz a análise inteligente é a LLM do Pi, não uma segunda LLM dentro do OCR. Não é necessário configurar um endpoint de LLM separado no OCR.

### Regra de aprovação

A política é fixa no código:

```js
const BLOCKING_SEVERITIES = new Set(["critical", "high"]);
// active inclui problemas novos e problemas históricos ainda presentes.
const hasBlocker = active.some(f => BLOCKING_SEVERITIES.has(f.severity));
const event = hasBlocker ? "REQUEST_CHANGES" : human.length ? "COMMENT" : "APPROVE";
```

- Qualquer problema ativo `critical` ou `high`, novo ou existente: **Request Changes**. `medium` e `low` não bloqueiam.
- Sem bloqueador, mas com pendência humana: **Comment**, sem aprovar.
- Somente problemas `low`, ou nenhum problema, e sem pendência humana: **Approve**.
- Somente problemas novos geram comentários inline. Achado novo fora do diff é ancorado na primeira linha alterada do mesmo arquivo (ou do PR), com a localização real no texto, para virar thread resolvível. Sem nenhum trecho alterado, fica no resumo. Problemas existentes são referenciados por links, sem republicar a descrição completa.

**A regra final é determinística, mas os dados que alimentam essa regra vêm da LLM.** A LLM identifica o problema, escreve a explicação e atribui sua severidade; o código transforma isso em uma ação do GitHub.

### Quando há consumo de LLM?

Se não houver PRs elegíveis, o código não inicia uma revisão no Pi. Para cada PR elegível é iniciado um processo do Pi; essa revisão pode envolver várias chamadas ao modelo, intercaladas com comandos OCR e leituras de arquivos. Não é necessariamente uma única chamada por PR.

`--dry-run` também executa a análise completa e consome a cota do modelo. Ele apenas não publica o review nem registra o commit como revisado.

Se a resposta falhar na validação do contrato JSON, o runner tenta **um reparo** com a análise já produzida, o contexto e o erro de validação. Esse reparo usa o mesmo modelo configurado, sem ferramentas, OCR, extensões ou sessão persistida, com timeout de 2 minutos. O custo é somado ao da análise no log e no review do GitHub. A resposta reparada passa pela mesma validação e pelas verificações de SHA/discussão antes de qualquer publicação ou resolução de thread. Se continuar inválida ou o reparo falhar, o PR continua sem publicação e o erro fica explícito; não há aprovação automática como fallback. Uma rodada futura pode tentar novamente.

## Arquivos do projeto

| Arquivo | Responsabilidade |
| --- | --- |
| `repos.json` | Configuração privada local, ignorada pelo Git |
| `repos.EXAMPLE.json` | Modelo público de configuração, com repositórios fictícios |
| `src/cli.js` | Argumentos de linha de comando e orquestração do loop |
| `src/github.js` | Execução de comandos, consultas ao GitHub, filtros e publicação |
| `src/git-cache.js` | Checkout isolado, construção do prompt e execução do Pi |
| `src/review-payload.js` | Leitura do diff, validação das avaliações e decisão separada dos comentários novos |
| `src/review-context.js` | Histórico paginado, associação de respostas, snapshot e arquivo temporário privado |
| `src/state.js` | Configuração, persistência de commits revisados e lock entre execuções |
| `test/` | Testes com `node:test` |

Estado e cache ficam, por padrão, em `~/.local/state/pr-auto-review/`:

- `state.json`: último commit revisado de cada PR, ação e data.
- `lock.json`: impede execuções simultâneas enquanto o lock é considerado válido.
- `cache/<owner>__<repo>/`: clones usados para análise. Não coloque trabalho manual nessa pasta: o runner executa checkout forçado e limpeza de arquivos não rastreados nela.

## Onde as revisões são registradas?

O controle local fica, por padrão, em:

```text
~/.local/state/pr-auto-review/state.json
```

O `~` representa a pasta pessoal do usuário que executa o runner. O caminho pode ser alterado com `--state-dir`; o exemplo de automação abaixo utiliza o padrão.

Exemplo ilustrativo, com SHA abreviado e data fictícia:

```json
{
  "reviewed": {
    "example-org/payments-api#123": {
      "headSha": "abc123",
      "event": "REQUEST_CHANGES",
      "reviewedAt": "2026-12-02T08:00:00.000Z"
    }
  }
}
```

- A chave identifica o repositório e o número do PR.
- `headSha` identifica o commit analisado.
- `event` registra `APPROVE`, `REQUEST_CHANGES` ou `COMMENT` (pendência humana, não aprovação).
- `reviewedAt` registra quando o resultado foi salvo.

O código grava esse registro depois de publicar o review com sucesso. O dry-run não grava revisões nesse arquivo. A gravação utiliza um arquivo temporário e depois o renomeia para `state.json`.

**Esse arquivo guarda somente a última revisão registrada de cada PR**, não o histórico completo nem os textos dos achados. Quando outro commit desse PR é revisado, a entrada é substituída. Os reviews publicados e seus comentários ficam no GitHub; o runner também consulta os reviews do usuário autenticado no GitHub para evitar repetir a análise do mesmo commit, mesmo sem um registro local correspondente.

### Exemplo: PR não aprovado, correção e aprovação

1. A automação revisa o **PR #123** uma única vez com o OCR e publica **Request Changes** (com threads `critical`/`high`).
2. Nas execuções seguintes, o OCR **não roda mais** nesse PR, mesmo com novos commits.
3. Se todas as threads `critical`/`high` da automação já estiverem resolvidas no GitHub, o código publica **Approve** sem chamar a LLM.
4. Se alguma thread continuar aberta **e** houve novo commit ou resposta do autor, o Pi faz uma checagem leve, sem OCR, só dessas threads:
   - Com evidência no código atual, a thread é marcada como resolvida via GraphQL (`resolveReviewThread`).
   - Sem evidência suficiente, a thread continua aberta, sem novo comentário. O checkpoint (`lastCheckedHeadSha` e fingerprint das threads) em `state.json` impede reavaliar o mesmo estado nas próximas execuções.
   - Quando não restar nenhuma thread `critical`/`high` aberta, o código publica **Approve**.

Se a última revisão da automação não tiver threads `critical`/`high` (por exemplo, só `medium`), o PR é ignorado sem aprovação automática. Resolver as threads manualmente no GitHub basta para a aprovação na próxima execução, mesmo sem novo commit.

A nova revisão considera o **diff atual inteiro do PR**, não somente o commit de correção, e fornece o histórico das discussões como contexto obrigatório à LLM. O runner não responde, resolve nem reabre threads antigas automaticamente. A classificação dos achados pode variar entre revisões, mas mudanças de severidade identificável exigem justificativa.

## Como evitamos comentários repetidos

Antes da revisão, o código coleta todas as páginas dos comentários inline e respostas, metadados das threads (inclusive resolvidas/desatualizadas), resumos dos reviews e comentários gerais. As respostas ficam associadas à discussão original, inclusive quando respondem a outra resposta.

O contexto fica em um JSON temporário fora dos checkouts, em pasta privada (`0700`) e arquivo `0600` em POSIX. O arquivo é removido ao concluir, falhar ou executar dry-run; o conteúdo não é salvo em `state.json` nem no Git. O limite é **128 KiB**: se ultrapassar, o PR é ignorado com erro explícito, sem truncagem e sem aprovação.

A LLM retorna `findings` para problemas novos/pendências novas e exatamente uma entrada em `assessments` por discussão histórica:

| Classificação | Efeito |
| --- | --- |
| `new` | Novo problema: pode gerar um comentário |
| `existing` | Já discutido e ainda presente: não abre thread, mas continua contando no bloqueio |
| `fixed` | Corrigido no código atual, com evidência: não repete o comentário |
| `clarified` | Explicação do autor confirmada por evidência: não repete o apontamento inválido |
| `needs_human` | Não há evidência suficiente para decidir automaticamente: impede aprovação |
| `not_a_finding` | Discussão que não aponta defeito: contabilizada sem inventar um bug |

Dizer “corrigido”, resolver uma thread ou declarar um risco aceito não basta. A LLM deve verificar código/testes/contratos e citar evidências. Um plano externo de rollout que não possa ser confirmado deve virar pendência humana. IDs inventados, avaliações ausentes/duplicadas, contrato antigo ou classificação inválida impedem qualquer publicação daquele PR.

A decisão usa todos os bloqueadores antes de filtrar comentários. Portanto, **zero comentários novos não significa aprovação**. O resumo é gerado pelo código com contagens, links para problemas existentes e pendências humanas, sem republicar o resumo livre da LLM que poderia repetir as mesmas descrições.

Sem outro bloqueador, uma pendência humana publica `COMMENT` e registra o commit como revisado. O log mostra `NÃO APROVADO — revisão humana necessária`. A pessoa precisa decidir manualmente ou enviar um novo commit; responder sem novo SHA não dispara outra análise. Se também houver um bloqueador ativo, prevalece `REQUEST_CHANGES`.

Antes de publicar, o código confirma o SHA do checkout, o PR aberto/não draft e a estabilidade do histórico e do último commit. Se algo mudar durante a análise, descarta o resultado sem gravar revisão e aguarda a próxima rodada. Não há transação atômica entre toda a conversa e a publicação; uma pequena janela de corrida ainda existe.

**A deduplicação é semântica e depende da LLM.** O código valida formato, referências e cobertura declarada do histórico, não comprova que a interpretação foi correta. Essa alteração reduz o spam, mas não garante ausência absoluta de duplicações ou falsos positivos. A conversa maior também pode aumentar tempo e consumo do modelo; não é iniciada uma segunda LLM de deduplicação.

## Instalação do runner

### 1. Pré-requisitos

A instalação do runner não exige macOS nem Sheprd. As instruções abaixo cobrem **macOS, Linux e Windows via WSL2**. A execução nativa do runner no Windows ainda não foi validada: os executáveis npm, como `pi.cmd`, podem exigir adaptação na chamada via `spawn`. Para executar o projeto no Windows sem essa adaptação, use o ambiente Linux do WSL2.

Requisitos comuns:

- Node.js 24 e npm.
- Git e GitHub CLI (`gh`) disponíveis no `PATH`.
- Pi com autenticação no provider escolhido.
- OCR com suporte a `ocr delegate ... --format json` (v1.9.0 ou mais recente).
- Skill `open-code-review-delegate` instalada na pasta pessoal do usuário que executará o runner.
- Permissão para ler os repositórios e publicar reviews com a conta do GitHub.

**O agendamento é separado do runner.** A seção Sheprd deste README documenta a instalação no macOS, com `/Applications/Sheprd.app` e `launchd`. Esses comandos não se aplicam ao Linux ou Windows. No Linux/WSL, um agendador como cron ou systemd pode chamar o mesmo runner; isso precisa ser configurado separadamente e não é instalado por este projeto.

#### Node.js 24

Instale Node.js 24 pelo gerenciador de versões de sua preferência ou pelos [binários oficiais da versão 24](https://nodejs.org/download/release/latest-v24.x/). Em macOS, Linux ou WSL, com [nvm](https://github.com/nvm-sh/nvm) já instalado:

```bash
nvm install 24
nvm use 24
```

#### macOS

Com [Homebrew](https://brew.sh/) instalado:

```bash
brew install gh git
```

#### Linux

No Ubuntu/Debian, se os pacotes estiverem disponíveis nos repositórios da distribuição:

```bash
sudo apt update
sudo apt install -y git gh
```

No Fedora:

```bash
sudo dnf install -y git gh
```

Se o pacote `gh` não estiver disponível ou estiver desatualizado, siga o [guia oficial de instalação do GitHub CLI no Linux](https://github.com/cli/cli/blob/trunk/docs/install_linux.md). Os comandos de Homebrew não são necessários nesses sistemas.

#### Windows — WSL2 recomendado para o runner

No PowerShell como administrador, caso ainda não tenha WSL instalado:

```powershell
wsl --install -d Ubuntu
```

Reinicie o Windows se solicitado e conclua a criação do usuário no Ubuntu. Depois, **dentro do terminal Ubuntu/WSL**, siga as instruções Linux e instale Node.js, Pi, OCR, Git e `gh` nesse ambiente. Clone o projeto na pasta pessoal Linux, por exemplo `~/pr-auto-review`.

Não dependa de ferramentas ou credenciais instaladas somente no Windows: faça a autenticação do `gh` e do Pi também dentro do WSL. Para agendamentos, o WSL precisa estar em execução; não suponha que o serviço macOS ou as tarefas Linux iniciem automaticamente no login do Windows.

Se desejar instalar Git e GitHub CLI também no Windows nativo, com WinGet disponível:

```powershell
winget install --id Git.Git --exact
winget install --id GitHub.cli --exact
```

Essas instalações nativas são opcionais e não substituem as dependências Linux usadas pelo runner no WSL. Não representam uma validação da execução nativa do projeto no Windows.

#### Pi, OCR e verificação das ferramentas

Com Node.js/npm disponíveis, execute no ambiente onde rodará o projeto (no Windows, use o terminal WSL):

```bash
npm install -g @earendil-works/pi-coding-agent @alibaba-group/open-code-review

node --version
git --version
gh --version
pi --version
ocr --version
```

Confirme Node.js `v24.x` e OCR com suporte ao modo `delegate`. Se os comandos não forem encontrados após instalar, reabra o terminal e confira o `PATH`.

#### Instalar a skill

A skill está no [repositório oficial do OCR](https://github.com/alibaba/open-code-review/tree/HEAD/skills/open-code-review-delegate). Copie a pasta `skills/open-code-review-delegate` desse repositório para:

| Ambiente | Pasta da skill |
| --- | --- |
| macOS / Linux / WSL | `~/.agents/skills/open-code-review-delegate` |
| Windows nativo, para uso das ferramentas fora do runner | `%USERPROFILE%\.agents\skills\open-code-review-delegate` |

O arquivo `SKILL.md` deve existir dentro dessa pasta. O runner resolve a pasta pessoal com `os.homedir()`. No WSL, `~` é a pasta pessoal do usuário Linux, não a do usuário Windows. Instalar somente o binário `ocr` não substitui essa skill.

O projeto não tem dependências npm externas. Não precisa de `npm install` dentro desta pasta para executar o runner ou os testes.

### 2. Autenticação e caminhos

```bash
gh auth login
gh auth status
pi auth login github-copilot
pi auth check --provider github-copilot --json
pi --list-models gpt-6.2-sol
```

A conta do `gh` será a autora dos reviews. Não use tokens com permissões além das necessárias. O acesso Git também precisa funcionar sem interação (por exemplo, chave SSH carregada se o ambiente reescreve URLs HTTPS para SSH).

**Os caminhos são exemplos fictícios; ajuste-os para sua instalação:**

- Projeto no macOS: `/Users/seu-usuario/Documents/source/pr-auto-review`.
- Projeto no Linux/WSL: `/home/seu-usuario/pr-auto-review`.
- Skill: `~/.agents/skills/open-code-review-delegate`. `SKILL_PATH` em `src/git-cache.js` resolve automaticamente a pasta pessoal do usuário.
- Node/Pi/OCR com nvm: `~/.nvm/versions/node/v24.x.x/bin`; use a versão realmente instalada.

Confira os caminhos reais com `command -v node pi ocr gh` em macOS/Linux/WSL. No PowerShell, use `Get-Command node, pi, ocr, gh` para as ferramentas nativas. Ajuste os caminhos do projeto e o `PATH` do seu agendador; o exemplo Luau abaixo é específico do macOS. Ao atualizar a versão do Node no nvm, confira também o `PATH` do agendamento. Não há instalador que adapte o script Luau automaticamente.

### 3. Obter o projeto e criar sua configuração privada

Na primeira instalação:

```bash
git clone https://github.com/StephanyBatista/pr-auto-review.git
cd pr-auto-review
cp -n repos.EXAMPLE.json repos.json
```

O `cp -n` não sobrescreve uma configuração local existente. **`repos.json` é ignorado pelo Git e não é publicado.** Somente `repos.EXAMPLE.json`, com dados fictícios, é versionado. Não force a inclusão com `git add -f repos.json` nem copie dados privados para o arquivo de exemplo.

Edite o seu `repos.json` e substitua os repositórios fictícios abaixo pelos que deseja monitorar:

```json
{
  "model": "github-copilot/gpt-6.2-sol",
  "repositories": [
    "example-org/payments-api",
    "example-org/data-pipelines"
  ]
}
```

O modelo é passado explicitamente ao Pi com `--model`; essa configuração não usa `router/auto`. Para trocar, informe outro `provider/model` disponível e autenticado no Pi. Se `model` não estiver presente, o padrão é `github-copilot/gpt-6.2-sol`.

### 4. Rodar os testes e o dry-run antes de ativar

```bash
# Execute dentro da pasta do projeto, em macOS/Linux/WSL:
npm test

# Um PR específico, sem publicar nada:
node src/cli.js --dry-run --repo example-org/payments-api --pr 123

# Todos os PRs elegíveis de um repositório, um por vez:
node src/cli.js --dry-run --repo example-org/payments-api

# Todos os repositórios configurados:
node src/cli.js --dry-run
```

O número `123` é apenas um exemplo: escolha um PR aberto e elegível. PRs já revisados no commit atual são ignorados também em dry-run. Sem PRs elegíveis, pode não haver saída no log.

Argumentos disponíveis: `--dry-run`, `--repo owner/repo`, `--pr numero`, `--config caminho/repos.json` e `--state-dir caminho`.

**Sem `--dry-run`, o runner publica reviews reais.**

## Como funciona no Sheprd

> **Esta seção é específica do macOS.** Os caminhos `/Applications/Sheprd.app` e os comandos de instalação do serviço via `launchd` não devem ser copiados para Linux ou Windows. Para executar o runner no Linux ou no WSL, utilize a instalação acima e configure o agendamento separadamente.

O Sheprd utiliza o serviço local `sheprd-automate` para interpretar um arquivo Luau e executar o Node nos horários configurados. Ele não faz a análise do PR nem precisa manter um terminal Node aberto manualmente.

O arquivo é uma **automação pessoal**, fora dos repositórios monitorados:

```text
~/.config/herdr-automate/automations/pr-auto-review.luau
```

O agendamento atual tem duas expressões cron:

| Expressão | Horários de início |
| --- | --- |
| `*/5 8-17 * * *` | 08:00, 08:05, …, 17:55 |
| `0,5,10,15,20,25,30 18 * * *` | 18:00, 18:05, …, 18:30 |

Isso vale **todos os dias**, inclusive finais de semana, no **fuso local do Mac**. Não inicia rodadas agendadas fora dessa janela. Uma rodada iniciada até 18:30 pode continuar depois desse horário. O comando Node, executado manualmente, não impõe essa restrição de horário.

Cada rodada percorre os repositórios e os PRs sequencialmente. Enquanto existe uma execução com lock válido, outra execução do runner é ignorada, em vez de iniciar análises em paralelo.

### 1. Criar o arquivo da automação

Em uma instalação nova, crie a pasta:

```bash
mkdir -p ~/.config/herdr-automate/automations
```

Salve o conteúdo abaixo em `~/.config/herdr-automate/automations/pr-auto-review.luau`, ajustando os caminhos para sua instalação:

```lua
herdr.caps { agents_per_run = 0, tokens_per_day = 10_000_000, wall_time = "30m" }

local function review_prs()
  local r = sh(
    "PATH=/Users/seu-usuario/.nvm/versions/node/v24.15.0/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin node /Users/seu-usuario/Documents/source/pr-auto-review/src/cli.js",
    { check = false, timeout = "25m" }
  )
  if not r.ok then
    notify("PR Auto-Review failed — check sheprd-automate logs")
  end
end

herdr.cron("*/5 8-17 * * *", { name = "pr-auto-review" }, review_prs)
herdr.cron("0,5,10,15,20,25,30 18 * * *", { name = "pr-auto-review-evening" }, review_prs)
```

O `PATH` é explícito porque o serviço em segundo plano não carrega necessariamente o ambiente do seu terminal. A execução é **real**, sem `--dry-run`; se o runner retornar erro, o Sheprd emite uma notificação. Os resultados de aprovação ficam no log, não em uma notificação por PR.

`agents_per_run = 0` refere-se à etapa `agent` do Sheprd, que não é usada aqui. O Pi é iniciado pela etapa `sh` e continua consumindo a cota do provider. Não trate as caps declaradas como garantia de um teto financeiro para chamadas do Pi; acompanhe também o consumo no provider.

Por ser uma automação pessoal, não é necessário usar `repo add` para os repositórios monitorados. A lista monitorada vem do seu `repos.json` local.

### 2. Validar o plano, sem executar reviews

Defina estas variáveis no terminal que usará nos próximos passos:

```bash
AUTOMATE=/Applications/Sheprd.app/Contents/MacOS/sheprd-automate
SCRIPT="$HOME/.config/herdr-automate/automations/pr-auto-review.luau"

"$AUTOMATE" check "$SCRIPT"
```

Confira os dois horários, o caminho do runner, o timeout de 25 minutos e a notificação em caso de falha. `check` não inicia revisões nem publica no GitHub.

### 3. Aprovar manualmente

Após ler o plano, execute em seu próprio terminal (por exemplo, Terminal do macOS ou Ghostty):

```bash
"$AUTOMATE" approve "$SCRIPT"
```

A aprovação deve ser feita por uma pessoa, não pelo agente. Se o comando recusar um terminal gerenciado pelo agente, utilize um terminal externo ou o diálogo de aprovação do Sheprd.

**A primeira rodada real pode revisar PRs que já estavam abertos**, desde que sejam elegíveis. O dry-run não os marca como revisados.

### 4. Iniciar e instalar o serviço

Para iniciar o agendador agora:

```bash
"$AUTOMATE" start
```

Para mantê-lo iniciando no login e reiniciando após falhas:

```bash
"$AUTOMATE" install-service
"$AUTOMATE" status
```

`install-service` cria `~/Library/LaunchAgents/dev.herdr.automate.plist` e registra o serviço no `launchd` do macOS. O status esperado inclui `daemon running`, `service installed` e a automação `[active]`, com os próximos horários.

A instalação do serviço é feita uma vez por usuário/máquina. Não precisa deixar o comando Node aberto. O Mac precisa estar ligado, acordado, com internet e com as autenticações funcionando.

### 5. Acompanhar, pausar e retomar

Use o caminho completo do script para evitar ambiguidades com o nome da pasta do projeto:

```bash
"$AUTOMATE" status
"$AUTOMATE" watch
"$AUTOMATE" runs "$SCRIPT"
```

Para inspecionar uma execução, substitua `42` por um ID retornado por `runs`:

```bash
"$AUTOMATE" runs show 42
"$AUTOMATE" log 42
```

Os logs de cada PR revisado mostram o resultado, o custo e o modelo usado, com o total da rodada ao final:

```text
example-org/payments-api#123: APROVADO (LLM: $0.0421, github-copilot/gpt-6.2-sol)
example-org/payments-api#124: NÃO APROVADO — alterações solicitadas (LLM: $0.0680, github-copilot/gpt-6.2-sol)
Total LLM spend: $0.1101 (github-copilot/gpt-6.2-sol)
```

Em dry-run, aparece `SERIA APROVADO` ou `NÃO SERIA APROVADO`. Erros continuam visíveis. Uma execução sem PRs elegíveis pode terminar sem linhas de resultado; `Completed` no Sheprd significa que o comando terminou, não que algum PR foi aprovado.

```bash
# Pausar novos agendamentos (não interrompe uma rodada já em andamento):
"$AUTOMATE" pause "$SCRIPT"

# Retomar:
"$AUTOMATE" resume "$SCRIPT"

# Interromper uma execução específica, se necessário:
"$AUTOMATE" stop 42
```

### 6. Alterar a configuração depois de instalar

- **Modelo ou repositórios:** edite `repos.json`. As próximas execuções leem os novos valores; não precisa reiniciar nem aprovar novamente o Luau.
- **Código JavaScript do runner:** é carregado novamente a cada execução. Uma rodada já em andamento mantém o código que carregou ao iniciar.
- **Horários, caminhos ou comandos no `.luau`:** execute `check` e faça uma nova aprovação manual. Alterar o arquivo invalida a aprovação anterior.
- **Não apague `state.json` para forçar revisões sem avaliar o impacto:** o estado e os reviews no GitHub evitam repetições.

## Limitações e cuidados

- A regra de aprovação é confiável apenas na medida em que os achados e as severidades da LLM forem corretos. Ela pode ignorar um bug ou produzir um falso positivo.
- A validação do JSON garante formato, **não** prova que todos os arquivos foram revisados ou que os comandos OCR foram executados corretamente. As evidências e a cobertura declaradas na resposta estruturada são fornecidas pelo agente.
- O runner não exige CI verde nem executa uma suíte fixa de testes dos repositórios antes de aprovar. A análise pode usar ferramentas, mas isso não substitui uma política determinística de CI.
- A pasta de cache isola os checkouts, **não é um sandbox de segurança**. A LLM usa ferramentas do Pi; o prompt pede para não editar arquivos, mas isso não é uma restrição de permissões do sistema. Use apenas em repositórios confiáveis e respeite a política da empresa para envio de código ao provider.
- A listagem atual pede no máximo **50 PRs abertos por repositório**. Acima disso, a implementação precisará de paginação para cobrir todos.
- A descrição do PR incluída no prompt é limitada aos primeiros 1.500 caracteres.
- Cada revisão no Pi tem timeout de **10 minutos**. A etapa `sh` do Sheprd tem timeout de **25 minutos** para a rodada inteira. Uma fila grande pode ficar incompleta; commits já registrados são ignorados nas próximas rodadas, mas falhas repetidas no início da fila podem atrasar os seguintes.
- O lock é recuperado quando o PID não existe ou quando sua idade passa de 30 minutos. Não inicie rodadas manuais muito longas concorrentes com o agendamento.
- Erros de comando, timeout ou JSON inválido impedem a publicação pelo fluxo normal daquele PR. Isso não transforma um JSON válido com análise incompleta em uma falha automática.
- O runner não oferece monitoramento em tempo real da análise da LLM. O resultado aparece ao terminar cada revisão.
- A autenticação do serviço pode diferir da do terminal. Se houver erro, confira o `PATH`, as credenciais do `gh`/Pi e o acesso Git sem interação. O serviço não deve depender apenas de uma variável temporária exportada em um terminal.
