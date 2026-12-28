import prisma from '../prismaService.js';
import { buildAlertId } from '../alertas/alertIdBuilder.js';
import { ALERT_CATEGORIAS, ALERT_EVENTOS, ALERT_PRIORIDADES } from '../alertas/alertTypes.js';
import { publicarContagemAlertasParaTenant } from '../alertas/alertasRealtimePublisher.js';
import { DEFAULTS as ALERT_DEFAULTS, getConfig as getAlertConfig } from '../alertas/alertConfigService.js';

/**
 * THRESHOLDS legados — mantidos como **defaults estáticos** para
 * compatibilidade com qualquer importação direta. A fonte de verdade
 * é `DEFAULTS.GEHC` em alertConfigService. Quem precisa dos valores
 * efetivos por tenant deve chamar `getAlertConfig(tenantId, 'GEHC')`.
 */
export const THRESHOLDS = ALERT_DEFAULTS.GEHC;

// Leitura GE desatualizada: a data da GE (magnetHealth.lastUpdated) e
// "magneto on-line a partir de" — so muda quando o monitor envia algo novo,
// entao magneto estavel fica com data parada sem ser falha (Ponta Pora com
// 29h em 2026-12-28, engenheiro GE confirmou conexao ok). 48h = mesmo prazo
// do chamado automatico da GE ("No data flow greater than 2 days").
const LEITURA_GE_MAX_MS = 48 * 60 * 60 * 1000; // 48h

// Labels agrupados por métrica: permite saber quais alertas resolver quando a condição normaliza
const LABELS_POR_METRICA = {
  heliumLevelPct:    ['helio-critico', 'helio-baixo'],
  compressorStatus:  ['compressor-off'],
  coolantTempC:      ['temp-critica', 'temp-alta'],
  coolantFlowGpm:    ['fluxo-baixo'],
  heliumPressurePsi: ['pressao-critica', 'pressao-alta'],
  magnetOnline:      ['magneto-offline'],
};

/**
 * Avalia o snapshot contra os thresholds e retorna a lista de alertas a criar.
 * @param {object} snapshot - leitura GE atual
 * @param {string} equipamentoNome
 * @param {boolean} eRessonancia
 * @param {object} [thresholds=THRESHOLDS] - configuração efetiva do tenant
 *   (defaults se não passado, para compatibilidade com chamadas legadas)
 */
