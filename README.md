# Multiwey Sentry

Plataforma local para acompanhar câmeras offline, conversar pelo WhatsApp e executar bots de aviso e manutenção. Suporta múltiplas instâncias WhatsApp isoladas, autenticação com tenants, fila persistente e diagnóstico. Os dados operacionais ficam no PostgreSQL.

## Preparar e iniciar

1. Instale Node.js 22 ou superior e mantenha o PostgreSQL local em execução (`127.0.0.1:5433` por padrão).
2. Crie o arquivo local de configuração a partir do exemplo:

   ```powershell
   Copy-Item .env.example .env
   ```

3. Preencha `PG_PASSWORD` no `.env` com a senha do PostgreSQL. Não compartilhe nem versione esse arquivo.
4. Inicie o painel:

   ```powershell
   npm install
   npm start
   ```

5. Abra http://127.0.0.1:3000 e confira o estado em http://127.0.0.1:3000/api/health.

O servidor escuta apenas em `127.0.0.1` por padrão. Antes de mudar `HOST`, configure `ADMIN_EMAIL` e `ADMIN_PASSWORD` — fora de loopback o servidor se recusa a iniciar sem essas variáveis. Não exponha a porta diretamente à internet; use um proxy reverso com HTTPS.

## Autenticação e tenants

