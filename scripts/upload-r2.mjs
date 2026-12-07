#!/usr/bin/env node
/**
 * Cliente mínimo do Cloudflare R2 (API compatível com S3) para as capas do Notícia ES.
 * Node.js 24 puro: assinatura AWS Signature V4 com node:crypto e fetch nativo.
 *
 * Variáveis (GitHub Secrets):
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL
 * Opcional, só para testes locais: R2_ENDPOINT (substitui https://<conta>.r2.cloudflarestorage.com).
 *
 * Sem as credenciais, r2Configurado() devolve false e os scripts de capa
 * continuam gravando em /imagens/lapis/ como antes.
 *
 * Uso direto: node scripts/upload-r2.mjs --verificar
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const R2_PUBLIC_URL_PADRAO = 'https://img.noticiaes.com.br';
export const PREFIXO_LAPIS = 'lapis/';
export const CACHE_CAPA = 'public, max-age=86400';
const SITE = 'https://noticiaes.com.br';
const REGIAO = 'auto';
const SERVICO = 's3';
const UA = 'NoticiaESBot/2.7 (+https://noticiaes.com.br)';

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------

export function urlPublicaBase() {
  return String(process.env.R2_PUBLIC_URL || R2_PUBLIC_URL_PADRAO).trim().replace(/\/+$/, '');
}

export function configR2() {
  const conta = String(process.env.R2_ACCOUNT_ID || '').trim();
  const chave = String(process.env.R2_ACCESS_KEY_ID || '').trim();
  const segredo = String(process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const bucket = String(process.env.R2_BUCKET_NAME || '').trim();
  const publica = String(process.env.R2_PUBLIC_URL || '').trim();
  if (!conta || !chave || !segredo || !bucket || !publica) return null;
  const endpoint = String(process.env.R2_ENDPOINT || `https://${conta}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
  return { conta, chave, segredo, bucket, endpoint, publica: publica.replace(/\/+$/, '') };
}

export function r2Configurado() {
  return configR2() !== null;
}

// ---------------------------------------------------------------------------
// URLs de capa própria (local antigo ou R2)
// ---------------------------------------------------------------------------

function escaparRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const RE_CAPA_LOCAL = /^https:\/\/noticiaes\.com\.br\/imagens\/lapis\/[a-z0-9._-]+\.(?:jpg|jpeg|png)(?:\?.*)?$/i;

function reCapaR2() {
  const bases = new Set([urlPublicaBase(), R2_PUBLIC_URL_PADRAO]);
  const alternativas = [...bases].map(escaparRegex).join('|');
  return new RegExp(`^(?:${alternativas})\\/lapis\\/[a-z0-9._-]+\\.(?:jpg|jpeg|png)(?:\\?.*)?$`, 'i');
}

/** Capa própria do portal: /imagens/lapis/ no site ou lapis/ no R2. */
export function ehCapaPropria(url = '') {
  const u = String(url || '').trim();
  return RE_CAPA_LOCAL.test(u) || reCapaR2().test(u);
}

/** URL servida pelo domínio público do R2. */
export function ehUrlR2(url = '') {
  try {
    const host = new URL(String(url)).hostname.toLowerCase();
    const hosts = new Set([new URL(urlPublicaBase()).hostname.toLowerCase(), new URL(R2_PUBLIC_URL_PADRAO).hostname]);
    return hosts.has(host);
  } catch { return false; }
}

export function urlPublica(chave) {
  return `${urlPublicaBase()}/${codificarCaminho(chave)}`;
}

export function urlLocalLapis(arquivo) {
  return `${SITE}/imagens/lapis/${arquivo}`;
}

