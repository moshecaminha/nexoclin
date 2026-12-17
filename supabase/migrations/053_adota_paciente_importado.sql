-- Familia nova que escreve no WhatsApp e cuja crianca ja esta na agenda
-- importada: liga a crianca existente em vez de duplicar.
CREATE OR REPLACE FUNCTION public.nx_wa_conv_register(p_conv uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare cl uuid; pid uuid; pnome text; rnome text; tel text; rid uuid;
begin
  select clinic_id, patient_id, paciente_nome, responsavel_nome,
         regexp_replace(coalesce(telefone,''),'\D','','g')
    into cl, pid, pnome, rnome, tel
   from public.conversations where id=p_conv;
  if cl is null then return null; end if;
  if pid is not null then return pid; end if;

  pnome := coalesce(public.nx_nome_limpo(pnome), btrim(coalesce(pnome,'')));
  if coalesce(pnome,'') = '' then return null; end if;

  if tel is not null and length(tel)>=10 then
    select id into rid from public.responsaveis
     where clinic_id=cl and regexp_replace(coalesce(telefone,''),'\D','','g')=tel limit 1;
    if rid is null then
      insert into public.responsaveis(clinic_id,nome,telefone)
        values(cl, nullif(public.nx_nome_limpo(rnome),''), tel) returning id into rid;
    elsif coalesce(rnome,'')<>'' then
      update public.responsaveis set nome=coalesce(nullif(nome,''), public.nx_nome_limpo(rnome)) where id=rid;
    end if;
  end if;

  pid := public.nx_paciente_parecido(cl, rid, tel, pnome);
  -- Paciente que veio da agenda antiga (sem telefone): mesmo nome completo e
  -- unico na clinica -> adota em vez de criar outro. Assim a familia ja chega
  -- com historico de consultas e a IA nao pergunta a ultima consulta.
  if pid is null and array_length(regexp_split_to_array(btrim(pnome),'\s+'),1) >= 2 then
    select min(p.id::text)::uuid into pid from public.patients p
     where p.clinic_id=cl and p.origem='planilha_consultorio' and p.responsavel_id is null
       and lower(unaccent(p.nome)) = lower(unaccent(btrim(pnome)))
    having count(*) = 1;
    if pid is not null then
      update public.patients set telefone=coalesce(telefone, nullif(tel,'')), responsavel_id=rid where id=pid;
    end if;
  end if;
  if pid is null then
    insert into public.patients(clinic_id,nome,telefone,responsavel_id,origem,access_token)
      values(cl, pnome, tel, rid, 'ia_whatsapp',
             'PT'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,12)))
      returning id into pid;
  end if;
  if not exists(select 1 from public.pt_ficha where patient_id=pid) then
    insert into public.pt_ficha(patient_id,clinic_id,responsavel) values(pid,cl,nullif(rnome,''));
  end if;
  update public.conversations c set patient_id=pid,
         paciente_nome=(select p.nome from public.patients p where p.id=pid)
   where c.id=p_conv;
  return pid;
end $function$;
