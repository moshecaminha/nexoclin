#!/usr/bin/env python3
"""Reprocessa conversas REAIS pela IA atual, sem enviar nada a ninguem.

Cada conversa real dos ultimos N dias e copiada para a clinica de testes
(com a familia e o historico de consultas daquele telefone), e as mensagens da
familia sao enviadas de novo, na ordem, para a IA publicada. As falas do medico
e da equipe entram como contexto, como aconteceu de verdade. Nada sai no
WhatsApp: a IA so devolve o texto. No fim, as copias sao apagadas.

Saida: relatorio com o que a IA atual faria diferente e o que parece estranho
(pausa, alerta de emergencia, pedido de idade a quem nao trouxe demanda).

Uso: NX_SB_TOKEN=... NX_SERVICE_KEY=... python3 testes/ia/replay.py [dias=30] [max_conversas]
"""
import json, os, re, sys, time, concurrent.futures as cf
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(__file__))
import rodar as R  # noqa: E402

DIAS = int(sys.argv[1]) if len(sys.argv) > 1 else 30
MAX = int(sys.argv[2]) if len(sys.argv) > 2 else 10_000
JANELA_SEG = 90   # mensagens seguidas da familia dentro de 90s viram uma chamada (como no webhook)

PAUSA = re.compile(r"Pré-atendimento pausado", re.I)
EMERG = re.compile(r"pronto[- ]socorro", re.I)
IDADE = re.compile(r"\bidade\b", re.I)
AGENDA = re.compile(r"consta (aqui )?na agenda", re.I)


def conversas_reais():
    return R.sql(f"""
      select c.id, c.clinic_id, c.telefone, c.responsavel_nome, c.contexto_tipo
        from conversations c join clinics cl on cl.id = c.clinic_id
       where cl.nome not ilike '%teste%' and cl.nome not ilike '%bateria%'
         and exists (select 1 from messages m where m.conversation_id = c.id and m.direction = 'in'
                       and m.created_at > now() - interval '{DIAS} days')
       order by c.updated_at desc limit {MAX}""")


def copiar_familia(orig, real, tel):
    """Responsavel, criancas e consultas do telefone real, copiados para a clinica de testes no telefone marcado."""
    resp = R.rest("GET", f"responsaveis?clinic_id=eq.{orig['clinic_id']}&telefone=eq.{real}&select=id,nome")
    if not resp:
        return
    rid = R.ins("responsaveis", {"clinic_id": R.CLIN, "nome": resp[0]["nome"], "telefone": tel})["id"]
    for p in R.rest("GET", f"patients?responsavel_id=eq.{resp[0]['id']}&select=id,nome"):
        pid = R.ins("patients", {"clinic_id": R.CLIN, "nome": p["nome"], "telefone": tel, "responsavel_id": rid, "origem": "replay"})["id"]
        for a in R.rest("GET", f"appointments?patient_id=eq.{p['id']}&status=eq.realizada&select=scheduled_at,profissional_nome&order=scheduled_at.desc&limit=3"):
            R.ins("appointments", {"clinic_id": R.CLIN, "patient_id": pid, "paciente_nome": p["nome"], "telefone": tel,
                                   "profissional_nome": a["profissional_nome"], "scheduled_at": a["scheduled_at"], "status": "realizada"})


