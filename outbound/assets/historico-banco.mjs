// ═══════════════════════════════════════════════════════════════════════════
// HISTÓRICO DE ROTEIRIZAÇÕES NO BANCO (Firebase Realtime, nó "roteirizacoes") — 03/12/2026
// Pedido da Amanda: as roteirizações salvas ficam no banco, não mais na pasta do SharePoint de cada PC.
//
// O sistema inteiro (≈110 pontos do roteirizador, dashboard, trava de pedido repetido, Telão) fala com a pasta
// pela File System Access API (dirHandleHistorico.entries(), getFileHandle, getFile, createWritable, removeEntry).
// Em vez de mexer em cada um, esta "pasta" imita essa API e guarda tudo no banco:
//   roteirizacoes/indice/<chave>    {arquivo, tamanho, sha256, modificadoEm (ms), origem, alteradoEm, alteradoPor,
//                                    teste?, excluidoEm?, excluidoPor?, restauradoEm?, restauradoPor?}
//   roteirizacoes/conteudo/<chave>  o .json inteiro, gzip + base64 (mesmo formato do copiar_historico_roteirizacoes.py)
//   roteirizacoes/versoes/<chave>/<sha256 da versão anterior>  conteúdo antes de cada regravação
// <chave> = nome do arquivo sem ".json", com encodeKey (igual ao enc() do script de cópia).
//
// Regras do dia a dia:
//   - Excluir = LIXEIRA (marca excluidoEm/excluidoPor, o conteúdo fica). Restaurar pela janela 🗑️ Lixeira.
//     Ninguém apaga de vez pela tela: as regras do banco recusam.
//   - Regravar guarda a versão anterior em "versoes".
//   - Semana de testes: o que for CRIADO pelo app leva teste:true (limpeza na virada). Arquivo que veio da pasta
//     e foi alterado no app fica com alteradoNoApp:true — rodar a cópia de novo devolve a versão da pasta.
//   - Cache no navegador (IndexedDB): a 1ª abertura baixa o histórico inteiro (~15 MB, 1 consulta); depois só o
//     que mudou (o índice, pequeno, fica escutando ao vivo).
// ═══════════════════════════════════════════════════════════════════════════
import { encodeKey } from './realtime-codec.mjs';

const NO = 'roteirizacoes';
const IDB_NOME = 'nexta-historico-banco';
const IDB_LOJA = 'conteudo';
const LOTE_BAIXAR_TUDO = 40;           // faltando mais que isso → 1 consulta com o nó inteiro, em vez de 1 por arquivo
export const NOME_PASTA_BANCO = 'Histórico no banco (Firebase)';

export const chaveDoArquivo = nome => encodeKey(String(nome).replace(/\.json$/i, ''));

