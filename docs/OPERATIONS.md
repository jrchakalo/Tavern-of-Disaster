# Fase 6 — Operação e beta simulado

> Status: **beta em produção** (2026-11-16). App: https://tavernofdisaster.vercel.app
> API: https://tavern-of-disaster-api.onrender.com. Branch: `restore/phase-6-beta-ops`.
> Objetivo: operar o beta 100% grátis com saúde observável, deploy reproduzível,
> backup, CI e um playtest simulado que substitui a mesa real.

## 1. Decisões

| Tema | Decisão |
|---|---|
| Frontend | Vercel Hobby (build Vite, rewrite SPA) |
| Backend | Render free web service + keep-alive; Docker também funciona |
| Banco | MongoDB Atlas M0 (512 MB) com TTL de rolagens/chat |
| Storage | Supabase free (1 GB) ou `local` para Docker/VPS |
| TURN | Metered Open Relay free (20 GB/mês), env estático no beta |
| CI | GitHub Actions: backend, frontend, E2E (fake media) e caos |
| Release | `v1.0.0-beta` **somente após** deploy externo + smoke online |

O deploy externo real depende de contas/credenciais do usuário. Tudo abaixo pode
ser preparado e testado localmente antes disso. O passo a passo de cada conta
(com o que colocar em `.env.deploy`) está em `docs/DEPLOY_ACCOUNTS.md`.

## 2. Health e observabilidade

- `GET /health` → `200 {status:'ok', uptimeSeconds, version}`; não toca o banco.
- `GET /ready` → `200` só quando o Mongo responde a `ping`; `503` caso contrário.
- `GET /metrics` → JSON de métricas; em produção exige
  `Authorization: Bearer $METRICS_TOKEN` ou `?token=`. Sem token configurado,
  responde `404` em produção e fica aberto em desenvolvimento/teste.
- Logs JSON (pino) com `LOG_LEVEL`; nunca logar SDP/ICE, JWT, senhas, credenciais
  TURN ou tokens de display.
- Shutdown gracioso: `SIGTERM`/`SIGINT` fecha HTTP/Socket.IO/Mongoose.
- Docker: healthcheck em `/health`.
- Render: health check em `/health`; keep-alive externo a cada 10 min.

## 3. Variáveis de ambiente

### Backend (mínimo)

```text
NODE_ENV=production
PORT=3001
MONGO_URI=<Atlas M0>
JWT_SECRET=<segredo forte>
CORS_ORIGIN=https://<app>.vercel.app
PUBLIC_APP_URL=https://<app>.vercel.app
STORAGE_DRIVER=supabase
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
SUPABASE_BUCKET=...
ASSET_BASE_URL=            # vazio = /uploads no proxy; bucket = URL pública
TABLE_STORAGE_QUOTA_BYTES=209715200
LOG_LEVEL=info
METRICS_TOKEN=<segredo>
STUN_URLS=stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302
TURN_URLS=turn:<host>:443?transport=tcp,turn:<host>:443?transport=udp
TURN_USERNAME=...
TURN_CREDENTIAL=...
MEDIA_MAX_PEERS=8
```

### Frontend (Vercel)

```text
# Produção na Vercel: origem absoluta do backend Render.
# Sem isso, /api, /socket.io e /uploads cairiam na Vercel e retornariam index.html.
VITE_API_URL=https://<servico>.onrender.com
VITE_PROXY_TARGET=         # usado só no Vite dev (mesma origem)
```

Em Docker/Nginx a mesma origem funciona e `VITE_API_URL` pode ficar vazio.

### Docker local

`docker compose up --build` sobe Mongo + backend + frontend em `:8080`, com
storage local persistido em volume. Para expor à internet, usar Cloudflare
Tunnel ou um VPS; Render não hospeda TURN/coturn.

## 4. Deploy passo a passo (quando houver contas)

1. **Atlas M0**: criar cluster, usuário de aplicação, liberar `0.0.0.0/0` (beta)
   e copiar a URI `mongodb+srv://.../tavern_of_disaster`.
2. **Supabase**: criar projeto, bucket público `tavern-assets`, copiar URL,
   service role key e bucket. Definir `ASSET_BASE_URL` com a URL pública do
   bucket ou deixar vazio se usar o proxy do backend.
3. **Render**: criar Web Service a partir do `render.yaml`, definir os secrets
   do backend, health check `/health`, região mais próxima. O free tier dorme;
   configurar keep-alive externo (cron-job.org/UptimeRobot) em `/health`.
4. **Vercel**: importar o repositório, root `frontend`, build `npm run build`,
   output `dist`; definir **`VITE_API_URL=https://<servico>.onrender.com`** no
   build (o `vercel.json` é só SPA fallback; não há proxy de `/api`/`/socket.io`
   na Vercel). Configurar `CORS_ORIGIN`/`PUBLIC_APP_URL` no Render com a origem
   da Vercel. HTTPS é obrigatório para mídia.
5. **TURN**: criar conta Metered Open Relay, copiar URL/username/credential para
   o Render. Sem TURN o app funciona em LAN/STUN e avisa o usuário.
