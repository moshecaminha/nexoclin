-- A agenda da IA so listava quem tinha papel 'medico'. Medico que e dono da
-- clinica (papel 'gestor', ex.: Rafael Henrique) ficava de fora: a lista vinha
-- vazia e o agendamento pelo WhatsApp nunca oferecia horario. Agora entra todo
-- membro ativo (medico ou gestor) que tem horario de atendimento cadastrado.
create or replace function public.nx_book_medicos(p_clinic uuid)
returns jsonb language sql stable security definer set search_path to 'public' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',x.id,'nome',x.nome) order by x.nome),'[]'::jsonb)
  from (
    select distinct pr.id, coalesce(pr.nome,'Profissional') nome
    from public.memberships m
    join public.profiles pr on pr.id=m.user_id
    where m.clinic_id=p_clinic and m.ativo and m.role in ('medico','gestor')
      and exists (select 1 from public.availability av
                   where av.professional_id=pr.id and av.clinic_id=p_clinic and av.ativo)
  ) x;
$$;
