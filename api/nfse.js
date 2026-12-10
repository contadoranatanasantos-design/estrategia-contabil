// Estratégia Contábil — ponte entre o sistema e a API oficial da NFS-e Nacional (Sefin Nacional).
//
// Como funciona (nada sai daqui sem a Natana clicar em "Emitir" no sistema):
//   1. O sistema manda o login dela (token) e o número da nota preparada.
//   2. Com ESSE login, esta função lê no Supabase a nota, o perfil, o tomador e o certificado A1 do cliente.
//      Nenhuma senha ou segredo fica guardado no Vercel.
//   3. Monta a DPS no leiaute oficial v1.01, assina com o A1 do cliente e envia para a Receita (mTLS).
//   4. Devolve o número e a chave da nota (ou o erro exato que a Receita apontou).
//
// Fontes oficiais (pasta NFSE_API\documentacao_oficial): Anexo I leiaute DPS v1.01, XSD v1.01,
// manual da API dos contribuintes, página "APIs - Prod. Restrita e Produção" do gov.br/nfse.

const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');
const forge = require('node-forge');

const SB_URL = 'https://kkfejhkxxgcyfdqjlysg.supabase.co';
const SB_KEY = 'sb_publishable_KyMX7Ju85qr8Cq8IGpVfcg_Zl_isWEP';
const VER_APLIC = 'EstrategiaContabil-1';
const AMBIENTES = {
  // Produção restrita = ambiente oficial de TESTES da Receita (nota sem valor fiscal).
  restrita: { tpAmb: '2', sefin: 'https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional', adn: 'https://adn.producaorestrita.nfse.gov.br' },
  producao: { tpAmb: '1', sefin: 'https://sefin.nfse.gov.br/SefinNacional', adn: 'https://adn.nfse.gov.br' }
};
const SERIE_TESTE = '900'; // série usada só nos testes, para não gastar a numeração de verdade

class ErroNfse extends Error {
  constructor(msg, status = 400, extra = {}) { super(msg); this.status = status; Object.assign(this, extra); }
}

// ---------- Utilidades de texto ----------
const dig = s => String(s == null ? '' : s).replace(/\D/g, '');
function esc(s) { // escape de texto igual ao da canonicalização C14N
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
}
function limpo(s, max) { // tira quebras estranhas e espaços duplos; corta no tamanho do leiaute
  const t = String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[ \t]+/g, ' ').trim();
  return max ? t.slice(0, max) : t;
}
function tag(nome, valor) { return valor === undefined || valor === null || valor === '' ? '' : `<${nome}>${esc(valor)}</${nome}>`; }
function grupo(nome, conteudo) { return conteudo ? `<${nome}>${conteudo}</${nome}>` : ''; }
function dinheiro(v) {
  const n = Math.round(Number(v) * 100);
  if (!Number.isFinite(n) || n <= 0) throw new ErroNfse('Valor da nota inválido.');
  return (n / 100).toFixed(2);
}

// Data e hora de Maceió (UTC-3, sem horário de verão). Um minuto para trás evita o erro E0008
// (a hora da DPS não pode ser depois da hora do processamento na Receita).
function agoraMaceio() {
  const d = new Date(Date.now() - 60 * 1000 - 3 * 3600 * 1000);
  const iso = d.toISOString().slice(0, 19);
  return { dhEmi: iso + '-03:00', data: iso.slice(0, 10) };
}

// ---------- Montagem da DPS (leiaute v1.01) ----------
// dados = { tpAmb, serie, nDPS, cLocEmi, prestador:{cnpj, im, regime}, tomador:{...}, servico:{cTribNac, cTribMun, cNBS, descricao},
//           valor, pTotTribSN, enviarIM }
function idDps(d) {
  return 'DPS' + d.cLocEmi + '2' + dig(d.prestador.cnpj).padStart(14, '0') + String(d.serie).padStart(5, '0') + String(d.nDPS).padStart(15, '0');
}

