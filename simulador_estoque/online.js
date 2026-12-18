import { firebaseAuth as auth, firebaseDatabase as db } from './firebase.js';
import { onAuthStateChanged, signInWithCustomToken } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js';
import { ref, get, set, update, push, runTransaction, serverTimestamp, onValue } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js';
import { entrarPeloCentral, sairDeTudo, irParaLogin, irParaTrocarSenha, gerenciaUsuarios } from '/central/sso.js';
// Mesmo modulo (mesmo endereco, sem ?v=) que o sso.js usa: o relogio de inatividade e' um so'
import { usuarioAtual, dispensarInatividade } from '/central/cliente.js';

const el = id => document.getElementById(id);
const contasTelao = new Set([
  'amanda.borges@nexta.com.br',
  'matheus.sanches@nexta.com.br',
  'eric.fumo@nexta.com.br',
  'telao.nextoques@nexta.com.br',
]);
// Conta da TV (usuaria, 16/12/2026: "login que nao expire de 2 em 2 horas e tenha acesso SOMENTE a aba e somente
// LEITURA"): perfil 'leitura' no simulador (as regras do banco nao deixam gravar), so' abre o Painel de alertas e,
// nessa pagina, nao sai por falta de uso. As outras contas seguem com o prazo de 2h do central.
const contasSoTelao = new Set(['telao.nextoques@nexta.com.br']);
const rotaTelao = /\/alertas(?:\/index\.html|\/)?$/.test(location.pathname);
let started = false;
let generation = 0;
function status(text) { el('login-status').textContent = text; }
function errorText(error) {
  return ({'auth/invalid-credential': 'E-mail ou senha incorretos.',
    'auth/too-many-requests': 'Muitas tentativas. Aguarde antes de tentar novamente.',
    'auth/network-request-failed': 'Falha de conexão. Tente novamente.',
    'PERMISSION_DENIED': 'Seu acesso aos dados ainda não foi liberado.'})[error.code]
    || error.message || 'Não foi possível concluir a operação.';
}
// Versao dos arquivos do site (2026-10-19): preparar_site.py troca 'dev' por um codigo que muda a cada
// alteracao; o ?v=<codigo> obriga o navegador a baixar o arquivo novo (antes ficava com o antigo em cache).
const VERSAO_SITE = '4907708692';
function script(name) {
  return new Promise((resolve, reject) => {
    const tag = document.createElement('script');
    tag.src = VERSAO_SITE === 'dev' ? name : `${name}?v=${VERSAO_SITE}`; tag.onload = resolve;
    tag.onerror = () => reject(new Error(`Não foi possível carregar ${name}. Recarregue a página.`));
    document.body.append(tag);
  });
}
const hex = text => Array.from(new TextEncoder().encode(text), b => b.toString(16).padStart(2, '0')).join('');

