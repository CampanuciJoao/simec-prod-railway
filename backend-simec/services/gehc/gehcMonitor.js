import prisma from '../prismaService.js';
import { processarAlertasGehc, verificarMonitoramentoParado } from './gehcAlertRepository.js';
import { descobrirEquipamentosGehc } from './gehcDiscovery.js';
import { obterTokensGehc } from './gehcAuthService.js';
import { dispararNotificacoesTelegram } from '../telegram/telegramAlertService.js';
import {
  fetchEquipmentHealth,
  fetchAssetConnectivity,
  fetchUptimeData,
  fetchUtilizationData,
} from './gehcGraphqlClient.js';
import { STATUS_INATIVOS } from '../equipamento/equipamentoStatus.js';
import { ehEquipamentoRM, RM_FILTER } from '../equipamento/equipamentoModalidade.js';

const GEHC_BASE_URL = 'https://www.gehealthcare.com.br';

function temDadosSuficientes(snapshot) {
  if (!snapshot) return false;
  // Snapshot so vale se traz pelo menos uma MEDICAO real de RM. Ficam de fora:
  //   - equipmentOnline / magnetOnline: o parser sempre devolve boolean
  //     (magnetStatus ausente vira false), entao "false" nao prova nada.
  //   - cryocoolerStatus: o portal manda "OK" mesmo sem telemetria nenhuma.
  // Incidente dez/2026: o portal GE passou a devolver magnetStatus=OFFLINE com
  // todos os valores "false"; os snapshots vazios eram gravados, a tela
  // mostrava os cards em branco e alertas de "magneto offline" disparavam
  // para todas as RMs ao mesmo tempo.
  return [
    snapshot.heliumLevelPct,
    snapshot.heliumPressurePsi,
    snapshot.compressorStatus,
    snapshot.coolantTempC,
    snapshot.coolantFlowGpm,
  ].some((value) => value !== null && value !== undefined);
}