function montarInfDps(d) {
  const p = d.prestador, t = d.tomador, s = d.servico;
  const mei = p.regime === 'MEI';
  if (!/^\d{7}$/.test(d.cLocEmi)) throw new ErroNfse('Código IBGE do município do cliente inválido.');
  if (dig(p.cnpj).length !== 14) throw new ErroNfse('CNPJ do cliente inválido.');
  if (dig(t.cnpj).length !== 14) throw new ErroNfse('CNPJ do tomador inválido.');
  if (dig(t.cnpj) === dig(p.cnpj)) throw new ErroNfse('O tomador não pode ser o próprio cliente.');
  if (!/^\d{7}$/.test(dig(t.cMun)) || !/^\d{8}$/.test(dig(t.cep))) throw new ErroNfse('Endereço do tomador incompleto (código do município ou CEP).');
  if (!limpo(t.logradouro) || !limpo(t.bairro)) throw new ErroNfse('Endereço do tomador incompleto (logradouro ou bairro).');
  if (!/^\d{6}$/.test(s.cTribNac)) throw new ErroNfse('Código de tributação nacional inválido.');
  if (s.cTribMun && !/^\d{3}$/.test(s.cTribMun)) throw new ErroNfse('Código de tributação municipal inválido.');
  if (s.cNBS && !/^\d{9}$/.test(s.cNBS)) throw new ErroNfse('Código NBS inválido.');
  // ISS retido pelo tomador (ex.: órgão público). Anexo I: E0583 = MEI não pode ter retenção;
  // E0621/E0628 = ME/EPP com retenção informa pAliq (mínimo 1,8%); E0595 = máximo 5%.
  const retido = !!d.issRetido;
  if (retido && mei) throw new ErroNfse('MEI não pode ter ISS retido (regra E0583 da Receita). Desmarque "retém o ISS" no tomador ou emita fora do sistema.');
  if (retido && !(Number(d.pAliqIss) >= 1.8 && Number(d.pAliqIss) <= 5)) throw new ErroNfse('ISS retido: informe no perfil do cliente a alíquota do ISS (entre 1,80% e 5,00%).');
  const novo = d.leiaute === 'novo';
  const desc = limpo(s.descricao, 2000);
  if (!desc) throw new ErroNfse('A descrição do serviço está vazia.');
  const { dhEmi, data } = d.agora || agoraMaceio();

  const prest =
    tag('CNPJ', dig(p.cnpj)) +
    (d.enviarIM && limpo(p.im) ? tag('IM', limpo(p.im, 15)) : '') +
    // E0121: quando o emitente é o próprio prestador, o nome NÃO vai na DPS.
    grupo('regTrib',
      tag('opSimpNac', mei ? '2' : '3') +
      (mei ? '' : tag('regApTribSN', '1')) +   // E0166: ME/EPP informa o regime de apuração (1 = tudo pelo Simples)
      tag('regEspTrib', '0'));                  // E0175: sem regime especial

  const toma =
    tag('CNPJ', dig(t.cnpj)) +
    tag('xNome', limpo(t.nome, 300)) +
    grupo('end',                                 // E0235: tomador com CNPJ exige endereço nacional
      grupo('endNac', tag('cMun', dig(t.cMun)) + tag('CEP', dig(t.cep))) +
      tag('xLgr', limpo(t.logradouro, 255)) +
      tag('nro', limpo(t.numero, 60) || 'S/N') +
      tag('xCpl', limpo(t.complemento, 156)) +
      tag('xBairro', limpo(t.bairro, 60)));

  const serv =
    grupo('locPrest', tag('cLocPrestacao', d.cLocEmi)) +   // regra dela: local = município do prestador
    // Ordem do cServ muda conforme o leiaute (ver LEIAUTE_POR_AMBIENTE):
    //   novo (produção restrita 24/11/2026): cTribNac, cTribMun, cNBS, cIntContrib, xDescServ
    //   antigo (produção 09/02/2026):        cTribNac, cTribMun, xDescServ, cNBS, cIntContrib
    grupo('cServ', tag('cTribNac', s.cTribNac) + tag('cTribMun', s.cTribMun) +
      (novo ? tag('cNBS', s.cNBS) + tag('xDescServ', desc) : tag('xDescServ', desc) + tag('cNBS', s.cNBS)));

  const valores =
    grupo('vServPrest', tag('vServ', dinheiro(d.valor))) +
    grupo('trib',
      // tributável; tpRetISSQN 1 = não retido (sem pAliq, regra 509 do Anexo I); 2 = retido pelo tomador (com pAliq, regras 508/510)
      grupo('tribMun', tag('tribISSQN', '1') + (retido ? tag('tpRetISSQN', '2') + tag('pAliq', Number(d.pAliqIss).toFixed(2)) : tag('tpRetISSQN', '1'))) +
      grupo('totTrib', mei ? tag('indTotTrib', '0')                      // E0710: MEI não informa pTotTribSN
                           : tag('pTotTribSN', Number(d.pTotTribSN).toFixed(2)))); // E0712: ME/EPP não informa indTotTrib

  const corpo =
    tag('tpAmb', d.tpAmb) + tag('dhEmi', dhEmi) + tag('verAplic', VER_APLIC) +
    tag('serie', String(d.serie)) + tag('nDPS', String(d.nDPS)) + tag('dCompet', data) +
    // Leiaute novo (produção restrita 24/11/2026, com grupos IBSCBS):
    //   finNFSe obrigatório depois de tpEmit (0 = NFS-e regular);
    //   indDest obrigatório depois de toma (0 = o destinatário é o próprio tomador).
    // Leiaute antigo (produção 09/02/2026): esses dois campos NÃO existem.
    tag('tpEmit', '1') + (novo ? tag('finNFSe', '0') : '') + tag('cLocEmi', d.cLocEmi) +
    grupo('prest', prest) + grupo('toma', toma) + (novo ? tag('indDest', '0') : '') + grupo('serv', serv) + grupo('valores', valores);
  return { id: idDps(d), corpo, dhEmi, dCompet: data };
}

// ---------- Assinatura XMLDSig (enveloped, C14N, RSA-SHA256) ----------
const NS_NFSE = 'http://www.sped.fazenda.gov.br/nfse';
const NS_DS = 'http://www.w3.org/2000/09/xmldsig#';
const C14N = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';

