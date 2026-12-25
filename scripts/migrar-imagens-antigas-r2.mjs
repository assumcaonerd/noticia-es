#!/usr/bin/env node
/**
 * Migração gradual do acervo /imagens/lapis/ para o Cloudflare R2, sem 404.
 *
 * A cada execução, nesta ordem:
 *  1. Envia um lote de capas ainda não migradas para lapis/<arquivo> no R2.
 *  2. Confirma cada uma pela URL pública (HTTP 200, image/*, mesmo tamanho).
 *     Capa que não confirma fica fora do lote e nenhuma referência dela muda.
 *  3. Troca as referências SÓ das capas confirmadas (dados, shards e páginas m/).
 *  4. Remove do repositório apenas capas confirmadas há mais de N dias (padrão 14),
 *     reconfirmadas agora, sem nenhuma referência local restante e somente se o
 *     redirecionamento 301 de noticiaes.com.br/imagens/lapis/* para o R2 estiver ativo.
 *
 * Progresso em migracao-r2-status.json (uma linha por arquivo, para diffs pequenos).
 *
 * Opções:
 *   --lote N            capas enviadas por execução (padrão 300)
 *   --apenas ARQUIVO    migra só esta capa (teste do card no WhatsApp)
 *   --dry-run           só relata, não envia nem altera nada
 *   --sem-remover       não apaga arquivos locais nesta execução
 *   --carencia-dias N   dias entre a confirmação e a remoção local (padrão 14)
 *   --max-remocoes N    limite de remoções por execução (padrão 500)
 *   --concorrencia N    envios simultâneos (padrão 6)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  PREFIXO_LAPIS, confirmarPublico, configR2, enviarParaR2, urlPublica, urlPublicaBase
} from './upload-r2.mjs';

const RAIZ = process.cwd();
const DIR_LAPIS = path.join(RAIZ, 'imagens', 'lapis');
const ARQUIVO_STATUS = path.join(RAIZ, 'migracao-r2-status.json');
const SITE_SONDA = String(process.env.R2_SONDA_SITE || 'https://noticiaes.com.br').replace(/\/+$/, '');
const EXT_IMAGEM = /\.(?:jpe?g|png)$/i;
const EXT_TEXTO = new Set(['.js', '.json', '.html', '.htm', '.xml', '.txt']);
// Pastas que não guardam referências de matéria (ou que guardam os próprios padrões, como scripts/).
const PASTAS_IGNORADAS = new Set(['.git', '.github', 'node_modules', 'imagens', 'images', 'assets', 'slides', 'gimg', 'scripts', 'quarentena']);
const LIMITE_ARQUIVO_TEXTO = 60 * 1024 * 1024;
const DIA = 24 * 60 * 60 * 1000;

// Referência ao acervo antigo: absoluta (http/https, com ou sem www) ou relativa (imagens/, /imagens/, ../imagens/).
// O lookbehind impede casar caminhos de outros domínios (ex.: outro.com/imagens/lapis/...).
const RE_REF_LOCAL = /(?:https?:\/\/(?:www\.)?noticiaes\.com\.br\/|(?<![\w.\/-])(?:\.\.\/|\.\/|\/)?)imagens\/lapis\/([A-Za-z0-9._-]+\.(?:jpe?g|png))/g;

function argumentos(argv) {
  const o = { lote: 300, apenas: '', dryRun: false, semRemover: false, carenciaDias: 14, maxRemocoes: 20000, concorrencia: 6 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const proximo = () => argv[++i];
    if (a === '--lote') o.lote = Math.max(0, Number(proximo()) || 0);
    else if (a === '--apenas') o.apenas = path.basename(String(proximo() || ''));
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--sem-remover') o.semRemover = true;
    else if (a === '--carencia-dias') o.carenciaDias = Math.max(0, Number(proximo()) || 0);
    else if (a === '--max-remocoes') o.maxRemocoes = Math.max(0, Number(proximo()) || 0);
    else if (a === '--concorrencia') o.concorrencia = Math.max(1, Number(proximo()) || 1);
    else throw new Error(`opção desconhecida: ${a}`);
  }
  return o;
}

async function carregarStatus() {
  try {
    const s = JSON.parse(await fs.readFile(ARQUIVO_STATUS, 'utf8'));
    if (s && typeof s.arquivos === 'object') return s;
  } catch (erro) {
    if (erro.code !== 'ENOENT') throw new Error(`migracao-r2-status.json ilegível: ${erro.message}`);
  }
  return { versao: 1, atualizadoEm: null, arquivos: {} };
}

/** Uma linha por capa: cada execução gera um diff pequeno e legível. */
function serializarStatus(status) {
  const nomes = Object.keys(status.arquivos).sort();
  const linhas = nomes.map(n => `    ${JSON.stringify(n)}: ${JSON.stringify(status.arquivos[n])}`);
  return `{\n  \"versao\": 1,\n  \"atualizadoEm\": ${JSON.stringify(status.atualizadoEm)},\n  \"resumo\": ${JSON.stringify(status.resumo || {})},\n  \"arquivos\": {\n${linhas.join(',\n')}\n  }\n}\n`;
}

