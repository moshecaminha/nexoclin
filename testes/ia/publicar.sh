#!/bin/bash
# Publica o wa-agent SO se a bateria passar.
# 1) sobe a versao candidata como wa-agent-teste
# 2) roda a bateria contra ela
# 3) passou -> publica wa-agent (producao); falhou -> nada muda em producao
# Requer: NX_SB_TOKEN (Supabase), NX_SERVICE_KEY (service role)
set -euo pipefail
cd "$(dirname "$0")/../.."
REF=kzbazzwfdagfhyxuadqp
: "${NX_SB_TOKEN:?defina NX_SB_TOKEN}" "${NX_SERVICE_KEY:?defina NX_SERVICE_KEY}"
export SUPABASE_ACCESS_TOKEN="$NX_SB_TOKEN"

rm -rf supabase/functions/wa-agent-teste
cp -r supabase/functions/wa-agent supabase/functions/wa-agent-teste
trap 'rm -rf supabase/functions/wa-agent-teste' EXIT
echo "== subindo candidata (wa-agent-teste)"
npx -y supabase@latest functions deploy wa-agent-teste --project-ref $REF --use-api --no-verify-jwt --yes >/dev/null

echo "== bateria"
if ! NX_FUNCAO=wa-agent-teste python3 testes/ia/rodar.py "$@"; then
  echo "❌ bateria falhou: produção NÃO foi alterada"; exit 1
fi
if [ $# -gt 0 ]; then echo "(bateria parcial: não publico em produção)"; exit 0; fi

echo "== publicando em produção"
npx -y supabase@latest functions deploy wa-agent --project-ref $REF --use-api --no-verify-jwt --yes >/dev/null
echo "✅ wa-agent publicado"