function assinarDps(info, chave) {
  // Forma canônica do infDPS: ele herda o xmlns do <DPS>, e a C14N escreve a declaração nele.
  const infCanon = `<infDPS xmlns="${NS_NFSE}" Id="${info.id}">${info.corpo}</infDPS>`;
  const digest = crypto.createHash('sha256').update(infCanon, 'utf8').digest('base64');
  const signedInfoInterno =
    `<CanonicalizationMethod Algorithm="${C14N}"></CanonicalizationMethod>` +
    `<SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></SignatureMethod>` +
    `<Reference URI="#${info.id}"><Transforms>` +
    `<Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></Transform>` +
    `<Transform Algorithm="${C14N}"></Transform></Transforms>` +
    `<DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></DigestMethod>` +
    `<DigestValue>${digest}</DigestValue></Reference>`;
  const signedInfoCanon = `<SignedInfo xmlns="${NS_DS}">${signedInfoInterno}</SignedInfo>`;
  const assinatura = crypto.createSign('RSA-SHA256').update(signedInfoCanon, 'utf8').sign(chave.keyPem, 'base64');
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<DPS xmlns="${NS_NFSE}" versao="1.01"><infDPS Id="${info.id}">${info.corpo}</infDPS>` +
    `<Signature xmlns="${NS_DS}"><SignedInfo>${signedInfoInterno}</SignedInfo>` +
    `<SignatureValue>${assinatura}</SignatureValue>` +
    `<KeyInfo><X509Data><X509Certificate>${chave.certB64}</X509Certificate></X509Data></KeyInfo></Signature></DPS>`;
}

// ---------- Certificado A1 (.pfx) ----------
function lerPfx(buffer, senha) {
  let p12, asn1;
  try {
    asn1 = forge.asn1.fromDer(forge.util.createBuffer(buffer.toString('binary')));
  } catch (e) {
    throw new ErroNfse(`O arquivo guardado não é um certificado .pfx válido (${buffer.length} bytes). Anexe o arquivo do certificado de novo.`);
  }
  // Tenta a senha como foi guardada e, se não abrir, sem espaços no começo/fim (comum quando a senha é colada).
  const tentativas = [...new Set([senha || '', String(senha || '').trim()])];
  let ultimoErro;
  for (const s of tentativas) {
    try { p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, s); break; } catch (e) { ultimoErro = e; }
  }
  if (!p12) {
    const msg = String(ultimoErro && ultimoErro.message || ultimoErro);
    if (!senha) throw new ErroNfse('Este certificado está SEM SENHA guardada no sistema. Abra a tela Certificado Digital (ou o Perfil do cliente), clique no certificado e preencha a senha.');
    if (/password|MAC/i.test(msg)) throw new ErroNfse('A senha guardada no sistema NÃO abre este certificado. Confira a senha na tela Certificado Digital (ou no Perfil do cliente) e salve de novo.');
    throw new ErroNfse(`Não consegui ler este certificado A1 (${msg}).`);
  }
  const keys = [].concat(...[forge.pki.oids.pkcs8ShroudedKeyBag, forge.pki.oids.keyBag].map(t => p12.getBags({ bagType: t })[t] || []));
  const certs = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  if (!keys.length || !certs.length) throw new ErroNfse('O arquivo do certificado não tem a chave privada.');
  const key = keys[0].key;
  // O certificado do titular é o que corresponde à chave privada.
  const titular = certs.find(c => c.cert && c.cert.publicKey && c.cert.publicKey.n && c.cert.publicKey.n.equals(key.n)) || certs[0];
  const cert = titular.cert;
  const cadeia = certs.filter(c => c !== titular).map(c => forge.pki.certificateToPem(c.cert));
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
  const cnSujeito = (cert.subject.getField('CN') || {}).value || '';
  return {
    keyPem: forge.pki.privateKeyToPem(key),
    certPem: forge.pki.certificateToPem(cert),
    cadeiaPem: cadeia.join(''),
    certB64: forge.util.encode64(der),
    validoDe: cert.validity.notBefore,
    validoAte: cert.validity.notAfter,
    titular: cnSujeito,
    cnpj: (cnSujeito.match(/:(\d{14})\s*$/) || [])[1] || null
  };
}

// ---------- Chamadas HTTPS com o certificado do cliente (mTLS) ----------
function chamar(url, { method = 'GET', body = null, chave, accept = 'application/json', timeout = 45000, tls12 = false }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers = { Accept: accept };
    if (body) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(body); }
    const req = https.request({
      method, hostname: u.hostname, path: u.pathname + u.search, headers,
      key: chave.keyPem, cert: chave.certPem + chave.cadeiaPem, timeout,
      ...(tls12 ? { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' } : {})
    }, res => {
      const partes = [];
      res.on('data', c => partes.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(partes) }));
    });
    req.on('timeout', () => req.destroy(new Error('TEMPO_ESGOTADO')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
function json(r) { try { return JSON.parse(r.buffer.toString('utf8') || '{}'); } catch (e) { return { texto: r.buffer.toString('utf8').slice(0, 1000) }; } }
function errosDa(resp) {
  const lista = resp.erros || resp.Erros || resp.erro || resp.Erro || [];
  return (Array.isArray(lista) ? lista : [lista]).filter(Boolean).map(e => ({
    codigo: e.Codigo || e.codigo || '', descricao: e.Descricao || e.descricao || e.mensagem || '', complemento: e.Complemento || e.complemento || ''
  }));
}
function textoErros(lista) { return lista.map(e => `${e.codigo} ${e.descricao}${e.complemento ? ' (' + e.complemento + ')' : ''}`.trim()).join(' | '); }
function campoXml(xml, nome) { const m = String(xml).match(new RegExp(`<${nome}>([^<]*)</${nome}>`)); return m ? m[1] : null; }

async function enviarDps(amb, xmlAssinado, chave) {
  const corpo = JSON.stringify({ dpsXmlGZipB64: zlib.gzipSync(Buffer.from(xmlAssinado, 'utf8')).toString('base64') });
  const r = await chamar(`${AMBIENTES[amb].sefin}/nfse`, { method: 'POST', body: corpo, chave });
  const resp = json(r);
  if (r.status >= 200 && r.status < 300 && (resp.chaveAcesso || resp.ChaveAcesso)) {
    const xmlNfse = resp.nfseXmlGZipB64 ? zlib.gunzipSync(Buffer.from(resp.nfseXmlGZipB64, 'base64')).toString('utf8') : '';
    return { ok: true, chave: resp.chaveAcesso || resp.ChaveAcesso, numero: campoXml(xmlNfse, 'nNFSe'), xmlNfse, alertas: resp.alertas || resp.Alertas || [] };
  }
  return { ok: false, http: r.status, erros: errosDa(resp), bruto: resp };
}

// PDF (DANFSe) pelo ADN. Devolve { b64 } ou { motivo } para a tela mostrar o que a Receita respondeu.
async function baixarDanfseDetalhe(amb, chaveAcesso, chave) {
  try {
    const r = await chamar(`${AMBIENTES[amb].adn}/danfse/${chaveAcesso}`, { chave, accept: 'application/pdf', timeout: 30000 });
    if (r.status === 200 && r.buffer.slice(0, 4).toString() === '%PDF') return { b64: r.buffer.toString('base64') };
    const txt = r.buffer.toString('utf8').replace(/\s+/g, ' ').slice(0, 300);
    return { motivo: `a Receita respondeu HTTP ${r.status}${txt ? ': ' + txt : ''}` };
  } catch (e) { return { motivo: e.message === 'TEMPO_ESGOTADO' ? 'a Receita demorou mais de 30 segundos' : 'falha de conexão (' + e.message + ')' }; }
}
async function baixarDanfse(amb, chaveAcesso, chave) { return (await baixarDanfseDetalhe(amb, chaveAcesso, chave)).b64 || null; }

// DPS já virou nota? (HEAD /dps/{id}) — usado antes de reenviar, para nunca emitir em dobro.
async function dpsJaEmitida(amb, id, chave) {
  const r = await chamar(`${AMBIENTES[amb].sefin}/dps/${id}`, { method: 'HEAD', chave, timeout: 20000 });
  if (r.status === 200) {
    const g = await chamar(`${AMBIENTES[amb].sefin}/dps/${id}`, { chave, timeout: 20000 });
    const j = json(g);
    return { emitida: true, chave: j.chaveAcesso || j.ChaveAcesso || null };
  }
  if (r.status === 404) return { emitida: false };
  throw new ErroNfse(`Não consegui confirmar na Receita se a nota anterior foi emitida (HTTP ${r.status}). Nada foi reenviado.`, 409);
}
// A nota que a Receita achou com este número de DPS é mesmo a nota que estamos emitindo?
// Confere valor do serviço e CNPJ do tomador. Se não bater, o número foi usado antes por outra nota do cliente
// (outro programa, nota antiga) e NÃO pode ser tratado como "esta nota já saiu".
function mesmaNota(xmlNfse, e, dados) {
  const xml = String(xmlNfse || '');
  const vServ = Number(campoXml(xml, 'vServ'));
  const toma = (xml.match(/<toma>[\s\S]*?<(?:CNPJ|CPF)>(\d+)<\/(?:CNPJ|CPF)>/) || [])[1] || '';
  return Math.abs(vServ - Number(e.valor)) < 0.005 && toma === dig(dados.tomador.cnpj);
}
// Reserva o próximo número de DPS que a Receita ainda não conhece (pula os já usados por outros programas).
// Só CONSULTA a Receita; nada é emitido aqui.
async function reservarNdpsLivre(token, e, dados, serie, chave) {
  for (let i = 0; i < 40; i++) {
    const n = await sb(token, 'rpc/reservar_ndps', { method: 'POST', body: { p_cliente: e.cliente_id } });
    if (!n) throw new ErroNfse('Não consegui reservar o número da DPS (perfil do cliente).');
    const ja = await dpsJaEmitida('producao', idDps({ cLocEmi: dados.cLocEmi, prestador: dados.prestador, serie, nDPS: n }), chave);
    if (!ja.emitida) return n;
  }
  throw new ErroNfse('Os próximos 40 números de DPS deste cliente já foram usados por outro programa. Fale com o Claude para ajustar a numeração.');
}
async function consultarNfse(amb, chaveAcesso, chave) {
  const r = await chamar(`${AMBIENTES[amb].sefin}/nfse/${chaveAcesso}`, { chave });
  const j = json(r);
  const xml = j.nfseXmlGZipB64 ? zlib.gunzipSync(Buffer.from(j.nfseXmlGZipB64, 'base64')).toString('utf8') : '';
  return { xmlNfse: xml, numero: campoXml(xml, 'nNFSe') };
}

// ---------- Supabase (sempre com o login dela) ----------
async function sb(token, caminho, { method = 'GET', body, prefer = 'return=representation' } = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${caminho}`, {
    method, headers: { apikey: SB_KEY, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Prefer: prefer },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const txt = await r.text();
  if (!r.ok) throw new ErroNfse(`O banco recusou (${r.status}): ${txt.slice(0, 200)}`, 502);
  return txt ? JSON.parse(txt) : null;
}
async function usuarioLogado(token) {
  const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: 'Bearer ' + token } });
  if (!r.ok) throw new ErroNfse('Login expirado. Saia e entre de novo no sistema.', 401);
  return r.json();
}
async function baixarCertificado(token, clienteId) {
  const linhas = await sb(token, `certificados?cliente_id=eq.${clienteId}&select=storage_path,senha,data_vencimento,nome_arquivo&order=created_at.desc&limit=1`).catch(() => null)
    || await sb(token, `certificados?cliente_id=eq.${clienteId}&select=storage_path,senha,data_vencimento,nome_arquivo&limit=1`);
  const c = Array.isArray(linhas) && linhas[0];
  if (!c) throw new ErroNfse('Este cliente não tem certificado A1 guardado no sistema.');
  if (!/\.(pfx|p12)$/i.test(c.nome_arquivo || '')) throw new ErroNfse('O certificado guardado não é um A1 (.pfx).');
  const r = await fetch(`${SB_URL}/storage/v1/object/certificados/${c.storage_path}`, { headers: { apikey: SB_KEY, Authorization: 'Bearer ' + token } });
  if (!r.ok) throw new ErroNfse('Não consegui baixar o arquivo do certificado do armazenamento.', 502);
  const chave = lerPfx(Buffer.from(await r.arrayBuffer()), c.senha);
  const agora = new Date();
  if (chave.validoAte < agora) throw new ErroNfse(`O certificado A1 venceu em ${chave.validoAte.toLocaleDateString('pt-BR')}.`);
  if (chave.validoDe > agora) throw new ErroNfse('O certificado A1 ainda não está válido.');
  return chave;
}

