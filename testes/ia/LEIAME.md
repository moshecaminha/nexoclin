# Bateria de testes da IA (wa-agent)

Regra do projeto:
1. **Todo erro real vira um caso em `casos.py` ANTES de ser corrigido.**
2. **O wa-agent só vai para produção pelo `publicar.sh`**: sobe a candidata como
   `wa-agent-teste`, roda a bateria e só publica `wa-agent` se tudo passar.
   Nunca `supabase functions deploy wa-agent` direto.

Os casos rodam numa clínica só de testes ("Bateria de Testes IA (não usar)"):
nada aparece para médico nenhum e nada sai no WhatsApp. Os dados são apagados
ao final (`NX_MANTER=1` mantém para investigar).

```bash
export NX_SB_TOKEN=...        # token da API do Supabase
export NX_SERVICE_KEY=...     # service role do projeto
NX_REPETIR=2 testes/ia/publicar.sh     # bateria 2x e publica se passar
python3 testes/ia/rodar.py manuela     # só casos cujo id contém "manuela"
```

`NX_REPETIR=2` roda cada caso duas vezes: a resposta do modelo varia, e um
comportamento que acerta só às vezes é um erro.
