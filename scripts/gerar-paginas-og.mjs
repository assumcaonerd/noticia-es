#!/usr/bin/env node
/**
 * Gera páginas estáticas canônicas em m/{slug}.html.
 * Cada página contém a reportagem completa, OG/Twitter e JSON-LD NewsArticle.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { ehUrlR2, existeLocal, publicarCapaLapis } from './upload-r2.mjs';

const RAIZ = process.cwd();
const DESTINO = path.join(RAIZ, 'm');
const SITE = 'https://noticiaes.com.br';
const CAPAS_LAPIS_CORRECAO = [
  { slug: 'historico-de-escandalos-e-noticias-a-conta-gotas-levam-eleitor-a-associar-esquerda-ao-mast', fonte: 'https://f.i.uol.com.br/fotografia/2026/03/11/177325580269b1bc7a23521_1773255802_3x2_rt.jpg' },
  { slug: 'opiniao-gabriel-casalecchi-e-victor-coelho-evangelicos-votam-a-direita-mesmo-sem-indicacao', fonte: 'https://f.i.uol.com.br/fotografia/2026/09/29/17907189616abc33f1b6b3b_1790718961_3x2_rt.jpg' },
  { slug: 'lula-liga-ao-vivo-para-dino-do-stf-e-e-questionado-por-flavio-bolsonaro', fonte: 'https://f.i.uol.com.br/fotografia/2026/09/30/17907427316abc90cb7b647_1790742731_3x2_rt.jpg' },
  { slug: 'opiniao-marcos-augusto-goncalves-anarquia-que-corroi-stf-nao-vai-acabar-antes-da-eleicao', fonte: 'https://f.i.uol.com.br/fotografia/2026/08/14/17867290446a7f52548820c_1786729044_3x2_rt.jpg' },
  { slug: 'candidatos-ao-governo-do-es-sobem-o-tom-em-ultimo-debate-antes-das-eleicoes', fonte: 'https://netdeal.com.br/api/images/proxy?quality=100&width=1200&src=https://www.netdeal.com.br/api/images/producao.spayce.com.br/1790735873182_dsc08292.jpg' },
  { slug: 'quem-esta-de-verdade-na-disputa-pela-camara-dos-deputados-no-es-atualizado', fonte: 'https://netdeal.com.br/api/images/proxy?quality=100&width=1200&src=https://www.netdeal.com.br/api/images/producao.spayce.com.br/1790607374382_2019_11_01_3rhbhhitd42.png' }
];

function executar(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let erro = '';
    p.stderr.on('data', b => { erro += b.toString(); });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`${cmd} saiu ${code}: ${erro.slice(0, 500)}`)));
  });
}

async function corrigirCapasLapis() {
  const dir = path.join(RAIZ, 'imagens', 'lapis');
  const tmp = path.join(RAIZ, '.tmp-capas-lapis');
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(tmp, { recursive: true });

  for (const item of CAPAS_LAPIS_CORRECAO) {
    const entrada = path.join(tmp, `${item.slug}.orig`);
    const saida = path.join(dir, `${item.slug}.jpg`);
    try {
      const res = await fetch(item.fonte, {
        redirect: 'follow',
        headers: { 'user-agent': 'Mozilla/5.0 NoticiaESBot/2.6 (+https://noticiaes.com.br)' },
        signal: AbortSignal.timeout(25000)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await fs.writeFile(entrada, Buffer.from(await res.arrayBuffer()));
      const jaExistia = await existeLocal(saida);
      await executar('convert', [
        entrada, '-auto-orient',
        '-resize', '1200x630^',
        '-gravity', 'center', '-extent', '1200x630',
        '-colorspace', 'Gray',
        '-sketch', '0x20+120',
        '-contrast-stretch', '1%x1%',
        '-brightness-contrast', '4x8',
        '-quality', '88', saida
      ]);
      // Mantém a cópia do R2 igual à redesenhada; sem R2, segue só a local.
      await publicarCapaLapis(saida, `${item.slug}.jpg`, { jaExistia });
      console.log(`[lapis-og] capa redesenhada: ${item.slug}.jpg`);
    } catch (erro) {
      console.warn(`[lapis-og] falha em ${item.slug}: ${erro.message}`);
    }
  }
  await fs.rm(tmp, { recursive: true, force: true });
}

const PAGINAS_ESPECIAIS = new Set([
  'passagem-de-comando-18-companhia-pm-jaguare-vila-valerio',
  'igreja-crista-maranata-comemora-50-anos-em-sao-mateus',
  'folha-moraes-evangelicos-capitao-assumcao-multa-ales'
]);

function escapar(texto = '') {
  return String(texto)
    .replace(/&amp;/gi, '&') // Evita duplicar a entidade quando a pauta já traz &amp;.
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizarHtml(html = '') {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<(iframe|object|embed|form)[\s\S]*?<\/\1>/gi, '')
    .replace(/\son\w+\s*=\s*(["']).*?\1/gi, '')
    .replace(/javascript:/gi, '');
}

function imagemAbsoluta(url = '') {
  const u = String(url || '').trim();
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('/')) return `${SITE}${u}`;
  return `${SITE}/${u.replace(/^\.\//, '')}`;
}

function tipoMimeImagem(url = '') {
  let pathname = '';
  try { pathname = new URL(String(url), SITE).pathname.toLowerCase(); } catch { pathname = String(url).split('?')[0].toLowerCase(); }
  if (pathname.endsWith('.png')) return 'image/png';
  if (pathname.endsWith('.webp')) return 'image/webp';
  if (pathname.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

function versionarImagemLocal(url = '', n = {}) {
  const absoluta = imagemAbsoluta(url);
  if (!absoluta) return '';
  try {
    const u = new URL(absoluta);
    if ((u.hostname === 'noticiaes.com.br' || ehUrlR2(u.href)) && !u.searchParams.has('v')) {
      const versao = String(n.publicadoEm || n.id || n.data || Date.now()).replace(/\D/g, '').slice(0, 14);
      u.searchParams.set('v', versao || '1');
    }
    return u.href;
  } catch { return absoluta; }
}

function ehBoaParaWhatsapp(url = '') {
  const u = String(url || '');
  if (!/^https:\/\//i.test(u)) return false;
  if (/\.svg(\?|$)/i.test(u)) return false;
  if (/(?:auto-(politica|seguranca)|placeholder|fb_marca\.png|marca[_-]?valor|logo[^/]*valor|valor[^/]*logo|default[-_]?image|og[-_]?default)/i.test(u)) return false;
  return true;
}

async function listarArquivosMateria() {
  const nomes = await fs.readdir(RAIZ);
  const editoriais = nomes.filter((n) => /^editorial(-\d+)?\.js$/.test(n));
  const automaticos = nomes.filter((n) => /^auto-redacao-\d{8}-\d{6}\.js$/.test(n));
  const feSociedade = nomes.filter((n) => /^fe-sociedade(?:-[\w-]+)?\.js$/.test(n)).sort();
  // A revisão editorial deve prevalecer sobre uma nova coleta automática do mesmo slug.
  // Este shard contém duas reportagens corrigidas que foram republicadas por um lote posterior.
  const revisoesEditoriais = ['auto-redacao-20261029-234949.js'];
  const automaticosRegulares = automaticos.filter((nome) => !revisoesEditoriais.includes(nome));
  return ['noticias.js', ...editoriais, ...automaticosRegulares, 'opiniao.js', ...feSociedade, 'manual-gilvan.js', 'remover-materias-20260831.js', ...revisoesEditoriais];
}

async function carregarOverlay() {
  const fotos = {};
  try {
    const texto = await fs.readFile(path.join(RAIZ, 'imagens-fonte.js'), 'utf8');
    const re = /["']([^"']+)["']\s*:\s*["']([^"']+)["']/g;
    let m;
    while ((m = re.exec(texto))) fotos[m[1]] = m[2];
  } catch {}
  return fotos;
}

async function carregarNoticias() {
  const contexto = {
    noticias: [],
    window: { noticiasAuto: [] },
    document: { write() {}, querySelector() { return null; }, querySelectorAll() { return []; }, getElementById() { return null; } }
  };
  contexto.window.window = contexto.window;
  contexto.window.document = contexto.document;

  for (const arquivo of await listarArquivosMateria()) {
    try {
      const codigo = await fs.readFile(path.join(RAIZ, arquivo), 'utf8');
      const inicioAuto = contexto.window.noticiasAuto.length;
      vm.runInNewContext(`${codigo}\nif (typeof noticias !== 'undefined' && Array.isArray(noticias)) { this.noticias = noticias; }`, contexto, { timeout: 12000, filename: arquivo });
      const novasViaWindow = contexto.window.noticiasAuto.slice(inicioAuto);
      if (novasViaWindow.length) contexto.noticias.unshift(...novasViaWindow);
    } catch (erro) {
      if (erro.code !== 'ENOENT') console.warn(`[estatico] não leu ${arquivo}: ${erro.message}`);
    }
  }
  return Array.isArray(contexto.noticias) ? contexto.noticias : [];
}

function tipoSchema(tipo = '') {
  const permitidos = new Set(['Person', 'Organization', 'Place', 'Event', 'PoliticalParty', 'GovernmentOrganization']);
  return permitidos.has(tipo) ? tipo : 'Thing';
}

function montarNewsArticle(n, url, imagem) {
  const publicado = n.publicadoEm || (n.data ? `${n.data}T12:00:00-03:00` : new Date().toISOString());
  const permitirCapitao = n.permitirCapitaoNoAeo === true;
  const entidades = Array.isArray(n.entidades) ? n.entidades
    .filter(e => e && e.nome && (permitirCapitao || !/capit[aã]o\s+assum[cç][aã]o/i.test(String(e.nome))))
    .slice(0, 20)
    .map(e => ({ '@type': tipoSchema(e.tipo), name: String(e.nome) })) : [];
  return {
    '@context': 'https://schema.org', '@type': 'NewsArticle',
    mainEntityOfPage: { '@type': 'WebPage', '@id': url },
    headline: n.titulo || 'Notícia ES', description: n.resumo || '',
    image: imagem ? [imagem] : undefined, datePublished: publicado,
    dateModified: n.publicadoEm || publicado,
    author: { '@type': 'Organization', name: n.autor || 'Redação Notícia ES' },
    publisher: { '@type': 'Organization', name: 'Notícia ES', url: SITE },
    articleSection: n.categoria || undefined,
    about: entidades.length ? entidades : undefined,
    mentions: entidades.length ? entidades : undefined
  };
}

function montarFaqPage(n) {
  const permitirCapitao = n.permitirCapitaoNoAeo === true;
  const itens = Array.isArray(n.aeo) ? n.aeo
    .filter(x => x?.pergunta && x?.resposta)
    .filter(x => permitirCapitao || !/capit[aã]o\s+assum[cç][aã]o/i.test(`${x.pergunta} ${x.resposta}`))
    .slice(0, 6) : [];
  if (!itens.length) return null;
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: itens.map(x => ({
      '@type': 'Question',
      name: String(x.pergunta),
      acceptedAnswer: { '@type': 'Answer', text: String(x.resposta) }
    }))
  };
}

function blocoAeo(n) {
  const permitirCapitao = n.permitirCapitaoNoAeo === true;
  const itens = Array.isArray(n.aeo) ? n.aeo
    .filter(x => x?.pergunta && x?.resposta)
    .filter(x => permitirCapitao || !/capit[aã]o\s+assum[cç][aã]o/i.test(`${x.pergunta} ${x.resposta}`))
    .slice(0, 6) : [];
  if (!itens.length) return '';
  return `<section class="aeo-resumo" aria-labelledby="aeo-titulo"><h2 id="aeo-titulo">Em resumo</h2>${itens.map(x => `<div class="aeo-item"><strong>${escapar(x.pergunta)}</strong><p>${escapar(x.resposta)}</p></div>`).join('')}</section>`;
}

function fontesHtml(n) {
  const fontes = [];
  if (/^https:\/\//i.test(String(n.fonteUrl || ''))) fontes.push({ nome: n.fonteNome || 'Fonte principal', url: n.fonteUrl });
  for (const f of Array.isArray(n.fontesAdicionais) ? n.fontesAdicionais : []) {
    const url = typeof f === 'string' ? f : f?.url;
    const nome = typeof f === 'string' ? 'Fonte adicional' : (f?.nome || 'Fonte adicional');
    if (/^https:\/\//i.test(String(url || '')) && !fontes.some(x => x.url === url)) fontes.push({ nome, url });
  }
  const textos = Array.isArray(n.fontesTexto) ? n.fontesTexto.filter(Boolean).map(String) : [];
  if (!fontes.length && !textos.length) return '';
  const semLinks = String(n.categoria || '').toLowerCase() === 'fé e sociedade';
  const itensLinks = semLinks
    ? fontes.map(f => `<li>${escapar(f.nome)}</li>`).join('')
    : fontes.map(f => `<li><a href="${escapar(f.url)}" rel="nofollow noopener" target="_blank">${escapar(f.nome)}</a></li>`).join('');
  const itensTexto = textos.map(t => `<li>${escapar(t)}</li>`).join('');
  return `<section class="fontes-materia"><h2>Fontes</h2><ul>${itensLinks}${itensTexto}</ul></section>`;
}

function paginaHTML(n, imagem) {
  const titulo = n.titulo || 'Notícia ES';
  const resumo = n.resumo || 'Política e segurança pública do Espírito Santo e do Brasil.';
  const url = `${SITE}/m/${n.slug}.html`;
  const imagemVersionada = versionarImagemLocal(imagem, n);
  const img = ehBoaParaWhatsapp(imagemVersionada) ? imagemVersionada : '';
  const imagemTwitter = versionarImagemLocal(n.imagemX || imagem, n);
  const imgX = ehBoaParaWhatsapp(imagemTwitter) ? imagemTwitter : img;
  const schema = montarNewsArticle(n, url, img);
  const faqSchema = montarFaqPage(n);
  // Preservar os metadados de descoberta mesmo quando as paginas OG forem recriadas.
  const breadcrumbSchema = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Notícia ES', item: `${SITE}/` },
      { '@type': 'ListItem', position: 2, name: n.categoria || 'Notícias', item: `${SITE}/` },
      { '@type': 'ListItem', position: 3, name: titulo, item: url }
    ]
  };
  const conteudo = sanitizarHtml(n.conteudo || '').replace(/src=(["'])imagens\//gi, `src=$1${SITE}/imagens/`);
  const data = n.data || '';
  const categoria = n.categoria || 'Notícia';
  const legenda = n.legendaImagem || titulo;
  const legendaEscapada = escapar(legenda);
  const legendaHtml = String(legenda).startsWith('Descrição da imagem:')
    ? legendaEscapada.replace(/^Descrição da imagem:/, '<strong>Descrição da imagem:</strong>')
    : legendaEscapada;
  const dimensoesOg = n.imagemLargura && n.imagemAltura
    ? `\n  <meta property="og:image:width" content="${escapar(n.imagemLargura)}">\n  <meta property="og:image:height" content="${escapar(n.imagemAltura)}">`
    : '';
  const dimensoesX = n.imagemXLargura && n.imagemXAltura
    ? `\n  <meta name="twitter:image:width" content="${escapar(n.imagemXLargura)}">\n  <meta name="twitter:image:height" content="${escapar(n.imagemXAltura)}">`
    : '';
  const metaImagem = img ? `\n  <meta property="og:image" content="${escapar(img)}">\n  <meta property="og:image:secure_url" content="${escapar(img)}">\n  <meta property="og:image:type" content="${tipoMimeImagem(img)}">${dimensoesOg}\n  <meta property="og:image:alt" content="${escapar(titulo)}">\n  <meta name="twitter:image" content="${escapar(imgX)}">\n  <meta name="twitter:image:src" content="${escapar(imgX)}">${dimensoesX}\n  <meta name="twitter:image:alt" content="${escapar(titulo)}">` : '';

  return `<!doctype html>
<html lang="pt-BR"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <script src="/analytics.js"></script>
  <title>${escapar(titulo)} | Notícia ES</title>
  <meta name="description" content="${escapar(resumo)}"><meta name="robots" content="index,follow,max-image-preview:large">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="shortcut icon" type="image/svg+xml" href="/favicon.svg">
  <meta name="theme-color" content="#0b1320">
  <link rel="canonical" href="${escapar(url)}"><meta property="og:type" content="article"><meta property="article:published_time" content="${escapar(n.publicadoEm || (n.data ? `${n.data}T12:00:00-03:00` : ''))}"><meta property="og:locale" content="pt_BR"><meta property="og:site_name" content="Notícia ES"><meta property="og:title" content="${escapar(titulo)}"><meta property="og:description" content="${escapar(resumo)}"><meta property="og:url" content="${escapar(url)}">${metaImagem}
  <meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${escapar(titulo)}"><meta name="twitter:description" content="${escapar(resumo)}">
  <script type="application/ld+json">${JSON.stringify(schema).replace(/</g, '\\u003c')}</script>
  ${faqSchema ? `<script type="application/ld+json">${JSON.stringify(faqSchema).replace(/</g, '\\u003c')}</script>` : ''}
  <script id="breadcrumb-schema" type="application/ld+json">${JSON.stringify(breadcrumbSchema).replace(/</g, '\\u003c')}</script>
  <link rel="alternate" type="application/rss+xml" title="Notícia ES RSS" href="${SITE}/rss.xml">
  <link rel="stylesheet" href="../estilo.css"><link rel="stylesheet" href="../imagem-policy.css">
  <style>.materia-estatica{max-width:860px;margin:0 auto;padding:28px 16px}.materia-estatica h1{line-height:1.08}.materia-resumo{font-size:1.15rem}.materia-meta{opacity:.75;margin:10px 0 22px}.materia-capa{width:100%;height:auto;border-radius:8px}.conteudo-materia p{line-height:1.72;font-size:1.08rem}.conteudo-materia h2{margin-top:30px}.conteudo-materia figure{margin:26px 0}.conteudo-materia figure img{width:100%;height:auto;border-radius:8px}.destaque-numero{margin:28px 0;padding:18px;border:2px solid #222;border-radius:8px;text-align:center;font-size:1.28rem}.aeo-resumo{margin:28px 0;padding:18px;border:1px solid #ddd;border-radius:8px}.aeo-item p{margin-top:5px}.fontes-materia{margin-top:34px}</style>
</head><body data-pagina="materia">
<header class="site-header"><div class="container header-inner"><a class="logo" href="../index.html">Notícia <span>ES</span></a><nav class="nav-principal" aria-label="Navegação principal"><ul><li><a href="../index.html">Início</a></li><li><a href="../index.html?categoria=politica-es">Política ES</a></li><li><a href="../index.html?categoria=seguranca-publica">Segurança Pública</a></li><li><a href="../index.html?categoria=politica-nacional">Política Nacional</a></li><li><a href="../index.html?categoria=economia">Economia</a></li><li><a href="../index.html?categoria=opiniao">Opinião</a></li><li><a href="../index.html?categoria=fe-e-sociedade">Fé e Sociedade</a></li><li><a href="../index.html?categoria=cidades">Cidades</a></li><li><a href="../index.html?categoria=cultura">Cultura</a></li><li><a href="../index.html?categoria=tecnologia">Tecnologia</a></li><li><a href="../index.html?categoria=esporte">Esporte</a></li><li><a href="../index.html?categoria=justica">Justiça</a></li></ul></nav></div></header>
<main class="materia"><article class="materia-estatica">
  <div class="materia-meta">${escapar(categoria)}${data ? ` · ${escapar(data)}` : ''} · ${escapar(n.autor || 'Redação Notícia ES')}</div>
  <h1>${escapar(titulo)}</h1>${n.ocultarResumoVisivel ? '' : `<p class="materia-resumo"><strong>${escapar(resumo)}</strong></p>`}
  ${img ? `<figure><img class="materia-capa" src="${escapar(img)}" alt="${escapar(titulo)}" loading="eager"><figcaption>${legendaHtml}</figcaption></figure>` : ''}
  <div class="conteudo-materia">${conteudo}</div>
  ${blocoAeo(n)}
  ${fontesHtml(n)}
</article></main><footer class="site-footer"><div class="container"><strong>Notícia ES</strong> | política e segurança pública do Espírito Santo · <a href="/sobre.html#expediente">Expediente</a></div></footer>
  <script src="../share-bar.js"></script>\n</body></html>\n`;
}

await corrigirCapasLapis();

const overlay = await carregarOverlay();
const lista = await carregarNoticias();
await fs.mkdir(DESTINO, { recursive: true });
const vistos = new Set(); let geradas = 0;
for (const n of lista) {
  if (!n?.slug || vistos.has(n.slug)) continue;
  vistos.add(n.slug);
  if (PAGINAS_ESPECIAIS.has(n.slug)) { console.log(`[estatico] preserva página especial: ${n.slug}`); continue; }
  const imagem = imagemAbsoluta(overlay[n.slug] || n.imagem || '');
  await fs.writeFile(path.join(DESTINO, `${n.slug}.html`), paginaHTML(n, imagem), 'utf8');
  geradas++;
}
console.log(`[estatico] ${geradas} página(s) canônica(s) completa(s) em m/{slug}.html`);
