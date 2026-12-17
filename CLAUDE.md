# NexoClin

## IA do WhatsApp
Nunca publicar wa-agent direto: use `testes/ia/publicar.sh` (bateria antes). Todo erro real vira caso em `testes/ia/casos.py` antes de corrigir. Ver `testes/ia/LEIAME.md`.

### Como o wa-agent decide (não voltar a remendar por cima da resposta)
1. **Leitura** (`ler()`, gpt-4o-mini): cada mensagem vira estrutura — tipo (demanda clínica, administrativo, agendamento, resposta/agradecimento, cumprimento), criança, idade, última consulta (data/não lembra/confirma registro/primeira vez), sinal de gravidade, quer agendar.
2. **Decisão no código**, antes de escrever: sinal grave → alerta; agenda → fluxo de agenda; demanda clínica sem idade → pergunta fixa de identificação; demanda clínica com idade → `protocoloIntervalo()` (agenda da clínica > data dita pela família; data da agenda vencida é confirmada com a família antes de pausar).
3. **Redação** (gpt-4o): só a triagem ou a resposta social. Único filtro sobre o texto: remover 192/SAMU.
Listas de palavras (`RE_GRAVE`, `nx_wa_has_redflag`, `RE_AGENDAR`) são só rede de segurança quando a leitura falha.