function regrasDeAlerta(snapshot, equipamentoNome, eRessonancia = false, thresholds = THRESHOLDS) {
  const alertas = [];
  const { heliumLevelPct, heliumPressurePsi, compressorStatus,
          coolantTempC, coolantFlowGpm, magnetOnline } = snapshot;
  const t = thresholds || THRESHOLDS;

  // Alertas de hélio, magneto e cryo são exclusivos de ressonâncias magnéticas
  if (!eRessonancia) return alertas;

  // Metadata anexado a cada regra: metrica (nome do campo do snapshot) e
  // valor atual. Usados no upsert pra detectar variacao significativa
  // (ex: pressao subiu +0.5 PSI desde a ultima notificacao Telegram) e
  // decidir se deve resetar telegramEnviado pra re-notificar.
  if (heliumLevelPct !== null && heliumLevelPct !== undefined) {
    if (heliumLevelPct < t.heliumCritical) {
      alertas.push({
        evento: ALERT_EVENTOS.GEHC_HELIO_CRITICO,
        prioridade: ALERT_PRIORIDADES.ALTA,
        titulo: `Nível de hélio crítico — ${equipamentoNome}`,
        subtitulo: `Nível atual: ${heliumLevelPct}% — risco iminente de quench`,
        label: 'helio-critico',
        metrica: 'heliumLevelPct',
        valorMetrica: heliumLevelPct,
      });
    } else if (heliumLevelPct < t.heliumWarn) {
      alertas.push({
        evento: ALERT_EVENTOS.GEHC_HELIO_BAIXO,
        prioridade: ALERT_PRIORIDADES.MEDIA,
        titulo: `Nível de hélio baixo — ${equipamentoNome}`,
        subtitulo: `Nível atual: ${heliumLevelPct}% (recomendado: acima de ${t.heliumWarn}%)`,
        label: 'helio-baixo',
        metrica: 'heliumLevelPct',
        valorMetrica: heliumLevelPct,
      });
    }
  }

  if (compressorStatus && compressorStatus !== 'ON') {
    alertas.push({
      evento: ALERT_EVENTOS.GEHC_COMPRESSOR_OFF,
      prioridade: ALERT_PRIORIDADES.ALTA,
      titulo: `Compressor desligado — ${equipamentoNome}`,
      subtitulo: `Status atual: ${compressorStatus}. Verifique imediatamente.`,
      label: 'compressor-off',
      metrica: 'compressorStatus',
      // Metrica categorica — mudanca do valor sempre re-notifica.
      valorMetrica: compressorStatus,
    });
  }

  if (coolantTempC !== null && coolantTempC !== undefined) {
    if (coolantTempC > t.tempCritical) {
      alertas.push({
        evento: ALERT_EVENTOS.GEHC_TEMPERATURA_ALTA,
        prioridade: ALERT_PRIORIDADES.ALTA,
        titulo: `Temperatura do resfriador crítica — ${equipamentoNome}`,
        subtitulo: `Temperatura atual: ${coolantTempC}°C (limite crítico: ${t.tempCritical}°C)`,
        label: 'temp-critica',
        metrica: 'coolantTempC',
        valorMetrica: coolantTempC,
      });
    } else if (coolantTempC > t.tempWarn) {
      alertas.push({
        evento: ALERT_EVENTOS.GEHC_TEMPERATURA_ALTA,
        prioridade: ALERT_PRIORIDADES.MEDIA,
        titulo: `Temperatura do resfriador elevada — ${equipamentoNome}`,
        subtitulo: `Temperatura atual: ${coolantTempC}°C (recomendado: abaixo de ${t.tempWarn}°C)`,
        label: 'temp-alta',
        metrica: 'coolantTempC',
        valorMetrica: coolantTempC,
      });
    }
  }

  if (coolantFlowGpm !== null && coolantFlowGpm !== undefined && coolantFlowGpm < t.flowMin) {
    alertas.push({
      evento: ALERT_EVENTOS.GEHC_FLUXO_BAIXO,
      prioridade: ALERT_PRIORIDADES.MEDIA,
      titulo: `Fluxo do resfriador abaixo do normal — ${equipamentoNome}`,
      subtitulo: `Fluxo atual: ${coolantFlowGpm} GPM (mínimo: ${t.flowMin} GPM)`,
      label: 'fluxo-baixo',
      metrica: 'coolantFlowGpm',
      valorMetrica: coolantFlowGpm,
    });
  }

  if (heliumPressurePsi !== null && heliumPressurePsi !== undefined) {
    if (heliumPressurePsi > t.pressureCriticalMax || heliumPressurePsi < t.pressureMin) {
      alertas.push({
        evento: ALERT_EVENTOS.GEHC_PRESSAO_ANORMAL,
        prioridade: ALERT_PRIORIDADES.ALTA,
        titulo: `Pressão do hélio crítica — ${equipamentoNome}`,
        subtitulo: `Pressão atual: ${heliumPressurePsi} PSI (faixa segura: ${t.pressureMin}–${t.pressureCriticalMax} PSI).`,
        label: 'pressao-critica',
        metrica: 'heliumPressurePsi',
        valorMetrica: heliumPressurePsi,
      });
    } else if (heliumPressurePsi > t.pressureMax) {
      alertas.push({
        evento: ALERT_EVENTOS.GEHC_PRESSAO_ANORMAL,
        prioridade: ALERT_PRIORIDADES.MEDIA,
        titulo: `Pressão do hélio elevada — ${equipamentoNome}`,
        subtitulo: `Pressão atual: ${heliumPressurePsi} PSI (recomendado: até ${t.pressureMax} PSI).`,
        label: 'pressao-alta',
        metrica: 'heliumPressurePsi',
        valorMetrica: heliumPressurePsi,
      });
    }
  }

  if (magnetOnline === false) {
    alertas.push({
      evento: ALERT_EVENTOS.GEHC_MAGNETO_OFFLINE,
      prioridade: ALERT_PRIORIDADES.ALTA,
      titulo: `Magneto offline — ${equipamentoNome}`,
      subtitulo: 'O magneto está sem conexão com o sistema GE InSite.',
      label: 'magneto-offline',
      metrica: 'magnetOnline',
      valorMetrica: false,
    });
  }

  return alertas;
}

