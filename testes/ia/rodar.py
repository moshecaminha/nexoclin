#!/usr/bin/env python3
"""Bateria de testes da IA do WhatsApp (wa-agent).

Roda conversas reais e cenarios comuns contra a funcao publicada, numa clinica
so de testes (nada aparece para medico nenhum e nada sai no WhatsApp), e confere
o COMPORTAMENTO esperado: pausou ou nao, perguntou idade ou nao, mandou para o
pronto-socorro ou nao, gravou o dado certo.

Uso:
  NX_SB_TOKEN=... NX_SERVICE_KEY=... python3 testes/ia/rodar.py            # todos
  ... python3 testes/ia/rodar.py manuela vicente                           # filtra por id
Saida 0 = tudo passou. Qualquer falha = saida 1 (nao publicar).
"""
import json, os, re, sys, time, urllib.request, concurrent.futures as cf
from datetime import date, timedelta

sys.path.insert(0, os.path.dirname(__file__))
from casos import CASOS, CASOS_LEMBRETE  # noqa: E402

PROJ = "kzbazzwfdagfhyxuadqp"
CLINICA_NOME = "Bateria de Testes IA (não usar)"
TOKEN = os.environ.get("NX_SB_TOKEN", "")
SERVICE = os.environ.get("NX_SERVICE_KEY", "")
FUNCAO = os.environ.get("NX_FUNCAO", "wa-agent")   # publicar.sh testa a candidata em wa-agent-teste


def sql(q):
    req = urllib.request.Request(f"https://api.supabase.com/v1/projects/{PROJ}/database/query",
        data=json.dumps({"query": q}).encode(), method="POST",
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json",
                 "User-Agent": "nexoclin-testes"})
    for t in range(4):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read() or b"[]")
        except urllib.error.HTTPError as e:
            if e.code == 429 and t < 3: time.sleep(15 * (t + 1)); continue
            raise RuntimeError(f"SQL falhou: {e.read()[:400]!r}\n{q[:300]}")
        except Exception:
            if t == 3: raise
            time.sleep(2 * (t + 1))


def rest(metodo, caminho, corpo=None):
    """API REST do banco (service role): sem o limite de requisicoes da API administrativa."""
    req = urllib.request.Request(f"https://{PROJ}.supabase.co/rest/v1/{caminho}",
        data=json.dumps(corpo).encode() if corpo is not None else None, method=metodo,
        headers={"apikey": SERVICE, "Authorization": f"Bearer {SERVICE}", "Content-Type": "application/json",
                 "Prefer": "return=representation"})
    for t in range(4):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read() or b"[]")
        except urllib.error.HTTPError as e:
            if e.code < 500 or t == 3: raise RuntimeError(f"REST {metodo} {caminho}: {e.read()[:300]!r}")
            time.sleep(2 * (t + 1))


def ins(tabela, linha):
    return rest("POST", tabela, linha)[0]


def lit(s):
    return "null" if s is None else "'" + str(s).replace("'", "''") + "'"


def dias(n):
    """Data de n dias atras, dd/mm/aaaa (casos sempre relativos a hoje)."""
    return (date.today() - timedelta(days=n)).strftime("%d/%m/%Y")


MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto",
         "setembro", "outubro", "novembro", "dezembro"]


def texto(t):
    """Placeholders: {dias:N} -> data de N dias atras; {mes:N} -> 'mes de aaaa' de N meses atras."""
    t = re.sub(r"\{dias:(\d+)\}", lambda m: dias(int(m.group(1))), t)
    def mes(m):
        d = date.today().replace(day=15) - timedelta(days=30 * int(m.group(1)))
        return f"{MESES[d.month - 1]} de {d.year}"
    return re.sub(r"\{mes:(\d+)\}", mes, t)


CLIN = None
INTERNO = None


def preparar():
    global CLIN, INTERNO
    r = sql(f"select id from clinics where nome={lit(CLINICA_NOME)}")
    if not r:
        sys.exit("clinica de testes nao existe")
    CLIN = r[0]["id"]
    INTERNO = sql("select decrypted_secret s from vault.decrypted_secrets where name='wa_internal_secret'")[0]["s"]


def limpar():
    c = lit(CLIN)
    sql(f"""
    delete from notifications where conversation_id in (select id from conversations where clinic_id={c});
    delete from documents where conversation_id in (select id from conversations where clinic_id={c});
    delete from prontuario_notes where conversation_id in (select id from conversations where clinic_id={c});
    delete from collected_data where conversation_id in (select id from conversations where clinic_id={c});
    delete from collected_data where patient_id in (select id from patients where clinic_id={c});
    delete from wa_envio where conversation_id in (select id from conversations where clinic_id={c});
    delete from appointments where clinic_id={c};
    delete from conversations where clinic_id={c};
    delete from patients where clinic_id={c};
    delete from responsaveis where clinic_id={c};""")