def reprocessar(orig):
    desde = (datetime.now(timezone.utc) - timedelta(days=DIAS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    msgs = R.rest("GET", f"messages?conversation_id=eq.{orig['id']}&created_at=gte.{desde}"
                         f"&select=direction,author,body,created_at&order=created_at.asc&limit=400")
    msgs = [m for m in msgs if (m.get("body") or "").strip()]
    if not any(m["direction"] == "in" for m in msgs):
        return None
    real = re.sub(r"\D", "", orig["telefone"] or "")
    tel = "9" + real[-12:]   # telefone marcado: nunca igual a um real
    copiar_familia(orig, real, tel)
    conv = R.ins("conversations", {"clinic_id": R.CLIN, "telefone": tel, "responsavel_nome": orig["responsavel_nome"],
                                   "canal": "whatsapp", "bot_active": True,
                                   "contexto_tipo": orig.get("contexto_tipo")})["id"]
    turnos, i = [], 0
    while i < len(msgs):
        m = msgs[i]
        if m["direction"] == "out":
            if m["author"] != "assistente":           # fala do medico/equipe: contexto real
                R.msg(conv, "out", m["author"] or "equipe", m["body"])
                # como em producao (nx_wa_eco): o medico respondeu, a IA sai da conversa
                R.rest("PATCH", f"conversations?id=eq.{conv}", {"bot_active": False})
            i += 1; continue
        # junta mensagens seguidas da familia
        bloco, t0 = [m], datetime.fromisoformat(m["created_at"].replace("Z", "+00:00"))
        j = i + 1
        while j < len(msgs) and msgs[j]["direction"] == "in" and \
                (datetime.fromisoformat(msgs[j]["created_at"].replace("Z", "+00:00")) - t0).total_seconds() < JANELA_SEG:
            bloco.append(msgs[j]); j += 1
        bloco = [b for b in bloco if not b["body"].startswith("[mensagem que o WhatsApp não mostra")]
        if not bloco:      # o webhook nao chama a IA para mensagem que o WhatsApp esconde
            i = j; continue
        texto = "\n".join(b["body"] for b in bloco)
        # o que a IA respondeu de verdade naquele momento (proxima fala da assistente antes da proxima da familia)
        k, antes = j, None
        while k < len(msgs) and msgs[k]["direction"] == "out":
            if msgs[k]["author"] == "assistente": antes = msgs[k]["body"]; break
            k += 1
        for b in bloco: R.msg(conv, "in", "Família", b["body"])
        try:
            agora = R.agente(conv, texto)
        except Exception as e:
            agora = f"[ERRO: {e}]"
        if agora and not agora.startswith("[ERRO"): R.msg(conv, "out", "assistente", agora)
        st = R.rest("GET", f"conversations?id=eq.{conv}&select=bot_state")[0]["bot_state"]
        turnos.append({"familia": texto, "antes": antes, "agora": agora, "bot_state": st})
        i = j
    return {"conversa": orig["id"], "turnos": turnos}


def marcas(t):
    a, n = t["antes"] or "", t["agora"] or ""
    out = []
    if n.startswith("[ERRO"): out.append("ERRO")
    if PAUSA.search(n) and not PAUSA.search(a): out.append("PAUSA_NOVA")
    if PAUSA.search(a) and not PAUSA.search(n): out.append("PAUSA_REMOVIDA")
    if EMERG.search(n) and not EMERG.search(a): out.append("EMERGENCIA_NOVA")
    if EMERG.search(a) and not EMERG.search(n): out.append("EMERGENCIA_REMOVIDA")
    if AGENDA.search(n): out.append("CONFIRMA_AGENDA")
    if IDADE.search(n) and len(t["familia"]) < 60 and re.search(r"obrigad|agrade|ok\b|aguard|beleza|perfeito|\bt[áa] bom", t["familia"], re.I):
        out.append("IDADE_EM_AGRADECIMENTO")
    if a and not n: out.append("CALOU")
    if n and not a: out.append("FALOU_ONDE_NAO_FALAVA")
    return out


def main():
    R.preparar(); R.limpar()
    convs = conversas_reais()
    print(f"{len(convs)} conversas reais dos últimos {DIAS} dias", flush=True)
    res, inicio = [], time.time()
    with cf.ThreadPoolExecutor(max_workers=6) as ex:
        def seguro(c):
            try: return reprocessar(c)
            except Exception as e: print("  falhou", c["id"], e, flush=True); return None
        for k, r in enumerate(ex.map(seguro, convs)):
            if r: res.append(r)
            if k % 20 == 0: print(f"  {k}/{len(convs)} ({time.time()-inicio:.0f}s)", flush=True)
    R.limpar()
    saida = os.environ.get("NX_SAIDA", "replay.json")
    for r in res:
        for t in r["turnos"]: t["marcas"] = marcas(t)
    json.dump(res, open(saida, "w"), ensure_ascii=False, indent=1)
    from collections import Counter
    cont = Counter(m for r in res for t in r["turnos"] for m in t["marcas"])
    print(f"\n{sum(len(r['turnos']) for r in res)} mensagens reprocessadas em {len(res)} conversas ({time.time()-inicio:.0f}s)")
    for m, n in cont.most_common(): print(f"  {m}: {n}")
    print(f"detalhes: {saida}")


if __name__ == "__main__":
    main()