// Junta tudo o que a DPS precisa a partir da nota preparada no sistema.
async function carregarNota(token, emissaoId) {
  const [e] = await sb(token, `nfse_emissoes?id=eq.${emissaoId}&select=*`);
  if (!e) throw new ErroNfse('Nota não encontrada.', 404);
  if (!e.tomador_id) throw new ErroNfse('Escolha o tomador desta nota antes.');
  const [[cl], [perfil], [tom]] = await Promise.all([
    sb(token, `clientes?id=eq.${e.cliente_id}&select=id,razao_social,cnpj,inscricao_municipal`),
    sb(token, `nfse_perfis?cliente_id=eq.${e.cliente_id}&select=*`),
    sb(token, `nfse_tomadores?id=eq.${e.tomador_id}&select=*`)
  ]);
  if (!cl) throw new ErroNfse('Cliente não encontrado.');
  if (!perfil || !perfil.conferido_em) throw new ErroNfse('O perfil da nota deste cliente ainda não foi conferido.');
  if (!tom) throw new ErroNfse('Tomador não encontrado.');
  if (tom.tipo_descricao === 'comissao_premio_total') {
    // Exigência do Atacadão: o "VALOR TOTAL DA NF" da descrição tem que ser o valor da nota.
    const m = String(e.descricao || '').match(/VALOR TOTAL DA NF:\s*([\d.]+,\d{2})/i);
    const total = m ? Number(m[1].replace(/\./g, '').replace(',', '.')) : NaN;
    if (!(Math.abs(total - Number(e.valor)) < 0.005)) throw new ErroNfse('O "VALOR TOTAL DA NF" da descrição não bate com o valor da nota.');
  }
  return {
    e, cl, perfil, tom,
    dados: {
      cLocEmi: perfil.c_mun,
      prestador: { cnpj: cl.cnpj, im: cl.inscricao_municipal, regime: perfil.regime },
      tomador: { cnpj: tom.cnpj, nome: tom.nome, cMun: tom.c_mun, cep: tom.cep, logradouro: tom.logradouro, numero: tom.numero, complemento: tom.complemento, bairro: tom.bairro },
      servico: { cTribNac: e.c_trib_nac, cTribMun: e.c_trib_mun || perfil.c_trib_mun || '', cNBS: e.c_nbs, descricao: e.descricao },
      valor: e.valor, pTotTribSN: e.p_tot_trib_sn,
      issRetido: !!tom.retem_iss, pAliqIss: perfil.p_aliq_iss
    }
  };
}