export async function monitorarSaudeGehc({ tenantId, rodarDiscovery = false, accessToken = null, idToken = null } = {}) {
  // Obtém tokens via auth service se não foram passados explicitamente
  if ((!accessToken || !idToken) && tenantId) {
    try {
      const tokens = await obterTokensGehc(tenantId);
      accessToken = tokens.accessToken;
      idToken     = tokens.idToken;
    } catch (err) {
      console.warn(`[GEHC_MONITOR] Não foi possível obter tokens (${err.message}) — usando Playwright como fallback.`);
    }
  }

  // Discovery automático: vincula equipamentos GE ainda sem gehcAssetId
  if (rodarDiscovery && tenantId) {
    console.log('[GEHC_MONITOR] Rodando discovery para vincular novos equipamentos GE...');
    const disc = await descobrirEquipamentosGehc(tenantId);
    console.log(`[GEHC_MONITOR] Discovery: ${disc.vinculados.length} vinculado(s), ${disc.semMatch.length} sem match.`);
    if (disc.semMatch.length > 0) {
      console.warn('[GEHC_MONITOR] Equipamentos sem match no portal GE:', disc.semMatch.map(e => e.tag).join(', '));
    }
  }

  // Captura de saude so faz sentido em RM (helio, cryo, compressor,
  // temperatura). Para TC/RX/MN o portal devolveria so 'equipmentOnline',
  // o que nao e informativo. Vinculacao e sync de contrato/OS continuam
  // funcionando para todas as modalidades GE; apenas a saude/snapshot fica
  // restrita a RM.
  // Pula tambem Vendidos/Desativados.
  const filtroStatus = { status: { notIn: STATUS_INATIVOS } };
  const baseWhere = { gehcAssetId: { not: null }, ...filtroStatus, ...RM_FILTER };
  const where = tenantId ? { tenantId, ...baseWhere } : baseWhere;

  const equipamentos = await prisma.equipamento.findMany({
    where,
    select: {
      id: true,
      tenantId: true,
      apelido: true,
      modelo: true,
      tipo: true,
      gehcAssetId: true,
      gehcSystemId: true,
    },
  });

  if (equipamentos.length === 0) {
    console.log('[GEHC_MONITOR] Nenhuma RM GE vinculada — nada a capturar (TC/RX/MN nao geram snapshot de saude).');
    return;
  }

  console.log(`[GEHC_MONITOR] Iniciando monitoramento paralelo de ${equipamentos.length} RM GE.`);

  const resultados = await Promise.allSettled(equipamentos.map(async (eq) => {
    const nome = eq.apelido || eq.modelo || eq.id;

    try {
      if (!accessToken || !idToken) {
        console.warn(`[GEHC_MONITOR] ${nome}: sem tokens de autenticação — execute POST /api/gehc/auth para autenticar.`);
        return { tenantId: eq.tenantId, mudouContagem: false };
      }
      if (!eq.gehcSystemId) {
        console.warn(`[GEHC_MONITOR] ${nome}: sem gehcSystemId — execute o discovery novamente para obter o systemId.`);
        return { tenantId: eq.tenantId, mudouContagem: false };
      }

      console.log(`[GEHC_MONITOR] Capturando saúde: ${nome} (${eq.gehcAssetId})`);

      const [healthData, connectivityData] = await Promise.allSettled([
        fetchEquipmentHealth({ systemId: eq.gehcSystemId, accessToken, idToken, tenantId: eq.tenantId }),
        fetchAssetConnectivity({ systemId: eq.gehcSystemId, accessToken, idToken, tenantId: eq.tenantId }),
      ]).then(results => results.map((r, i) => {
        if (r.status === 'fulfilled') return r.value;
        // Antes o erro era descartado em silencio — sem ele nao da pra saber
        // se foi token, schema do portal ou rede.
        console.warn(`[GEHC_MONITOR] ${nome}: ${i === 0 ? 'health' : 'connectivity'} falhou: ${String(r.reason?.message || r.reason).slice(0, 200)}`);
        return null;
      }));

      const snapshot = {
        ...(healthData ?? {}),
        equipmentOnline: connectivityData?.equipmentOnline ?? null,
      };
      delete snapshot._raw;
      delete snapshot._magnetStatus;

      if (!temDadosSuficientes(snapshot)) {
        const motivo = healthData
          ? `portal GE sem telemetria (magnetStatus=${healthData._magnetStatus ?? '?'}, online=${snapshot.equipmentOnline})`
          : 'consulta de saúde falhou ou voltou vazia';
        console.warn(`[GEHC_MONITOR] ${nome}: ${motivo} — snapshot ignorado (tela mantém a última leitura válida).`);
        return { tenantId: eq.tenantId, mudouContagem: false };
      }

      // Enriquece com uptime/utilização (não bloqueia o snapshot se falhar)
      const [uptimeData, utilizacaoData] = await Promise.allSettled([
        fetchUptimeData({ assetId: eq.gehcAssetId, accessToken, idToken, tenantId: eq.tenantId }),
        fetchUtilizationData({ assetId: eq.gehcAssetId, accessToken, idToken, tenantId: eq.tenantId }),
      ]).then(results => results.map(r => r.status === 'fulfilled' ? r.value : null));

      await prisma.gehcSaudeSnapshot.create({
        data: {
          tenantId:      eq.tenantId,
          equipamentoId: eq.id,
          ...snapshot,
          rawJson: JSON.stringify({ ...snapshot, uptime: uptimeData, utilizacao: utilizacaoData }),
        },
      });

      const eRessonancia = ehEquipamentoRM(eq.tipo);

      const { criados, mudouContagem } = await processarAlertasGehc({
        tenantId:        eq.tenantId,
        equipamentoId:   eq.id,
        equipamentoNome: nome,
        snapshot,
        eRessonancia,
      });

      const uptimePct    = uptimeData?.contractUptimeAggregate ?? '?';
      const pacientesDia = utilizacaoData?.patientsAggregate?.averagePerDay ?? '?';
      const leituraGe = snapshot.geLeituraEm
        ? `${new Date(snapshot.geLeituraEm).toISOString()} (${Math.round((Date.now() - new Date(snapshot.geLeituraEm).getTime()) / 3600000)}h atrás)`
        : 'sem data';
      console.log(`[GEHC_MONITOR] ${nome}: snapshot salvo, ${criados} alerta(s) novo(s). LeituraGE=${leituraGe} | Online=${snapshot.equipmentOnline} | Hélio=${snapshot.heliumLevelPct}% | Uptime=${uptimePct}% | Pacientes/dia=${pacientesDia}`);

      return { tenantId: eq.tenantId, mudouContagem };
    } catch (err) {
      console.error(`[GEHC_MONITOR] Erro ao monitorar ${nome}:`, err.message);
      return { tenantId: eq.tenantId, mudouContagem: false };
    }
  }));

  // Dispara Telegram uma única vez por tenant que teve mudanças de alerta
  const tenantsComMudancas = new Set(
    resultados
      .filter(r => r.status === 'fulfilled' && r.value?.mudouContagem)
      .map(r => r.value.tenantId)
  );
  if (tenantsComMudancas.size > 0) {
    await dispararNotificacoesTelegram([...tenantsComMudancas]);
  }

  // Verifica se algum tenant ficou com monitoramento parado e cria/remove
  // alerta operacional informando que precisa reautenticar.
  const tenantsProcessados = new Set(equipamentos.map((eq) => eq.tenantId));
  for (const tid of tenantsProcessados) {
    try {
      await verificarMonitoramentoParado(tid);
    } catch (err) {
      console.warn(`[GEHC_MONITOR] Falha ao verificar monitoramento parado do tenant ${tid}: ${err.message}`);
    }
  }

  console.log('[GEHC_MONITOR] Monitoramento concluído.');
}

export async function obterUltimoSnapshotGehc(tenantId, equipamentoId) {
  return prisma.gehcSaudeSnapshot.findFirst({
    where: { tenantId, equipamentoId },
    orderBy: { capturedAt: 'desc' },
  });
}

export async function obterHistoricoHelioGehc(tenantId, equipamentoId, dias = 30) {
  const desde = new Date();
  desde.setDate(desde.getDate() - dias);

  return prisma.gehcSaudeSnapshot.findMany({
    where: {
      tenantId,
      equipamentoId,
      capturedAt: { gte: desde },
      heliumLevelPct: { not: null },
    },
    orderBy: { capturedAt: 'asc' },
    select: {
      capturedAt:       true,
      heliumLevelPct:   true,
      heliumPressurePsi: true,
      compressorStatus: true,
      coolantTempC:     true,
      coolantFlowGpm:   true,
    },
  });
}