export async function processarAlertasGehc({ tenantId, equipamentoId, equipamentoNome, snapshot, eRessonancia = false }) {
  // Verifica suspensões ativas para este equipamento/tenant
  const now = new Date();
  const suspensoes = await prisma.gehcAlertaSuspensao.findMany({
    where: {
      tenantId,
      suspensoAte: { gt: now },
      OR: [
        { equipamentoId: null },
        { equipamentoId },
      ],
    },
    select: { equipamentoId: true, tipoEvento: true },
  });

  // Suspensão global do equipamento (ou de todos os equipamentos do tenant)
  const suspensoTudo = suspensoes.some(s => s.tipoEvento === null);
  if (suspensoTudo) {
    console.log(`[GEHC_ALERT] Alertas suspensos para ${equipamentoNome} — pulando processamento.`);
    return { criados: 0, total: 0, suspenso: true };
  }

  const eventosSuspensos = new Set(
    suspensoes.filter(s => s.tipoEvento !== null).map(s => s.tipoEvento)
  );

  // Carrega thresholds efetivos do tenant (com fallback para defaults)
  let thresholds = THRESHOLDS;
  try {
    const cfg = await getAlertConfig(tenantId, 'GEHC');
    if (cfg) {
      const { __meta, ...clean } = cfg;
      thresholds = clean;
    }
  } catch (err) {
    console.warn('[GEHC_ALERT] Falha ao carregar thresholds, usando defaults:', err.message);
  }

  // Computa regras e filtra eventos suspensos
  const todasRegras = regrasDeAlerta(snapshot, equipamentoNome, eRessonancia, thresholds);
  const regras = todasRegras.filter(r => !eventosSuspensos.has(r.evento));

  const labelsAtivos = new Set(regras.map(r => r.label));
  let mudouContagem = false;
  let criados = 0;

  // Link compartilhado por todos os alertas GEHC_SAUDE deste equipamento.
  // Aponta direto pra aba de monitoramento (querystring lida pelo hook
  // useDetalhesEquipamentoPage). Sem isso, "Detalhes" no AlertaItem cai em '#'.
  const linkSaude = `/equipamentos/detalhes/${equipamentoId}?tab=saudeGehc`;

  // Detecção de normalização do compressor: verifica ANTES da auto-resolução apagar o alerta
  const { compressorStatus } = snapshot;
  const compressorOffId   = buildAlertId(tenantId, ALERT_CATEGORIAS.GEHC_SAUDE, equipamentoId, 'compressor-off');
  const compressorNormId  = buildAlertId(tenantId, ALERT_CATEGORIAS.GEHC_SAUDE, equipamentoId, 'compressor-normalizado');
  let compressorNormalizou = false;
  if (eRessonancia && compressorStatus === 'ON') {
    const alertaOff = await prisma.alerta.findUnique({
      where: { tenantId_id: { tenantId, id: compressorOffId } },
      select: { id: true },
    });
    compressorNormalizou = !!alertaOff;
  }

  // Auto-resolução: remove alertas cujas condições normalizaram (métrica tem dado mas não atingiu threshold)
  const idsParaResolver = [];
  for (const [metrica, labels] of Object.entries(LABELS_POR_METRICA)) {
    const valor = snapshot[metrica];
    if (valor !== null && valor !== undefined) {
      for (const label of labels) {
        if (!labelsAtivos.has(label)) {
          idsParaResolver.push(buildAlertId(tenantId, ALERT_CATEGORIAS.GEHC_SAUDE, equipamentoId, label));
        }
      }
    }
  }

  if (idsParaResolver.length > 0) {
    const { count } = await prisma.alerta.deleteMany({
      where: { tenantId, id: { in: idsParaResolver } },
    });
    if (count > 0) {
      mudouContagem = true;
      console.log(`[GEHC_ALERT] ${equipamentoNome}: ${count} alerta(s) resolvido(s) automaticamente.`);
    }
  }

  // Normalização do compressor (transição OFF→ON)
  if (eRessonancia && compressorStatus !== null && compressorStatus !== undefined) {
    if (compressorNormalizou) {
      const jaExiste = await prisma.alerta.findUnique({
        where: { tenantId_id: { tenantId, id: compressorNormId } },
        select: { id: true },
      });
      if (!jaExiste) {
        await prisma.alerta.create({
          data: {
            id: compressorNormId,
            tenantId,
            titulo: `Compressor normalizado — ${equipamentoNome}`,
            subtitulo: 'O compressor voltou a operar normalmente.',
            data: new Date(),
            prioridade: ALERT_PRIORIDADES.BAIXA,
            tipo: ALERT_CATEGORIAS.GEHC_SAUDE,
            tipoCategoria: ALERT_CATEGORIAS.GEHC_SAUDE,
            tipoEvento: ALERT_EVENTOS.GEHC_COMPRESSOR_ON,
            link: linkSaude,
          },
        });
        criados++;
        mudouContagem = true;
        console.log(`[GEHC_ALERT] ${equipamentoNome}: alerta de normalização do compressor criado.`);
      }
    } else if (compressorStatus !== 'ON') {
      // Compressor voltou a ficar offline — remove alerta de normalização
      const { count } = await prisma.alerta.deleteMany({ where: { tenantId, id: compressorNormId } });
      if (count > 0) {
        mudouContagem = true;
        console.log(`[GEHC_ALERT] ${equipamentoNome}: alerta de normalização do compressor removido.`);
      }
    }
  }

  // Leitura GE desatualizada (geLeituraEm = hora da leitura segundo a GE).
  // Sem geLeituraEm nao da pra julgar — nao cria nem remove.
  const alertaLeituraId = buildAlertId(tenantId, ALERT_CATEGORIAS.GEHC_SAUDE, equipamentoId, 'leitura-desatualizada');
  if (eRessonancia && snapshot.geLeituraEm) {
    const leituraEm = new Date(snapshot.geLeituraEm);
    const idadeMs = Date.now() - leituraEm.getTime();
    if (idadeMs > LEITURA_GE_MAX_MS && !eventosSuspensos.has(ALERT_EVENTOS.GEHC_LEITURA_DESATUALIZADA)) {
      const existente = await prisma.alerta.findUnique({
        where: { tenantId_id: { tenantId, id: alertaLeituraId } },
        select: { id: true },
      });
      if (!existente) {
        const horas = Math.round(idadeMs / 3600000);
        const quando = leituraEm.toLocaleString('pt-BR', {
          timeZone: 'America/Campo_Grande', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
        });
        await prisma.alerta.create({
          data: {
            id: alertaLeituraId,
            tenantId,
            titulo: `Leitura GE desatualizada há ${horas}h — ${equipamentoNome}`,
            subtitulo: `O portal da GE não recebe dados novos do Magnetic Monitor desde ${quando} (mais de 48h). ` +
              'Os valores exibidos podem não refletir o estado atual do magneto — verifique a conexão do monitor.',
            data: new Date(),
            prioridade: ALERT_PRIORIDADES.MEDIA,
            tipo: ALERT_CATEGORIAS.GEHC_SAUDE,
            tipoCategoria: ALERT_CATEGORIAS.GEHC_SAUDE,
            tipoEvento: ALERT_EVENTOS.GEHC_LEITURA_DESATUALIZADA,
            link: linkSaude,
          },
        });
        criados++;
        mudouContagem = true;
        console.log(`[GEHC_ALERT] ${equipamentoNome}: leitura GE desatualizada (${horas}h) — alerta criado.`);
      }
    } else if (idadeMs <= LEITURA_GE_MAX_MS) {
      const { count } = await prisma.alerta.deleteMany({ where: { tenantId, id: alertaLeituraId } });
      if (count > 0) {
        mudouContagem = true;
        console.log(`[GEHC_ALERT] ${equipamentoNome}: leitura GE voltou a atualizar — alerta resolvido.`);
      }
    }
  }

  // Alerta de "equipamento offline" DESATIVADO (decisao do usuario 2026-12-28).
  // Equipamento off-line no portal GE = maquina desligada, situacao normal; o
  // Magnetic Monitor continua sincronizando com a GE mesmo assim. O que importa
  // e o magneto (alerta GEHC_MAGNETO_OFFLINE) e a GE estar recebendo dados
  // (watchdog/supervisor alertam quando a captura fica sem leitura valida).
  // Aqui so limpamos alertas antigos desse tipo que ainda estejam abertos.
  const alertaOfflineId = buildAlertId(tenantId, ALERT_CATEGORIAS.GEHC_SAUDE, equipamentoId, 'equipamento-offline');
  {
    const { count } = await prisma.alerta.deleteMany({
      where: { tenantId, id: alertaOfflineId },
    });
    if (count > 0) {
      mudouContagem = true;
      console.log(`[GEHC_ALERT] ${equipamentoNome}: alerta "equipamento offline" removido (tipo desativado).`);
    }
  }

  // Limiar de variacao significativa por metrica pra forcar re-notificacao
  // Telegram. Ajuste conforme pedido do usuario 2026-07-30: pressao helio
  // re-notifica quando SOBE >= 0.5 PSI (queda nao alerta). Outras metricas
  // usam o mesmo padrao de "subiu no lado ruim":
  //   pressao helio        → subiu >= 0.5 PSI
  //   temperatura resfriador → subiu >= 2 °C
  //   nivel helio          → CAIU >= 5% (nesse caso, valor menor e' pior)
  //   fluxo resfriador     → CAIU >= 0.3 GPM
  function variacaoSignificativaNoPior(metrica, valorAnterior, valorAtual) {
    if (typeof valorAnterior !== 'number' || typeof valorAtual !== 'number') return false;
    const delta = valorAtual - valorAnterior;
    if (metrica === 'heliumPressurePsi')   return delta >=  0.5;
    if (metrica === 'coolantTempC')        return delta >=  2;
    if (metrica === 'heliumLevelPct')      return delta <= -5;
    if (metrica === 'coolantFlowGpm')      return delta <= -0.3;
    return false;
  }

  function extrairMetadataAnterior(existente) {
    if (!existente?.metadataJson) return null;
    try { return JSON.parse(existente.metadataJson); } catch { return null; }
  }

  // Cria ou atualiza alertas ativos
  for (const regra of regras) {
    const alertaId = buildAlertId(tenantId, ALERT_CATEGORIAS.GEHC_SAUDE, equipamentoId, regra.label);

    const metadataAtual = { metrica: regra.metrica, valorMetrica: regra.valorMetrica };
    const metadataJson  = JSON.stringify(metadataAtual);

    const existente = await prisma.alerta.findUnique({
      where: { tenantId_id: { tenantId, id: alertaId } },
      select: { id: true, subtitulo: true, link: true, prioridade: true, metadataJson: true },
    });

    // Detectar mudancas que devem forcar RE-NOTIFICACAO no Telegram
    // (reset telegramEnviado=false pro drainer pegar de novo):
    //   1. Escalonamento de prioridade (ex: Media -> Alta)
    //   2. Variacao significativa da metrica pro lado pior
    // A re-notificacao no ciclo de 24h fica por conta do drainer via
    // telegramEnviadoEm — nao precisa resetar aqui.
    const metadataAnterior = extrairMetadataAnterior(existente);
    const escalouPrioridade = existente && existente.prioridade !== regra.prioridade;
    const variouPior = existente && variacaoSignificativaNoPior(
      regra.metrica,
      metadataAnterior?.valorMetrica,
      regra.valorMetrica
    );
    const forcarRenotif = escalouPrioridade || variouPior;

    // Curto-circuito: subtitulo igual E link ja preenchido E nao ha
    // razao pra re-notificar → nao mexe. Quando link estiver vazio
    // (alertas pre-deep-link), forca update pra backfill.
    if (existente?.subtitulo === regra.subtitulo && existente?.link && !forcarRenotif) continue;

    if (existente) {
      const updateData = {
        subtitulo: regra.subtitulo,
        data: new Date(),
        link: linkSaude,
        prioridade: regra.prioridade,
        metadataJson,
      };
      // Reset telegramEnviado APENAS quando ha escalonamento ou variacao
      // significativa pro pior. Sem isso, cada snapshot faria spam.
      if (forcarRenotif) {
        updateData.telegramEnviado = false;
        console.log(
          `[GEHC_ALERT] ${equipamentoNome}: forcando re-notif do alerta ${regra.label} — ` +
          `${escalouPrioridade ? `prioridade ${existente.prioridade}->${regra.prioridade}` : ''}` +
          `${escalouPrioridade && variouPior ? ' + ' : ''}` +
          `${variouPior ? `${regra.metrica} ${metadataAnterior?.valorMetrica}->${regra.valorMetrica}` : ''}`
        );
      }
      await prisma.alerta.update({
        where: { tenantId_id: { tenantId, id: alertaId } },
        data: updateData,
      });
    } else {
      await prisma.alerta.create({
        data: {
          id: alertaId,
          tenantId,
          titulo: regra.titulo,
          subtitulo: regra.subtitulo,
          data: new Date(),
          prioridade: regra.prioridade,
          tipo: ALERT_CATEGORIAS.GEHC_SAUDE,
          tipoCategoria: ALERT_CATEGORIAS.GEHC_SAUDE,
          tipoEvento: regra.evento,
          metadataJson,
          link: linkSaude,
        },
      });
      criados++;
      mudouContagem = true;
    }
  }

  if (mudouContagem) {
    await publicarContagemAlertasParaTenant({ tenantId });
  }

  return { criados, total: regras.length, mudouContagem };
}

