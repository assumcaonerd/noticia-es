#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { paragrafosResiduo, residuoDaFonte, TRECHOS_RESIDUO } from './residuos-fonte.mjs';
import { ehCapaPropria } from './upload-r2.mjs';

const raiz = process.cwd();
const lotePath = path.join(raiz, 'lote-redacao.json');
const manifestPath = path.join(raiz, 'auto-manifest.js');
const pendentesDir = path.join(raiz, 'publicacoes-pendentes');

const PADRAO_IMAGEM_INVALIDA = /(auto-(politica|seguranca)|placeholder|fallback|fb_marca\.png|default[-_]?image|og[-_]?default|\/logo[._/-]|logo\.(svg|png|jpg|jpeg|webp)(\?|$)|imagens\/auto-.*\.svg)/i;

function slugify(s = '') {
  return String(s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 110);
}
function js(s = '') { return JSON.stringify(String(s)); }
function stamp(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(d).reduce((a, x) => (a[x.type] = x.value, a), {});
  return `${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}`;
}
function dataLocal(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d);
}
function textoPuro(html = '') {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
function contarPalavras(html = '') {
  const t = textoPuro(html);
  return t ? t.split(/\s+/).filter(Boolean).length : 0;
}
function imagemValida(url = '') {
  const u = String(url || '').trim();
  // Capa própria: img.noticiaes.com.br/lapis/ (R2) ou o legado noticiaes.com.br/imagens/lapis/.
  return ehCapaPropria(u);
}
function fontesValidas(fontes = []) {
  if (!Array.isArray(fontes)) return [];
  return fontes.filter((f) => {
    if (typeof f === 'string') return /^https:\/\//i.test(f);
    return f && /^https:\/\//i.test(String(f.url || ''));
  });
}
function aeoValido(aeo = []) {
  return Array.isArray(aeo) && aeo.length >= 5 && aeo.every(x => String(x?.pergunta || '').trim() && String(x?.resposta || '').trim());
}
function detectarContaminacaoEditorial(html = '') {
  const paragrafos = [...String(html).matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map(m => textoPuro(m[1]));
  const vistos = new Set();
  for (const trecho of paragrafos) {
    const chave = trecho.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (chave.length < 90) continue;
    if (vistos.has(chave)) return 'parágrafos extensos repetidos na matéria';
    vistos.add(chave);
  }
  const chamadas = paragrafos.filter(t => t.length >= 45 && t.length <= 200 &&
    /^[^.!?;]{5,65}\s*:\s*[A-ZÁÉÍÓÚÂÊÔÃÕÇ]/.test(t));
  if (chamadas.length >= 2) return 'chamadas de outras notícias misturadas à reportagem';
  // Chamadas de outras notícias costumam vir em sequência, sem pontuação final.
  // Não rejeitar uma única frase curta: pode ser uma informação legítima.
  const chamadaSolta = (t) => t.length >= 45 && t.length <= 180 &&
    !/[.!?…][”"'»)]?$/.test(t.trim());
  if (paragrafos.some((t, i) => chamadaSolta(t) && i + 1 < paragrafos.length &&
      chamadaSolta(paragrafos[i + 1]))) {
    return 'possíveis chamadas de outras notícias consecutivas no corpo';
  }
  // Evita publicar biografias de autores, embeds e manchetes promocionais como se fossem notícia.
  if (paragrafos.some(t => /(?:formou-se em jornalismo.*iniciou a carreira|(?:p[oó]s-graduanda em literatura).{0,160}rep[oó]rter da)/i.test(t))) {
    return 'biografia de jornalista da fonte misturada ao texto';
  }
  if (paragrafos.some(t => /^Jornalista formad[oa] pel[oa] (?:Universidade|Faculdade).{0,220}\b(?:atuou|[eé] rep[oó]rter)\b/i.test(t))) {
    return 'biografia acadêmica de jornalista da fonte misturada ao texto';
  }
  if (paragrafos.some(t => /\bse formou em jornalismo\b.{0,220}\b(?:atuou (?:no|na)|(?:[eé]|atualmente,?\s*[eé]) rep[oó]rter (?:no|na))\b/i.test(t))) {
    return 'biografia de jornalista da fonte no corpo da reportagem';
  }
  if (paragrafos.some(t => /^Ap[oó]s o maior sell-off da hist[oó]ria recente do mercado brasileiro/i.test(t))) {
    return 'chamada de análise financeira de outra matéria no corpo';
  }
  if (paragrafos.some(t => /^(?:Um post compartilhado por|Ver essa foto no Instagram|View this post on Instagram)\b/i.test(t))) {
    return 'crédito de embed de rede social copiado da fonte';
  }
  if (paragrafos.some(t => /^Juros mais altos e incertezas fiscais refor[cç]am busca por bancos mais defensivos/i.test(t))) {
    return 'manchete financeira de outra matéria incorporada ao texto';
  }
  // Resíduos específicos de páginas de origem: links de posts, chamadas e créditos soltos.
  if (paragrafos.some(t => /https?:\/\/(?:t\.co|pic\.twitter\.com|twitter\.com|x\.com)\//i.test(t))) {
    return 'link de rede social copiado da fonte no corpo';
  }
  if (paragrafos.some(t => /(?:^|\s)Leia Mais\s*$/i.test(t))) {
    return 'chamada Leia Mais copiada da fonte';
  }
  if (paragrafos.some(t => /^Fonte:\s*\S/i.test(t))) {
    return 'crédito ou legenda de fonte isolado no corpo';
  }
  if (paragrafos.some(t => /^Confira mais conte[uú]dos sobre an[aá]lise t[eé]cnica no IM Trader/i.test(t))) {
    return 'chamada comercial da fonte no corpo';
  }
  if (paragrafos.some(t => /formul[aá]rio de cadastro alertas gr[aá]tis do poder360|concordo com os termos da lgpd.{0,60}inscreva-se/i.test(t))) {
    return 'formulário de cadastro do portal de origem incorporado à notícia';
  }
  if (paragrafos.some(t => /^J[aá] leu todas as notas e reportagens da coluna hoje/i.test(t) || /Acesse a coluna do Metr[oó]poles/i.test(t))) {
    return 'chamada promocional da coluna de origem no corpo';
  }
  const ultimo = paragrafos.at(-1) || '';
  if (ultimo.length >= 120 && !/[.!?…][”"'\])]?$/u.test(ultimo)) {
    return 'último parágrafo aparentemente truncado';
  }
  if (ultimo.length >= 45 && ultimo.length <= 120 &&
      !/[.!?…][”"'\])]?$/u.test(ultimo) &&
      /\b(desembarca|aparece|posa|discursa|na imagem|ao lado|na chegada|chega)\b/i.test(ultimo)) {
    return 'legenda fotográfica solta no fim da matéria';
  }
  return null;
}

function validarReportagem(p) {
  const r = p?.reportagem;
  if (!r || typeof r !== 'object') return 'sem reportagem reapurada';
  // Retirada editorial desta coluna específica. Não reintroduzir a cópia pelo fluxo automático.
  const fonteRetirada = /^https:\/\/(?:www\.)?agazeta\.com\.br\/colunas\/vitor-vogas\/dobro-a-aposta-pazolini-se-afastara-do-bolsonarismo-alias-ja-esta-a-faze-lo-1226\/?(?:[?#]|$)/i;
  if (String(p.id || '') === '244b02592febe284' || String(r.slug || '') === 'dobro-a-aposta-pazolini-se-afastara-do-bolsonarismo-alias-ja-esta-a-faze-lo' || [r.fonteUrl, p.urlFonte].some(url => fonteRetirada.test(String(url || '').trim()))) {
    return 'fonte retirada por decisão editorial';
  }

  const conteudo = String(r.conteudo || '').trim();
  const resumo = String(r.resumo || '').trim();
  const titulo = String(r.titulo || p.titulo || '').trim();
  const imagem = String(r.imagem || '').trim();
  const fonteUrl = String(r.fonteUrl || p.urlFonte || '').trim();
  const adicionais = fontesValidas(r.fontesAdicionais || []);
  const palavras = contarPalavras(conteudo);
  const paragrafos = (conteudo.match(/<p\b/gi) || []).length;
  const subtitulos = (conteudo.match(/<h2\b/gi) || []).length;

  if (!titulo || titulo.length < 20) return 'título insuficiente';
  if (/&(?:amp;)?(?:quot|apos|lt|gt|nbsp|#\d+|#x[0-9a-f]+);/i.test(titulo + ' ' + resumo)) return 'entidade HTML não decodificada em título/resumo';
  if (/\|?\s*(cnn brasil|blogs\s*\||folha de s\.?paulo|o globo|estad[aã]o|veja)/i.test(titulo)) return 'título ainda contém marca da fonte';
  if (/\|\s*g1\s*$/i.test(titulo)) return 'título ainda contém marca da fonte';
  if (/(?:\s*[-–—|]\s*)(?:BBC(?: News)? Brasil|G1|Jovem Pan)\s*$/i.test(titulo)) return 'título ainda contém marca da fonte';
  if (/(?:^|-)g1$/i.test(String(r.slug || ''))) return 'slug ainda contém marca da fonte';
  if (/blogs-cnn-brasil|cnn-brasil$/i.test(String(r.slug || ''))) return 'slug ainda contém marca da fonte';
  if (!resumo || resumo.length < 80) return 'resumo/subtítulo insuficiente';
  if (/\bLeia no (?:Poder360|InfoMoney|G1|CNN Brasil|UOL)\b/i.test(resumo)) return 'resumo contém divulgação do portal de origem';
  if (!imagemValida(imagem)) return 'imagem inválida: exige arte própria em img.noticiaes.com.br/lapis/ ou noticiaes.com.br/imagens/lapis/';
  if (r.redacaoPropria !== true) return 'redacaoPropria precisa ser true';
  if (String(r.origemTexto || '') !== 'redacao-noticia-es') return 'origemTexto inválida';
  if (!/^https:\/\//i.test(fonteUrl)) return 'fonte principal inválida';
  if (adicionais.length < 2) return 'menos de duas fontes adicionais';
  if (palavras < 400) return `texto curto: ${palavras} palavras`;
  if (paragrafos < 7) return `estrutura curta: ${paragrafos} parágrafos`;
  const contaminacao = detectarContaminacaoEditorial(conteudo);
  if (contaminacao) return contaminacao;
  if (subtitulos < 2) return `estrutura sem subtítulos suficientes: ${subtitulos}`;
  const h2s = [...conteudo.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)].map(m => textoPuro(m[1]));
  if (h2s.some(h => h.split(/\s+/).filter(Boolean).length < 4)) return 'intertítulo com menos de 4 palavras';
  if (h2s.some(h => /\b(de|da|do|das|dos|em|no|na|para|com|por|que|se|contra|sobre|entre|uma|um|o|a|estar|fazer|tem|ter|ser|vai|pode|deve|chegar|cheguei|publicar|analisar|avaliar|investigar|decidir|apurar|abrir|designar|encaminhar|filiado|ligado)$/i.test(h))) return 'intertítulo truncado';
  if (h2s.some(h => /^(Contexto|Desdobramentos?|Mais informações|Detalhes da notícia|Próximos passos)$/i.test(h))) return 'intertítulo genérico proibido';
  if (!aeoValido(r.aeo)) return 'AEO incompleto';
  if (/capit[aã]o\s+assum[cç][aã]o/i.test(JSON.stringify(r.aeo || []))) return 'Capitão Assumção não pode aparecer no AEO nesta fase';
  if (/entrou na fila automática|o que se sabe até agora|seguirá atualizando a cobertura/i.test(conteudo)) return 'modelo de nota curta detectado';
  const primeiroParagrafo = textoPuro(conteudo.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '');
  if (/formado em jornalismo|editor-assistente|colunista da|\bblogs\b/i.test(primeiroParagrafo)) return 'lead contaminado por biografia da fonte';
  if (/\/colunas\//i.test(fonteUrl) && /^(?:Sou|Meu|Minha|Acredito|Eu)\b/i.test(primeiroParagrafo)) return 'coluna opinativa da fonte na primeira pessoa exige reescrita autoral';
  // Artigos pessoais de terceiros não podem ser assinados automaticamente pela Redação Notícia ES.
  if (/\/(?:artigos|opiniao|opini[aã]o)\//i.test(fonteUrl) &&
      /\b(?:vivi|minha amiga|meu amigo|conheci|dedico (?:esse|este) artigo)\b/i.test(textoPuro(conteudo))) {
    return 'artigo pessoal de terceiro exige revisão de autoria e reescrita';
  }
  if (/Você quer ficar por dentro das notícias mais importantes e receber notificações em tempo real|Eu quero!/i.test(textoPuro(conteudo) + ' ' + JSON.stringify(r.aeo || []))) {
    return 'chamada promocional da fonte detectada';
  }
  // Análises financeiras importadas podem trazer opiniões em primeira pessoa do analista da fonte.
  // Exigir revisão e atribuição antes de publicar essas avaliações como texto da redação.
  const textoAnalise = textoPuro(conteudo);
  const marcasPrimeiraPessoa = textoAnalise.match(/\b(?:observo|considero|acompanho|avalio|identifico|verifico|vejo)\b/gi) || [];
  if (String(r.categoria || p.categoria) === 'Economia' &&
      /(?:gr[aá]fico de (?:15|60) minutos|m[eé]dias m[oó]veis)/i.test(textoAnalise) &&
      marcasPrimeiraPessoa.length >= 2) {
    return 'análise financeira em primeira pessoa da fonte exige reescrita e atribuição';
  }
  if (/(?:^|[\s—-])Foto:\s*\S/i.test(primeiroParagrafo)) return 'lead contaminado por legenda da fonte';
  if (String(r.categoria || p.categoria) === 'Política Nacional' && /\b(lua|fotografar|celular|zoom [óo]ptico|nvidia|chip|semiconductor|semicondutor)\b/i.test(textoPuro(conteudo))) return 'classificação incompatível com Política Nacional';
  if (/<h2[^>]*>\s*(Contexto|Desdobramentos?)\s*<\/h2>/i.test(conteudo)) return 'intertítulo genérico proibido';
  // Barreira final: nenhum parágrafo pode ser chamada/propaganda/perfil de outro site.
  const residuos = paragrafosResiduo(conteudo);
  if (residuos.length) return `resíduo de outro site no texto: "${residuos[0].replace(/<[^>]+>/g, '').trim().slice(0, 80)}"`;
  const aeoResiduo = (Array.isArray(r.aeo) ? r.aeo : []).find((x) => residuoDaFonte((x && x.resposta) || ''));
  if (aeoResiduo) return `resíduo de outro site no "Em resumo": "${String(aeoResiduo.resposta).slice(0, 80)}"`;
  if (TRECHOS_RESIDUO.some((re) => { re.lastIndex = 0; return re.test(conteudo); })) return 'trecho promocional de outro site grudado em parágrafo';
  if (/Clique aqui e receba em primeira m[aã]o|Coluna Vitor Vogas pelo Whatsapp|mais de \d+ reportagens e an[aá]lises publicadas|um jornalismo profissional que fiscaliza|copiar link/i.test(textoPuro(conteudo) + ' ' + JSON.stringify(r.aeo || []))) return 'resíduo promocional da fonte detectado';
  if (/Leia também:|pic\.twitter\.com\/|Você tem \d+ acessos por dia|Assinantes podem liberar \d+ acessos por dia|Jornalista, pós-graduad[oa]|Jornalista formad[oa] pel[oa] C[aá]sper L[ií]bero|Informa[cç][oõ]es, an[aá]lises e recomenda[cç][oõ]es que valem dinheiro|Índices futuros dos EUA recuam, com destaque para Nasdaq|Graduad[oa] em jornalismo|Salvar meus dados neste navegador|Assista acima|receba no seu e-?mail as not[ií]cias|frequ[eê]ncia de envio\s*:?\s*di[aá]ri[oa]|a reportagem (?:enviou|procurou|tentou contato|aguarda retorno)\b|A reportagem de [^.!?]{0,100} tenta localizar (?:a |o )?defesa/i.test(textoPuro(conteudo))) return 'resíduo da fonte detectado';
  if (/formul[aá]rio de cadastro alertas gr[aá]tis do poder360|concordo com os termos da lgpd.{0,60}inscreva-se/i.test(textoPuro(conteudo) + ' ' + JSON.stringify(r.aeo || []))) return 'formulário promocional da fonte detectado';
  if (/&(?:amp;)?(?:ccedil|atilde|aacute|eacute|iacute|oacute|uacute|ecirc|ocirc|ordf|ordm|acirc|otilde|agrave|ldquo|rdquo|lsquo|rsquo|egrave|ugrave);/i.test(conteudo)) return 'entidade HTML quebrada';
  return null;
}

const lote = JSON.parse(await fs.readFile(lotePath, 'utf8'));
const candidatas = Array.isArray(lote.candidatas) ? lote.candidatas : [];
if (!candidatas.length) {
  console.log('Nenhuma candidata no lote.');
  process.exit(0);
}

// Duplicatas: nenhuma matéria pode repetir slug ou título já publicado
// (acervo de dados + páginas m/) nem outra da mesma rodada.
const normalizarTitulo = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const slugsPublicados = new Set();
const titulosPublicados = new Set();
try {
  for (const f of await fs.readdir(path.join(raiz, 'm'))) if (f.endsWith('.html')) slugsPublicados.add(f.slice(0, -5));
} catch {}
for (const f of await fs.readdir(raiz)) {
  if (!/^(?:auto-redacao-.*|noticias|editorial.*|opiniao|fe-sociedade.*|manual-.*)\.js$/.test(f)) continue;
  const txt = await fs.readFile(path.join(raiz, f), 'utf8');
  for (const m of txt.matchAll(/\bslug:\s*"((?:[^"\\]|\\.)*)"/g)) slugsPublicados.add(m[1]);
  for (const m of txt.matchAll(/\btitulo:\s*"((?:[^"\\]|\\.)*)"/g)) titulosPublicados.add(normalizarTitulo(m[1].replace(/\\"/g, '"')));
}

const publicaveis = [];
const contagemPorCategoria = new Map();
for (const p of candidatas) {
  const motivo = validarReportagem(p);
  if (motivo) {
    console.log(`[redator] pula ${p.id || 'sem-id'}: ${motivo}`);
    continue;
  }
  const tituloCandidato = String(p.reportagem.titulo || p.titulo || '').trim();
  const slugCandidato = slugify(p.reportagem.slug || tituloCandidato) || `noticia-${p.id}`;
  if (slugsPublicados.has(slugCandidato)) {
    console.log(`[redator] pula ${p.id || 'sem-id'}: slug já publicado (${slugCandidato})`);
    continue;
  }
  if (titulosPublicados.has(normalizarTitulo(tituloCandidato))) {
    console.log(`[redator] pula ${p.id || 'sem-id'}: título já publicado (${tituloCandidato})`);
    continue;
  }
  const categoria = String(p?.reportagem?.categoria || p?.categoria || '').trim();
  const usados = contagemPorCategoria.get(categoria) || 0;
  if (usados >= 3) {
    console.log(`[redator] pula ${p.id || 'sem-id'}: teto de 3 matérias em ${categoria}`);
    continue;
  }
  publicaveis.push(p);
  slugsPublicados.add(slugCandidato);
  titulosPublicados.add(normalizarTitulo(tituloCandidato));
  contagemPorCategoria.set(categoria, usados + 1);
  if (publicaveis.length === 11) break;
}

if (!publicaveis.length) {
  console.error('[redator] Nenhuma reportagem completa e reapurada disponível. Rodada inválida.');
  console.error('[redator] diagnosticoReapuracao=', JSON.stringify(lote?.diagnosticoReapuracao || {}));
  process.exit(candidatas.length ? 4 : 0);
}

if (publicaveis.length >= 2) {
  const categoriasRodada = new Set(publicaveis.map(p => String(p?.reportagem?.categoria || p?.categoria || '').trim()).filter(Boolean));
  if (categoriasRodada.size < 2) {
    console.error('[redator] Rodada bloqueada: mais de uma matéria válida, mas apenas uma editoria representada.');
    process.exit(5);
  }
}


await fs.mkdir(pendentesDir, { recursive: true });
const agora = new Date();
const carimbo = stamp(agora);
const nomeArquivo = `auto-redacao-${carimbo}.js`;
const varName = `noticiasAutoRedacao${carimbo.replace(/-/g, '')}`;
const iso = agora.toISOString();
const dia = dataLocal(agora);

const artigos = publicaveis.map((p, i) => {
  const r = p.reportagem;
  const titulo = String(r.titulo || p.titulo).trim();
  const slug = slugify(r.slug || titulo) || `noticia-${p.id}`;
  const imagem = String(r.imagem || '').trim();
  const fonteNome = String(r.fonteNome || p.fonteNome || 'Fonte principal').trim();
  const fonteUrl = String(r.fonteUrl || p.urlFonte || '').trim();
  const adicionais = fontesValidas(r.fontesAdicionais || []);
  const entidades = Array.isArray(r.entidades) ? r.entidades.slice(0, 20) : [];
  const aeo = Array.isArray(r.aeo) ? r.aeo.slice(0, 8) : [];
  const id = Number(`${carimbo.replace(/\D/g, '').slice(2)}${String(i + 1).padStart(2, '0')}`);

  return `  {\n    id: ${id},\n    pautaId: ${js(p.id)},\n    slug: ${js(slug)},\n    titulo: ${js(titulo)},\n    categoria: ${js(r.categoria || p.categoria)},\n    data: ${js(r.data || dia)},\n    imagem: ${js(imagem)},\n    resumo: ${js(r.resumo)},\n    conteudo: ${js(r.conteudo)},\n    autor: 'Redação Notícia ES',\n    fonteNome: ${js(fonteNome)},\n    fonteUrl: ${js(fonteUrl)},\n    fontesAdicionais: ${JSON.stringify(adicionais)},\n    entidades: ${JSON.stringify(entidades)},\n    aeo: ${JSON.stringify(aeo)},\n    redacaoPropria: true,\n    origemTexto: 'redacao-noticia-es',\n    automatico: true,\n    publicadoEm: ${js(iso)}\n  }`;
});

const shard = `const ${varName} = [\n${artigos.join(',\n')}\n];\nif (typeof noticias !== 'undefined') noticias.unshift(...${varName});\n`;
await fs.writeFile(path.join(raiz, nomeArquivo), shard, 'utf8');

let manifest = await fs.readFile(manifestPath, 'utf8');
const marcador = 'const noticiasAutoArquivos = [';
if (!manifest.includes(nomeArquivo)) {
  manifest = manifest.replace(marcador, `${marcador}\n  ${JSON.stringify(nomeArquivo)},`);
}
await fs.writeFile(manifestPath, manifest, 'utf8');

for (const p of publicaveis) {
  const r = p.reportagem;
  const slugPublicado = slugify(r.slug || r.titulo || p.titulo) || `noticia-${p.id}`;
  const recibo = {
    pautaId: p.id,
    slugPublicado,
    fonteUrl: String(r.fonteUrl || p.urlFonte || ''),
    publicadaEm: iso
  };
  await fs.writeFile(
    path.join(pendentesDir, `${p.id}-${carimbo}.json`),
    JSON.stringify(recibo, null, 2) + '\n',
    'utf8'
  );
}

console.log(`[redator] publicou ${publicaveis.length} reportagem(ns) completa(s) em ${nomeArquivo}.`);
