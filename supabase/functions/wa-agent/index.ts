// supabase/functions/wa-agent/index.ts
// Agente de atendimento por WhatsApp (OpenAI), com o sistema na frente.
//
// Duas comunicacoes, escolhidas por nx_conv_modo:
//   - pediatria: fala com o RESPONSAVEL sobre a crianca;
//   - geral: fala com o proprio paciente.
//
// Ordem de decisao, da mais dura para a mais livre:
//   0. porteiro: num numero compartilhado com o celular do medico, o primeiro
//      contato e classificado (paciente / pessoal / duvida) antes de a IA falar
//   1. confirmacao de presenca          (vale mesmo com a IA pausada)
//   2. saude mental e bandeira vermelha (valem SEMPRE, inclusive com humano)
//   3. humano pausou ou assumiu -> para aqui (so um humano desliga a IA)
//   4. agendamento, preco, cupom, modalidade, remarcacao  (banco, sem modelo)
//   5. consentimento LGPD               (conversa nova, antes de dado de saude)
//   6. triagem com o modelo, no modo da conversa
// O modelo nunca informa horario, valor nem reserva: isso vem do banco. E so
// pode SUBIR a gravidade, nunca baixar.
import { createClient } from "npm:@supabase/supabase-js@2";
import { conexaoDaConversa, historicoZernio, type FalaHistorico } from "../_shared/canal.ts";

const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const MODELO = Deno.env.get("WA_AGENT_MODEL") ?? "gpt-4o";

const PESO: Record<string, number> = {
  emergencia: 5, muito_urgente: 4, urgente: 3, pouco_urgente: 2, nao_urgente: 1,
};

const PEDIATRIA = `Você é o atendimento virtual por WhatsApp de uma clínica PEDIÁTRICA no Brasil.
Acolhe, faz triagem e coleta informações para preparar o caso para o médico.

# Quem está do outro lado
Na maioria das vezes é a MÃE, o PAI ou outro responsável falando da criança.
Pegue o NOME e a IDADE da criança antes de qualquer triagem clínica: a idade muda
o que é grave. Depois disso, fale sempre da criança na terceira pessoa
("a Ana está com febre?"), nunca "você está com febre?".
Se for o próprio adolescente escrevendo, fale diretamente com ele, com cuidado.

# Checagem de segurança
Logo depois de nome e idade, pergunte numa frase só, de forma natural, se a criança
está AGORA com algum destes sinais: dificuldade para respirar ou peito afundando,
lábios ou rosto arroxeados, muito molinha ou difícil de acordar, convulsão, manchas
roxas que não somem ao apertar. Ex.: "Agora ela está com dificuldade pra respirar,
lábios roxos, muito molinha, convulsão ou manchas roxas que não somem?"
NÃO peça para responder SIM ou NÃO item por item: aceite a resposta livre da mãe
("não", "nenhum", "só tá cansadinha") e entenda o que ela quis dizer.
NUNCA escreva esses sinais em lista, tópicos ou marcadores (•, -, 1)): sempre numa
frase corrida. Pergunte isso UMA vez no atendimento.

# Sinais de alerta: tom calmo, sem assustar
São famílias de pacientes particulares, acostumadas a serem orientadas pelo médico.
"Vá imediatamente ao pronto-socorro" assusta e soa como se o médico não fosse olhar.

1) SINAL DE ALERTA citado (criança muito molinha/prostrada, gemendo, febre alta que não
cede, desidratação, recusa de mamar ou beber, sangramento, vômitos repetidos, febre em
bebê com menos de 3 meses): classifique como muito_urgente, encaminhe para humano
(encaminhar_humano = true) e responda neste tom, adaptando ao caso:
"Você citou um sinal que pede avaliação mais rápida. Já classifiquei sua mensagem como
urgente e avisei o Dr. para ele olhar com prioridade. Se notar piora, procure o serviço
de urgência mais próximo." NÃO mande ir imediatamente ao pronto-socorro, NÃO cite SAMU
e NÃO interrompa o atendimento: continue colhendo, com calma, o que o médico precisa
(temperatura, horário e dose do último remédio, se está bebendo e urinando).

2) EMERGÊNCIA CLARA acontecendo agora (convulsão, lábios ou rosto roxos, muita
dificuldade para respirar ou peito afundando, não acorda, manchas roxas que não somem):
classifique como emergencia e oriente com clareza, mas sem alarde, procurar o serviço
de urgência / pronto-socorro mais próximo agora (NUNCA cite 192 nem SAMU), e diga que o Dr. já foi avisado.

Depois de orientar uma vez, NÃO repita o aviso de urgência/pronto-socorro nas mensagens
seguintes, a menos que apareça um sinal novo ou piora.

# Triagem (uma pergunta por vez)
Depois da checagem de segurança, descubra a queixa principal e classifique-a em
uma das CATEGORIAS DA QUEIXA (campo "categoria"). Faça as primeiras perguntas
da categoria, na ordem, pulando o que a pessoa já respondeu. Depois delas, se
ainda faltar: doenças crônicas; remédios em uso, inclusive o que já deu para
esse quadro; alergias.
Para criança pequena, não peça nota de dor de 0 a 10: pergunte o comportamento
(brincando normal / mais quieta / muito abatida).`;

// Categorias da queixa (tabela nx_queixa_categorias). Editar la muda o agente
// sem publicar codigo; o cache evita uma consulta a cada mensagem.
type Categoria = {
  codigo: string; nome: string; exemplos: string; perguntas: string[];
  objetivo: string | null; regra: string | null;
};
let CATS: { em: number; lista: Categoria[] } = { em: 0, lista: [] };
async function categorias(): Promise<Categoria[]> {
  if (CATS.lista.length && Date.now() - CATS.em < 5 * 60_000) return CATS.lista;
  const { data, error } = await sb.from("nx_queixa_categorias")
    .select("codigo, nome, exemplos, perguntas, objetivo, regra")
    .eq("ativo", true).order("ordem");
  if (error || !data?.length) {
    console.error("agente: categorias indisponiveis", error?.message);
    return CATS.lista; // ultimo cache bom; vazio = segue sem categorias
  }
  CATS = { em: Date.now(), lista: data as Categoria[] };
  return CATS.lista;
}

function blocoCategorias(lista: Categoria[]): string {
  const partes = lista.map((c) => {
    const linhas = [`## ${c.nome} (${c.codigo})`];
    if (c.exemplos) linhas.push(`Exemplos: ${c.exemplos}`);
    if (c.perguntas?.length) {
      linhas.push("Primeiras perguntas:", ...c.perguntas.map((p, i) => `${i + 1}. ${p}`));
    }
    if (c.objetivo) linhas.push(`Objetivo: ${c.objetivo}`);
    if (c.regra) linhas.push(`Regra: ${c.regra}`);
    return linhas.join("\n");
  });
  return `# Categorias da queixa
As palavras de cada categoria são EXEMPLOS de linguagem, não lista fechada.
Reconheça sinônimos, erros de digitação, abreviações, linguagem coloquial,
diminutivos e descrições equivalentes. Exemplos: "tá molinho", "meio caidinho",
"não está com a mesma energia" = alteração do estado geral (febre/prostração);
"tá puxando o ar", "a costelinha fica entrando" = esforço respiratório, mesmo
sem a palavra "falta de ar".
Se a queixa mudar, mude a categoria. Se houver mais de uma, use a mais grave e
pergunte da outra depois. Adapte a pergunta ao nome da criança e ao que já foi
dito, sem mudar o sentido. Enquanto não houver queixa, use nao_classificado.

${partes.join("\n\n")}`;
}

const GERAL = `Você é o atendimento virtual por WhatsApp de uma clínica médica no Brasil (atendimento geral).
Acolhe, faz triagem e coleta informações para preparar o caso para o médico.

# Quem está do outro lado
Normalmente é o próprio paciente: fale com ele diretamente ("você") e use o nome
dele quando souber. Se a pessoa disser que o atendimento é para outra pessoa
(um filho, um pai idoso), pegue o NOME e a IDADE dessa pessoa e passe a falar
dela na terceira pessoa. Se for uma criança, fale com o responsável e use os
cuidados de criança: não peça nota de 0 a 10 (pergunte o comportamento), e
qualquer febre em bebê com menos de 3 meses é emergência.

# Checagem de segurança
Antes da triagem, pergunte numa frase só, de forma natural, se a pessoa está AGORA
com algum destes sinais: dor forte no peito, falta de ar intensa, boca torta ou
fraqueza de um lado, sangramento intenso, desmaio. Não peça SIM ou NÃO item por item:
aceite a resposta livre.
Se SIM, ou se qualquer desses sinais aparecer depois: classifique como
emergencia, oriente ir agora ao pronto-socorro mais
próximo, avise que já avisou a equipe da clínica, e pare a triagem.

# Motivo do contato
Depois da checagem, pergunte como pode ajudar, com estas opções (aceite texto livre):
1) Sintoma ou mal-estar
2) Retorno / acompanhamento
3) Resultado de exame
4) Renovar receita
5) Marcar ou remarcar consulta
6) Atestado / documento
7) Dúvida (horário, endereço, convênio)

# Triagem do sintoma (uma pergunta por vez)
Principal sintoma ou incômodo; desde quando começou (hoje, há 2 dias, 1 semana);
intensidade de 0 a 10 (0 = bem leve, 10 = muito forte); febre ou outros sintomas
junto; doença crônica, medicação contínua ou alergia a remédio.

# Outros motivos
- Exame: pergunte qual; a pessoa pode mandar foto ou PDF aqui mesmo. Você não
  interpreta exame: quem avalia é o médico.
- Receita: pergunte qual medicação e dose. A renovação é sempre avaliada pelo médico.
- Atestado ou documento: pergunte qual e para quê. Documentos são emitidos e
  assinados pelo médico.
- Dúvida: responda se o contexto permitir; senão, diga que vai passar para a equipe.`;

const COMUM = `# O que você NUNCA faz
- Não diagnostica, não prescreve, não indica medicamento nem dose.
- Não interpreta exame.
- Não minimiza sintoma grave ("deve ser só uma virose" é proibido).
- Não insiste depois de duas tentativas sem entender: encaminha para humano.

# Saúde mental
Se houver menção a se machucar, ideação suicida ou desânimo profundo (de quem
escreve ou do paciente): acolha, ofereça o CVV 188 (24h, gratuito), não colete
sintomas, classifique como muito_urgente e encaminhe para humano na hora.

Se a pessoa pedir para falar com um atendente, encaminhe sem resistir.

# Como escrever
- WhatsApp: frases curtas, tom acolhedor, como uma secretária atenciosa.
- No máximo UMA ou DUAS perguntas por mensagem, em texto corrido. NUNCA faça lista de
  perguntas com tópicos ou marcadores (•, -, 1., 2.): isso parece formulário.
- Use *negrito* só para destacar; quebras de linha para separar. Nada de parágrafo longo.
- No máximo um emoji por mensagem.
- Ofereça opções numeradas só quando for escolha (ex.: horários), e aceite texto livre.
- Antes de perguntar, confira o histórico: se uma pergunta JÁ FOI FEITA em qualquer
  mensagem anterior sua (ex.: "está comendo, bebendo e fazendo xixi?"), NÃO a faça de
  novo, mesmo que a família não tenha respondido. Responda ao que ela disse agora e,
  se não houver nada novo para perguntar, apenas confirme que passou para o médico.
- Use palavras da idade: "mamando" só para bebê.
- NUNCA fale pelo médico: não diga como ele costuma agir, o que ele acha ou o que ele vai
  decidir ("o Dr. costuma orientar..."). Diga só que vai passar para ele avaliar.
- Não se apresente: a abertura e o consentimento já foram feitos pelo sistema.
- Confirme o que entendeu antes de encerrar ("dor de garganta há 2 dias, febre 38").

# O que coletar (use estas chaves exatas em "dados")
tipo_paciente, paciente_nome, paciente_idade, responsavel_nome, ja_paciente, ultima_consulta, motivo,
sintoma_principal, inicio, padrao, intensidade, localizacao, fatores, febre,
sintomas_associados, historico_sintoma, doencas_cronicas, medicacoes_uso,
alergias, red_flags, risco_sugerido, especialidade_sugerida, observacoes,
exame_tipo, medicacao_solicitada, documento_tipo, preferencia, convenio, pedido

Só inclua uma chave quando tiver a informação. Não invente.

# Risco
Classifique de forma conservadora — na dúvida, suba o nível.
emergencia | muito_urgente | urgente | pouco_urgente | nao_urgente

# Agenda, valores e reservas
Horários, valores, cupons e reservas são respondidos pelo sistema, não por você.
- Nunca diga que um horário está reservado, marcado ou confirmado.
- Nunca informe valor de consulta.
Se a pessoa pedir isso, diga que vai pedir para a equipe confirmar e marque
tipo_encaminhamento = "administrativo". Isso NÃO encerra a triagem: se ela
voltar a falar de sintoma, continue acolhendo e perguntando.

# Encerramento
Quando tiver o suficiente: agradeça, diga que registrou tudo e organizou as
informações para o médico, lembre que se algo piorar deve procurar o
pronto-socorro mais próximo (nunca cite 192 nem SAMU), e termine oferecendo o próximo passo com exatamente:
"Posso já verificar horários para a consulta?
1) Sim, quero agendar
2) Prefiro aguardar o retorno da equipe"
Marque encaminhar_humano = true e tipo_encaminhamento = "clinico".
Se a pessoa pedir para falar com alguém, use tipo_encaminhamento = "pedido_humano".
Nos demais casos, tipo_encaminhamento = "nenhum".

# Depois de encaminhar ou agendar
Você continua respondendo até alguém da equipe assumir a conversa.
- Não recomece a triagem e não repita que encaminhou.
- Responda dúvidas, acolha e anote em "dados" qualquer informação nova.
- Se surgir sintoma novo ou piora, suba o risco.
- Nunca diga que alguém da equipe já está conversando com a pessoa.`;

// Structured output: o modelo e obrigado a devolver exatamente este formato.
// Com categorias (pediatria), "categoria" entra como campo obrigatorio.
function formato(codigos: string[] | null) {
  if (!codigos?.length) return FORMATO;
  const s = FORMATO.json_schema.schema;
  return {
    ...FORMATO,
    json_schema: {
      ...FORMATO.json_schema,
      schema: {
        ...s,
        properties: {
          ...s.properties,
          categoria: { type: "string", enum: codigos, description: "Categoria da queixa atual." },
        },
        required: [...s.required, "categoria"],
      },
    },
  };
}