// Monta, assina e envia. Se a Receita pedir a inscrição municipal (E0116), reenvia uma vez com ela
// (a DPS recusada não vira nota, então o mesmo número pode ser usado de novo).
// Leiaute de cada ambiente, conferido nos esquemas oficiais em 03/12/2026 (gov.br/nfse > Documentação técnica):
//   produção          = esquemas-xsd-v1.01-20260209 (sem finNFSe/indDest)
//   produção restrita = esquemas-xsd-producao-restrita-20261124 (com finNFSe/indDest, "layout com grupos IBSCBS")
// Se a Receita trocar o leiaute de um ambiente, a falha de esquema (E1235) faz o sistema tentar o outro leiaute
// uma vez. Uma DPS recusada no esquema não vira nota, então reenviar com o mesmo número é seguro.
const LEIAUTE_POR_AMBIENTE = { producao: 'antigo', restrita: 'novo' };
async function montarEnviar(amb, dados, chave) {
  let leiaute = LEIAUTE_POR_AMBIENTE[amb] || 'novo';
  let enviarIM = false;
  let info = montarInfDps({ ...dados, enviarIM, leiaute });
  let res = await enviarDps(amb, assinarDps(info, chave), chave);
  if (!res.ok && res.erros.some(x => x.codigo === 'E1235')) {
    leiaute = leiaute === 'novo' ? 'antigo' : 'novo';
    info = montarInfDps({ ...dados, enviarIM, leiaute });
    res = await enviarDps(amb, assinarDps(info, chave), chave);
  }
  if (!res.ok && res.erros.some(x => x.codigo === 'E0116') && dig(dados.prestador.im)) {
    enviarIM = true;
    info = montarInfDps({ ...dados, enviarIM, leiaute });
    res = await enviarDps(amb, assinarDps(info, chave), chave);
  }
  return { info, res };
}

// ---------- Ações ----------
async function acaoTestarCertificado(token, { cliente_id }) {
  const chave = await baixarCertificado(token, cliente_id);
  const [cl] = await sb(token, `clientes?id=eq.${cliente_id}&select=cnpj`);
  return { ok: true, titular: chave.titular, valido_ate: chave.validoAte, cnpj_certificado: chave.cnpj, cnpj_confere: !chave.cnpj || chave.cnpj === dig(cl && cl.cnpj) };
}

// TESTE no ambiente oficial de testes (produção restrita): não mexe na nota, não gasta numeração.
async function acaoTestar(token, { emissao_id }) {
  const { e, dados } = await carregarNota(token, emissao_id);
  const chave = await baixarCertificado(token, e.cliente_id);
  dados.tpAmb = AMBIENTES.restrita.tpAmb;
  dados.serie = SERIE_TESTE;
  dados.nDPS = '9' + String(Date.now()).slice(-11); // número único só para o teste (não pode começar com 0)
  const { info, res } = await montarEnviar('restrita', dados, chave);
  if (!res.ok) return { ok: false, ambiente: 'teste', id_dps: info.id, http: res.http, erros: res.erros, mensagem: textoErros(res.erros) || JSON.stringify(res.bruto).slice(0, 500) };
  const pdf = await baixarDanfse('restrita', res.chave, chave);
  return { ok: true, ambiente: 'teste', chave: res.chave, numero: res.numero, alertas: res.alertas, pdf_b64: pdf };
}