- Defina `ADMIN_EMAIL`, `ADMIN_PASSWORD` (mínimo recomendado: 10 caracteres) e, opcionalmente, `ADMIN_TENANT` no `.env`. Na primeira inicialização, um usuário administrador é criado para esse tenant.
- O login cria um cookie `HttpOnly` e `SameSite=Strict` com validade de 12 horas (`Secure` automático em HTTPS/produção; force com `COOKIE_SECURE=true`). Tokens de sessão são salvos apenas como hash no banco.
- Senhas novas usam **argon2id** (via `argon2`); hashes `scrypt` antigos continuam funcionando e são migrados automaticamente para argon2id no primeiro login bem-sucedido. A política exige no mínimo 10 caracteres, letras e números, sem espaços, senhas comuns, e-mail ou nome do usuário.
- Após 5 senhas erradas (`AUTH_MAX_ATTEMPTS`), a conta fica bloqueada por 15 minutos (`AUTH_LOCK_MINUTES`). O login também tem limite por IP (`AUTH_RATE_LIMIT`, padrão 20 tentativas falhas a cada 15 minutos).
- **2FA (TOTP)** opcional por usuário, compatível com Google Authenticator, Microsoft Authenticator etc. Em **Usuários → Autenticação em duas etapas**, escaneie o QR Code e confirme o código de 6 dígitos. O login passa a pedir o código depois da senha.
- Papéis: `admin` tem acesso total; `viewer` é somente leitura (bloqueado para qualquer escrita na API, exceto trocar a própria senha, ativar/desativar 2FA e sair).
- A aba **Usuários** (visível apenas para administradores) permite criar contas (com senha temporária gerada quando deixada em branco), alterar papel, redefinir senha, desativar 2FA e excluir usuários do próprio tenant. O último administrador do tenant não pode ser rebaixado nem excluído. Redefinições e troca de senha revogam as sessões ativas do usuário.
- **Senha inicial/padrão (somente desenvolvedor):** o login `admin@multiweysentry.com.br` (ajustável por `DEVELOPER_EMAIL`) vê em cada usuário um campo **Senha inicial/padrão**. Ao defini-la (`POST /api/auth/users/:id/initial-password`), as sessões do usuário são encerradas e a conta é marcada com troca obrigatória. No primeiro acesso, o usuário entra com essa senha, mas o painel só libera a tela **Alterar senha inicial**; qualquer outra rota da API retorna `403 PASSWORD_CHANGE_REQUIRED` até ele cadastrar uma nova senha. Outros administradores recebem `403` nesse endpoint.
- **Funções visíveis por usuário (somente desenvolvedor):** em **Usuários**, o login `admin@multiweysentry.com.br` vê, para cada conta, a seção **Funções visíveis no sistema** com caixas de seleção para todas as abas/funções do painel. Ao salvar (`PUT /api/auth/users/:id/permissions`), o usuário passa a ver apenas as abas marcadas; abas não liberadas somem da navegação e tentativas de abrir por `#hash` são redirecionadas para a primeira função permitida. Contas sem restrição (`allowedTabs: null`) continuam vendo tudo, e a conta do desenvolvedor sempre tem acesso total. A aba **Usuários** continua exclusiva de administradores.
- **Aplicativo PWA (download autorizado pelo desenvolvedor):** o painel é instalável como aplicativo (PWA) com `manifest.webmanifest`, service worker (`sw.js`) e ícones em `pwa/`. Em **Usuários**, somente o login `admin@multiweysentry.com.br` vê o bloco **Aplicativo PWA** para autorizar ou revogar cada conta (`PUT /api/auth/users/:id/pwa`, auditado como `pwa_access_updated`); a conta do desenvolvedor sempre tem acesso. O botão **Baixar app** aparece na barra lateral apenas para usuários autorizados, chama `GET /api/pwa/install` (que retorna `403 PWA_NOT_AUTHORIZED` para os demais) e usa o prompt nativo `beforeinstallprompt` ou instruções de instalação por plataforma. O manifest e o service worker também exigem sessão autorizada; ao revogar, o acesso é negado imediatamente e o painel remove o manifest e desregistra o service worker. O service worker mantém apenas o shell estático em cache e nunca armazena respostas de `/api/` nem HTML autenticado. A implementação é nativa do projeto, sem pacote de terceiros.
- **Experiência mobile do PWA:** em telas de até 820px o painel usa cabeçalho fixo com indicador online/offline, navegação inferior (Dashboard, Offline, Notificados, Central WhatsApp e Mais) e menu em folha (“Mais”) com todas as abas liberadas, tema, instalação e saída. A interface respeita áreas seguras (`env(safe-area-inset-*)`), usa campos e botões touch-friendly (16px nos campos para evitar zoom no iOS) e carrega fontes/ícones locais instalados do GitHub via npm (`@fontsource-variable/plus-jakarta-sans` e `bootstrap-icons`, servidos em `/vendor/...`). O manifest inclui atalhos para `/#dash`, `/#offline` e `/#whatsapp`, e o service worker guarda os assets locais de UI no cache do shell (`off-zero-pwa-v2`).
- A mesma aba exibe a **Auditoria de acesso** (`GET /api/auth/audit`, somente admin), com os últimos eventos do tenant: login bem-sucedido/falho/bloqueado, 2FA, troca de senha, criação/exclusão de usuário, funções visíveis, acesso ao app PWA e redefinições.
- Cabeçalhos de segurança aplicados com `helmet`: **CSP ativa** com `default-src 'self'`, hashes SHA-256 dos scripts inline estáticos, nonce por requisição no HTML (`Cache-Control: no-store`), `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'` e `form-action 'self'`. O CDN `cdn.jsdelivr.net`, imagens `data:`/`blob:` e WebSocket (`ws:`/`wss:`) são liberados explicitamente; estilos e handlers inline residuais usam `'unsafe-inline'`. Atrás de proxy reverso, use `TRUST_PROXY=1` (ou `VERCEL`) para confiar no IP real e no protocolo HTTPS.
- **CSRF:** escritas em `/api` (POST/PUT/PATCH/DELETE) com `Origin`/`Referer` de outro domínio ou `Sec-Fetch-Site: cross-site` retornam `403 CSRF_BLOCKED`. Webhooks ficam isentos porque usam assinatura HMAC.
- **Rate limiting:** por instância (best-effort no serverless), 600 requisições/5 min em `/api` e 60/5 min nas rotas sensíveis (importação, bots, bulk, usuários, 2FA, arquivos NOC). `/api/health` e webhooks são isentos. Excesso retorna `429 RATE_LIMITED`. Ajuste com `API_RATE_LIMIT_WINDOW_MS`, `API_RATE_LIMIT_MAX` e `API_SENSITIVE_RATE_LIMIT_MAX`.
- Em loopback, sem `ADMIN_EMAIL`/`ADMIN_PASSWORD`, o acesso continua aberto e o servidor registra um aviso no log. Isso existe apenas para desenvolvimento local.
- Cada usuário pertence a um tenant. Câmeras, logs, conversas, mensagens, consentimento, bloqueios, modelos, configuração dos bots, instâncias e tarefas são filtrados pelo tenant do usuário autenticado.
- O botão **Sair** encerra a sessão; **Usuários → Sair de todos os dispositivos** (`/api/auth/logout-all`) revoga todas as sessões do usuário. Não há credenciais em `localStorage` ou `sessionStorage`.
- A mensagem pré-definida da aba **Offline** (prévia, envio manual e mensagens dos bots) usa o modelo `cobranca_padrao` da aba **Modelos**. Editar o corpo desse modelo e salvar atualiza imediatamente o texto exibido e enviado, substituindo `{nome_cliente}` e `{lista_cameras}`. Se o modelo for excluído, o painel volta à mensagem padrão.

## Instâncias WhatsApp