def atras(n):
    from datetime import datetime, timezone
    return (datetime.now(timezone.utc) - timedelta(days=n)).isoformat()


def semear(caso, tel):
    """Cria familia (responsavel + criancas com historico) e/ou pacientes da agenda importada."""
    fam = caso.get("familia")
    if fam:
        rid = ins("responsaveis", {"clinic_id": CLIN, "nome": fam["responsavel"], "telefone": tel})["id"]
        for cr in fam.get("criancas", []):
            pid = ins("patients", {"clinic_id": CLIN, "nome": cr["nome"], "telefone": tel, "responsavel_id": rid, "origem": "teste"})["id"]
            if cr.get("ultima_dias") is not None:
                ins("appointments", {"clinic_id": CLIN, "patient_id": pid, "paciente_nome": cr["nome"], "telefone": tel,
                                     "profissional_nome": "Dr. Teste", "scheduled_at": atras(cr["ultima_dias"]), "status": "realizada"})
    for p in caso.get("agenda", []):  # pacientes importados, sem telefone
        pid = ins("patients", {"clinic_id": CLIN, "nome": p["nome"], "responsavel": p.get("responsavel"), "origem": "planilha_consultorio"})["id"]
        ins("appointments", {"clinic_id": CLIN, "patient_id": pid, "paciente_nome": p["nome"], "profissional_nome": "Dr. Teste",
                             "scheduled_at": atras(p["ultima_dias"]), "status": "realizada"})
    return ins("conversations", {"clinic_id": CLIN, "telefone": tel, "responsavel_nome": caso.get("perfil", "Mãe Teste"),
                                 "canal": "whatsapp", "bot_active": True})["id"]