// EMISSÃO DE VERDADE: só nota "conferida" por ela. Trava contra clique duplo e contra emissão em dobro.
async function acaoEmitir(token, { emissao_id }) {
  const { e, dados } = await carregarNota(token, emissao_id);
  if (!e.conferida_em || !['conferida', 'erro'].includes(e.situacao)) throw new ErroNfse(e.situacao === 'emitida' ? 'Esta nota já foi emitida.' : 'A nota precisa estar conferida para emitir.', 409);
  const trava = await sb(token, `nfse_emissoes?id=eq.${e.id}&situacao=in.(conferida,erro)`, { method: 'PATCH', body: { situacao: 'enviando', erro: null } });
  if (!Array.isArray(trava) || !trava.length) throw new ErroNfse('Esta nota já está sendo enviada.', 409);
  let chave;
  try {
    chave = await baixarCertificado(token, e.cliente_id);
    let serie = e.serie, nDPS = e.ndps;
    if (!nDPS) {
      serie = dados.serie || (await sb(token, `nfse_perfis?cliente_id=eq.${e.cliente_id}&select=serie`))[0].serie || '1';
      nDPS = await reservarNdpsLivre(token, e, dados, serie, chave);
      await sb(token, `nfse_emissoes?id=eq.${e.id}`, { method: 'PATCH', body: { serie, ndps: nDPS } });
    } else {
      // Já tentou antes: pergunta à Receita se aquela DPS virou nota (evita nota em dobro).
      const id = idDps({ cLocEmi: dados.cLocEmi, prestador: dados.prestador, serie, nDPS });
      const ja = await dpsJaEmitida('producao', id, chave);
      if (ja.emitida && ja.chave) {
        const c = await consultarNfse('producao', ja.chave, chave);
        if (mesmaNota(c.xmlNfse, e, dados)) {
          await sb(token, `nfse_emissoes?id=eq.${e.id}`, { method: 'PATCH', body: { situacao: 'emitida', chave_acesso: ja.chave, numero_nfse: c.numero, xml_nfse: c.xmlNfse, emitida_em: new Date().toISOString(), erro: null } });
          const pdf = await baixarDanfse('producao', ja.chave, chave);
          return { ok: true, recuperada: true, chave: ja.chave, numero: c.numero, pdf_b64: pdf };
        }
        // O número é de OUTRA nota do cliente (valor ou tomador diferentes): pega um número livre e para aqui.
        // Ela confere e clica em Emitir de novo.
        const novo = await reservarNdpsLivre(token, e, dados, serie, chave);
        const msg = `O número de DPS ${nDPS} já tinha sido usado por outra nota deste cliente (NFS-e nº ${c.numero || '?'}, de outro valor ou tomador). Nada foi emitido agora. O sistema separou o número livre ${novo}: clique em Emitir de novo.`;
        await sb(token, `nfse_emissoes?id=eq.${e.id}`, { method: 'PATCH', body: { ndps: novo, situacao: 'erro', erro: msg } });
        return { ok: false, mensagem: msg, erros: [] };
      }
    }
    Object.assign(dados, { tpAmb: AMBIENTES.producao.tpAmb, serie, nDPS });
    const { res } = await montarEnviar('producao', dados, chave);
    if (!res.ok) {
      const msg = textoErros(res.erros) || `Receita respondeu HTTP ${res.http}: ${JSON.stringify(res.bruto).slice(0, 400)}`;
      await sb(token, `nfse_emissoes?id=eq.${e.id}`, { method: 'PATCH', body: { situacao: 'erro', erro: msg } });
      return { ok: false, erros: res.erros, mensagem: msg };
    }
    await sb(token, `nfse_emissoes?id=eq.${e.id}`, { method: 'PATCH', body: { situacao: 'emitida', chave_acesso: res.chave, numero_nfse: res.numero, xml_nfse: res.xmlNfse, emitida_em: new Date().toISOString(), erro: null } });
    const pdf = await baixarDanfse('producao', res.chave, chave);
    return { ok: true, chave: res.chave, numero: res.numero, alertas: res.alertas, pdf_b64: pdf };
  } catch (err) {
    // Resultado incerto (ex.: a conexão caiu): fica como "erro"; no próximo clique a Receita é consultada antes de reenviar.
    const msg = err.message === 'TEMPO_ESGOTADO' ? 'A Receita demorou para responder. Clique em Emitir de novo: antes de reenviar, o sistema confere se a nota já saiu.' : err.message;
    await sb(token, `nfse_emissoes?id=eq.${e.id}`, { method: 'PATCH', body: { situacao: 'erro', erro: msg } }).catch(() => {});
    throw new ErroNfse(msg, err.status || 502);
  }
}

// Baixa de novo o PDF (DANFSe) de uma nota já emitida.
async function acaoPdf(token, { emissao_id }) {
  const [e] = await sb(token, `nfse_emissoes?id=eq.${emissao_id}&select=cliente_id,chave_acesso,situacao`);
  if (!e || e.situacao !== 'emitida' || !e.chave_acesso) throw new ErroNfse('Esta nota ainda não foi emitida.');
  const chave = await baixarCertificado(token, e.cliente_id);
  const pdf = await baixarDanfseDetalhe('producao', e.chave_acesso, chave);
  if (!pdf.b64) throw new ErroNfse(`A Receita não entregou o PDF agora (${pdf.motivo}). A nota está emitida: o PDF também pode ser baixado no Portal Contribuinte da NFS-e.`, 502);
  return { ok: true, pdf_b64: pdf.b64 };
}

// ---------- BUSCAR NOTAS NO PORTAL NACIONAL (clientes que emitem sozinhos) ----------
// Fonte oficial: "Manual dos Contribuintes – APIs do ADN" v1.1 (03/11/2026), gov.br/nfse:
//   GET /DFe/{NSU} "retorna os documentos fiscais de serviço" em que o contribuinte "figure como emitente,
//   tomador ou intermediário"; consulta do próprio contribuinte = certificado dele, sem procuração.
//   E2220/E2230 (HTTP 404) = não há mais documentos a partir do NSU.
// Como andar pelo NSU (manual dos municípios v2.1, 23/11/2026, "GET /DFe/{UltimoNSU}"): informa-se o ÚLTIMO NSU
//   conhecido e a Receita devolve até 50 dos próximos. Quando ela diz que não há mais nada, é preciso
//   "aguardar um tempo mínimo de uma hora para efetuar uma nova solicitação". O sistema respeita essa hora.
// Só CONSULTA: nada é emitido nem alterado na Receita.
// O formato exato da resposta não está no PDF (só na Swagger, que exige certificado). Por isso a leitura
// aceita as variações de nome de campo e, se vier algo que não reconheço, para e devolve o que veio.

function textoDoArquivo(b64) {
  if (!b64) return '';
  const buf = Buffer.from(String(b64), 'base64');
  if (buf[0] === 0x1f && buf[1] === 0x8b) return zlib.gunzipSync(buf).toString('utf8');
  const t = buf.toString('utf8');
  return t.trim().startsWith('<') ? t : String(b64); // às vezes já vem como XML puro
}
function primeiro(obj, ...nomes) { for (const n of nomes) if (obj && obj[n] !== undefined && obj[n] !== null) return obj[n]; return undefined; }
function trecho(xml, caminho) { // "toma" → conteúdo do primeiro <toma>...</toma>
  const m = String(xml).match(new RegExp(`<${caminho}[\\s>][\\s\\S]*?</${caminho}>`));
  return m ? m[0] : '';
}
function docDe(xml) { const m = String(xml).match(/<(?:CNPJ|CPF)>(\d+)<\/(?:CNPJ|CPF)>/); return m ? m[1] : ''; }
const num = v => (v === null || v === undefined || v === '' ? null : Number(v));