// ── gzip + base64 (CompressionStream do navegador; o Python lê e grava o mesmo formato) ──
function paraBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function deBase64(b64) {
  const s = atob(b64), out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
async function passarPor(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}
export const compactar = async bytes => paraBase64(await passarPor(bytes, new CompressionStream('gzip')));
export const descompactar = async b64 => passarPor(deBase64(b64), new DecompressionStream('gzip'));
export async function sha256(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ── Cache no navegador ──
function abrirIdb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(res => {
    const req = indexedDB.open(IDB_NOME, 1);
    req.onupgradeneeded = e => e.target.result.createObjectStore(IDB_LOJA);
    req.onsuccess = e => res(e.target.result);
    req.onerror = () => res(null); // sem cache (aba anônima etc.): funciona, só baixa de novo
  });
}
function idbTudo(db) {
  if (!db) return Promise.resolve(new Map());
  return new Promise(res => {
    const mapa = new Map(), tx = db.transaction(IDB_LOJA, 'readonly'), req = tx.objectStore(IDB_LOJA).openCursor();
    req.onsuccess = e => { const c = e.target.result; if (c) { mapa.set(c.key, c.value); c.continue(); } else res(mapa); };
    req.onerror = () => res(mapa);
  });
}
function idbGravar(db, pares) {
  if (!db || !pares.length) return Promise.resolve();
  return new Promise(res => {
    const tx = db.transaction(IDB_LOJA, 'readwrite'), loja = tx.objectStore(IDB_LOJA);
    pares.forEach(([k, v]) => loja.put(v, k));
    tx.oncomplete = tx.onerror = tx.onabort = () => res();
  });
}

const naoEncontrado = nome => new DOMException(`"${nome}" não está no histórico.`, 'NotFoundError');
const agoraIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

// sdk = {ref, get, onValue, update} do Firebase (injetado: o teste usa um banco simulado)
// aoGravar(nome, chave, texto): chamado depois de cada gravação que mudou algo (21/12/2026: fila do envio
// automático para a Herrlog). Não espera e não deixa erro dele atrapalhar o salvamento.
export function criarPastaBanco({ sdk, database, usuario, marcarTeste = false, aoGravar = null }) {
  const r = caminho => sdk.ref(database, `${NO}/${caminho}`);
  const raiz = () => sdk.ref(database, NO);
  let indice = {};            // chave -> registro do índice (ao vivo)
  let cache = new Map();      // chave -> {sha, b64}
  let idb = null;
  const ouvintes = new Set();

  const quem = () => (typeof usuario === 'function' ? usuario() : usuario) || 'desconhecido';
  const vivo = i => i && !i.excluidoEm && typeof i.arquivo === 'string';

  async function garantirConteudo(chaves) {
    const faltam = chaves.filter(k => indice[k] && cache.get(k)?.sha !== indice[k].sha256);
    if (!faltam.length) return;
    const novos = [];
    if (faltam.length > LOTE_BAIXAR_TUDO) {
      const tudo = (await sdk.get(r('conteudo'))).val() || {};
      for (const [k, b64] of Object.entries(tudo)) {
        if (indice[k] && typeof b64 === 'string' && cache.get(k)?.sha !== indice[k].sha256) novos.push([k, { sha: indice[k].sha256, b64 }]);
      }
    } else {
      const lidos = await Promise.all(faltam.map(async k => [k, (await sdk.get(r(`conteudo/${k}`))).val()]));
      for (const [k, b64] of lidos) if (typeof b64 === 'string') novos.push([k, { sha: indice[k].sha256, b64 }]);
    }
    novos.forEach(([k, v]) => cache.set(k, v));
    await idbGravar(idb, novos);
  }

  async function ler(nome) {
    const k = chaveDoArquivo(nome), i = indice[k];
    if (!vivo(i)) throw naoEncontrado(nome);
    await garantirConteudo([k]);
    const c = cache.get(k);
    if (!c) throw new DOMException(`Conteúdo de "${nome}" não encontrado no banco.`, 'NotReadableError');
    return { bytes: await descompactar(c.b64), modificadoEm: Number(i.modificadoEm) || Date.now() };
  }

  async function gravar(nome, texto) {
    const k = chaveDoArquivo(nome), atual = indice[k];
    const bytes = new TextEncoder().encode(texto), sha = await sha256(bytes);
    if (atual && atual.sha256 === sha && !atual.excluidoEm) return;           // nada mudou
    const b64 = await compactar(bytes), agora = agoraIso(), upd = {};
    if (atual?.sha256 && atual.sha256 !== sha) {                              // guarda a versão anterior
      await garantirConteudo([k]);
      const anterior = cache.get(k)?.b64;
      if (anterior) upd[`versoes/${k}/${atual.sha256}`] = anterior;
    }
    const registro = {
      arquivo: nome, tamanho: bytes.length, sha256: sha, modificadoEm: Date.now(),
      origem: atual?.origem || 'app', alteradoEm: agora, alteradoPor: quem(),
    };
    if (atual?.copiadoEm) registro.copiadoEm = atual.copiadoEm;
    if (atual?.origem === 'pasta') registro.alteradoNoApp = true;
    if (atual?.teste || (!atual && marcarTeste)) registro.teste = true;
    upd[`conteudo/${k}`] = b64;
    upd[`indice/${k}`] = registro;
    await sdk.update(raiz(), upd);
    cache.set(k, { sha, b64 });
    indice[k] = registro;
    await idbGravar(idb, [[k, { sha, b64 }]]);
    if (aoGravar) {
      try { Promise.resolve(aoGravar(nome, k, texto)).catch(e => console.warn('[Histórico no banco] aoGravar:', e)); }
      catch (e) { console.warn('[Histórico no banco] aoGravar:', e); }
    }
  }

  async function lixeira(nome) {
    const k = chaveDoArquivo(nome);
    if (!vivo(indice[k])) throw naoEncontrado(nome);
    const em = agoraIso(), por = quem();
    await sdk.update(raiz(), { [`indice/${k}/excluidoEm`]: em, [`indice/${k}/excluidoPor`]: por });
    indice[k] = { ...indice[k], excluidoEm: em, excluidoPor: por };
  }

  async function restaurar(nome) {
    const k = chaveDoArquivo(nome), i = indice[k];
    if (!i?.excluidoEm) throw naoEncontrado(nome);
    const em = agoraIso(), por = quem();
    await sdk.update(raiz(), {
      [`indice/${k}/excluidoEm`]: null, [`indice/${k}/excluidoPor`]: null,
      [`indice/${k}/restauradoEm`]: em, [`indice/${k}/restauradoPor`]: por,
    });
    const { excluidoEm, excluidoPor, ...resto } = i;
    indice[k] = { ...resto, restauradoEm: em, restauradoPor: por };
  }

  class ArquivoBanco {
    constructor(nome) { this.kind = 'file'; this.name = nome; }
    async getFile() {
      const { bytes, modificadoEm } = await ler(this.name);
      return new File([bytes], this.name, { type: 'application/json', lastModified: modificadoEm });
    }
    async createWritable() {
      const partes = [], nome = this.name;
      return {
        async write(d) {
          if (d && typeof d === 'object' && 'type' in d && !(d instanceof Blob) && !ArrayBuffer.isView(d)) {
            if (d.type !== 'write') throw new DOMException('Operação não suportada no histórico do banco.', 'NotSupportedError');
            d = d.data;
          }
          if (typeof d === 'string') partes.push(d);
          else if (d instanceof Blob) partes.push(await d.text());
          else partes.push(new TextDecoder().decode(d));
        },
        async close() { await gravar(nome, partes.join('')); },
        async abort() { partes.length = 0; },
      };
    }
    async queryPermission() { return 'granted'; }
    async requestPermission() { return 'granted'; }
    async isSameEntry(o) { return o?.kind === 'file' && o?.name === this.name; }
  }

  const pasta = {
    kind: 'directory',
    name: NOME_PASTA_BANCO,
    noBanco: true,
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
    async isSameEntry(o) { return o === pasta; },
    async *entries() {
      const vivos = Object.entries(indice).filter(([, i]) => vivo(i));
      await garantirConteudo(vivos.map(([k]) => k));
      for (const [, i] of vivos) yield [i.arquivo, new ArquivoBanco(i.arquivo)];
    },
    async *keys() { for await (const [n] of pasta.entries()) yield n; },
    async *values() { for await (const [, h] of pasta.entries()) yield h; },
    [Symbol.asyncIterator]() { return pasta.entries(); },
    async getFileHandle(nome, opcoes = {}) {
      if (vivo(indice[chaveDoArquivo(nome)]) || opcoes.create) return new ArquivoBanco(nome);
      throw naoEncontrado(nome);
    },
    async getDirectoryHandle(nome) { throw naoEncontrado(nome); },
    async removeEntry(nome) { await lixeira(nome); },
    async resolve() { return null; },
    // Extras (não existem na pasta comum)
    lixeira: () => Object.values(indice).filter(i => i?.excluidoEm && typeof i.arquivo === 'string')
      .sort((a, b) => String(b.excluidoEm).localeCompare(String(a.excluidoEm))),
    restaurar,
    aoMudar(fn) { ouvintes.add(fn); return () => ouvintes.delete(fn); },
    get total() { return Object.values(indice).filter(vivo).length; },
  };

  // Pronto quando o índice chegou (ao vivo) e o cache local foi lido. Rejeita se o banco recusar (regras).
  const pronto = (async () => {
    idb = await abrirIdb();
    cache = await idbTudo(idb);
    await new Promise((res, rej) => {
      let primeira = true;
      sdk.onValue(r('indice'), snap => {
        indice = snap.val() || {};
        if (primeira) { primeira = false; res(); } else ouvintes.forEach(fn => { try { fn(); } catch (e) { console.warn(e); } });
      }, erro => { if (primeira) { primeira = false; rej(erro); } else console.warn('[Histórico no banco] índice', erro); });
    });
    return pasta;
  })();
  return pronto;
}
