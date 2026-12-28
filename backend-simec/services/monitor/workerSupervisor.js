// Supervisor do worker (roda no processo da API, simec-backend).
//
// Por que na API: quem entrega alertas no Telegram e o proprio worker
// (cron telegram-drenar-pendencias). Se o worker morre ou perde o banco,
// nenhum alerta sai — foi o que aconteceu em dez/2026 (8 dias sem captura
// GEHC, sem nenhum aviso). A API e um processo independente, entao ela vigia
// o worker e fala direto com o Telegram, sem passar pela fila.
//
// Ordem de acao (sempre tenta corrigir antes de alertar):
//   Worker sem heartbeat / sem banco
//     1. espera o proprio worker se recuperar (workerSelfHeal reconecta e,
//        apos 5min, sai com exit(1) pro Railway reiniciar)
//     2. reinicia o servico via API do Railway (ate 3 tentativas, 10min entre elas)
//     3. so entao alerta no Telegram (ou na hora, se o restart der erro)
//   Captura GEHC atrasada
//     1. >3h: reagenda os crons GEHC (cooldown compartilhado com o watchdog)
//     2. >8h: alerta no Telegram
//   Quando normaliza, avisa que restabeleceu (so se tinha alertado).

import IORedis from 'ioredis';
import prisma from '../prismaService.js';
import { reagendarJobsGehc } from '../queueService.js';
import { getRedisConnectionOptions } from '../redis/redisConnectionOptions.js';
import { enviarMensagem, telegramConfigurado } from '../telegram/telegramService.js';
import { HEARTBEAT_KEY } from './workerSelfHeal.js';
import { railwayRestartConfigurado, reiniciarServicoWorker } from './railwayClient.js';

const MIN = 60 * 1000;
const H   = 60 * MIN;

const INTERVALO_MS              = 2 * MIN;
const ATRASO_INICIAL_MS         = 3 * MIN;   // da tempo do worker subir apos deploy
const HEARTBEAT_VELHO_MS        = 5 * MIN;
const WORKER_SEM_BANCO_MS       = 8 * MIN;   // worker sai sozinho em ~5min; 8min = nao resolveu
const ESPERA_ANTES_RESTART_MS   = 3 * MIN;
const INTERVALO_RESTARTS_MS     = 10 * MIN;
const MAX_RESTARTS              = 3;
const ALERTA_SEM_RESTART_MS     = 10 * MIN;  // sem token Railway: alerta apos 10min
const COOLDOWN_ALERTA_WORKER_MS = 1 * H;

const GEHC_REAGENDAR_MS         = 3 * H;
const GEHC_ALERTAR_MS           = 8 * H;
const GEHC_COOLDOWN_REAGENDAR_MS = 1 * H;
const COOLDOWN_ALERTA_GEHC_MS   = 6 * H;

const SNAPSHOT_COM_MEDICAO = {
  OR: [
    { heliumLevelPct: { not: null } },
    { heliumPressurePsi: { not: null } },
    { compressorStatus: { not: null } },
    { coolantTempC: { not: null } },
    { coolantFlowGpm: { not: null } },
  ],
};

const KEY_LOCK          = 'monitor:supervisor:lock';
const KEY_INC_WORKER    = 'monitor:worker:incidente';
const KEY_INC_GEHC      = 'monitor:gehc:incidente';
const KEY_DB_FALHA_DESDE = 'monitor:worker:db_falha_desde';
const KEY_GEHC_RECOVERY = 'watchdog:gehc:last_recovery'; // mesma chave do gehcWatchdogService

// ─── Destinatarios ──────────────────────────────────────────────────────────
// 1) TELEGRAM_OPS_CHAT_IDS (lista separada por virgula) — nao depende do banco.
// 2) Chats de grupo do bot ALERTAS no Tenant System (slug 'system').
// 3) Chats de grupo do bot ALERTAS que recebem alertas GEHC em tenants ativos.
// Ultima lista valida fica em cache — se o banco cair, ainda sabemos pra quem mandar.
let cacheChatsOps = [];