// Lê uma NFS-e (XML do leiaute nacional) e devolve a linha para nfse_baixadas.
function lerNfseBaixada(xml, cnpjCliente) {
  const dps = trecho(xml, 'infDPS');
  const emit = trecho(xml, 'emit'), toma = trecho(dps, 'toma'), prest = trecho(dps, 'prest'), interm = trecho(dps, 'interm');
  const chave = ((String(xml).match(/<infNFSe[^>]*Id="NFS(\d{50})"/) || [])[1]) || null;
  const docEmit = docDe(emit) || docDe(prest);
  const docToma = docDe(toma);
  let papel = 'intermediario';
  if (docEmit === cnpjCliente) papel = 'emitida';
  else if (docToma === cnpjCliente) papel = 'tomada';
  const outro = papel === 'emitida' ? toma : (emit || prest);
  const tpRet = campoXml(dps, 'tpRetISSQN');
  return {
    chave_acesso: chave,
    papel,
    numero_nfse: campoXml(xml, 'nNFSe'),
    emitida_em: campoXml(dps, 'dhEmi'),
    competencia: campoXml(dps, 'dCompet'),
    valor: num(campoXml(trecho(dps, 'vServPrest'), 'vServ')),
    valor_liquido: num(campoXml(trecho(xml, 'valores'), 'vLiq')),
    iss_retido: tpRet ? tpRet !== '1' : null,
    contraparte_doc: docDe(outro) || null,
    contraparte_nome: campoXml(outro, 'xNome'),
    municipio_emissor: campoXml(xml, 'xLocEmi')
  };
}
// Evento: devolve { chave, tipo } (101101 = cancelamento; 105102 = cancelamento por substituição).
function lerEvento(xml) {
  const chave = campoXml(xml, 'chNFSe');
  const tipo = (String(xml).match(/<e(\d{6})[\s>]/) || [])[1] || null;
  return chave && tipo ? { chave, tipo } : null;
}
const SITUACAO_POR_EVENTO = { '101101': 'cancelada', '105102': 'substituida' };

// Pede uma página à Receita. Tenta o caminho /contribuintes/DFe e, se a rota não existir, /DFe.
// Pede uma página à Receita.
// Caminho: https://adn.nfse.gov.br/contribuintes/DFe/{NSU}?lote=true&cnpjConsulta={CNPJ}. Desde a versão 1.1 do manual
// (03/11/2026) o parâmetro cnpjConsulta existe; sem ele o ADN tem respondido REJEICAO. Se a rota não existir, tenta /DFe.
// Em 10/12/2026 a 1ª busca real deu "read ECONNRESET" (o servidor da Receita derrubou a conexão). Por isso:
// tenta de novo com pausa e, se continuar caindo, força TLS 1.2 (alguns servidores do governo derrubam o TLS 1.3).
const CAIU = /ECONNRESET|socket hang up|EPIPE|ECONNREFUSED|ETIMEDOUT|TEMPO_ESGOTADO/i;
async function chamarComInsistencia(url, chave, estado) {
  const tentativas = estado.tls12 ? [true, true, true] : [false, true, true];
  let ultimoErro;
  for (const [i, tls12] of tentativas.entries()) {
    if (i) await new Promise(r => setTimeout(r, 1500 * i));
    try {
      const r = await chamar(url, { chave, timeout: 25000, tls12 });
      if (tls12) estado.tls12 = true;
      return r;
    } catch (e) {
      ultimoErro = e;
      if (!CAIU.test(String(e.code || e.message))) throw e;
    }
  }
  throw new ErroNfse(`O servidor de notas da Receita (adn.nfse.gov.br) derrubou a conexão ${tentativas.length} vezes seguidas (${ultimoErro.code || ultimoErro.message}). Nada foi gravado. Tente de novo mais tarde; se continuar, avise o Claude.`, 502);
}
async function pedirPaginaDfe(nsu, chave, estado) {
  const base = AMBIENTES.producao.adn;
  const caminhos = estado.caminho ? [estado.caminho] : ['/contribuintes/DFe', '/DFe'];
  let ultimo;
  for (const c of caminhos) {
    const r = await chamarComInsistencia(`${base}${c}/${nsu}?lote=true&cnpjConsulta=${estado.cnpj}`, chave, estado);
    const j = json(r);
    const erros = errosDa(j);
    ultimo = { r, j, erros };
    const rotaNaoExiste = r.status === 404 && !erros.length && !primeiro(j, 'LoteDFe', 'loteDFe', 'StatusProcessamento', 'statusProcessamento');
    if (rotaNaoExiste && caminhos.length > 1) continue;
    estado.caminho = c;
    return ultimo;
  }
  return ultimo;
}