export function tipoConteudo(nome = '') {
  const ext = path.extname(String(nome)).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

// ---------------------------------------------------------------------------
// AWS Signature V4
// ---------------------------------------------------------------------------

function sha256Hex(dados) {
  return crypto.createHash('sha256').update(dados).digest('hex');
}

function hmac(chave, dados) {
  return crypto.createHmac('sha256', chave).update(dados).digest();
}

/** Codificação RFC 3986 exigida pela SigV4 (S3 não normaliza o caminho). */
function codificarSegmento(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function codificarCaminho(caminho) {
  return String(caminho).split('/').map(codificarSegmento).join('/');
}

export function dataAmz(data = new Date()) {
  return data.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

/**
 * Assina uma requisição. Devolve os cabeçalhos a enviar (inclui Authorization).
 * `caminho` já deve vir codificado; `query` é um objeto simples.
 */
export function assinarSigV4({
  metodo, host, caminho, query = {}, cabecalhos = {}, hashCorpo,
  chaveAcesso, segredo, regiao = REGIAO, servico = SERVICO, amzDate = dataAmz()
}) {
  const dia = amzDate.slice(0, 8);
  const todos = { ...cabecalhos, host, 'x-amz-content-sha256': hashCorpo, 'x-amz-date': amzDate };
  const normalizados = Object.entries(todos)
    .map(([k, v]) => [k.toLowerCase().trim(), String(v).trim().replace(/\s+/g, ' ')])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const cabecalhosCanonicos = normalizados.map(([k, v]) => `${k}:${v}\n`).join('');
  const assinados = normalizados.map(([k]) => k).join(';');
  const queryCanonica = Object.entries(query)
    .map(([k, v]) => [codificarSegmento(k), codificarSegmento(String(v ?? ''))])
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const requisicaoCanonica = [metodo, caminho, queryCanonica, cabecalhosCanonicos, assinados, hashCorpo].join('\n');
  const escopo = `${dia}/${regiao}/${servico}/aws4_request`;
  const textoAssinar = ['AWS4-HMAC-SHA256', amzDate, escopo, sha256Hex(requisicaoCanonica)].join('\n');
  const kData = hmac(`AWS4${segredo}`, dia);
  const kRegiao = hmac(kData, regiao);
  const kServico = hmac(kRegiao, servico);
  const kAssinatura = hmac(kServico, 'aws4_request');
  const assinatura = crypto.createHmac('sha256', kAssinatura).update(textoAssinar).digest('hex');
  const saida = Object.fromEntries(normalizados.filter(([k]) => k !== 'host'));
  saida.authorization = `AWS4-HMAC-SHA256 Credential=${chaveAcesso}/${escopo}, SignedHeaders=${assinados}, Signature=${assinatura}`;
  return { cabecalhos: saida, assinatura, requisicaoCanonica };
}

// ---------------------------------------------------------------------------
// Requisições ao R2
// ---------------------------------------------------------------------------

const esperar = ms => new Promise(r => setTimeout(r, ms));

async function requisicaoR2(cfg, metodo, chave, { corpo, cabecalhos = {}, query = {} } = {}) {
  const endpoint = new URL(cfg.endpoint);
  const caminho = `/${codificarSegmento(cfg.bucket)}${chave ? `/${codificarCaminho(chave)}` : ''}`;
  const hashCorpo = sha256Hex(corpo || '');
  let ultimoErro;
  for (let tentativa = 1; tentativa <= 4; tentativa++) {
    const { cabecalhos: assinados } = assinarSigV4({
      metodo, host: endpoint.host, caminho, query, cabecalhos, hashCorpo,
      chaveAcesso: cfg.chave, segredo: cfg.segredo
    });
    const qs = new URLSearchParams(query).toString();
    try {
      const res = await fetch(`${endpoint.origin}${caminho}${qs ? `?${qs}` : ''}`, {
        method: metodo,
        headers: assinados,
        body: corpo,
        signal: AbortSignal.timeout(60000)
      });
      if (res.status >= 500 || res.status === 429) throw new Error(`R2 ${metodo} ${res.status}`);
      return res;
    } catch (erro) {
      ultimoErro = erro;
      if (tentativa < 4) await esperar(tentativa * 1500);
    }
  }
  throw ultimoErro;
}

/** HEAD assinado no bucket. Devolve { tamanho, etag } ou null se não existe. */
export async function existeNoR2(chave) {
  const cfg = configR2();
  if (!cfg) return null;
  const res = await requisicaoR2(cfg, 'HEAD', chave);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`R2 HEAD ${chave}: HTTP ${res.status}`);
  return { tamanho: Number(res.headers.get('content-length') || 0), etag: res.headers.get('etag') || '' };
}

/**
 * Envia um arquivo ao R2. Devolve { chave, url, tamanho, md5 } ou null se o R2 não está configurado.
 * Lança erro em falha definitiva.
 */
export async function enviarParaR2(caminhoLocal, chave, { contentType, cacheControl = CACHE_CAPA } = {}) {
  const cfg = configR2();
  if (!cfg) return null;
  const corpo = await fs.readFile(caminhoLocal);
  if (!corpo.length) throw new Error(`arquivo vazio: ${caminhoLocal}`);
  const md5 = crypto.createHash('md5').update(corpo).digest('hex');
  const res = await requisicaoR2(cfg, 'PUT', chave, {
    corpo,
    cabecalhos: {
      'content-type': contentType || tipoConteudo(chave),
      'cache-control': cacheControl
    }
  });
  if (!res.ok) {
    const detalhe = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`R2 PUT ${chave}: HTTP ${res.status} ${detalhe}`);
  }
  const etag = String(res.headers.get('etag') || '').replace(/"/g, '');
  if (etag && /^[0-9a-f]{32}$/i.test(etag) && etag.toLowerCase() !== md5) {
    throw new Error(`R2 PUT ${chave}: ETag ${etag} difere do MD5 local ${md5}`);
  }
  return { chave, url: urlPublica(chave), tamanho: corpo.length, md5 };
}

/**
 * Confirma que a URL pública responde 200 com o tamanho e o tipo esperados.
 * É isso que garante que nenhuma referência aponte para um arquivo que o leitor não consegue abrir.
 */
export async function confirmarPublico(url, tamanhoEsperado, { tentativas = 3 } = {}) {
  let motivo = '';
  for (let t = 1; t <= tentativas; t++) {
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        headers: { 'user-agent': UA },
        redirect: 'manual',
        signal: AbortSignal.timeout(20000)
      });
      const tipo = String(res.headers.get('content-type') || '');
      const tamanho = Number(res.headers.get('content-length') || NaN);
      if (res.status !== 200) motivo = `HTTP ${res.status}`;
      else if (!/^image\//i.test(tipo)) motivo = `content-type ${tipo || 'ausente'}`;
      else if (tamanhoEsperado && Number.isFinite(tamanho) && tamanho !== tamanhoEsperado) motivo = `tamanho ${tamanho} != ${tamanhoEsperado}`;
      else return { ok: true, tamanho, tipo };
    } catch (erro) {
      motivo = erro.message;
    }
    if (t < tentativas) await esperar(t * 2000);
  }
  return { ok: false, motivo };
}

