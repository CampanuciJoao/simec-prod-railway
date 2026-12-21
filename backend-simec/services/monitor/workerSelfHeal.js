// Auto-recuperacao do worker (roda DENTRO do processo do worker).
//
// Problema que resolve (dez/2026): apos um redeploy do Postgres no Railway,
// o worker antigo ficou 8 dias com "Can't reach database server" em TODOS
// os jobs, mas o processo nao morria (cada job captura o proprio erro), entao
// o Railway nunca reiniciava e nada era capturado/notificado.
//
// Estrategia:
//   1. A cada 60s testa o banco com SELECT 1.
//   2. Falhou → tenta reconectar o Prisma ($disconnect + $connect).
//   3. 5 falhas seguidas (~5min) → encerra o processo com exit(1). A politica
//      de restart do Railway (ON_FAILURE) sobe um container novo, que resolve
//      DNS/rede privada do zero.
//   4. Publica um heartbeat no Redis a cada ciclo. A API (workerSupervisor)
//      le esse heartbeat e, se o worker sumir ou nao se recuperar, reinicia
//      pela API do Railway e alerta no Telegram.

import prisma from '../prismaService.js';

export const HEARTBEAT_KEY = 'monitor:worker:heartbeat';
const HEARTBEAT_TTL_S      = 15 * 60;           // some do Redis se o worker morrer
const INTERVALO_MS         = 60 * 1000;
const MAX_FALHAS_SEGUIDAS  = 5;

export function iniciarAutoRecuperacaoWorker({ redis, encerrar }) {
  const startedAt = Date.now();
  let falhasSeguidas = 0;
  let falhandoDesde = null;
  let executando = false;

  async function publicarHeartbeat(payload) {
    if (!redis) return;
    try {
      await redis.set(
        HEARTBEAT_KEY,
        JSON.stringify({ ts: Date.now(), startedAt, pid: process.pid, ...payload }),
        'EX',
        HEARTBEAT_TTL_S
      );
    } catch (err) {
      console.warn('[WORKER_SELFHEAL] falha ao publicar heartbeat:', err.message);
    }
  }

  async function ciclo() {
    if (executando) return;
    executando = true;
    try {
      await prisma.$queryRaw`SELECT 1`;
      if (falhasSeguidas > 0) {
        console.log(`[WORKER_SELFHEAL] banco recuperado apos ${falhasSeguidas} falha(s).`);
      }
      falhasSeguidas = 0;
      falhandoDesde = null;
      await publicarHeartbeat({ dbOk: true });
    } catch (err) {
      falhasSeguidas += 1;
      falhandoDesde = falhandoDesde || Date.now();
      const linhas = String(err?.message || err).split('\n').map((l) => l.trim()).filter(Boolean);
      const erro = (linhas.find((l) => /reach|timed? ?out|refused|ECONN|auth|password/i.test(l)) || linhas.pop() || '')
        .slice(0, 200);
      console.error(
        `[WORKER_SELFHEAL] banco inacessivel (${falhasSeguidas}/${MAX_FALHAS_SEGUIDAS}): ${erro}`
      );
      await publicarHeartbeat({ dbOk: false, falhasSeguidas, falhandoDesde, erro });

      if (falhasSeguidas >= MAX_FALHAS_SEGUIDAS) {
        console.error(
          '[WORKER_SELFHEAL] banco inacessivel por tempo demais — encerrando o processo ' +
          'pra o Railway subir um container novo.'
        );
        await encerrar('DB_INACESSIVEL', 1);
        return;
      }

      // Tenta reconectar o pool do Prisma antes do proximo ciclo.
      try {
        await prisma.$disconnect();
        await prisma.$connect();
      } catch (e) {
        console.warn('[WORKER_SELFHEAL] reconexao falhou:', String(e?.message || e).slice(0, 200));
      }
    } finally {
      executando = false;
    }
  }

  ciclo();
  const timer = setInterval(ciclo, INTERVALO_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
