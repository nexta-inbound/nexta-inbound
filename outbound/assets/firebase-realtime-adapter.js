import { getDatabase, ref, get, onValue, runTransaction, push, set, remove, update, query as consultaRealtime, orderByChild, equalTo } from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js';
import { criarPastaBanco, chaveDoArquivo } from './historico-banco.mjs';
import { COLLECTION_PATHS } from './realtime-codec.mjs';
import { createRealtimeReader } from './realtime-reader.mjs';
import { createRealtimeWriter } from './realtime-writer.mjs';
import { createCompatibilityApi } from './realtime-compat.mjs';

const contexts = new WeakMap();

// Pasta do Histórico de Roteirizações (SharePoint "Historico Roteirizações", sincronizada no PC de cada um).
// Gravar arquivo na pasta não passa pelo banco, então o writesEnabled não protege: até a virada o Outbound novo
// (inclusive homologação e localhost ?gravar, que usam dados de teste) só LÊ a pasta — pedido da usuária 23/11/2026:
// "só abrir e ver as roteirizações que já estão na pasta, sem salvar nada". Na virada: true, junto com as gravações.
// VIRADA 09/12/2026: liberada (Outbound novo é o oficial).
const PASTA_HISTORICO_LIBERADA = true;
// Semana de testes (24/11/2026, pedido da usuária): o site publicado grava no nexta-outbound para Arley/Natanael
// testarem tudo. Só internos têm o Outbound marcado; o que for gravado é apagado na virada pela cópia final
// (copia_final_outbound.py --nova-foto --aplicar --espelhar). Para voltar a só leitura: false.
const GRAVACAO_SEMANA_TESTES = false;   // semana de testes encerrada na virada (09/12/2026)
// VIRADA 09/12/2026 (Amanda): Outbound novo é o OFICIAL — gravações ligadas em produção.
const PRODUCAO_LIBERADA = true;
// Histórico de Roteirizações NO BANCO (03/12/2026, pedido da Amanda): salvar/abrir/excluir vão para o nó
// "roteirizacoes" do nexta-outbound (historico-banco.mjs) e ninguém escolhe pasta. Só admin/interno. Se o banco
// recusar (regras ainda sem o nó) ou der erro, o sistema volta sozinho para a pasta, como antes. Para desligar: false.
const HISTORICO_NO_BANCO = true;
// Faixa fixa no topo enquanto durar a semana de testes (pedido da Amanda 24/11/2026): evita lançar algo real aqui.
// 08/12/2026 (Amanda, véspera da virada): faixa retirada. Só a faixa — as gravações seguem iguais.
const MOSTRAR_FAIXA_TESTES = false;
function mostrarFaixaTestes() {
  const pôr = () => {
    if (document.getElementById('faixa-ambiente-testes')) return;
    const f = document.createElement('div');
    f.id = 'faixa-ambiente-testes';
    f.textContent = '⚠️ AMBIENTE DE TESTES — o que for salvo aqui é apagado depois. Lançamentos reais continuam no Outbound antigo.';
    f.style.cssText = 'position:sticky;top:0;z-index:99999;background:#f0b429;color:#1a1a1a;font:600 13px/1.4 system-ui,sans-serif;'
      + 'text-align:center;padding:6px 12px;box-shadow:0 1px 4px rgba(0,0,0,.35)';
    document.body.prepend(f);
  };
  if (document.body) pôr(); else document.addEventListener('DOMContentLoaded', pôr, {once: true});
}
const AVISO_PASTA = 'Outbound novo em teste: a pasta "Historico Roteirizações" (a real) é só para consulta. Nada foi salvo nela. Para testar salvar/publicar no Telão, escolha uma pasta de teste no Histórico.';
// Semana de testes (24/11/2026): a trava vale só quando a pasta escolhida no Histórico é a REAL (nome
// "Historico Roteirizações", com ou sem acento). Pasta de teste com outro nome → salvar e publicar no Telão funcionam.
function pastaHistoricoEhAReal() {
  let pasta = null;
  try { pasta = typeof dirHandleHistorico !== 'undefined' ? dirHandleHistorico : null; } catch { pasta = null; }
  if (!pasta?.name) return false; // sem pasta escolhida o app não grava arquivo nenhum
  const nome = pasta.name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return nome.includes('historico roteirizac');
}
function travarPastaHistoricoSoLeitura() {
  if (window.__pastaHistoricoTravada) return;
  window.__pastaHistoricoTravada = true;
  const negar = () => Promise.reject(new DOMException(AVISO_PASTA, 'NotAllowedError'));
  const F = window.FileSystemFileHandle?.prototype, D = window.FileSystemDirectoryHandle?.prototype;
  if (F) {
    const originalWritable = F.createWritable;     // salvar / reescrever arquivo
    F.createWritable = function (...a) { return pastaHistoricoEhAReal() ? negar() : originalWritable.apply(this, a); };
  }
  if (D) {
    const originalRemove = D.removeEntry, original = D.getFileHandle, originalDir = D.getDirectoryHandle;
    D.removeEntry = function (...a) { return pastaHistoricoEhAReal() ? negar() : originalRemove.apply(this, a); };
    D.getFileHandle = function (nome, opcoes) {    // criar arquivo novo
      return opcoes?.create && pastaHistoricoEhAReal() ? negar() : original.call(this, nome, opcoes);
    };
    D.getDirectoryHandle = function (nome, opcoes) {
      return opcoes?.create && pastaHistoricoEhAReal() ? negar() : originalDir.call(this, nome, opcoes);
    };
  }
}
// Nome legado mantido apenas para limitar mudancas nas telas. A conexao e Realtime.
export function getFirestore(app) {
  // Producao (nexta-outbound) ou homologacao (testes com contas ficticias, 17/11/2026).
  const homologacao = app.options.projectId === 'nexta-outbound-homologacao';
  if ((app.options.projectId !== 'nexta-outbound' && !homologacao) || !app.options.databaseURL) throw new Error('Destino Realtime invalido.');
  const database = getDatabase(app), auth = getAuth(app);
  const context = Object.freeze({backend: 'realtime'});
  // Perfil lido no maximo 1x por minuto (antes: 1 leitura de perfis/<uid> a CADA consulta da tela, 2026-11-19).
  let perfilMemo = null;
  const authorize = async () => {
    const user = auth.currentUser;
    if (user && perfilMemo && perfilMemo.uid === user.uid && Date.now() - perfilMemo.em < 60000) return perfilMemo.perfil;
    const perfil = await authorizeSemMemo();
    if (auth.currentUser) perfilMemo = {uid: auth.currentUser.uid, em: Date.now(), perfil};
    return perfil;
  };
  const authorizeSemMemo = async () => {
    const user = auth.currentUser;
    if (!user) throw new Error('Entre pelo portal central antes de consultar o Outbound.');
    const {claims} = await user.getIdTokenResult();
    if (claims.central !== true || !claims.centralUid) throw new Error('Sessao nao vinculada ao central.');
    const profile = (await get(ref(database, 'perfis/' + user.uid))).val();
    if (auth.currentUser?.uid !== user.uid || profile?.centralUid !== claims.centralUid) throw new Error('Vinculo central invalido.');
    return profile;
  };
  const sdk = {ref, get, onValue, runTransaction, set, remove, query: consultaRealtime, orderByChild, equalTo};
  const reader = createRealtimeReader({sdk, database, authorize});
  // Gravacoes: ligadas so' na homologacao. Em producao seguem desligadas ate' a virada (decisao da usuaria).
  // Teste de gravacao no banco real (19/11/2026, autorizado pela usuaria): SO' no localhost (servidor_local) e
  // so' com ?gravar na URL. O site publicado (nexta-logistica.com.br) nunca entra aqui. As regras do banco
  // continuam valendo (transportador so' grava o que e' dele).
  const testeLocal = ['localhost', '127.0.0.1'].includes(location.hostname) && new URLSearchParams(location.search).has('gravar');
  const writer = createRealtimeWriter({sdk, database, authorize, writesEnabled: homologacao || testeLocal || GRAVACAO_SEMANA_TESTES || PRODUCAO_LIBERADA});
  if (!PASTA_HISTORICO_LIBERADA) travarPastaHistoricoSoLeitura();
  // Lida pelo roteirizador (recuperarHandleHistorico) e pelo dashboard; null = segue com a pasta.
  if (HISTORICO_NO_BANCO && !window.__pastaBancoPromise) {
    window.__pastaBancoPromise = (async () => {
      try {
        // O login (token do central) acontece nesta mesma página, depois daqui: espera o usuário entrar.
        await new Promise(res => { const parar = auth.onAuthStateChanged(u => { if (u) { parar(); res(); } }); });
        const perfil = await authorize();
        if (!['administrador', 'interno'].includes(perfil?.perfil)) return null;
        return await criarPastaBanco({
          sdk: {ref, get, onValue, update}, database, marcarTeste: GRAVACAO_SEMANA_TESTES,
          usuario: () => auth.currentUser?.email || perfil.nome || perfil.idLegado || auth.currentUser?.uid,
          // Envio automático para a Herrlog (21/12/2026): cada roteirização salva atualiza a fila do robô.
          aoGravar: (nome, chave, texto) => window.__herrlogEnfileirar?.(nome, chave, texto),
        });
      } catch (erro) {
        console.warn('[Histórico no banco] indisponível, usando a pasta:', erro);
        return null;
      }
    })();
  }
  // Aba 📡 Monitoramento (21/12/2026): andamento das viagens na Herrlog, gravado pelo robô
  // "Monitoramento Herrlog" (nexta_extractors/.../monitoramento_outbound_herrlog.py) em
  // monitoramentoHerrlog/<nº da viagem>. Só leitura; as regras deixam só administrador/interno ler.
  window.__lerMonitoramentoHerrlog = async (codigos) => {
    await authorize();
    const validos = [...new Set((codigos || []).filter(c => typeof c === 'string' && /^P[0-9A-Za-z_-]{1,40}$/.test(c)))];
    const [meta, ...lidos] = await Promise.all([
      get(ref(database, 'monitoramentoHerrlogMeta')),
      ...validos.map(c => get(ref(database, 'monitoramentoHerrlog/' + c))),
    ]);
    const viagens = {};
    lidos.forEach((s, i) => { const v = s.val(); if (v) viagens[validos[i]] = { ...v, eventos: Object.values(v.eventos || {}) }; });
    return { viagens, atualizadoEm: meta.val()?.atualizadoEm || null };
  };
  // Fila do envio automático para a Herrlog (21/12/2026): herrlogFila/<nº> = {arquivo, chave, viagem, eventos,
  // carregamento, atualizadoEm, atualizadoPor}. Substitui as entradas DESTE arquivo pelas novas (viagem que saiu
  // da roteirização sai da fila). Quem sobe é o robô "Monitoramento Herrlog"; o resultado fica em herrlogEnvios.
  window.__herrlogFilaAtualizar = async (arquivo, entradas) => {
    const perfil = await authorize();
    if (!['administrador', 'interno'].includes(perfil?.perfil)) return;
    if (!(homologacao || testeLocal || GRAVACAO_SEMANA_TESTES || PRODUCAO_LIBERADA)) return;
    const antes = (await get(consultaRealtime(ref(database, 'herrlogFila'), orderByChild('arquivo'), equalTo(arquivo)))).val() || {};
    const upd = {};
    Object.keys(antes).forEach(cod => { if (!entradas[cod]) upd['herrlogFila/' + cod] = null; });
    const em = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const por = auth.currentUser?.email || perfil.nome || perfil.idLegado || auth.currentUser?.uid || '';
    // Salvar de novo não apaga um pedido do botão 🚚 Herrlog (TESTE) que o robô ainda não atendeu (22/12/2026)
    Object.entries(entradas).forEach(([cod, e]) => {
      const ped = antes[cod]?.pedidoEnvioEm ? { pedidoEnvioEm: antes[cod].pedidoEnvioEm, pedidoEnvioPor: antes[cod].pedidoEnvioPor || '' } : {};
      upd['herrlogFila/' + cod] = { ...e, ...ped, arquivo, atualizadoEm: em, atualizadoPor: por };
    });
    if (Object.keys(upd).length) await update(ref(database), upd);
  };
  // Resultado dos envios automáticos (gravado só pelo robô) — etiquetas e aba Monitoramento
  window.__lerHerrlogEnvios = async (codigos) => {
    await authorize();
    const validos = [...new Set((codigos || []).filter(c => typeof c === 'string' && /^P[0-9A-Za-z_-]{1,40}$/.test(c)))];
    const lidos = await Promise.all(validos.map(c => get(ref(database, 'herrlogEnvios/' + c))));
    const out = {};
    lidos.forEach((s, i) => { if (s.val()) out[validos[i]] = s.val(); });
    return out;
  };
  // Botão 🚚 Herrlog (TESTE) no site oficial (22/12/2026): situação de todas as viagens + o estado que o robô
  // publicou (monitoramentoHerrlogMeta/envio = {ativo, modo, prefixo, operacao, em}). Só administrador/interno.
  window.__lerHerrlogEnviosTodos = async () => {
    await authorize();
    const [envios, estado] = await Promise.all([get(ref(database, 'herrlogEnvios')), get(ref(database, 'monitoramentoHerrlogMeta/envio'))]);
    return { envios: envios.val() || {}, estado: estado.val() || null };
  };
  // Pedido do botão: a viagem entra (ou é atualizada) na fila com pedidoEnvioEm — o robô envia mesmo fora da
  // janela de hoje/amanhã. viagem/eventos como TEXTO (JSON): o banco não aceita "$" em nome de campo ("Valor (R$)").
  window.__herrlogPedirEnvio = async (itens) => {
    const perfil = await authorize();
    if (!['administrador', 'interno'].includes(perfil?.perfil)) throw new Error('só administrador/interno pode enviar');
    if (!(homologacao || testeLocal || GRAVACAO_SEMANA_TESTES || PRODUCAO_LIBERADA)) throw new Error('gravação desligada nesta página');
    const em = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const por = auth.currentUser?.email || perfil.nome || perfil.idLegado || auth.currentUser?.uid || '';
    const upd = {};
    (itens || []).forEach(x => {
      if (!/^P[0-9A-Za-z_-]{1,40}$/.test(String(x?.cod || '')) || !x.arquivo) return;
      upd['herrlogFila/' + x.cod] = {
        arquivo: x.arquivo, chave: chaveDoArquivo(x.arquivo), carregamento: x.viagem?.['Início Previsto*'] || '',
        viagem: JSON.stringify(x.viagem || {}), eventos: JSON.stringify(x.eventos || []),
        atualizadoEm: em, atualizadoPor: por, pedidoEnvioEm: em, pedidoEnvioPor: por,
      };
    });
    if (!Object.keys(upd).length) throw new Error('nenhuma viagem válida');
    await update(ref(database), upd);
    return em;
  };
  if (MOSTRAR_FAIXA_TESTES && GRAVACAO_SEMANA_TESTES && !homologacao) mostrarFaixaTestes();
  contexts.set(context, createCompatibilityApi({reader, writer,
    makeId: collection => push(ref(database, COLLECTION_PATHS[collection])).key}));
  return context;
}
const apiFor = reference => {
  const api = contexts.get(reference?.db || reference);
  if (!api) throw new Error('Conexao Realtime nao inicializada.');
  return api;
};
export const collection = (db, name) => apiFor(db).collection(db, name);
export const doc = (parent, ...parts) => apiFor(parent).doc(parent, ...parts);
export const getDoc = reference => apiFor(reference).getDoc(reference);
export const getDocs = reference => apiFor(reference).getDocs(reference);
export const setDoc = (reference, ...args) => apiFor(reference).setDoc(reference, ...args);
export const deleteDoc = reference => apiFor(reference).deleteDoc(reference);
export const onSnapshot = (reference, ...args) => apiFor(reference).onSnapshot(reference, ...args);
export const query = (reference, ...args) => apiFor(reference).query(reference, ...args);
// Passa a conexao adiante: sem ela, todo lote recusava as referencias ("Referencia de outra conexao").
export const writeBatch = db => apiFor(db).writeBatch(db);
export const where = (field, op, value) => ({kind: 'where', field, op, value});
export const orderBy = (field, direction = 'asc') => ({kind: 'orderBy', field, direction});
export const limit = count => ({kind: 'limit', count});