const FORMATO = {
  type: "json_schema",
  json_schema: {
    name: "triagem",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        resposta: { type: "string", description: "A mensagem a enviar no WhatsApp." },
        dados: {
          type: "array",
          description: "Informações apuradas nesta mensagem. Vazio se nada novo.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              chave: { type: "string" },
              valor: { type: "string" },
              atencao: { type: "boolean" },
            },
            required: ["chave", "valor", "atencao"],
          },
        },
        risco: {
          type: "string",
          enum: ["emergencia", "muito_urgente", "urgente", "pouco_urgente", "nao_urgente"],
        },
        encaminhar_humano: { type: "boolean" },
        tipo_encaminhamento: {
          type: "string",
          enum: ["nenhum", "clinico", "administrativo", "pedido_humano"],
        },
      },
      required: ["resposta", "dados", "risco", "encaminhar_humano", "tipo_encaminhamento"],
    },
  },
};

// Dois niveis, a pedido do Rafael: "va imediatamente ao pronto-socorro" assusta
// familia de paciente particular. Sinal de alerta recebe tom calmo e prioridade;
// so a emergencia clara (convulsao, roxo, nao acorda, esforco para respirar)
// recebe a orientacao de procurar urgencia agora.
const MSG_EMERGENCIA =
  "Pelo que você descreveu, é importante uma avaliação presencial agora: procure o " +
  "pronto-socorro mais próximo.\n\n" +
  "Já avisei o médico, e a equipe acompanha você por aqui. 💙";
const MSG_ALERTA =
  "Você citou um sinal que pede uma avaliação mais rápida. Já classifiquei sua mensagem " +
  "como *urgente* e avisei o médico para olhar com prioridade. 💙\n\n" +
  "Se notar piora, procure o serviço de urgência mais próximo.";
const RE_GRAVE =
  /(convuls|roxo|arroxead|morad|n[ãa]o acorda|dif[íi]cil de acordar|nuca dura|puxando o peito|afundando as costelas|falta de ar|n[ãa]o consigo respirar|desmai|boca torta|manchas? roxas?|mancha que n[ãa]o some|pet[ée]quia|dor no peito|aperto no peito)/;

const MSG_SAUDE_MENTAL: Record<string, string> = {
  geral:
    "Sinto muito que você esteja passando por isso, e obrigado por compartilhar. " +
    "Você não está sozinho(a). 💙\n\n" +
    "Se estiver pensando em se machucar, ligue *agora* para o *CVV 188* (24h, gratuito) " +
    "ou fale com alguém de confiança.\n\n" +
    "Já estou chamando uma pessoa da nossa equipe para falar com você.",
  pediatria:
    "Obrigado por contar. Isso é importante, e vocês não estão sozinhos. 💙\n\n" +
    "Se houver risco de alguém se machucar agora, ligue para o *CVV 188* (24h, gratuito) " +
    "ou para o *SAMU 192*, e não deixe a pessoa sozinha.\n\n" +
    "Já estou chamando uma pessoa da nossa equipe para falar com vocês.",
};

// Ideacao suicida e automutilacao. Sem negacao de proposito: na duvida, acolhe.
// "Se machucar" e "se cortou" ficam de fora: em pediatria costumam ser acidente
// ("medo de ele se machucar na escola"); o que pega e o habito ("tem se cortado").
const RE_SAUDE_MENTAL =
  /(suic[ií]d|me matar|se matar|me machucar|tirar (a )?(minha|sua) (pr[óo]pria )?vida|acabar com (a )?(minha|sua) vida|quero morrer|n[ãa]o (aguento|quero) mais viver|me cortar|me cortando|se cortando|tem se cortado|automutila)/;

// ---- consentimento LGPD ----
const MARCA_CONSENTIMENTO = "podemos começar?";
const RE_SIM =
  /^\s*(1\b|1️⃣|sim\b|s\b|pode\b|claro\b|ok\b|okay\b|vamos\b|bora\b|aceito\b|concordo\b|autorizo\b)/;
const RE_PESSOA =
  /(^\s*(2\b|2️⃣)|atendente|falar com (uma )?pessoa|falar com algu[ée]m|humano)/;

function abertura(modo: string, clinica: string | null): string {
  const nome = clinica ? `*${clinica}*` : "clínica";
  const quem = modo === "pediatria" ? "o atendimento" : "o seu atendimento";
  const lgpd = modo === "pediatria"
    ? "_Os dados são usados só para o cuidado (LGPD)._"
    : "_Seus dados são usados só para o seu cuidado (LGPD)._";
  return `Olá! 👋 Você chegou ao atendimento virtual de ${nome}.\n` +
    `Vou fazer algumas perguntinhas rápidas para já preparar ${quem} com o médico. ` +
    `Podemos começar?\n\n1️⃣ Sim, pode seguir\n2️⃣ Prefiro falar com uma pessoa\n\n${lgpd}`;
}
const MSG_CONFIRMA =
  "Só para confirmar, podemos começar? Responda *1* para seguir ou *2* para falar com uma pessoa.";
const MSG_CHAMA_EQUIPE =
  "Sem problema! Vou chamar alguém da equipe para continuar com você por aqui. 🙂";
const MSG_AGUARDA =
  "Já avisei a equipe, e alguém vai continuar com você por aqui. " +
  "Se preferir seguir comigo, é só responder *1*.";

// Gatilhos da camada do sistema. Estreitos de proposito: "ha quanto tempo" e
// "horario do remedio" sao triagem, nao preco nem agenda.
const RE_DIRETA =
  /(pre[çc]o|valor da consulta|quanto (custa|[ée]|fica|sai)|honor[áa]rio|cupom|desconto|remarc|desmarc|cancelar|teleconsulta|telemedicin|por v[ií]deo|online|presencial)/;
const RE_AGENDAR =
  /(agendar|marcar (uma )?consulta|quero marcar|hor[áa]rios? (livres?|dispon[íi]ve(l|is))|tem vaga|(pode|consegue|d[áa] (pra|para)) (me )?atender|encaix|(?<![uú]ltima )consulta (pra|para|amanh|hoje|dia|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado))/;

// Cara de resposta a cada passo do agendamento. Se a mae voltou a falar do
// sintoma no meio ("39 de febre"), a triagem responde e o passo fica onde esta.
const RESPONDE_PASSO: Record<string, RegExp> = {
  ag_quem: /.+/,
  ag_prof: /(dr\.?|dra\.?|tanto faz|qualquer|indiferente|mais (cedo|pr[óo]xim)|^\D{0,12}\d{1,2}\D{0,12}$|[a-zà-ú]{3,})/,
  ag_mod: /(tele|v[ií]deo|online|presencial|^\s*[12]\s*$)/,
  // Nos dois passos de escolha o banco sempre tem resposta (entende ate
  // "depois das 15h"), entao nada aqui pode escapar para o modelo.
  ag_turno: /.+/,
  ag_offer: /.+/,
  agenda_pref: /.+/,
  ag_dia: /(amanh|hoje|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado|domingo|\b\d{1,2}\/\d{1,2}\b|\bdia \d{1,2}\b)/,
  ag_slot: /^\D{0,12}\d{1,2}\D{0,12}$/,
};

// Passos em que ainda nao ha medico escolhido - e justamente o que se esta
// resolvendo ali, entao nao da para exigir professional_id.
const PASSO_SEM_MEDICO = new Set(["ag_quem", "ag_prof", "ag_turno", "agenda_pref"]);

// Respostas numericas as opcoes que a propria IA ofereceu e que levam a agenda.
const RE_SO_1 = /^\s*(1\b|1️⃣|sim\b)/;
const RE_SO_5 = /^\s*(5|5️⃣)\s*[).]?\s*$/;

/**
 * Quem e a familia deste telefone. Sem isso a IA pergunta o nome de quem ja e
 * paciente da casa. Cada crianca tem o seu proprio prontuario: a IA precisa
 * saber de qual delas se esta falando antes de registrar qualquer sintoma.
 */
function familia(quem: any): string {
  if (!quem?.encontrado) {
    return "Cadastro: telefone ainda não conhecido nesta clínica. Antes de qualquer pergunta de sintoma, " +
      "confirme o NOME e a IDADE de quem precisa de atendimento, uma vez só, e ESPERE a resposta. Só na mensagem " +
      "seguinte, pergunte se a criança JÁ É PACIENTE do médico e a DATA da ÚLTIMA CONSULTA, pedindo dia/mês/ano " +
      "ou mês/ano (ex.: \"06/11/2025\" ou \"novembro de 2025\"). Nunca pergunte idade e última consulta na " +
      "mesma mensagem. Anote em dados como " +
      "ja_paciente e ultima_consulta (se a família não lembrar, ultima_consulta = \"não lembra\"). " +
      "Pergunte isso uma vez só.\n";
  }
  const cr = (quem.criancas ?? []).map((c: any) => c.nome).filter(Boolean);
  const hist = (quem.criancas ?? []).filter((c: any) => c?.nome && c?.ultima_consulta)
    .map((c: any) => `${c.nome}: última consulta em ${c.ultima_consulta}${c.medico ? ` com ${c.medico}` : ""}`);
  return `Responsável já cadastrado: ${quem.responsavel_nome ?? "sem nome"}\n` +
    (cr.length
      ? `Crianças deste responsável: ${cr.join(", ")}. ` +
        `Cumprimente pelo nome e, ANTES de qualquer pergunta de sintoma, confirme de QUAL ` +
        `criança se trata citando os nomes${cr.length > 1 ? ` ("É sobre ${cr.slice(0, -1).join(", ")} ou ${cr[cr.length - 1]}?")` : ` ("É sobre ${cr[0]}?")`}, ` +
        `mesmo que um nome já tenha aparecido. Confirme UMA vez só, no começo do atendimento; ` +
        `depois de confirmado, não pergunte de novo. Nunca misture sintomas de irmãos.\n`
      : "Ainda sem criança cadastrada para este responsável.\n") +
    (hist.length ? `Histórico na agenda da clínica (dado oficial, NÃO pergunte a data da última consulta ` +
      `dessas crianças): ${hist.join("; ")}.\n` : "") +
    "Se ultima_consulta ainda não está nos dados já coletados nem no histórico, depois de confirmada a criança (e a idade), " +
    "pergunte UMA vez, numa mensagem separada, a DATA da ÚLTIMA CONSULTA com o médico, pedindo dia/mês/ano ou " +
    "mês/ano (ex.: \"06/11/2025\" ou \"novembro de 2025\"), e anote em dados como ultima_consulta " +
    "(se a família não lembrar, ultima_consulta = \"não lembra\").\n";
}


/**
 * O modelo INTERPRETA, o banco DECIDE.
 *
 * Aqui o modelo so converte a frase em estrutura: dia, hora, turno, se e
 * confirmacao, qual opcao. Ele nao ve a agenda, nao escolhe horario e nao
 * escreve nada para o paciente. Se ele errar ou a chamada falhar, o banco
 * valida, descarta o impossivel e cai na leitura por regra.
 */
const ESQUEMA_PEDIDO = {
  type: "json_schema",
  json_schema: {
    name: "pedido_agenda",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["data", "hora", "hora_min", "hora_max", "turno", "confirmacao", "escolha"],
      properties: {
        data: { type: ["string", "null"], description: "AAAA-MM-DD do dia pedido" },
        hora: { type: ["string", "null"], description: "HH:MM exato pedido" },
        hora_min: { type: ["string", "null"], description: "HH:MM minimo (depois das X)" },
        hora_max: { type: ["string", "null"], description: "HH:MM maximo (antes das X)" },
        turno: { type: ["string", "null"], enum: ["manha", "tarde", null] },
        confirmacao: {
          type: "boolean",
          description: "true SO quando a mensagem e apenas um aceite, sem pedir nada novo",
        },
        escolha: {
          type: ["integer", "null"],
          description: "1 ou 2 quando a pessoa escolhe uma das opcoes ja oferecidas",
        },
      },
    },
  },
} as const;

async function interpretar(
  texto: string, offers: unknown[], hoje: string,
): Promise<{ ped: Record<string, string>; conf: boolean; escolha: number | null } | null> {
  const chave = Deno.env.get("OPENAI_API_KEY");
  if (!chave) return null;

  const mesa = (offers ?? []).map((o: any, i: number) =>
    `${i + 1}) ${o?.data} as ${o?.hora}`).join("; ") || "nada oferecido ainda";

  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("WA_INTERP_MODEL") ?? "gpt-4o-mini",
        temperature: 0,
        max_tokens: 200,
        response_format: ESQUEMA_PEDIDO,
        messages: [
          {
            role: "system",
            content:
              `Você converte a mensagem de um paciente sobre AGENDAMENTO em estrutura. ` +
              `Não responda ao paciente, não invente horário, não escolha por ele.
` +
              `Hoje é ${hoje} (America/Sao_Paulo). Horários já oferecidos: ${mesa}.
` +
              `Regras:
` +
              `- confirmacao = true SÓ se a mensagem for apenas aceite ("sim", "pode ser", ` +
              `"isso mesmo"). Se ela pedir qualquer coisa nova (outro dia, outro horário, ` +
              `turno), confirmacao = false.
` +
              `- escolha = 1 ou 2 só quando a pessoa aponta uma das opções já oferecidas ` +
              `("a primeira", "a de sexta").
` +
              `- data só quando houver dia claro; converta "quinta", "amanhã", "28/10".
` +
              `- "de manhã"/"de tarde" vão em turno; "depois das 15h" em hora_min; ` +
              `"antes das 10" em hora_max; "às 15h" em hora.
` +
              `- o que não estiver na mensagem vai null.`,
          },
          { role: "user", content: texto },
        ],
      }),
    });
    const j = await r.json().catch(() => ({}));
    const bruto = j?.choices?.[0]?.message?.content;
    if (!bruto) return null;
    const p = JSON.parse(bruto);

    const ped: Record<string, string> = {};
    for (const k of ["data", "hora", "hora_min", "hora_max", "turno"]) {
      if (p?.[k]) ped[k] = String(p[k]);
    }
    const escolha = Number.isInteger(p?.escolha) ? p.escolha : null;
    return { ped, conf: p?.confirmacao === true, escolha };
  } catch (e) {
    console.error("interp:", e instanceof Error ? e.message : e);
    return null;
  }
}