// VIRADA DO DIA SEM O ROBO (usuaria, 2026-12-11: o PC da logistica desligou e a tela ficou com a data de ontem — "queria
// que vc trouxesse sempre os dados do dia atual, mesmo que o pc esteja desligado e que os dados estejam em branco").
// Se a carga publicada for de um dia anterior a hoje (Brasilia), o proprio site monta o dia: data da abertura = hoje,
// abertura de cada base/produto = o que a base salvou HOJE no portal (aberturas/<hoje>, em litros); quem nao salvou
// fica 0 (mesma regra do atualizar_dados.py: "se nao salvarem e' 0"). Vendas, VMD, LE, pedidos, politica e capacidade
// seguem da ultima carga (ela ja' traz os proximos dias). A abertura da carga antiga vira o historico de ontem.
// Quando o robo publicar a carga de hoje, a tela pede pra recarregar (aoMudarMeta).
const hojeBrasilia = () => new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Sao_Paulo'}).format(new Date());
const normNome = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const dataBr = iso => iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : '';
async function virarDiaSemRobo(data, hoje = hojeBrasilia()) {
  if (!data.date || data.date >= hoje) return null;
  // Carga velha demais (sem os dias de hoje em diante): nao ha' o que projetar; segue com a carga como esta'.
  if (!data.records.some(r => r.bi?.days?.[hoje])) return null;
  const de = data.date;
  const [layout, portal] = await Promise.all([
    get(ref(db, 'cadastros/aberturas')).then(s => s.val()).catch(() => null),
    get(ref(db, `aberturas/${hoje}`)).then(s => s.val() || {}).catch(() => ({})),
  ]);
  const edDoTerminal = new Map();
  for (const c of layout?.cidades || []) for (const t of c?.terminais || [])
    if (t?.nome && t.empDep) edDoTerminal.set(normNome(t.nome), String(t.empDep));
  const lancado = (base, produto, edPadrao) => {
    const ed = edDoTerminal.get(normNome(base)) || edPadrao;
    const v = ed ? portal[ed]?.[hex(produto)] : null;
    return v && typeof v === 'object' ? v : null;
  };
  const historico = {};
  let comPortal = 0;
  for (const r of data.records) {
    historico[`${r.base}|${r.product}`] = {opening: r.opening ?? null, received: r.received ?? null, planned: r.planned ?? null};
    // Base unificada (deposito compartilhado): soma o que cada empresa lancou, como no atualizar_dados.py.
    const unificada = Array.isArray(r.componentes);
    const bases = [...new Set([r.base, ...(r.componentes || []).map(c => c.base)])];
    let opening = 0, efetuado = 0, programado = 0;
    const componentes = [];
    for (const base of bases) {
      const v = lancado(base, r.product, base === r.base ? r.bi?.emp_dep : null);
      if (!v) continue;
      const parte = (Number(v.abertura) || 0) / 1000;
      opening += parte; efetuado += (Number(v.recebEfetuado) || 0) / 1000; programado += (Number(v.recebProgramado) || 0) / 1000;
      componentes.push({base, opening: parte, aberturaEm: hoje, origem: 'PORTAL'});
    }
    const achou = componentes.length > 0;
    if (achou) comPortal++;
    Object.assign(r, {opening, received: efetuado, planned: programado, sheet: achou ? 'PORTAL' : 'SEM LANCAMENTO',
      aberturaEm: hoje, missing: achou ? [] : ['received', 'planned']});
    if (unificada) r.componentes = componentes;
    const diaHoje = r.bi?.days?.[hoje];
    if (diaHoje) diaHoje.bombeioPortal = efetuado + programado > 0
      ? {efetuado: +efetuado.toFixed(3), programado: +programado.toFixed(3), informativo: true} : null;
  }
  data.history[de] = {...historico, ...(data.history[de] || {})};
  data.date = hoje;
  data.contingencia = {de, hoje, comPortal, total: data.records.length};
  return data.contingencia;
}

// Login pela tela inicial do site (login unico dos portais, 2026-11-03): a pessoa entra uma vez la' e
// central/sso.js troca aquela sessao por uma deste projeto, com o mesmo uid de sempre. Senha, troca de senha,
// saida e o logout apos 2h sem uso ficam no central; a validade de 72h/90 dias da senha (2026-10-14) saiu junto.
// Os campos do formulario de login do index.html ficam so' para a versao local (login.js).
document.body.classList.add('login-central');
el('trocar-senha').onclick = irParaTrocarSenha;  // a tela inicial troca e devolve a pessoa para ca'
el('logout').onclick = () => sairDeTudo(auth);    // sai tambem do login central
el('login-switch').onclick = el('logout').onclick;
function falhaEntrada(texto) { status(texto); el('login-switch').hidden = false; el('login-inicio').hidden = false; }
status('Entrando com o seu login Nexta…');
// Entra pelo login central e so' entao acompanha a sessao deste projeto (o SDK daqui e' o 12.x: vai a propria
// signInWithCustomToken)
// Conta da TV no Painel de alertas: sem prazo de inatividade (antes de entrarPeloCentral ligar o relogio)
const dispensarSeTelao = rotaTelao
  ? usuarioAtual().then(pessoa => { if (contasSoTelao.has(pessoa?.email?.toLowerCase())) dispensarInatividade(); }).catch(() => {})
  : Promise.resolve();
dispensarSeTelao
  .then(() => entrarPeloCentral('simulador', auth, {entrarComToken: signInWithCustomToken}))
  .then(() => onAuthStateChanged(auth, aoMudarSessao))
  .catch(error => { console.error(error); falhaEntrada(error.message); });
