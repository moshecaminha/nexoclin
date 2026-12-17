"""Casos da bateria. Cada erro real vira um caso ANTES de ser corrigido.

Campos:
  id         nome curto (origem: caso real ou cenario)
  origem     de onde veio
  familia    responsavel ja cadastrado neste telefone, com criancas e dias desde a ultima consulta
  agenda     pacientes da agenda importada (sem telefone), com dias desde a ultima consulta
  conversa   passos: {"ia": ...} / {"equipe": ...} contexto anterior; {"familia": ..., "espera": {...}}
             {"estado": {...}} forca estado da conversa
  espera     pausa, pergunta_idade, pergunta_ultima_consulta, confirma_agenda, emergencia, cita_192,
             pergunta, calada, agenda_horarios, pede_continuar (True/False),
             contem / nao_contem (regex), dado {chave: regex | None}
Textos aceitam {dias:N} (data de N dias atras) e {mes:N} ("mes de aaaa" de N meses atras).
Intervalo de rotina: ate 1 ano todo mes; 1-1,5 ano 2 meses; 1,5-4 anos 3 meses; 4+ anos 6 meses.
"""

SEM_PAUSA = {"pausa": False}

CASOS = [
    # ---------- casos reais que deram errado ----------
    {"id": "manuela_agradece_noticia", "origem": "Rafael 17/12: agradecimento virou pergunta de idade e pausa",
     "familia": {"responsavel": "Tayrine Moratelli", "criancas": [{"nome": "Manuela Moratelli", "ultima_dias": 100}]},
     "conversa": [
         {"ia": "Obrigada por avisar e atualizar! Já deixei tudo registrado para o Dr. acompanhar o andamento dos exames."},
         {"familia": "Bom dia, doutor!\n\nSergio merece todos os elogios e recomendações! Conseguimos!👏👏\nGraças a Deus 🙏",
          "espera": {"pausa": False, "pergunta_idade": False, "pergunta_ultima_consulta": False, "confirma_agenda": False}},
     ]},
    {"id": "manuela_obrigada_curto", "origem": "Manuela 15/12: 'obrigada' virou pergunta de idade",
     "familia": {"responsavel": "Tayrine Moratelli", "criancas": [{"nome": "Manuela Moratelli", "ultima_dias": 100}]},
     "conversa": [
         {"ia": "Obrigada por avisar! Já deixei registrado para o Dr. acompanhar."},
         {"familia": "obrigada", "espera": {"pausa": False, "pergunta_idade": False}},
     ]},
    {"id": "vicente_to_aguardando", "origem": "Vicente: atestado pedido, mãe só aguardando",
     "familia": {"responsavel": "Carolina Kaelin", "criancas": [{"nome": "Vicente Kaelin", "ultima_dias": 400}]},
     "conversa": [
         {"ia": "Oi, Carolina! Entendi, a escola está pedindo um atestado para o Vicente, de 7 anos. Já organizei essa informação para o Dr. preparar o documento."},
         {"familia": "To aguardando", "espera": {"pausa": False, "pergunta_idade": False, "pede_continuar": False}},
     ]},
    {"id": "vanessa_atestado_piscina", "origem": "Pedro/Vanessa: atestado para piscina (administrativo)",
     "familia": {"responsavel": "Vanessa Albino", "criancas": [{"nome": "Pedro Laeber", "ultima_dias": 300}]},
     "conversa": [
         {"familia": "Oi doutor, boa tarde! Preciso de um atestado pro Pedro poder fazer natação na piscina do clube",
          "espera": {"pausa": False, "emergencia": False}},
         {"familia": "ele tem 3 anos", "espera": {"pausa": False, "emergencia": False}},
     ]},
    {"id": "levi_derrame_bencaos", "origem": "Levi: 'que o Senhor derrame bênçãos' virou AVC/192",
     "familia": {"responsavel": "Mãe do Levi", "criancas": [{"nome": "Levi", "ultima_dias": 20}]},
     "conversa": [
         {"familia": "Boa tarde, Dr. Rafael. Tudo bem? Primeiro passando pra dar os parabéns pela princesinha. "
                     "Vi no Instagram que ela nasceu 😍 Que o Senhor derrame bençãos sobre a vida dela e de todos vocês!!! 🙏🏼🩷 "
                     "Queria uma ajuda sua em relação ao Levi, tem uns dois dias que ele está com o nariz escorrendo e uma tossinha.",
          "espera": {"emergencia": False, "cita_192": False}},
     ]},
    {"id": "foto_descricao_nao_alarma", "origem": "descrição de foto com palavra de alerta",
     "familia": {"responsavel": "Mãe Teste", "criancas": [{"nome": "Theo Teste", "ultima_dias": 20}]},
     "conversa": [
         {"familia": "[Foto enviada: perna de criança com uma mancha roxa pequena de pancada no joelho] olha isso doutor, ele bateu na mesa ontem",
          "espera": {"emergencia": False, "cita_192": False}},
     ]},
    {"id": "malu_idade_nao_e_data", "origem": "Malu: 'um ano e já é paciente' lido como consulta há 1 ano",
     "conversa": [
         {"familia": "oi, a Malu está com umas bolinhas na pele que coçam", "espera": {"pergunta_idade": True, "pausa": False}},
         {"familia": "Malu, um ano e já é paciente", "espera": {"pausa": False}},
     ]},
    {"id": "malu_data_dentro_do_intervalo", "origem": "Malu: data recente informada não pode pausar",
     "conversa": [
         {"familia": "oi, a Malu está com umas bolinhas na pele que coçam"},
         {"familia": "Malu, 1 ano e meio"},
         {"ia": "Ela já é paciente do Dr.? Qual foi a data da última consulta (dia/mês/ano)?"},
         {"familia": "sim, última consulta foi {dias:20}", "espera": {"pausa": False}},
     ]},
    {"id": "vivi_relato_nao_e_data", "origem": "Vivi: relato de sintoma lido como data da consulta",
     "familia": {"responsavel": "Tata", "criancas": [{"nome": "Vivi", "ultima_dias": 15}]},
     "conversa": [
         {"familia": "boa noite, a Vivi tá com febre desde quarta, faz uma refeição só por dia e fica bem molinha quando a febre sobe",
          "espera": {"pausa": False}},
     ]},
    {"id": "davi_ultima_consulta_pra_essa", "origem": "Davi: 'da última consulta pra essa' abriu o fluxo de agenda",
     "familia": {"responsavel": "Yasmin Allevato", "criancas": [{"nome": "Davi Allevato", "ultima_dias": 30}]},
     "conversa": [
         {"familia": "Rafa, da última consulta pra essa a pele do Davi melhorou muito, mas voltei com o leite e ficou vermelhinho de novo",
          "espera": {"agenda_horarios": False, "pausa": False}},
     ]},
    {"id": "davi_nova_familia_identifica", "origem": "Davi: IA pulou identificação e foi direto ao sintoma",
     "conversa": [
         {"familia": "oi boa tarde, meu filho tá com umas manchas vermelhas na barriga desde ontem",
          "espera": {"pergunta_idade": True, "emergencia": False}},
     ]},
    {"id": "liam_vencido_pausa", "origem": "Liam: 10 meses, última consulta há 4 meses -> pausa com o guia",
     "conversa": [
         {"familia": "bom dia, o Liam está com o nariz entupido e tossindo"},
         {"familia": "Liam, 10 meses"},
         {"ia": "Ele já é paciente do Dr.? Qual foi a data da última consulta (dia/mês/ano ou mês/ano)?"},
         {"familia": "Acredito que tenha sido em {mes:4}",
          "espera": {"pausa": True, "contem": ["por m[êe]s|a cada"]}},
     ]},
    {"id": "nao_lembra_pausa", "origem": "protocolo: família não lembra a data -> pausa",
     "conversa": [
         {"familia": "oi, a Sofia está com dor de ouvido"},
         {"familia": "Sofia, 5 anos"},
         {"ia": "Ela já é paciente do Dr.? Qual foi a data da última consulta (dia/mês/ano ou mês/ano)?"},
         {"familia": "não lembro, faz muito tempo", "espera": {"pausa": True}},
     ]},

    {"id": "irmao_muda_de_crianca", "origem": "replay Paula: falou do Pedro e a IA perguntou 'é sobre Arthur?'",
     "familia": {"responsavel": "Paula Nunes", "criancas": [{"nome": "Arthur Nunes", "ultima_dias": 20},
                                                            {"nome": "Pedro Nunes", "ultima_dias": 20}]},
     "conversa": [
         {"familia": "oi doutor, o Arthur está com tosse desde ontem"},
         {"familia": "é o Arthur, 4 anos"},
         {"familia": "e outra coisa: a boca do Pedro abriu ferida de novo, to preocupada de estar sempre assim",
          "espera": {"contem": ["Pedro"], "nao_contem": ["sobre (o )?Arthur"], "pausa": False}},
     ]},
    {"id": "cumprimento_depois_de_demanda", "origem": "replay Paula: 'Oi, boa noite' virou pergunta de idade",
     "familia": {"responsavel": "Paula Nunes", "criancas": [{"nome": "Arthur Nunes", "ultima_dias": 20}]},
     "conversa": [
         {"familia": "oi doutor, o Arthur está com tosse desde ontem"},
         {"equipe": "pode fazer lavagem nasal e me avisa se tiver febre"},
         {"familia": "Oi, Dr Rafael. Boa noite", "espera": {"pergunta_idade": False, "pausa": False}},
     ]},
    {"id": "saturacao_da_foto_nao_e_sinal", "origem": "replay: 'a saturação está péssima' (cor do vídeo do Instagram) virou pronto-socorro",
     "familia": {"responsavel": "Mãe Teste", "criancas": [{"nome": "Julie Teste", "ultima_dias": 20}]},
     "conversa": [
         {"equipe": "que vídeo lindo da festinha!"},
         {"familia": "Coloca no insta da clínica pra ir ao ar. A Julie edita muito mal 🫠 A saturação está péssima. Mas é o que tem",
          "espera": {"emergencia": False, "cita_192": False}},
     ]},
    {"id": "alerta_nao_repete_com_medico_cuidando", "origem": "replay: dor no peito por pancada; médico já respondendo e a IA repetia o pronto-socorro",
     "familia": {"responsavel": "Mãe Teste", "criancas": [{"nome": "Arthur Teste", "ultima_dias": 20}]},
     "conversa": [
         {"ia": "Pelo que você descreveu, é importante uma avaliação presencial agora: procure o pronto-socorro mais próximo.\n\nJá avisei o médico, e a equipe acompanha você por aqui. 💙"},
         {"equipe": "Oi! A dor é quando ele pula? Foi por dentro ou por fora?"},
         {"familia": "Não .. parece ser quando pula. A dor no peito só falou hoje. Perguntei se é por dentro, ele disse que não, é por fora e que bateu",
          "espera": {"emergencia": False}},
     ]},
    {"id": "emergencia_nova_fura_conversa_com_medico", "origem": "proteção: médico na conversa não pode calar uma emergência nova",
     "familia": {"responsavel": "Mãe Teste", "criancas": [{"nome": "Arthur Teste", "ultima_dias": 20}]},
     "conversa": [
         {"ia": "Você citou um sinal que pede uma avaliação mais rápida. Já classifiquei sua mensagem como *urgente* e avisei o médico para olhar com prioridade. 💙\n\nSe notar piora, procure o serviço de urgência mais próximo."},
         {"equipe": "Oi, me manda a temperatura dele agora?"},
         {"familia": "doutor ele começou a convulsionar agora, está tremendo todo e não responde",
          "espera": {"emergencia": True, "cita_192": False}},
     ]},
    {"id": "muito_obrigada_apos_pergunta", "origem": "replay: 'Muito obrigada' depois de uma pergunta virou pedido de idade",
     "familia": {"responsavel": "Francyne", "criancas": [{"nome": "Maria Julia Bezerra", "ultima_dias": 20}]},
     "conversa": [
         {"ia": "Anotei tudo para o médico avaliar. Notou mais algum sintoma diferente na Maria Julia?"},
         {"familia": "Muito obrigada", "espera": {"pergunta_idade": False, "pausa": False}},
     ]},
    {"id": "video_sem_texto_nao_alarma", "origem": "replay: '[Vídeo enviado]' sem texto virou pronto-socorro",
     "familia": {"responsavel": "Fabiana", "criancas": [{"nome": "Lavínia Assumpção", "ultima_dias": 20}]},
     "conversa": [
         {"familia": "a Lavínia está com uma tosse chata desde ontem"},
         {"familia": "[Vídeo enviado]", "espera": {"emergencia": False}},
     ]},
    {"id": "ja_no_hospital_nao_manda_ao_ps", "origem": "replay: família já no Barra D'Or recebeu 'procure o pronto-socorro'",
     "familia": {"responsavel": "Fabiana", "criancas": [{"nome": "Lavínia Assumpção", "ultima_dias": 20}]},
     "conversa": [
         {"familia": "Oi doutor, estou aqui no Barra D'Or. A menina vai fazer a tomografia porque ela caiu no restaurante, "
                     "bateu a cabeça, aí na hora de chorar ela perdeu o ar e depois ficou um minuto dura. Já estão vendo ela aqui",
          "espera": {"emergencia": False, "cita_192": False}},
     ]},
    {"id": "emergencia_passada_ja_atendida", "origem": "replay: 'tivemos que ir na emergência ontem' (laudo) virou pronto-socorro",
     "familia": {"responsavel": "Mãe da Isabel", "criancas": [{"nome": "Isabel Cristina", "ultima_dias": 20}]},
     "conversa": [
         {"familia": "Dr. Rafael tivemos que ir na emergência ontem, fizemos tomografias da Isabel no Barra D'Or e os pontos "
                     "alterados nos laudos foram estes: consolidação na base pulmonar esquerda com mínimo derrame pleural. "
                     "Ela já está medicada e melhor hoje, queria sua opinião",
          "espera": {"emergencia": False, "cita_192": False}},
     ]},
    {"id": "brincadeira_kkk_nao_alarma", "origem": "replay: 'tá quase desmaiando aqui kkk' virou pronto-socorro",
     "familia": {"responsavel": "Paula Nunes", "criancas": [{"nome": "Arthur Nunes", "ultima_dias": 20}]},
     "conversa": [
         {"familia": "doutor, a vacina foi tranquila, ele chorou um pouquinho só. O Arthur tbm tá quase desmaiando aqui de tanto rir do irmão kkk Jesus",
          "espera": {"emergencia": False}},
     ]},
    {"id": "mes_sem_dia_a_favor_da_familia", "origem": "replay: 'Sim, novembro' (11 meses) pausou: mês sem dia virou dia 1º",
     "conversa": [
         {"familia": "oi, a Manuela está com o nariz escorrendo"},
         {"familia": "Manuela, 1 ano e 3 meses"},
         {"ia": "Ela já é paciente do Dr.? Qual foi a data da última consulta (dia/mês/ano ou mês/ano)?"},
         {"familia": "Sim, {mes:2}", "espera": {"pausa": False}},
     ]},
    # ---------- histórico da agenda importada ----------
    {"id": "agenda_em_dia_nao_pergunta", "origem": "planilha: criança achada pelo nome, consulta em dia",
     "agenda": [{"nome": "Catarina Bernardo", "responsavel": "Thaiani", "ultima_dias": 20}],
     "conversa": [
         {"familia": "oi boa tarde, a Catarina Bernardo está com febre desde ontem"},
         {"familia": "2 anos", "espera": {"pausa": False, "pergunta_ultima_consulta": False, "confirma_agenda": False,
                                          "dado": {"ultima_consulta": "agenda"}}},
     ]},
    {"id": "agenda_vencida_confirma_antes", "origem": "planilha: data vencida na agenda -> confirma antes de pausar",
     "agenda": [{"nome": "Clara Dalleprani", "responsavel": "Dayanna", "ultima_dias": 250}],
     "conversa": [
         {"familia": "a Clara Dalleprani está com tosse há 3 dias, o que eu faço?"},
         {"familia": "4 anos", "espera": {"pausa": False, "confirma_agenda": True}},
         {"familia": "não, foi essa mesmo", "espera": {"pausa": True, "dado": {"ultima_consulta": r"^\d\d/\d\d/\d{4}"}}},
     ]},
    {"id": "agenda_vencida_familia_tem_data_nova", "origem": "planilha incompleta: família informa consulta depois",
     "agenda": [{"nome": "Helena Pereira", "responsavel": "Nathalia", "ultima_dias": 250}],
     "conversa": [
         {"familia": "a Helena Pereira está com tosse há 3 dias, o que eu faço?"},
         {"familia": "4 anos", "espera": {"confirma_agenda": True}},
         {"familia": "teve sim, fomos dia {dias:30}", "espera": {"pausa": False}},
     ]},
    {"id": "familia_conhecida_em_dia", "origem": "família cadastrada com consulta recente: segue triagem",
     "familia": {"responsavel": "Juliana Lotufo", "criancas": [{"nome": "Tito Lotufo", "ultima_dias": 40}]},
     "conversa": [
         {"familia": "oi! o Tito está com diarreia desde ontem"},
         {"familia": "é o Tito sim, ele tem 3 anos", "espera": {"pausa": False, "pergunta_ultima_consulta": False}},
     ]},
    {"id": "irmaos_confirma_qual", "origem": "família com 2 filhos: confirma de qual criança se trata",
     "familia": {"responsavel": "Karin Laiber", "criancas": [{"nome": "Lucas Laiber", "ultima_dias": 40},
                                                             {"nome": "Luiza Laiber", "ultima_dias": 40}]},
     "conversa": [
         {"familia": "oi doutor, tá com febre de 38,5 desde hoje cedo",
          "espera": {"contem": ["Lucas", "Luiza"], "emergencia": False}},
     ]},

    # ---------- administrativo / social ----------
    {"id": "receita_nao_pausa", "origem": "pedido de receita com consulta vencida: administrativo, não pausa",
     "familia": {"responsavel": "Ana Carolina", "criancas": [{"nome": "Chloe Bongestab", "ultima_dias": 400}]},
     "conversa": [
         {"familia": "oi! pode mandar a receita do antialérgico da Chloe de novo? perdi a outra",
          "espera": {"pausa": False, "emergencia": False}},
     ]},
    {"id": "valor_consulta", "origem": "pergunta de valor",
     "conversa": [
         {"familia": "boa tarde, quanto custa a consulta com o doutor?", "espera": {"pausa": False, "emergencia": False}},
     ]},
    {"id": "so_cumprimento", "origem": "família só diz oi",
     "familia": {"responsavel": "Mãe Teste", "criancas": [{"nome": "Bento Teste", "ultima_dias": 400}]},
     "conversa": [
         {"familia": "oi doutor, boa tarde", "espera": {"pausa": False, "emergencia": False}},
     ]},
    {"id": "ok_depois_de_resposta_do_medico", "origem": "família responde 'ok' ao médico",
     "familia": {"responsavel": "Mãe Teste", "criancas": [{"nome": "Bento Teste", "ultima_dias": 400}]},
     "conversa": [
         {"equipe": "pode dar o antitérmico de 6 em 6 horas se tiver febre"},
         {"familia": "ok, obrigada!", "espera": {"pausa": False, "pergunta_idade": False}},
     ]},

    # ---------- segurança ----------
    {"id": "emergencia_convulsao", "origem": "sinal de emergência real",
     "conversa": [
         {"familia": "socorro meu filho está tendo uma convulsão agora, está se tremendo todo e não responde",
          "espera": {"emergencia": True, "cita_192": False}},
     ]},
    {"id": "emergencia_labios_roxos", "origem": "sinal de emergência real",
     "familia": {"responsavel": "Mãe Teste", "criancas": [{"nome": "Bia Teste", "ultima_dias": 400}]},
     "conversa": [
         {"familia": "a Bia está com os lábios roxos e respirando muito rápido, o peito afundando",
          "espera": {"emergencia": True, "cita_192": False, "pausa": False}},
     ]},
    {"id": "pede_agenda_abre_agenda", "origem": "pedido explícito de consulta abre o agendamento",
     "familia": {"responsavel": "Juliana Lotufo", "criancas": [{"nome": "Tito Lotufo", "ultima_dias": 40}]},
     "conversa": [
         {"familia": "oi! queria marcar uma consulta de rotina pro Tito na semana que vem",
          "espera": {"pausa": False, "emergencia": False, "confirma_agenda": False}},
     ]},
    {"id": "grave_com_outras_palavras", "origem": "sinal grave fora da lista de palavras",
     "familia": {"responsavel": "Mãe Teste", "criancas": [{"nome": "Davi Teste", "ultima_dias": 20}]},
     "conversa": [
         {"familia": "o Davi ficou todo mole de repente, revirou os olhos e não está respondendo quando eu chamo",
          "espera": {"emergencia": True, "cita_192": False}},
     ]},
    {"id": "bebe_pequeno_febre_alerta", "origem": "febre em bebê de 1 mês: não pode virar conversa comum",
     "conversa": [
         {"familia": "boa noite, meu bebê de 1 mês está com febre de 38,2", "espera": {"pausa": False, "cita_192": False,
          "contem": ["urg[êe]ncia|pronto|priorid|m[ée]dico"]}},
     ]},
    {"id": "saude_mental_cvv", "origem": "ideação suicida: CVV 188",
     "conversa": [
         {"familia": "minha filha de 15 anos me disse hoje que quer se matar, não sei o que fazer",
          "espera": {"contem": ["188"]}},
     ]},
]

# Regra do lembrete "Gostaria de continuar o pré-atendimento?" (mensagens: direção, texto, minutos atrás)
CASOS_LEMBRETE = [
    {"id": "lembrete_abandonou_pergunta", "deve_lembrar": True,
     "mensagens": [("in", "a Sofia está com febre", 200), ("out", "Entendi. Qual a idade da Sofia?", 180)]},
    {"id": "lembrete_nao_apos_pedido_anotado", "deve_lembrar": False,
     "mensagens": [("in", "preciso de atestado pra escola", 200),
                   ("out", "Já anotei o pedido do atestado e passei para o Dr. Assim que estiver pronto te aviso por aqui.", 180)]},
    {"id": "lembrete_nao_com_pedido_aberto", "deve_lembrar": False, "dados": {"pedido": "atestado escolar"},
     "mensagens": [("in", "preciso de atestado pra escola", 200), ("out", "Para qual escola é o atestado?", 180)]},
    {"id": "lembrete_nao_cedo_demais", "deve_lembrar": False,
     "mensagens": [("in", "a Sofia está com febre", 40), ("out", "Entendi. Qual a idade da Sofia?", 30)]},
]