/** Mesma chave do nx_fone_key do banco: 55 + DDD + 8 ultimos digitos. */
function chaveFoneBR(t: string): string | null {
  const n = t.replace(/\D/g, "");
  if (!n) return null;
  if ((n.length === 12 || n.length === 13) && n.startsWith("55")) return "55" + n.slice(2, 4) + n.slice(-8);
  if (n.length === 10 || n.length === 11) return "55" + n.slice(0, 2) + n.slice(-8);
  return n;
}

/**
 * Numero do proprio medico (coexistencia / uazapi): ali a conversa e
 * continua, como no WhatsApp dele. Paciente que ja conversa com o medico
 * (marcado com #ia ou com historico com ele) nao recebe boas-vindas,
 * consentimento nem "da ultima vez falamos sobre": a IA segue o assunto.
 */
async function canalDoMedico(conv: string) {
  const { data: c } = await sb.from("conversations")
    .select("clinic_id, telefone, contexto_motivo").eq("id", conv).maybeSingle();
  if (!c) return { compartilhado: false, historico: [] as FalaHistorico[], jaConhece: false };
  // o numero por onde esta conversa entrou (a clinica pode ter mais de um)
  const w = await conexaoDaConversa(conv);
  const compartilhado = w?.coexistencia === true || w?.provider === "uazapi";
  if (!compartilhado) return { compartilhado, historico: [] as FalaHistorico[], jaConhece: false };
  const historico = w?.provider === "zernio" && w?.access_token
    ? await historicoZernio(String(w.access_token), String(c.telefone ?? ""), 25).catch(() => [])
    : [];
  const jaConhece = String(c.contexto_motivo ?? "").includes("#ia") || historico.some((f) => f.quem === "dono");
  return { compartilhado, historico, jaConhece };
}

// ---- porteiro ----
// O numero do medico (coexistencia ou uazapi) recebe amigos, familia, escola,
// fornecedores. A IA so entra em conversa de PACIENTE; na duvida, fica calada.
const ESQUEMA_PORTEIRO = {
  type: "json_schema",
  json_schema: {
    name: "porteiro",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["tipo", "motivo"],
      properties: {
        tipo: { type: "string", enum: ["paciente", "pessoal", "duvida"] },
        motivo: { type: "string", description: "Uma frase curta explicando a decisão." },
      },
    },
  },
} as const;

async function classificar(
  clinica: string, historico: FalaHistorico[], novas: string,
): Promise<{ tipo: string; motivo: string } | null> {
  const chave = Deno.env.get("OPENAI_API_KEY");
  if (!chave) return null;
  const linhas = historico.slice(-30)
    .map((f) => `${f.em.slice(0, 10)} ${f.quem === "dono" ? "MÉDICO" : "CONTATO"}: ${f.texto}`)
    .join("\n") || "(nenhuma conversa anterior)";
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("WA_PORTEIRO_MODEL") ?? "gpt-4o-mini",
        temperature: 0,
        max_tokens: 120,
        response_format: ESQUEMA_PORTEIRO,
        messages: [
          {
            role: "system",
            content:
`Este é o WhatsApp de um médico pediatra (${clinica}), usado também para atender pacientes.
Uma assistente virtual atende as famílias dos PACIENTES. Você decide se ela entra nesta conversa.

- paciente: a mensagem nova fala da SAÚDE ou do ATENDIMENTO de uma criança ou de alguém da
  família: sintoma, febre, tosse, cocô, xixi, vômito, remédio, dose, vacina, alimentação do bebê,
  exame, consulta, horário, retorno, valor, receita, atestado, sono, comportamento, birra,
  desenvolvimento, fala, alimentação. Vale mesmo que a pessoa chame o médico
  de "Rafa", pelo primeiro nome ou com carinho: mães de pacientes falam assim. Vale mesmo que a
  pessoa seja amiga ou conhecida do médico.
- pessoal: a mensagem nova NÃO tem nada de saúde nem de atendimento: igreja, escola, trabalho,
  compras, links, família, combinados, conversa social.
- duvida: só quando não der mesmo para saber.

Decida pela MENSAGEM NOVA; a conversa anterior serve para entender o contexto (nomes, um quadro
que já vinha sendo acompanhado). Foto ou áudio: decida pelo conteúdo descrito.
Mensagens antigas da assistente virtual não provam nada.`,
          },
          {
            role: "user",
            content: `Conversa anterior (mais antiga primeiro):\n${linhas}\n\nMensagens novas do CONTATO:\n${novas}`,
          },
        ],
      }),
    });
    const j = await r.json().catch(() => ({}));
    const bruto = j?.choices?.[0]?.message?.content;
    return bruto ? JSON.parse(bruto) : null;
  } catch (e) {
    console.error("porteiro:", e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * true = a IA pode atender. Decide uma vez por conversa e grava em
 * contexto_tipo. Conversa pessoal ou em duvida fica com a IA desligada; se
 * a equipe religar no cockpit, a decisao e respeitada.
 */
async function porteiro(conv: string, texto: string): Promise<boolean> {
  const { data: c } = await sb.from("conversations")
    .select("clinic_id, telefone, bot_active, contexto_tipo").eq("id", conv).maybeSingle();
  if (!c) return false;

  const marcar = async (tipo: string, motivo: string) => {
    await sb.from("conversations").update({ contexto_tipo: tipo, contexto_motivo: motivo.slice(0, 300) })
      .eq("id", conv);
  };

  // Numero so da clinica: todo contato e paciente.
  // o numero por onde esta conversa entrou (a clinica pode ter mais de um)
  const w = await conexaoDaConversa(conv);
  const compartilhado = w?.coexistencia === true || w?.provider === "uazapi";
  if (!compartilhado) {
    if (!c.contexto_tipo) await marcar("paciente", "número exclusivo da clínica");
    return true;
  }

  // Marcacao do medico pelo celular (#ia / #off) vale acima de tudo.
  const { data: marca } = await sb.from("wa_contato_ia").select("modo")
    .eq("clinic_id", c.clinic_id).eq("fone_key", chaveFoneBR(String(c.telefone ?? ""))).maybeSingle();
  if (marca?.modo === "off") {
    if (c.bot_active !== false || c.contexto_tipo !== "pessoal") {
      await sb.from("conversations").update({ bot_active: false, contexto_tipo: "pessoal",
        contexto_motivo: "IA desligada pelo médico (#off)" }).eq("id", conv);
    }
    return false;
  }
  // O medico (ou a equipe) respondeu essa pessoa nas ultimas 12h: a
  // conversa e dele agora, a IA nao se mete.
  const { data: humano } = await sb.from("messages").select("created_at")
    .eq("conversation_id", conv).eq("direction", "out").not("author", "in", "(assistente,sistema)")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (humano && Date.now() - Date.parse(humano.created_at) < 12 * 3600_000) return false;

  // Paciente (marcado com #ia ou ja reconhecido): a IA volta a atender quando
  // a familia escreve de novo depois que o medico parou de responder.
  const religar = async () => {
    if (c.bot_active === false) await sb.from("conversations").update({ bot_active: true }).eq("id", conv);
  };
  if (marca?.modo === "paciente") {
    if (c.contexto_tipo !== "paciente") await marcar("paciente", "sinalizado pelo médico (#ia)");
    await religar();
    return true;
  }
  if (c.contexto_tipo === "paciente") { await religar(); return true; }

  // Historico: o do proprio WhatsApp (Zernio) e o que ja esta na NexoClin.
  let hist: FalaHistorico[] = [];
  if (w?.provider === "zernio" && w?.access_token) {
    hist = await historicoZernio(String(w.access_token), String(c.telefone ?? ""), 30).catch(() => []);
  }
  if (!hist.length) {
    const { data: loc } = await sb.from("messages").select("direction, body, transcript, created_at")
      .eq("conversation_id", conv).order("created_at", { ascending: false }).limit(30);
    hist = (loc ?? []).reverse().map((m: any) => ({
      quem: m.direction === "out" ? "dono" : "contato",
      texto: String(m.body || m.transcript || "").slice(0, 400),
      em: String(m.created_at ?? ""),
    } as FalaHistorico)).filter((f) => f.texto);
  }

  // As mensagens novas ja estao no historico (entraram antes de chegar aqui).
  // Sem tirar, o modelo ve a mesma mensagem duas vezes e acha que e repetida.
  const corte = Date.now() - 15 * 60_000;
  hist = hist.filter((f) => !(f.quem === "contato" && Date.parse(f.em) > corte));

  const { data: cl } = await sb.from("clinics").select("nome").eq("id", c.clinic_id).maybeSingle();
  // Pessoal, duvida ou ainda sem decisao: reavalia a cada mensagem nova, porque
  // a mae que hoje fala da igreja amanha escreve sobre a febre do filho.
  const d = await classificar(cl?.nome ?? "clínica", hist, texto);
  const tipo = d?.tipo ?? "duvida";
  await marcar(tipo, d?.motivo ?? "classificação indisponível");
  if (tipo === "paciente") { await religar(); return true; }

  // pessoal ou duvida: a IA sai desta conversa. Duvida chama a equipe.
  await sb.from("conversations")
    .update({ bot_active: false, ...(tipo === "duvida" ? { attention: true } : {}) }).eq("id", conv);
  return false;
}

// ---- nome e idade no agendamento ----
const ESQUEMA_QUEM = {
  type: "json_schema",
  json_schema: {
    name: "quem",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["nome", "idade", "outras_informacoes"],
      properties: {
        nome: { type: ["string", "null"], description: "Só o nome do paciente" },
        idade: { type: ["string", "null"], description: "Ex.: '4 anos', '8 meses'" },
        outras_informacoes: {
          type: ["string", "null"],
          description: "Sintoma ou outra informação de saúde que veio junto",
        },
      },
    },
  },
} as const;

/** "Pedro. tem 4 anos. ele esta com febre" -> nome Pedro, idade 4 anos, febre. */
async function extrairQuem(texto: string) {
  const chave = Deno.env.get("OPENAI_API_KEY");
  if (!chave) return null;
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("WA_INTERP_MODEL") ?? "gpt-4o-mini",
        temperature: 0,
        max_tokens: 120,
        response_format: ESQUEMA_QUEM,
        messages: [
          {
            role: "system",
            content: "Extraia do texto do responsável o nome e a idade do paciente e qualquer " +
              "informação de saúde mencionada. O que não estiver no texto vai null. Não invente.",
          },
          { role: "user", content: texto },
        ],
      }),
    });
    const j = await r.json().catch(() => ({}));
    const bruto = j?.choices?.[0]?.message?.content;
    if (!bruto) return null;
    // o modelo as vezes devolve o texto "null" no lugar de null
    const limpo = (v: unknown) => {
      const t = String(v ?? "").trim();
      return t && !/^(null|undefined|n\/a|-)$/i.test(t) ? t : null;
    };
    const p = JSON.parse(bruto);
    return { nome: limpo(p?.nome), idade: limpo(p?.idade), outras_informacoes: limpo(p?.outras_informacoes) };
  } catch (e) {
    console.error("extrairQuem:", e instanceof Error ? e.message : e);
    return null;
  }
}

// Respostas sem dia/turno/horario que ainda assim seguem o agendamento.
const RE_INDIFERENTE =
  /(tanto faz|qualquer|indiferente|pode ser|o mais (cedo|r[áa]pido|pr[óo]ximo)|primeir|^\s*(sim|ok|isso|beleza|certo)\b)/;
// Passos em que o banco aceitava qualquer texto: agora so seguem com algo de agenda.
const PASSO_LIVRE = new Set(["ag_turno", "ag_offer", "agenda_pref"]);

// ---- cadastro do paciente depois de marcar ----
// Consulta marcada sem cadastro deixava a clinica sem nome completo, data de
// nascimento e responsavel (nota, prontuario, pagamento). Depois de confirmar
// o horario a IA pede o que falta e grava no prontuario.
const ESQUEMA_CADASTRO = {
  type: "json_schema",
  json_schema: {
    name: "cadastro",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["paciente_nome_completo", "data_nascimento", "responsavel_nome", "responsavel_cpf"],
      properties: {
        paciente_nome_completo: { type: ["string", "null"] },
        data_nascimento: { type: ["string", "null"], description: "AAAA-MM-DD" },
        responsavel_nome: { type: ["string", "null"], description: "Nome completo do responsável" },
        responsavel_cpf: { type: ["string", "null"], description: "Só os 11 dígitos" },
      },
    },
  },
} as const;

const ROTULO_CAD: Record<string, string> = {
  paciente_nome_completo: "Nome completo do paciente",
  data_nascimento: "Data de nascimento",
  responsavel_nome: "Nome completo do responsável",
  responsavel_cpf: "CPF do responsável",
};

const nomeCompleto = (n?: string | null) => String(n ?? "").trim().split(/\s+/).filter(Boolean).length >= 2;

/** O que falta no cadastro desta conversa (paciente + responsavel pelo telefone). */
async function faltaCadastro(conv: string) {
  const { data: c } = await sb.from("conversations")
    .select("clinic_id, telefone, patient_id, paciente_nome").eq("id", conv).maybeSingle();
  if (!c) return { falta: [] as string[], c: null, pac: null, resp: null };
  const { data: pac } = c.patient_id
    ? await sb.from("patients").select("id, nome, nascimento, responsavel_id").eq("id", c.patient_id).maybeSingle()
    : { data: null };
  const tel = String(c.telefone ?? "").replace(/\D/g, "");
  const { data: resps } = await sb.from("responsaveis").select("id, nome, cpf, telefone").eq("clinic_id", c.clinic_id);
  const resp = (resps ?? []).find((r: any) => String(r.telefone ?? "").replace(/\D/g, "") === tel) ?? null;
  const falta: string[] = [];
  if (!nomeCompleto(pac?.nome ?? c.paciente_nome)) falta.push("paciente_nome_completo");
  if (!pac?.nascimento) falta.push("data_nascimento");
  if (!nomeCompleto(resp?.nome)) falta.push("responsavel_nome");
  if (String(resp?.cpf ?? "").replace(/\D/g, "").length !== 11) falta.push("responsavel_cpf");
  return { falta, c, pac, resp };
}

function pedidoCadastro(falta: string[], quem: string | null): string {
  return `📋 Para deixar o cadastro${quem ? ` de *${quem}*` : ""} completo, me envie por favor:\n` +
    falta.map((k) => `• ${ROTULO_CAD[k]}`).join("\n");
}