async function listarCapasLocais() {
  try {
    const nomes = await fs.readdir(DIR_LAPIS);
    const lista = [];
    for (const nome of nomes.filter(n => EXT_IMAGEM.test(n)).sort()) {
      const st = await fs.stat(path.join(DIR_LAPIS, nome));
      if (st.isFile() && st.size > 0) lista.push({ nome, tamanho: st.size });
    }
    return lista;
  } catch (erro) {
    if (erro.code === 'ENOENT') return [];
    throw erro;
  }
}

async function emParalelo(itens, limite, tarefa) {
  let i = 0;
  const trabalhadores = Array.from({ length: Math.min(limite, itens.length) }, async () => {
    while (i < itens.length) {
      const atual = itens[i++];
      await tarefa(atual);
    }
  });
  await Promise.all(trabalhadores);
}

async function* arquivosDeTexto(dir) {
  for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.tmp-')) continue;
    const completo = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (dir === RAIZ && PASTAS_IGNORADAS.has(ent.name)) continue;
      yield* arquivosDeTexto(completo);
    } else if (ent.isFile() && EXT_TEXTO.has(path.extname(ent.name).toLowerCase()) && completo !== ARQUIVO_STATUS) {
      yield completo;
    }
  }
}

/**
 * Troca referências locais pelas do R2, apenas para nomes em `confirmados`.
 * Devolve contadores e o conjunto de capas que continuam referenciadas localmente.
 */
async function trocarReferencias(confirmados, { dryRun }) {
  const restantes = new Set();
  let arquivosAlterados = 0;
  let trocas = 0;
  for await (const arquivo of arquivosDeTexto(RAIZ)) {
    const st = await fs.stat(arquivo);
    if (st.size > LIMITE_ARQUIVO_TEXTO) continue;
    const texto = await fs.readFile(arquivo, 'utf8');
    if (!texto.includes('imagens/lapis/')) continue;
    let n = 0;
    const novo = texto.replace(RE_REF_LOCAL, (trecho, nome) => {
      if (!confirmados.has(nome)) { restantes.add(nome); return trecho; }
      n++;
      return urlPublica(`${PREFIXO_LAPIS}${nome}`);
    });
    if (n) {
      trocas += n;
      arquivosAlterados++;
      if (!dryRun) await fs.writeFile(arquivo, novo, 'utf8');
    }
  }
  return { arquivosAlterados, trocas, restantes };
}

/**
 * O redirecionamento (regra da Cloudflare) cobre quem ainda tem a URL antiga:
 * WhatsApp, Google Imagens e compartilhamentos antigos. Sem ele, nada é apagado.
 */
async function redirecionamentoAtivo() {
  const sonda = `${SITE_SONDA}/imagens/lapis/__sonda-migracao-r2.jpg`;
  try {
    const res = await fetch(sonda, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(15000) });
    const destino = String(res.headers.get('location') || '');
    const ok = [301, 302, 307, 308].includes(res.status) && destino.startsWith(`${urlPublicaBase()}/lapis/`);
    return { ok, detalhe: `HTTP ${res.status}${destino ? ` -> ${destino}` : ''}` };
  } catch (erro) {
    return { ok: false, detalhe: erro.message };
  }
}

async function md5(arquivo) {
  return crypto.createHash('md5').update(await fs.readFile(arquivo)).digest('hex');
}

// ---------------------------------------------------------------------------

const opc = argumentos(process.argv);
const cfg = configR2();
if (!cfg && !opc.dryRun) {
  console.log('[migrar-r2] R2 não configurado (faltam secrets R2_*); nada a fazer.');
  process.exit(0);
}

const agora = new Date();
const status = await carregarStatus();
const locais = await listarCapasLocais();
const resumo = { enviadas: 0, confirmadas: 0, falhas: 0, trocas: 0, arquivosAlterados: 0, removidas: 0, pendentes: 0, redirecionamento: 'não verificado' };

// 0. Capa marcada como removida, mas presente de novo (ex.: o workflow refez a rodada a partir
//    da main depois de um conflito). Se é o mesmo arquivo enviado, a remoção só não ficou gravada.
for (const { nome, tamanho } of locais) {
  const e = status.arquivos[nome];
  if (e?.removidoEm && e.tamanho === tamanho && e.md5 && (await md5(path.join(DIR_LAPIS, nome))) === e.md5) {
    delete e.removidoEm;
  }
}

// 1. Pendentes: nunca enviadas, ou alteradas localmente desde o envio (capa redesenhada),
//    ou recriadas com outro conteúdo depois de removidas (mesmo slug publicado de novo sem R2).
const pendentes = locais.filter(({ nome, tamanho }) => {
  if (opc.apenas && nome !== opc.apenas) return false;
  const e = status.arquivos[nome];
  return !e || !e.confirmadoEm || e.tamanho !== tamanho || e.removidoEm;
});
resumo.pendentes = pendentes.length;
const lote = pendentes.slice(0, opc.apenas ? 1 : opc.lote);
console.log(`[migrar-r2] ${locais.length} capa(s) locais; ${pendentes.length} pendente(s); lote desta execução: ${lote.length}${opc.dryRun ? ' (dry-run)' : ''}`);
if (opc.apenas && !lote.length) console.warn(`[migrar-r2] --apenas ${opc.apenas}: arquivo não encontrado ou já migrado`);