async function aoMudarSessao(user) {
  const version = ++generation;
  document.body.classList.add('auth-pending');
  el('login-screen').hidden = false;
  el('account-bar').hidden = true;
  if (!user) { irParaLogin(); return; }  // sessao encerrada por fora (ex.: acesso tirado no central)
  if (started) return;
  try {
    status('Conferindo acesso e carregando estoques…');
    const profile = (await get(ref(db, `perfis/${user.uid}`))).val();
    if (!profile || profile.email?.toLowerCase() !== user.email?.toLowerCase()
        || !['administrador', 'regional', 'leitura', 'base'].includes(profile.perfil)) {
      throw new Error('Sua conta ainda não tem acesso liberado ao simulador.');
    }
    // Desativado pela aba Usuarios (2026-10-29); as regras do banco tambem negam os dados.
    if (profile.desativado === true) throw new Error('Seu acesso ao simulador foi desativado. Fale com a gestão.');
    // Marca da antiga validade de senha (validade_senhas.py, desligado em 2026-11-03): as regras do banco ainda
    // negam os dados a quem ficou com ela.
    if (profile.acessoBloqueado === true) throw new Error('Seu acesso ao Nextoques está bloqueado. Fale com o administrador.');
    const podeVerTelao = contasTelao.has(user.email?.toLowerCase());
    if (rotaTelao && !podeVerTelao) {
      throw new Error('Sua conta não tem acesso ao Telão de alertas. Abra o simulador pelo menu inicial.');
    }
    const soTelao = contasSoTelao.has(user.email?.toLowerCase());
    if (soTelao && profile.perfil !== 'leitura') throw new Error('A conta do telão precisa do perfil Leitura no simulador.');
    // Conta da TV abriu o simulador normal: vai para o Painel de alertas (o unico lugar dela)
    if (soTelao && !rotaTelao) { location.replace(new URL('alertas/', new URL('./', document.baseURI)).href); return; }
    // Aba Aberturas (2026-10-16): as bases preenchem a abertura do dia no portal, no lugar da planilha.
    // Layout (cidades > terminais > produtos) vem de cadastros/aberturas, gerado da planilha por
    // gerar_layout_aberturas.py. Valores em aberturas/<dia>/<empDep>/<produtoHex>; cada alteracao vira
    // uma linha em aberturasHistorico/<dia>/<empDep> (quem, quando, valor anterior e novo).
    // Perfil 'base' edita so' as bases dele (perfis/<uid>/bases/<empDep> = true); admin/regional, todas.
    const aberturasApi = {
      // Quem enxerga a aba: perfil 'base' (so' ela) e quem tiver perfis/<uid>/verAberturas = true. Enquanto
      // o processo e' implantado (usuaria, 2026-10-16: "deixa so eu ver a aba de abertura por enquanto"),
      // so' a conta dela tem a marca; liberar outras pessoas e' so' marcar o perfil.
      // 2026-10-20 (usuaria): a aba fica liberada pra todos os perfis, so' pra ver; edita so' o perfil 'base' (nos
      // terminais dele) e quem tiver perfis/<uid>/editaAberturas = true. Mesma regra do gerar_regras_acesso.py.
      veAberturas() { return true; },
      canEditAbertura(empDep) {
        return profile.editaAberturas === true || (profile.perfil === 'base' && profile.bases?.[empDep] === true);
      },
      produtoKey(produto) { return hex(produto); },
      async aberturasLayout() { return (await get(ref(db, 'cadastros/aberturas'))).val(); },
      async aberturasDoDia(dia) { return (await get(ref(db, `aberturas/${dia}`))).val() || {}; },
      // Referencia do MIS do dia (litros), so' indicativo na tela (2026-10-19). Sem permissao/sem dado = {}.
      async referenciaAberturas(dia) { try { return (await get(ref(db, `aberturas/${dia}/_mis`))).val() || {}; } catch { return {}; } },
      // Botao "Baixar consolidado (Excel)" (usuaria, 2026-10-28: so' ela e a Aiko): marca exportaAberturas no perfil;
      // o modelo da planilha (cadastros/modeloExcelAberturas) so' e' legivel com a marca (gerar_regras_acesso.py).
      podeExportarAberturas() { return profile.exportaAberturas === true; },
      async modeloExcelAberturas() { return (await get(ref(db, 'cadastros/modeloExcelAberturas'))).val(); },
      async historicoAberturas(dia, empDep) { return (await get(ref(db, `aberturasHistorico/${dia}/${empDep}`))).val() || {}; },
      // Grava o terminal inteiro numa operacao so' (valores + historico das mudancas). `linhas`:
      // [{produto, unidade, valores:{abertura, recebEfetuado, recebProgramado}, anteriores:{...}|null}].
      async salvarAberturaTerminal(dia, empDep, terminal, linhas) {
        const autorNome = profile.nome || user.email, caminhos = {};
        for (const l of linhas) {
          const chave = hex(l.produto);
          caminhos[`aberturas/${dia}/${empDep}/${chave}`] = {terminal, produto: l.produto, unidade: l.unidade, ...l.valores,
            atualizadoPor: user.uid, atualizadoPorNome: autorNome, atualizadoEm: serverTimestamp()};
          for (const campo of ['abertura', 'recebEfetuado', 'recebProgramado']) {
            const de = l.anteriores?.[campo] ?? null, para = l.valores[campo];
            if (de === para || (de === null && para === 0)) continue;   // campo em branco salvo como 0 nao e' alteracao
            caminhos[`aberturasHistorico/${dia}/${empDep}/${push(ref(db, `aberturasHistorico/${dia}/${empDep}`)).key}`] =
              {produto: l.produto, campo, de, para, por: user.uid, porNome: autorNome, em: serverTimestamp()};
          }
        }
        await update(ref(db), caminhos);
      },
    };
    // Fim comum do login (os dois caminhos: completo e so' Aberturas).
    const concluirEntrada = async () => {
      started = true;
      document.body.classList.remove('auth-pending'); el('login-screen').hidden = true;
      el('account-bar').hidden = false;
      el('account-email').textContent = `${profile.nome || user.email} · ${profile.perfil}`;
    };
    // Perfil 'base': ate' 2026-10-21 so' via a aba Aberturas; agora ve todas as abas do simulador como consulta
    // (usuaria: "deixa as outras abas pra eles verem tambem, como Alertas, Cenario") — edita so' as aberturas
    // dos terminais dele; nao salva cenario (canEdit e' so' administrador/regional).
    // A carga continua publicada por região, mas todo perfil baixa todas (sem segregação, 2026-10-09).
    const visibleRegions = ['SP', 'MG_RJ', 'CO'];
    const [metaSnapshot, regions, transitoSnapshot, ...regionSnapshots] = await Promise.all([
      get(ref(db, 'fontes/atual/meta')), get(ref(db, 'cadastros/regioes')), get(ref(db, 'transitoAoVivo')),
      ...visibleRegions.map(name => get(ref(db, `fontes/atual/regioes/${name}`))),
    ]);
    const envelope = metaSnapshot.val();
    if (!envelope?.conteudo) throw new Error('A carga de estoque ainda não foi publicada.');
    const data = JSON.parse(envelope.conteudo);
    data.records = [];
    data.history = {};
    // Transito FOB/CIF ao vivo (pedido da usuaria, 2026-10-02): publicado a parte, fora do ciclo de
    // 30 min do snapshot principal, por publicar_transito_ao_vivo.py (le direto o Firebase do portal
    // inbound). So' fica tao "ao vivo" quanto o recarregamento da pagina — mesmo nivel do resto da
    // tela, que ja' nao se atualiza sozinha dentro da mesma aba ("Recarregue a pagina...").
    data.transitoAoVivo = transitoSnapshot.val()?.porBase || null;
    window.SIM_TRANSITO_EM = transitoSnapshot.val()?.meta?.atualizadoEm || null;  // horario na linha do FOB/CIF
    for (const snap of regionSnapshots) {
      const part = snap.val();
      if (!part) continue;
      if (part.revision !== envelope.revision)
        throw new Error('A carga de estoque foi atualizada durante o carregamento. Recarregue a página.');
      const content = JSON.parse(part.conteudo);
      data.records.push(...content.records);
      for (const [day, items] of Object.entries(content.history || {}))
        data.history[day] = {...(data.history[day] || {}), ...items};
    }
    if (!data.records.length || !data.date || !data.bi || !data.revision)
      throw new Error('A carga de estoque está incompleta ou não há dados para a sua região.');
    try { await virarDiaSemRobo(data); } catch (e) { console.warn('[virada do dia sem o robô]', e); }
    if (version !== generation || auth.currentUser?.uid !== user.uid) return;
    window.ESTOQUE_DATA = data;
    window.SIM_AUTH = {uid: user.uid, email: user.email, profile, podeVerTelao, soTelao};
    window.SIM_CLOUD = {
      // Edita qualquer base: administrador e regional; perfil 'leitura' (Thiago/Thales) só consulta.
      canEdit(base) { return profile.admin === true || profile.perfil === 'regional'; },
      async list(base) { return (await get(ref(db, `cenarios/${hex(base)}`))).val() || {}; },
      async save(base, id, content, expected) {
        const result = await runTransaction(ref(db, `cenarios/${hex(base)}/${id}`), current => {
          if ((current === null) !== (expected === null)
              || (current && ['base', 'conteudo', 'atualizadoPor', 'atualizadoEm'].some(key => current[key] !== expected[key]))) return;
          return {base, conteudo: JSON.stringify(content), atualizadoPor: user.uid, atualizadoEm: serverTimestamp()};
        }, {applyLocally: false});
        if (!result.committed) throw new Error('Este cenário foi alterado por outra pessoa. Abra a versão atual antes de salvar.');
        return result.snapshot.val();
      },
      regionOf(base) { return regions.val()?.[hex(base)]; },
      // Chave estavel (destino ja e' o nivel acima no caminho) — nao usa o id da linha da planilha de
      // abertura porque a ordem das linhas pode mudar de um dia pro outro, quebrando a comparacao entre
      // dias na visao consolidada.
      dailyKey(deposito, produto, cenario) { return hex(`${deposito}|${produto}|${cenario}`); },
      async listDailyVersions(dia, base, chave) {
        return (await get(ref(db, `cenariosDia/${dia}/${hex(base)}/${chave}/versoes`))).val() || {};
      },
      // Numero da versao vem de um contador com runTransaction (mesmo padrao de contadoresViagem no
      // portal inbound), pra duas pessoas salvando ao mesmo tempo nunca ganharem o mesmo numero. Depois
      // do numero definido, grava o registro em versoes/<numero>; as regras recusam sobrescrever esse
      // caminho (create-only), entao a visao do dia nunca muda depois de salva.
      async saveDailyVersion(dia, base, chave, payload) {
        const contadorRef = ref(db, `cenariosDia/${dia}/${hex(base)}/${chave}/contador`);
        const resultado = await runTransaction(contadorRef, atual => (atual || 0) + 1);
        const numero = resultado.snapshot.val();
        const registro = {...payload, versao: numero, autor: user.uid, autorNome: profile.nome || user.email,
          atualizadoEm: serverTimestamp()};
        await set(ref(db, `cenariosDia/${dia}/${hex(base)}/${chave}/versoes/${numero}`), registro);
        return {...registro, numero};
      },
      async listDay(dia) { return (await get(ref(db, `cenariosDia/${dia}`))).val() || {}; },
      // Aba "Log mínimo" (2026-11-16): gravado toda terca 12h por log_estoque_minimo.py; so' leitura.
      async logEstoqueMinimoIndice() { return (await get(ref(db, 'logEstoqueMinimo/_indice'))).val() || {}; },
      async logEstoqueMinimo(dia) { return (await get(ref(db, `logEstoqueMinimo/${dia}`))).val() || {}; },
      // Painel Duvidas (2026-11-10): guarda a pergunta e o trecho do manual mostrado, com o perfil e SEM nome/uid
      // (usuaria: "nao precisa guardar o nome"). Vai no mesmo update que duvidasRitmo/<uid>: as regras aceitam
      // 1 pergunta a cada 3 s por pessoa. So' quem gerencia usuarios le (relatorio_duvidas.py).
      async registrarDuvida(pergunta, trecho) {
        const id = push(ref(db, 'duvidas')).key;
        await update(ref(db), {
          [`duvidas/${id}`]: {pergunta: String(pergunta).trim().slice(0, 200), trecho: String(trecho || '').slice(0, 200),
            achou: !!trecho, perfil: profile.perfil, em: serverTimestamp()},
          [`duvidasRitmo/${user.uid}`]: serverTimestamp()});
        return id;
      },
      async avaliarDuvida(id, ajudou) { await set(ref(db, `duvidas/${id}/ajudou`), !!ajudou); },
      ...aberturasApi,
      // Aba Usuarios: desde o login central (2026-11-03) so' leva a' tela de Usuarios do portal; aparece para o
      // admin geral e o key user do Nextoques.
      gerenciaUsuarios,
      // Dias 15..29 sob demanda (botao "+ fim do LE", 2026-10-19): {record_id: {iso: dia}} das 3 regioes.
      async carregarExtensao() {
        const partes = await Promise.all(visibleRegions.map(r => get(ref(db, `fontes/extensao/${r}`)).then(s => s.val()).catch(() => null)));
        const saida = {};
        const diaCarga = data.contingencia?.de || data.date;   // na virada sem o robo, a extensao e' da carga antiga
        for (const p of partes) if (p?.conteudo && p.data === diaCarga) Object.assign(saida, JSON.parse(p.conteudo));
        return saida;
      },
      // Varias datas em paralelo (visao semanal) — cada dia falho vira {} em vez de derrubar a semana toda.
      async listRange(dias) {
        const arvores = await Promise.all(dias.map(dia => get(ref(db, `cenariosDia/${dia}`)).then(s => s.val() || {}).catch(() => ({}))));
        return Object.fromEntries(dias.map((dia, i) => [dia, arvores[i]]));
      },
    };
    for (const name of ['motor.js', 'sugestao.js', 'app.js', 'editor.js', 'automatico.js', 'cenarios.js', 'compartilhado.js', 'dia.js', 'aberturas.js', 'usuarios.js', 'duvidas.js', 'log_minimo.js']) await script(name);
    window.dispatchEvent(new Event('simulador:pronto'));
    await concluirEntrada();
    const cont = data.contingencia;
    el('auto-status').textContent = cont
      ? `⚠️ O robô ainda não atualizou hoje. Aberturas: o que as bases salvaram hoje no portal (${cont.comPortal} de ${cont.total}; o resto fica 0). Vendas, LE, pedidos e trânsito da carga de ${dataBr(cont.de)}. Quando o robô publicar, aparece o aviso para recarregar.`
      : `Fontes de ${data.date}. A tela atualiza sozinha quando sai uma carga nova.`;
    const sync = el('sync-status');
    const telao = document.body.classList.contains('modo-telao');
    const textoSync = () => {
      if (!sync || !data.bi?.extractedAt) return;
      const quando = new Date(data.bi.extractedAt), hm = d => d.toLocaleString('pt-BR', {hour: '2-digit', minute: '2-digit'});
      const dataHora = {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'};
      if (telao) {
        const horario = data => data.toLocaleString('pt-BR', {...dataHora, timeZone: 'America/Sao_Paulo'});
        const horarios = [['Fontes', horario(quando)], ['Trânsito', transitoEm ? horario(transitoEm) : '—']];
        sync.replaceChildren(...horarios.map(([fonte, valor]) => {
          const item = document.createElement('span');
          const rotulo = document.createElement('small');
          const hora = document.createElement('strong');
          rotulo.textContent = fonte;
          hora.textContent = valor;
          item.append(rotulo, hora);
          return item;
        }));
      } else {
        sync.textContent = (data.contingencia ? `⚠️ Robô sem atualizar hoje · carga de ${dataBr(data.contingencia.de)} · ` : '')
          + 'Sincronizado ' + quando.toLocaleString('pt-BR', dataHora)
          + (transitoEm ? ` · trânsito ${hm(transitoEm)}` : '');
      }
      sync.classList.toggle('contingencia', !!data.contingencia);
      sync.title = 'Dados das fontes lidos em ' + quando.toLocaleString('pt-BR')
        + (transitoEm ? `\nTrânsito FOB/CIF atualizado em tempo real às ${transitoEm.toLocaleTimeString('pt-BR')}` : '');
    };
    // Transito em TEMPO REAL (2026-10-10, igual ao portal inbound): escuta transitoAoVivo/meta; quando
    // o transito_tempo_real.py publica, baixa SO' as bases alteradas, troca em D.transitoAoVivo e refaz a
    // tela com select() — que preserva o que a pessoa editou (mergeSource/sourceBaseline). Se ela estiver
    // digitando num campo, espera sair do campo pra nao roubar o foco.
    let transitoEm = transitoSnapshot.val()?.meta?.atualizadoEm ? new Date(transitoSnapshot.val().meta.atualizadoEm) : null;
    let ultimoMeta = transitoSnapshot.val()?.meta?.atualizadoEm || null, refazerPendente = false;
    const digitando = () => document.activeElement?.matches?.('input, select, textarea');
    const refazer = () => {
      if (digitando()) { refazerPendente = true; return; }
      refazerPendente = false;
      if (telao) window.dispatchEvent(new Event('simulador:fontes-atualizadas'));
      try { window.select?.(); } catch (e) { console.warn('Falha ao atualizar o trânsito na tela', e); }
    };
    document.addEventListener('focusout', () => setTimeout(() => { if (refazerPendente) refazer(); }, 300));
    onValue(ref(db, 'transitoAoVivo/meta'), async snap => {
      const meta = snap.val();
      if (!meta?.atualizadoEm || meta.atualizadoEm === ultimoMeta) return;
      ultimoMeta = meta.atualizadoEm;
      const alteradas = Array.isArray(meta.alteradas) ? meta.alteradas : null;
      try {
        if (!alteradas) data.transitoAoVivo = (await get(ref(db, 'transitoAoVivo/porBase'))).val() || {};
        else {
          data.transitoAoVivo = data.transitoAoVivo || {};
          const novos = await Promise.all(alteradas.map(ed => get(ref(db, `transitoAoVivo/porBase/${ed}`))));
          alteradas.forEach((ed, i) => { const v = novos[i].val(); if (v) data.transitoAoVivo[ed] = v; else delete data.transitoAoVivo[ed]; });
        }
        transitoEm = new Date(meta.atualizadoEm); window.SIM_TRANSITO_EM = meta.atualizadoEm; textoSync();
        if (!alteradas || alteradas.length) refazer();
        else document.querySelectorAll('.fonte-hora[data-fonte="transito"]').forEach(n => { n.outerHTML = window.horaFonte?.('transito') || ''; });
      } catch (e) { console.warn('Falha ao baixar o trânsito atualizado', e); }
    });
    // Carga principal AO VIVO (usuaria, 2026-10-21: "delays de um usuario pra outro ... de puxar os dados"): antes a
    // carga so' era lida ao abrir a pagina, entao quem abriu antes da ultima publicacao ficava com numeros velhos
    // ate' dar F5. Agora escuta fontes/atual/meta; quando muda a revisao, baixa as 3 regioes de novo, troca no
    // proprio objeto D (mesma referencia do app.js) e refaz a tela com select() — preserva o que a pessoa editou.
    // Carga de OUTRO dia muda o eixo de datas inteiro: ai' so' avisa no topo pra recarregar a pagina.
    // So' baixa com a aba do navegador VISIVEL (2026-10-21: cada carga tem ~5 MB e o plano gratuito do Firebase da'
    // 10 GB/mes de download): aba em segundo plano guarda a revisao nova e baixa uma vez so' quando voltar.
    let revisaoAtual = envelope.revision, baixandoCarga = false, metaPendente = null;
    const aoMudarMeta = async meta => {
      if (!meta?.revision || meta.revision === revisaoAtual || baixandoCarga) return;
      if (document.hidden) { metaPendente = meta; return; }
      metaPendente = null;
      baixandoCarga = true;
      try {
        const nova = JSON.parse(meta.conteudo);
        // Na virada sem o robo, qualquer carga nova (mesmo a de hoje) troca a base inteira: pede pra recarregar.
        if (nova.date !== data.date || data.contingencia) {
          if (sync) { sync.textContent = '⟳ Carga de um novo dia publicada · clique para atualizar'; sync.style.cursor = 'pointer'; sync.onclick = () => location.reload(); }
          return;
        }
        const partes = await Promise.all(visibleRegions.map(name => get(ref(db, `fontes/atual/regioes/${name}`))));
        const records = [], history = {};
        for (const s of partes) {
          const part = s.val();
          if (!part) continue;
          if (part.revision !== meta.revision) return;  // publicacao em andamento: a proxima mudanca do meta traz tudo
          const content = JSON.parse(part.conteudo);
          records.push(...content.records);
          for (const [day, items] of Object.entries(content.history || {})) history[day] = {...(history[day] || {}), ...items};
        }
        const transitoAtual = data.transitoAoVivo;
        Object.assign(data, nova, {records, history, transitoAoVivo: transitoAtual});
        revisaoAtual = meta.revision;
        textoSync();
        refazer();
      } catch (e) { console.warn('Falha ao baixar a carga atualizada', e); }
      finally { baixandoCarga = false; }
    };
    onValue(ref(db, 'fontes/atual/meta'), snap => aoMudarMeta(snap.val()));
    document.addEventListener('visibilitychange', () => { if (!document.hidden && metaPendente) aoMudarMeta(metaPendente); });
    textoSync();
  } catch (error) { falhaEntrada(errorText(error)); }
}