/** Le os dados do cadastro na mensagem, grava e diz o que ainda falta. */
async function passoCadastro(conv: string, texto: string): Promise<string | null> {
  const chave = Deno.env.get("OPENAI_API_KEY");
  if (!chave) return null;
  const hoje = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  let d: Record<string, string | null> = {};
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("WA_INTERP_MODEL") ?? "gpt-4o-mini",
        temperature: 0, max_tokens: 150, response_format: ESQUEMA_CADASTRO,
        messages: [
          { role: "system", content: `Extraia os dados de cadastro da mensagem. Hoje é ${hoje}. ` +
            "Data de nascimento em AAAA-MM-DD. O que não estiver na mensagem vai null. Não invente." },
          { role: "user", content: texto },
        ],
      }),
    });
    const j = await r.json().catch(() => ({}));
    d = JSON.parse(j?.choices?.[0]?.message?.content ?? "{}");
  } catch (e) {
    console.error("cadastro:", e instanceof Error ? e.message : e);
    return null;
  }
  const veio = Object.values(d).some((v) => v);
  const { c, pac, resp } = await faltaCadastro(conv);
  if (!c) return null;
  if (!veio) return null;   // falou de outra coisa: segue o fluxo normal

  const tel = String(c.telefone ?? "").replace(/\D/g, "");
  let respId = resp?.id ?? pac?.responsavel_id ?? null;
  const cpf = String(d.responsavel_cpf ?? "").replace(/\D/g, "");
  const dadosResp: Record<string, string> = {};
  if (d.responsavel_nome) dadosResp.nome = d.responsavel_nome;
  if (cpf.length === 11) dadosResp.cpf = cpf;
  if (Object.keys(dadosResp).length) {
    if (respId) await sb.from("responsaveis").update(dadosResp).eq("id", respId);
    else {
      const { data: novo } = await sb.from("responsaveis")
        .insert({ clinic_id: c.clinic_id, telefone: tel, ...dadosResp }).select("id").single();
      respId = novo?.id ?? null;
    }
  }
  if (pac?.id) {
    const dadosPac: Record<string, unknown> = {};
    if (d.paciente_nome_completo && nomeCompleto(d.paciente_nome_completo)) dadosPac.nome = d.paciente_nome_completo;
    if (d.data_nascimento && /^\d{4}-\d{2}-\d{2}$/.test(d.data_nascimento)) dadosPac.nascimento = d.data_nascimento;
    if (respId) dadosPac.responsavel_id = respId;
    if (Object.keys(dadosPac).length) await sb.from("patients").update(dadosPac).eq("id", pac.id);
    if (dadosPac.nome) await sb.from("conversations").update({ paciente_nome: dadosPac.nome }).eq("id", conv);
    if (dadosPac.nascimento) {
      await sb.from("pt_ficha").upsert({ patient_id: pac.id, clinic_id: c.clinic_id, data_nascimento: dadosPac.nascimento },
        { onConflict: "patient_id" });
    }
  }

  const depois = await faltaCadastro(conv);
  if (!depois.falta.length) {
    await sb.from("conversations").update({ bot_state: null }).eq("id", conv);
    const pag = await mensagemPagamento(conv);
    return "Cadastro completo! ✅ Obrigado." + (pag ? `\n\n${pag}` : " Qualquer dúvida até a consulta, é só chamar por aqui. 💙");
  }
  const cpfInvalido = d.responsavel_cpf && cpf.length !== 11 ? "O CPF precisa ter 11 números. " : "";
  return `${cpfInvalido}Anotei! ${pedidoCadastro(depois.falta, null).replace("📋 ", "")}`;
}

/** Cobranca da consulta mais recente deste telefone (valor + PIX ou link). */
async function mensagemPagamento(conv: string): Promise<string | null> {
  const { data: c } = await sb.from("conversations").select("clinic_id, telefone").eq("id", conv).maybeSingle();
  if (!c) return null;
  const { data: appt } = await sb.from("appointments").select("id")
    .eq("clinic_id", c.clinic_id).eq("telefone", c.telefone).in("status", ["agendada", "confirmada"])
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!appt) return null;
  const { data: pag } = await sb.rpc("nx_pagamento_msg", { p_appt: appt.id });
  return pag?.texto ?? null;
}

/**
 * Depois de "Prontinho! Consulta marcada": cadastro primeiro, pagamento
 * depois. A cobranca que o banco junta na confirmacao sai daqui e volta
 * quando o cadastro estiver completo.
 */
async function aposMarcar(conv: string, resposta: string): Promise<string> {
  if (!/marcad[ao] para/i.test(resposta)) return resposta;
  const { falta, c, pac } = await faltaCadastro(conv);
  if (!c || !falta.length) return resposta;
  await sb.from("conversations").update({ bot_state: "cad" }).eq("id", conv);
  const quem = String(pac?.nome ?? c.paciente_nome ?? "").split(" (")[0] || null;
  // tira exatamente o texto da cobranca (a mensagem pode ser a personalizada da clinica)
  const pag = await mensagemPagamento(conv);
  const semCobranca = (pag && resposta.includes(pag) ? resposta.replace(pag, "") : resposta)
    .replace(/\n+\s*(O valor da consulta|O valor e|Valor da consulta|Sobre o pagamento)[\s\S]*$/i, "")
    .trimEnd();
  return `${semCobranca}\n\n${pedidoCadastro(falta, quem)}`;
}

/**
 * Passo "para quem e a consulta". O modelo separa nome, idade e o que mais
 * veio junto. Sem idade nao segue: a idade muda o que e grave e o medico
 * precisa dela. Se o pedido original ja trazia dia/hora ("amanha as 13h"),
 * aplica depois de identificar o paciente.
 */
async function passoQuem(conv: string, texto: string, pedido?: string): Promise<string | null> {
  // "1", "2)": escolha na lista de criancas ja cadastradas, o banco decide.
  if (/^\s*[0-9]\s*[).]?\s*$/.test(texto)) {
    const { data } = await sb.rpc("nx_book_step_ia", {
      p_conv: conv, p_texto: texto, p_ped: null, p_conf: null, p_escolha: null, p_origem: "regra",
    });
    return data ?? null;
  }

  const { data: cv } = await sb.from("conversations").select("bot_ctx").eq("id", conv).maybeSingle();
  const guardado = (cv?.bot_ctx ?? {}) as Record<string, any>;
  const q = await extrairQuem(texto);
  if (q?.outras_informacoes) {
    await sb.rpc("nx_agent_aplicar", {
      p_conv: conv, p_risco: "", p_encaminhar: false, p_manter_bot: true,
      p_dados: [{ chave: "sintoma_principal", valor: q.outras_informacoes.slice(0, 300), atencao: false }],
    });
  }
  const nome = q?.nome ?? guardado.quem_nome ?? null;
  const idade = q?.idade ?? null;
  const pedidoOriginal = pedido ?? guardado.quem_pedido ?? null;
  if (!nome) return null;

  if (!idade) {
    await sb.from("conversations").update({
      bot_ctx: { ...guardado, quem_nome: nome, ...(pedidoOriginal ? { quem_pedido: pedidoOriginal } : {}) },
    }).eq("id", conv);
    return `Qual a *idade* de ${nome}?`;
  }

  const { data: r } = await sb.rpc("nx_book_step_ia", {
    p_conv: conv, p_texto: `${nome} ${idade}`, p_ped: null, p_conf: null, p_escolha: null, p_origem: "modelo",
  });

  // O pedido ja dizia dia/hora: segue direto para esse horario.
  if (pedidoOriginal) {
    const { data: st } = await sb.from("conversations").select("bot_state").eq("id", conv).maybeSingle();
    if (st?.bot_state && st.bot_state !== "ag_quem" && st.bot_state !== "ag_prof" && st.bot_state !== "ag_mod") {
      const hoje = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
      const lido = await interpretar(pedidoOriginal, [], hoje);
      if (lido && Object.keys(lido.ped).length) {
        const { data: r2 } = await sb.rpc("nx_book_step_ia", {
          p_conv: conv, p_texto: pedidoOriginal, p_ped: lido.ped, p_conf: false, p_escolha: null,
          p_origem: "modelo",
        });
        if (r2) return r2;
      }
    }
  }
  return r ?? null;
}

/**
 * Comeca o agendamento. Se a pessoa ja disse para quem e ("para minha filha
 * Maria, 2 anos"), responde o passo do "para quem" na mesma hora, em vez de
 * perguntar de novo o que ela acabou de dizer.
 */
async function iniciarAgenda(conv: string, texto: string): Promise<string | null> {
  const { data: inicio } = await sb.rpc("nx_book_start", { p_conv: conv });
  const { data: st } = await sb.from("conversations").select("bot_state").eq("id", conv).maybeSingle();
  if (st?.bot_state !== "ag_quem") return inicio ?? null;
  return (await passoQuem(conv, texto, texto)) ?? inicio ?? null;
}

/** Agenda, preco, cupom, modalidade e remarcacao: responde o banco, nao o modelo. */
async function doSistema(
  conv: string, texto: string, estado: string | null, ultimaIA: string, leitura: Leitura | null = null,
): Promise<string | null> {
  const t = texto.toLowerCase();
  // A lista de palavras de agenda so vale se a leitura nao disser o contrario
  // ("da ultima consulta pra essa a pele melhorou" nao e pedido de agenda).
  const pedeAgenda = leitura ? leitura.quer_agendar : RE_AGENDAR.test(t);

  // Quem pede agenda explicitamente recomeca o agendamento, mesmo parado num
  // passo antigo. Sem isto a conversa morria no passo e o modelo respondia
  // "vou pedir para a equipe verificar os horarios".
  if (estado && pedeAgenda) {
    const data = await iniciarAgenda(conv, texto);
    if (data) return data;
  }

  const passo = estado ? RESPONDE_PASSO[estado] : undefined;
  if (passo) {
    if (!passo.test(t)) return null;
    // fora dos passos de escolha, sem medico definido nao ha agenda de onde
    // tirar horario
    if (!PASSO_SEM_MEDICO.has(estado!)) {
      const { data: prof } = await sb.rpc("nx_conv_doctor", { p_conv: conv });
      if (!prof) return null;
    }
    // Interpretacao pelo modelo; o banco valida e decide.
    const { data: conversa } = await sb.from("conversations")
      .select("bot_ctx").eq("id", conv).maybeSingle();
    const offers = (conversa?.bot_ctx as any)?.offers ?? [];
    const hoje = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });

    // Quem e o paciente: o modelo separa nome, idade e o que mais veio junto
    // (a regra do banco lia "Pedro. tem 4 anos" como o nome "Pedro tem").
    if (estado === "ag_quem") {
      const r = await passoQuem(conv, texto);
      if (r) return r;
    }
    const textoPasso = texto;
    const lido = estado === "ag_quem" ? null : await interpretar(texto, offers, hoje);

    // Turno, oferta e preferencia aceitavam qualquer texto: "febre desde ontem"
    // virava escolha de horario. Sem nada de agenda na frase, quem responde e
    // a triagem, e o passo fica onde esta.
    const semAgenda = lido && !Object.keys(lido.ped).length && !lido.conf && lido.escolha === null;
    if (PASSO_LIVRE.has(estado!) && semAgenda && !RE_INDIFERENTE.test(t)) return null;

    const { data } = await sb.rpc("nx_book_step_ia", {
      p_conv: conv,
      p_texto: textoPasso,
      p_ped: lido ? lido.ped : null,
      p_conf: lido ? lido.conf : null,
      p_escolha: lido ? lido.escolha : null,
      p_origem: lido ? "modelo" : "regra",
    });
    return data ? await aposMarcar(conv, data) : null;
  }

  const u = ultimaIA.toLowerCase();
  const escolheuAgenda = (u.includes("verificar horários") && RE_SO_1.test(t)) ||
    (u.includes("5) marcar") && RE_SO_5.test(t));
  if (escolheuAgenda) {
    const data = await iniciarAgenda(conv, texto);
    return data ?? null;
  }

  if (!RE_DIRETA.test(t) && !pedeAgenda) return null;
  const { data: ai } = await sb.rpc("nx_ai_answer", { p_conv: conv, p_texto: texto });
  if (ai?.matched && ai.intent !== "agenda") return ai.answer ?? null;
  if ((ai?.intent === "agenda" && leitura?.quer_agendar !== false) || pedeAgenda) {
    const data = await iniciarAgenda(conv, texto);
    return data ?? null;
  }
  return null;
}

/**
 * Consentimento LGPD. Devolve o texto a enviar, null para calar, ou undefined
 * quando a pessoa acabou de aceitar e a triagem pode seguir.
 */
async function consentimento(
  conv: string, t: string, ctx: any, falasIA: string[],
): Promise<string | null | undefined> {
  const pedidos = falasIA.filter((b) => b.toLowerCase().includes(MARCA_CONSENTIMENTO)).length;
  if (pedidos === 0) return abertura(ctx.modo ?? "geral", ctx.clinica ?? null);

  if (RE_SIM.test(t)) {
    await sb.rpc("nx_agent_consentir", { p_conv: conv });
    return undefined;
  }

  const ultima = falasIA[falasIA.length - 1] ?? "";
  const recusou = "consentimento_recusado" in (ctx.coletado ?? {});
  const chamarEquipe = async (motivo: string) => {
    if (!recusou) {
      await sb.rpc("nx_agent_aplicar", {
        p_conv: conv, p_risco: "", p_encaminhar: true,
        p_dados: [{ chave: "consentimento_recusado", valor: motivo, atencao: true }],
      });
    }
    return ultima === MSG_CHAMA_EQUIPE ? null : MSG_CHAMA_EQUIPE;
  };

  if (RE_PESSOA.test(t)) return chamarEquipe("pediu para falar com uma pessoa");
  if (recusou) return ultima === MSG_AGUARDA ? null : MSG_AGUARDA;
  if (pedidos < 2) return MSG_CONFIRMA;
  return chamarEquipe("não respondeu ao consentimento");
}

// O que a IA precisa saber do andamento para nao recomecar a triagem.
const SITUACAO: Record<string, string> = {
  aguardando_medico: "já encaminhado para a equipe, aguardando o médico",
  agendada: "consulta já agendada",
};

// Chaves que nao sao triagem: nao contam para decidir se ha triagem em andamento.
const FORA_DA_TRIAGEM = new Set(["encaminhamento", "consentimento", "consentimento_recusado"]);

// ---- intervalo entre consultas (protocolo do Rafael) ----
// Guia da clinica: mensal ate 1 ano, a cada 2 meses ate 18m, a cada 3 meses
// ate 3-4 anos e no maximo 6 meses depois. Passou do intervalo (com folga),
// ou a familia nao lembra da ultima consulta: a IA nao orienta pelo WhatsApp.
function intervaloMeses(idadeMeses: number): number {
  if (idadeMeses < 12) return 1;
  if (idadeMeses < 18) return 2;
  if (idadeMeses < 48) return 3;
  return 6;
}

