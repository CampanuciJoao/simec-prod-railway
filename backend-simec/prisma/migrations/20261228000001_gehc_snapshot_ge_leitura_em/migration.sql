-- Hora da leitura segundo a GE (lastUpdated do magnetHealth). Nullable:
-- snapshots antigos nao tem essa informacao.
ALTER TABLE "gehc_saude_snapshots" ADD COLUMN IF NOT EXISTS "ge_leitura_em" TIMESTAMP(3);