A aba **Instâncias** permite usar mais de um número no mesmo servidor:

1. Informe um identificador (ex.: `filial_2`) e clique em **Criar instância**.
2. Clique em **Conectar** ou **Novo QR** e leia o QR Code no WhatsApp → **Dispositivos conectados** → **Conectar dispositivo**.
3. Use **Selecionar** para escolher a instância ativa na Central WhatsApp e no envio manual.

Detalhes importantes:

- A instância `default` é criada automaticamente no startup e reaproveita o diretório `auth_info` existente.
- Cada instância não-default guarda suas credenciais em `auth_info/<id>`.
- **Desconectar** pausa a sessão e preserva as credenciais. **Excluir sessão** faz logout e apaga o diretório daquela instância — use somente quando quiser desparear o dispositivo.
- A reconexão automática usa backoff com jitter e para após 8 tentativas; a reconexão manual zera a contagem.
- Cada instância executa seus bots com locks próprios, evitando que a mesma campanha seja enviada duas vezes.
- A conexão por QR usa Baileys/WhatsApp Web, não a API oficial Meta. É uma integração não oficial e pode desconectar ou deixar de funcionar após mudanças no WhatsApp. Não há garantia de estabilidade. Para operação comercial crítica, prefira a API oficial da Meta. Não implementamos evasão de limites ou mecanismos antispam do WhatsApp.

## WhatsApp Cloud API oficial

O adaptador oficial funciona no servidor local ou no deploy Vercel. Para testar sem mexer no número que já está ativo no aplicativo móvel, comece pelo número de teste oferecido no painel Meta:

1. No Meta for Developers, crie/configure um app com o produto WhatsApp e use o **Phone Number ID** e um token de acesso com `whatsapp_business_messaging` e `whatsapp_business_management`. No modo de teste, adicione e confirme o telefone destinatário permitido pela Meta.
2. Crie e envie para aprovação um template de categoria **Utility**, idioma `pt_BR`, chamado `sentry_camera_offline` (ou outro nome definido em `META_WA_TEMPLATE_NAME`). O corpo deve conter exatamente um parâmetro `{{1}}`, por exemplo: `O Sentry identificou estas câmeras offline: {{1}}. Escolha uma opção abaixo para atualizar o status.` Inclua quatro botões de resposta rápida: **Estou verificando**, **Preciso de suporte**, **Já resolvi** e **Não sou responsável**. Templates antigos aprovados com apenas os três primeiros botões continuam funcionando: em `132000` o envio é refeito com o template legado de 3 botões e uma mensagem de texto complementar orienta a responder `4` ou `NÃO SOU RESPONSÁVEL`.
3. Configure as variáveis no `.env` local ou nas variáveis de ambiente do projeto Vercel, sem compartilhar nem versionar os valores:

   ```dotenv
   WHATSAPP_PROVIDER=meta
   META_WA_ACCESS_TOKEN=...
   META_WA_PHONE_NUMBER_ID=...
   META_WA_GRAPH_VERSION=v27.0
   META_WA_TEMPLATE_NAME=sentry_camera_offline
   META_WA_TEMPLATE_LANGUAGE=pt_BR
   META_WA_APP_SECRET=...
   META_WA_VERIFY_TOKEN=...
   META_WA_TENANT_ID=default
   ```

4. Configure o callback HTTPS e mantenha o destino ativo:
   - **Servidor local:** use um túnel HTTPS que encaminhe para a porta local 3000 e cadastre `https://SEU_TUNEL/api/whatsapp/meta/webhook`.
   - **Vercel:** cadastre `https://SEU_DOMINIO_VERCEL/api/whatsapp/meta/webhook` como callback. Para este projeto, o endereço informado é `https://sistema-mensagem-camere-offline.vercel.app/api/whatsapp/meta/webhook`.
   Nos dois casos, use o mesmo `META_WA_VERIFY_TOKEN`, assine o campo `messages` e configure `META_WA_APP_SECRET` para validar a assinatura HMAC. Reinicie o servidor local ou redeploy a Vercel depois de alterar as variáveis.
5. Teste primeiro com o número de teste e um contato autorizado no painel Meta. Não desconecte nem migre o número ativo no aplicativo móvel. A conexão oficial não usa QR. Os bots locais usam o template aprovado; mensagens de texto livres só podem ser enviadas dentro da janela de atendimento permitida pela Meta.

