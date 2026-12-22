'use strict';
// Visao do dia (refeita a pedido da usuaria, 2026-10-14): matriz cidade x produto, OK/NOK, olhando hoje
// + 5 dias com a VMD reprojetada como saida. Calculada na hora para todas as bases do snapshot (nao
// depende de cenario salvo); a cidade fica com a situacao do PIOR deposito. As abas antigas de
// simulacoes salvas ("Simulações de hoje" e "Por data") sairam: "nao faz sentido isso aqui".
(() => {
  const cloud = window.SIM_CLOUD;
  const view = $('dia-view'), abrir = $('ver-dia'), fechar = $('dia-fechar');
  const podeVerTelao = window.SIM_AUTH?.podeVerTelao === true;
  const telao = podeVerTelao && /\/alertas(?:\/index\.html|\/)?$/.test(location.pathname);

  // Janela e regras (mesmas de antes, so' que em hoje + 5 dias, nao 14):
  // critico = fechamento negativo ou abaixo do lastro em algum dia; atencao = sem critico, mas algum dia
  // com fechamento igual ou abaixo do minimo. Critico HOJE tem cor propria (vermelho sangue).
  const DIAS_A_FRENTE = 5;
  const REGIONAIS = [['SP', 'SP'], ['CO', 'CO'], ['MG_RJ', 'MG + RJ'], ['OUTRAS', 'Outras']];
  const CENARIO = 'VMD';
  const SITUACOES = {
    'critico-hoje': {rotulo: 'Crítico hoje', peso: 0},
    critico: {rotulo: 'Crítico até D+' + DIAS_A_FRENTE, peso: 1},
    // Tanque cheio (usuaria, 15/12/2026): acima da capacidade hoje ou com risco de passar dela ate' D+5. OK fica
    // so' entre o estoque minimo e a capacidade.
    cheio: {rotulo: 'TQ cheio', peso: 2}, // "TQ" no lugar de "Tanque" (usuaria, 22/12/2026)
    atencao: {rotulo: 'Atenção', peso: 3},
    ok: {rotulo: 'OK', peso: 4},
  };
  // Colunas na ordem da planilha da usuaria; produto que nao estiver aqui entra no fim com o proprio nome.
  const COLUNAS = [['Gasolina A', 'Gasolina'], ['Gasolina Premium', 'Gasolina Premium'], ['Diesel S10 A', 'S10'],
    ['Diesel S500 A', 'S500'], ['Etanol Anidro', 'Anidro'], ['Etanol Hidratado', 'Hidratado'], ['Biodiesel', 'B100']];

  function abrirCenario(base, produto, cenario = CENARIO) {
    // Perfil 'base' nao ve a aba Simulacao de estoques (usuaria, 2026-10-21): o clique nos Alertas nao leva pra la'.
    if (window.SIM_AUTH?.profile?.perfil === 'base') return;
    trocarAba('simulacao');
    // Mesmo caminho de quem escolhe na mao (onchange), pra marcar os chips de deposito/empresa —
    // so' trocar o .value dos selects deixava a tela sem base selecionada.
    const registro = D.records.find(r => r.base === base && r.product === produto) || D.records.find(r => r.base === base);
    if (registro) {
      $('cidade').value = cidadeDe(registro); $('cidade').onchange();
      $('deposito').value = depositoDe(registro); $('deposito').onchange();
      $('empresa').value = empresaDe(registro); $('empresa').onchange();
    }
    // Produto agora e' multi (produtosAtivos, app.js 2026-10-29): abre so' aquele.
    if ([...$('product').options].some(o => o.value === produto)) { produtosAtivos = new Set([produto]); $('product').value = produto; }
    $('scenario').value = cenario; select();
    scrollTo({top: 0, behavior: 'smooth'});
  }

  const iso = i => day(i);
  const dataCurta = d => new Date(d + 'T12:00:00').toLocaleDateString('pt-BR', {day: '2-digit', month: '2-digit'});
  const indiceHoje = () => Math.max(0, Math.round((new Date(simulationToday() + 'T12:00:00') - new Date(D.date + 'T12:00:00')) / 86400000));

  // "Em trânsito" do BI (coluna transito_caminhoes): so' FOB com status Em Andamento ou Viagem Finalizada,
  // de hoje em diante — sem CIF e sem Frota Dedicada/Placa Enviada (que o simulador conta no grafico).
  // Conferido 2026-10-14: com isso o ranking bateu 15 de 15 cidades com o BI.
  const STATUS_TRANSITO_BI = ['Em Andamento', 'Viagem Finalizada'];
  function transitoBI(r, hojeIso) {
    const porDia = D.transitoAoVivo?.[r.bi?.emp_dep]?.[r.bi?.material];
    if (!porDia) return 0;
    let total = 0;
    for (const [dia, dados] of Object.entries(porDia)) {
      if (dia < hojeIso) continue;
      for (const v of dados?.viagens || []) if (v.modal === 'fob' && STATUS_TRANSITO_BI.includes(v.status)) total += v.volume || 0;
    }
    return total;
  }

  // Situacao de um registro (base + deposito + empresa + produto) na janela hoje..hoje+5.
  // Filtro "Vendas" dos Alertas (usuaria, 2026-11-13: "o alerta mudar com base no filtro que eu coloco na saida"):
  // mesmas 4 opcoes dos botoes de venda do simulador (cenarios.js:modes). Abre sempre na VMD reprojetada.
  const ROTULO_VENDA = {VMD: 'VMD reprojetada', 'Disp MIS': 'Disp. MIS', 'Pedidos em tela': 'Pedidos em tela', Real: 'Faturamento'};
  function avaliar(r, cenario = CENARIO) {
    const content = fresh(r, cenario, 'auto'), resultado = E.calculate(content, n);
    const inicio = indiceHoje(), fim = Math.min(resultado.length - 1, inicio + DIAS_A_FRENTE);
    if (inicio > fim) return null;
    let primeiroCritico = null, atencao = false, menor = Infinity, diaMenor = null, ruptura = null;
    const capacidade = r.capacidadeFisica ?? content.capacity ?? null;
    const picos = [];
    for (let i = inicio; i <= fim; i++) {
      const fechamento = resultado[i].close;
      if (fechamento < menor) { menor = fechamento; diaMenor = i; }
      const critico = fechamento < 0 || (content.lastro !== null && fechamento < content.lastro);
      if (critico && primeiroCritico === null) primeiroCritico = i;
      if (!critico && content.min !== null && fechamento <= content.min) atencao = true;
      if (fechamento < 0 && ruptura === null) ruptura = i;
      // Pro "Tanque cheio": o que chega no dia e quanto fica no tanque logo depois de descarregar.
      picos.push({chegada: resultado[i].incoming || 0, aposDescarga: resultado[i].opening + (resultado[i].incoming || 0)});
    }
    const situacao = primeiroCritico !== null ? (primeiroCritico === inicio ? 'critico-hoje' : 'critico') : atencao ? 'atencao' : 'ok';
    // Sem venda prevista (VMD) na janela: fica fora dos Alertas (usuaria, 2026-10-14), mas segue no Cenario.
    // Quem entra nos Alertas continua decidido pela VMD em qualquer filtro de vendas: com Pedidos em tela, por
    // exemplo, os dias sem pedido valem 0 e o produto sumiria da matriz justo quando a abertura e' o que importa.
    let vendaJanela = 0;
    for (let i = inicio; i <= fim; i++) vendaJanela += (cenario === 'VMD' ? content.movements.sale[i] : r.bi?.days?.[iso(i)]?.vmd) || 0;
    // Pro ranking de dias de estoque: abertura de hoje (ja' projetada, se a planilha for de dia anterior)
    // e a VMD reprojetada de hoje.
    return {situacao, semVmd: vendaJanela <= 0, aberturaHoje: resultado[inicio].opening, vmdHoje: content.movements.sale[inicio] || 0,
      vmdPlanejada: r.bi?.vmdPlanejada ?? null,
      // Igual ao BI ('Abertura Estoque' = abertura - lastro; 'Estoque total' = isso + em transito de hoje em diante).
      lastroHoje: content.lastro || 0,
      transitoFuturo: transitoBI(r, iso(inicio)),
      // Visao consolidada (usuaria, 2026-12-14): o mesmo transito da tabela de simulacao ("Trânsito real": FOB + CIF
      // com placa), de hoje ate' o fim da janela carregada — o transitoBI acima (so' Em Andamento/Finalizada) nao batia.
      transitoGrade: (() => { let t = 0; for (let i = inicio; i < resultado.length; i++) t += (content.movements.fob?.[i] || 0) + (content.movements.cif?.[i] || 0); return t; })(),
      // Viagens reais por tras desse transito (carretas de verdade, nao volume / 60).
      viagensGrade: (() => { const ids = new Set(); for (let i = inicio; i < resultado.length; i++) for (const m of ['fob', 'cif']) for (const v of viagensContadas(r, iso(i), m, 'auto', false)) ids.add(v.idViagem || `${m}|${i}|${ids.size}`); for (let i = inicio; i < resultado.length; i++) for (const t of transfViagensDoRegistro(r, iso(i), entradaNoDia('auto', iso(i)))) ids.add(t.viagem || `transf|${i}|${ids.size}`); return [...ids]; })(),
      menor, diaMenor: iso(diaMenor), capacidade, picos, primeiroCritico: primeiroCritico === null ? null : iso(primeiroCritico),
      ruptura: ruptura === null ? null : iso(ruptura), inicio: iso(inicio), fim: iso(fim)};
  }

  function calcular(cenario = CENARIO) {
    const itens = [];
    for (const r of D.records) {
      try { const av = avaliar(r, cenario); if (av) itens.push({registro: r, cidade: cidadeDe(r), produto: r.product, ...av}); }
      catch { /* registro sem dado suficiente pro calculo (ex.: sem abertura); fica fora */ }
    }
    return itens;
  }

  // Pior deposito da cidade por produto (pedido da usuaria: "nao precisa abrir por deposito").
  function matriz(itens) {
    const celulas = new Map();
    for (const it of itens) {
      const chave = `${it.cidade}|${it.produto}`, atual = celulas.get(chave);
      if (!atual) { celulas.set(chave, {pior: it, itens: [it]}); continue; }
      atual.itens.push(it);
      const p = SITUACOES[it.situacao].peso - SITUACOES[atual.pior.situacao].peso;
      if (p < 0 || (p === 0 && it.menor < atual.pior.menor)) atual.pior = it;
    }
    // Tanque cheio e' da CIDADE (usuaria, 15/12/2026: "ate' a capacidade maxima daquela cidade") e so' quando TEM
    // CAMINHAO CHEGANDO que nao cabe ("quero so' se tiver transito acima do estoque mesmo"): num dia de hoje ate' D+5
    // com entrada, o estoque do inicio do dia + o que chega, somando os depositos com tanque, passa da soma dos
    // tanques. Acima do tanque sem nada chegando (so' vendendo) nao e' alerta: segue OK/Atencao. Por deposito nao
    // daria: em tanque compartilhado a capacidade e' dividida por empresa e o estoque nao.
    // Critico continua na frente; tanque cheio fica na frente de Atencao e de OK.
    for (const c of celulas.values()) {
      const comTanque = c.itens.filter(it => it.capacidade > 0);
      if (!comTanque.length || c.pior.situacao.startsWith('critico')) continue;
      const capacidade = comTanque.reduce((t, it) => t + it.capacidade, 0);
      const dias = Math.min(...comTanque.map(it => it.picos.length));
      for (let k = 0; k < dias; k++) {
        const chegada = comTanque.reduce((t, it) => t + it.picos[k].chegada, 0);
        const total = comTanque.reduce((t, it) => t + it.picos[k].aposDescarga, 0);
        if (chegada > 0 && total > capacidade) {
          c.cheio = {capacidade, total, chegada, dia: iso(indiceHoje() + k)};
          c.pior = {...c.pior, situacao: 'cheio'};
          break;
        }
      }
    }
    return celulas;
  }

  function textoCelula(c) {
    const it = c.pior;
    if (it.situacao === 'ok') return 'OK';
    if (it.situacao === 'atencao') return 'Atenção';
    // Data do dia que nao cabe embaixo; se for hoje, tudo em negrito com "hoje" (usuaria, 21/12/2026)
    if (it.situacao === 'cheio') {
      const dia = c.cheio?.dia;
      if (!dia) return 'TQ cheio';
      return dia === iso(indiceHoje())
        ? '<strong>TQ cheio · hoje</strong>'
        : `TQ cheio · ${dataCurta(dia)}`;
    }
    return it.situacao === 'critico-hoje' ? 'NOK · hoje' : `NOK · ${dataCurta(it.primeiroCritico)}`;
  }
  // Popup ao passar o mouse na celula (pedido da usuaria, 2026-10-14: os cartoes por cidade sairam;
  // o detalhe aparece so' ao "relar" no dia). Uma linha por deposito/empresa da cidade, pior primeiro.
  function popupCelula(c) {
    const it = c.pior;
    const depositos = [...c.itens].sort((a, b) => SITUACOES[a.situacao].peso - SITUACOES[b.situacao].peso || a.menor - b.menor);
    return `<strong>${esc(it.cidade)} · ${esc(it.produto)}</strong><p>${esc(SITUACOES[it.situacao].rotulo)}, de ${dataCurta(it.inicio)} a ${dataCurta(it.fim)}</p>`
      + (c.cheio ? `<p>Em ${dataCurta(c.cheio.dia)} chegam ${fmt(c.cheio.chegada)} m³ e, somando os depósitos, o tanque fica com ${fmt(c.cheio.total)} m³ para ${fmt(c.cheio.capacidade)} m³ de capacidade.</p>` : '')
      + `<dl>${depositos.map(d => `<div><dt>${esc(depositoDe(d.registro))} · ${esc(empresaDe(d.registro))}</dt><dd>${esc(SITUACOES[d.situacao].rotulo)} · menor ${fmt(d.menor)} m³ em ${dataCurta(d.diaMenor)}${d.capacidade > 0 ? ` · tanque ${fmt(d.capacidade)} m³` : ''}${d.ruptura ? ` · ruptura ${dataCurta(d.ruptura)}` : ''}</dd></div>`).join('')}</dl>`
      + `<p>Clique para abrir ${depositos.length > 1 ? 'o pior depósito' : 'este depósito'} no simulador.</p>`;
  }

  const campoRegiao = $('semana-regiao'), campoBusca = $('semana-base'), campoSituacao = $('semana-situacao'),
    campoVenda = $('semana-venda'), statusEl = $('semana-status'), barra = $('semana-barra'), tabela = $('matriz-risco'), popup = $('matriz-popover'),
    campoProdutoRanking = $('ranking-produto'), ranking = $('ranking-lista'), campoTransito = $('ranking-transito');

  // Ranking de dias de estoque por cidade (pedido da usuaria, 2026-10-14, igual ao visual "Ranking Dias
  // de Estoque" do BI): dias = abertura de hoje / VMD reprojetada de hoje, somando todos os depositos
  // (e todos os produtos, se nenhum for escolhido). A cor da barra e' a pior situacao da matriz.
  function renderRanking(itens, colunas, celulas) {
    const produto = campoProdutoRanking.value;
    const opcoes = [['', 'Todos os produtos'], ...colunas];
    if (campoProdutoRanking.options.length !== opcoes.length) {
      campoProdutoRanking.innerHTML = opcoes.map(([v, r]) => `<option value="${esc(v)}">${esc(r)}</option>`).join('');
      campoProdutoRanking.value = opcoes.some(([v]) => v === produto) ? produto : '';
    }
    const escolhido = campoProdutoRanking.value;
    const porCidade = new Map();
    for (const it of itens) {
      if (escolhido && it.produto !== escolhido) continue;
      const c = porCidade.get(it.cidade) || {abertura: 0, vmd: 0};
      c.abertura += estoqueTotal(it); c.vmd += vmdRef(it);
      porCidade.set(it.cidade, c);
    }
    const piorSituacao = cid => {
      const pesos = colunas.filter(([p]) => !escolhido || p === escolhido).map(([p]) => celulas.get(`${cid}|${p}`)).filter(Boolean).map(c => c.pior.situacao);
      return pesos.sort((a, b) => SITUACOES[a].peso - SITUACOES[b].peso)[0] || 'ok';
    };
    // Com todos os produtos juntos, a barra fica na cor neutra (um produto ruim pintaria a cidade inteira).
    const linhas = [...porCidade.entries()].filter(([, c]) => c.vmd >= 1).map(([cidade, c]) => ({cidade, dias: c.abertura / c.vmd, ...c, situacao: escolhido ? piorSituacao(cidade) : 'neutra'}))
      .sort((a, b) => b.dias - a.dias);
    const maximo = Math.max(...linhas.map(l => l.dias), 1);
    if (cidadeRanking && !linhas.some(l => l.cidade === cidadeRanking)) cidadeRanking = null;
    ranking.innerHTML = !linhas.length ? '<p class="muted">Sem VMD para calcular os dias de estoque.</p>'
      : linhas.map(l => `<button type="button" class="ranking-linha${l.cidade === cidadeRanking ? ' selecionada' : ''}" data-ranking-cidade="${esc(l.cidade)}" title="${esc(`${l.cidade}: estoque total (abertura − lastro + trânsito) ${fmt(l.abertura)} m³ ÷ VMD planejada ${fmt(l.vmd)} m³/dia = ${dias1(l.dias)} dias. Clique para ver por produto.`)}">
        <span class="ranking-cidade">${esc(l.cidade)}</span>
        <span class="ranking-trilho"><span class="ranking-barra ${l.situacao}" style="width:${Math.max(1, l.dias / maximo * 100)}%"></span></span>
        <span class="ranking-valor">${dias1(l.dias)}</span></button>`).join('');
    renderPorProduto(itens, colunas);
  }
  const dias1 = v => v.toFixed(1).replace('.', ',');
  // VMD do Cenario = 'VMD Planejada' do BI (media por dia util de hoje ate' o fim do mes, calculada na carga);
  // carga antiga sem esse campo cai na VMD de hoje.
  const vmdRef = it => it.vmdPlanejada ?? Math.max(it.vmdHoje, 0);
  const aberturaLiquida = it => Math.max(it.aberturaHoje, 0) - (it.lastroHoje || 0);
  // Ticzinho "Considerar trânsito" (usuaria, 2026-10-14): marcado = igual ao BI; desmarcado = so' a abertura.
  const comTransito = () => campoTransito.checked;
  const estoqueTotal = it => aberturaLiquida(it) + (comTransito() ? (it.transitoFuturo || 0) : 0);

  // Quadro por produto ao lado do ranking (pedido da usuaria, 2026-10-14, igual ao BI: Abertura Estoque,
  // VMD Planejada, Dias Estoque), mais o tamanho do tanque. Todas as cidades, ou a cidade clicada no ranking.
  let cidadeRanking = null;
  function renderPorProduto(itens, colunas) {
    const alvo = $('ranking-produtos');
    const escolhidos = itens.filter(it => !cidadeRanking || it.cidade === cidadeRanking);
    const linhas = colunas.map(([produto, rotulo]) => {
      const doProduto = escolhidos.filter(it => it.produto === produto);
      if (!doProduto.length) return null;
      const soma = f => doProduto.reduce((s, it) => s + f(it), 0);
      const abertura = soma(aberturaLiquida), transito = soma(it => it.transitoFuturo || 0), vmd = soma(vmdRef);
      const capacidade = it => it.registro.capacidadeFisica ?? it.registro.policy?.capacity ?? 0;
      const tanque = soma(capacidade);
      // Autonomia do tanque (pedido da usuaria, 2026-10-14): tanque / VMD = quantos dias de venda o tanque
      // cheio aguenta. So' a VMD de quem tem capacidade, pra venda no bico nao diminuir a autonomia.
      const vmdComTanque = soma(it => (capacidade(it) > 0 ? vmdRef(it) : 0));
      return {rotulo, abertura, transito, vmd, tanque, vmdComTanque, dias: vmd >= 1 ? (abertura + (comTransito() ? transito : 0)) / vmd : null, autonomia: tanque > 0 && vmdComTanque > 0 ? tanque / vmdComTanque : null};
    }).filter(Boolean);
    // Linha de total (pedido da usuaria, 2026-10-14: "faca um somatorio"): volumes somados; dias e
    // autonomia recalculados sobre os totais (nao e' soma nem media dos dias de cada produto).
    const total = ['abertura', 'transito', 'vmd', 'tanque', 'vmdComTanque'].reduce((t, k) => ({...t, [k]: linhas.reduce((s, l) => s + l[k], 0)}), {});
    total.dias = total.vmd >= 1 ? (total.abertura + (comTransito() ? total.transito : 0)) / total.vmd : null;
    total.autonomia = total.tanque > 0 && total.vmdComTanque > 0 ? total.tanque / total.vmdComTanque : null;
    alvo.innerHTML = `<div class="ranking-produtos-topo"><strong>${esc(cidadeRanking || 'Todas as cidades')}</strong>${cidadeRanking ? ' <button type="button" id="ranking-limpar">ver todas</button>' : '<small>clique numa cidade do ranking para filtrar</small>'}</div>
      <table class="ranking-produtos-tabela"><thead><tr><th>Produto</th><th title="Abertura de hoje menos o lastro mínimo">Abertura estoque</th><th>Em trânsito</th><th>VMD planejada</th><th>Dias de estoque</th><th>Tamanho do tanque</th><th title="Tamanho do tanque ÷ VMD planejada: quantos dias de venda o tanque cheio aguenta">Autonomia do tanque (dias)</th></tr></thead>
      <tbody>${linhas.map(l => `<tr><th>${esc(l.rotulo)}</th><td>${fmt(l.abertura)}</td><td>${fmt(l.transito)}</td><td>${fmt(l.vmd)}</td><td>${l.dias == null ? '—' : dias1(l.dias)}</td><td>${l.tanque ? fmt(l.tanque) : '<span class="sem-capacidade">Sem capacidade estabelecida</span>'}</td><td>${l.autonomia == null ? '—' : dias1(l.autonomia)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><th>Total</th><td>${fmt(total.abertura)}</td><td>${fmt(total.transito)}</td><td>${fmt(total.vmd)}</td><td>${total.dias == null ? '—' : dias1(total.dias)}</td><td>${total.tanque ? fmt(total.tanque) : '—'}</td><td>${total.autonomia == null ? '—' : dias1(total.autonomia)}</td></tr></tfoot></table>`;
  }
  $('ranking-dias-bloco').addEventListener('click', event => {
    const linha = event.target.closest('[data-ranking-cidade]');
    if (linha) { cidadeRanking = cidadeRanking === linha.dataset.rankingCidade ? null : linha.dataset.rankingCidade; renderCenario(); return; }
    if (event.target.closest('#ranking-limpar')) { cidadeRanking = null; renderCenario(); }
  });

  // Sem Diesel S10 B / S500 B nos Alertas e no Cenário (usuária, 15/12/2026).
  const ehDieselB = p => /S\s?(10|500)[\s-]*B\b/i.test(p || '');
  function colunasDe(itens) {
    const presentes = new Set(itens.map(it => it.produto).filter(p => !ehDieselB(p)));
    return COLUNAS.filter(([p]) => presentes.has(p))
      .concat([...presentes].filter(p => !COLUNAS.some(([c]) => c === p)).sort().map(p => [p, p]));
  }
  // Ranking + quadro por produto ficam na aba Cenario (pedido da usuaria, 2026-10-14); a aba Alertas
  // fica so' com a matriz. Aqui sem filtro de regiao/cidade: visao geral de todas as cidades do login.
  function renderCenario() {
    ranking.innerHTML = '';
    const itens = calcular();
    const colunas = colunasDe(itens);
    renderRanking(itens, colunas, matriz(itens));
    renderConsolidado(itens, COLUNAS_CONS.filter(([p]) => itens.some(it => it.produto === p)));
  }

  // Visao consolidada por cidade (enxugada 15/12/2026: "extremamente poluido" -> so' estoque + cts; tanque e m3 no title) (pedido da usuaria, 2026-12-14, no lugar dos filtros + politica que
  // ficavam embaixo da aba Cenario; modelo = "Dashboard de Estoques" da SIM): linha = cidade, para cada
  // produto o estoque de hoje (abertura inteira, com lastro) e a % de ocupacao do tanque, com o transito
  // embaixo. Linha "Total geral" no topo; cidades agrupadas por regional como nos Alertas.
  const campoConsAlertas = $('cons-alertas'), tabelaCons = $('cons-tabela');
  // Faixas (usuaria, 2026-12-14): ate' 20% vermelho, 20-70% amarelo, 70-100% verde, acima do tanque roxo piscando com ⚠.
  const faixaOcupacao = p => (p <= 0.2 ? 'cons-baixa' : p < 0.7 ? 'cons-media' : p <= 1 ? 'cons-boa' : 'cons-acima');
  const ehAlerta = p => p != null && (p <= 0.2 || p > 1);
  // So' os produtos principais (usuaria, 2026-12-14): sem Gasolina Premium e sem Diesel S10 B / S500 B.
  const COLUNAS_CONS = COLUNAS.filter(([p]) => p !== 'Gasolina Premium');
  // Cidades abertas no '+' (deposito · empresa por linha); some ao recarregar a pagina.
  const consAbertas = new Set();
  const CIDADES_FORA_CONS = ['Paulinia OPLA', 'Paulínia OPLA'];
  function renderConsolidado(itens, colunas) {
    const capacidade = it => it.registro.capacidadeFisica ?? it.registro.policy?.capacity ?? 0;
    const soma = lista => lista.reduce((t, it) => { (it.viagensGrade || []).forEach(id => t.viagens.add(id)); return {...t, estoque: t.estoque + Math.max(it.aberturaHoje, 0), tanque: t.tanque + capacidade(it), transito: t.transito + (it.transitoGrade || 0)}; },
      {estoque: 0, tanque: 0, transito: 0, viagens: new Set()});
    const ocupacao = c => (c.tanque > 0 ? c.estoque / c.tanque : null);
    const porCidade = new Map();
    for (const it of itens) {
      const chave = `${it.cidade}|${it.produto}`;
      if (!porCidade.has(chave)) porCidade.set(chave, []);
      porCidade.get(chave).push(it);
    }
    const celula = new Map([...porCidade].map(([k, lista]) => [k, soma(lista)]));
    const soAlertas = campoConsAlertas.checked;
    // Paulinia OPLA fora da visao consolidada (usuaria, 2026-12-14).
    itens = itens.filter(it => colunas.some(([p]) => p === it.produto) && !CIDADES_FORA_CONS.includes(it.cidade));
    const cidades = [...new Set(itens.map(it => it.cidade))].sort((a, b) => a.localeCompare(b, 'pt-BR'))
      .filter(cid => !soAlertas || colunas.some(([p]) => celula.has(`${cid}|${p}`) && ehAlerta(ocupacao(celula.get(`${cid}|${p}`)))));
    const pares = (c, destaque) => {
      if (!c) return '<td class="cons-vazio">—</td><td class="cons-vazio"></td>';
      const p = ocupacao(c), apagado = soAlertas && !destaque && !ehAlerta(p);
      const est = `<td class="cons-estoque${apagado ? ' cons-apagado' : ''}">${fmt(c.estoque)}${c.viagens.size ? `<small title="${esc(`Em trânsito de hoje em diante: ${fmt(c.transito)} m³`)}">🚚 ${c.viagens.size} cts</small>` : ''}</td>`;
      if (p == null) return est + `<td class="cons-ocup cons-sem${apagado ? ' cons-apagado' : ''}" title="Sem capacidade estabelecida"><span>—</span></td>`;
      const pct = Math.round(p * 100), faixa = faixaOcupacao(p);
      return est + `<td class="cons-ocup${apagado ? ' cons-apagado' : ''}" title="${esc(`${fmt(c.estoque)} m³ de ${fmt(c.tanque)} m³ de tanque`)}"><span class="cons-pct ${faixa}">${faixa === 'cons-acima' ? '<span class="cons-aviso" title="Acima da capacidade do tanque">⚠</span>' : ''}${pct}%</span><span class="cons-trilho"><span class="cons-barra ${faixa}" style="width:${Math.min(100, Math.max(2, pct))}%"></span></span></td>`;
    };
    if (!cidades.length) { tabelaCons.innerHTML = `<tbody><tr><td class="cons-vazio">${soAlertas ? 'Nenhuma cidade com ocupação até 20% ou acima da capacidade.' : 'Sem dados para montar a visão.'}</td></tr></tbody>`; return; }
    const totalProduto = p => soma(itens.filter(it => it.produto === p));
    const regiaoDaCidade = new Map(itens.map(it => [it.cidade, cloud.regionOf(it.registro.base) || 'OUTRAS']));
    // '+' na cidade abre uma linha por deposito · empresa (pedido da usuaria, 2026-12-14).
    const linhasDeposito = cid => {
      const porDep = new Map();
      for (const it of itens) {
        if (it.cidade !== cid) continue;
        const k = `${depositoDe(it.registro)} · ${empresaDe(it.registro)}`;
        if (!porDep.has(k)) porDep.set(k, []);
        porDep.get(k).push(it);
      }
      return [...porDep.keys()].sort((a, b) => a.localeCompare(b, 'pt-BR')).map(k => `<tr class="cons-deposito"><th>${esc(k)}</th>${colunas.map(([p]) => {
        const doProduto = porDep.get(k).filter(it => it.produto === p);
        return pares(doProduto.length ? soma(doProduto) : null);
      }).join('')}</tr>`).join('');
    };
    const linhaCidade = cid => {
      const aberta = consAbertas.has(cid);
      return `<tr><th><button type="button" class="cons-mais" data-cons-abrir="${esc(cid)}" aria-expanded="${aberta}" title="${aberta ? 'Fechar' : 'Abrir por depósito e empresa'}">${aberta ? '−' : '+'}</button><button type="button" class="cons-cidade${cid === cidadeRanking ? ' selecionada' : ''}" data-cons-cidade="${esc(cid)}">${esc(cid)}</button></th>${colunas.map(([p]) => pares(celula.get(`${cid}|${p}`))).join('')}</tr>`
        + (aberta ? linhasDeposito(cid) : '');
    };
    tabelaCons.innerHTML = `<colgroup><col class="cons-col-cidade">${colunas.map(() => '<col><col>').join('')}</colgroup><thead><tr><th rowspan="2" class="cons-th-cidade">Cidade</th>${colunas.map(([, rotulo]) => `<th colspan="2" class="cons-produto">${esc(rotulo)}</th>`).join('')}</tr>
      <tr>${colunas.map(() => '<th>Estoque (m³)</th><th>% ocupação</th>').join('')}</tr></thead>
      <tbody><tr class="cons-total"><th>Total geral</th>${colunas.map(([p]) => pares(totalProduto(p), true)).join('')}</tr>`
      + REGIONAIS.map(([codigo, rotulo]) => {
        const doGrupo = cidades.filter(cid => regiaoDaCidade.get(cid) === codigo || (codigo === 'OUTRAS' && !REGIONAIS.some(([r]) => r === regiaoDaCidade.get(cid))));
        if (!doGrupo.length) return '';
        return `<tr class="cons-regiao"><th colspan="${colunas.length * 2 + 1}">${esc(rotulo)} <small>${doGrupo.length} cidade(s)</small></th></tr>` + doGrupo.map(linhaCidade).join('');
      }).join('') + '</tbody>';
  }
  campoConsAlertas.onchange = renderCenario;
  tabelaCons.addEventListener('click', event => {
    const mais = event.target.closest('[data-cons-abrir]');
    if (mais) { const cid = mais.dataset.consAbrir; consAbertas.has(cid) ? consAbertas.delete(cid) : consAbertas.add(cid); renderCenario(); return; }
    const b = event.target.closest('[data-cons-cidade]'); if (!b) return;
    cidadeRanking = cidadeRanking === b.dataset.consCidade ? null : b.dataset.consCidade;
    renderCenario();
    $('ranking-dias-bloco').scrollIntoView({behavior: 'smooth', block: 'start'});
  });
  campoProdutoRanking.onchange = renderCenario;
  // Sempre abre marcado, sem lembrar do navegador (usuaria, 2026-10-28: tudo no padrao a cada acesso).
  campoTransito.checked = true;
  try { localStorage.removeItem('simulador.cenarioTransito'); } catch {}
  campoTransito.onchange = () => renderCenario();

  function render() {
    const hoje = telao ? new Intl.DateTimeFormat('pt-BR', {timeZone: 'America/Sao_Paulo', dateStyle: 'short'}).format(new Date()) : '';
    statusEl.textContent = hoje || 'Calculando…'; barra.innerHTML = ''; tabela.innerHTML = ''; fecharPopup();
    // Telao com a VMD reprojetada como saida (usuaria, 15/12/2026; antes era a Disp. MIS).
    const cenario = telao ? CENARIO : (campoVenda.value || CENARIO);
    let itens = calcular(cenario);
    const regiao = telao ? '' : campoRegiao.value;
    const busca = telao ? '' : campoBusca.value.trim().toLowerCase();
    // Fora dos Alertas: sem VMD na janela e sem capacidade de tanque estabelecida (venda no bico, 2026-10-14).
    itens = itens.filter(it => !ehDieselB(it.produto) && !it.semVmd && it.registro.capacidadeFisica !== 0 && (!regiao || cloud.regionOf(it.registro.base) === regiao) && (!busca || it.cidade.toLowerCase().includes(busca)));
    const celulas = matriz(itens);
    const filtroSituacao = telao ? '' : campoSituacao.value;
    const passaSituacao = c => !filtroSituacao || (filtroSituacao === 'critico' ? c.pior.situacao.startsWith('critico') : c.pior.situacao === filtroSituacao);
    const cidades = [...new Set(itens.map(it => it.cidade))].filter(cid => [...celulas.entries()].some(([k, c]) => k.startsWith(cid + '|') && passaSituacao(c)));
    const colunas = colunasDe(itens);
    if (!cidades.length) { statusEl.textContent = telao ? `${hoje} · Nenhuma cidade disponível.` : 'Nenhuma cidade encontrada com os filtros atuais.'; return; }

    const piorDaCidade = cid => Math.min(...colunas.map(([p]) => celulas.get(`${cid}|${p}`)).filter(Boolean).map(c => SITUACOES[c.pior.situacao].peso));
    cidades.sort((a, b) => piorDaCidade(a) - piorDaCidade(b) || a.localeCompare(b, 'pt-BR'));

    const visiveis = cidades.flatMap(cid => colunas.map(([p]) => celulas.get(`${cid}|${p}`)).filter(c => c && passaSituacao(c)));
    const resumo = visiveis.reduce((acc, c) => ({...acc, [c.pior.situacao]: (acc[c.pior.situacao] || 0) + 1}), {});
    if (!telao) {
      const amostra = itens[0];
      const rotuloVenda = ROTULO_VENDA[cenario] || cenario;
      statusEl.textContent = `Hoje (${dataCurta(amostra.inicio)}) até ${dataCurta(amostra.fim)} · vendas: ${rotuloVenda}${cenario === 'Real' ? ' (de amanhã em diante, VMD reprojetada)' : ''} · `
        + `${cidades.length} cidade(s), ${visiveis.length} combinação(ões) cidade × produto: `
        + Object.keys(SITUACOES).map(s => `${resumo[s] || 0} ${SITUACOES[s].rotulo.toLowerCase()}`).join(' · ') + '.';
    }
    barra.innerHTML = Object.keys(SITUACOES).filter(s => resumo[s]).map(s =>
      `<span class="${s}" style="flex:${resumo[s]}" title="${SITUACOES[s].rotulo}">${resumo[s]}</span>`).join('');

    // Agrupada por regional (usuaria, 2026-10-14): SP, CO, MG + RJ — dentro de cada uma, pior situacao primeiro.
    const regiaoDaCidade = new Map(itens.map(it => [it.cidade, cloud.regionOf(it.registro.base) || 'OUTRAS']));
    const linhaCidade = cid => `<tr><th>${esc(cid)}</th>${colunas.map(([p]) => {
        const c = celulas.get(`${cid}|${p}`);
        if (!c || !passaSituacao(c)) return '<td class="vazio">—</td>';
        // TQ cheio HOJE: azul mais escuro com letra branca (usuaria, 22/12/2026)
        const cheioHoje = c.pior.situacao === 'cheio' && c.cheio?.dia === iso(indiceHoje());
        return `<td class="${c.pior.situacao}${cheioHoje ? ' cheio-hoje' : ''}"><button type="button" data-abrir="${esc(c.pior.registro.base)}|${esc(p)}" data-celula="${esc(`${cid}|${p}`)}" aria-label="${esc(`${cid} · ${p}: ${SITUACOES[c.pior.situacao].rotulo}`)}">${textoCelula(c)}</button></td>`;
      }).join('')}</tr>`;
    tabela.innerHTML = `<thead><tr><th>Cidade / produto</th>${colunas.map(([, rotulo]) => `<th>${esc(rotulo)}</th>`).join('')}</tr></thead><tbody>`
      + REGIONAIS.map(([codigo, rotulo]) => {
        const doGrupo = cidades.filter(cid => (regiaoDaCidade.get(cid) === codigo) || (codigo === 'OUTRAS' && !REGIONAIS.some(([r]) => r === regiaoDaCidade.get(cid))));
        if (!doGrupo.length) return '';
        return `<tr class="regiao-linha"><th colspan="${colunas.length + 1}">${esc(rotulo)} <small>${doGrupo.length} cidade(s)</small></th></tr>` + doGrupo.map(linhaCidade).join('');
      }).join('') + '</tbody>';
    celulasAtuais = celulas;
  }

  let celulasAtuais = new Map();
  function mostrarPopup(botao) {
    const c = celulasAtuais.get(botao.dataset.celula); if (!c) return;
    popup.innerHTML = popupCelula(c); popup.hidden = false;
    const r = rectPagina(botao), t = telaPagina(), w = popup.offsetWidth, h = popup.offsetHeight;
    const esquerda = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), t.w - w - 8);
    const topo = r.bottom + 8 + h <= t.h - 8 ? r.bottom + 8 : Math.max(8, r.top - h - 8);
    popup.style.left = `${esquerda}px`; popup.style.top = `${topo}px`;
  }
  const fecharPopup = () => { popup.hidden = true; };
  tabela.addEventListener('pointerover', event => { const b = event.target.closest('[data-celula]'); if (b) mostrarPopup(b); });
  tabela.addEventListener('focusin', event => { const b = event.target.closest('[data-celula]'); if (b) mostrarPopup(b); });
  tabela.addEventListener('pointerout', event => { if (event.target.closest('[data-celula]')) fecharPopup(); });
  tabela.addEventListener('focusout', fecharPopup);
  addEventListener('scroll', fecharPopup, true);

  tabela.addEventListener('click', event => {
    if (telao) {
      const celula = event.target.closest('[data-celula]');
      if (celula) mostrarPopup(celula);
      return;
    }
    const botao = event.target.closest('[data-abrir]'); if (!botao) return;
    fecharPopup();
    const [base, produto] = botao.dataset.abrir.split('|');
    abrirCenario(base, produto, campoVenda.value || CENARIO);
  });
  campoVenda.value = CENARIO;
  [campoRegiao, campoSituacao, campoVenda].forEach(el => el.onchange = render);
  let atraso;
  campoBusca.oninput = () => { clearTimeout(atraso); atraso = setTimeout(render, 250); };

  // ================= Historico =================
  // Simulacoes salvas pela equipe ("Salvar na equipe"), por dia — juncao das antigas abas "Simulações de
  // hoje" e "Por data" (pedido da usuaria, 2026-10-14: "a parte do historico, pra pessoa acompanhar as
  // simulacoes feitas"). So' le o que foi gravado (versoes imutaveis), agrupado por cidade.
  const campoDiaHist = $('hist-dia'), campoRegiaoHist = $('hist-regiao'), campoBuscaHist = $('hist-busca'),
    statusHist = $('hist-status'), listaHist = $('hist-lista');
  campoDiaHist.value = simulationToday();
  let geracaoHist = 0;
  const rotuloSalvo = {critico: 'Crítico', atencao: 'Atenção', ok: 'OK'};

  async function renderHistorico() {
    const minha = ++geracaoHist;
    statusHist.textContent = 'Carregando…'; listaHist.innerHTML = ''; itensHist = [];
    const dia = campoDiaHist.value || simulationToday();
    let arvore;
    try { arvore = await cloud.listDay(dia); }
    catch (error) { if (minha === geracaoHist) statusHist.textContent = `Não foi possível carregar: ${error.message}`; return; }
    if (minha !== geracaoHist) return;
    let itens = [];
    for (const porChave of Object.values(arvore || {})) {
      for (const chaveNode of Object.values(porChave)) {
        const versoes = Object.values(chaveNode.versoes || {});
        if (versoes.length) itens.push(versoes.reduce((a, b) => (a.versao > b.versao ? a : b)));
      }
    }
    itens = itens.map(it => { const r = D.records.find(x => x.base === it.base); return {...it, cidade: r ? cidadeDe(r) : (it.base || '—')}; });
    const regiao = campoRegiaoHist.value, busca = campoBuscaHist.value.trim().toLowerCase();
    itens = itens.filter(it => (!regiao || cloud.regionOf(it.base) === regiao)
      && (!busca || [it.base, it.cidade, it.produto].some(v => (v || '').toLowerCase().includes(busca))));
    const dataFmt = new Date(dia + 'T12:00:00').toLocaleDateString('pt-BR');
    if (!itens.length) { statusHist.textContent = `Nenhuma simulação salva em ${dataFmt} com os filtros atuais.`; return; }
    const porCidade = new Map();
    for (const it of itens) { if (!porCidade.has(it.cidade)) porCidade.set(it.cidade, []); porCidade.get(it.cidade).push(it); }
    const cidades = [...porCidade.entries()].map(([cidade, lista]) => ({cidade, lista: lista.sort((a, b) => (b.atualizadoEm || 0) - (a.atualizadoEm || 0))}))
      .sort((a, b) => b.lista.length - a.lista.length || a.cidade.localeCompare(b.cidade, 'pt-BR'));
    statusHist.textContent = `${itens.length} simulação(ões) salva(s) em ${dataFmt}, em ${cidades.length} cidade(s). Mostra a versão mais recente de cada base, produto e cenário.`;
    listaHist.innerHTML = cidades.map(c => `<details class="card"${cidades.length <= 3 ? ' open' : ''}>
      <summary><strong>${esc(c.cidade)}</strong> <small>${c.lista.length} simulação(ões)</small></summary>
      <table class="hoje-tabela"><thead><tr><th>Base</th><th>Produto</th><th>Cenário</th><th>Situação ao salvar</th><th>Menor estoque (m³)</th><th>Versão</th><th>Autor / motivo</th><th>Horário</th><th></th></tr></thead>
      <tbody>${c.lista.map(it => `<tr class="dia-${it.indicadores?.situacao || ''}">
        <td>${esc(it.base)}</td><td>${esc(it.produto)}</td><td>${esc(it.cenario === 'Real' ? 'Faturamento' : it.cenario)}</td>
        <td>${esc(rotuloSalvo[it.indicadores?.situacao] || '—')}</td>
        <td>${it.indicadores ? fmt(it.indicadores.menorEstoque) : '—'}${it.indicadores?.diaMenorEstoque ? ` <small>em ${dataCurta(it.indicadores.diaMenorEstoque)}</small>` : ''}</td>
        <td>v${it.versao}</td>
        <td>${esc(it.autorNome || '—')}${it.motivo ? `<br><small>${esc(it.motivo)}</small>` : ''}</td>
        <td>${it.atualizadoEm ? new Date(it.atualizadoEm).toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'}) : '—'}</td>
        <td class="hist-botoes">${(i => `<button type="button" data-abrir-hist="${i}" title="Abre na Simulação de estoques com os números de quando foi salva">Abrir</button>
          <button type="button" class="hist-ver" data-ver-hist="${i}" title="Só consulta, exatamente como foi salva">Ver como foi salvo</button>`)(itensHist.push(it) - 1)}</td>
      </tr>`).join('')}</tbody></table>
    </details>`).join('');
  }
  // "Abrir" mostra a simulacao CONGELADA, exatamente como o analista salvou (premissas + movimentos gravados
  // em `conteudo`), sem levar pro simulador com os dados de hoje (usuaria, 2026-10-20: "quero que realmente
  // seja o cenario que o analista salvou, e nao que me envie pro simulador do dia atual").
  let itensHist = [];
  const dialogoHist = document.createElement('dialog');
  dialogoHist.className = 'hist-dialogo'; document.body.append(dialogoHist);
  dialogoHist.addEventListener('click', e => { if (e.target === dialogoHist || e.target.closest('[data-fechar]')) dialogoHist.close(); });
  function abrirVersaoSalva(it) {
    let s;
    try { s = JSON.parse(it.conteudo); } catch { alert('Não foi possível ler esta versão salva.'); return; }
    const inicio = Math.max(0, Math.round((new Date((it.atualizadoEm ? new Date(it.atualizadoEm).toLocaleDateString('sv-SE') : s.date) + 'T12:00:00')
      - new Date(s.date + 'T12:00:00')) / 86400000));
    const total = Math.min(30, s.movements?.sale?.length || 15), dias = [...Array(Math.min(15, total - inicio)).keys()].map(k => k + inicio);
    const calc = E.calculate(s, total);
    const dataDe = i => { const d = new Date(s.date + 'T12:00:00'); d.setDate(d.getDate() + i);
      return d.toLocaleDateString('pt-BR', {weekday: 'short', day: '2-digit', month: '2-digit'}).replace('.', ''); };
    const rotuloVenda = {VMD: 'Vendas · VMD reprojetada', 'Pedidos em tela': 'Vendas · Pedidos em tela', Real: 'Vendas · Faturamento', LE: 'Vendas · LE vigente'}[s.scenario] || 'Vendas';
    const linhasMov = E.rows.filter(([k]) => dias.some(i => (s.movements[k]?.[i] || 0) !== 0))
      .map(([k, nome, sinal]) => `<tr><th scope="row">${sinal > 0 ? '+' : '−'} ${esc(k === 'sale' ? rotuloVenda : nome)}</th>${dias.map(i => `<td>${fmt(s.movements[k][i])}</td>`).join('')}</tr>`).join('');
    const faixa = v => ({danger: 'hist-critico', warn: 'hist-atencao', good: 'hist-ok', high: 'hist-alto'})[E.stockBand(v, s)] || '';
    const premissa = (rot, v) => `<div><small>${rot}</small><strong>${v == null ? '—' : fmt(v) + ' m³'}</strong></div>`;
    dialogoHist.innerHTML = `<header><div><h2>${esc(it.base)} · ${esc(it.produto)}</h2>
        <p>Cenário <strong>${esc(it.cenario === 'Real' ? 'Faturamento' : it.cenario)}</strong> · v${it.versao} · salvo por <strong>${esc(it.autorNome || '—')}</strong>
        ${it.atualizadoEm ? ` em ${new Date(it.atualizadoEm).toLocaleString('pt-BR', {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'})}` : ''}
        ${it.motivo ? `<br>Motivo: ${esc(it.motivo)}` : ''}</p>
        <p class="hist-congelado">🔒 Exatamente como foi salvo — não usa os dados de hoje.</p></div>
        <button type="button" data-fechar aria-label="Fechar">✕</button></header>
      <div class="hist-premissas">${premissa('Abertura', s.opening)}${premissa('Lastro', s.lastro)}${premissa('Mínimo', s.min)}${premissa('Médio', s.mid)}${premissa('Máximo', s.max)}${premissa('Capacidade', s.capacity)}</div>
      <div class="hist-tabela"><table><thead><tr><th>m³</th>${dias.map(i => `<th>${dataDe(i)}</th>`).join('')}</tr></thead><tbody>
        <tr class="hist-abertura"><th scope="row">Estoque inicial</th>${dias.map(i => `<td>${fmt(calc[i].opening)}</td>`).join('')}</tr>
        ${linhasMov}
        <tr class="hist-final"><th scope="row">= Estoque final</th>${dias.map(i => `<td class="${faixa(calc[i].close)}">${fmt(calc[i].close)}</td>`).join('')}</tr>
      </tbody></table></div>`;
    dialogoHist.showModal();
  }
  // "Abrir" leva pra SIMULACAO com os numeros de quando foi salva, editavel (usuaria, 22/12/2026; ver versaoAberta
  // no app.js). A janela congelada continua em "Ver como foi salvo". Sem acesso a Simulacao (perfil base) ou se o
  // recorte nao existir mais na carga de hoje, cai na janela congelada.
  function abrirNaSimulacao(it) {
    let s;
    try { s = JSON.parse(it.conteudo); } catch { alert('Não foi possível ler esta versão salva.'); return; }
    if (window.SIM_AUTH?.profile?.perfil === 'base') { abrirVersaoSalva(it); return; }
    abrirCenario(it.base, it.produto, s.scenario || it.cenario);
    versaoAberta = {s, it}; select();
    if (!versaoAberta) { trocarAba('historico'); abrirVersaoSalva(it); }
  }
  listaHist.addEventListener('click', event => {
    const abrir = event.target.closest('[data-abrir-hist]'), ver = event.target.closest('[data-ver-hist]');
    const it = itensHist[+(abrir?.dataset.abrirHist ?? ver?.dataset.verHist ?? -1)]; if (!it) return;
    if (abrir) abrirNaSimulacao(it); else abrirVersaoSalva(it);
  });
  [campoDiaHist, campoRegiaoHist].forEach(el => el.onchange = renderHistorico);
  let atrasoHist;
  campoBuscaHist.oninput = () => { clearTimeout(atrasoHist); atrasoHist = setTimeout(renderHistorico, 250); };

  // ================= Abas da pagina =================
  // Abas no estilo do portal inbound (pedido da usuaria, 2026-10-14): Simulacao de estoques, Alertas
  // (a Visao do dia), Cenario (editar volumes do dia + politica) e Historico. Cada filho de <main>
  // recebe data-aba com as abas em que aparece; o CSS esconde o resto conforme body[data-aba].
  const main = document.querySelector('main');
  const historicoView = $('historico-view'), rankingView = $('ranking-view');
  main.prepend(view, historicoView, rankingView);
  view.hidden = false; historicoView.hidden = false; rankingView.hidden = false;
  rankingView.dataset.aba = 'cenario';
  const filhoDeMain = el => { while (el && el.parentElement !== main) el = el.parentElement; return el; };
  const marcar = (seletor, abas) => { const el = filhoDeMain(document.querySelector(seletor)); if (el) el.dataset.aba = abas; };
  const raiz = new URL('./', document.baseURI);
  const rotaAlertas = new URL('alertas/', raiz);
  view.dataset.aba = 'alertas'; historicoView.dataset.aba = 'historico';
  marcar('main > .title', 'simulacao');
  // Filtros e politica de estoque sairam da aba Cenario (usuaria, 2026-12-14: "excluir essa parte de baixo"),
  // no lugar entrou a visao consolidada por cidade (renderConsolidado). Continuam no HTML porque o app.js usa.
  marcar('section.filters', 'simulacao');
  marcar('section.editor-panel', 'nenhuma');
  marcar('section.assumptions', 'nenhuma');
  // "Pontos de atencao" saiu da tela (usuaria, 2026-10-14: "pode tirar"): fica fora de todas as abas.
  marcar('#alerts', 'nenhuma');
  for (const filho of main.children) if (!filho.dataset.aba) filho.dataset.aba = 'simulacao';

  document.body.classList.toggle('modo-telao', telao);
  abrir.hidden = true;
  fechar.hidden = !telao;
  if (telao) {
    const fonteVendas = view.querySelector('.section-title h2');
    const rotuloSaida = document.createElement('span');
    rotuloSaida.className = 'telao-rotulo-saida';
    // Titulo em foco "Painel de alertas" e a saida numa caixa menor embaixo (usuaria, 15/12/2026).
    rotuloSaida.textContent = 'Saída: VMD reprojetada';
    fonteVendas.textContent = 'Painel de alertas';
    fonteVendas.append(rotuloSaida);
    fonteVendas.classList.add('telao-fonte-vendas');
    view.querySelector('.section-title p').remove();
    fechar.before($('sync-status'));
    fechar.textContent = 'Voltar ao simulador';
    fechar.onclick = () => location.assign(raiz.href);
    // Conta da TV (online.js, contasSoTelao): so' o painel, sem o botao de voltar ao simulador
    if (window.SIM_AUTH?.soTelao === true) fechar.hidden = true;
    document.body.dataset.aba = 'alertas';
    window.addEventListener('simulador:fontes-atualizadas', render);
    render();
    return;
  }

  if (podeVerTelao) {
    const botaoTelao = document.createElement('button');
    botaoTelao.type = 'button';
    botaoTelao.textContent = 'Modo telão';
    botaoTelao.onclick = () => location.assign(rotaAlertas.href);
    fechar.before(botaoTelao);
  }
  const barraAbas = $('abas-bar');
  const botoesAba = () => barraAbas.querySelectorAll('[data-aba-alvo]');
  function trocarAba(nome, registrar = true) {
    if (registrar && location.hash !== '#' + nome) window.history.pushState(null, '', '#' + nome);
    document.body.dataset.aba = nome;
    botoesAba().forEach(b => b.setAttribute('aria-selected', String(b.dataset.abaAlvo === nome)));
    fecharPopup();
    if (nome === 'alertas') render();
    else if (nome === 'cenario') renderCenario();
    else if (nome === 'historico') renderHistorico();
    window.dispatchEvent(new CustomEvent('simulador:aba', {detail: nome}));
  }
  barraAbas.addEventListener('click', event => {
    const aba = event.target.closest('[data-aba-alvo]');
    if (!aba || aba.hidden || aba.dataset.abaAlvo === 'usuarios') return;
    trocarAba(aba.dataset.abaAlvo);
    scrollTo({top: 0});
  });
  function abrirAbaDoEndereco() {
    const nome = location.hash.slice(1);
    const disponivel = nome !== 'usuarios' && [...botoesAba()].some(b => !b.hidden && b.dataset.abaAlvo === nome);
    const padrao = window.SIM_AUTH?.profile?.perfil === 'base' ? 'aberturas' : 'simulacao';
    trocarAba(disponivel ? nome : padrao, false);
  }
  // Menu lateral no padrão do inbound (usuária, 15/12/2026): recolhe para só os ícones; lembra a escolha.
  const MENU_RECOLHIDO = 'simulador.menuRecolhido';
  function aplicarMenuRecolhido(recolhido) {
    document.body.classList.toggle('menu-recolhido', recolhido);
    const rotulo = recolhido ? 'Abrir o menu' : 'Recolher o menu';
    $('menu-alternar')?.setAttribute('aria-label', rotulo);
    $('menu-alternar')?.setAttribute('title', rotulo);
  }
  aplicarMenuRecolhido(localStorage.getItem(MENU_RECOLHIDO) === 'true');
  $('menu-alternar')?.addEventListener('click', () => {
    const recolhido = !document.body.classList.contains('menu-recolhido');
    localStorage.setItem(MENU_RECOLHIDO, String(recolhido));
    aplicarMenuRecolhido(recolhido);
  });
  window.addEventListener('hashchange', abrirAbaDoEndereco);
  window.addEventListener('simulador:pronto', () => {
    abrirAbaDoEndereco();
    botoesAba().forEach(b => { if (!b.title) b.title = b.textContent.trim(); });
    barraAbas.hidden = false;
  }, {once: true});
})();
