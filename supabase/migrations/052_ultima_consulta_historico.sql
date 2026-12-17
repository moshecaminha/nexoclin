-- A IA passa a saber a ultima consulta realizada (e com qual medico) de cada
-- crianca da familia, inclusive do historico importado da agenda antiga.
-- Assim ela nao pergunta a data de quem ja tem consulta registrada, e a regra
-- do intervalo usa a data real em vez da lembranca da familia.
create or replace function public.nx_resp_children_bot(p_resp uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', pa.id, 'nome', pa.nome,
           'nascimento', (select f.data_nascimento from public.pt_ficha f where f.patient_id=pa.id),
           'ultima_consulta', (select to_char(a.scheduled_at at time zone 'America/Sao_Paulo','DD/MM/YYYY')
                                 from public.appointments a
                                where a.patient_id=pa.id and a.status='realizada'
                                order by a.scheduled_at desc limit 1),
           'medico', (select a.profissional_nome from public.appointments a
                       where a.patient_id=pa.id and a.status='realizada' and a.profissional_nome is not null
                       order by a.scheduled_at desc limit 1)
         ) order by pa.nome),'[]'::jsonb)
  from public.patients pa where pa.responsavel_id = p_resp;
$$;