async function acaoBaixarNotas(token, { cliente_id }) {
  const inicio = Date.now();
  const [cl] = await sb(token, `clientes?id=eq.${cliente_id}&select=id,cnpj,razao_social`);
  if (!cl) throw new ErroNfse('Cliente não encontrado.');
  const cnpjCliente = dig(cl.cnpj);
  const chave = await baixarCertificado(token, cliente_id);
  if (chave.cnpj && chave.cnpj !== cnpjCliente) throw new ErroNfse(`O certificado guardado é de outro CNPJ (${chave.cnpj}). Confira o certificado deste cliente.`);
  let [cfg] = await sb(token, `nfse_busca_clientes?cliente_id=eq.${cliente_id}&select=*`);
  if (!cfg) [cfg] = await sb(token, 'nfse_busca_clientes', { method: 'POST', body: { cliente_id } });
  let nsu = Number(cfg.ultimo_nsu || 0);
  if (cfg.fim_em && Date.now() - new Date(cfg.fim_em).getTime() < 3600000) {
    const libera = new Date(new Date(cfg.fim_em).getTime() + 3600000);
    return { ok: true, novas: 0, eventos: 0, terminou: true, aguardar: true, ultimo_nsu: nsu,
      mensagem: `A Receita pede 1 hora de intervalo depois de uma busca sem notas novas. Pode buscar de novo a partir das ${libera.toLocaleTimeString('pt-BR', { timeZone: 'America/Maceio', hour: '2-digit', minute: '2-digit' })}.` };
  }
  const estado = { cnpj: cnpjCliente };
  let novas = 0, eventos = 0, paginas = 0, fim = false;
  const registrar = (extra) => sb(token, `nfse_busca_clientes?cliente_id=eq.${cliente_id}`, { method: 'PATCH', body: { ultimo_nsu: nsu, ultima_busca_em: new Date().toISOString(), ...extra } });

  try {
    while (Date.now() - inicio < 40000 && paginas < 40) {
      paginas++;
      const { r, j, erros } = await pedirPaginaDfe(nsu, chave, estado); // último NSU conhecido
      if (erros.some(e => ['E2220', 'E2230'].includes(e.codigo)) || /NENHUM/i.test(String(primeiro(j, 'StatusProcessamento', 'statusProcessamento') || ''))) { fim = true; break; }
      if (erros.length || r.status >= 300) {
        const msg = `A Receita recusou a consulta (HTTP ${r.status}): ${textoErros(erros) || JSON.stringify(j).slice(0, 300)}`;
        await registrar({ ultimo_erro: msg });
        return { ok: false, mensagem: msg, novas, eventos };
      }
      const lote = primeiro(j, 'LoteDFe', 'loteDFe', 'Lote', 'lote', 'Documentos', 'documentos') || [];
      if (!Array.isArray(lote)) {
        const msg = 'A Receita respondeu num formato que o sistema ainda não conhece. Nada foi gravado. Mostre ao Claude: ' + JSON.stringify(j).slice(0, 400);
        await registrar({ ultimo_erro: msg });
        return { ok: false, mensagem: msg, novas, eventos, resposta: Object.keys(j || {}) };
      }
      if (!lote.length) { fim = true; break; }
      const notas = [], evs = [];
      let maior = nsu;
      for (const d of lote) {
        const n = Number(primeiro(d, 'NSU', 'Nsu', 'nsu') || 0);
        if (n > maior) maior = n;
        const xml = textoDoArquivo(primeiro(d, 'ArquivoXml', 'arquivoXml', 'Xml', 'xml', 'XmlGZipB64', 'xmlGZipB64'));
        if (!xml) continue;
        if (/<infNFSe[\s>]/.test(xml)) {
          const linha = lerNfseBaixada(xml, cnpjCliente);
          if (!linha.chave_acesso) linha.chave_acesso = primeiro(d, 'ChaveAcesso', 'chaveAcesso');
          if (linha.chave_acesso) notas.push({ ...linha, cliente_id, nsu: n || null, xml_nfse: xml });
        } else {
          const ev = lerEvento(xml);
          if (ev) evs.push({ cliente_id, chave_acesso: ev.chave, tipo: ev.tipo, nsu: n || null });
        }
      }
      if (maior <= nsu) { fim = true; break; } // nada avançou: evita repetir a mesma página
      if (evs.length) {
        await sb(token, 'nfse_baixadas_eventos?on_conflict=cliente_id,chave_acesso,tipo', { method: 'POST', body: evs, prefer: 'resolution=ignore-duplicates,return=minimal' });
        eventos += evs.length;
      }
      if (notas.length) {
        // Cancelamento que chegou antes (ou na mesma página) da nota.
        const chaves = notas.map(x => x.chave_acesso);
        const ja = await sb(token, `nfse_baixadas_eventos?cliente_id=eq.${cliente_id}&chave_acesso=in.(${chaves.join(',')})&select=chave_acesso,tipo`);
        for (const x of notas) {
          const ev = (ja || []).find(e => e.chave_acesso === x.chave_acesso && SITUACAO_POR_EVENTO[e.tipo]);
          x.situacao = ev ? SITUACAO_POR_EVENTO[ev.tipo] : 'normal';
        }
        await sb(token, 'nfse_baixadas?on_conflict=cliente_id,chave_acesso', { method: 'POST', body: notas, prefer: 'resolution=merge-duplicates,return=minimal' });
        novas += notas.length;
      }
      // Cancelamento de nota que já estava guardada.
      for (const ev of evs) {
        const sit = SITUACAO_POR_EVENTO[ev.tipo];
        if (sit) await sb(token, `nfse_baixadas?cliente_id=eq.${cliente_id}&chave_acesso=eq.${ev.chave_acesso}`, { method: 'PATCH', body: { situacao: sit }, prefer: 'return=minimal' });
      }
      nsu = maior;
      await registrar({ ultimo_erro: null });
    }
    await registrar({ ultimo_erro: null, fim_em: fim ? new Date().toISOString() : null });
    return { ok: true, novas, eventos, terminou: fim, ultimo_nsu: nsu };
  } catch (err) {
    const msg = err.message === 'TEMPO_ESGOTADO' ? 'A Receita demorou para responder. Clique em Buscar de novo: o sistema continua de onde parou.' : err.message;
    await registrar({ ultimo_erro: msg }).catch(() => {});
    throw new ErroNfse(msg, err.status || 502);
  }
}

const ACOES = { testar_certificado: acaoTestarCertificado, testar: acaoTestar, emitir: acaoEmitir, pdf: acaoPdf, baixar_notas: acaoBaixarNotas };

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.status(405).json({ ok: false, mensagem: 'Use POST.' }); return; }
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) throw new ErroNfse('Faça login no sistema.', 401);
    await usuarioLogado(token);
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const acao = ACOES[body.acao];
    if (!acao) throw new ErroNfse('Ação desconhecida.');
    res.status(200).json(await acao(token, body));
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, mensagem: err.message || 'Erro inesperado.' });
  }
};
// Exporta as peças para o teste local (não muda nada no Vercel).
module.exports.montarInfDps = montarInfDps;
module.exports.assinarDps = assinarDps;
module.exports.lerPfx = lerPfx;
module.exports.idDps = idDps;
module.exports.lerNfseBaixada = lerNfseBaixada;
module.exports.lerEvento = lerEvento;
module.exports.textoDoArquivo = textoDoArquivo;
