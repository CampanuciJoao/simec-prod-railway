// Cliente minimo da API GraphQL do Railway — so o necessario pra reiniciar
// um servico (usado pelo workerSupervisor pra reviver o worker).
//
// Configuracao (env vars do simec-backend):
//   RAILWAY_PROJECT_TOKEN      token de projeto (Project Settings > Tokens) — preferido
//   RAILWAY_API_TOKEN          alternativa: token de conta/time (Bearer)
//   RAILWAY_WORKER_SERVICE_ID  id do servico simec-worker
//   RAILWAY_ENVIRONMENT_ID     injetado automaticamente pelo Railway

const RAILWAY_GQL = process.env.RAILWAY_API_URL || 'https://backboard.railway.com/graphql/v2';

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (process.env.RAILWAY_PROJECT_TOKEN) {
    h['Project-Access-Token'] = process.env.RAILWAY_PROJECT_TOKEN;
  } else if (process.env.RAILWAY_API_TOKEN) {
    h.Authorization = `Bearer ${process.env.RAILWAY_API_TOKEN}`;
  }
  return h;
}

export function railwayRestartConfigurado() {
  return !!(
    (process.env.RAILWAY_PROJECT_TOKEN || process.env.RAILWAY_API_TOKEN) &&
    process.env.RAILWAY_WORKER_SERVICE_ID &&
    process.env.RAILWAY_ENVIRONMENT_ID
  );
}

async function gql(query, variables) {
  const res = await fetch(RAILWAY_GQL, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20_000),
  });
  const texto = await res.text();
  let json;
  try {
    json = JSON.parse(texto);
  } catch {
    throw new Error(`Railway HTTP ${res.status}: ${texto.slice(0, 200)}`);
  }
  if (json.errors?.length) {
    throw new Error(`Railway: ${json.errors.map((e) => e.message).join(' | ').slice(0, 300)}`);
  }
  return json.data;
}

/**
 * Reinicia o servico do worker. Tenta primeiro o restart do deployment atual
 * (rapido, sem rebuild); se nao der, pede redeploy da instancia do servico.
 * Retorna { ok, metodo } ou lanca erro.
 */
export async function reiniciarServicoWorker() {
  if (!railwayRestartConfigurado()) {
    throw new Error('restart via Railway nao configurado (token/serviceId ausente)');
  }
  const serviceId = process.env.RAILWAY_WORKER_SERVICE_ID;
  const environmentId = process.env.RAILWAY_ENVIRONMENT_ID;

  let erroRestart;
  try {
    const data = await gql(
      `query($serviceId: String!, $environmentId: String!) {
        deployments(first: 1, input: { serviceId: $serviceId, environmentId: $environmentId }) {
          edges { node { id status } }
        }
      }`,
      { serviceId, environmentId }
    );
    const deploymentId = data?.deployments?.edges?.[0]?.node?.id;
    if (!deploymentId) throw new Error('nenhum deployment encontrado pro worker');
    await gql(`mutation($id: String!) { deploymentRestart(id: $id) }`, { id: deploymentId });
    return { ok: true, metodo: 'deploymentRestart', deploymentId };
  } catch (err) {
    erroRestart = err;
    console.warn('[RAILWAY] deploymentRestart falhou, tentando redeploy:', err.message);
  }

  try {
    await gql(
      `mutation($serviceId: String!, $environmentId: String!) {
        serviceInstanceRedeploy(serviceId: $serviceId, environmentId: $environmentId)
      }`,
      { serviceId, environmentId }
    );
    return { ok: true, metodo: 'serviceInstanceRedeploy' };
  } catch (err) {
    throw new Error(`restart: ${erroRestart?.message} | redeploy: ${err.message}`);
  }
}