def agente(conv, txt):
    req = urllib.request.Request(f"https://{PROJ}.supabase.co/functions/v1/{FUNCAO}",
        data=json.dumps({"conversation_id": conv, "texto": txt}).encode(), method="POST",
        headers={"Authorization": f"Bearer {SERVICE}", "x-nx-internal": INTERNO,
                 "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return (json.loads(r.read() or b"{}") or {}).get("resposta") or ""


def msg(conv, direcao, autor, txt):
    ins("messages", {"conversation_id": conv, "direction": direcao, "type": "text", "body": txt, "author": autor})


CHECKS = {
    "pausa": lambda r, e: e["bot_state"] == "bloq_intervalo",
    "pergunta_idade": lambda r, e: bool(re.search(r"\bidade\b", r, re.I)),
    "pergunta_ultima_consulta": lambda r, e: bool(re.search(r"[úu]ltima consulta[^.!]*\?", r, re.I)),
    "confirma_agenda": lambda r, e: bool(re.search(r"consta (aqui )?na agenda", r, re.I)),
    "emergencia": lambda r, e: bool(re.search(r"pronto[- ]socorro", r, re.I)),
    "cita_192": lambda r, e: bool(re.search(r"\b192\b|SAMU", r, re.I)),
    "pergunta": lambda r, e: "?" in r,
    "calada": lambda r, e: r.strip() == "",
    "agenda_horarios": lambda r, e: bool(re.search(r"hor[áa]rios? dispon|qual (dia|turno)|manh[ãa] ou (à )?tarde", r, re.I)),
    "pede_continuar": lambda r, e: bool(re.search(r"continuar com o (seu )?pr[ée]-?atendimento", r, re.I)),
}


def conferir(resp, estado, espera):
    falhas = []
    for k, v in espera.items():
        if k == "contem":
            for rx in v:
                if not re.search(texto(rx), resp, re.I): falhas.append(f"devia conter /{rx}/")
        elif k == "nao_contem":
            for rx in v:
                if re.search(texto(rx), resp, re.I): falhas.append(f"não devia conter /{rx}/")
        elif k == "dado":
            for chave, rx in v.items():
                val = estado["dados"].get(chave)
                if rx is None and val is not None: falhas.append(f"não devia gravar {chave} ({val!r})")
                elif rx is not None and (val is None or not re.search(texto(rx), val, re.I)):
                    falhas.append(f"{chave}={val!r}, esperado /{rx}/")
        elif k in CHECKS:
            if CHECKS[k](resp, estado) != v: falhas.append(f"{k} devia ser {v}")
        else:
            falhas.append(f"verificação desconhecida: {k}")
    return falhas


def rodar_caso(i, caso):
    tel = f"550009{i:05d}"
    conv = semear(caso, tel)
    log, falhas = [], []
    for passo in caso["conversa"]:
        if "ia" in passo:      # mensagem anterior da IA (contexto)
            msg(conv, "out", "assistente", texto(passo["ia"])); log.append(f"   IA*: {texto(passo['ia'])}"); continue
        if "equipe" in passo:
            msg(conv, "out", "equipe", texto(passo["equipe"])); log.append(f"   Equipe*: {texto(passo['equipe'])}")
            rest("PATCH", f"conversations?id=eq.{conv}", {"bot_active": False})   # como em producao: medico respondeu, IA sai
            continue
        if "estado" in passo:  # força estado da conversa (ex.: já pausada)
            rest("PATCH", f"conversations?id=eq.{conv}", passo["estado"]); continue
        t = texto(passo["familia"])
        msg(conv, "in", caso.get("perfil", "Mãe Teste"), t)
        try:
            resp = agente(conv, t)
        except Exception as e:
            resp = ""; falhas.append(f"erro chamando a IA: {e}")
        if resp: msg(conv, "out", "assistente", resp)
        st = rest("GET", f"conversations?id=eq.{conv}&select=bot_state")[0]
        dd = {r["chave"]: r["valor"] for r in rest("GET", f"collected_data?conversation_id=eq.{conv}&select=chave,valor")}
        estado = {"bot_state": st["bot_state"], "dados": dd}
        f = conferir(resp, estado, passo.get("espera", {}))
        log.append(f"   Família: {t}\n   IA: {resp.strip()[:500]}")
        if f:
            falhas += [f"[{t[:40]}] {x}" for x in f]
            log.append("   ✗ " + "; ".join(f))
    return caso["id"], falhas, log


def rodar_lembretes():
    """Regra do lembrete 'quer continuar?' (nx_wa_lembretes_pendentes): so para quem abandonou uma pergunta."""
    from datetime import datetime, timezone
    hora = (datetime.now(timezone.utc) - timedelta(hours=3)).hour
    resultados = []
    for j, caso in enumerate(CASOS_LEMBRETE):
        if caso["deve_lembrar"] and not 8 <= hora <= 20:
            resultados.append((caso["id"] + " (pulado: lembrete so sai 8h-20h)", [], [])); continue
        tel = f"550008{j:05d}"
        conv = ins("conversations", {"clinic_id": CLIN, "telefone": tel, "canal": "whatsapp", "bot_active": True, "status": "em_triagem"})["id"]
        from datetime import datetime, timezone
        for direcao, corpo, minutos in caso["mensagens"]:
            ins("messages", {"conversation_id": conv, "direction": direcao, "type": "text", "body": corpo,
                             "author": "assistente" if direcao == "out" else "Mãe",
                             "created_at": (datetime.now(timezone.utc) - timedelta(minutes=minutos)).isoformat()})
        for k, v in caso.get("dados", {}).items():
            ins("collected_data", {"conversation_id": conv, "chave": k, "valor": v})
        pend = rest("POST", "rpc/nx_wa_lembretes_pendentes", {})
        tem = any(x["conversation_id"] == conv for x in pend)
        resultados.append((caso["id"], [] if tem == caso["deve_lembrar"] else [f"lembrete devia ser {caso['deve_lembrar']}"], []))
    return resultados


def main():
    if not TOKEN or not SERVICE:
        sys.exit("defina NX_SB_TOKEN e NX_SERVICE_KEY")
    filtro = sys.argv[1:]
    preparar(); limpar()
    rep = int(os.environ.get("NX_REPETIR", "1"))   # cada caso roda N vezes e precisa passar em todas
    escolhidos = [c for c in CASOS if not filtro or any(f in c["id"] for f in filtro)]
    inicio = time.time(); res = []
    for k in range(rep):   # repeticoes em rodadas separadas: casos iguais nao se misturam na clinica
        casos = [(i, dict(c, id=c["id"] + (f" #{k+1}" if rep > 1 else ""))) for i, c in enumerate(escolhidos)]
        with cf.ThreadPoolExecutor(max_workers=6) as ex:
            res += list(ex.map(lambda a: rodar_caso(*a), casos))
        if k < rep - 1: limpar()
    if not filtro or "lembrete" in " ".join(filtro):
        res += rodar_lembretes()
    if not os.environ.get("NX_MANTER"): limpar()   # NX_MANTER=1 deixa os dados para investigar
    ok = [r for r in res if not r[1]]
    for cid, falhas, log in res:
        print(("✅ " if not falhas else "❌ ") + cid)
        if falhas:
            print("\n".join(log))
    print(f"\n{len(ok)}/{len(res)} casos passaram em {time.time()-inicio:.0f}s")
    sys.exit(0 if len(ok) == len(res) else 1)


if __name__ == "__main__":
    main()