// 2. Envio e confirmação pública.
if (!opc.dryRun) {
  await emParalelo(lote, opc.concorrencia, async ({ nome, tamanho }) => {
    const local = path.join(DIR_LAPIS, nome);
    try {
      const envio = await enviarParaR2(local, `${PREFIXO_LAPIS}${nome}`);
      resumo.enviadas++;
      const conf = await confirmarPublico(envio.url, tamanho);
      if (!conf.ok) {
        resumo.falhas++;
        console.warn(`[migrar-r2] ${nome}: não confirmou publicamente (${conf.motivo}); referências mantidas`);
        return;
      }
      status.arquivos[nome] = { tamanho, md5: envio.md5, confirmadoEm: new Date().toISOString() };
      resumo.confirmadas++;
    } catch (erro) {
      resumo.falhas++;
      console.warn(`[migrar-r2] ${nome}: ${erro.message}`);
    }
  });
}

// 3. Troca de referências, só para capas confirmadas e ainda válidas (tamanho local igual ou já removidas).
const tamanhoLocal = new Map(locais.map(l => [l.nome, l.tamanho]));
const confirmados = new Set(Object.entries(status.arquivos)
  .filter(([nome, e]) => e.confirmadoEm && (!tamanhoLocal.has(nome) || tamanhoLocal.get(nome) === e.tamanho) && !(e.removidoEm && tamanhoLocal.has(nome)))
  .map(([nome]) => nome));
const troca = await trocarReferencias(confirmados, { dryRun: opc.dryRun });
resumo.trocas = troca.trocas;
resumo.arquivosAlterados = troca.arquivosAlterados;
console.log(`[migrar-r2] referências trocadas: ${troca.trocas} em ${troca.arquivosAlterados} arquivo(s); capas ainda referenciadas localmente: ${troca.restantes.size}`);

// 4. Remoção local, com todas as travas.
if (!opc.dryRun && !opc.semRemover && opc.maxRemocoes > 0) {
  const limite = agora.getTime() - opc.carenciaDias * DIA;
  const candidatas = locais.filter(({ nome, tamanho }) => {
    const e = status.arquivos[nome];
    return e && e.confirmadoEm && !e.removidoEm && e.tamanho === tamanho
      && Date.parse(e.confirmadoEm) <= limite && !troca.restantes.has(nome);
  }).slice(0, opc.maxRemocoes);

  if (candidatas.length) {
    const redir = await redirecionamentoAtivo();
    resumo.redirecionamento = redir.ok ? 'ativo' : `inativo (${redir.detalhe})`;
    if (!redir.ok) {
      console.log(`[migrar-r2] ${candidatas.length} capa(s) prontas para remover, mas o redirecionamento 301 de /imagens/lapis/ não está ativo (${redir.detalhe}). Nada removido.`);
    } else {
      await emParalelo(candidatas, opc.concorrencia, async ({ nome, tamanho }) => {
        const local = path.join(DIR_LAPIS, nome);
        const e = status.arquivos[nome];
        // Reconfirma: a cópia pública ainda existe e o arquivo local é o mesmo que foi enviado.
        const conf = await confirmarPublico(urlPublica(`${PREFIXO_LAPIS}${nome}`), tamanho);
        if (!conf.ok) { console.warn(`[migrar-r2] ${nome}: não removida (${conf.motivo})`); return; }
        if (e.md5 && (await md5(local)) !== e.md5) { console.warn(`[migrar-r2] ${nome}: não removida (conteúdo local mudou)`); return; }
        await fs.rm(local);
        e.removidoEm = new Date().toISOString();
        resumo.removidas++;
      });
    }
  }
}

if (!opc.dryRun) {
  status.atualizadoEm = new Date().toISOString();
  const valores = Object.values(status.arquivos);
  status.resumo = {
    totalNoR2: valores.filter(e => e.confirmadoEm).length,
    removidasDoRepositorio: valores.filter(e => e.removidoEm).length,
    pendentes: Math.max(0, resumo.pendentes - resumo.confirmadas)
  };
  await fs.writeFile(ARQUIVO_STATUS, serializarStatus(status), 'utf8');
}

const linha = `[migrar-r2] enviadas=${resumo.enviadas} confirmadas=${resumo.confirmadas} falhas=${resumo.falhas} trocas=${resumo.trocas} arquivos=${resumo.arquivosAlterados} removidas=${resumo.removidas} redirecionamento=${resumo.redirecionamento}`;
console.log(linha);
if (process.env.GITHUB_STEP_SUMMARY) {
  await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `### Migração de capas para o R2\n\n\`${linha}\`\n`).catch(() => {});
}
// Falha total de envio indica credencial ou domínio errado: deixa o workflow vermelho.
if (!opc.dryRun && lote.length && resumo.confirmadas === 0) process.exit(9);