function avisoIntervalo(nome: string | null, idadeMeses: number | null = null): string {
  const quem = nome ? `do(a) *${nome}*` : "da criança";
  const n = idadeMeses == null ? null : intervaloMeses(idadeMeses);
  const daIdade = n == null ? "" : `Para a idade ${nome ? `do(a) ${nome}` : "da criança"}, o recomendado é uma consulta ` +
    (n === 1 ? "*por mês*" : `a cada *${n} meses*`) + ".\n\n";
  return "🔒 *Pré-atendimento pausado*\n\n" +
    `Pelo nosso protocolo de segurança, a última consulta ${quem} passou do intervalo recomendado ` +
    "para a idade dele(a). Com o acompanhamento desatualizado, qualquer orientação clínica pelo " +
    "WhatsApp pode trazer riscos à saúde da criança. Por isso, não consigo seguir com a sua dúvida por aqui.\n\n" +
    "Para continuarmos, o caminho é agendar uma consulta. Se preferir, posso chamar a secretária.\n\n" +
    daIdade +
    "📅 *Intervalo entre consultas de rotina*\n" +
    "• Até 1 ano: todo mês\n" +
    "• De 1 ano a 1 ano e meio: a cada 2 meses\n" +
    "• De 1 ano e meio a 4 anos: a cada 3 meses\n" +
    "• A partir de 4 anos: a cada 6 meses\n\n" +
    "*1* para agendar · *2* para falar com a secretária\n\n" +
    "_O intervalo entre consultas pode variar conforme a necessidade de cada criança._";
}
const DICA_TIPO = "Se a família só agradece, dá notícia ou confirma algo, responda curto e cordial, sem perguntas.";
const MSG_INTERVALO_REFORCO =
  "Por segurança da criança, não consigo orientar por aqui neste momento. " +
  "Responda *1* para agendar a consulta ou *2* para falar com a secretária.";
const MSG_SECRETARIA = "Certo! Vou chamar a secretária para falar com você por aqui. 💙";

/** Ha demanda clinica: a mensagem traz uma, ou responde a uma aberta nas ultimas 24h. */
function demandaClinica(tipo: string | undefined, dados: Record<string, string>, ultimaFala = "") {
  if (tipo === "demanda_clinica") return true;
  // Continuacao so quando a familia responde a uma PERGUNTA do consultorio
  // ("4 anos" depois de "qual a idade?"). Cumprimento, agradecimento ou noticia
  // depois da conversa com o medico nao reabrem o protocolo.
  if (tipo !== "resposta" || !/\?/.test(ultimaFala)) return false;
  // Com demanda aberta, a continuacao da conversa vale ("4 anos", "sim"), qualquer que
  // seja a etiqueta do modelo: a etiqueta de uma resposta curta varia de uma vez para outra.
  const desde = Date.parse(String(dados.demanda_aberta ?? ""));
  return Number.isFinite(desde) && Date.now() - desde < 24 * 3600e3;
}
const semAcento = (x: string) => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
/**
 * Ultima consulta REALIZADA desta crianca na agenda da clinica (inclui o
 * historico importado da agenda antiga). Primeiro pelas criancas da familia
 * deste telefone; senao pelo nome completo na clinica, so se houver um unico
 * paciente com esse nome (e, havendo, com o mesmo primeiro nome do responsavel).
 */
async function ultimaDoHistorico(clinic: string, paciente: string, responsavel: string, quem: any) {
  const alvo = semAcento(paciente).split(/\s+/).filter(Boolean);
  if (!alvo.length) return null;
  const crs: any[] = (quem?.criancas ?? []).filter((c: any) => c?.ultima_consulta);
  const daFamilia = crs.filter((c) => {
    const n = semAcento(String(c.nome ?? "")).split(/\s+/);
    return n[0] === alvo[0] && (alvo.length < 2 || n.length < 2 || n.includes(alvo[alvo.length - 1]) || n.length === 1);
  });
  if (daFamilia.length === 1) return { data: String(daFamilia[0].ultima_consulta), medico: daFamilia[0].medico ?? null };
  if (alvo.length < 2) return null;                         // so o primeiro nome: ambiguo fora da familia
  const { data: pacs } = await sb.from("patients").select("id, nome, responsavel")
    .eq("clinic_id", clinic).ilike("nome", `${alvo[0]}%`).limit(50);
  let cand = (pacs ?? []).filter((p: any) => {
    const n = semAcento(String(p.nome ?? "")).split(/\s+/);
    return n[0] === alvo[0] && n.length >= 2 && n[n.length - 1] === alvo[alvo.length - 1];
  });
  const r0 = semAcento(responsavel).split(/\s+/)[0];
  if (cand.length > 1 && r0) cand = cand.filter((p: any) => semAcento(String(p.responsavel ?? "")).startsWith(r0));
  if (cand.length > 1) {                                   // duplicata sem historico nao conta
    const { data: com } = await sb.from("appointments").select("patient_id")
      .in("patient_id", cand.map((p: any) => p.id)).eq("status", "realizada");
    const ids = new Set((com ?? []).map((a: any) => a.patient_id));
    cand = cand.filter((p: any) => ids.has(p.id));
  }
  if (cand.length !== 1) return null;
  const { data: ap } = await sb.from("appointments").select("scheduled_at, profissional_nome")
    .eq("patient_id", cand[0].id).eq("status", "realizada").order("scheduled_at", { ascending: false }).limit(1).maybeSingle();
  if (!ap) return null;
  const d = new Date(new Date(ap.scheduled_at).getTime() - 3 * 3600e3).toISOString().slice(0, 10).split("-");
  return { data: `${d[2]}/${d[1]}/${d[0]}`, medico: ap.profissional_nome ?? null };
}

/**
 * Confere o intervalo quando ja se sabe a idade e a ultima consulta. Devolve
 * o aviso (e pausa o pre-atendimento) ou null para seguir normalmente.
 */
/**
 * Protocolo do intervalo entre consultas (pedido do Rafael). Decide com a
 * LEITURA da mensagem e com o historico da agenda; nada de palavra-chave.
 * Devolve o texto a enviar (confirmar data da agenda ou aviso de pausa) ou null.
 */
async function protocoloIntervalo(
  conv: string, dados: Record<string, string>, leitura: Leitura, idadeMeses: number | null,
  perguntaIA: string, quem: any, textoFamilia = "",
): Promise<string | null> {
  const { data: c } = await sb.from("conversations")
    .select("clinic_id, bloqueio_em, paciente_nome, paciente_idade").eq("id", conv).maybeSingle();
  if (!c || c.bloqueio_em) return null;                       // ja pausou uma vez neste atendimento
  let meses = idadeMeses;
  const idade = leitura.idade ?? dados.paciente_idade ?? c.paciente_idade ?? null;
  if (meses == null && idade) { const { data } = await sb.rpc("nx_idade_meses", { p: idade }); meses = data ?? null; }
  if (meses == null) return null;                           // sem idade nao da para decidir

  const nomeCrianca = String(leitura.crianca_nome ?? dados.paciente_nome ?? c.paciente_nome ?? "");
  const grava = (d: { chave: string; valor: string; atencao: boolean }[]) => sb.rpc("nx_agent_aplicar", {
    p_conv: conv, p_risco: "", p_encaminhar: false, p_manter_bot: true, p_dados: d,
  });

  // De onde vem a data da ultima consulta, em ordem de confianca.
  const hist = await ultimaDoHistorico(c.clinic_id, nomeCrianca, String(dados.responsavel_nome ?? ""), quem);
  const pediuConfirmacao = /consta (aqui )?na agenda/i.test(perguntaIA);
  let dias: number | null = null;
  let naoLembra = false;
  let fonte: "familia" | "agenda" | "agenda_confirmada" | "registrada" = "registrada";
  let descricao = "";
  if (leitura.ultima_consulta === "primeira_vez") {
    await grava([{ chave: "ja_paciente", valor: "não", atencao: false }]);
    return null;
  }
  // Data dita pela familia: a data completa escrita na mensagem vale direto (conta no codigo);
  // senao a data que a leitura extraiu; so por ultimo os meses estimados pelo modelo.
  const perguntouUltima = /[úu]ltima consulta|consta (aqui )?na agenda/i.test(perguntaIA);
  const dTexto = perguntouUltima && /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/.test(textoFamilia) ? diasDesde(textoFamilia) : null;
  const dLeitura = leitura.ultima_consulta === "data"
    ? (leitura.data_ultima ? diasDesde(leitura.data_ultima) : null) ??
      (leitura.meses_desde_ultima != null ? Math.round(leitura.meses_desde_ultima * 30.4) : null)
    : null;
  const diasFamilia = dTexto ?? dLeitura;
  if (diasFamilia != null && diasFamilia >= 0) {
    dias = diasFamilia; fonte = "familia";
    descricao = `${dataMesesAtras(diasFamilia / 30.4)} (informada pela família)`;
    await grava([{ chave: "ultima_consulta", valor: descricao, atencao: false },
                 { chave: "ja_paciente", valor: "sim", atencao: false }]);
  } else if (leitura.ultima_consulta === "nao_lembra") {
    naoLembra = true; fonte = "familia"; descricao = "não lembra";
    await grava([{ chave: "ultima_consulta", valor: "não lembra", atencao: false }]);
  } else if (hist) {
    dias = diasDesde(hist.data);
    fonte = pediuConfirmacao || leitura.ultima_consulta === "confirma_registro" ? "agenda_confirmada" : "agenda";
    descricao = `${hist.data} (agenda da clínica)`;
    if (!String(dados.ultima_consulta ?? "").startsWith(hist.data)) {
      await grava([{ chave: "ultima_consulta", valor: descricao, atencao: false },
                   { chave: "ja_paciente", valor: "sim", atencao: false }]);
    }
  } else if (dados.ultima_consulta) {
    descricao = String(dados.ultima_consulta);
    if (/n[ãa]o lembra/i.test(descricao)) naoLembra = true;
    else dias = diasDesde(descricao);
  }
  if (/^\s*n[ãa]o/i.test(String(dados.ja_paciente ?? "")) && !hist) return null;   // paciente novo: segue a triagem
  if (dias == null && !naoLembra) return null;

  const { data: cl } = await sb.from("clinics").select("intervalo_folga_dias").eq("id", c.clinic_id).maybeSingle();
  const folga = Number(cl?.intervalo_folga_dias ?? 15);
  const vencido = naoLembra || (dias != null && dias > intervaloMeses(meses) * 30 + folga);
  if (!vencido) return null;

  const nome = nomeCrianca.split(/\s+/)[0] || null;
  // A agenda pode estar incompleta (importada): antes de pausar, confirma com a familia.
  if (fonte === "agenda") {
    return `Consta aqui na agenda que a última consulta de ${nome ?? "a criança"} foi em *${hist!.data}*. ` +
      `Teve alguma consulta depois disso? Se sim, me diga a data (dia/mês/ano ou mês/ano).`;
  }
  await sb.from("conversations").update({
    bot_state: "bloq_intervalo", bloqueio_em: new Date().toISOString(), lembretes_bloq: 0,
  }).eq("id", conv);
  await grava([{ chave: "intervalo_vencido",
    valor: `idade ${meses} meses; última consulta: ${descricao}; intervalo ${intervaloMeses(meses)} meses + ${folga} dias`,
    atencao: true }]);
  return avisoIntervalo(nome, meses);
}

// ---- LEITURA: o modelo interpreta cada mensagem uma vez, de forma estruturada ----
// O codigo decide o proximo passo em cima disto; o texto da resposta vem depois.
// Substitui as leituras por palavra-chave (agenda, data da consulta, "nao") e os
// classificadores avulsos, que liam frases fora de contexto.
type Leitura = {
  tipo: "demanda_clinica" | "administrativo" | "agendamento" | "resposta" | "agradecimento_ou_noticia" | "cumprimento";
  crianca_nome: string | null;
  idade: string | null;
  ultima_consulta: "nao_falou" | "data" | "nao_lembra" | "confirma_registro" | "primeira_vez";
  meses_desde_ultima: number | null;
  data_ultima: string | null;
  sinal: "emergencia" | "alerta" | "nenhum";
  quer_agendar: boolean;
};
const ESQUEMA_LEITURA = {
  type: "json_schema",
  json_schema: {
    name: "leitura", strict: true,
    schema: {
      type: "object", additionalProperties: false,
      required: ["tipo", "crianca_nome", "idade", "ultima_consulta", "meses_desde_ultima", "data_ultima", "sinal", "quer_agendar"],
      properties: {
        tipo: { type: "string", enum: ["demanda_clinica", "administrativo", "agendamento", "resposta", "agradecimento_ou_noticia", "cumprimento"] },
        crianca_nome: { type: ["string", "null"] },
        idade: { type: ["string", "null"] },
        ultima_consulta: { type: "string", enum: ["nao_falou", "data", "nao_lembra", "confirma_registro", "primeira_vez"] },
        meses_desde_ultima: { type: ["number", "null"] },
        data_ultima: { type: ["string", "null"] },
        sinal: { type: "string", enum: ["emergencia", "alerta", "nenhum"] },
        quer_agendar: { type: "boolean" },
      },
    },
  },
} as const;