/**
 * Publica uma capa a lápis recém-desenhada.
 * - Com R2 configurado e URL pública confirmada: devolve a URL do R2. Se o arquivo
 *   local não existia antes (`jaExistia` falso), ele é apagado para não entrar no Git.
 * - Sem R2 ou com falha: mantém o arquivo local e devolve a URL antiga.
 * Nunca lança: a publicação da matéria não pode parar por causa do R2.
 */
export async function publicarCapaLapis(caminhoLocal, arquivo, { jaExistia = false, log = console } = {}) {
  const local = urlLocalLapis(arquivo);
  if (!r2Configurado()) return { url: local, r2: false };
  try {
    const envio = await enviarParaR2(caminhoLocal, `${PREFIXO_LAPIS}${arquivo}`);
    const conf = await confirmarPublico(envio.url, envio.tamanho);
    if (!conf.ok) {
      log.warn(`[r2] ${arquivo}: enviado, mas URL pública não confirmou (${conf.motivo}); mantendo cópia local`);
      return { url: local, r2: false };
    }
    if (!jaExistia) await fs.rm(caminhoLocal, { force: true });
    log.log(`[r2] ${arquivo} -> ${envio.url}`);
    return { url: envio.url, r2: true };
  } catch (erro) {
    log.warn(`[r2] ${arquivo}: ${erro.message}; mantendo cópia local`);
    return { url: local, r2: false };
  }
}

export async function existeLocal(caminho) {
  try { return (await fs.stat(caminho)).isFile(); } catch { return false; }
}

// ---------------------------------------------------------------------------
// CLI de diagnóstico
// ---------------------------------------------------------------------------

async function verificar() {
  const cfg = configR2();
  if (!cfg) {
    console.error('[r2] faltam variáveis: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL');
    process.exit(2);
  }
  const res = await requisicaoR2(cfg, 'GET', '', { query: { 'list-type': '2', 'max-keys': '1' } });
  if (!res.ok) {
    console.error(`[r2] acesso ao bucket falhou: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    process.exit(3);
  }
  console.log(`[r2] bucket "${cfg.bucket}" acessível; URL pública: ${cfg.publica}`);
}

if (process.argv[1] && path.basename(process.argv[1]) === 'upload-r2.mjs' && process.argv.includes('--verificar')) {
  await verificar();
}