// Threshold para considerar que o monitoramento GE parou. 2h cobre ciclos
// normais (30min cada) com folga e ainda aciona antes que um dia inteiro
// passe em silencio como no incidente 2026-05-10.
const STALE_MONITORING_MS = 2 * 60 * 60 * 1000;

// Verifica se o tenant tem equipamentos GE vinculados sem snapshot recente.
// Cria/remove alerta GEHC_MONITORAMENTO_PARADO conforme o estado.
//
// Chamado uma vez por ciclo do monitor (ver gehcMonitor.js). E idempotente:
// roda quantas vezes for, sem duplicar alertas.
export async function verificarMonitoramentoParado(tenantId) {
  const equipamentosVinculados = await prisma.equipamento.count({
    where: { tenantId, gehcAssetId: { not: null } },
  });

  // Sem equipamentos vinculados nao faz sentido alertar sobre monitoramento.
  if (equipamentosVinculados === 0) return { acao: 'sem_equipamentos' };

  const ultimoSnapshot = await prisma.gehcSaudeSnapshot.findFirst({
    where: { tenantId },
    orderBy: { capturedAt: 'desc' },
    select: { capturedAt: true },
  });

  const alertaId = buildAlertId(tenantId, ALERT_CATEGORIAS.GEHC_SAUDE, 'integracao', 'monitoramento-parado');
  const agora = Date.now();
  const idadeUltimoMs = ultimoSnapshot ? agora - ultimoSnapshot.capturedAt.getTime() : Infinity;
  const parado = idadeUltimoMs > STALE_MONITORING_MS;

  if (!parado) {
    // Voltou a sincronizar: remove alerta se existir.
    const { count } = await prisma.alerta.deleteMany({
      where: { tenantId, id: alertaId },
    });
    if (count > 0) {
      await publicarContagemAlertasParaTenant({ tenantId });
      console.log(`[GEHC_ALERT] Monitoramento normalizado para tenant ${tenantId}.`);
    }
    return { acao: 'normalizado', removidos: count };
  }

  // Esta parado: upsert do alerta.
  const horas = Math.round(idadeUltimoMs / 3600000);
  const subtitulo = ultimoSnapshot
    ? `Sem novos dados ha aproximadamente ${horas}h. Reautentique em Gerenciamento -> Integracoes.`
    : 'Nenhum snapshot foi capturado ainda. Verifique a autenticacao em Gerenciamento -> Integracoes.';

  const existente = await prisma.alerta.findUnique({
    where: { tenantId_id: { tenantId, id: alertaId } },
    select: { id: true, subtitulo: true },
  });

  if (existente?.subtitulo === subtitulo) {
    return { acao: 'inalterado' };
  }

  if (existente) {
    await prisma.alerta.update({
      where: { tenantId_id: { tenantId, id: alertaId } },
      data: { subtitulo, data: new Date() },
    });
    return { acao: 'atualizado' };
  }

  await prisma.alerta.create({
    data: {
      id: alertaId,
      tenantId,
      titulo: 'Monitoramento GE sem atualizacao',
      subtitulo,
      data: new Date(),
      prioridade: ALERT_PRIORIDADES.ALTA,
      tipo: ALERT_CATEGORIAS.GEHC_SAUDE,
      tipoCategoria: ALERT_CATEGORIAS.GEHC_SAUDE,
      tipoEvento: ALERT_EVENTOS.GEHC_MONITORAMENTO_PARADO,
      link: '/gerenciamento/integracoes',
    },
  });
  await publicarContagemAlertasParaTenant({ tenantId });
  console.log(`[GEHC_ALERT] Alerta de monitoramento parado criado para tenant ${tenantId} (${horas}h sem snapshot).`);
  return { acao: 'criado', idadeHoras: horas };
}