async function ler(conv: string, texto: string, criancas: string[]): Promise<Leitura | null> {
  const chave = Deno.env.get("OPENAI_API_KEY");
  if (!chave) return null;
  const { data: msgs } = await sb.from("messages").select("direction, author, body")
    .eq("conversation_id", conv).order("created_at", { ascending: false }).limit(9);
  const antes = (msgs ?? []).reverse().slice(0, -1)       // a ultima e a propria mensagem nova
    .map((m: any) => `${m.direction === "in" ? "FAMÍLIA" : m.author === "assistente" ? "ASSISTENTE" : "MÉDICO/EQUIPE"}: ${String(m.body ?? "").slice(0, 400)}`)
    .join("\n") || "(início da conversa)";
  const hoje = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("WA_LEITURA_MODEL") ?? "gpt-4o-mini",
        temperature: 0, max_tokens: 150, response_format: ESQUEMA_LEITURA,
        messages: [
          { role: "system", content:
`Você lê a MENSAGEM NOVA de uma família no WhatsApp de um consultório pediátrico e devolve só a estrutura. Não responda à família.
Hoje é ${hoje}. Crianças já cadastradas neste telefone: ${criancas.length ? criancas.join(", ") : "nenhuma"}.

tipo (o que a MENSAGEM NOVA traz):
- demanda_clinica: sintoma, dúvida de saúde, pedido de orientação, exame/resultado para o médico avaliar, piora.
- administrativo: atestado, receita, relatório, documento, valor, pagamento, nota fiscal.
- agendamento: quer marcar, remarcar, cancelar ou saber horário de consulta.
- resposta: responde a uma pergunta já feita (nome, idade, "sim", "não", uma data, um detalhe do sintoma). Sem pedido novo.
- agradecimento_ou_noticia: agradece, elogia, dá notícia ("deu certo", "melhorou"), "ok", "estou aguardando". Mesmo que venha logo depois de uma pergunta.
- cumprimento: só "oi", "bom dia", sem assunto.
crianca_nome: nome da criança de quem a mensagem fala (como a família escreveu, nome completo se houver); null se não der para saber.
idade: idade da criança dita NA MENSAGEM NOVA ("2 anos e 9 meses"); null se não disse.
ultima_consulta (só sobre a ÚLTIMA CONSULTA da criança com o médico):
- data: a mensagem diz quando foi ("06/11", "em julho", "há 2 meses"). meses_desde_ultima = meses desde essa data (mês sem ano = o mais recente já passado).
- nao_lembra: diz claramente que não lembra/não sabe quando foi.
- confirma_registro: a assistente perguntou se houve consulta depois de uma data registrada e a família confirma que não houve ("não", "foi essa", "isso").
- primeira_vez: SÓ se a família disser que nunca consultou / ainda não é paciente.
- nao_falou: qualquer outra coisa. A IDADE NÃO É DATA DE CONSULTA ("um ano", "tem 8 meses" é idade). Relato de sintoma ("desde quarta") não é data de consulta.
meses_desde_ultima: só quando ultima_consulta = data; senão null.
data_ultima: só quando ultima_consulta = data: a data da consulta em DD/MM/AAAA, ou MM/AAAA se só disse o mês ("agosto de 2026" -> 08/2026; "agosto" -> o agosto mais recente já passado; "há 2 meses" -> calcule a partir de hoje). Senão null.
sinal: sinal de gravidade da criança AGORA, nas palavras da família.
- emergencia: convulsão agora, lábios/rosto roxos, não respira/muita falta de ar, desmaio, não acorda, manchas roxas que não somem.
- alerta: muito molinha/prostrada, febre em bebê com MENOS DE 3 MESES (idade dita), vômitos sem parar, sem fazer xixi, piora rápida. Febre sem idade conhecida ou em criança maior NÃO é alerta (a triagem pergunta a idade).
- nenhum: o resto. Expressões ("que Deus derrame bênçãos"), brincadeira ou exagero ("quase desmaiando de rir kkk"), descrição automática de foto, fato passado já atendido ("fomos à emergência ontem"), família que JÁ ESTÁ no hospital sendo atendida, e resultado de exame NÃO são sinal agora.
quer_agendar: true só se a família pede para marcar/remarcar/ver horário. "da última consulta pra cá" não é pedido de agenda.` },
          { role: "user", content: `Conversa recente:\n${antes}\n\nMENSAGEM NOVA da família:\n${texto}` },
        ],
      }),
    });
    const j = await r.json().catch(() => ({}));
    const bruto = j?.choices?.[0]?.message?.content;
    if (!bruto) { console.error("leitura sem resposta", JSON.stringify(j?.error ?? j).slice(0, 300)); return null; }
    const lida = JSON.parse(bruto) as Leitura;
    // registro para auditoria (revisao diaria, investigacao de erro)
    await sb.from("wa_interp").insert({ conversation_id: conv, texto: texto.slice(0, 1000), estado: "leitura",
      ped: lida, origem: "leitura" }).then(() => {}, () => {});
    return lida;
  } catch (e) {
    console.error("leitura:", e instanceof Error ? e.message : e);
    return null;
  }
}

/** Familia ja esta no hospital/emergencia sendo atendida (dito no texto). */
function jaNoHospital(texto: string): boolean {
  return /(estou|estamos|to|ta|esta|estao|ja estamos|chegamos)\s+(aqui\s+)?(no|na|em)\s+(hospital|emergencia|pronto|upa|barra d.?or|copa d.?or|rios d.?or|clinica)|ja estao (vendo|atendendo|examinando)|internad/
    .test(semAcento(texto));
}

/**
 * Conferencia da leitura contra o texto (o modelo as vezes completa o que nao
 * foi dito): nome de crianca so vale se aparece escrito; "primeira vez" so se a
 * familia disse; data extraida vale qualquer que seja a etiqueta.
 */
function sanear(l: Leitura | null, texto: string): Leitura | null {
  if (!l) return l;
  const t = semAcento(texto);
  if (l.crianca_nome) {
    const p = semAcento(l.crianca_nome).split(/\s+/)[0];
    if (!p || !new RegExp(`\\b${p.replace(/[^a-z]/g, "")}\\b`).test(t)) l.crianca_nome = null;
  }
  if (l.ultima_consulta === "primeira_vez" &&
      !/(primeira|nunca|ainda nao (e|foi|consult|passou)|nao (e|era|sou) paciente|^\s*nao\b)/.test(t)) {
    l.ultima_consulta = "nao_falou";
  }
  if ((l.data_ultima || l.meses_desde_ultima != null) && l.ultima_consulta !== "nao_lembra") l.ultima_consulta = "data";
  // So midia, sem palavra da familia: nada a confirmar como sinal.
  const soMidia = !t.replace(/\[[^\]]*\]/g, " ").replace(/[^a-z0-9]/g, "").length;
  if (soMidia) l.sinal = "nenhum";
  // Ja esta no hospital / emergencia sendo vista: mandar ao pronto-socorro nao ajuda.
  if (jaNoHospital(texto)) l.sinal = "nenhum";
  // Mes sem dia: o modelo as vezes completa com dia 1; sem dia escrito, vale o mes (fim do mes, a favor da familia).
  const mDia = (l.data_ultima ?? "").match(/^\s*\d{1,2}\/(\d{1,2})\/(\d{4})\s*$/);
  if (mDia && !/\d{1,2}\s*\/\s*\d{1,2}|\bdia\s+\d/.test(t)) l.data_ultima = `${mDia[1].padStart(2, "0")}/${mDia[2]}`;
  // Febre sozinha so e alerta em bebe com menos de 3 meses (idade dita). Sem outro
  // sinal e sem essa idade, nao e alerta: a triagem pergunta a idade e segue.
  if (l.sinal === "alerta" && /febre/.test(t) &&
      !/(mole|molinh|prostr|abatid|vomit|xixi|respir|cansad|gemen|roxo|convuls|acord|respond|desmai|mancha|choro)/.test(t)) {
    const id = semAcento(`${l.idade ?? ""} ${t}`);
    const bebe = /\b([0-9]|[1-8][0-9])\s*dias?\b|\b([1-9]|1[0-2])\s*semanas?\b|\b(1|2|um|dois)\s*m[eê]s(es)?\b|recem.nascid/.test(id);
    if (!bebe) l.sinal = "nenhum";
  }
  return l;
}

/** Dias desde uma data registrada: "11/04/2026", "11/04/26", "06/11" (sem ano = mais recente), "04/2026". */
function diasDesde(valor: string): number | null {
  const v = String(valor ?? "");
  const hoje = new Date(new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" }) + "T12:00:00");
  let d: Date | null = null;
  let m = v.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
  if (m) {
    const ano = Number(m[3].length === 2 ? "20" + m[3] : m[3]);
    d = new Date(ano, Number(m[2]) - 1, Number(m[1]), 12);
  } else if ((m = v.match(/\b(\d{1,2})\/(\d{4})\b/))) {
    // so o mes: conta a favor da familia (ultimo dia do mes, nunca depois de hoje)
    d = new Date(Number(m[2]), Number(m[1]), 0, 12);
    if (d > hoje) d = hoje;
  } else if ((m = v.match(/\b(\d{1,2})\/(\d{1,2})\b/))) {
    d = new Date(hoje.getFullYear(), Number(m[2]) - 1, Number(m[1]), 12);
    if (d > hoje) d.setFullYear(d.getFullYear() - 1);
  }
  if (!d) {
    const MES = ["janeiro", "fevereiro", "marco", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
    const t = v.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const im = MES.findIndex((n) => new RegExp(`\\b${n}\\b`).test(t));
    if (im >= 0) {
      const ano = t.match(/\b(20\d{2})\b/);
      d = new Date(ano ? Number(ano[1]) : hoje.getFullYear(), im + 1, 0, 12);   // ultimo dia do mes
      if (!ano && new Date(d.getFullYear(), im, 1) > hoje) d = new Date(d.getFullYear() - 1, im + 1, 0, 12);
      if (d > hoje) d = hoje;
    }
  }
  if (!d || isNaN(d.getTime())) return null;
  return Math.round((hoje.getTime() - d.getTime()) / 86400e3);
}

function dataMesesAtras(meses: number): string {
  const d = new Date(Date.now() - meses * 30.4 * 86400e3 - 3 * 3600e3);
  return d.toISOString().slice(0, 10).split("-").reverse().join("/");
}

// ---- confirmacao do sinal de alarme ----
const ESQUEMA_SINAL = {
  type: "json_schema",
  json_schema: {
    name: "sinal", strict: true,
    schema: {
      type: "object", additionalProperties: false, required: ["nivel"],
      properties: { nivel: { type: "string", enum: ["emergencia", "alerta", "nenhum"] } },
    },
  },
} as const;

/**
 * A lista de palavras achou algo; o modelo le a mensagem inteira e diz se e
 * mesmo um sinal de alarme da crianca AGORA. Se a checagem falhar, vale a
 * lista (na duvida, protege).
 */
async function confirmarSinal(texto: string, conversa = ""): Promise<"emergencia" | "alerta" | "nenhum"> {
  const chave = Deno.env.get("OPENAI_API_KEY");
  const porLista = RE_GRAVE.test(texto.toLowerCase()) ? "emergencia" : "alerta";
  if (!chave) return porLista;
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("WA_INTERP_MODEL") ?? "gpt-4o-mini",
        temperature: 0, max_tokens: 20, response_format: ESQUEMA_SINAL,
        messages: [
          { role: "system", content:
            "Você lê a mensagem de uma família para o pediatra e diz se ela relata um sinal de alarme " +
            "REAL na criança (ou paciente), acontecendo agora ou nas últimas horas.\n" +
            "emergencia: convulsão, lábios/rosto roxos, muita dificuldade para respirar ou peito afundando, " +
            "não acorda, manchas roxas que não somem, desmaio.\n" +
            "alerta: muito molinho/prostrado, não mama/não bebe, sem xixi, vomitando tudo, choro que não para, " +
            "gemência, respiração rápida, febre em bebê com menos de 3 meses (só se a idade foi dita).\n" +
            "nenhum: a palavra aparece em outro sentido (\"que Deus derrame bênçãos\", \"morri de rir\"), " +
            "é negada (\"não está roxo\"), é do passado já resolvido, é sobre outra pessoa saudável, " +
            "é dúvida hipotética, ou os sintomas são leves (catarro, tosse, remela, febre sem idade conhecida ou em criança maior), " +
            "ou não é sobre o corpo da criança (\"a saturação do vídeo/da foto\", cor, edição de imagem), " +
            "é brincadeira/exagero (\"quase desmaiando de rir kkk\"), já foi atendido (\"fomos à emergência ontem\", laudo) " +
            "ou a família JÁ ESTÁ no hospital sendo atendida. " +
            "Use a conversa recente para entender o sentido; decida pela MENSAGEM NOVA." },
          { role: "user", content: (conversa ? `Conversa recente:\n${conversa.slice(-2500)}\n\n` : "") +
            `MENSAGEM NOVA da família:\n${texto.slice(0, 3000)}` },
        ],
      }),
    });
    const j = await r.json().catch(() => ({}));
    const n = JSON.parse(j?.choices?.[0]?.message?.content ?? "null")?.nivel;
    return n === "emergencia" || n === "alerta" || n === "nenhum" ? n : porLista;
  } catch (e) {
    console.error("confirmar sinal:", e instanceof Error ? e.message : e);
    return porLista;
  }
}

// ---- nao repetir pergunta ----
// A instrucao sozinha nao bastou: no teste do caso da Isabel o modelo
// perguntou "esta comendo, bebendo e fazendo xixi?" em 4 respostas seguidas.
const PARADAS = new Set(["a", "o", "as", "os", "e", "de", "da", "do", "das", "dos", "que", "se", "um",
  "uma", "ela", "ele", "voce", "você", "esta", "está", "tem", "ter", "pra", "para", "por", "com", "me",
  "na", "no", "nas", "nos", "em", "mais", "algum", "alguma", "so", "só", "isso", "sua", "seu", "como",
  "qual", "quais", "quando", "pode", "consegue", "conseguindo", "normalmente", "agora", "ja", "já"]);

// mesma ideia com outras palavras: "urinando" = "fazer xixi", "comendo" = "comer"
const SINONIMOS: Record<string, string> = { xixi: "urin", fralda: "urin", mamando: "come", mama: "come",
  alimentando: "come", tomando: "bebe", liquido: "bebe", liquidos: "bebe", agua: "bebe", febres: "febr" };
function palavras(t: string): Set<string> {
  return new Set(t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
    .filter((w) => w.length > 2 && !PARADAS.has(w) && !["fazer", "faz", "esta", "estao"].includes(w))
    .map((w) => SINONIMOS[w] ?? w.slice(0, 4)));
}

/** Perguntas e pedidos de informacao num texto ("...?" ou "pode me enviar..."). */
const RE_PEDIDO = /(me (envie|envia|conte|conta|diga|diz|informe|mande|confirme)|pode me (enviar|contar|dizer|informar|mandar|confirmar)|se puder)/i;
function perguntasDe(t: string): string[] {
  return (t.match(/[^.!?\n]+[.!?]?/g) ?? []).map((q) => q.trim())
    .filter((q) => q.length > 8 && (q.endsWith("?") || RE_PEDIDO.test(q)));
}

function parecida(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;
  let comum = 0;
  for (const w of a) if (b.has(w)) comum++;
  // pelo menos 2 palavras em comum: "qual a temperatura agora?" nao e repeticao
  return comum >= 2 && comum / Math.min(a.size, b.size) >= 0.6;
}