O envio fica como pendente até chegar um status de entrega pelo webhook. Sem URL HTTPS pública, token/verificação configurados e assinatura `messages`, envios podem ser aceitos pela API, mas entregas e respostas não serão sincronizadas com o painel.
`META_WA_TENANT_ID` define o tenant associado às respostas recebidas (use `default` em uma instalação simples). O servidor exige o App Secret e o token de verificação para iniciar esse provider.
Na Vercel, configure também um PostgreSQL remoto: o banco em memória não persiste entre invocações e não é adequado para correlacionar os envios com os webhooks.

## WhatsApp pela Datafy

O provider `datafy` usa a API oficial da Meta através da Datafy. O token `sk_live_` é enviado somente no header `Authorization`; o `phone_number_id` é consultado em `GET https://cloud.datafyapi.com.br/me` se não for configurado explicitamente. O UUID do canal não substitui esse ID e não é necessário para enviar mensagens.

Configure as variáveis como Secrets no ambiente Production da Vercel (e no `.env` local, se aplicável):

```dotenv
WHATSAPP_PROVIDER=datafy
DATAFY_WA_ACCESS_TOKEN=...
DATAFY_WA_WEBHOOK_SECRET=...
DATAFY_WA_TEMPLATE_NAME=sentry_camera_offline
DATAFY_WA_TEMPLATE_LANGUAGE=pt_BR
DATAFY_WA_TENANT_ID=default
```

`DATAFY_WA_WEBHOOK_SECRET` é o segredo `whsec_...` exibido na aba Webhooks do canal Datafy; ele é diferente do token `sk_live_`. Cadastre nessa aba o callback `https://SEU_DOMINIO/api/whatsapp/datafy/webhook` com o evento `messages`. A integração valida a assinatura HMAC da Datafy e os timestamps, e só marca a mensagem como entregue após receber o status correspondente. Mensagens livres dependem da janela de atendimento de 24 horas; fora dela, use um template aprovado. Para bots com botões, configure um template Utility aprovado contendo `{{1}}` e os quatro botões padrão descritos acima; se o template configurado não estiver aprovado (`132001`), o fallback interativo usa botões de resposta até 3 opções e lista interativa (`Escolher opção`) quando houver 4 opções.

O envio aceito pela API não prova entrega. Sem o webhook assinado, os envios permanecem pendentes. Se um token `sk_live_` foi compartilhado fora de um cofre de segredos, revogue/rotacione-o na Datafy antes de adicioná-lo à Vercel; nunca o coloque no código, Git ou chat.

## Central WhatsApp e diagnóstico

- A aba **Central WhatsApp** mostra conversas e mensagens da instância selecionada, com envio manual e atualização em tempo real via Socket.IO no servidor local.
- A aba **Diagnóstico** mostra o estado da API, das instâncias e as últimas tarefas da fila, incluindo erros. Ela existe para investigar falhas com dados reais, não para exibir números fictícios.

## Fila persistente

As tarefas ficam na tabela `jobs` e são processadas por um worker no mesmo processo do servidor:

- Idempotência por `(tenant_id, idempotency_key)`: o mesmo trabalho não é enfileirado duas vezes.
- Concorrência segura com `FOR UPDATE SKIP LOCKED` no Postgres.
- Retry controlado; após esgotar as tentativas, a tarefa fica como `failed` e o erro aparece no diagnóstico.
- Handlers registrados: `send_text`, `send_options`, `run_billing` e `run_maintenance`.
- `GET /api/jobs` consulta o estado da fila; a interface usa essa rota para o diagnóstico.

Sem Postgres, o adaptador serverless usa uma fila em memória apenas para não quebrar a API — ela não sobrevive a reinícios.

## Cadastro e avisos

