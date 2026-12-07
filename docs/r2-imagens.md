# Capas no Cloudflare R2

As capas a lápis novas são enviadas ao bucket R2 e publicadas em `https://img.noticiaes.com.br/lapis/<slug>.jpg`.
O acervo antigo em `imagens/lapis/` é migrado aos poucos pelo workflow **Migrar capas antigas para o Cloudflare R2**.

Sem os secrets do R2, todos os scripts continuam gravando em `imagens/lapis/`, como antes.

## Peças

| Arquivo | Papel |
|---|---|
| `scripts/upload-r2.mjs` | Cliente R2 (SigV4 com `node:crypto`), `publicarCapaLapis()`, `ehCapaPropria()` |
| `scripts/migrar-imagens-antigas-r2.mjs` | Migração em lotes, com confirmação pública antes de trocar referências |
| `scripts/validar-imagens-r2.mjs` | Trava antes do commit: bloqueia link de capa quebrado ou remoção insegura |
| `migracao-r2-status.json` | Progresso da migração (uma linha por capa) |
| `.github/workflows/migrar-imagens-r2.yml` | Roda a migração de hora em hora (minuto 37) |

## Configuração (uma vez)

1. **DNS na Cloudflare.** Adicionar `noticiaes.com.br` na Cloudflare (plano Free) e trocar os servidores DNS no Registro.br.
   Recriar os registros do GitHub Pages: `A` para `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153` e `CNAME www` para `assumcaonerd.github.io`.
   Deixar em "DNS only" (nuvem cinza) até o GitHub confirmar o HTTPS do domínio; depois ligar o proxy (nuvem laranja) e usar SSL/TLS **Full**.
2. **Bucket.** R2 > Create bucket (ex.: `noticiaes-imagens`). Em Settings > Custom Domains, conectar `img.noticiaes.com.br`.
3. **Token.** R2 > Manage API Tokens > Create API token, permissão **Object Read & Write**, restrito ao bucket. Guardar Access Key ID, Secret Access Key e o Account ID.
4. **Secrets no GitHub** (Settings > Secrets and variables > Actions), ou no terminal:
   ```
   gh secret set R2_ACCOUNT_ID -R assumcaonerd/noticia-es
   gh secret set R2_ACCESS_KEY_ID -R assumcaonerd/noticia-es
   gh secret set R2_SECRET_ACCESS_KEY -R assumcaonerd/noticia-es
   gh secret set R2_BUCKET_NAME -R assumcaonerd/noticia-es
   gh secret set R2_PUBLIC_URL -R assumcaonerd/noticia-es --body "https://img.noticiaes.com.br"
   ```
5. **Redirecionamento 301** (é o que garante zero 404 para links antigos). Rules > Redirect Rules > Create rule:
   - Tipo: wildcard pattern. Request URL: `https://noticiaes.com.br/imagens/lapis/*`
   - Target URL: `https://img.noticiaes.com.br/lapis/${1}`, status **301**, preservar query string.

   Enquanto essa regra não estiver ativa, a migração troca as referências, mas **não apaga** nenhum arquivo do repositório.

## Ordem segura de ativação

1. Rodar o workflow de migração manualmente com `dry_run` marcado: confere o acesso ao bucket e lista o que seria feito.
2. Rodar com `apenas` = uma capa de matéria recente (ex.: `slug.jpg`) e conferir o card no WhatsApp e em https://developers.facebook.com/tools/debug/.
3. Depois disso, a execução de hora em hora migra 300 capas por vez (cerca de 57 horas para o acervo de ~17 mil).
4. Cada capa só sai do repositório 14 dias depois de confirmada no R2, reconfirmada na hora e com o 301 ativo.

## Garantias

- Uma referência só é trocada depois que a URL pública do R2 responde 200, `image/*` e com o mesmo tamanho do arquivo local.
- `validar-imagens-r2.mjs` roda antes do commit em todos os workflows que gravam capas ou páginas e bloqueia (código 8) qualquer link novo para capa inexistente.
- Se o R2 falhar na hora de publicar uma matéria, a capa fica em `imagens/lapis/` e a matéria sai normalmente.

## Limites

- O R2 Free inclui 10 GB, 1 milhão de escritas e 10 milhões de leituras por mês. O acervo atual tem cerca de 3,1 GB.
- A migração impede o repositório de crescer, mas não reduz o histórico do Git (cerca de 8,8 GiB). Isso só muda reescrevendo o histórico.