async function obterChatsOps() {
  const env = (process.env.TELEGRAM_OPS_CHAT_IDS || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (env.length) return env;

  try {
    const base = { ativo: true, botTipo: 'ALERTAS', usuarioId: null };
    let chats = await prisma.telegramNotificacao.findMany({
      where: { ...base, tenant: { slug: 'system' } },
      select: { chatId: true },
    });
    if (chats.length === 0) {
      chats = await prisma.telegramNotificacao.findMany({
        where: { ...base, recebeAlertasGehc: true, tenant: { ativo: true } },
        select: { chatId: true },
      });
    }
    const ids = [...new Set(chats.map((c) => c.chatId))];
    if (ids.length) cacheChatsOps = ids;
  } catch (err) {
    console.warn('[SUPERVISOR] nao consegui ler destinatarios do banco, usando cache:', err.message);
  }
  return cacheChatsOps;
}

async function alertarOps(texto) {
  if (!telegramConfigurado('ALERTAS')) {
    console.error('[SUPERVISOR] TELEGRAM_BOT_TOKEN ausente — alerta nao enviado:', texto);
    return false;
  }
  const chats = await obterChatsOps();
  if (!chats.length) {
    console.error('[SUPERVISOR] nenhum chat de destino — configure TELEGRAM_OPS_CHAT_IDS. Alerta:', texto);
    return false;
  }
  const r = await Promise.allSettled(chats.map((c) => enviarMensagem(c, texto, 'ALERTAS')));
  const ok = r.filter((x) => x.status === 'fulfilled').length;
  r.forEach((x, i) => {
    if (x.status === 'rejected') console.error(`[SUPERVISOR] envio falhou chat=${chats[i]}:`, x.reason?.message);
  });
  return ok > 0;
}

// ─── Utilitarios ────────────────────────────────────────────────────────────
async function lerJson(redis, key) {
  try {
    const v = await redis.get(key);
    return v ? JSON.parse(v) : null;
  } catch {
    return null;
  }
}

async function gravarJson(redis, key, valor) {
  await redis.set(key, JSON.stringify(valor), 'EX', 7 * 24 * 3600).catch(() => {});
}

function fmtDuracao(ms) {
  const min = Math.round(ms / MIN);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h}h ${m}min` : `${h}h`;
}

async function bancoDaApiOk() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

// ─── Worker ─────────────────────────────────────────────────────────────────
export function diagnosticarWorker(hb, agora, dbFalhaDesde) {
  if (!hb) return 'o worker não está enviando sinal de vida (processo parado)';
  const idade = agora - hb.ts;
  if (idade > HEARTBEAT_VELHO_MS) return `o worker está sem sinal de vida há ${fmtDuracao(idade)}`;
  // dbFalhaDesde e contado pelo SUPERVISOR, nao pelo worker: se o worker
  // reinicia sozinho a cada 5min e continua sem banco, o contador dele zera
  // a cada container novo — o nosso atravessa os reinicios.
  if (hb.dbOk === false && dbFalhaDesde && agora - dbFalhaDesde > WORKER_SEM_BANCO_MS) {
    return `o worker está sem acesso ao banco há ${fmtDuracao(agora - dbFalhaDesde)} (${hb.erro || 'erro desconhecido'})`;
  }
  return null;
}

async function supervisionarWorker(redis, agora, apiDbOk) {
  const hb = await lerJson(redis, HEARTBEAT_KEY);

  let dbFalhaDesde = Number(await redis.get(KEY_DB_FALHA_DESDE).catch(() => null)) || null;
  if (hb && hb.dbOk === false) {
    if (!dbFalhaDesde) {
      dbFalhaDesde = hb.falhandoDesde || agora;
      await redis.set(KEY_DB_FALHA_DESDE, String(dbFalhaDesde), 'EX', 7 * 24 * 3600).catch(() => {});
    }
  } else if (hb && hb.dbOk === true && dbFalhaDesde) {
    dbFalhaDesde = null;
    await redis.del(KEY_DB_FALHA_DESDE).catch(() => {});
  }

  const problema = diagnosticarWorker(hb, agora, dbFalhaDesde);
  let inc = await lerJson(redis, KEY_INC_WORKER);

  if (!problema) {
    if (inc) {
      if (inc.alertado) {
        await alertarOps(
          '✅ <b>SIMEC — worker restabelecido</b>\n\n' +
          `Capturas, alertas e lembretes voltaram a rodar após ${fmtDuracao(agora - inc.desde)}.` +
          (inc.restarts ? `\nReinícios automáticos usados: ${inc.restarts}.` : '')
        );
      } else if (inc.restarts) {
        console.log(`[SUPERVISOR] worker recuperado automaticamente apos ${inc.restarts} restart(s), sem alertar.`);
      }
      await redis.del(KEY_INC_WORKER).catch(() => {});
    }
    return { estado: 'ok' };
  }

  if (!inc) inc = { desde: agora, restarts: 0, ultimoRestart: 0, alertado: false, ultimoAlerta: 0 };
  const idadeInc = agora - inc.desde;
  console.warn(`[SUPERVISOR] problema no worker: ${problema} (incidente ha ${fmtDuracao(idadeInc)})`);

  let motivoAlerta = null;

  if (!apiDbOk) {
    // Postgres fora pra todo mundo — reiniciar o worker nao resolve.
    if (idadeInc >= ALERTA_SEM_RESTART_MS) {
      motivoAlerta = 'O banco de dados (Postgres) também está inacessível pela API, então reiniciar o worker não resolve. Verifique o serviço Postgres no Railway.';
    }
  } else if (railwayRestartConfigurado()) {
    const podeReiniciar =
      inc.restarts < MAX_RESTARTS &&
      idadeInc >= ESPERA_ANTES_RESTART_MS &&
      agora - inc.ultimoRestart >= INTERVALO_RESTARTS_MS;

    if (podeReiniciar) {
      try {
        const r = await reiniciarServicoWorker();
        inc.restarts += 1;
        inc.ultimoRestart = agora;
        console.warn(`[SUPERVISOR] worker reiniciado via Railway (${r.metodo}) — tentativa ${inc.restarts}/${MAX_RESTARTS}`);
      } catch (err) {
        inc.ultimoRestart = agora;
        motivoAlerta = `Tentei reiniciar o worker pela API do Railway e falhou: ${err.message.slice(0, 200)}`;
      }
    } else if (inc.restarts >= MAX_RESTARTS && agora - inc.ultimoRestart >= INTERVALO_RESTARTS_MS) {
      motivoAlerta = `Reiniciei o worker ${inc.restarts}x automaticamente e o problema continua. Precisa de intervenção manual.`;
    }
  } else if (idadeInc >= ALERTA_SEM_RESTART_MS) {
    motivoAlerta = 'O reinício automático pelo Railway não está configurado (RAILWAY_PROJECT_TOKEN / RAILWAY_WORKER_SERVICE_ID). Reinicie o simec-worker manualmente.';
  }

  if (motivoAlerta && agora - (inc.ultimoAlerta || 0) >= COOLDOWN_ALERTA_WORKER_MS) {
    const enviado = await alertarOps(
      '🔴 <b>SIMEC — worker parado</b>\n\n' +
      `Problema: ${problema}.\n` +
      'Enquanto isso, captura das RMs GE, energia solar, alertas e lembretes não rodam.\n\n' +
      motivoAlerta
    );
    if (enviado) {
      inc.alertado = true;
      inc.ultimoAlerta = agora;
    }
  }

  await gravarJson(redis, KEY_INC_WORKER, inc);
  return { estado: 'problema', problema, restarts: inc.restarts };
}

// ─── Captura GEHC ───────────────────────────────────────────────────────────
async function idadeMaxSnapshotGehc(agora) {
  const tenants = await prisma.tenant.findMany({
    where: { ativo: true, equipamentos: { some: { gehcAssetId: { not: null } } } },
    select: { id: true },
  });
  if (!tenants.length) return null;
  let maxIdade = 0;
  for (const t of tenants) {
    const s = await prisma.gehcSaudeSnapshot.findFirst({
      // So conta leitura com medicao real (snapshot vazio nao prova que a captura funciona).
      where: { tenantId: t.id, ...SNAPSHOT_COM_MEDICAO },
      orderBy: { capturedAt: 'desc' },
      select: { capturedAt: true },
    });
    const idade = s ? agora - s.capturedAt.getTime() : Infinity;
    if (idade > maxIdade) maxIdade = idade;
  }
  return maxIdade;
}

async function supervisionarGehc(redis, agora) {
  const idade = await idadeMaxSnapshotGehc(agora);
  if (idade === null) return { estado: 'sem_gehc' };
  let inc = await lerJson(redis, KEY_INC_GEHC);

  if (idade < GEHC_REAGENDAR_MS) {
    if (inc?.alertado) {
      await alertarOps('✅ <b>SIMEC — captura das RMs GE restabelecida</b>\n\nA saúde das RMs voltou a atualizar automaticamente.');
    }
    if (inc) await redis.del(KEY_INC_GEHC).catch(() => {});
    return { estado: 'ok', horas: Math.round(idade / H) };
  }

  if (!inc) inc = { desde: agora, alertado: false, ultimoAlerta: 0 };

  // 1) Auto-correcao: reagenda os crons GEHC (cooldown compartilhado com o watchdog do worker).
  const ultimaRecovery = Number(await redis.get(KEY_GEHC_RECOVERY).catch(() => null)) || 0;
  if (agora - ultimaRecovery >= GEHC_COOLDOWN_REAGENDAR_MS) {
    try {
      const r = await reagendarJobsGehc();
      if (r?.ok === false) throw new Error(r.motivo || 'reagendamento recusado');
      await redis.set(KEY_GEHC_RECOVERY, String(agora), 'EX', 24 * 3600);
      console.warn(`[SUPERVISOR] captura GEHC atrasada (${fmtDuracao(idade)}) — crons reagendados + captura imediata.`);
    } catch (err) {
      console.error('[SUPERVISOR] falha ao reagendar GEHC:', err.message);
    }
  }

  // 2) Alerta se continuar parado.
  if (idade >= GEHC_ALERTAR_MS && agora - (inc.ultimoAlerta || 0) >= COOLDOWN_ALERTA_GEHC_MS) {
    const idadeTxt = idade === Infinity ? 'nunca capturou' : `última leitura há ${fmtDuracao(idade)}`;
    const enviado = await alertarOps(
      '🟠 <b>SIMEC — saúde das RMs GE não atualiza</b>\n\n' +
      `${idadeTxt}.\n` +
      'Já reagendei a captura automaticamente e não resolveu. Causas mais comuns: o portal GE ' +
      'está sem telemetria das RMs (aparecem OFFLINE lá também), ou o login no portal GE falhou. ' +
      'Confira o portal e os logs do simec-worker (job gehc-monitorar-saude).'
    );
    if (enviado) {
      inc.alertado = true;
      inc.ultimoAlerta = agora;
    }
  }

  await gravarJson(redis, KEY_INC_GEHC, inc);
  return { estado: 'atrasado', horas: idade === Infinity ? null : Math.round(idade / H) };
}

// ─── Loop ───────────────────────────────────────────────────────────────────
// Conexao Redis PROPRIA, com reconexao automatica. A conexao da fila na API
// usa retryStrategy:null (nao reconecta) — se o supervisor usasse ela, uma
// oscilacao do Redis deixaria o supervisor cego pra sempre.
let redisSupervisor = null;
function getRedisSupervisor() {
  if (!redisSupervisor) {
    redisSupervisor = new IORedis({
      ...getRedisConnectionOptions(),
      maxRetriesPerRequest: 2,
      enableOfflineQueue: false,
    });
    let logado = false;
    redisSupervisor.on('error', (err) => {
      if (!logado) console.warn('[SUPERVISOR] Redis:', err.message);
      logado = true;
    });
    redisSupervisor.on('ready', () => { logado = false; });
  }
  return redisSupervisor;
}

async function ciclo() {
  const redis = getRedisSupervisor();
  if (redis.status !== 'ready') {
    console.warn(`[SUPERVISOR] Redis nao pronto (${redis.status}) — ciclo pulado.`);
    return;
  }

  // Lock simples: se a API tiver mais de uma instancia, so uma supervisiona.
  const lock = await redis.set(KEY_LOCK, String(process.pid), 'EX', 100, 'NX').catch(() => null);
  if (lock !== 'OK') return;

  const agora = Date.now();
  const apiDbOk = await bancoDaApiOk();
  let worker = { estado: 'erro' };
  let gehc = { estado: 'nao_verificado' };

  try {
    worker = await supervisionarWorker(redis, agora, apiDbOk);
  } catch (err) {
    console.error('[SUPERVISOR] erro supervisionando worker:', err.message);
  }

  if (apiDbOk) {
    try {
      gehc = await supervisionarGehc(redis, agora);
    } catch (err) {
      console.error('[SUPERVISOR] erro supervisionando GEHC:', err.message);
    }
  }

  // Linha de status: sempre que o estado muda e, no minimo, a cada 30min —
  // prova nos logs de que o supervisor esta vivo, sem poluir a cada 2min.
  const resumo = `apiDb=${apiDbOk ? 'ok' : 'FALHA'} worker=${worker.estado} gehc=${gehc.estado}` +
    (gehc.horas != null ? `(${gehc.horas}h)` : '');
  if (resumo !== ultimoResumo || agora - ultimoStatusLog >= STATUS_LOG_MS) {
    console.log(`[SUPERVISOR] status: ${resumo}`);
    ultimoResumo = resumo;
    ultimoStatusLog = agora;
  }
}

const STATUS_LOG_MS = 30 * MIN;
let ultimoResumo = '';
let ultimoStatusLog = 0;

export function iniciarSupervisorWorker() {
  if (process.env.SUPERVISOR_WORKER_DESATIVADO === 'true') {
    console.log('[SUPERVISOR] desativado por SUPERVISOR_WORKER_DESATIVADO=true');
    return;
  }
  // Pre-carrega destinatarios enquanto o banco esta bom (cache pra emergencias).
  obterChatsOps().catch(() => {});
  // Abre a conexao Redis ja no boot — se abrir so no 1o ciclo, ela ainda
  // esta 'connecting' e o ciclo e pulado.
  getRedisSupervisor();

  setTimeout(() => {
    ciclo().catch((e) => console.error('[SUPERVISOR] ciclo falhou:', e.message));
    setInterval(() => {
      ciclo().catch((e) => console.error('[SUPERVISOR] ciclo falhou:', e.message));
    }, INTERVALO_MS);
  }, ATRASO_INICIAL_MS);

  console.log(
    `[SUPERVISOR] supervisor do worker ativo (a cada ${INTERVALO_MS / MIN}min). ` +
    `Restart via Railway: ${railwayRestartConfigurado() ? 'configurado' : 'NAO configurado'}.`
  );
}