- Ao cadastrar um responsável, o painel valida o DDD brasileiro (com ou sem DDI `55`) e consulta o WhatsApp, bloqueando números inexistentes. Se a consulta estiver indisponível, o cadastro prossegue com aviso.
- Toda normalização de telefone usa a única regra em `phone-utils.js` (compartilhada pelo painel): aceita JID `@s.whatsapp.net`/`@c.us`, máscara, zero à esquerda e número sem DDI. A chave de comparação `DDD + últimos 8 dígitos` cruza o contato do WhatsApp com o cadastro mesmo quando o 9º dígito não foi informado; o 9º dígito não é inventado no cadastro. No envio pelo servidor Baileys persistente, números legados de 10 dígitos recebem o 9º dígito apenas para a consulta no WhatsApp — se o número não existir, o envio é recusado com 400.
- O envio de avisos usa opções clicáveis para o cliente no WhatsApp: **Estou verificando**, **Preciso de suporte**, **Já resolvi** e **Não sou responsável**. Se o WhatsApp não aceitar as opções interativas, o envio falha explicitamente em vez de registrar como enviado um texto sem botões.
- As respostas dos botões (ou os números digitados) atualizam o status automaticamente. A quarta opção (`4`, `Não sou responsável`, `Número errado`, `Não é comigo`) remove o consentimento, bloqueia o contato, devolve as câmeras ativas para `Pendente` com a observação `Responsável informou que não é responsável`, registra o log `RESPOSTA_RECEBIDA` e envia uma confirmação; câmeras `Resolvido` permanecem intactas.
- A confirmação de entrega vem do receipt do aparelho destinatário (`DELIVERY_ACK`, status `3`), capturado em `messages.update` e no callback bruto `CB:receipt`. O envio interativo usa apenas o nó `<biz>` para renderizar os botões; **não** incluir `<bot biz_bot="1">`, porque mensagens marcadas como bot não geram receipt de entrega e ficariam presas em `unconfirmed`.
- Se o WhatsApp aceitar o relay mas não confirmar a entrega em 12 segundos, o painel registra o envio como não confirmado e não marca a câmera como notificada. A tentativa fica protegida contra duplicação automática por 24 horas.
- O painel e o backend permitem apenas um envio interativo por contato e instância de cada vez.

## Bots e consentimento

- Os bots rodam de segunda a sexta-feira no fuso `America/Cuiaba`, separadamente por tenant e instância. Os horários, o limite de tentativas e o modo automático são configurados em **Config. Bots**.
- Uma janela de horário temporária pode ser configurada por data; ela usa o fuso `America/Cuiaba` e deixa de valer automaticamente após a meia-noite da data informada.
- O cadastro de uma câmera registra o consentimento informado para o responsável, desde que não exista opt-out ou bloqueio anterior.
- Se um responsável pedir para parar, a resposta `PARAR` bloqueia novos envios. Um opt-out ou bloqueio existente não é removido por novos cadastros; só reative o contato após uma nova autorização, em **Config. Bots → Consentimento**.
- Os bots não enviam para contatos sem consentimento, bloqueados ou fora do horário comercial. O log e a data do último aviso na câmera impedem novas tentativas por 24 horas, inclusive quando o log está indisponível; falhas recentes também evitam repetição automática.
- `POST /api/whatsapp/send` sempre recusa contatos bloqueados (`403 CONTACT_BLOCKED`). Envios proativos vinculados a câmeras (`cameraIds`) exigem consentimento (`403 CONSENT_REQUIRED`), assim como `/api/whatsapp/send-options`; respostas manuais no chat sem `cameraIds` continuam permitidas.
- Os botões **Executar cobrança** e **Executar lembrete** pedem confirmação antes de iniciar. Eles podem enviar mensagens reais aos contatos autorizados.

## Regras de negócio e limites

- **Transições de status:** `Pendente` pode ir para `Aguardando resposta`, `Verificando`, `Suporte`, `Aguardando validacao` ou `Resolvido`. Status ativos podem transitar entre si e para `Resolvido`; `Resolvido` só reabre para `Pendente`. Repetir o mesmo status é permitido, e status legado/desconhecido pode migrar para qualquer status válido. Transições inválidas retornam `400 INVALID_TRANSITION` em `PUT /api/cameras/:id`, `PUT /api/cameras/bulk` (valida todas antes de aplicar) e no upsert de `POST /api/cameras`.
- **Validação de entrada:** campos de câmera, log, templates e variáveis têm limites de tamanho e allowlists no servidor; campos desconhecidos são descartados. `POST /api/cameras/bulk` aceita no máximo 5000 IDs.
- **Importação PDF:** exige `pdfBase64` no HTTP (caminho local nunca vem do cliente), valida os magic bytes `%PDF-`, limita o arquivo a 15 MB, o texto extraído a 2 MB e as atribuições a 5000.
- **Importação NOC:** CSV limitado a 12 MB e 20000 linhas; bots/atribuições limitados a 5000 itens e 5000 atribuições; grupos limitados a 1000 com até 2000 IDs cada. O servidor aceita apenas `csv`, `filename` (nome base), `items`, `groups` e `dryRun`; `filePath` é ignorado. Arquivos em `/api/noc/arquivos` têm o nome sanitizado e CSV vazio/inválido retorna `NOC_FILE_ERROR`.
- **Webhooks:** payloads Baileys e Meta/Datafy têm limites de arrays/campos (ex.: 50 câmeras, 50 entries, 200 mensagens), timestamps saneados e emissão Socket.IO restrita à sala `tenant:<tenantId>`.

## Segurança 24h (aba SECURITY)