6. **Smoke online**: abrir mesa, TV, 2 celulares, chamada de áudio, chat,
   upload de mapa e reconexão. Só então criar `v1.0.0-beta`.

## 5. Backup e restauração (Atlas M0)

- Backup manual diário/semanal com `mongodump` (MongoDB Database Tools):
  `scripts/backup-mongo.sh` lê `MONGO_URI` e grava um arquivo `.gz`.
- Guardar fora do repositório (drive pessoal/S3 free). Nunca commitar dump.
- Restauração: `mongorestore --gzip --archive=<arquivo>` com o cluster vazio.
- Testar restauração em um cluster descartável antes do beta.
- TTLs: `Roll` 7 dias e `ChatMessage` 7 dias reduzem o tamanho do M0.

## 6. CI

`.github/workflows/ci.yml` roda backend (test/build), frontend
(test/type-check/build) e E2E com Playwright/Chromium e fake media. O job de
caos roda `node chaos/run.mjs`. Nenhum segredo é necessário para CI; Atlas,
Supabase e TURN ficam só no deploy.

## 7. Playtest simulado

O harness de release roda, sem pessoas:

```bash
cd tests/e2e
E2E_CHANNEL=chrome npx playwright test --workers=1
node chaos/run.mjs
```

Cenários cobertos pelas specs existentes:

- presencial: DM + 5 celulares + TV, QR, turnos, reconexão, loop de 60 min;
- fichas/dados D&D, OP2 e OPSH;
- mídia/cenas: upload mobile, quota, overlays persistidos, troca de cena;
- online: DM + jogadores remotos com fake mic/câmera, mute/deafen, vídeo, tela,
  chat, kick, reconexão e loop acelerado;
- caos headless de 6 clientes.

Critérios de release: suíte completa verde, caos 14/14, zero erro de console
não tratado, convergência de revisão/hash, reconexão <2 s e nenhum segredo em
log. O relatório final fica em `docs/qa/PHASE6-BETA-REPORT.md`.

## 8. Runbook rápido

| Sintoma | Ação |
|---|---|
| `/ready` 503 | verificar Atlas/IP allowlist/MONGO_URI |
| backend dormiu | abrir `/health`, keep-alive, avisar mesa |
| upload 413 | quota da mesa/limite por arquivo; limpar assets órfãos |
| chamada sem áudio | conferir HTTPS, permissões, TURN; ICE restart/rejoin |
| métricas 404 | `METRICS_TOKEN` ausente em produção (proposital) |
| roll/chat sumindo | TTL de 7 dias é esperado |
| estado divergente | `requestResync`; caos/E2E antes de release |

## 9. Critérios de aceite

- [x] `/health`, `/ready` e `/metrics` protegido funcionando; Docker healthcheck.
- [x] `render.yaml`, keep-alive e docs de deploy/Vercel/Atlas/Supabase/TURN.
- [x] Backup/restore documentado e script testável.
- [x] CI com backend, frontend, E2E fake media e caos.
- [x] Playtest simulado completo verde + relatório com evidências.
- [x] Nenhum segredo/credencial em log ou no repositório.
- [x] `v1.0.0-beta` criado após smoke externo (online 10/10 + mídia 8/8).
      Push das tags ainda depende da rede/GitHub (ver relatório de produção).

## 10. Ciclo de conta (senha e exclusão)

Rotas autenticadas (`Authorization: Bearer <jwt>`):

### `PUT /api/users/me/password`

Corpo: `{ "currentPassword": "...", "newPassword": "..." }`.

- `200 { message: "Senha alterada." }` — hash refeito com bcrypt.
- `400 { message: "Senha atual incorreta." }` — senha atual não confere.
- `400` de validação — nova senha com menos de 8 caracteres; `"A nova senha não
  pode ser igual à atual."` quando repete a atual.
- O servidor nunca loga senha nem hash; só o `userId`.

### `DELETE /api/users/me`

Corpo: `{ "password": "...", "confirmUsername": "<username exato>" }`.

- `200 { message: "Conta excluída." }`.
- `400 { message: "Senha incorreta." }` ou
  `{ message: "O nome de usuário não confere." }`; nesses casos nada é apagado.
- Cascata: mesas em que o usuário é Mestre são removidas com cenas, tokens,
  overlays, fichas, chat, rolagens e assets; nas mesas em que é jogador, a
  participação sai e os tokens dele passam para o Mestre; fichas, templates,
  assets e conteúdo autoral do usuário são apagados por último, junto com o
  documento `User`.

### Limitações conhecidas

- **Não há reset de senha por e-mail.** A troca exige a senha atual e sessão
  válida; não existe fluxo de “esqueci minha senha” nesta versão.
- **JWT não é revogado.** O backend não mantém lista de tokens; após trocar a
  senha, o frontend limpa a sessão local e pede login novo, mas tokens antigos
  continuam válidos até expirar (`JWT_EXPIRES_IN`, padrão 6h). Excluir a conta
  invalida o login, porque o documento `User` deixa de existir.
- O e-mail é somente leitura no Perfil nesta versão.