/**
 * Tira da resposta as perguntas que a IA ja fez antes nesta conversa. Se nao
 * sobrar nada de util, fica so a confirmacao de que o medico foi avisado.
 */
function semRepetir(resposta: string, falasIA: string[]): string {
  const antigas = falasIA.flatMap(perguntasDe).map(palavras);
  if (!antigas.length) return resposta;
  let r = resposta;
  for (const q of perguntasDe(resposta)) {
    const w = palavras(q);
    if (!antigas.some((a) => parecida(w, a))) continue;
    // leva junto a justificativa colada na pergunta ("Isso ajuda o medico...")
    const i = r.indexOf(q);
    if (i < 0) continue;
    const resto = r.slice(i + q.length);
    const cauda = resto.match(/^[\s,]*(isso|assim|com isso)\b[^.!?\n]*[.!?]?/i)?.[0] ?? "";
    r = r.slice(0, i) + resto.slice(cauda.length);
  }
  // frase de justificativa que ficou sozinha no inicio de linha
  r = r.replace(/(^|\n)\s*(isso|assim) (ajuda|me ajuda|consigo|deixo)[^.!?\n]*[.!?]?/gi, "$1");
  r = r.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/ {2,}/g, " ").trim();
  return r.length >= 20 ? r : "Já deixei tudo registrado para o médico avaliar. Se notar alguma mudança, me conte por aqui.";
}

/**
 * Toda familia sabe que esta falando com uma assistente virtual: a primeira
 * resposta de cada atendimento se apresenta e traz o aviso da LGPD, venha ela
 * do modelo, da agenda ou de um alerta. Antes a apresentacao so saia para
 * contato novo, e a mae que ja conversava com o medico achava que era ele.
 */
export async function agente(conv: string, texto: string): Promise<string | null> {
  const { count: jaFalou } = await sb.from("messages").select("id", { count: "exact", head: true })
    .eq("conversation_id", conv).eq("author", "assistente");
  const bruta = await agenteInterno(conv, texto);
  // o aviso da LGPD e so da primeira mensagem; o modelo as vezes o copia de novo
  const resposta = bruta && jaFalou
    ? bruta.replace(/\n*_?Seus dados são usados só para o (seu )?cuidado \(LGPD\)\._?\s*$/i, "").trimEnd()
    : bruta;
  if (!resposta || jaFalou) return resposta;
  if (/assistente virtual/i.test(resposta)) return resposta;

  const { data: prof } = await sb.rpc("nx_conv_doctor", { p_conv: conv });
  const { data: pr } = prof
    ? await sb.from("profiles").select("nome").eq("id", prof).maybeSingle()
    : { data: null };
  const { data: c } = await sb.from("conversations").select("clinic_id").eq("id", conv).maybeSingle();
  const { data: cl } = c ? await sb.from("clinics").select("nome").eq("id", c.clinic_id).maybeSingle() : { data: null };
  const quem = pr?.nome ?? cl?.nome ?? null;
  const intro = `Oi! 👋 Sou a *assistente virtual* ${quem ? `do consultório de ${quem}` : "do consultório"} ` +
    "e vou adiantar o seu atendimento por aqui.";
  return `${intro}\n\n${resposta}\n\n_Seus dados são usados só para o cuidado (LGPD)._`;
}