- A aba **SECURITY** é exclusiva do desenvolvedor (`DEVELOPER_EMAIL`, padrão `admin@multiweysentry.com.br`, com papel `admin`). Outros usuários, inclusive administradores comuns, não veem a aba e recebem `403 FORBIDDEN` nas rotas `/api/security/*`; a tentativa gera alerta `access_denied`.
- O bot de segurança (`lib/security-bot.js`) monitora o sistema continuamente e registra alertas na tabela `security_alerts` (por tenant). Ele detecta força bruta (`5` falhas de login do mesmo IP em 15 min), bloqueio de conta, falha de 2FA, login em conta bloqueada, login após falhas, CSRF bloqueado, excesso de requisições, assinatura inválida de webhook, caminho malicioso (WordPress, `.env`, `.git`, path traversal etc.), sessão inválida e acesso negado.
- Alertas são deduplicados por fingerprint (mesmo tipo/IP/caminho/e-mail) por 5 minutos e enviados em tempo real ao painel pelo evento Socket.IO `security:alert`; a aba também atualiza por polling a cada 15 segundos. O desenvolvedor pode disparar uma varredura manual e marcar alertas como lidos individualmente ou em massa.
- Em processo persistente (`npm start`), o bot executa uma varredura periódica de `auth_events` a cada 60 segundos. Na Vercel (serverless), a varredura roda sob demanda ao abrir a aba `/api/security/status`, com throttle de 15 segundos.
- Canais externos opcionais: `SECURITY_ALERT_WEBHOOK_URL` (POST JSON `{ event: "security.alert", alert }`) e `SECURITY_ALERT_WHATSAPP_TO` (envia o resumo formatado pelo WhatsApp configurado). Ajuste `SECURITY_SCAN_INTERVAL_MS` (mínimo 5000) e `SECURITY_DEDUPE_MS`.
- A implementação é nativa do projeto, sem pacote de terceiros, e os alertas nunca bloqueiam a requisição original.

## Integração n8n

Os JSONs em `workflows/` são fluxos antigos para a API oficial Meta e permanecem inativos. Eles usam credenciais/configuração Cloud API que não fazem parte da conexão por QR. **Não ative esses fluxos junto com os bots locais**, para evitar caminhos de envio concorrentes. Por serem fluxos n8n independentes, eles mantêm seu próprio tratamento de telefone e **não** usam a normalização central deste repositório; se forem reativados, precisam ser adaptados.

## API principal

| Método | Rota | Descrição |
|---|---|---|
| `GET` | `/api/health` | Estado do backend e quantidade de câmeras |
| `GET` | `/api/auth/me` | Usuário autenticado |
| `POST` | `/api/auth/login`, `/api/auth/logout`, `/api/auth/logout-all` | Entrar, sair e encerrar todas as sessões |
| `POST` | `/api/auth/password` | Troca a própria senha (revoga sessões antigas) |
| `POST` | `/api/auth/2fa/setup`, `/2fa/enable`, `/2fa/disable` | Configura, ativa e desativa 2FA TOTP |
| `GET` / `POST` | `/api/auth/users`, `/api/auth/register` | Lista e cria usuários (admin) |
| `PATCH` / `DELETE` | `/api/auth/users/:id` | Altera nome/papel ou exclui usuário (admin) |
| `POST` | `/api/auth/users/:id/password`, `/2fa/reset` | Redefine senha ou desativa 2FA de um usuário (admin) |
| `POST` | `/api/auth/users/:id/initial-password` | Define a senha inicial/padrão e exige troca no primeiro acesso (somente desenvolvedor) |
| `PUT` | `/api/auth/users/:id/permissions` | Define quais abas/funções o usuário vê (`allowedTabs`; somente desenvolvedor) |
| `PUT` | `/api/auth/users/:id/pwa` | Autoriza (`{"allowed":true}`) ou revoga o download do app PWA (somente desenvolvedor) |
| `GET` | `/api/pwa/install` | Confirma autorização de instalação do PWA (`200` ou `403 PWA_NOT_AUTHORIZED`) |
| `GET` | `/manifest.webmanifest`, `/sw.js` | Manifest e service worker do PWA (exigem sessão com PWA autorizado) |
| `GET` | `/api/auth/audit` | Trilha de auditoria do tenant (admin, `?limit=` até 500) |
| `GET` | `/api/cameras` | Lista e filtra câmeras do tenant |
| `POST` / `PUT` / `DELETE` | `/api/cameras` | Cadastro, atualização e remoção |
| `GET` | `/api/instances` | Instâncias WhatsApp do tenant |
| `POST` | `/api/instances` | Cria uma instância |
| `POST` | `/api/instances/:id/connect`, `/disconnect`, `/qr` | Controla uma instância |
| `DELETE` | `/api/instances/:id` | Remove a instância e apaga a sessão pareada |
| `GET` | `/api/whatsapp/status` | Estado das instâncias |
| `POST` | `/api/whatsapp/connect`, `/api/whatsapp/disconnect`, `/api/whatsapp/qr` | Controla a instância ativa |
| `POST` | `/api/whatsapp/send`, `/api/whatsapp/send-options` | Envio manual |
| `GET` | `/api/whatsapp/check/:phone` | Verifica se o número existe no WhatsApp |
| `GET` | `/api/whatsapp/conversations`, `/api/whatsapp/messages/:jid` | Central de conversas |
| `GET` | `/api/jobs` | Consulta da fila persistente |
| `POST` | `/api/consent` | Registra ou remove autorização de mensagens |
| `POST` | `/api/bots/billing/run`, `/api/bots/maintenance/run` | Execução manual dos bots |
| `GET` | `/api/security/status` | Estado do bot de segurança e contagem de alertas (somente desenvolvedor) |
| `GET` | `/api/security/alerts` | Lista alertas de segurança (`?limit=` até 500, `?status=open|acked|all`) |
| `POST` | `/api/security/scan` | Executa uma varredura manual de `auth_events` |
| `POST` | `/api/security/alerts/:id/ack`, `/api/security/alerts/ack-all` | Marca alerta(s) como lido(s) |

