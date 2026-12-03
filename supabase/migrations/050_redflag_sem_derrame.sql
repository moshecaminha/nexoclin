-- "Que o Senhor derrame bencaos" virou sinal de AVC. 'derrame' sai da lista.
CREATE OR REPLACE FUNCTION public.nx_wa_has_redflag(t text, p_meses integer)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
declare
  adulto text[] := array['dor no peito','aperto no peito','falta de ar',
    'nao consigo respirar','não consigo respirar','desmaio','desmaiei','convuls',
    'boca torta','sangramento','sangrando muito','muito sangue'];
  pedi text[] := array['nao mama','não mama','nao esta mamando','não está mamando',
    'recusa o peito','nao acorda','não acorda','dificil de acordar','difícil de acordar',
    'muito molinho','molinha','prostrad','gemendo','roxo','arroxead','morad',
    'mancha que nao some','mancha que não some','manchas roxas','petequia',
    'nao faz xixi','não faz xixi','sem urinar','fralda seca',
    'puxando o peito','afundando as costelas','respiracao rapida','respiração rápida',
    'nao para de chorar','não para de chorar','choro fraco','nuca dura','vomitando tudo',
    'nao consegue engolir','não consegue engolir','baba muito'];
  p text;
begin
  foreach p in array adulto loop
    if position(p in t) > 0 and not (t ~ ('(sem|não|nao|nem|nenhum)[a-zç-ú ]{0,12}'||p)) then
      return true;
    end if;
  end loop;

  if p_meses is not null and p_meses <= 144 then
    foreach p in array pedi loop
      if position(p in t) > 0 and not (t ~ ('(sem|não|nao|nem|nenhum)[a-zç-ú ]{0,12}'||p)) then
        return true;
      end if;
    end loop;
    -- febre em bebe pequeno e emergencia por si so, mesmo sem outro sinal
    if p_meses < 3 and t ~ '(febre|febril|quente|[0-9]{2}[,.][0-9]|3[89]|4[01])' then
      return true;
    end if;
  end if;
  return false;
end $function$

;