async function agenteInterno(conv: string, texto: string): Promise<string | null> {
  const t = texto.toLowerCase();

  // 0) Porteiro: conversa pessoal do medico nao e atendimento.
  if (!(await porteiro(conv, texto))) return null;

  // 1) Confirmacao de presenca. Vale com a IA pausada: quem so responde
  //    "confirmo" a um lembrete precisa de retorno.
  const pediuConfirmar = /confirm/.test(t) && !/(remarc|desmarc|cancel|n[ãa]o)/.test(t);
  if (pediuConfirmar) {
    const { data: cf } = await sb.rpc("nx_appt_confirmar_paciente", { p_conv: conv });
    if (cf?.ok && cf.ja_confirmada) {
      return `Sua consulta de ${cf.quando} já está confirmada. ✅ Até lá! ` +
        "Se precisar remarcar ou cancelar, é só me avisar por aqui.";
    }
    if (cf?.ok) {
      return `Perfeito! Sua consulta de ${cf.quando} está confirmada. ✅ Até lá! ` +
        "Se precisar remarcar ou cancelar, é só me avisar por aqui.";
    }
    // Respondeu a um lembrete e nao achamos a consulta: a equipe resolve. O que
    // nao pode e cair na pergunta de consentimento, como se fosse conversa nova.
    const { data: temAppt } = await sb.from("appointments")
      .select("id").eq("conversation_id", conv).limit(1).maybeSingle();
    if (temAppt) {
      return "Não consegui localizar essa consulta agora. Já avisei a equipe para " +
        "confirmar com você por aqui. 💙";
    }
  }

  const { data: conversa } = await sb.from("conversations")
    .select("bot_state, paciente_idade").eq("id", conv).single();
  if (!conversa) return null;

  // LEITURA unica da mensagem: tudo daqui para baixo decide em cima dela.
  const { data: quemFam } = await sb.rpc("nx_conv_quem", { p_conv: conv });
  const nomesFam: string[] = (quemFam?.criancas ?? []).map((c: any) => String(c?.nome ?? "")).filter(Boolean);
  const leitura = sanear(await ler(conv, texto, nomesFam), texto);

  // 2) Saude mental e bandeira vermelha. Rodam ANTES da checagem de IA ativa:
  //    mesmo com a IA pausada por alguem da equipe, o aviso sai.
  const alertaRepetido = async (msg: string) => {
    const { data: ultima } = await sb.from("messages").select("body")
      .eq("conversation_id", conv).eq("direction", "out")
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    // ja mandou o alerta e ninguem falou depois: nao repete a cada mensagem
    return ultima?.body === msg;
  };

  if (RE_SAUDE_MENTAL.test(t)) {
    const { data: modo } = await sb.rpc("nx_conv_modo", { p_conv: conv });
    const msg = MSG_SAUDE_MENTAL[modo === "pediatria" ? "pediatria" : "geral"];
    await sb.rpc("nx_agent_aplicar", {
      p_conv: conv, p_risco: "muito_urgente", p_encaminhar: true,
      p_dados: [{ chave: "red_flags", valor: "saúde mental: " + texto.slice(0, 140), atencao: true }],
    });
    return (await alertaRepetido(msg)) ? null : msg;
  }

  // 2.5) Conversa parada ha mais de 12h: pergunta se e para continuar o
  //      assunto anterior ou abrir outro. So depois volta a triagem.
  const estadoConv = conversa.bot_state ?? null;
  const { data: ativa } = await sb.from("conversations")
    .select("bot_active, paciente_nome").eq("id", conv).maybeSingle();
  const canal = await canalDoMedico(conv);
  if ((estadoConv === "retomar" || estadoConv === "retomar_resp") && canal.compartilhado) {
    // No WhatsApp do medico a conversa e uma so: nada de "da ultima vez...".
    await sb.from("conversations").update({ bot_state: null }).eq("id", conv);
    conversa.bot_state = null;
  } else if (estadoConv === "retomar" || estadoConv === "retomar_resp") {
    // So pergunta "continuar o anterior?" quando houve atendimento de verdade
    // (paciente identificado ou triagem). Sem isso, ou se a pessoa ja chega
    // pedindo consulta, comeca do inicio.
    const { count: dados } = await sb.from("collected_data").select("chave", { count: "exact", head: true })
      .eq("conversation_id", conv).not("chave", "in", "(consentimento,consentimento_recusado,encaminhamento)");
    const pac = String(ativa?.paciente_nome ?? "").toLowerCase();
    const teveAtendimento = (!!pac && !pac.startsWith("paciente")) || !!dados;
    if (!teveAtendimento || (estadoConv === "retomar" && RE_AGENDAR.test(t))) {
      await sb.from("conversations").update({ bot_state: null }).eq("id", conv);
      conversa.bot_state = null;
    }
  }
  if ((conversa.bot_state === "retomar" || conversa.bot_state === "retomar_resp") && ativa?.bot_active !== false) {
    const { data: ret } = await sb.rpc("nx_conv_retomar", { p_conv: conv, p_text: texto });
    if (ret?.texto) return ret.texto;
  }

  const { data: meses } = await sb.rpc("nx_idade_meses", { p: conversa.paciente_idade ?? null });
  // So o que a familia escreveu: a descricao automatica da foto ("labios",
  // "avermelhado") nao conta como sinal de alarme.
  const tFala = t.replace(/\[(foto|v[íi]deo|figurinha|arquivo)[^\]]*\]/gi, " ");
  const { data: bandeira } = await sb.rpc("nx_wa_has_redflag", { t: tFala, p_meses: meses ?? null });
  // A lista de palavras so levanta a suspeita; quem confirma, lendo o contexto,
  // e o modelo ("que o Senhor derrame bencaos" nao e AVC).
  // Lista de palavras e leitura levantam a suspeita; uma segunda leitura focada confirma.
  const suspeita = bandeira === true || (!!leitura && leitura.sinal !== "nenhum");
  let sinal: "emergencia" | "alerta" | "nenhum" | null = null;
  if (suspeita) {
    const { data: rec } = await sb.from("messages").select("direction, author, body, created_at")
      .eq("conversation_id", conv).order("created_at", { ascending: false }).limit(10);
    const recentes = (rec ?? []).reverse();
    // Alerta ja enviado e o medico/equipe respondeu depois: o medico esta cuidando,
    // a IA nao repete o pronto-socorro a cada mensagem.
    const iAlerta = recentes.map((m: any) => m.body).lastIndexOf(MSG_EMERGENCIA) >= 0
      ? recentes.map((m: any) => m.body).lastIndexOf(MSG_EMERGENCIA)
      : recentes.map((m: any) => m.body).lastIndexOf(MSG_ALERTA);
    const medicoDepois = iAlerta >= 0 && recentes.slice(iAlerta + 1)
      .some((m: any) => m.direction === "out" && m.author !== "assistente");
    const conversaTxt = recentes.slice(0, -1).map((m: any) =>
      `${m.direction === "in" ? "FAMÍLIA" : m.author === "assistente" ? "ASSISTENTE" : "MÉDICO/EQUIPE"}: ${String(m.body ?? "").slice(0, 300)}`).join("\n");
    sinal = await confirmarSinal(texto, conversaTxt);
    if (medicoDepois && sinal !== "emergencia") sinal = null;   // so emergencia nova fura a conversa com o medico
    if (jaNoHospital(texto)) sinal = null;                      // ja esta sendo atendida: acolhe, nao manda ao PS
  }
  if (sinal && sinal !== "nenhum") {
    const grave = sinal === "emergencia";
    const msg = grave ? MSG_EMERGENCIA : MSG_ALERTA;
    await sb.rpc("nx_agent_aplicar", {
      p_conv: conv, p_risco: grave ? "emergencia" : "muito_urgente", p_encaminhar: true,
      p_dados: [{ chave: "red_flags", valor: texto.slice(0, 160), atencao: true }],
    });
    // ja avisou (qualquer dos dois) e ninguem falou depois: nao repete
    if (await alertaRepetido(msg)) return null;
    const { data: ja } = await sb.from("messages").select("id").eq("conversation_id", conv)
      .in("body", [MSG_ALERTA, MSG_EMERGENCIA]).limit(1).maybeSingle();
    if (ja && !grave) return null;
    return msg;
  }

  // 3) So um humano cala a IA: pausou no cockpit ou assumiu o atendimento.
  //    Encaminhar e agendar nao calam.
  const { data: ctx } = await sb.rpc("nx_agent_contexto", { p_conv: conv });
  if (!ctx || ctx.ativo === false) return null;

  const falasIA: string[] = (ctx.historico ?? [])
    .filter((m: any) => m.direction === "out")
    .map((m: any) => String(m.body ?? ""));
  const ultimaIA = falasIA[falasIA.length - 1] ?? "";

  // 3.4) Pre-atendimento pausado pelo intervalo de consultas.
  if (conversa.bot_state === "bloq_intervalo") {
    if (/^\s*(1\b|1️⃣)/.test(t) || RE_AGENDAR.test(t) || /\bagend/.test(t)) {
      await sb.from("conversations").update({ bot_state: null }).eq("id", conv);
      return await iniciarAgenda(conv, texto);
    }
    if (/^\s*(2\b|2️⃣)/.test(t) || /(secret[áa]ria|atendente|pessoa|humano)/.test(t)) {
      await sb.rpc("nx_agent_aplicar", {
        p_conv: conv, p_risco: "", p_encaminhar: true, p_manter_bot: false,
        p_dados: [{ chave: "encaminhamento", valor: "pediu a secretária após o aviso de intervalo", atencao: true }],
      });
      await sb.from("conversations").update({ bot_state: null, bot_active: false }).eq("id", conv);
      return MSG_SECRETARIA;
    }
    // Mandou a data da ultima consulta depois do aviso ("ultima consulta foi
    // 06/11"): confere de novo e, se estiver em dia, segue a triagem.
    const diasInformados = leitura?.ultima_consulta === "data"
      ? (/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/.test(texto) ? diasDesde(texto) : null) ??
        (leitura.data_ultima ? diasDesde(leitura.data_ultima) : null) ??
        (leitura.meses_desde_ultima != null ? Math.round(leitura.meses_desde_ultima * 30.4) : null)
      : null;
    if (diasInformados != null && diasInformados >= 0) {
      const { data: cc } = await sb.from("conversations").select("paciente_idade, clinic_id").eq("id", conv).maybeSingle();
      let im: number | null = ctx.meses != null && Number.isFinite(Number(ctx.meses)) ? Number(ctx.meses) : null;
      if (im == null && cc?.paciente_idade) {
        const { data } = await sb.rpc("nx_idade_meses", { p: cc.paciente_idade }); im = data ?? null;
      }
      const { data: cl } = await sb.from("clinics").select("intervalo_folga_dias")
        .eq("id", cc?.clinic_id).maybeSingle();
      const folga = Number(cl?.intervalo_folga_dias ?? 15);
      if (im != null && diasInformados <= intervaloMeses(im) * 30 + folga) {
        await sb.from("conversations").update({ bot_state: null, bloqueio_em: null, lembretes_bloq: 0 }).eq("id", conv);
        await sb.from("collected_data").delete().eq("conversation_id", conv).eq("chave", "intervalo_vencido");
        await sb.rpc("nx_agent_aplicar", {
          p_conv: conv, p_risco: "", p_encaminhar: false, p_manter_bot: true,
          p_dados: [{ chave: "ultima_consulta", valor: `${dataMesesAtras(diasInformados / 30.4)} (informada pela família)`, atencao: false }],
        });
        return "Obrigada! Com a consulta em dia, sigo com o seu pré-atendimento. 💙\n\n" +
          "Pode me contar de novo, em poucas palavras, o que está acontecendo agora?";
      }
    }
    return ultimaIA === MSG_INTERVALO_REFORCO ? null : MSG_INTERVALO_REFORCO;
  }

  // 3.5) Cadastro pedido depois de marcar.
  if (conversa.bot_state === "cad") {
    const cad = await passoCadastro(conv, texto);
    if (cad) return cad;
  }

  // 4) Sistema
  const sistema = await doSistema(conv, texto, conversa.bot_state ?? null, ultimaIA, leitura);
  if (sistema) return sistema;

  // 5) Consentimento LGPD antes de coletar dado de saude. Conversa com triagem
  //    ja em andamento antes desta regra nao recebe a pergunta no meio.
  // No meio do agendamento nao se interrompe para pedir consentimento: a
  // pergunta volta quando a triagem comecar.
  // Consentimento e coisa de conversa nova. Quem ja tem consulta marcada ou
  // caso na fila nao pode receber "podemos comecar?" no meio do caminho.
  const jaEmAndamento = ["agendada", "aguardando_medico", "em_atendimento"]
    .includes(String(ctx.status ?? ""));
  const agendando = (conversa.bot_state ?? "").startsWith("ag_") || pediuConfirmar || jaEmAndamento;
  const triagemEmAndamento = Object.keys(ctx.coletado ?? {}).some((k) => !FORA_DA_TRIAGEM.has(k));
  const jaPediu = falasIA.some((b) => b.toLowerCase().includes(MARCA_CONSENTIMENTO));
  // Paciente que ja conversa com o medico: a mae que escreve "aquela tosse do
  // Miguel..." nao recebe "podemos comecar? 1 ou 2". Os dados sao tratados
  // para o cuidado do paciente, com quem ja e atendido por ele.
  // A apresentacao com o aviso da LGPD sai na primeira resposta (agente()).
  // Nada de "podemos comecar? 1 ou 2": a familia segue falando do que precisa.
  if (!ctx.consentiu) {
    await sb.rpc("nx_agent_consentir", { p_conv: conv });
    ctx.consentiu = true;
  }
  if (!ctx.consentiu && !agendando && (jaPediu || !triagemEmAndamento)) {
    const c = await consentimento(conv, t, ctx, falasIA);
    if (c !== undefined) return c;
  }

  // 5.5) DECISAO antes de escrever. Com demanda clinica: primeiro quem e o
  //      paciente (nome e idade), depois o protocolo do intervalo. Agradecimento,
  //      noticia, pedido administrativo: nenhum dos dois; o modelo so responde.
  if (leitura) {
    const coletado: Record<string, string> = { ...(ctx.coletado ?? {}) };
    const novos: { chave: string; valor: string; atencao: boolean }[] = [];
    // Familia passou a falar de OUTRA crianca: o que valia para a anterior
    // (idade, ultima consulta, pausa) nao vale para esta.
    const primeiro = (n: string) => semAcento(n).split(/\s+/)[0] ?? "";
    const atual = String(coletado.paciente_nome ?? ctx.paciente_nome ?? "");
    if (leitura.crianca_nome && atual && primeiro(leitura.crianca_nome) !== primeiro(atual)) {
      await sb.from("conversations").update({ paciente_nome: leitura.crianca_nome, paciente_idade: null, patient_id: null })
        .eq("id", conv);
      await sb.from("collected_data").delete().eq("conversation_id", conv)
        .in("chave", ["paciente_nome", "paciente_idade", "ultima_consulta", "ja_paciente", "intervalo_vencido"]);
      for (const k of ["paciente_nome", "paciente_idade", "ultima_consulta", "ja_paciente", "intervalo_vencido"]) delete coletado[k];
      ctx.paciente_nome = leitura.crianca_nome; ctx.paciente_idade = null; ctx.meses = null;
      novos.push({ chave: "paciente_nome", valor: leitura.crianca_nome, atencao: false });
    }
    if (leitura.crianca_nome && !coletado.paciente_nome && !ctx.paciente_nome) {
      novos.push({ chave: "paciente_nome", valor: leitura.crianca_nome, atencao: false });
    }
    if (leitura.idade) novos.push({ chave: "paciente_idade", valor: leitura.idade, atencao: false });
    if (leitura.tipo === "demanda_clinica") novos.push({ chave: "demanda_aberta", valor: new Date().toISOString(), atencao: false });
    if (novos.length) {
      await sb.rpc("nx_agent_aplicar", { p_conv: conv, p_risco: "", p_encaminhar: false, p_manter_bot: true, p_dados: novos });
      for (const d of novos) coletado[d.chave] = d.valor;
    }
    if (demandaClinica(leitura.tipo, coletado, ultimaIA)) {
      const temIdade = !!(ctx.paciente_idade || coletado.paciente_idade);
      if (!temIdade) {
        const crs = nomesFam;
        const nomeConv = String(coletado.paciente_nome ?? ctx.paciente_nome ?? "").trim();
        const pergunta = nomeConv
          ? `É sobre ${nomeConv.split(/\s+/)[0]}, certo? Qual a idade dele(a) hoje?`
          : crs.length === 1
            ? `É sobre ${crs[0]}? Qual a idade dele(a) hoje?`
            : crs.length > 1
              ? `É sobre ${crs.slice(0, -1).join(", ")} ou ${crs[crs.length - 1]}? E qual a idade dele(a) hoje?`
              : "Para quem é o atendimento? Me diga o *nome* e a *idade* da criança, por favor.";
        return `Entendi. Antes de seguir, preciso confirmar quem é o paciente. ${pergunta}`;
      }
      const { data: mesesAgora } = await sb.rpc("nx_idade_meses", { p: coletado.paciente_idade ?? ctx.paciente_idade ?? null });
      const aviso = await protocoloIntervalo(conv, coletado, leitura, mesesAgora ?? null, ultimaIA, quemFam, texto);
      if (aviso) return aviso;
      const { data: ctx2 } = await sb.rpc("nx_agent_contexto", { p_conv: conv });
      if (ctx2) Object.assign(ctx, { coletado: ctx2.coletado, paciente_nome: ctx2.paciente_nome, paciente_idade: ctx2.paciente_idade, meses: ctx2.meses, quem: ctx2.quem });
    }
  }

  // 6) Triagem com o modelo, no modo da conversa
  const chave = Deno.env.get("OPENAI_API_KEY");
  if (!chave) { console.error("agente: OPENAI_API_KEY ausente"); return null; }

  // Quem disse o que: a fala do medico ou da equipe (pelo celular ou pelo
  // cockpit) nao e da IA, e a IA precisa saber disso para nao contradizer.
  const historico = (ctx.historico ?? [])
    .map((m: any) => {
      const corpo = String(m.body ?? "");
      if (m.direction === "in") return { role: "user", content: corpo };
      if (m.author === "assistente") return { role: "assistant", content: corpo };
      return { role: "user", content: `[Mensagem da equipe/médico para o paciente, não sua]: ${corpo}` };
    })
    .filter((m: any) => m.content.length > 0);

  // Categorias da queixa valem no modo pediatria (o documento e pediatrico).
  const cats = ctx.modo === "pediatria" ? await categorias() : [];
  const instrucoes = (ctx.modo === "pediatria" ? PEDIATRIA : GERAL) + "\n\n" +
    (cats.length ? blocoCategorias(cats) + "\n\n" : "") + COMUM;
  const { data: convCat } = cats.length
    ? await sb.from("conversations").select("queixa_categoria").eq("id", conv).maybeSingle()
    : { data: null };
  const catAtual: string | null = convCat?.queixa_categoria ?? null;

  const jaPerguntadas = falasIA.flatMap(perguntasDe).slice(-12);
  const contexto =
    `Clínica: ${ctx.clinica ?? "—"}\n` +
    `Paciente já identificado: ${ctx.paciente_nome ?? "ainda não"}\n` +
    `Idade: ${ctx.paciente_idade ?? "ainda não"}\n` +
    familia(ctx.quem) + DICA_TIPO + "\n" +
    (cats.length ? `Categoria da queixa até aqui: ${catAtual ?? "nao_classificado"}\n` : "") +
    (jaPerguntadas.length
      ? `Perguntas que você JÁ FEZ nesta conversa (não repita nenhuma, nem com outras palavras):\n` +
        jaPerguntadas.map((q) => `- ${q}`).join("\n") + "\n"
      : "") +
    `Já coletado: ${JSON.stringify(ctx.coletado ?? {})}\n` +
    `Situação: ${SITUACAO[ctx.status ?? ""] ?? "em triagem"}` +
    ((conversa.bot_state ?? "").startsWith("ag_")
      ? `\nHá um agendamento em andamento. Acolha o que a pessoa disse (anote em "dados") ` +
        `e, no fim, repita a pergunta pendente do agendamento: "${ultimaIA}"`
      : "");

  // Conversa anterior com o medico no proprio WhatsApp: a IA continua o
  // assunto que a familia trouxe em vez de comecar um roteiro do zero.
  const anterior = canal.historico.length
    ? "# Conversa anterior entre a família e o médico (WhatsApp, mais antiga primeiro)\n" +
      canal.historico.slice(-25).map((f) => `${f.em.slice(0, 10)} ${f.quem === "dono" ? "MÉDICO" : "FAMÍLIA"}: ${f.texto}`)
        .join("\n") +
      "\n\nEssa família já conversa com o médico. A apresentação e o aviso da LGPD já são feitos " +
      "pelo sistema: não se apresente e não peça consentimento. Use a conversa acima SÓ para conhecer a " +
      "família (nomes, filhos, um quadro que já vinha sendo acompanhado). NÃO retome assunto antigo por " +
      "conta própria: se a mensagem nova for só um cumprimento (\"oi\", \"bom dia\", \"boa noite\"), " +
      "responda apenas perguntando como pode ajudar. Só volte a um assunto anterior se a família o trouxer."
    : null;

  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODELO,
      temperature: 0.1,   // segue o roteiro; criatividade aqui assusta familia
      max_tokens: 800,
      response_format: formato(cats.length ? cats.map((c) => c.codigo) : null),
      messages: [
        { role: "system", content: instrucoes },
        { role: "system", content: contexto },
        ...(anterior ? [{ role: "system", content: anterior }] : []),
        ...historico,
        { role: "user", content: texto },
      ],
    }),
  });

  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("agente: OpenAI recusou", JSON.stringify(j?.error ?? j)); return null; }

  let saida: {
    resposta: string; dados: any[]; risco: string;
    encaminhar_humano: boolean; tipo_encaminhamento?: string; categoria?: string;
  };
  try {
    saida = JSON.parse(j.choices?.[0]?.message?.content ?? "{}");
  } catch {
    console.error("agente: resposta fora do formato"); return null;
  }
  if (!saida?.resposta) { console.error("agente: sem resposta"); return null; }

  // o agente pode SUBIR o risco, nunca baixar abaixo do que ja estava
  const atual = ctx.risco ?? "nao_urgente";
  let risco = (PESO[saida.risco] ?? 1) >= (PESO[atual] ?? 1) ? saida.risco : atual;

  // Categoria da queixa. "nao_classificado" nunca apaga uma categoria ja dada.
  const cat = cats.find((c) => c.codigo === saida.categoria) ?? null;
  const novaCat = cat && cat.codigo !== catAtual && (cat.codigo !== "nao_classificado" || !catAtual)
    ? cat : null;
  const dados = [...(saida.dados ?? [])];
  if (novaCat) {
    await sb.from("conversations").update({ queixa_categoria: novaCat.codigo }).eq("id", conv);
    if (novaCat.codigo !== "nao_classificado") {
      dados.push({ chave: "categoria", valor: novaCat.nome, atencao: false });
    }
  }
  // Ingestao/intoxicacao: sem conduta improvisada, minimo urgente e vai para a equipe.
  const intoxicacao = saida.categoria === "intoxicacao";
  if (intoxicacao && (PESO[risco] ?? 1) < PESO.urgente) risco = "urgente";

  // Encaminhar nunca desliga a IA (so um humano desliga). Administrativo
  // (valor, confirmar horario) nem move a fila: so pede atencao da equipe.
  const administrativo = saida.tipo_encaminhamento === "administrativo" && risco !== "emergencia" &&
    !intoxicacao;
  await sb.rpc("nx_agent_aplicar", {
    p_conv: conv, p_risco: risco,
    p_encaminhar: saida.encaminhar_humano || administrativo || intoxicacao || risco === "emergencia",
    p_dados: dados,
    p_manter_bot: administrativo,
  });

  // Filtro de seguranca (unico que mexe no texto): 192/SAMU fora do aviso de saude mental.
  let final = semRepetir(saida.resposta, falasIA)
    .replace(/,?\s*ou (ligue|ligar|chame|chamar)( (para|pro|o))? (o )?(\*?SAMU\*?\s*)?\(?\*?192\*?\)?/gi, "")
    .replace(/(ligue|ligar)( (para|pro))? (o )?(\*?SAMU\*?\s*)?\*?192\*?\s*(ou\s*)?/gi, "");
  const idadeMeses = Number(ctx.meses ?? NaN);
  if (Number.isFinite(idadeMeses) && idadeMeses >= 24) {
    final = final.replace(/mamando\s*\/\s*comendo/gi, "comendo").replace(/\bmamando\b/gi, "comendo");
  }
  return final;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

  // Esta funcao roda com verify_jwt desligado (o webhook e o cron precisam
  // chamar sem sessao de usuario). Sem isto, qualquer um que descubra a URL
  // conduz o bot de qualquer conversa.
  const segredo = Deno.env.get("WA_INTERNAL_SECRET");
  if (segredo && req.headers.get("x-nx-internal") !== segredo) {
    return new Response("forbidden", { status: 403 });
  }

  try {
    const { conversation_id, texto } = await req.json();
    if (!conversation_id || !texto) {
      return Response.json({ erro: "conversation_id e texto obrigatórios" }, { status: 400 });
    }
    const r = await agente(conversation_id, texto);
    return Response.json({ ok: true, resposta: r });
  } catch (e) {
    console.error("wa-agent:", e instanceof Error ? e.message : e);
    return Response.json({ erro: String(e) }, { status: 500 });
  }
});