## WhatsApp persistente (`wa-server/`)

Para receber confirmação real de entrega, suba o servidor separado em `wa-server/` (VPS/Railway/Render/Fly/Docker). Ele usa Baileys 7.0.0-rc14 fixado, sessão em `SESSION_DIR`, fila com intervalo 3–8 s e webhook HMAC para o painel. O guia completo está em [`wa-server/README.md`](wa-server/README.md).

Resumo:

```bash
cp wa-server/.env.example wa-server/.env   # preencha API_KEY e WEBHOOK_SECRET
docker build -f wa-server/Dockerfile -t multiwey-wa-server .
docker run -d --restart unless-stopped --env-file wa-server/.env \
  -p 3001:3001 -v wa-session:/app/session multiwey-wa-server
```

No painel (Vercel ou servidor local), defina `WA_SERVER_URL`, `WA_API_KEY` e o **mesmo** `WEBHOOK_SECRET`. O QR é exibido no terminal e em `GET /qr` do servidor (protegido por `x-api-key`).

## Deploy na Vercel

O projeto possui um adaptador serverless em `api/index.js` e o `vercel.json` com rewrite de todas as rotas para ele. Configure o projeto da Vercel com **Framework Preset: Other**, **Build Command** e **Output Directory** vazios.

Defina estas variáveis de ambiente no projeto da Vercel (o `.env` local não é enviado ao GitHub):

- `PG_HOST`, `PG_PORT`, `PG_USER`, `PG_PASSWORD`, `PG_DATABASE` — o PostgreSQL precisa estar acessível pela rede; `127.0.0.1` não funciona na Vercel.
- Não defina `API_KEY` neste deploy: o painel não envia o cabeçalho `x-api-key` e todas as chamadas retornariam 401. Para exigir login no painel publicado, defina `ADMIN_EMAIL` e `ADMIN_PASSWORD` (e opcionalmente `ADMIN_TENANT`): o administrador é criado no primeiro acesso e o login por e-mail/senha, 2FA e a aba **Usuários** passam a valer também na Vercel. Sem essas variáveis, o painel fica aberto — proteja com a **Password Protection** da Vercel ou restrição de IP.
- Para escolher a API oficial no deploy: `WHATSAPP_PROVIDER=meta`, `META_WA_ACCESS_TOKEN`, `META_WA_PHONE_NUMBER_ID`, `META_WA_GRAPH_VERSION` (`v27.0`), `META_WA_TEMPLATE_NAME`, `META_WA_TEMPLATE_LANGUAGE`, `META_WA_APP_SECRET`, `META_WA_VERIFY_TOKEN` e, se necessário, `META_WA_TENANT_ID`. O callback é `https://SEU_DOMINIO/api/whatsapp/meta/webhook`; assine `messages` no webhook do app Meta. Se definir `META_WA_TIMEOUT_MS`, use no máximo 7000 ms na Vercel.
- Para usar a API oficial pela Datafy: `WHATSAPP_PROVIDER=datafy`, `DATAFY_WA_ACCESS_TOKEN`, `DATAFY_WA_WEBHOOK_SECRET`, `DATAFY_WA_TEMPLATE_NAME` e `DATAFY_WA_TEMPLATE_LANGUAGE`. O callback é `https://SEU_DOMINIO/api/whatsapp/datafy/webhook`, inscrito em `messages`. O `phone_number_id` é resolvido por `/me` ou pode ser definido em `DATAFY_WA_PHONE_NUMBER_ID`. Em Production, mantenha o timeout `DATAFY_WA_TIMEOUT_MS` em até 7000 ms.
- **Recomendado:** `WA_SERVER_URL`, `WA_API_KEY` e `WEBHOOK_SECRET` para usar o servidor Baileys persistente em `wa-server/`. O módulo `lib/whatsapp.js` mantém as credenciais apenas no servidor e o painel passa a mostrar status real de entrega. Opcionalmente `WA_CONFIRM_TIMEOUT_MINUTES` (padrão 15).
- Ponte legada: `WHATSAPP_BRIDGE_URL` e opcionalmente `WHATSAPP_BRIDGE_KEY` (usada somente se `WA_SERVER_URL`/`WA_API_KEY` não estiverem definidos).
- **Bot SECURITY (opcional):** `SECURITY_ALERT_WEBHOOK_URL`, `SECURITY_ALERT_WHATSAPP_TO`, `SECURITY_SCAN_INTERVAL_MS` e `SECURITY_DEDUPE_MS`. O desenvolvedor é definido por `DEVELOPER_EMAIL` (padrão `admin@multiweysentry.com.br`).

