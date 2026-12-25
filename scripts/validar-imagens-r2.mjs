#!/usr/bin/env node
/**
 * Trava antes do commit: impede que um commit publique link de capa quebrado.
 * Roda depois do `git add` e analisa só o que está no stage (git diff --cached).
 *
 * Bloqueia (código 8) quando:
 *  - uma linha nova referencia noticiaes.com.br/imagens/lapis/<arquivo> que não existe no repositório;
 *  - uma linha nova referencia <R2_PUBLIC_URL>/lapis/<arquivo> que não responde 200 como imagem;
 *  - um arquivo de imagens/lapis/ é apagado sem estar migrado e reconfirmado no R2,
 *    ou sem o redirecionamento 301 de /imagens/lapis/ ativo.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PREFIXO_LAPIS, confirmarPublico, urlPublica, urlPublicaBase, R2_PUBLIC_URL_PADRAO } from './upload-r2.mjs';

const RAIZ = process.cwd();
const SITE_SONDA = String(process.env.R2_SONDA_SITE || 'https://noticiaes.com.br').replace(/\/+$/, '');
const IGNORAR = /^(?:scripts\/|\.github\/|migracao-r2-status\.json$)/;
const RE_REF_LOCAL = /(?:https?:\/\/(?:www\.)?noticiaes\.com\.br\/|(?<![\w.\/-])(?:\.\.\/|\.\/|\/)?)imagens\/lapis\/([A-Za-z0-9._-]+\.(?:jpe?g|png))/g;

function escaparRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
const bases = [...new Set([urlPublicaBase(), R2_PUBLIC_URL_PADRAO])].map(escaparRegex).join('|');
const RE_REF_R2 = new RegExp(`(?:${bases})\\/lapis\\/([A-Za-z0-9._%-]+\\.(?:jpe?g|png))`, 'gi');

function git(args) {
  return execFileSync('git', args, { cwd: RAIZ, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
}

async function existe(p) {
  try { return (await fs.stat(p)).isFile(); } catch { return false; }
}

async function emParalelo(itens, limite, tarefa) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limite, itens.length) }, async () => {
    while (i < itens.length) await tarefa(itens[i++]);
  }));
}

let diff;
try {
  diff = git(['diff', '--cached', '--no-color', '--no-ext-diff', '--no-renames', '-U0']);
} catch (erro) {
  console.error(`[validar-r2] não foi possível ler o stage do git: ${erro.message}`);
  process.exit(8);
}
const apagados = git(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=D', '--', 'imagens/lapis'])
  .split('\n').map(s => s.trim()).filter(Boolean);

const refsLocais = new Map(); // nome -> primeiro arquivo que referencia
const refsR2 = new Map();
// Referências que já estavam no arquivo (linhas removidas do mesmo arquivo).
// Uma página regenerada reescreve linhas inteiras: um link que já estava quebrado
// antes não pode travar a publicação; só um link quebrado NOVO bloqueia.
const jaExistiam = new Set(); // `${arquivo}\0${nome}`
let atual = '';
let anterior = '';
for (const linha of diff.split('\n')) {
  if (linha.startsWith('--- ')) { anterior = linha.replace(/^--- (?:a\/)?/, ''); continue; }
  if (linha.startsWith('+++ ')) { atual = linha.replace(/^\+\+\+ (?:b\/)?/, ''); continue; }
  if (linha.startsWith('-')) {
    for (const m of linha.matchAll(RE_REF_LOCAL)) jaExistiam.add(`${anterior}\0${m[1]}`);
    continue;
  }
  if (!linha.startsWith('+') || IGNORAR.test(atual)) continue;
  for (const m of linha.matchAll(RE_REF_LOCAL)) {
    if (!refsLocais.has(m[1])) refsLocais.set(m[1], new Set());
    refsLocais.get(m[1]).add(atual);
  }
  for (const m of linha.matchAll(RE_REF_R2)) if (!refsR2.has(m[1])) refsR2.set(m[1], atual);
}

const erros = [];
const avisos = [];
const apagadosSet = new Set(apagados.map(p => path.basename(p)));

let statusMigracao = { arquivos: {} };
try { statusMigracao = JSON.parse(await fs.readFile(path.join(RAIZ, 'migracao-r2-status.json'), 'utf8')); } catch {}

// 1. Referências novas ao acervo antigo precisam do arquivo no repositório.
for (const [nome, origens] of refsLocais) {
  if (!apagadosSet.has(nome) && (await existe(path.join(RAIZ, 'imagens', 'lapis', nome)))) continue;
  // Já migrada e removida em execução anterior (só acontece com o 301 ativo):
  // o link antigo continua abrindo e a próxima migração troca a referência.
  const migrada = statusMigracao.arquivos?.[nome];
  for (const origem of origens) {
    const msg = `${origem}: referencia imagens/lapis/${nome}, que não existe no repositório`;
    if (jaExistiam.has(`${origem}\0${nome}`) && !apagadosSet.has(nome)) avisos.push(`${msg} (já estava quebrada antes deste commit)`);
    else if (migrada?.confirmadoEm && migrada?.removidoEm && !apagadosSet.has(nome)) avisos.push(`${msg} (migrada para o R2; atendida pelo 301 até a próxima migração)`);
    else erros.push(msg);
  }
}

// 2. Referências novas ao R2 precisam responder publicamente.
await emParalelo([...refsR2.entries()], 8, async ([nome, origem]) => {
  const url = urlPublica(`${PREFIXO_LAPIS}${decodeURIComponent(nome)}`);
  const conf = await confirmarPublico(url, 0);
  if (!conf.ok) erros.push(`${origem}: ${url} indisponível (${conf.motivo})`);
});

// 3. Remoções do acervo só com migração confirmada e redirecionamento ativo.
if (apagados.length) {
  let status = { arquivos: {} };
  try { status = JSON.parse(await fs.readFile(path.join(RAIZ, 'migracao-r2-status.json'), 'utf8')); } catch {}
  let redirOk = false;
  try {
    const res = await fetch(`${SITE_SONDA}/imagens/lapis/__sonda-migracao-r2.jpg`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(15000) });
    redirOk = [301, 302, 307, 308].includes(res.status) && String(res.headers.get('location') || '').startsWith(`${urlPublicaBase()}/lapis/`);
  } catch {}
  if (!redirOk) erros.push(`${apagados.length} capa(s) removida(s) de imagens/lapis/, mas o redirecionamento 301 para o R2 não está ativo`);
  await emParalelo(apagados, 8, async (p) => {
    const nome = path.basename(p);
    const e = status.arquivos?.[nome];
    if (!e?.confirmadoEm || !e?.removidoEm) { erros.push(`${p} removida sem migração registrada em migracao-r2-status.json`); return; }
    const conf = await confirmarPublico(urlPublica(`${PREFIXO_LAPIS}${nome}`), e.tamanho);
    if (!conf.ok) erros.push(`${p} removida, mas a cópia no R2 não responde (${conf.motivo})`);
  });
}

for (const a of avisos.slice(0, 20)) console.warn(`[validar-r2] AVISO ${a}`);
if (erros.length) {
  for (const e of erros.slice(0, 50)) console.error(`[validar-r2] ERRO ${e}`);
  if (erros.length > 50) console.error(`[validar-r2] ... e mais ${erros.length - 50} erro(s)`);
  console.error(`[validar-r2] commit bloqueado: ${erros.length} problema(s) de imagem.`);
  process.exit(8);
}
console.log(`[validar-r2] OK: ${refsLocais.size} referência(s) locais novas, ${refsR2.size} no R2, ${apagados.length} remoção(ões) verificadas.`);