O painel publicado na Vercel **não mantém sessão WhatsApp por QR**. Com `WHATSAPP_PROVIDER=meta`, o envio usa templates aprovados e os status de entrega e respostas chegam por `POST /api/whatsapp/meta/webhook`. Com `WHATSAPP_PROVIDER=datafy`, a API Datafy aceita o envio e os status de entrega/respostas chegam por `POST /api/whatsapp/datafy/webhook`. Com `WA_SERVER_URL` configurado, o indicador da aba **Offline** consulta `/status` do servidor persistente e cada alerta exibe `na fila → enviada → entregue → lida` (ou `falhou` / `sem confirmação`) conforme os eventos assinados recebidos em `POST /api/whatsapp/webhook`. Sem webhook, o envio aceito não equivale a uma entrega. O botão **Conectar** da Central WhatsApp retorna `503` por design.

O adaptador Meta devolve `deliveryStatus: "pendente"` quando a Cloud API aceita a mensagem e retorna um id. O status só avança com o webhook de entrega; `unconfirmed` fica reservado ao timeout do receipt no Baileys local. A Vercel permite envio manual e recebimento do webhook, mas não executa os bots locais nem mantém workers em segundo plano.

**Sem Postgres remoto configurado**, o adaptador usa `db-memory.js`: o painel e as APIs respondem normalmente, mas os dados **não persistem** entre invocações/instâncias. O `/api/health` indica `"storage":"memory"`. Para persistência, configure as variáveis acima com um banco alcançável pela Vercel.

### Limitações do serverless

A Vercel executa funções sob demanda, sem processo persistente e com sistema de arquivos somente leitura. Por isso, estes recursos ficam limitados:

- Conexão/desconexão pelo WhatsApp Baileys (a integração oficial Meta ou uma ponte HTTPS pode fornecer envio serverless);
- Execução manual dos bots (depende da conexão WhatsApp);
- Processamento da fila persistente (depende de um worker com processo contínuo);
- Atualizações em tempo real via Socket.IO (WebSocket não é suportado nas funções; o painel continua funcionando via requisições HTTP, mas sem push automático).

Para usar o sistema completo — WhatsApp, bots, fila e atualizações em tempo real — execute `npm start` em um servidor com processo persistente (VPS, Railway, Render, Fly.io etc.), mantendo `HOST=127.0.0.1` atrás de um proxy reverso.

## Verificação

Execute `npm test` para rodar os testes automatizados. Eles usam apenas bancos e sessões falsos em memória, sem contas reais e sem envio de mensagens para terceiros. A suíte inclui `hardening.test.js`, com cobertura de CSP/hashes/nonce, CSRF, rate limiting, auditoria, transições de status, allowlists/limites, consentimento/blocklist, importações PDF/NOC e webhooks Baileys/Meta, além de `lib/security-bot.test.js`, que cobre o bot SECURITY, seus detectores, persistência, deduplicação, rotas exclusivas do desenvolvedor e hooks de autenticação/rede, e `pwa.test.js`, que cobre manifest, service worker, ícones, autorização/revogação do desenvolvedor, gate `403`/`200` e a interface do app PWA.
